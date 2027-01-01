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
import type { PinLevelOptions, ProtectedRange } from '../src/types/index.js';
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
  constructor(readonly dir: string, public config: Record<string, unknown>, readonly Kind: Strategy) {}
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
  /** Opens the store again, under `config` where it's given. */
  async reopen(config = this.config): Promise<void> {
    await this.cm.close();
    this.config = config;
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
  pin(first: number, last = first, opts?: PinLevelOptions): string {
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
const UNSEEN = /isn't in the strategy's view/;
const EARLY = [0, 1, 2, 3].map((i) => text(`early${i}`, 150));
const KV = FOLDING_MODES.filter(([mode]) => mode.startsWith('kv-'));
const LONG_BUDGET = 100_000;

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
            f.add(...EARLY, call('a'), result('a'));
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
    it(`${mode}: a pin with a level above 0 is stored as named, and one at 0 covers both halves`, async () => {
      await using(config, async (f) => {
        f.add(text('start'), call('a'), result('a'), text('end'));
        f.pin(2, 2, { maxLevel: 1 });
        f.cm.markDocument(f.ids[2]!, { level: 1 });
        f.cm.pinAtLevel(f.ids[2]!, f.ids[2]!, 0);
        f.pin(2, 2, { maxLevel: 0 });
        f.pin(2, 2, { level: 0, maxLevel: 1 });
        assert.deepEqual(f.spans(), [[2, 2], [2, 2], [1, 2], [1, 2], [1, 2]]);
        assert.deepEqual(f.cm.listPins().map((p) => [p.level, p.maxLevel]),
          [[undefined, 1], [1, undefined], [0, undefined], [undefined, 0], [0, undefined]]);
      });
    });

    it(`${mode}: the level a pin is stored with decides, not an invalid one it was asked for`, async () => {
      await using(config, async (f) => {
        f.add(text('start'), call('a'), result('a'), text('end'));
        f.pin(2, 2, { level: -1, maxLevel: 1 });
        f.cm.markDocument(f.ids[2]!, { level: 0.5 });
        assert.deepEqual(f.spans(), [[2, 2], [1, 2]]);
        assert.deepEqual(f.cm.listPins().map((p) => [p.level, p.maxLevel]), [[undefined, 1], [undefined, undefined]]);
      });
    });
  }

  for (const [mode, config] of KV) {
    it(`${mode}: a level mark on one result doesn't fold another result of the same message that is pinned raw`, async () => {
      for (const bound of [{ level: 1 }, { level: -1, maxLevel: 1 }]) {
        for (const rawFirst of [true, false]) {
          await using(config, async (f) => {
            f.add(...EARLY, call('a', 'b'), result('a'), result('b'));
            const marks = [() => f.pin(5), () => f.cm.markDocument(f.ids[6]!, bound)];
            for (const mark of rawFirst ? marks : marks.reverse()) mark();
            await f.later();
            assert.equal((await f.answered()).a, true, `raw pin ${rawFirst ? 'first' : 'last'}, ${JSON.stringify(bound)}`);
          });
        }
      }
    });

    for (const [made, madeUnder] of FOLDING_MODES.filter(([name]) => !name.startsWith('kv-'))) {
      it(`a level mark made under ${made} takes no other result from a raw pin once ${mode} reads it`, async () => {
        for (const raw of [[4, 6], [5, 5]] as const) {
          await using(madeUnder, async (f) => {
            f.add(...EARLY, call('a', 'b'), result('a'), result('b'));
            f.pin(raw[0], raw[1]);
            f.cm.markDocument(f.ids[6]!, { level: 1 });
            await f.reopen(config);
            await f.later();
            assert.equal((await f.answered(LONG_BUDGET)).a, true, `raw pin over ${raw}`);
            assert.deepEqual(f.spans(), [[4, 6], [6, 6]]);
          });
        }
      });
    }
  }

  // The strategy's own methods, which a host that kept the strategy can call.
  class Plain extends AutobiographicalStrategy {
    override pinRange(first: string, last: string, opts?: PinLevelOptions): string { return super.pinRange(first, last, opts); }
    override markDocument(id: string, opts?: PinLevelOptions): string { return super.markDocument(id, opts); }
  }
  for (const [name, pin, Kind] of [
    ['the strategy\'s pinRange', (f: Fixture) => f.strategy.pinRange(f.ids[5]!, f.ids[5]!), AutobiographicalStrategy],
    ['the strategy\'s markDocument', (f: Fixture) => f.strategy.markDocument(f.ids[5]!), AutobiographicalStrategy],
    ['the strategy\'s pinAtLevel at 0', (f: Fixture) => f.strategy.pinAtLevel(f.ids[5]!, f.ids[5]!, 0), AutobiographicalStrategy],
    ['the manager\'s pinRange, over an override that passes three arguments on', (f: Fixture) => f.pin(5), Plain],
    ['the manager\'s markDocument, over an override that passes two arguments on', (f: Fixture) => f.cm.markDocument(f.ids[5]!), Plain],
  ] as const) {
    it(`${name}: covers both`, async () => {
      await using({ adaptiveResolution: true, foldingStrategy: 'kv-stable' }, async (f) => {
        f.add(...EARLY, call('a'), result('a'));
        pin(f);
        await f.later();
        assert.deepEqual(await f.answered(), { a: true });
        await f.reopen();
        await f.later(10);
        assert.deepEqual(await f.answered(), { a: true }, 'reopened, with more traffic');
        assert.deepEqual(f.spans(), [[4, 5]]);
      }, Kind);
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

  it('a pin whose log line makes the host remove another pin is still stored', async (t) => {
    await using(ADAPTIVE, async (f) => {
      f.add(text('start'), call('a'));
      for (const make of [() => f.pin(1), () => f.cm.markDocument(f.ids[1]!)]) {
        const other = f.pin(0);
        const warn = t.mock.method(console, 'warn', () => { f.cm.unpin(other); });
        const made = make();
        assert.equal(warn.mock.callCount(), 1, 'premise: the pin logs a line');
        warn.mock.restore();
        assert.deepEqual(f.cm.listPins().map((p) => p.id), [made]);
        await f.reopen();
        assert.deepEqual(f.cm.listPins().map((p) => p.id), [made], 'reopened');
        f.cm.unpin(made);
      }
    });
  });

  it('a pin whose log line makes the host switch the branch is stored on the branch it was made on', async (t) => {
    for (const make of [(f: Fixture) => f.pin(1), (f: Fixture) => f.cm.markDocument(f.ids[1]!)]) {
      await using(ADAPTIVE, async (f) => {
        const pins = (): string[] => f.cm.listPins().map((p) => p.id);
        f.add(text('start'), call('a'));
        const main = f.cm.currentBranch().name;
        f.cm.branchAt(f.ids[1]!, 'side');
        const other = f.pin(0);
        let switched: Promise<void> | undefined;
        const warn = t.mock.method(console, 'warn', () => { switched ??= f.cm.switchBranch('side'); });
        const made = make(f);
        warn.mock.restore();
        assert.ok(switched, 'premise: the pin logs a line');
        await switched;
        assert.equal(f.cm.currentBranch().name, 'side');
        assert.deepEqual(pins(), [], 'the other branch has no pin');
        await f.reopen();
        await f.cm.switchBranch('side');
        assert.deepEqual(pins(), [], 'the other branch has no pin, reopened');
        await f.cm.switchBranch(main);
        assert.deepEqual(pins(), [other, made]);
      });
    }
  });

  it('a pin whose options remove another pin when they are read is still stored', async () => {
    await using(ADAPTIVE, async (f) => {
      f.add(text('start'), text('end'));
      for (const make of [(o: PinLevelOptions) => f.pin(1, 1, o), (o: PinLevelOptions) => f.cm.markDocument(f.ids[1]!, o)]) {
        const other = f.pin(0);
        const made = make({ get name() { f.cm.unpin(other); return 'named'; } });
        assert.deepEqual(f.cm.listPins().map((p) => [p.id, p.name]), [[made, 'named']]);
        await f.reopen();
        assert.deepEqual(f.cm.listPins().map((p) => [p.id, p.name]), [[made, 'named']], 'reopened');
        f.cm.unpin(made);
      }
    });
  });

  it('a logger that throws keeps neither the pin nor its id from the host', async (t) => {
    await using(ADAPTIVE, async (f) => {
      f.add(text('start'), call('a'));
      const warn = t.mock.method(console, 'warn', () => { throw new Error('logger down (test)'); });
      const made = [f.pin(1), f.cm.markDocument(f.ids[1]!)];
      assert.equal(warn.mock.callCount(), 2, 'premise: each pin logs a line');
      warn.mock.restore();
      assert.deepEqual(f.cm.listPins().map((p) => p.id), made);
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

  for (const [mode, config] of FOLDING_MODES.filter(([name]) => name !== 'hierarchical')) {
    it(`${mode}: a pin on a long message whose part with the call is locked covers neither half, and isn't widened`, async (t) => {
      const logged = warnings(t);
      await using(config, async (f) => {
        f.add(...EARLY, [...text('long', 6000), ...call('a')], [{ type: 'tool_result', toolUseId: 'a', content: 'FACT-a '.repeat(4000) }], text('end'));
        await f.later();
        await f.answered(6_000);
        const parts = f.cm.getAllMessages().filter((m) => m.bodyGroupId !== undefined);
        assert.ok(parts.length > 2 && has(parts[0]!.content, 'tool_use'), 'premise: the call is in the first of several parts');
        f.strategy.lockChunk(parts[0]!.id);
        const last = parts.at(-1)!.id;
        logged.length = 0;
        f.cm.markDocument(last);
        // Over the call and its result, 23,000 tokens, the pin would be refused.
        await f.cm.compile({ maxTokens: 14_000, reserveForResponse: 0 });
        assert.deepEqual(f.cm.listPins().map((p) => [p.firstMessageId, p.lastMessageId]), [[last, last]]);
        assert.deepEqual(logged.filter((l) => HALF.test(l)), []);
        // Named itself, the locked part is covered: then the result is followed.
        f.cm.pinRange(parts[0]!.id, parts[0]!.id);
        assert.deepEqual([f.cm.listPins()[1]!.firstMessageId, f.cm.listPins()[1]!.lastMessageId], [parts[0]!.id, f.ids[5]]);
      });
    });
  }

  it('a pin stored before this stays as it is', async () => {
    await using(ADAPTIVE, async (f) => {
      f.add(text('start'), call('a'), result('a'), text('end'));
      const inner = f.strategy as unknown as { pins: ProtectedRange[]; persistPins(): void };
      inner.pins.push({ id: 'pin-0', kind: 'pin', firstMessageId: f.ids[2]!, lastMessageId: f.ids[2]!, created: 0 });
      inner.persistPins();
      await f.reopen();
      await f.later();
      assert.deepEqual(f.spans(), [[2, 2]]);
    });
  });

  it('follows only what the strategy is shown: a pin made before its messages are presented stays as named, with a log line', async (t) => {
    const logged = warnings(t);
    await using(ADAPTIVE, async (f) => {
      f.add(text('start'));
      f.cm.presentRows([]);
      f.add(call('a'), result('a'));
      f.pin(2);
      assert.equal(logged.splice(0).filter((l) => UNSEEN.test(l)).length, 1, 'neither is presented');
      f.cm.presentRows([f.ids[1]!]);
      f.cm.markDocument(f.ids[2]!);
      assert.equal(logged.splice(0).filter((l) => UNSEEN.test(l)).length, 1, 'the result isn\'t presented');
      f.pin(1);
      assert.equal(logged.splice(0).filter((l) => HALF.test(l)).length, 1, 'the call is, without its result');
      f.cm.presentRows([f.ids[2]!]);
      assert.deepEqual(f.spans(), [[2, 2], [2, 2], [1, 1]], 'presenting them widens no pin');
      f.pin(2);
      assert.deepEqual(f.spans().at(-1), [1, 2]);
      assert.deepEqual(logged.filter((l) => HALF.test(l) || UNSEEN.test(l)), []);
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
