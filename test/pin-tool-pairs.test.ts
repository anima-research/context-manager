/**
 * A new pin or document mark over one half of a tool call and its result is
 * stored over both (`toolPairSpan`, #564). Before, the other half was folded:
 * a pinned result was dropped by pairing repair, and a pinned call got a stub.
 *
 * Only the pin's stored range changes, so "sends both" is checked against
 * what a compile sends, and everything else against `listPins`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager, KnowledgeStrategy } from '../src/index.js';
import { FOLDING_MODES } from './_harness/folding-modes.js';

const text = (label: string, words = 5): ContentBlock[] => [{ type: 'text', text: `${label} `.repeat(words) }];
const call = (...ids: string[]): ContentBlock[] => ids.map((id) => ({ type: 'tool_use', id, name: 'read', input: { file: id } }));
const result = (...ids: string[]): ContentBlock[] => ids.map((id) => ({ type: 'tool_result', toolUseId: id, content: `FACT-${id}` }));
const has = (content: ContentBlock[], type: ContentBlock['type']): boolean => content.some((b) => b.type === type);

const ADAPTIVE = { adaptiveResolution: true };
type Strategy = typeof AutobiographicalStrategy | typeof KnowledgeStrategy;

class Fixture {
  cm!: ContextManager;
  ids: string[] = [];
  constructor(readonly dir: string, readonly config: Record<string, unknown>, readonly Kind: Strategy) {}
  get strategy(): AutobiographicalStrategy {
    return this.cm.getStrategy() as AutobiographicalStrategy;
  }
  async open(): Promise<void> {
    this.cm = await ContextManager.open({
      path: join(this.dir, 'store'),
      strategy: new this.Kind({
        compressionModel: 'any', headWindowTokens: 0, recentWindowTokens: 1000, targetChunkTokens: 1000, ...this.config,
      } as never),
      membrane: {
        complete: async () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: 'a memory' }], usage: { input_tokens: 1, output_tokens: 1 } }),
      } as never,
    });
    this.cm.setToolDefinitions([{ name: 'read', description: 'reads', inputSchema: { type: 'object', properties: {} } }]);
  }
  async reopen(): Promise<void> {
    await this.cm.close();
    await this.open();
  }
  add(...rows: ContentBlock[][]): void {
    for (const content of rows) {
      const participant = has(content, 'tool_use') ? 'Claude' : has(content, 'tool_result') ? 'User' : this.ids.length % 2 ? 'Claude' : 'User';
      this.ids.push(this.cm.addMessage(participant, content));
    }
  }
  async later(n = 40): Promise<void> {
    this.add(...Array.from({ length: n }, (_, i) => text(`later${i}`, 150)));
    for (let i = 0; i < 60; i++) await this.cm.tick();
  }
  pin(first: number, last = first, opts?: Parameters<ContextManager['pinRange']>[2]): string {
    return this.cm.pinRange(this.ids[first]!, this.ids[last]!, opts);
  }
  /** The first and last positions each pin is stored with. */
  spans(): number[][] {
    return this.cm.listPins().map((p) => [this.ids.indexOf(p.firstMessageId), this.ids.indexOf(p.lastMessageId)]);
  }
  /** For each call sent, by id, whether the next message holds its real result. */
  async answered(maxTokens = 9_500): Promise<Record<string, boolean>> {
    const { messages } = await this.cm.compile({ maxTokens, reserveForResponse: 0 });
    return Object.fromEntries(messages.flatMap((m, i) => m.content.flatMap((b) => {
      if (b.type !== 'tool_use') return [];
      const next = messages[i + 1]?.content ?? [];
      return [[b.id, next.some((r) => r.type === 'tool_result' && r.toolUseId === b.id && JSON.stringify(r).includes(`FACT-${b.id}`))]];
    })));
  }
}

async function using(config: Record<string, unknown>, body: (f: Fixture) => Promise<void>, Kind: Strategy = AutobiographicalStrategy): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'cm-pin-pairs-'));
  const f = new Fixture(dir, config, Kind);
  try {
    await f.open();
    await body(f);
  } finally {
    await f.cm?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function warnings(t: { mock: { method: (o: object, m: string, f: (...a: unknown[]) => void) => unknown } }): string[] {
  const out: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { out.push(String(args[0])); });
  return out;
}
const HALF = /without its other half/;

describe('a pin on one half of a tool call and its result covers both', () => {
  for (const [mode, config] of FOLDING_MODES) {
    for (const [half, pin] of [
      ['the result', (f: Fixture) => f.pin(5)],
      ['the call', (f: Fixture) => f.pin(4)],
      ['a document mark on the result', (f: Fixture) => f.cm.markDocument(f.ids[5]!)],
    ] as const) {
      it(`${mode}: ${half}, pinned before or after compression: both are sent, also after a reopen`, async () => {
        for (const when of ['before', 'after']) {
          await using(config, async (f) => {
            f.add(...[0, 1, 2, 3].map((i) => text(`early${i}`, 150)), call('a'), result('a'));
            if (when === 'before') pin(f);
            await f.later();
            if (when === 'after') pin(f);
            assert.deepEqual(await f.answered(), { a: true }, when);
            await f.reopen();
            assert.deepEqual(await f.answered(), { a: true }, `${when}, reopened`);
            await f.later(10);
            assert.deepEqual(await f.answered(), { a: true }, `${when}, with more traffic`);
          });
        }
      });
    }
  }

  it('listPins shows the wider range, a mark stays a document, and one unpin removes it all', async () => {
    await using(ADAPTIVE, async (f) => {
      f.add(text('start'), call('a'), result('a'), text('end'));
      const pin = f.pin(2, 2, { name: 'answer' });
      const mark = f.cm.markDocument(f.ids[1]!);
      assert.deepEqual(f.spans(), [[1, 2], [1, 2]]);
      assert.deepEqual(f.cm.listPins().map((p) => [p.id, p.kind, p.name]), [[pin, 'pin', 'answer'], [mark, 'document', undefined]]);
      assert.equal(f.cm.unpin(pin), true);
      assert.equal(f.cm.unpin(mark), true);
      assert.deepEqual(f.spans(), []);
    });
  });

  for (const [mode, config] of FOLDING_MODES) {
    const reads = mode.startsWith('kv-');
    it(`${mode}: a pin with a level ${reads ? 'is stored as named, since the solver reads it' : 'covers both halves, since it keeps them raw here'}`, async () => {
      await using(config, async (f) => {
        f.add(text('start'), call('a'), result('a'), text('end'));
        f.pin(2, 2, { maxLevel: 1 });
        f.cm.markDocument(f.ids[2]!, { level: 1 });
        f.cm.pinAtLevel(f.ids[2]!, f.ids[2]!, 0);
        f.pin(2, 2, { maxLevel: 0 });
        const bounded = reads ? [2, 2] : [1, 2];
        assert.deepEqual(f.spans(), [bounded, bounded, [1, 2], [1, 2]]);
        assert.deepEqual(f.cm.listPins().map((p) => [p.level, p.maxLevel]), [[undefined, 1], [1, undefined], [0, undefined], [undefined, 0]]);
      });
    });
  }

  for (const [mode, config] of FOLDING_MODES.filter(([name]) => name.startsWith('kv-'))) {
    it(`${mode}: a level mark on one result doesn't fold another result of the same message that is pinned raw`, async () => {
      for (const rawFirst of [true, false]) {
        await using(config, async (f) => {
          f.add(...[0, 1, 2, 3].map((i) => text(`early${i}`, 150)), call('a', 'b'), result('a'), result('b'));
          const marks = [() => f.pin(5), () => f.cm.markDocument(f.ids[6]!, { level: 1 })];
          for (const mark of rawFirst ? marks : marks.reverse()) mark();
          await f.later();
          assert.equal((await f.answered()).a, true, `raw pin ${rawFirst ? 'first' : 'last'}`);
        });
      }
    });
  }

  it('covers every result of a message\'s calls, whichever message is pinned', async () => {
    await using(ADAPTIVE, async (f) => {
      f.add(text('start'), call('a', 'b', 'c'), result('a'), result('b'), result('c'), text('end'));
      for (const at of [1, 2, 3, 4]) f.pin(at);
      assert.deepEqual(f.spans(), [[1, 4], [1, 4], [1, 4], [1, 4]]);
      await f.later();
      assert.deepEqual(await f.answered(), { a: true, b: true, c: true });
    });
  });

  it('covers the messages between the halves, and the other halves of their calls', async () => {
    await using(ADAPTIVE, async (f) => {
      f.add(call('a'), text('between'), call('b'), result('a'), text('between'), result('b'), text('end'));
      f.pin(3);
      assert.deepEqual(f.spans(), [[0, 5]]);
      await f.later();
      assert.deepEqual(await f.answered(), { a: true, b: true });
    });
  });

  it('follows a result up to 7 messages from its call, as far as one range over both sends it, and logs one further away', async (t) => {
    const logged = warnings(t);
    for (const distance of [7, 8]) {
      for (const half of ['call', 'result']) {
        await using(ADAPTIVE, async (f) => {
          f.add(text('start'), call('a'), ...Array.from({ length: distance - 1 }, () => text('between')), result('a'), text('end'));
          const at = half === 'call' ? 1 : 1 + distance;
          f.pin(at);
          assert.deepEqual(f.spans(), distance === 7 ? [[1, 8]] : [[at, at]], `${half}, ${distance}`);
          assert.equal(logged.splice(0).filter((l) => HALF.test(l)).length, distance === 7 ? 0 : 1, `${half}, ${distance}`);
          // One range over both, pinned by hand, doesn't send the result at 8 either.
          f.cm.unpin(f.cm.listPins()[0]!.id);
          f.pin(1, 1 + distance);
          await f.later();
          assert.deepEqual(await f.answered(), { a: distance === 7 }, `both, ${distance}`);
          logged.length = 0;
        });
      }
    }
  });

  it('a chain of messages that each hold a result and the next call adds at most 7 messages at each end', async () => {
    await using(ADAPTIVE, async (f) => {
      f.add(call('c0'), ...Array.from({ length: 30 }, (_, i) => [...result(`c${i}`), ...call(`c${i + 1}`)]));
      f.pin(15);
      assert.deepEqual(f.spans(), [[8, 22]]);
    });
  });

  it('a repeated id: follows a result to the nearest call before it', async () => {
    await using(ADAPTIVE, async (f) => {
      f.add(call('x'), result('x'), call('x'), result('x'), call('x'), result('x'));
      f.pin(3);
      f.pin(4);
      assert.deepEqual(f.spans(), [[2, 3], [4, 5]]);
    });
  });

  it('leaves alone a pin on text, also between a call and its result, and one that covers whole pairs', async () => {
    await using(ADAPTIVE, async (f) => {
      f.add(text('start'), call('a'), text('between'), result('a'), text('end'));
      f.pin(2);
      f.pin(0);
      f.pin(4, 0);
      f.pin(1, 3);
      assert.deepEqual(f.spans(), [[2, 2], [0, 0], [4, 0], [1, 3]]);
    });
  });

  it('widens a range only at the end that cuts a pair', async () => {
    await using(ADAPTIVE, async (f) => {
      f.add(text('start'), call('a'), result('a'), text('middle'), call('b'), result('b'), text('end'));
      f.pin(2, 3);
      f.pin(0, 4);
      f.pin(4, 0);
      f.pin(2, 4);
      assert.deepEqual(f.spans(), [[1, 3], [0, 5], [0, 5], [1, 5]]);
    });
  });

  it('a call pinned before its result arrives stays as named, with a log line; pinned again, it covers both', async (t) => {
    const logged = warnings(t);
    await using(ADAPTIVE, async (f) => {
      f.add(text('start'), call('a'));
      f.pin(1);
      assert.equal(logged.filter((l) => HALF.test(l)).length, 1);
      f.add(result('a'));
      f.pin(1);
      assert.deepEqual(f.spans(), [[1, 1], [1, 2]]);
      assert.equal(logged.filter((l) => HALF.test(l)).length, 1);
    });
  });

  it('a call in a message stored in parts: any part and the result each cover all of it', async () => {
    await using(ADAPTIVE, async (f) => {
      f.add(text('start'), [...text('long', 6000), ...call('a')], result('a'), text('end'));
      const rows = f.cm.getAllMessages();
      const parts = rows.filter((m) => m.bodyGroupId !== undefined);
      assert.ok(parts.length > 2 && has(parts[0]!.content, 'tool_use'), 'premise: the call is in the first of several parts');
      f.cm.pinRange(parts.at(-1)!.id, parts.at(-1)!.id);
      f.cm.pinRange(f.ids[2]!, f.ids[2]!);
      assert.deepEqual(f.cm.listPins().map((p) => [p.firstMessageId, p.lastMessageId]), [[parts.at(-1)!.id, f.ids[2]], [parts[0]!.id, f.ids[2]]]);
      f.cm.unpin(f.cm.listPins()[0]!.id);
      await f.later();
      const { messages } = await f.cm.compile({ maxTokens: 30_000, reserveForResponse: 0 });
      const at = messages.findIndex((m) => has(m.content, 'tool_use'));
      assert.equal(JSON.stringify(messages[at]).match(/\blong\b/g)?.length, 6000, 'the whole message is sent');
      assert.ok(JSON.stringify(messages[at + 1]).includes('FACT-a'));
    });
  });

  it('doesn\'t grow over a locked message, whose lock a pin would override', async (t) => {
    const logged = warnings(t);
    await using(ADAPTIVE, async (f) => {
      f.add(call('a'), result('a'), call('b', 'c'), result('b'), result('c'));
      f.strategy.lockChunk(f.ids[0]!);
      f.strategy.lockChunk(f.ids[4]!);
      f.pin(1);
      f.pin(3);
      assert.deepEqual(f.spans(), [[1, 1], [2, 3]]);
      assert.equal(logged.filter((l) => HALF.test(l)).length, 2);
    });
  });

  it('a pin stored before this stays as it is', async () => {
    await using(ADAPTIVE, async (f) => {
      f.add(text('start'), call('a'), result('a'), text('end'));
      // Without the manager's view, the strategy stores the ids as named, as before.
      f.strategy.pinRange(f.ids[2]!, f.ids[2]!);
      await f.reopen();
      await f.later();
      assert.deepEqual(f.spans(), [[2, 2]]);
    });
  });

  it('KnowledgeStrategy stores a pin as named (#566)', async (t) => {
    const logged = warnings(t);
    await using(ADAPTIVE, async (f) => {
      f.add(text('start'), call('a'), result('a'), text('end'));
      f.pin(2);
      f.cm.markDocument(f.ids[1]!);
      assert.deepEqual(f.spans(), [[2, 2], [1, 1]]);
      assert.deepEqual(logged.filter((l) => HALF.test(l)), []);
    }, KnowledgeStrategy);
  });
});
