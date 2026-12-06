import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';

import { ContextManager, AutobiographicalStrategy } from '../src/index.js';
import type { Chunk } from '../src/strategies/autobiographical.js';
import type { StrategyContext, SummaryEntry } from '../src/types/index.js';

// A provider's policy block (membrane error, providerErrorCode 'cyber_policy')
// of a compression request: the blocked model is not sent the work again, and
// the work goes to compressionFallbackModel on its normal ladder, or is
// quarantined with category cyber. A model's own refusal is unchanged.

const BASE = './test-compression-policy-block';
const OWN = 'own-model';
const OTHER = 'other-model';
let sequence = 0;
const paths: string[] = [];
function freshPath(): string { const p = `${BASE}-${sequence++}`; paths.push(p); return p; }
after(() => { for (const p of paths) if (existsSync(p)) rmSync(p, { recursive: true, force: true }); });

const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const modelOf = (request: NormalizedRequest): string => String((request.config as { model?: unknown }).model);
const REFUSAL = { content: [], stopReason: 'refusal', usage: { inputTokens: 100, outputTokens: 0 } };
const ok = (t: string) => ({ content: [text(t)], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 37 } });
/** Membrane's forms of the block: an HTTP error typed safety or invalid_request, or an in-band one typed unknown. */
const blocked = (type: 'safety' | 'invalid_request' | 'unknown' = 'safety') => Object.assign(
  new Error('zz request blocked by usage policy'),
  { type, providerErrorCode: 'cyber_policy', retryable: false, ...(type === 'unknown' ? {} : { httpStatus: 400 }) },
);
/** The block, as an HTTP 400 typed invalid_request whose message mentions thinking. */
const blockedMentioningThinking = () => Object.assign(
  new Error('zz invalid_request: request blocked by usage policy (thinking)'),
  { type: 'invalid_request', providerErrorCode: 'cyber_policy', retryable: false, httpStatus: 400 },
);
const carriesThinking = (request: NormalizedRequest): boolean =>
  request.messages.some((message) => message.content.some((block) => block.type === 'thinking' || block.type === 'redacted_thinking'));
const overload = () => Object.assign(new Error('zz overloaded'), { type: 'server', httpStatus: 529, retryable: true });
/** An end_turn answer with reasoning the answering model signed. */
const okSigned = (t: string, signature: string) => ({
  content: [{ type: 'thinking', thinking: 'zz reasoning', signature } as ContentBlock, text(t)], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 37 },
});
type Answer = typeof REFUSAL | ReturnType<typeof ok> | ReturnType<typeof okSigned> | { throw: unknown };

/** Answers by model: each model's answers in order, the last one repeating. */
function byModel(script: Record<string, Answer[]>) {
  const calls: NormalizedRequest[] = [];
  const asked: Record<string, number> = {};
  return {
    calls,
    models: () => calls.map(modelOf),
    membrane: {
      complete: async (request: NormalizedRequest) => {
        calls.push(structuredClone(request));
        const model = modelOf(request);
        const plan = script[model];
        assert.ok(plan, `no script for model ${model}`);
        const n = asked[model] = (asked[model] ?? 0) + 1;
        const answer = plan[Math.min(n, plan.length) - 1]!;
        if ('throw' in answer) throw answer.throw;
        return answer;
      },
    } as never,
  };
}

class ProbeStrategy extends AutobiographicalStrategy {
  seed(entry: SummaryEntry): void { this.pushSummary(entry); }
  qMerge(level: number, sourceIds: string[]): void { this.enqueueMerge({ level, sourceIds }); }
  run(chunk: Chunk, ctx: StrategyContext): Promise<void> { return this.compressChunkHierarchical(chunk, ctx); }
  entries(): SummaryEntry[] { return [...this.summaries]; }
  queue() { return this.mergeQueue.map((item) => ({ ...item })); }
  pause(): unknown { return (this as unknown as { compressionPause: unknown }).compressionPause; }
}
function managerContext(manager: ContextManager): StrategyContext {
  return (manager as unknown as { createStrategyContext(): StrategyContext }).createStrategyContext();
}

function l1Config(fallbackModel?: string) {
  return {
    compressionModel: OWN, targetChunkTokens: 100, recentWindowTokens: 0, headWindowTokens: 0,
    autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99, quarantineAlarmIntervalMs: 0,
    compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true, compressionSplitFallback: true,
    ...(fallbackModel ? { compressionFallbackModel: fallbackModel } : {}),
  } as never;
}
function chunkOf(manager: ContextManager, ids: string[]): Chunk {
  const want = new Set(ids);
  return { index: 7, startIndex: 2, endIndex: 2 + ids.length, messages: managerContext(manager).messageStore.getAll().filter((m) => want.has(m.id)), tokens: 100, compressed: false };
}
async function buildL1(membrane: unknown, fallbackModel?: string, path = freshPath(), options: { carrier?: boolean; split?: boolean } = {}) {
  const strategy = new ProbeStrategy({ ...(l1Config(fallbackModel) as object), ...(options.split === false ? { compressionSplitFallback: false } : {}) } as never);
  const manager = await ContextManager.open({ path, strategy, membrane: membrane as never });
  const earlier = [0, 1].map((i) => manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`earlier-${i} ` + 'substantive '.repeat(12))]));
  strategy.seed({
    id: 'L1-100', level: 1, content: 'authored L1-100', tokens: 20, sourceLevel: 0, sourceIds: earlier, sourceRange: { first: earlier[0]!, last: earlier[1]! }, created: 100,
    // A recall pair whose reasoning carrier the compression model signed.
    ...(options.carrier ? { responseContent: [{ type: 'thinking', thinking: 'zz own reasoning', signature: 'zz-sig-own' } as ContentBlock, text('authored L1-100')] } : {}),
  });
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) ids.push(manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`raw-${i} ` + 'substantive '.repeat(12))]));
  return { manager, strategy, ids, path, target: chunkOf(manager, ids) };
}
const quarantined = (strategy: ProbeStrategy) => {
  const inspection = strategy.inspectCompressionRefusalQuarantine();
  assert.equal(inspection.status, 'ok');
  return inspection.status === 'ok' ? inspection.records : [];
};

describe('policy block: L1', () => {
  it('with a fallback configured, the fallback gets the work on its ladder and the blocked model is sent nothing more', async () => {
    for (const type of ['safety', 'invalid_request', 'unknown'] as const) {
      const mock = byModel({ [OWN]: [{ throw: blocked(type) }, ok('must not be asked')], [OTHER]: [ok('memory by the fallback')] });
      const fx = await buildL1(mock.membrane, OTHER);
      await fx.strategy.run(fx.target, managerContext(fx.manager));

      assert.deepEqual(mock.models(), [OWN, OTHER], `${type}: one send to the blocked model, then the fallback's canonical`);
      const entry = fx.strategy.entries().at(-1)!;
      assert.equal(entry.content, 'memory by the fallback', type);
      assert.equal(entry.provenance?.model, OTHER, type);
      assert.equal(fx.target.compressed, true, type);
      assert.equal(quarantined(fx.strategy).length, 0, `${type}: nothing is quarantined`);
      assert.equal(fx.strategy.pause(), null, `${type}: no lane pause`);
      await fx.manager.close();
    }
  });

  it("the fallback model refuses: it is given the normal ladder, and the blocked model's rungs are still skipped", async () => {
    const mock = byModel({ [OWN]: [{ throw: blocked() }, ok('must not be asked')], [OTHER]: [REFUSAL, ok('memory from source-only')] });
    const fx = await buildL1(mock.membrane, OTHER);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(mock.models(), [OWN, OTHER, OTHER], "the fallback's canonical, then its source-only-final");
    assert.equal(fx.strategy.entries().at(-1)!.content, 'memory from source-only');
    await fx.manager.close();
  });

  it('no fallback, or the fallback is the blocked model: quarantined with category cyber, after the one send', async () => {
    for (const fallback of [undefined, OWN]) {
      const mock = byModel({ [OWN]: [{ throw: blocked() }, ok('must not be asked')] });
      const fx = await buildL1(mock.membrane, fallback);
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN], `fallback ${fallback}: no other rung is sent`);
      const records = quarantined(fx.strategy);
      assert.equal(records.length, 1);
      assert.equal(records[0]!.recordedCategory, 'cyber');
      assert.equal(fx.strategy.pause(), null);
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.equal(mock.calls.length, 1, 'the quarantine holds: no further call');
      await fx.manager.close();
    }
  });

  it('the fallback blocks too: quarantined with category cyber, and neither model is asked again', async () => {
    const mock = byModel({ [OWN]: [{ throw: blocked() }, ok('must not be asked')], [OTHER]: [{ throw: blocked('unknown') }, ok('must not be asked')] });
    const fx = await buildL1(mock.membrane, OTHER);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(mock.models(), [OWN, OTHER]);
    const records = quarantined(fx.strategy);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.recordedCategory, 'cyber');
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 2, 'no further call');
    await fx.manager.close();
  });

  it("a model's own refusal is unchanged: its ladder runs, and the quarantine records no category", async () => {
    const mock = byModel({ [OWN]: [REFUSAL] });
    const fx = await buildL1(mock.membrane);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.ok(mock.models().length > 2, 'canonical, source-only-final and the split pieces are all sent');
    assert.ok(mock.models().every((model) => model === OWN));
    const records = quarantined(fx.strategy);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.recordedCategory, null);
    await fx.manager.close();
  });

  it('a block whose message mentions thinking, on a carrier-bearing request, is a block: no stripped retry to the blocked model', async () => {
    const mock = byModel({ [OWN]: [{ throw: blockedMentioningThinking() }, ok('must not be asked')], [OTHER]: [ok('memory by the fallback')] });
    const fx = await buildL1(mock.membrane, OTHER, freshPath(), { carrier: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.ok(carriesThinking(mock.calls[0]!), 'the premise: the blocked request carried reasoning');
    assert.deepEqual(mock.models(), [OWN, OTHER], 'one send to the blocked model, then the fallback');
    assert.equal(fx.strategy.entries().at(-1)!.content, 'memory by the fallback');
    await fx.manager.close();
  });

  it('a block on the ordinary fallback-model rung quarantines with category cyber: no split mints', async () => {
    const mock = byModel({ [OWN]: [REFUSAL, REFUSAL, ok('a split piece')], [OTHER]: [{ throw: blocked() }, ok('must not be asked')] });
    const fx = await buildL1(mock.membrane, OTHER);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(mock.models(), [OWN, OWN, OTHER], 'canonical, source-only-final, then the fallback rung; no split pieces');
    assert.equal(fx.target.compressed, false);
    assert.equal(fx.strategy.entries().length, 1, 'nothing minted');
    const records = quarantined(fx.strategy);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.recordedCategory, 'cyber');
    await fx.manager.close();
  });

  describe('a skipped split piece takes no split window slot', () => {
    /** buildL1, with the split window capped, and a second chunk of four messages. */
    async function buildTwo(membrane: unknown, windowCap: number) {
      const strategy = new ProbeStrategy({ ...(l1Config() as object), compressionSplitMaxCallsPer10Min: windowCap } as never);
      const manager = await ContextManager.open({ path: freshPath(), strategy, membrane: membrane as never });
      const chunk = (index: number): Chunk => {
        const ids: string[] = [];
        for (let i = 0; i < 4; i++) ids.push(manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`raw-${index}-${i} ` + 'substantive '.repeat(12))]));
        return { ...chunkOf(manager, ids), index };
      };
      return { manager, strategy, first: chunk(7), second: chunk(8) };
    }

    it('window cap 2: after a block, an ordinary refusal still mints by split, as on main', async () => {
      const mock = byModel({ [OWN]: [{ throw: blocked() }, REFUSAL, REFUSAL, ok('a split piece')] });
      const fx = await buildTwo(mock.membrane, 2);
      await fx.strategy.run(fx.first, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN], 'the block: one send');
      assert.equal(quarantined(fx.strategy)[0]?.recordedCategory, 'cyber');
      await fx.strategy.run(fx.second, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN, OWN, OWN, OWN, OWN], 'canonical, source-only-final, then two split pieces');
      assert.equal(fx.second.compressed, true, 'the split rung minted, with no window wait');
      assert.equal(fx.strategy.pause(), null);
      await fx.manager.close();
    });

    it('window cap 1: a second blocked chunk is quarantined, not held for the window', async () => {
      const mock = byModel({ [OWN]: [{ throw: blocked() }] });
      const fx = await buildTwo(mock.membrane, 1);
      await fx.strategy.run(fx.first, managerContext(fx.manager));
      await fx.strategy.run(fx.second, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN, OWN], 'one send per chunk');
      const records = quarantined(fx.strategy);
      assert.equal(records.length, 2, 'both chunks are quarantined');
      assert.deepEqual(records.map((r) => r.recordedCategory), ['cyber', 'cyber']);
      assert.equal(fx.strategy.pause(), null);
      await fx.manager.close();
    });
  });

  it("with the fallback equal to the compression model, an ordinary refusal keeps main's whole-chunk retry", async () => {
    const mock = byModel({ [OWN]: [REFUSAL, REFUSAL, ok('memory from the fallback rung')] });
    const fx = await buildL1(mock.membrane, OWN, freshPath(), { split: false });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(mock.models(), [OWN, OWN, OWN], 'canonical, source-only-final, then the fallback-model rung');
    assert.deepEqual(mock.calls[2], mock.calls[0], 'the fallback rung resends the canonical request');
    const entry = fx.strategy.entries().at(-1)!;
    assert.equal(entry.content, 'memory from the fallback rung');
    assert.equal(fx.target.compressed, true);
    assert.equal(quarantined(fx.strategy).length, 0);
    await fx.manager.close();
  });

  it('an L1 the fallback writes after a block keeps no reasoning the fallback signed', async () => {
    const mock = byModel({ [OWN]: [{ throw: blocked() }], [OTHER]: [okSigned('memory by the fallback', 'zz-sig-other')] });
    const fx = await buildL1(mock.membrane, OTHER);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const entry = fx.strategy.entries().at(-1)!;
    assert.equal(entry.content, 'memory by the fallback');
    assert.equal(entry.provenance?.model, OTHER);
    assert.equal(entry.responseContent, undefined, 'no carrier signed by another model is stored for replay');
    await fx.manager.close();
  });

  it('a recorded block outlasts a restart: the chunk goes straight to the fallback model', async () => {
    const first = byModel({ [OWN]: [{ throw: blocked() }], [OTHER]: [{ throw: overload() }] });
    const a = await buildL1(first.membrane, OTHER);
    await assert.rejects(a.strategy.run(a.target, managerContext(a.manager)), /zz overloaded/);
    assert.deepEqual(first.models(), [OWN, OTHER]);
    assert.equal(a.target.compressed, false);
    await a.manager.close();

    const second = byModel({ [OWN]: [ok('must not be asked')], [OTHER]: [ok('memory after the restart')] });
    const strategy = new ProbeStrategy(l1Config(OTHER));
    const manager = await ContextManager.open({ path: a.path, strategy, membrane: second.membrane as never });
    const target = chunkOf(manager, a.ids);
    assert.equal(target.messages.length, 4);
    await strategy.run(target, managerContext(manager));
    assert.deepEqual(second.models(), [OTHER], 'the blocked model is not sent the chunk');
    assert.equal(strategy.entries().at(-1)!.content, 'memory after the restart');
    assert.equal(strategy.entries().at(-1)!.provenance?.model, OTHER);
    await manager.close();
  });

  it('a block outlasts the quarantine: a new family of the chunk (an edited recall) is not sent to the blocked model', async () => {
    const mock = byModel({ [OWN]: [{ throw: blocked() }, ok('must not be asked')] });
    const fx = await buildL1(mock.membrane);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(mock.models(), [OWN]);
    assert.equal(quarantined(fx.strategy).length, 1);
    fx.manager.editSummaryText('L1-100', 'edited recall', { by: 'operator' } as never, { apply: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(mock.models(), [OWN], 'the blocked model is not sent the chunk again');
    const records = quarantined(fx.strategy);
    assert.equal(records.length, 2, 'the premise: the edit made a new family, quarantined in turn');
    assert.ok(records.every((record) => record.recordedCategory === 'cyber'));
    await fx.manager.close();
  });

  it('a block outlasts the quarantine: reopened with a fallback added, the chunk goes to the fallback only', async () => {
    const first = byModel({ [OWN]: [{ throw: blocked() }] });
    const a = await buildL1(first.membrane);
    await a.strategy.run(a.target, managerContext(a.manager));
    assert.deepEqual(first.models(), [OWN]);
    assert.equal(quarantined(a.strategy).length, 1);
    await a.manager.close();

    const second = byModel({ [OWN]: [ok('must not be asked')], [OTHER]: [ok('memory by the fallback')] });
    const strategy = new ProbeStrategy(l1Config(OTHER));
    const manager = await ContextManager.open({ path: a.path, strategy, membrane: second.membrane as never });
    await strategy.run(chunkOf(manager, a.ids), managerContext(manager));
    assert.deepEqual(second.models(), [OTHER], 'the blocked model is not sent the chunk');
    assert.equal(strategy.entries().at(-1)!.content, 'memory by the fallback');
    await manager.close();
  });

  it('an operator clear of the quarantine ends the record: the chunk is sent to the compression model again', async () => {
    const mock = byModel({ [OWN]: [{ throw: blocked() }, ok('memory after the clear')] });
    const fx = await buildL1(mock.membrane);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const [record] = quarantined(fx.strategy);
    assert.ok(record);
    await fx.strategy.clearCompressionRefusalQuarantine(record.key);
    assert.equal(quarantined(fx.strategy).length, 0);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(mock.models(), [OWN, OWN]);
    assert.equal(fx.strategy.entries().at(-1)!.content, 'memory after the clear');
    await fx.manager.close();
  });
});

function mergeStrategy(options: Record<string, unknown>): ProbeStrategy {
  return new ProbeStrategy({
    compressionModel: OWN, hierarchical: true, targetChunkTokens: 100_000, recentWindowTokens: 0, headWindowTokens: 0,
    autoTickOnNewMessage: false, mergeThreshold: 99, quarantineAlarmIntervalMs: 0, mergeAttemptLimit: 3,
    ...options,
  } as never);
}
async function buildMerge(membrane: unknown, options: Record<string, unknown> = {}, path = freshPath(), shape: { carrier?: boolean } = {}) {
  const strategy = mergeStrategy(options);
  const manager = await ContextManager.open({ path, strategy, membrane: membrane as never });
  const ids: string[] = [];
  for (let i = 0; i < (shape.carrier ? 6 : 4); i++) ids.push(manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`raw-${i} ` + 'substance '.repeat(10))]));
  const l1 = (id: string, a: number, b: number, carrier = false): SummaryEntry => ({
    id, level: 1, content: `authored ${id}`, tokens: 20, sourceLevel: 0,
    sourceIds: [ids[a]!, ids[b]!], sourceRange: { first: ids[a]!, last: ids[b]! }, created: 1,
    // A recall pair whose reasoning carrier the compression model signed.
    ...(carrier ? { responseContent: [{ type: 'thinking', thinking: 'zz own reasoning', signature: 'zz-sig-own' } as ContentBlock, text(`authored ${id}`)] } : {}),
  });
  // An earlier L1 with its reasoning: the merge's request recalls it ahead of its sources.
  if (shape.carrier) {
    strategy.seed(l1('L1-099', 0, 1, true));
    ids.splice(0, 2);
  }
  strategy.seed(l1('L1-100', 0, 1));
  strategy.seed(l1('L1-101', 2, 3));
  strategy.qMerge(2, ['L1-100', 'L1-101']);
  const tick = async (times: number) => { for (let i = 0; i < times; i++) await strategy.tick(managerContext(manager)); };
  return { manager, strategy, tick, path };
}

describe('policy block: merges', () => {
  it('with a fallback configured, the entry moves to the fallback model and the blocked model is sent nothing more', async () => {
    const mock = byModel({ [OWN]: [{ throw: blocked('unknown') }, ok('must not be asked')], [OTHER]: [ok('merged by the fallback')] });
    const fx = await buildMerge(mock.membrane, { compressionFallbackModel: OTHER });
    await fx.tick(1);
    assert.deepEqual(mock.models(), [OWN]);
    assert.equal(fx.strategy.pause(), null, 'no lane pause');
    const entry = fx.strategy.queue()[0]!;
    assert.equal(entry.fallbackModel, true);
    assert.equal(entry.blockedModel, OWN);
    assert.equal(entry.attempts, 0, "the fallback model's attempts start afresh");
    await fx.tick(2);
    assert.deepEqual(mock.models(), [OWN, OTHER]);
    const parent = fx.strategy.entries().find((s) => s.level === 2)!;
    assert.equal(parent.content, 'merged by the fallback');
    assert.equal(parent.provenance?.model, OTHER);
    await fx.manager.close();
  });

  it('the fallback refuses: it gets the normal attempts, and the record carries the final rejection\'s category (none)', async () => {
    const mock = byModel({ [OWN]: [{ throw: blocked() }], [OTHER]: [REFUSAL] });
    const fx = await buildMerge(mock.membrane, { compressionFallbackModel: OTHER });
    await fx.tick(6);
    assert.deepEqual(mock.models(), [OWN, OTHER, OTHER, OTHER]);
    const status = fx.strategy.getMergeQuarantineStatus();
    assert.equal(status.count, 1);
    assert.equal(status.records[0]!.lastOutcome, 'refusal');
    assert.equal(status.records[0]!.lastRefusalCategory, undefined);
    await fx.manager.close();
  });

  it('no fallback, the fallback is the blocked model, or the fallback blocks too: quarantined with category cyber', async () => {
    const cases: Array<[string, Record<string, unknown>, Record<string, Answer[]>, string[]]> = [
      ['no fallback', {}, { [OWN]: [{ throw: blocked() }] }, [OWN]],
      ['the same model', { compressionFallbackModel: OWN }, { [OWN]: [{ throw: blocked() }] }, [OWN]],
      ['the fallback blocks', { compressionFallbackModel: OTHER }, { [OWN]: [{ throw: blocked() }], [OTHER]: [{ throw: blocked() }] }, [OWN, OTHER]],
    ];
    for (const [name, options, script, models] of cases) {
      const mock = byModel(script);
      const fx = await buildMerge(mock.membrane, options);
      await fx.tick(4);
      assert.deepEqual(mock.models(), models, name);
      const status = fx.strategy.getMergeQuarantineStatus();
      assert.equal(status.count, 1, name);
      assert.equal(status.records[0]!.lastRefusalCategory, 'cyber', name);
      assert.equal(fx.strategy.queue().length, 0, name);
      assert.equal(fx.strategy.pause(), null, name);
      await fx.manager.close();
    }
  });
  it('a block whose message mentions thinking, on a carrier-bearing merge, is a block: no stripped retry to the blocked model', async () => {
    for (const fallback of [OTHER, undefined]) {
      const mock = byModel({ [OWN]: [{ throw: blockedMentioningThinking() }, ok('must not be asked')], [OTHER]: [ok('merged by the fallback')] });
      const fx = await buildMerge(mock.membrane, fallback ? { compressionFallbackModel: fallback } : {}, freshPath(), { carrier: true });
      for (let i = 0; i < 4; i++) await fx.manager.tick();
      assert.ok(carriesThinking(mock.calls[0]!), 'the premise: the blocked request carried reasoning');
      if (fallback) {
        assert.deepEqual(mock.models(), [OWN, OTHER], 'one send to the blocked model, then the fallback');
        assert.equal(fx.strategy.entries().find((s) => s.level === 2)?.content, 'merged by the fallback');
      } else {
        assert.deepEqual(mock.models(), [OWN], 'one send to the blocked model');
        assert.equal(fx.strategy.entries().some((s) => s.level === 2), false, 'nothing minted');
        const status = fx.strategy.getMergeQuarantineStatus();
        assert.equal(status.count, 1);
        assert.equal(status.records[0]!.lastRefusalCategory, 'cyber');
      }
      await fx.manager.close();
    }
  });

  it('a merge reopened without its fallback is not sent to the model that blocked it: quarantined with category cyber', async () => {
    const first = byModel({ [OWN]: [{ throw: blocked() }] });
    const a = await buildMerge(first.membrane, { compressionFallbackModel: OTHER });
    await a.tick(1);
    assert.deepEqual(first.models(), [OWN]);
    assert.equal(a.strategy.queue()[0]!.blockedModel, OWN, 'the premise: the block is on the queue entry');
    await a.manager.close();

    const second = byModel({ [OWN]: [ok('must not be asked')] });
    const strategy = mergeStrategy({});
    const manager = await ContextManager.open({ path: a.path, strategy, membrane: second.membrane as never });
    assert.equal(strategy.queue()[0]?.blockedModel, OWN, 'the premise: the entry is reloaded with its block');
    for (let i = 0; i < 3; i++) await strategy.tick(managerContext(manager));
    assert.deepEqual(second.models(), [], 'the blocked model is not sent the merge');
    const status = strategy.getMergeQuarantineStatus();
    assert.equal(status.count, 1);
    assert.equal(status.records[0]!.lastRefusalCategory, 'cyber');
    assert.equal(strategy.queue().length, 0);
    await manager.close();
  });
});
