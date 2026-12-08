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
/** A provider's stated wait of an hour: longer than the lane's backoff ceiling, a long hold (fallbackModelHeldUntil). */
const heldForAnHour = () => Object.assign(new Error('zz rate limited'), { type: 'rate_limit', httpStatus: 429, retryable: true, retryAfterMs: 3_600_000 });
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
  chunkList(): Chunk[] { return this.chunks; }
  splitAttempted() { return this.lastSplitAttempted; }
  link(child: SummaryEntry, parentId: string): void { this.setMergedInto(child, parentId); }
  /** The split-stitch outcomes recorded, in ladder progress and in quarantine records: their errorType. */
  splitReasons(): Array<string | undefined> {
    type Outcome = { curveLabel: string; errorType?: string };
    const self = this as unknown as {
      readCompressionFamilyProgress(): Map<string, { outcomes: Outcome[] }>;
      readCompressionQuarantineProjection(a: boolean, b: boolean): Map<string, { outcomes: Outcome[] }>;
    };
    return [...self.readCompressionFamilyProgress().values(), ...self.readCompressionQuarantineProjection(true, true).values()]
      .flatMap((entry) => entry.outcomes).filter((outcome) => outcome.curveLabel === 'split-stitch').map((outcome) => outcome.errorType);
  }
  /** compressChunkHierarchical, noting which of its callbacks it called. */
  runNoting(chunk: Chunk, ctx: StrategyContext, noted: string[]): Promise<void> {
    return this.compressChunkHierarchical(chunk, ctx, () => noted.push('quarantine-skip'), () => noted.push('request-stopped'), () => noted.push('joined-work-discarded'));
  }
}
/** Switch the manager to a fork of its branch in the gap after the strategy's blocked run settles, before the rerun. */
function switchBranchBeforeRerun(strategy: ProbeStrategy, manager: ContextManager): void {
  const fork = manager.getStore().createBranchAt('rerun-fork', manager.currentBranch().name, manager.getStore().currentSequence()).name;
  const self = strategy as unknown as { compressChunkOnce(...args: unknown[]): Promise<void> };
  const once = self.compressChunkOnce;
  self.compressChunkOnce = async function (this: unknown, ...args: unknown[]) {
    try {
      await once.apply(this, args);
    } catch (error) {
      if ((error as Error).name === 'CompressionModelBlocked') await manager.switchBranch(fork);
      throw error;
    }
  };
}
/** Make the store's branch read throw once, in the gap after the strategy's blocked run settles, before the rerun. */
function throwBranchReadBeforeRerun(strategy: ProbeStrategy, manager: ContextManager): void {
  const store = manager.getStore() as unknown as { currentBranch(): unknown };
  const self = strategy as unknown as { compressChunkOnce(...args: unknown[]): Promise<void> };
  const once = self.compressChunkOnce;
  self.compressChunkOnce = async function (this: unknown, ...args: unknown[]) {
    try {
      await once.apply(this, args);
    } catch (error) {
      if ((error as Error).name === 'CompressionModelBlocked') {
        const read = store.currentBranch;
        store.currentBranch = function (this: unknown) {
          store.currentBranch = read;
          throw new Error('zz branch read failed');
        };
      }
      throw error;
    }
  };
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

  it('a long hold of the fallback after a block decides its rung as on the fallback-model rung: quarantined, no lane pause', async () => {
    const mock = byModel({ [OWN]: [{ throw: blocked() }, ok('must not be asked')], [OTHER]: [{ throw: heldForAnHour() }] });
    const fx = await buildL1(mock.membrane, OTHER);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    // A decided canonical goes on to the ladder's one different request, source-only-final, which the hold decides too.
    assert.deepEqual(mock.models(), [OWN, OTHER, OTHER], "the blocked send, then the fallback's held canonical and source-only-final");
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 3, 'the quarantine holds: no further call');
    assert.equal(fx.strategy.pause(), null, 'the hold pauses no lane');
    const records = quarantined(fx.strategy);
    assert.equal(records.length, 1);
    // The fallback's ladder ended on its own outcomes (the hold), as when it refuses: no category.
    assert.equal(records[0]!.recordedCategory, null);
    assert.equal(fx.target.compressed, false);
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

  it("clearing one family's quarantine leaves another family's block: the chunk is not sent to the blocked model", async () => {
    const mock = byModel({ [OWN]: [{ throw: blocked() }, ok('must not be asked')] });
    const fx = await buildL1(mock.membrane);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const [first] = quarantined(fx.strategy);
    fx.manager.editSummaryText('L1-100', 'edited recall', { by: 'operator' } as never, { apply: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const records = quarantined(fx.strategy);
    assert.equal(records.length, 2, 'the premise: two families of the chunk, each quarantined');
    // The edited recall's family is cleared; the first family keeps its quarantine and its block.
    await fx.strategy.clearCompressionRefusalQuarantine(records.find((record) => record.key !== first!.key)!.key);
    assert.deepEqual(quarantined(fx.strategy).map((record) => record.key), [first!.key]);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(mock.models(), [OWN], "the other family's block holds: no send to the blocked model");
    await fx.manager.close();
  });

  it('both models blocked, all quarantines cleared: inspection is empty, and the next run starts on the fallback', async () => {
    const mock = byModel({ [OWN]: [{ throw: blocked() }, ok('must not be asked')], [OTHER]: [{ throw: blocked() }, ok('memory by the fallback')] });
    const fx = await buildL1(mock.membrane, OTHER);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(mock.models(), [OWN, OTHER]);
    for (const record of quarantined(fx.strategy)) await fx.strategy.clearCompressionRefusalQuarantine(record.key);
    assert.deepEqual(quarantined(fx.strategy), []);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(mock.models(), [OWN, OTHER, OTHER], 'the compression model\'s block outlasts the clear');
    assert.equal(fx.strategy.entries().at(-1)!.content, 'memory by the fallback');
    await fx.manager.close();
  });

  it('a branch switch after the block, before the rerun: the chunk is discarded, with no rerun on the branch switched to', async () => {
    const mock = byModel({ [OWN]: [{ throw: blocked() }], [OTHER]: [ok('must not be asked')] });
    const fx = await buildL1(mock.membrane, OTHER);
    switchBranchBeforeRerun(fx.strategy, fx.manager);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(fx.manager.currentBranch().name, 'rerun-fork', 'the premise: the branch moved');
    assert.deepEqual(mock.models(), [OWN], 'no rerun on the branch switched to');
    assert.ok(!fx.strategy.entries().some((entry) => entry.content === 'must not be asked'));
    await fx.manager.close();
  });

  describe('a block first met past the canonical request', () => {
    it('on source-only-final, with a fallback: the chunk goes to the fallback, with no failure or quarantine', async () => {
      // The fallback refuses its canonical: on its own ladder it goes on to its source-only-final,
      // where main's fallback rung would hand the split pieces back to the blocked model.
      const mock = byModel({ [OWN]: [REFUSAL, { throw: blocked() }, ok('must not be asked')], [OTHER]: [REFUSAL, ok('memory by the fallback')] });
      const fx = await buildL1(mock.membrane, OTHER);
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN, OWN, OTHER, OTHER], "canonical, source-only-final (blocked), then the fallback's canonical and source-only-final");
      assert.equal(fx.strategy.entries().at(-1)!.content, 'memory by the fallback');
      assert.equal(fx.target.compressed, true);
      assert.equal(quarantined(fx.strategy).length, 0);
      assert.equal(fx.strategy.pause(), null);
      await fx.manager.close();
    });

    it('on source-only-final, with no fallback: quarantined with category cyber, and no split piece is sent or counted', async () => {
      const mock = byModel({ [OWN]: [REFUSAL, { throw: blocked() }, ok('must not be asked')] });
      const fx = await buildL1(mock.membrane);
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN, OWN]);
      assert.equal(fx.target.compressed, false);
      const records = quarantined(fx.strategy);
      assert.equal(records.length, 1);
      assert.equal(records[0]!.recordedCategory, 'cyber');
      const split = fx.strategy.splitAttempted();
      assert.equal(split?.calls, 0, 'the skipped piece took no call');
      assert.equal(split?.errors, 0, 'nor counts as an error');
      assert.deepEqual(fx.strategy.splitReasons(), ['cyber_policy:not-sent']);
      assert.equal(fx.strategy.pause(), null);
      await fx.manager.close();
    });

    it('on a split piece, with a fallback: the chunk goes to the fallback, with no failure or quarantine', async () => {
      const mock = byModel({
        [OWN]: [REFUSAL, REFUSAL, { throw: blocked() }, ok('must not be asked')],
        [OTHER]: [REFUSAL, ok('memory by the fallback')],
      });
      const fx = await buildL1(mock.membrane, OTHER);
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN, OWN, OTHER, OWN, OTHER],
        "canonical, source-only-final, the fallback rung, a split piece (blocked), then the fallback's own ladder");
      // The fallback's ladder doesn't reach its split rung: the receipt is the blocked piece's.
      const split = fx.strategy.splitAttempted();
      assert.equal(split?.calls, 1, 'the blocked piece took its call');
      assert.equal(split?.errors, 1, 'and counts as an error');
      assert.equal(split?.complete, false);
      assert.equal(fx.strategy.entries().at(-1)!.content, 'memory by the fallback');
      assert.equal(fx.target.compressed, true);
      assert.equal(quarantined(fx.strategy).length, 0);
      assert.equal(fx.strategy.pause(), null);
      await fx.manager.close();
    });

    it("on a split piece, with a fallback that then fails: the piece's cyber_policy split outcome is kept", async () => {
      const mock = byModel({ [OWN]: [REFUSAL, REFUSAL, { throw: blocked() }, ok('must not be asked')], [OTHER]: [REFUSAL, { throw: overload() }] });
      const fx = await buildL1(mock.membrane, OTHER);
      await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), /zz overloaded/);
      assert.deepEqual(mock.models(), [OWN, OWN, OTHER, OWN, OTHER]);
      // Nothing minted, so the blocked family's progress stands (a mint ends it).
      assert.deepEqual(fx.strategy.splitReasons(), ['cyber_policy'], "the blocked piece's split outcome is recorded");
      assert.deepEqual(fx.strategy.splitAttempted(), { calls: 1, refused: 0, errors: 1, inputTokens: 0, outputTokens: 0, complete: false });
      await fx.manager.close();
    });

    it('on a split piece, with no fallback: quarantined with category cyber, and no further piece is sent', async () => {
      const mock = byModel({ [OWN]: [REFUSAL, REFUSAL, { throw: blocked('unknown') }, ok('must not be asked')] });
      const fx = await buildL1(mock.membrane);
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN, OWN, OWN]);
      assert.equal(fx.target.compressed, false);
      const records = quarantined(fx.strategy);
      assert.equal(records.length, 1);
      assert.equal(records[0]!.recordedCategory, 'cyber');
      assert.deepEqual(fx.strategy.splitReasons(), ['cyber_policy']);
      assert.equal(fx.strategy.splitAttempted()?.errors, 1);
      assert.equal(fx.strategy.pause(), null);
      await fx.manager.close();
    });
  });

  describe('with recall variants enabled', () => {
    /** Two L2 recalls over four L1s, then a chunk of four messages: the ladder has recall variants (expand:L2-…) after the canonical. */
    async function buildRecall(membrane: unknown, fallbackModel?: string) {
      const strategy = new ProbeStrategy({ ...(l1Config(fallbackModel) as object), compressionRefusalCurveFallbacks: 2 } as never);
      const manager = await ContextManager.open({ path: freshPath(), strategy, membrane: membrane as never });
      const earlier: string[] = [];
      for (let i = 0; i < 8; i++) earlier.push(manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`earlier-${i} ` + 'substantive '.repeat(12))]));
      const entry = (id: string, level: number, sourceIds: string[], first: string, last: string): SummaryEntry => ({
        id, level, content: `authored ${id}`, tokens: 20, sourceLevel: level - 1, sourceIds, sourceRange: { first, last }, created: Number(id.replace(/\D/g, '')),
      });
      const children = [0, 2, 4, 6].map((at, i) => entry(`L1-10${i}`, 1, [earlier[at]!, earlier[at + 1]!], earlier[at]!, earlier[at + 1]!));
      for (const child of children) strategy.seed(child);
      const parents = [entry('L2-200', 2, ['L1-100', 'L1-101'], earlier[0]!, earlier[3]!), entry('L2-201', 2, ['L1-102', 'L1-103'], earlier[4]!, earlier[7]!)];
      for (const parent of parents) strategy.seed(parent);
      children.forEach((child, i) => strategy.link(child, parents[i < 2 ? 0 : 1]!.id));
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) ids.push(manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`raw-${i} ` + 'substantive '.repeat(12))]));
      return { manager, strategy, ids, target: chunkOf(manager, ids) };
    }
    const recalls = (request: NormalizedRequest): string[] => request.messages.flatMap((message) => message.content.flatMap((block) =>
      block.type === 'text' ? [/^\[CM\] Recall memory (.+)\.$/.exec(block.text)?.[1]].filter((id): id is string => id !== undefined) : []));

    it('a block first met on a recall variant goes to the fallback, whose ladder reaches split-stitch; the blocked model is not asked again', async () => {
      const mock = byModel({
        [OWN]: [REFUSAL, { throw: blocked() }, ok('must not be asked')],
        // The fallback refuses its canonical, both variants and source-only-final: its split pieces answer.
        [OTHER]: [REFUSAL, REFUSAL, REFUSAL, REFUSAL, ok('a split piece')],
      });
      const fx = await buildRecall(mock.membrane, OTHER);
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN, OWN, OTHER, OTHER, OTHER, OTHER, OTHER, OTHER],
        "canonical, a variant (blocked), then the fallback's canonical, two variants, source-only-final and two split pieces");
      assert.deepEqual(mock.calls.map(recalls), [
        ['L2-200', 'L2-201'], ['L2-200', 'L1-102', 'L1-103'],
        ['L2-200', 'L2-201'], ['L2-200', 'L1-102', 'L1-103'], ['L1-100', 'L1-101', 'L2-201'],
        [], [], [],
      ], 'the premise: the block came on a recall variant, and the fallback ran its own variants');
      const entry = fx.strategy.entries().at(-1)!;
      assert.equal(entry.content, 'a split piece\n\na split piece', 'split-stitch wrote the memory');
      assert.equal(entry.provenance?.model, OTHER);
      assert.equal(fx.target.compressed, true);
      assert.deepEqual(fx.strategy.splitAttempted(), { calls: 2, refused: 0, errors: 0, inputTokens: 200, outputTokens: 74, complete: true });
      assert.equal(quarantined(fx.strategy).length, 0);
      assert.equal(fx.strategy.pause(), null);
      await fx.manager.close();
    });

    it('a block first met on a recall variant, with no fallback: quarantined with category cyber, and nothing more is sent', async () => {
      const mock = byModel({ [OWN]: [REFUSAL, { throw: blocked('unknown') }, ok('must not be asked')] });
      const fx = await buildRecall(mock.membrane);
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN, OWN], 'no later variant, source-only-final or split piece is sent');
      assert.deepEqual(mock.calls.map(recalls), [['L2-200', 'L2-201'], ['L2-200', 'L1-102', 'L1-103']], 'the premise: the block came on a recall variant');
      assert.equal(fx.target.compressed, false);
      const records = quarantined(fx.strategy);
      assert.equal(records.length, 1);
      assert.equal(records[0]!.recordedCategory, 'cyber');
      assert.deepEqual(fx.strategy.splitReasons(), ['cyber_policy:not-sent']);
      assert.equal(fx.strategy.pause(), null);
      await fx.manager.close();
    });
  });

  describe("the detector's boundary", () => {
    it('cyber_policy on a transient error type is a transient failure: the lane pauses, and nothing moves to the fallback', async () => {
      const serverBlock = Object.assign(new Error('zz cyber_policy on a server error'), { type: 'server', providerErrorCode: 'cyber_policy', httpStatus: 500, retryable: true });
      const mock = byModel({ [OWN]: [{ throw: serverBlock }], [OTHER]: [ok('must not be asked')] });
      const fx = await buildL1(mock.membrane, OTHER);
      await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), /zz cyber_policy on a server error/);
      assert.deepEqual(mock.models(), [OWN]);
      assert.notEqual(fx.strategy.pause(), null, 'the lane pauses');
      assert.equal(quarantined(fx.strategy).length, 0);
      await fx.manager.close();
    });

    it('a safety or invalid_request error with another provider code, or none, is an ordinary provider error', async () => {
      for (const code of ['other_policy', undefined]) {
        for (const type of ['safety', 'invalid_request'] as const) {
          const error = Object.assign(new Error('zz rejected'), { type, retryable: false, httpStatus: 400, ...(code ? { providerErrorCode: code } : {}) });
          const mock = byModel({ [OWN]: [{ throw: error }], [OTHER]: [ok('must not be asked')] });
          const fx = await buildL1(mock.membrane, OTHER);
          await fx.strategy.run(fx.target, managerContext(fx.manager));
          const name = `${type}, code ${code}`;
          assert.deepEqual(mock.models(), [OWN, OWN], `${name}: the error is met on canonical and source-only-final; nothing goes to the fallback`);
          const records = quarantined(fx.strategy);
          assert.equal(records.length, 1, name);
          assert.equal(records[0]!.recordedCategory, null, name);
          await fx.manager.close();
        }
      }
    });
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

  it('a long hold of the fallback after a block ends its attempts at once, as on the fallback-model rung: quarantined, no pause', async () => {
    const mock = byModel({ [OWN]: [{ throw: blocked() }, ok('must not be asked')], [OTHER]: [{ throw: heldForAnHour() }, ok('must not be asked')] });
    const fx = await buildMerge(mock.membrane, { compressionFallbackModel: OTHER, mergeAttemptLimit: 5 });
    await fx.tick(6);
    assert.deepEqual(mock.models(), [OWN, OTHER], 'the held fallback is not asked again');
    const status = fx.strategy.getMergeQuarantineStatus();
    assert.equal(status.count, 1);
    assert.equal(status.records[0]!.attempts, 1);
    assert.match(status.records[0]!.lastErrorType ?? '', /^persistent-/);
    assert.equal(fx.strategy.queue().length, 0);
    assert.equal(fx.strategy.pause(), null, 'the hold pauses no lane');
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
      const warned: string[] = [];
      const original = console.warn;
      console.warn = (...parts: unknown[]) => { warned.push(parts.map(String).join(' ')); };
      try { await fx.tick(4); } finally { console.warn = original; }
      assert.deepEqual(mock.models(), models, name);
      assert.ok(warned.some((line) => line.includes(`merge blocked by provider policy (cyber_policy) for ${models.at(-1)}`) && !line.includes('its attempts go')),
        `${name}: a line names the model the quarantining block was met on`);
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
    const logged: string[] = [];
    const original = console.error;
    console.error = (...parts: unknown[]) => { logged.push(parts.map(String).join(' ')); };
    try {
      for (let i = 0; i < 3; i++) await strategy.tick(managerContext(manager));
    } finally { console.error = original; }
    assert.deepEqual(second.models(), [], 'the blocked model is not sent the merge');
    const status = strategy.getMergeQuarantineStatus();
    assert.equal(status.count, 1);
    assert.equal(status.records[0]!.lastRefusalCategory, 'cyber');
    assert.equal(status.records[0]!.attempts, 0, 'nothing was sent, so no attempt is counted');
    assert.equal(status.records[0]!.lastRequestHash, undefined, 'and no request hash is kept');
    assert.equal(strategy.queue().length, 0);
    const line = logged.find((l) => l.includes('[merge-quarantine]'));
    assert.match(line ?? '', /category=cyber/, 'the quarantine line names the category');
    assert.match(line ?? '', /clearing forgets the block/, 'and warns that a clear forgets the block');
    await manager.close();
  });
});

/** Two instances on one store, the second joining the first's in-flight L1 call, which the compression model blocks. */
async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/**
 * Count lookups in the compression in-flight registry that find a call
 * already in flight: a second instance joining it. The registry is
 * module-private, so this watches Map lookups by its key's shape (five
 * \u0000-joined parts, the second the quarantine ledger) that return a pending
 * result, as compression-recall-curve.test.ts does. Restore it before
 * anything else runs.
 */
function observeInFlightJoins(): { count: () => number; restore: () => void } {
  const realGet = Map.prototype.get;
  let joins = 0;
  Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown) {
    const value = realGet.call(this, key);
    if (
      typeof key === 'string' &&
      key.split('\u0000').length === 5 &&
      key.split('\u0000')[1]!.endsWith('autobio:compression-refusal-quarantine-events') &&
      value instanceof Promise
    ) joins++;
    return value;
  };
  return { count: () => joins, restore: () => { Map.prototype.get = realGet; } };
}

describe('policy block: a joined L1 call', () => {
  async function joined(other: (calls: number) => Promise<unknown>, options: { switchBeforeRerun?: boolean; throwBranchRead?: boolean } = {}) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const models: string[] = [];
    let otherCalls = 0;
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        const model = modelOf(request);
        models.push(model);
        if (model === OWN) {
          await gate;
          throw blocked();
        }
        return other(++otherCalls);
      },
    } as never;
    const first = await buildL1(membrane, OTHER, freshPath(), { split: false });
    if (options.switchBeforeRerun) switchBranchBeforeRerun(first.strategy, first.manager);
    if (options.throwBranchRead) throwBranchReadBeforeRerun(first.strategy, first.manager);
    const second = new ProbeStrategy({ ...(l1Config(OTHER) as object), compressionSplitFallback: false } as never);
    const secondManager = await ContextManager.open({ store: first.manager.getStore(), strategy: second, membrane });
    const secondChunk = chunkOf(secondManager, first.ids);
    const noted: string[] = [];
    const joins = observeInFlightJoins();
    let runs: Promise<PromiseSettledResult<void>[]>;
    try {
      runs = Promise.allSettled([
        first.strategy.run(first.target, managerContext(first.manager)),
        second.runNoting(secondChunk, managerContext(secondManager), noted),
      ]);
      // The blocked call is held until the second has joined it.
      await until(() => models.length >= 1 && joins.count() >= 1, 'the second instance joining the blocked call');
    } finally {
      joins.restore();
    }
    assert.deepEqual(models, [OWN], 'the premise: the waiter joined the one call, and sent none');
    release();
    // A waiter left pending fails the test rather than hanging it.
    let timer!: ReturnType<typeof setTimeout>;
    const hung = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('a run never settled')), 5_000); });
    const [producer, waiter] = await Promise.race([runs, hung]).finally(() => clearTimeout(timer));
    return { models, producer: producer!, waiter: waiter!, secondChunk, noted, branch: first.manager.currentBranch().name, close: async () => { await secondManager.close(); await first.manager.close(); } };
  }

  it("the waiter takes up the fallback's L1, which lands only after the block", async () => {
    const fx = await joined(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return ok('memory by the fallback');
    });
    assert.deepEqual(fx.models, [OWN, OTHER], 'one call to each model: the waiter sent none');
    assert.equal(fx.producer.status, 'fulfilled');
    assert.equal(fx.waiter.status, 'fulfilled');
    assert.equal(fx.secondChunk.compressed, true, "the waiter has the fallback's L1");
    await fx.close();
  });

  it("the fallback's failure reaches the waiter, which rethrows it", async () => {
    const fx = await joined(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw overload();
    });
    assert.deepEqual(fx.models, [OWN, OTHER]);
    assert.equal(fx.producer.status, 'rejected');
    assert.equal(fx.waiter.status, 'rejected', 'the waiter does not settle as a success');
    assert.match(String((fx.waiter as PromiseRejectedResult).reason), /zz overloaded/);
    await fx.close();
  });

  it('a fallback run that writes no L1 hands the chunk back to the waiter\'s tick', async () => {
    const fx = await joined(async () => REFUSAL);
    assert.equal(fx.producer.status, 'fulfilled');
    assert.equal(fx.waiter.status, 'fulfilled');
    assert.equal(fx.secondChunk.compressed, false);
    assert.deepEqual(fx.noted, ['joined-work-discarded'], 'the chunk goes back to its tick, to meet the quarantine itself');
    await fx.close();
  });

  it('a branch switch before the rerun settles the waiter as the blocked run would be: no rerun, no failure', async () => {
    const fx = await joined(async () => ok('must not be asked'), { switchBeforeRerun: true });
    assert.equal(fx.branch, 'rerun-fork', 'the premise: the branch moved');
    assert.deepEqual(fx.models, [OWN], 'nothing goes to the fallback');
    assert.equal(fx.producer.status, 'fulfilled');
    assert.equal(fx.waiter.status, 'fulfilled', 'the waiter is settled, not left waiting');
    assert.equal(fx.secondChunk.compressed, false);
    await fx.close();
  });

  it('a branch read that throws before the rerun rejects the producer and the waiter: neither is left pending', async () => {
    const fx = await joined(async () => ok('must not be asked'), { throwBranchRead: true });
    assert.deepEqual(fx.models, [OWN], 'nothing goes to the fallback');
    assert.equal(fx.producer.status, 'rejected');
    assert.match(String((fx.producer as PromiseRejectedResult).reason), /zz branch read failed/);
    assert.equal(fx.waiter.status, 'rejected', 'the waiter is settled with the failure, not left waiting');
    assert.match(String((fx.waiter as PromiseRejectedResult).reason), /zz branch read failed/);
    assert.equal(fx.secondChunk.compressed, false);
    await fx.close();
  });
});

describe('policy block: external work', () => {
  /** Chunks compressed by tick, each blocked for the compression model, with no fallback: all quarantined. */
  async function blockedStore() {
    const mock = byModel({ [OWN]: [{ throw: blocked() }] });
    const strategy = new ProbeStrategy(l1Config());
    const manager = await ContextManager.open({ path: freshPath(), strategy, membrane: mock.membrane });
    for (let i = 0; i < 12; i++) manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`raw-${i} ` + 'substantive '.repeat(12))]);
    await manager.compile();
    for (let i = 0; i < 4; i++) await manager.tick();
    return { mock, strategy, manager };
  }

  it("an L1's export and dry-run import reach the request as on main, writing nothing; the import applies", async () => {
    const fx = await blockedStore();
    const records = quarantined(fx.strategy);
    assert.ok(records.length >= 1 && records.every((record) => record.recordedCategory === 'cyber'), 'setup: blocked chunks are quarantined');
    const chunk = fx.strategy.chunkList().find((c) => !c.compressed && c.recordId !== undefined)!;
    assert.ok(chunk, 'setup: a quarantined chunk record');
    const sent = fx.mock.calls.length;
    const store = fx.manager.getStore();
    const before = store.currentSequence();

    const { item, request } = await fx.manager.exportMemoryRequest({ chunkRecordId: chunk.recordId! });
    assert.equal(modelOf(request), OWN, 'the request the chunk would be sent as');
    assert.equal(store.currentSequence(), before, 'the export writes nothing');

    const dry = await fx.manager.importExternalMemory(item, 'an operator memory', { by: 'operator' });
    assert.equal(dry.applied, false);
    assert.equal(store.currentSequence(), before, 'the dry run writes nothing');

    const applied = await fx.manager.importExternalMemory(item, 'an operator memory', { by: 'operator' }, { apply: true });
    assert.equal(applied.applied, true);
    assert.equal(fx.strategy.entries().find((s) => s.id === applied.summaryId)?.content, 'an operator memory');
    assert.equal(fx.mock.calls.length, sent, 'no provider call');
    await fx.manager.close();
  });

  it("a blocked merge's export and dry-run import reach the request as on main, writing nothing", async () => {
    const first = byModel({ [OWN]: [{ throw: blocked() }] });
    const a = await buildMerge(first.membrane, { compressionFallbackModel: OTHER });
    await a.tick(1);
    assert.equal(a.strategy.queue()[0]!.blockedModel, OWN, 'the premise: the block is on the queue entry');
    await a.manager.close();

    // Reopened without the fallback: the queued merge would go to the blocked model.
    const second = byModel({ [OWN]: [ok('must not be asked')] });
    const strategy = mergeStrategy({});
    const manager = await ContextManager.open({ path: a.path, strategy, membrane: second.membrane as never });
    const store = manager.getStore();
    const before = store.currentSequence();
    const { item, request } = await manager.exportMemoryRequest({ level: 2 });
    assert.equal(modelOf(request), OWN);
    assert.deepEqual(item.sourceIds, ['L1-100', 'L1-101']);
    const dry = await manager.importExternalMemory(item, 'an operator merge', { by: 'operator' });
    assert.equal(dry.applied, false);
    assert.equal(store.currentSequence(), before, 'nothing is written');
    assert.equal(strategy.queue()[0]?.attempts ?? 0, 0, 'no attempt is counted');
    assert.equal(strategy.getMergeQuarantineStatus().count, 0, 'nothing is quarantined');
    assert.deepEqual(second.models(), [], 'no provider call');
    await manager.close();
  });
  it("after a merge's block and one fallback refusal, export and import read no block: main's shape, and main's item imports", async () => {
    const mock = byModel({ [OWN]: [{ throw: blocked() }], [OTHER]: [REFUSAL] });
    const fx = await buildMerge(mock.membrane, { compressionFallbackModel: OTHER });
    await fx.tick(2);
    assert.deepEqual(mock.models(), [OWN, OTHER], 'setup: the block, then one refusal by the fallback');
    const entry = fx.strategy.queue()[0]!;
    assert.equal(entry.blockedModel, OWN, 'setup: the block is on the queue entry');
    assert.equal(entry.fallbackModel, true);
    assert.equal(entry.attempts, 1, 'setup: the fallback refusal counted an attempt');
    const sent = mock.calls.length;
    const store = fx.manager.getStore();
    const before = store.currentSequence();

    const { item, request } = await fx.manager.exportMemoryRequest({ level: 2 });
    assert.equal(store.currentSequence(), before, 'the export writes nothing');

    // Main reads no blockedModel (it has no such field): the same entry without it is main's state.
    const queued = (fx.strategy as unknown as { mergeQueue: Array<{ blockedModel?: string }> }).mergeQueue[0]!;
    delete queued.blockedModel;
    const main = await fx.manager.exportMemoryRequest({ level: 2 });
    queued.blockedModel = OWN;
    assert.deepEqual(request, main.request, "the export is main's request");
    assert.deepEqual(item, main.item, "the export is main's item");
    assert.equal(modelOf(request), OTHER);
    const shown = JSON.stringify(request.messages);
    assert.ok(shown.includes('raw-0') && shown.includes('raw-3'), 'the sources are expanded to their raw messages, as on main');

    const dry = await fx.manager.importExternalMemory(main.item, 'an operator merge', { by: 'operator' });
    assert.equal(dry.applied, false);
    assert.equal(store.currentSequence(), before, 'the dry run writes nothing');
    const applied = await fx.manager.importExternalMemory(main.item, 'an operator merge', { by: 'operator' }, { apply: true });
    assert.equal(applied.applied, true, "main's item imports");
    assert.equal(fx.strategy.entries().find((s) => s.id === applied.summaryId)?.content, 'an operator merge');
    assert.equal(mock.calls.length, sent, 'no provider call');
    await fx.manager.close();
  });
});
