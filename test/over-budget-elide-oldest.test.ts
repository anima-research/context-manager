/**
 * overBudgetElideOldest: a plan over the hard budget with nothing left to
 * fold leaves middle messages out of the request, and says so in the context
 * and to the host, instead of refusing the compile. The store keeps them all.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager, OverBudgetError } from '../src/index.js';
import type { AutobiographicalOptions } from '../src/types/strategy.js';

const BUDGET = { maxTokens: 3_000, reserveForResponse: 0 };
const WHOLE = { maxTokens: 1_000_000, reserveForResponse: 0 };
const KV_UNIFIED: AutobiographicalOptions = {
  foldingStrategy: 'kv-unified',
  kvUnified: {
    policy: {
      alpha: 0.7, budgetLowRatio: 0.5, budgetHighRatio: 0.9, budgetUnderLambda: 10, budgetOverLambda: 10,
      cacheLambda: 1, cacheScale: 1000, cacheReadPrice: 0.1, cacheWritePrice: 1.25,
      continuityLambda: 1, continuityScale: 1000, continuityRecencyHalfLifeTokens: 1000, continuityRecencyFloor: 0.2,
      continuityStableHalfLife: 10, continuityStableFloor: 0.25,
    },
    tokenBucketSize: 100, continuityBucketSize: 100, fidelityBucketSize: 100, labelCeiling: 10_000, adoptEpsilon: 0,
    treeifyNonContiguousSummaries: false, preserveGapBearingSummaries: false,
  },
};

class Seeded extends AutobiographicalStrategy {
  /** An L1 over `sourceIds`, as compression leaves it. */
  seedL1(id: string, sourceIds: string[], content = `${id} recalled`): void {
    this.summaries.push({
      id, level: 1, content, tokens: this.estimateTokens([{ type: 'text', text: content }]), sourceLevel: 0, sourceIds,
      sourceRange: { first: sourceIds[0]!, last: sourceIds.at(-1)! }, created: Date.now(),
    } as never);
  }
}

const textOf = (m: { content: ContentBlock[] }): string => m.content.map((b) => (b as { text?: string }).text ?? '').join('');
const words = (n: number): ContentBlock => ({ type: 'text', text: `m${n} ` + 'word '.repeat(150) });
const NOTE = /^\[CM\] (\d+) earlier messages? (?:is|are) left out here to fit the context window \(about \d+k tokens\)\. Nothing is deleted/;

/** Each compiled message by the number its text starts with, a note as `-count`, anything else as its text. */
const shape = (messages: Array<{ content: ContentBlock[] }>): Array<number | string> => messages.map((m) => {
  const text = textOf(m);
  const note = NOTE.exec(text);
  return note ? -Number(note[1]) : /^m(\d+) /.exec(text) ? Number(/^m(\d+) /.exec(text)![1]) : text;
});

async function withStore(
  config: AutobiographicalOptions,
  run: (o: { manager: ContextManager; strategy: Seeded; ids: string[]; add: (content?: ContentBlock[]) => void; reopen: () => Promise<void> }) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'cm-elide-'));
  const open = async () => {
    const strategy = new Seeded({
      adaptiveResolution: true, overBudgetGraceRatio: 0, headWindowTokens: 300, recentWindowTokens: 600, overBudgetElideOldest: true, ...config,
    });
    return { strategy, manager: await ContextManager.open({ path: join(dir, 'store'), strategy }) };
  };
  const ids: string[] = [];
  const o = {
    ...await open(), ids,
    add: (content: ContentBlock[] = [words(ids.length)]) => { ids.push(o.manager.addMessage(ids.length % 2 ? 'a' : 'u', content)); },
    reopen: async () => { o.manager.close(); Object.assign(o, await open()); },
  };
  try {
    await run(o);
  } finally {
    o.manager.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('overBudgetElideOldest', () => {
  it('is off by default: the plan over the budget refuses the compile', () =>
    withStore({ overBudgetElideOldest: undefined }, async ({ manager, add }) => {
      for (let n = 0; n < 40; n++) add();
      await assert.rejects(manager.compile(BUDGET), (err: unknown) => err instanceof OverBudgetError && /Adaptive plan check/.test(err.message));
    }));

  it('leaves out one run after the head, says so in its place and to the host, and deletes nothing', () =>
    withStore({}, async ({ manager, ids, add }) => {
      for (let n = 0; n < 40; n++) add();
      const preview = manager.previewContext(BUDGET)!;
      const compiled = await manager.compile(BUDGET);
      const sent = shape(compiled.messages);
      const at = sent.findIndex((n) => Number(n) < 0);
      const left = -Number(sent[at]);
      assert.deepEqual(sent, [...ids.keys()].flatMap((n) => (n < at || n >= at + left ? [n] : n === at ? [-left] : [])));

      const stats = compiled.renderStats!;
      assert.equal(stats.leftOut?.messages, left);
      assert.deepEqual([preview.fits, preview.leftOut], [false, stats.leftOut], 'the preview tells it too, and no host takes it for a fit');
      assert.equal(preview.finalTokens, preview.headTokens + preview.middleTokens + preview.tailTokens);
      assert.ok(preview.finalTokens > BUDGET.maxTokens);
      assert.equal(stats.planVsActual!.delta, 0, 'the plan reported is the one sent, the note included');
      assert.ok(stats.planVsActual!.actual <= BUDGET.maxTokens * 0.9, 'down to the folding target');

      assert.deepEqual(manager.getAllMessages().map((m) => m.id), ids, 'the store holds every message');
      const whole = await manager.compile(WHOLE);
      assert.deepEqual(shape(whole.messages), [...ids.keys()], 'and a compile with room sends every one');
      assert.equal(whole.renderStats!.leftOut, undefined);
    }));

  for (const [name, config] of Object.entries({ 'flat-profile': {}, 'kv-unified': KV_UNIFIED })) {
    it(`${name}: keeps the cut while the plan fits with it, so new messages only append`, () =>
      withStore(config, async ({ manager, strategy, add }) => {
        for (let n = 0; n < 40; n++) add();
        const warned: string[] = [];
        const warn = console.warn;
        console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(' ')); };
        let previous: string[] = [];
        let moved = 0;
        try {
          for (let turn = 0; turn < 10; turn++) {
            const { messages, renderStats } = await manager.compile(BUDGET, undefined, { kvUnifiedImmutablePrefixHash: 'v1' });
            const texts = messages.map(textOf);
            if (!previous.every((text, i) => texts[i] === text)) moved++;
            previous = texts;
            if (config === KV_UNIFIED) {
              strategy.beginKvUnifiedSubmission({ submissionId: `s${turn}`, requestHash: `r${turn}`, layoutHash: `l${turn}` });
              const markers = messages.flatMap((m) => (m.cacheBreakpoint ? [m] : []))
                .map((_, ordinal) => ({ ordinal, prefixHash: `p${ordinal}`, estimatedOffset: ordinal + 1 }));
              strategy.reportKvUnifiedAccepted({ submissionId: `s${turn}`, acceptedAt: turn, wireReceipt: { requestHash: `r${turn}`, markers } });
              const { cache } = (strategy as unknown as { kvUnifiedReceipts: { cache: { layout: { units: Array<{ kind: string }> } } } }).kvUnifiedReceipts;
              assert.equal(cache.layout.units.filter((u) => u.kind === 'raw').length, renderStats!.middleRaw.messages + renderStats!.tail.messages,
                'the accepted layout holds the messages sent after the head, and no others');
            }
            add();
          }
        } finally {
          console.warn = warn;
        }
        assert.ok(moved >= 1 && moved <= 5, `the cut moved ${moved} times in 10 turns`);
        assert.deepEqual(warned.filter((line) => line.includes('[kv-unified]')), []);
      }));
  }

  it('holds the cut within the budget, not its grace', () =>
    withStore({ overBudgetGraceRatio: 0.2 }, async ({ manager, add }) => {
      for (let n = 0; n < 40; n++) add();
      for (let turn = 0; turn < 10; turn++) {
        const { leftOut, planVsActual } = (await manager.compile(BUDGET)).renderStats!;
        assert.ok(leftOut && planVsActual!.planned <= BUDGET.maxTokens, `turn ${turn}: ${planVsActual!.planned} tokens planned`);
        add();
      }
    }));

  it('leaves out raw messages before folded ones, and takes them back as their summary lands', () =>
    withStore({}, async ({ manager, strategy, ids, add }) => {
      for (let n = 0; n < 40; n++) add();
      strategy.seedL1('L1-old', ids.slice(1, 20));
      const first = shape((await manager.compile(BUDGET)).messages);
      assert.ok(first.includes('L1-old recalled'), 'the folded history stays');
      const at = first.findIndex((n) => Number(n) < 0);
      assert.equal(first[at + 1], 20 - Number(first[at]), 'the oldest raw messages are the ones left out');
      strategy.seedL1('L1-new', ids.slice(20, 34));
      const second = await manager.compile(BUDGET);
      assert.ok(shape(second.messages).includes('L1-new recalled'));
      assert.equal(second.renderStats!.leftOut, undefined);
    }));

  it('leaves out folded messages, oldest first, when the raw ones are not enough', () =>
    withStore({}, async ({ manager, strategy, ids, add }) => {
      for (let n = 0; n < 40; n++) add();
      for (let k = 0; k < 6; k++) strategy.seedL1(`L1-${k}`, ids.slice(2 + k * 6, 8 + k * 6), `L1-${k} ` + 'recalled '.repeat(250));
      const sent = shape((await manager.compile(BUDGET)).messages).map((n) => String(n).slice(0, 4));
      const recalled = [0, 1, 2, 3, 4, 5].filter((k) => sent.includes(`L1-${k}`));
      assert.ok(recalled.length > 0 && recalled.length < 6);
      assert.deepEqual(recalled, [0, 1, 2, 3, 4, 5].slice(-recalled.length), 'the newest summaries stay');
    }));

  it('keeps a tool call with its results, and a pinned one with its whole round', () =>
    withStore({}, async (o) => {
      const { ids, add } = o;
      add();
      add();
      for (let n = 2; n < 40; n += 2) {
        const id = `t${n}`;
        add([words(n), { type: 'tool_use', id, name: 'look', input: {} }]);
        add([{ type: 'tool_result', toolUseId: id, content: `m${n + 1} ` + 'word '.repeat(150) }]);
      }
      o.manager.pinRange(ids[6]!, ids[6]!);
      for (let maxTokens = 2_600; maxTokens < 3_400; maxTokens += 100) {
        await o.reopen(); // forgets the cut before, so each budget makes its own
        const { messages, renderStats } = await o.manager.compile({ maxTokens, reserveForResponse: 0 });
        assert.ok(renderStats!.leftOut, 'premise: some are left out');
        const blocks = messages.flatMap((m) => m.content);
        const calls = blocks.flatMap((b) => (b.type === 'tool_use' ? [b.id] : []));
        const results = blocks.flatMap((b) => (b.type === 'tool_result' ? [b] : []));
        assert.deepEqual(results.map((b) => b.toolUseId), calls);
        assert.ok(calls.includes('t6'), 'the pinned call');
        for (const b of results) assert.match(String(b.content), /^m\d+ word/, 'its own result, not a stub');
        assert.ok(!JSON.stringify(blocks).includes('omitted'));
      }
    }));

  it('never leaves out the newest message, though it alone outgrows the recent window', () =>
    withStore({}, async (o) => {
      for (let n = 0; n < 20; n++) o.add();
      o.add([{ type: 'text', text: 'word '.repeat(3_600) + 'the end' }]);
      let sent = 0;
      for (let maxTokens = 5_000; maxTokens <= 8_000; maxTokens += 200) {
        await o.reopen();
        try {
          assert.match(textOf((await o.manager.compile({ maxTokens, reserveForResponse: 0 })).messages.at(-1)!), /the end$/);
          sent++;
        } catch (err) {
          assert.match((err as Error).message, /Adaptive plan check/, `at ${maxTokens}`);
        }
      }
      assert.ok(sent > 5, `${sent} compiles went through`);
    }));

  it('leaves nothing out when dropping a provisional multiplier makes the plan fit', () =>
    withStore({}, async (o) => {
      for (let n = 0; n < 9; n++) o.add();
      await o.manager.compile(WHOLE);
      const { store, calibrationStateId } = o.strategy as unknown as { store: { setStateJson(id: string, value: unknown): void }; calibrationStateId: string };
      store.setStateJson(calibrationStateId, { multiplier: 1.7, at: 1 });
      await o.reopen();
      const compiled = await o.manager.compile(BUDGET);
      assert.deepEqual(shape(compiled.messages), [...o.ids.keys()]);
      assert.equal(compiled.renderStats!.calibration!.reset?.discardedMultiplier, 1.7);
    }));
});
