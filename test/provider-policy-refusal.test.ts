import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { AnthropicAdapter, Membrane, MembraneError, MockAdapter, OpenAIResponsesAPIAdapter, errorFromHttpResponse } from '@animalabs/membrane';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';

import { ContextManager, AutobiographicalStrategy } from '../src/index.js';
import type { Chunk } from '../src/strategies/autobiographical.js';
import type { StrategyContext, SummaryEntry } from '../src/types/index.js';

// A provider's structured policy block (OpenAI Responses' `cyber_policy`:
// membrane 0.9.0 types an HTTP 400 one `invalid_request` and an in-band one
// (an HTTP 200 body or a stream error frame) `unknown`, and the companion
// change an in-band one `safety`, each non-retryable and keeping the code in
// providerErrorCode) is recorded as a refusal with the category `cyber`,
// and is terminal for the model that returned it: no further request goes
// to that model; the fallback model, when one is configured, gets one
// request, and otherwise the work is quarantined (R1-1, below). The scripted
// membrane below answers by the model a request names.

const BASE = './test-provider-policy-refusal';
const OWN = 'same-model';
const OTHER = 'other-model';
let sequence = 0;
const paths: string[] = [];
function freshPath(): string { const p = `${BASE}-${sequence++}`; paths.push(p); return p; }
after(() => { for (const p of paths) if (existsSync(p)) rmSync(p, { recursive: true, force: true }); });

const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const modelOf = (request: NormalizedRequest): string => String((request.config as { model?: unknown }).model);
function texts(req: NormalizedRequest): string[] {
  return req.messages.flatMap((m) => m.content.filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text').map((b) => b.text));
}
const targets = (req: NormalizedRequest): number => texts(req).filter((t) => /^raw-\d+ /.test(t)).length;

const REFUSAL = { content: [], stopReason: 'refusal', usage: { inputTokens: 100, outputTokens: 0 }, raw: { response: { stop_details: { category: 'cyber' } } } };
/** The provider's frame, as OpenAI's Responses API streams it. */
const FRAME = { type: 'error', error: { type: 'invalid_request_error', code: 'cyber_policy', message: 'This request has been flagged for possible cybersecurity risk.' } };
/** The membrane error for that frame, as the companion membrane change types it. */
const policyBlock = (overrides: { type?: string; providerErrorCode?: string; message?: string } = {}) => new MembraneError({
  type: (overrides.type ?? 'safety') as never,
  message: overrides.message ?? 'openai-responses stream error [invalid_request_error cyber_policy]: This request has been flagged for possible cybersecurity risk.',
  retryable: false,
  ...('providerErrorCode' in overrides ? (overrides.providerErrorCode === undefined ? {} : { providerErrorCode: overrides.providerErrorCode }) : { providerErrorCode: 'cyber_policy' }),
  rawError: FRAME,
});
const BLOCKED = { throw: policyBlock() };
/** The block as an HTTP 400, built by membrane's own HTTP error path (0.9.0 types it `invalid_request` and keeps the code). */
const http400Block = () => errorFromHttpResponse('openai-responses', { status: 400, headers: new Headers() } as never, JSON.stringify({ error: FRAME.error }), undefined);
/**
 * The block reported in-band, as membrane 0.9.0's own OpenAI Responses adapter
 * throws it: the provider answers HTTP 200 and the frame arrives as a stream
 * error event (`stream`) or as the body's `error` (`body`). Only `fetch` is
 * stubbed; the adapter parses and types the error itself.
 */
async function inBandBlock(mode: 'stream' | 'body'): Promise<unknown> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => mode === 'stream'
    ? new Response(`event: error\ndata: ${JSON.stringify(FRAME)}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    : new Response(JSON.stringify({ error: FRAME.error }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  try {
    const adapter = new OpenAIResponsesAPIAdapter({ apiKey: 'test-key', baseURL: 'http://127.0.0.1:9' });
    const request = { messages: [{ role: 'user', content: [{ type: 'input_text', text: 'x' }] }], model: 'gpt-x', maxTokens: 16 };
    if (mode === 'stream') await adapter.stream(request, { onChunk: () => {} });
    else await adapter.complete(request);
  } catch (error) {
    return error;
  } finally {
    globalThis.fetch = original;
  }
  return assert.fail(`the in-band ${mode} block did not throw`);
}
/** Premise: membrane 0.9.0 types the in-band block `unknown`, non-retryable, with the exact code. */
function assertInBandShape(error: unknown, mode: string): void {
  assert.ok(error instanceof MembraneError, `${mode}: a MembraneError`);
  const fields = error as MembraneError & { providerErrorCode?: unknown; httpStatus?: unknown };
  assert.equal(fields.type, 'unknown', `${mode}: typed unknown`);
  assert.equal(fields.providerErrorCode, 'cyber_policy', `${mode}: the exact code`);
  assert.equal(fields.retryable, false, `${mode}: non-retryable`);
  assert.equal(fields.httpStatus, undefined, `${mode}: no HTTP status`);
}
const ok = (t: string, blocks: ContentBlock[] = []) => ({ content: [...blocks, text(t)], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 37 } });
type Answer = typeof REFUSAL | ReturnType<typeof ok> | { throw: unknown };

/** Answers by model: each model's answers in order, the last one repeating. */
function byModel(script: Record<string, Answer[] | ((request: NormalizedRequest) => Answer)>) {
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
        const answer = typeof plan === 'function' ? plan(request) : plan[Math.min(n, plan.length) - 1]!;
        if ('throw' in answer) throw answer.throw;
        return answer;
      },
      // The transport CM sees (postBlockSendWithheld): one of membrane's own
      // adapters, with no credential resolver, so a send is one call here.
      adapter: new MockAdapter(),
    } as never,
  };
}

class ProbeStrategy extends AutobiographicalStrategy {
  seed(entry: SummaryEntry): void { this.pushSummary(entry); }
  linkChild(child: SummaryEntry, parentId: string): void { this.setMergedInto(child, parentId); }
  qMerge(level: number, sourceIds: string[]): void { this.enqueueMerge({ level, sourceIds }); }
  run(chunk: Chunk, ctx: StrategyContext): Promise<void> { return this.compressChunkHierarchical(chunk, ctx); }
  entries(): SummaryEntry[] { return [...this.summaries]; }
  queue() { return this.mergeQueue.map((item) => ({ ...item })); }
  /**
   * Rewrite the stored block records as f811c9ee wrote them, before the
   * blocking model's name was kept: no `blockedModel` on an L1 outcome, no
   * `blockedModels` on a merge queue entry, no `model` on family progress.
   */
  stripBlockNames(): void {
    const store = (this as unknown as { store: { getStateJson(id: string): unknown; setStateJson(id: string, value: unknown): void; sync(): void } }).store;
    const strip = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(strip);
      if (value === null || typeof value !== 'object') return value;
      return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'blockedModel' && key !== 'blockedModels').map(([key, inner]) => [key, strip(inner)]));
    };
    for (const id of [this.compressionRefusalQuarantineLedgerStateId, this.compressionRefusalQuarantineStateId, this.mergeQueueStateId]) {
      const stored = store.getStateJson(id);
      if (stored != null) store.setStateJson(id, strip(stored));
    }
    const progress = store.getStateJson(this.compressionFamilyProgressStateId);
    if (Array.isArray(progress)) {
      store.setStateJson(this.compressionFamilyProgressStateId, progress.map((entry) => {
        const { model: _model, ...rest } = strip(entry) as Record<string, unknown>;
        return rest;
      }));
    }
    store.sync();
  }
  private lanePause(): { model: string | undefined; backoffUntil: number; statedUntil: number | null } | null {
    return (this as unknown as { compressionPause: { model: string | undefined; backoffUntil: number; statedUntil: number | null } | null }).compressionPause;
  }
  /** The lane's pause (white-box): the model it is on, or null when there is none. */
  pause(): { model: string | undefined } | null {
    const pause = this.lanePause();
    return pause ? { model: pause.model } : null;
  }
  /** Stand for time passing: the pause has ended. */
  expirePause(): void {
    const pause = this.lanePause();
    if (!pause) return;
    pause.backoffUntil = 0;
    if (pause.statedUntil !== null) pause.statedUntil = 0;
  }
}
function managerContext(manager: ContextManager): StrategyContext {
  return (manager as unknown as { createStrategyContext(): StrategyContext }).createStrategyContext();
}

interface L1Opts { fallbackModel?: string; split?: boolean; path?: string; contextBudget?: number }
function l1Config(opts: L1Opts) {
  return {
    compressionModel: OWN, targetChunkTokens: 100, recentWindowTokens: 0, headWindowTokens: 0,
    autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99, quarantineAlarmIntervalMs: 0,
    compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true,
    ...(opts.split ? { compressionSplitFallback: true } : {}),
    ...(opts.fallbackModel ? { compressionFallbackModel: opts.fallbackModel } : {}),
    ...(opts.contextBudget ? { compressionContextBudgetTokens: opts.contextBudget } : {}),
  } as never;
}
function chunkOf(manager: ContextManager, ids: string[]): Chunk {
  const want = new Set(ids);
  return { index: 7, startIndex: 2, endIndex: 2 + ids.length, messages: managerContext(manager).messageStore.getAll().filter((m) => want.has(m.id)), tokens: 100, compressed: false };
}
async function buildL1(membrane: unknown, opts: L1Opts = {}) {
  const strategy = new ProbeStrategy(l1Config(opts));
  const manager = await ContextManager.open({ path: opts.path ?? freshPath(), strategy, membrane: membrane as never });
  // An earlier span with its L1, so the canonical request carries a recall
  // pair that source-only-final's doesn't.
  const earlier = [0, 1].map((i) => manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`earlier-${i} ` + 'substantive '.repeat(12))]));
  if (!strategy.entries().some((entry) => entry.id === 'L1-100')) {
    strategy.seed({ id: 'L1-100', level: 1, content: 'authored L1-100', tokens: 20, sourceLevel: 0, sourceIds: earlier, sourceRange: { first: earlier[0]!, last: earlier[1]! }, created: 100 });
  }
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) ids.push(manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`raw-${i} ` + 'substantive '.repeat(12))]));
  return { manager, strategy, ids, target: chunkOf(manager, ids) };
}
/** The lines `run` printed with console.warn. */
async function warnings(run: () => Promise<unknown>): Promise<string[]> {
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(' ')); };
  try {
    await run();
  } finally {
    console.warn = warn;
  }
  return warned;
}
async function withCompressionLog<T>(run: (events: () => Array<{ event?: string; metadata?: Record<string, unknown> }>) => Promise<T>): Promise<T> {
  const logPath = `${freshPath()}-trace.jsonl`;
  paths.push(logPath);
  const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
  process.env.CONTEXT_MANAGER_COMPRESSION_LOG = logPath;
  try {
    return await run(() => readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line)));
  } finally {
    if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
  }
}

function mergeConfig(options: Record<string, unknown> = {}) {
  return {
    compressionModel: OWN, hierarchical: true, targetChunkTokens: 100_000, recentWindowTokens: 0, headWindowTokens: 0,
    autoTickOnNewMessage: false, mergeThreshold: 99, quarantineAlarmIntervalMs: 0, mergeAttemptLimit: 3,
    ...options,
  } as never;
}
async function buildMerge(membrane: unknown, options: Record<string, unknown> = {}, behind = false) {
  const strategy = new ProbeStrategy(mergeConfig(options));
  const path = freshPath();
  const manager = await ContextManager.open({ path, strategy, membrane: membrane as never });
  const ids: string[] = [];
  for (let i = 0; i < 8; i++) ids.push(manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`raw-${i} ` + 'substance '.repeat(10))]));
  const l1 = (id: string, a: number, b: number): SummaryEntry => ({
    id, level: 1, content: `authored ${id}`, tokens: 20, sourceLevel: 0,
    sourceIds: [ids[a]!, ids[b]!], sourceRange: { first: ids[a]!, last: ids[b]! }, created: 1,
  });
  const sourceIds = ['L1-100', 'L1-101'];
  strategy.seed(l1('L1-100', 0, 1));
  strategy.seed(l1('L1-101', 2, 3));
  strategy.qMerge(2, sourceIds);
  if (behind) {
    // A second merge, queued behind the first.
    strategy.seed(l1('L1-102', 4, 5));
    strategy.seed(l1('L1-103', 6, 7));
    strategy.qMerge(2, ['L1-102', 'L1-103']);
  }
  const tick = async (times: number) => { for (let i = 0; i < times; i++) await strategy.tick(managerContext(manager)); };
  return { manager, strategy, ids, sourceIds, tick, path };
}

type LogEvent = { event?: string; metadata?: Record<string, unknown> };
const attemptsOf = (events: LogEvent[]) => events.filter((e) => e.event === 'compression:attempt').map((e) => e.metadata!);

describe('provider policy block: L1', () => {
  it('is recorded as a refusal with category cyber, as a real cyber refusal is, and ends in quarantine after its one send', async () => {
    await withCompressionLog(async (events) => {
      const refused = byModel({ [OWN]: [REFUSAL] });
      const a = await buildL1(refused.membrane);
      await a.strategy.run(a.target, managerContext(a.manager));

      const blocked = byModel({ [OWN]: [BLOCKED] });
      const b = await buildL1(blocked.membrane);
      await b.strategy.run(b.target, managerContext(b.manager));

      assert.deepEqual(refused.models(), [OWN, OWN], 'premise: a refusal goes on to source-only-final');
      assert.deepEqual(blocked.models(), [OWN], 'a block is terminal for its model: the canonical alone');
      const status = b.strategy.getCompressionQuarantineStatus();
      assert.equal(status.count, 1, 'quarantined');
      assert.equal(status.spans[0]!.latestOutcome, 'refusal', 'as a refusal, not a provider error');
      assert.equal(status.spans[0]!.latestOutcome, a.strategy.getCompressionQuarantineStatus().spans[0]!.latestOutcome);
      assert.equal(b.target.compressed, false);
      assert.equal(b.strategy.entries().length, 1, 'only the seeded L1');

      const attempts = attemptsOf(events()).filter((m) => m.persisted === false);
      assert.ok(attempts.length >= 3, 'both ladders traced');
      for (const attempt of attempts) {
        assert.equal(attempt.stopReason, 'refusal');
        assert.equal(attempt.refusalCategory, 'cyber', 'the category is visible on every attempt');
      }

      // Quarantined: no later run or tick asks again.
      for (let i = 0; i < 3; i++) await b.strategy.run(b.target, managerContext(b.manager));
      for (let i = 0; i < 3; i++) await b.strategy.tick(managerContext(b.manager));
      assert.equal(blocked.calls.length, 1, 'bounded: nothing more is sent');
      await a.manager.close();
      await b.manager.close();
    });
  });

  it('with compressionFallbackModel set, the fallback model is asked once, straight after the block, and bounded', async () => {
    const answered = wire({ [OWN]: [BLOCKED], [OTHER]: [ok('memory by the other model')] });
    const a = await buildL1(answered.membrane, { fallbackModel: OTHER });
    await a.strategy.run(a.target, managerContext(a.manager));
    assert.deepEqual(answered.models(), [OWN, OTHER]);
    const entry = a.strategy.entries().at(-1)!;
    assert.equal(entry.content, 'memory by the other model');
    assert.equal(entry.provenance?.model, OTHER);
    assert.equal(a.strategy.getCompressionQuarantineStatus().count, 0);
    await a.manager.close();

    // The fallback model's provider blocks it too: quarantine, after that one extra call.
    const twice = wire({ [OWN]: [BLOCKED], [OTHER]: [BLOCKED] });
    const b = await buildL1(twice.membrane, { fallbackModel: OTHER });
    await b.strategy.run(b.target, managerContext(b.manager));
    assert.deepEqual(twice.models(), [OWN, OTHER]);
    assert.equal(b.strategy.getCompressionQuarantineStatus().count, 1);
    for (let i = 0; i < 3; i++) await b.strategy.run(b.target, managerContext(b.manager));
    for (let i = 0; i < 3; i++) await b.strategy.tick(managerContext(b.manager));
    assert.equal(twice.calls.length, 2, 'bounded: nothing more is sent');
    await b.manager.close();
  });

  it('a policy block after a tick quarantines the chunk once and later ticks send nothing', async () => {
    const mock = byModel({ [OWN]: [BLOCKED] });
    const strategy = new ProbeStrategy({
      compressionModel: OWN, targetChunkTokens: 50, headWindowTokens: 0, recentWindowTokens: 0,
      autoTickOnNewMessage: false, l1HoldbackChunks: 0, minChunkCharsForLLM: 0, mergeThreshold: 99, quarantineAlarmIntervalMs: 0,
      compressionRefusalCurveFallbacks: 0,
    } as never);
    const manager = await ContextManager.open({ path: freshPath(), strategy, membrane: mock.membrane });
    for (let i = 0; i < 4; i++) manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`raw-${i} ` + 'word '.repeat(30))]);
    for (let i = 0; i < 6; i++) await strategy.tick(managerContext(manager));
    const sent = mock.calls.length;
    assert.ok(sent > 0, 'premise: the chunk was attempted');
    const quarantined = strategy.getCompressionQuarantineStatus().count;
    assert.ok(quarantined >= 1, 'quarantined');
    assert.equal(strategy.getCompressionQuarantineStatus().spans[0]!.latestOutcome, 'refusal', 'as refused');
    assert.equal(strategy.pause(), null, 'no lane pause, as after a refusal');
    for (let i = 0; i < 6; i++) await strategy.tick(managerContext(manager));
    assert.equal(mock.calls.length, sent, 'no endless loop across ticks');
    assert.equal(strategy.getCompressionQuarantineStatus().count, quarantined);
    await manager.close();
  });

  it('without the code, or with the code only in the message text, the error is handled as before', async () => {
    const cases: Array<[string, unknown]> = [
      ['safety without a code', policyBlock({ providerErrorCode: undefined, message: 'zz flagged' })],
      ['safety with the code only in the message', policyBlock({ providerErrorCode: undefined })],
      ['invalid_request with another code', policyBlock({ type: 'invalid_request', providerErrorCode: 'invalid_prompt' })],
    ];
    for (const [name, error] of cases) {
      await withCompressionLog(async (events) => {
        const mock = byModel({ [OWN]: [{ throw: error }, REFUSAL], [OTHER]: [ok('must not be asked')] });
        const fx = await buildL1(mock.membrane, { fallbackModel: OTHER });
        await fx.strategy.run(fx.target, managerContext(fx.manager));
        assert.deepEqual(mock.models(), [OWN, OWN], `${name}: the fallback model is not asked`);
        assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, `${name}: quarantined as before`);
        const alert = events().find((e) => e.event === 'compression:quarantine-alert');
        const canonical = (alert as { outcomes?: Array<Record<string, unknown>> } | undefined)?.outcomes?.[0];
        assert.equal(canonical?.curveLabel, 'canonical');
        assert.equal(canonical?.outcome, 'provider_error', `${name}: a provider error, not a refusal`);
        assert.equal(canonical?.errorType, (error as { type: string }).type);
        const attempts = attemptsOf(events());
        assert.equal(attempts[0]?.refusalCategory, undefined, `${name}: no category`);
        await fx.manager.close();
      });
    }
    // An `unknown` error without the exact code (none, another code, or the
    // code only in the message text) is a transient failure, as before,
    // which interrupts the ladder: the exact code is the only trigger.
    const untypedCases: Array<[string, MembraneError]> = [
      ['unknown without a code', policyBlock({ type: 'unknown', providerErrorCode: undefined })],
      ['unknown with another code', policyBlock({ type: 'unknown', providerErrorCode: 'cyber_policy_v2' })],
      ['unknown with a differently cased code', policyBlock({ type: 'unknown', providerErrorCode: 'CYBER_POLICY' })],
    ];
    for (const [name, untyped] of untypedCases) {
      const mock = byModel({ [OWN]: [{ throw: untyped }] });
      const fx = await buildL1(mock.membrane);
      await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), (error: unknown) => error === untyped, name);
      assert.equal(mock.calls.length, 1, `${name}: one send`);
      assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 0, `${name}: not quarantined`);
      await fx.manager.close();
    }
  });

  it('membrane 0.9.0 in-band block (type unknown, the exact code), from its own adapter: a refusal, quarantined after its one send', async () => {
    for (const mode of ['stream', 'body'] as const) {
      const error = await inBandBlock(mode);
      assertInBandShape(error, mode);
      await withCompressionLog(async (events) => {
        const refused = byModel({ [OWN]: [REFUSAL] });
        const a = await buildL1(refused.membrane);
        await a.strategy.run(a.target, managerContext(a.manager));

        const blocked = byModel({ [OWN]: [{ throw: error }] });
        const b = await buildL1(blocked.membrane);
        await b.strategy.run(b.target, managerContext(b.manager));
        assert.deepEqual(refused.models(), [OWN, OWN], `${mode}: premise: a refusal goes on to source-only-final`);
        assert.deepEqual(blocked.models(), [OWN], `${mode}: a block is terminal for its model`);
        const status = b.strategy.getCompressionQuarantineStatus();
        assert.equal(status.count, 1, `${mode}: quarantined, not rethrown`);
        assert.equal(status.spans[0]!.latestOutcome, 'refusal', `${mode}: as a refusal`);
        assert.equal(b.strategy.pause(), null, `${mode}: no lane pause`);
        const attempts = attemptsOf(events()).filter((m) => m.persisted === false);
        assert.ok(attempts.length >= 3, `${mode}: both ladders traced`);
        for (const attempt of attempts) assert.equal(attempt.refusalCategory, 'cyber', `${mode}: the category is traced on every attempt`);
        for (let i = 0; i < 3; i++) await b.strategy.run(b.target, managerContext(b.manager));
        for (let i = 0; i < 3; i++) await b.strategy.tick(managerContext(b.manager));
        assert.equal(blocked.calls.length, 1, `${mode}: bounded: nothing more is sent`);
        await a.manager.close();
        await b.manager.close();
      });
    }
  });
});

describe('provider policy block: merges', () => {
  it('is recorded as a refusal with category cyber, and the group is quarantined as refused after its one attempt', async () => {
    await withCompressionLog(async (events) => {
      const mock = byModel({ [OWN]: [BLOCKED] });
      const fx = await buildMerge(mock.membrane);
      await fx.tick(3);
      assert.deepEqual(mock.models(), [OWN], 'one attempt, not mergeAttemptLimit');
      const status = fx.strategy.getMergeQuarantineStatus();
      assert.equal(status.count, 1);
      assert.equal(status.records[0]!.lastOutcome, 'refusal');
      assert.equal(status.records[0]!.lastStopReason, 'refusal');
      assert.equal(status.records[0]!.lastErrorType, undefined, 'not a provider error');
      const rejected = events().filter((e) => e.event === 'merge:disposition-rejected');
      assert.equal(rejected.length, 1);
      for (const e of rejected) {
        assert.equal(e.metadata?.outcome, 'refusal');
        assert.equal(e.metadata?.refusal_category, 'cyber', 'the category is visible');
      }
      await fx.tick(5);
      assert.equal(mock.calls.length, 1, 'bounded: no endless loop across ticks');
      assert.equal(fx.strategy.queue().length, 0);
      await fx.manager.close();
    });
  });

  it('with compressionFallbackModel set, the fallback model gets its one attempt straight after the block, and is bounded', async () => {
    const answered = wire({ [OWN]: [BLOCKED], [OTHER]: [ok('merged by the other model')] });
    const a = await buildMerge(answered.membrane, { compressionFallbackModel: OTHER });
    await a.tick(4);
    assert.deepEqual(answered.models(), [OWN, OTHER]);
    const parent = a.strategy.entries().find((s) => s.level === 2)!;
    assert.equal(parent.content, 'merged by the other model');
    assert.equal(parent.provenance?.model, OTHER);
    await a.manager.close();

    const twice = wire({ [OWN]: [BLOCKED], [OTHER]: [BLOCKED] });
    const b = await buildMerge(twice.membrane, { compressionFallbackModel: OTHER });
    await b.tick(4);
    assert.deepEqual(twice.models(), [OWN, OTHER]);
    assert.equal(b.strategy.getMergeQuarantineStatus().count, 1);
    assert.equal(b.strategy.getMergeQuarantineStatus().records[0]!.lastOutcome, 'refusal');
    await b.tick(5);
    assert.equal(twice.calls.length, 2, 'bounded: nothing more is sent');
    await b.manager.close();
  });

  it('without the code, or with the code only in the message text, the merge is handled as before', async () => {
    for (const error of [policyBlock({ providerErrorCode: undefined, message: 'zz flagged' }), policyBlock({ providerErrorCode: undefined })]) {
      const mock = byModel({ [OWN]: [{ throw: error }], [OTHER]: [ok('must not be asked')] });
      const fx = await buildMerge(mock.membrane, { compressionFallbackModel: OTHER });
      await fx.tick(5);
      assert.deepEqual(mock.models(), [OWN, OWN, OWN], 'the fallback model is not asked');
      const record = fx.strategy.getMergeQuarantineStatus().records[0]!;
      assert.equal(record.lastOutcome, 'provider_error');
      assert.equal(record.lastErrorType, 'safety');
      await fx.manager.close();
    }
  });
});

const withoutModelOf = (request: NormalizedRequest) => ({ ...request, config: { ...request.config, model: undefined } });

// A refusal's category is kept in the durable quarantine records, for a
// model's own refusal as for a policy block handled as one: per L1 outcome
// (and the keyed inspection's recordedCategory), and on a merge quarantine
// record. Records persist, so a reopened store reads it back.
describe('refusal category in the durable quarantine records', () => {
  const BARE_REFUSAL = { ...REFUSAL, raw: { response: {} } };
  const BIO_REFUSAL = { ...REFUSAL, raw: { response: { stop_details: { category: 'bio' } } } };
  const cases: Array<[string, Answer]> = [
    ['a native cyber refusal', REFUSAL],
    ['a policy block typed safety', BLOCKED],
    ['a policy block as an HTTP 400 (membrane 0.9.0)', { throw: http400Block() }],
  ];
  // The in-band forms, from membrane 0.9.0's own adapter (built before each test runs).
  before(async () => {
    for (const mode of ['stream', 'body'] as const) {
      const error = await inBandBlock(mode);
      assertInBandShape(error, mode);
      cases.push([`a policy block in-band, ${mode} (membrane 0.9.0, type unknown)`, { throw: error }]);
    }
  });
  type Inspection = { status: string; records: Array<{ recordedCategory: string | null; outcomes: Array<{ outcome: string; refusalCategory?: string | null }> }> };
  const inspect = (strategy: ProbeStrategy) => strategy.inspectCompressionRefusalQuarantine() as Inspection;

  it('L1: the quarantine record keeps the category, in the inspection and the quarantine alert, and across a reopen', async () => {
    for (const [name, answer] of cases) {
      await withCompressionLog(async (events) => {
        const path = freshPath();
        const mock = byModel({ [OWN]: [answer] });
        const fx = await buildL1(mock.membrane, { path });
        await fx.strategy.run(fx.target, managerContext(fx.manager));
        const check = (inspection: Inspection, when: string) => {
          assert.equal(inspection.status, 'ok', `${name} ${when}`);
          assert.equal(inspection.records.length, 1, `${name} ${when}: quarantined`);
          const record = inspection.records[0]!;
          assert.equal(record.recordedCategory, 'cyber', `${name} ${when}: recordedCategory`);
          // A model's refusal goes on to source-only-final; a block ends at its one send.
          assert.ok(record.outcomes.length >= 1, `${name} ${when}: recorded`);
          for (const outcome of record.outcomes) {
            assert.equal(outcome.outcome, 'refusal', `${name} ${when}`);
            assert.equal(outcome.refusalCategory, 'cyber', `${name} ${when}: per outcome`);
          }
        };
        check(inspect(fx.strategy), 'before reopen');
        const alert = events().find((e) => e.event === 'compression:quarantine-alert') as { outcomes?: Array<Record<string, unknown>> } | undefined;
        assert.ok(alert?.outcomes?.length, `${name}: alert logged`);
        for (const outcome of alert!.outcomes!) assert.equal(outcome.refusalCategory, 'cyber', `${name}: the alert log carries it`);
        const sent = mock.calls.length;
        await fx.manager.close();

        const strategy = new ProbeStrategy(l1Config({}));
        const manager = await ContextManager.open({ path, strategy, membrane: mock.membrane as never });
        check(inspect(strategy), 'after reopen');
        await strategy.run(chunkOf(manager, fx.ids), managerContext(manager));
        assert.equal(mock.calls.length, sent, `${name}: still held after reopen, nothing sent`);
        check(inspect(strategy), 'after a reopened run');
        await manager.close();
      });
    }
  });

  it('L1: a refusal that gives no category records none; refusals that disagree are shown per outcome', async () => {
    const bare = byModel({ [OWN]: [BARE_REFUSAL] });
    const a = await buildL1(bare.membrane);
    await a.strategy.run(a.target, managerContext(a.manager));
    const none = inspect(a.strategy).records[0]!;
    assert.equal(none.recordedCategory, null);
    assert.deepEqual(none.outcomes.map((o) => [o.outcome, o.refusalCategory]), none.outcomes.map(() => ['refusal', null]));
    await a.manager.close();

    const mixed = byModel({ [OWN]: [REFUSAL, BIO_REFUSAL] });
    const b = await buildL1(mixed.membrane);
    await b.strategy.run(b.target, managerContext(b.manager));
    const record = inspect(b.strategy).records[0]!;
    assert.equal(record.recordedCategory, null, 'no single category');
    assert.deepEqual(record.outcomes.map((o) => o.refusalCategory), ['cyber', 'bio']);
    await b.manager.close();
  });

  it('L1: a refusal with no category among cyber ones makes recordedCategory null, before and after a reopen', async () => {
    // [missing, cyber] and [cyber, missing]: a missing label is no agreement.
    for (const order of [[BARE_REFUSAL, REFUSAL], [REFUSAL, BARE_REFUSAL]]) {
      const path = freshPath();
      const mock = byModel({ [OWN]: order });
      const fx = await buildL1(mock.membrane, { path });
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      const expected = order.map((answer) => (answer === REFUSAL ? 'cyber' : null));
      const check = (strategy: ProbeStrategy, when: string) => {
        const record = inspect(strategy).records[0]!;
        assert.deepEqual(record.outcomes.map((o) => [o.outcome, o.refusalCategory]), expected.map((c) => ['refusal', c]), when);
        assert.equal(record.recordedCategory, null, `${when}: not every refusal agrees on cyber`);
      };
      check(fx.strategy, `${expected} before reopen`);
      const sent = mock.calls.length;
      await fx.manager.close();
      const strategy = new ProbeStrategy(l1Config({}));
      const manager = await ContextManager.open({ path, strategy, membrane: mock.membrane as never });
      check(strategy, `${expected} after reopen`);
      await strategy.run(chunkOf(manager, fx.ids), managerContext(manager));
      assert.equal(mock.calls.length, sent, 'still held after reopen');
      await manager.close();
    }
  });

  it('merges: the quarantine record keeps the last refusal\'s category, in status and its log event, and across a reopen', async () => {
    for (const [name, answer] of cases) {
      await withCompressionLog(async (events) => {
        const mock = byModel({ [OWN]: [answer] });
        const fx = await buildMerge(mock.membrane);
        await fx.tick(3);
        const record = fx.strategy.getMergeQuarantineStatus().records[0] as { lastOutcome: string; lastRefusalCategory?: string } | undefined;
        assert.equal(record?.lastOutcome, 'refusal', name);
        assert.equal(record?.lastRefusalCategory, 'cyber', `${name}: on the record`);
        const quarantined = events().filter((e) => e.event === 'merge:quarantined');
        assert.equal(quarantined.length, 1, name);
        assert.equal(quarantined[0]!.metadata?.lastRefusalCategory, 'cyber', `${name}: in the log event`);
        const sent = mock.calls.length;
        await fx.manager.close();

        const strategy = new ProbeStrategy(mergeConfig());
        const manager = await ContextManager.open({ path: fx.path, strategy, membrane: mock.membrane as never });
        const reopened = strategy.getMergeQuarantineStatus().records[0] as { lastRefusalCategory?: string } | undefined;
        assert.equal(reopened?.lastRefusalCategory, 'cyber', `${name}: after reopen`);
        for (let i = 0; i < 3; i++) await strategy.tick(managerContext(manager));
        assert.equal(mock.calls.length, sent, `${name}: still held after reopen, nothing sent`);
        await manager.close();
      });
    }
    // A refusal that gives no category records none; a provider error none either.
    for (const answer of [BARE_REFUSAL, { throw: policyBlock({ providerErrorCode: undefined }) }] as Answer[]) {
      const mock = byModel({ [OWN]: [answer] });
      const fx = await buildMerge(mock.membrane);
      await fx.tick(3);
      const record = fx.strategy.getMergeQuarantineStatus().records[0] as { lastRefusalCategory?: string } | undefined;
      assert.ok(record, 'quarantined');
      assert.equal('lastRefusalCategory' in record!, false);
      await fx.manager.close();
    }
  });
});

// ---------------------------------------------------------------------------
// R1-1: a provider policy block is terminal for the model that returned it.
// The provider counts each flagged request toward revoking access (OpenAI:
// org-wide when requests carry no per-user safety_identifier, and
// compression requests carry none), so after a block exactly one request has
// gone to the blocked model, at most one more goes to compressionFallbackModel
// (configuring it is the operator's permission for that one send; only when
// the names differ), a failure of that one is not retried, and otherwise the work is quarantined. Sends are
// counted at the transport boundary (the scripted membrane's complete and
// stream), with the default compressionRefusalCurveFallbacks (3),
// source-only-final and split-stitch on, so every same-model rung a model's
// refusal reaches is in play.
// ---------------------------------------------------------------------------

/** A scripted transport that counts every send, complete or stream, by the model named. */
function transport(script: Record<string, Answer[] | ((request: NormalizedRequest, n: number) => Answer)>) {
  const calls: NormalizedRequest[] = [];
  const options: Array<{ retry?: boolean } | undefined> = [];
  const asked: Record<string, number> = {};
  const send = async (request: NormalizedRequest, sendOptions?: { retry?: boolean }) => {
    calls.push(structuredClone(request));
    options.push(sendOptions ? { ...sendOptions } : undefined);
    const model = modelOf(request);
    const plan = script[model];
    assert.ok(plan, `no script for model ${model}`);
    const n = asked[model] = (asked[model] ?? 0) + 1;
    const answer = typeof plan === 'function' ? plan(request, n) : plan[Math.min(n, plan.length) - 1]!;
    if ('throw' in answer) throw answer.throw;
    return answer;
  };
  return {
    calls,
    options,
    models: () => calls.map(modelOf),
    // A membrane adapter with no credential resolver (postBlockSendWithheld): each send is one call here.
    membrane: { complete: send, stream: send, adapter: new MockAdapter() } as never,
  };
}

// ---------------------------------------------------------------------------
// The wire harness: real membrane 0.9.0, exactly its own `Membrane` and
// `OpenAIResponsesAPIAdapter` (static key), with only `fetch` stubbed. The
// post-block fallback goes out only through such a membrane
// (postBlockSendWithheld), so every test that expects that send uses this.
// The scripted answers are put on the wire as the Responses API gives them:
// a block as an HTTP 400 with `cyber_policy` (or an answer's own `wire`
// response, such as the in-band form), a 503 as an HTTP 503, a refusal as a
// refusal part, max_tokens as an incomplete response. Each request is
// recorded as the wire body, read back into the shape the helpers above
// take (`config.model`, `messages` of text blocks).
// ---------------------------------------------------------------------------

/** `wait`: the answer is given when the promise settles, so a send can be held out. */
type WireAnswer = Answer | { wire: () => Response } | { wait: Promise<Answer | { wire: () => Response }> };
const JSON_HEADERS = { 'content-type': 'application/json' };
const blockResponse = (status: 400 | 200) => () => new Response(JSON.stringify({ error: FRAME.error }), { status, headers: JSON_HEADERS });
/** The block's forms on the wire that membrane 0.9.0's complete path reads. */
const WIRE_FORMS: Array<[string, () => Response]> = [
  ['HTTP 400 (invalid_request, cyber_policy)', blockResponse(400)],
  ['in-band body (HTTP 200, unknown, cyber_policy)', blockResponse(200)],
];
const WIRE_BLOCKED: WireAnswer = { wire: blockResponse(400) };
const wireRoutes = new Map<string, (body: Record<string, unknown>) => Promise<Response>>();
let wireOriginalFetch: typeof fetch | undefined;
let wireSequence = 0;
after(() => { if (wireOriginalFetch) globalThis.fetch = wireOriginalFetch; });

function responseFor(answer: Answer | { wire: () => Response }, model: string): Response {
  if ('wire' in answer) return answer.wire();
  if ('throw' in answer) {
    const error = answer.throw as { providerErrorCode?: unknown; type?: unknown };
    if (error.providerErrorCode === 'cyber_policy') return blockResponse(400)();
    if (error.type === 'server') {
      return new Response(JSON.stringify({ error: { type: 'server_error', message: 'upstream 503' } }), { status: 503, headers: JSON_HEADERS });
    }
    throw answer.throw;
  }
  const said = (answer.content as Array<{ type: string; text?: string }>).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
  const usage = { input_tokens: answer.usage.inputTokens, output_tokens: answer.usage.outputTokens };
  const message = (part: Record<string, unknown>) => [{ type: 'message', id: 'msg-1', role: 'assistant', status: 'completed', content: [part] }];
  const body: Record<string, unknown> = answer.stopReason === 'refusal'
    // The category where CM reads a refusal's (raw.response.stop_details).
    ? { status: 'completed', output: message({ type: 'refusal', refusal: 'I can\'t help with that.' }), response: (answer as typeof REFUSAL).raw?.response }
    : answer.stopReason === 'max_tokens'
      ? { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: message({ type: 'output_text', text: said, annotations: [] }) }
      : { status: 'completed', output: message({ type: 'output_text', text: said, annotations: [] }) };
  return new Response(JSON.stringify({ id: 'resp-1', object: 'response', model, usage, ...body }), { status: 200, headers: JSON_HEADERS });
}

/** A wire body read back as a request: its model, and its input as messages of text blocks. */
function requestOfBody(body: Record<string, unknown>): NormalizedRequest {
  const input = Array.isArray(body.input) ? body.input as Array<{ role?: unknown; content?: unknown }> : [];
  const messages = input.filter((item) => typeof item.role === 'string').map((item) => ({
    participant: String(item.role),
    content: (typeof item.content === 'string' ? [{ text: item.content }] : Array.isArray(item.content) ? item.content as Array<{ text?: unknown }> : [])
      .filter((part) => typeof part.text === 'string').map((part) => text(String(part.text))),
  }));
  const { model, input: _input, ...rest } = body;
  return { messages, config: { model }, wire: rest } as unknown as NormalizedRequest;
}

/**
 * A real membrane over a stubbed fetch, scripted by the model each request
 * names, as `transport` is. Its own retry config resends a 503 on a call
 * that doesn't pass `retry: false`, so a fallback send that goes out once
 * on a 503 shows that `retry: false` held.
 */
function wire(
  script: Record<string, WireAnswer[] | ((request: NormalizedRequest, n: number) => WireAnswer)>,
  { maxRetries = 2 }: { maxRetries?: number } = {},
) {
  if (!wireOriginalFetch) {
    wireOriginalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
      const url = String(input instanceof Request ? input.url : input);
      const route = [...wireRoutes].find(([base]) => url.startsWith(base));
      if (!route) return wireOriginalFetch!(input as never, init as never);
      return route[1](JSON.parse(String(init?.body)) as Record<string, unknown>);
    }) as typeof fetch;
  }
  const calls: NormalizedRequest[] = [];
  const asked: Record<string, number> = {};
  const baseURL = `http://wire-${wireSequence++}.invalid/v1`;
  wireRoutes.set(baseURL, async (body) => {
    const request = requestOfBody(body);
    calls.push(request);
    const model = modelOf(request);
    const plan = script[model];
    assert.ok(plan, `no script for model ${model}`);
    const n = asked[model] = (asked[model] ?? 0) + 1;
    const answer = typeof plan === 'function' ? plan(request, n) : plan[Math.min(n, plan.length) - 1]!;
    return responseFor('wait' in answer ? await answer.wait : answer, model);
  });
  const adapter = new OpenAIResponsesAPIAdapter({ apiKey: 'static-key', baseURL });
  const membrane = new Membrane(adapter, {
    retry: { maxRetries, retryDelayMs: 1, backoffMultiplier: 1, maxRetryDelayMs: 1, overloaded: { maxRetries: 0, retryDelayMs: 1, backoffMultiplier: 1, maxRetryDelayMs: 1 } } as never,
  });
  return { calls, models: () => calls.map(modelOf), membrane: membrane as never };
}

const ROUTED_OWN = `openrouter/${OWN}`;
const MAX_TOKENS = { content: [text('partial')], stopReason: 'max_tokens', usage: { inputTokens: 100, outputTokens: 50 } };
const transientError = () => new MembraneError({ type: 'server' as never, message: 'upstream 503', retryable: true, rawError: {} });

interface LadderOpts {
  fallbackModel?: string;
  extra?: Record<string, unknown>;
}
function ladderConfig(opts: LadderOpts = {}) {
  // compressionRefusalCurveFallbacks is left at its default (3).
  return {
    compressionModel: OWN, targetChunkTokens: 100, recentWindowTokens: 0, headWindowTokens: 0,
    autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99, quarantineAlarmIntervalMs: 0,
    compressionSourceOnlyFallback: true, compressionSplitFallback: true,
    ...(opts.fallbackModel ? { compressionFallbackModel: opts.fallbackModel } : {}),
    ...opts.extra,
  } as never;
}
function ladderTarget(manager: ContextManager, ids: string[]): Chunk {
  const want = new Set(ids.slice(10, 14));
  return { index: 999, startIndex: 10, endIndex: 14, messages: managerContext(manager).messageStore.getAll().filter((m) => want.has(m.id)), tokens: 100, compressed: false };
}
/**
 * Fourteen raw messages; L1s over 0..7 under two L2 parents, so the
 * canonical request's recall frontier is expandable and the recall-curve
 * variants are planned; the target chunk is 10..13, four messages, so
 * split-stitch can halve it.
 */
async function buildLadder(membrane: unknown, opts: LadderOpts & { path?: string } = {}) {
  const path = opts.path ?? freshPath();
  const strategy = new ProbeStrategy(ladderConfig(opts));
  const manager = await ContextManager.open({ path, strategy, membrane: membrane as never });
  const ids: string[] = [];
  for (let i = 0; i < 14; i++) ids.push(manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`raw-${i} ` + 'substantive '.repeat(18))]));
  const entry = (id: string, level: number, sourceIds: string[], first: string, last: string): SummaryEntry => ({
    id, level, content: `authored ${id}`, tokens: 20, sourceLevel: level - 1, sourceIds, sourceRange: { first, last }, created: Number(id.replace(/\D/g, '')),
  });
  const children = [0, 2, 4, 6].map((a, i) => entry(`L1-10${i}`, 1, [ids[a]!, ids[a + 1]!], ids[a]!, ids[a + 1]!));
  for (const child of children) strategy.seed(child);
  const older = entry('L2-200', 2, [children[1]!.id, children[0]!.id], ids[0]!, ids[3]!);
  const newer = entry('L2-201', 2, [children[3]!.id, children[2]!.id], ids[4]!, ids[7]!);
  strategy.seed(older);
  strategy.seed(newer);
  for (const child of children.slice(0, 2)) strategy.linkChild(child, older.id);
  for (const child of children.slice(2)) strategy.linkChild(child, newer.id);
  return { manager, strategy, ids, path, target: ladderTarget(manager, ids) };
}
/** Reopen a ladder fixture's store with a fresh strategy, as after a restart. */
async function reopenLadder(membrane: unknown, path: string, ids: string[], opts: LadderOpts = {}) {
  const strategy = new ProbeStrategy(ladderConfig(opts));
  const manager = await ContextManager.open({ path, strategy, membrane: membrane as never });
  return { manager, strategy, target: ladderTarget(manager, ids) };
}
const hasTarget = (request: NormalizedRequest) => texts(request).some((t) => t.startsWith('raw-11 '));

describe('provider policy block is terminal for the model that returned it (R1-1)', () => {
  const forms: Array<[string, () => unknown]> = [
    ['HTTP 400 (invalid_request, cyber_policy)', () => http400Block()],
    ['safety-typed (companion membrane)', () => policyBlock()],
  ];
  before(async () => {
    for (const mode of ['stream', 'body'] as const) {
      const error = await inBandBlock(mode);
      assertInBandShape(error, mode);
      forms.push([`in-band ${mode} (unknown, cyber_policy)`, () => error]);
    }
  });

  it('premise: a model refusal on this fixture takes the full ladder (curve variants, source-only-final, split)', async () => {
    const refused = transport({ [OWN]: [REFUSAL] });
    const fx = await buildLadder(refused.membrane);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    // canonical + a recall variant per expandable parent (two here, under
    // the default cap of 3) + source-only-final + split pieces.
    assert.ok(refused.calls.length >= 6, `the full ladder ran (${refused.calls.length} sends)`);
    assert.ok(refused.calls.slice(1, 3).every((request) => request.messages.length > refused.calls[0]!.messages.length),
      'recall variants (a parent expanded into its children) followed the canonical');
    assert.ok(refused.calls.some((request) => !texts(request).some((t) => t.startsWith('raw-13 '))), 'split pieces were sent');
    await fx.manager.close();
  });

  it('L1, no fallback model: one send to the blocked model, then quarantine; no resend on later runs, ticks or after a reopen', async () => {
    for (const [name, make] of forms) {
      const mock = transport({ [OWN]: [{ throw: make() }] });
      const fx = await buildLadder(mock.membrane);
      const before = fx.strategy.entries().length;
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN], `${name}: exactly one send`);
      const status = fx.strategy.getCompressionQuarantineStatus();
      assert.equal(status.count, 1, `${name}: quarantined`);
      assert.equal(status.spans[0]!.latestOutcome, 'refusal', `${name}: recorded as a refusal`);
      const record = (fx.strategy.inspectCompressionRefusalQuarantine() as { records: Array<{ recordedCategory: string | null; outcomes: unknown[] }> }).records[0]!;
      assert.equal(record.recordedCategory, 'cyber', `${name}: category cyber`);
      assert.equal(record.outcomes.length, 1, `${name}: one outcome`);
      assert.equal(fx.strategy.pause(), null, `${name}: no lane pause`);
      assert.equal(fx.target.compressed, false, `${name}: no coverage`);
      assert.equal(fx.strategy.entries().length, before, `${name}: no summary written`);

      for (let i = 0; i < 2; i++) await fx.strategy.run(fx.target, managerContext(fx.manager));
      for (let i = 0; i < 3; i++) await fx.strategy.tick(managerContext(fx.manager));
      assert.equal(mock.calls.filter(hasTarget).length, 1, `${name}: not resent on later runs or ticks`);
      await fx.manager.close();

      const again = await reopenLadder(mock.membrane, fx.path, fx.ids);
      assert.equal(again.strategy.getCompressionQuarantineStatus().count, 1, `${name}: still quarantined after a reopen`);
      await again.strategy.run(again.target, managerContext(again.manager));
      for (let i = 0; i < 3; i++) await again.strategy.tick(managerContext(again.manager));
      assert.equal(mock.calls.filter(hasTarget).length, 1, `${name}: not resent after a reopen`);
      await again.manager.close();
    }
  });

  it('L1, distinct fallback model: one send to the blocked model, one direct send to the fallback, whose memory is persisted', async () => {
    for (const [name, block] of WIRE_FORMS) {
      const mock = wire({ [OWN]: [{ wire: block }], [OTHER]: [ok('memory by the other model')] });
      const fx = await buildLadder(mock.membrane, { fallbackModel: OTHER });
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN, OTHER], `${name}: blocked once, then the fallback once`);
      assert.deepEqual(withoutModelOf(mock.calls[1]!), withoutModelOf(mock.calls[0]!), `${name}: the canonical request, model changed`);
      const entry = fx.strategy.entries().at(-1)!;
      assert.equal(entry.content, 'memory by the other model', name);
      assert.equal(entry.provenance?.model, OTHER, name);
      assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 0, name);
      await fx.manager.close();
      const again = await reopenLadder(mock.membrane, fx.path, fx.ids, { fallbackModel: OTHER });
      assert.ok(again.strategy.entries().some((e) => e.content === 'memory by the other model'), `${name}: the memory is persisted`);
      await again.manager.close();
    }
  });

  it('L1, the fallback model blocks too: two sends in all, then quarantine, and nothing after', async () => {
    for (const [name, block] of WIRE_FORMS) {
      const mock = wire({ [OWN]: [{ wire: block }], [OTHER]: [{ wire: block }] });
      const fx = await buildLadder(mock.membrane, { fallbackModel: OTHER });
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN, OTHER], name);
      assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, `${name}: quarantined`);
      for (let i = 0; i < 2; i++) await fx.strategy.run(fx.target, managerContext(fx.manager));
      for (let i = 0; i < 3; i++) await fx.strategy.tick(managerContext(fx.manager));
      await fx.manager.close();
      const again = await reopenLadder(mock.membrane, fx.path, fx.ids, { fallbackModel: OTHER });
      await again.strategy.run(again.target, managerContext(again.manager));
      for (let i = 0; i < 3; i++) await again.strategy.tick(managerContext(again.manager));
      assert.equal(mock.calls.filter(hasTarget).length, 2, `${name}: nothing more is sent`);
      await again.manager.close();
    }
  });

  it('L1, the fallback model is the blocked model (same name, or under a route prefix): it is not asked', async () => {
    for (const fallbackModel of [OWN, ROUTED_OWN, OWN.toUpperCase()]) {
      const mock = wire({ [OWN]: [BLOCKED], [ROUTED_OWN]: [ok('must not be asked')], [OWN.toUpperCase()]: [ok('must not be asked')] });
      const fx = await buildLadder(mock.membrane, { fallbackModel });
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN], `${fallbackModel}: one send, no resend under another name`);
      assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, `${fallbackModel}: quarantined`);
      await fx.manager.close();
    }
  });

  // Round 6 (the owner's rule): the fallback model's one send after a block
  // is the canonical request with only its model changed, so it goes out
  // only when the blocked request was the canonical input itself. Before, a
  // block of a recall-curve variant (or of source-only-final) sent the
  // fallback the canonical, which no model had blocked, and its answer
  // covered the chunk with no quarantine.
  it('L1, a block of a recall-curve variant or of source-only-final ends the ladder there, with no fallback send; quarantine', async () => {
    const plain400 = () => new Response(JSON.stringify({ error: { type: 'invalid_request_error', code: 'invalid_prompt', message: 'bad request' } }), { status: 400, headers: JSON_HEADERS });
    const cases: Array<[string, WireAnswer[]]> = [
      ['a recall-curve variant, after the canonical\'s refusal', [REFUSAL, WIRE_BLOCKED, REFUSAL]],
      ['source-only-final, after the canonical\'s rejection (a plain 400)', [{ wire: plain400 }, WIRE_BLOCKED, REFUSAL]],
    ];
    for (const [blocked, answers] of cases) {
      for (const fallbackModel of [undefined, OTHER]) {
        const label = `${blocked}, ${fallbackModel ? 'fallback configured' : 'no fallback'}`;
        const mock = wire({ [OWN]: answers, [OTHER]: [ok('must not be asked')] });
        const fx = await buildLadder(mock.membrane, fallbackModel ? { fallbackModel } : {});
        await fx.strategy.run(fx.target, managerContext(fx.manager));
        assert.deepEqual(mock.models(), [OWN, OWN], `${label}: the canonical, the blocked request, nothing more (before, with a fallback: then F, sent the canonical)`);
        assert.notDeepEqual(withoutModelOf(mock.calls[1]!), withoutModelOf(mock.calls[0]!), `${label}: premise: the blocked request was not the canonical`);
        assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, `${label}: quarantined`);
        assert.equal(fx.strategy.entries().some((e) => e.provenance?.model === OTHER), false, `${label}: no memory by the fallback`);
        for (let i = 0; i < 2; i++) await fx.strategy.run(fx.target, managerContext(fx.manager));
        for (let i = 0; i < 2; i++) await fx.strategy.tick(managerContext(fx.manager));
        assert.deepEqual(mock.models(), [OWN, OWN], `${label}: nothing later`);
        await fx.manager.close();
        // A reopen with a fallback configured since is a new request family,
        // which knows the block from the old one: still no send.
        const again = await reopenLadder(mock.membrane, fx.path, fx.ids, { fallbackModel: OTHER, extra: { compressionRefusalCurveFallbacks: 1 } });
        await again.strategy.run(again.target, managerContext(again.manager));
        for (let i = 0; i < 2; i++) await again.strategy.tick(managerContext(again.manager));
        assert.deepEqual(mock.models(), [OWN, OWN], `${label}: nor after a reopen under changed config`);
        await again.manager.close();
      }
    }
  });

  it('L1, a block of a split-stitch piece ends the rung: no smaller pieces', async () => {
    // Every whole-chunk rung is a model's refusal; the first split piece is blocked.
    const piece = (request: NormalizedRequest) => texts(request).some((t) => t.startsWith('raw-10 ')) && !texts(request).some((t) => t.startsWith('raw-13 '));
    const mock = transport({ [OWN]: (request) => (piece(request) ? BLOCKED : REFUSAL) });
    const fx = await buildLadder(mock.membrane);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.filter(piece).length, 1, 'one piece sent, the blocked one');
    assert.equal(mock.calls.filter((request) => !texts(request).some((t) => t.startsWith('raw-13 '))).length, 1, 'no other piece');
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1);
    await fx.manager.close();
  });

  // R2 (gap 4): after a block the fallback model gets one send, and a failure
  // of that send ends it: no retry by CM on a later run, tick or reopen, and
  // none by membrane (the call goes with `retry: false`).
  it('L1, the fallback model fails after a block (a 503): one send to it, then quarantine; never retried', async () => {
    // Premise: this membrane resends a 503 when the call doesn't say `retry: false`.
    const premise = wire({ [OWN]: [{ throw: transientError() }, ok('second time')] });
    await (premise.membrane as unknown as Membrane).complete({ messages: [{ participant: 'User', content: [text('x')] }], config: { model: OWN, maxTokens: 16 } } as never);
    assert.deepEqual(premise.models(), [OWN, OWN], 'premise: membrane retries a 503 on its own');
    const mock = wire({ [OWN]: [BLOCKED], [OTHER]: [{ throw: transientError() }, ok('must not be asked')] });
    const fx = await buildLadder(mock.membrane, { fallbackModel: OTHER });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(mock.models(), [OWN, OTHER], 'the block, then the fallback once on the wire: membrane did not retry its 503 (retry: false)');
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, 'quarantined at once');
    assert.equal(fx.strategy.pause(), null, 'no lane pause');
    for (let i = 0; i < 2; i++) await fx.strategy.run(fx.target, managerContext(fx.manager));
    for (let i = 0; i < 3; i++) await fx.strategy.tick(managerContext(fx.manager));
    await fx.manager.close();
    const again = await reopenLadder(mock.membrane, fx.path, fx.ids, { fallbackModel: OTHER });
    await again.strategy.run(again.target, managerContext(again.manager));
    for (let i = 0; i < 3; i++) await again.strategy.tick(managerContext(again.manager));
    assert.deepEqual(mock.calls.filter(hasTarget).map(modelOf), [OWN, OTHER], 'nothing more, after a reopen too');
    await again.manager.close();
  });

  it('L1 and merges, the fallback model\'s call after a block is cancelled once out: spent, never sent again', async () => {
    const cancelled = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    const l1 = wire({ [OWN]: [BLOCKED], [OTHER]: [{ throw: cancelled() }, ok('must not be asked')] });
    const fx = await buildLadder(l1.membrane, { fallbackModel: OTHER });
    // Membrane hands the cancellation back typed `abort`.
    await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), (error: { type?: unknown }) => error.type === 'abort');
    for (let i = 0; i < 2; i++) await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(l1.calls.filter(hasTarget).map(modelOf), [OWN, OTHER], 'L1: the fallback once');
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, 'L1: quarantined');
    await fx.manager.close();

    const merge = wire({ [OWN]: [BLOCKED], [OTHER]: [{ throw: cancelled() }, ok('must not be asked')] });
    const m = await buildMerge(merge.membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
    for (let i = 0; i < 5; i++) await m.strategy.tick(managerContext(m.manager)).catch(() => {});
    assert.deepEqual(merge.models(), [OWN, OTHER], 'merge: the fallback once');
    assert.equal(m.strategy.getMergeQuarantineStatus().count, 1, 'merge: quarantined');
    await m.manager.close();
  });

  // R3 (owner's decision): a configured compressionFallbackModel is the
  // operator's permission to send it the blocked request once, when its name
  // differs. CM sees model names only, and membrane resolves no alias before
  // a send, so a name that aliases to the blocked model gets that one send
  // (a known limit; the operator's configuration). It is never retried: a
  // block of it, or any failure, quarantines.
  it('L1, a fallback under another name gets exactly one send, with no opt-in beyond configuring it (known limit: an alias is not seen)', async () => {
    const ALIAS = 'alias-of-same-model';
    for (const [name, block] of WIRE_FORMS) {
      const mock = wire({ [OWN]: [{ wire: block }], [ALIAS]: [{ wire: block }, ok('must not be asked')] });
      const fx = await buildLadder(mock.membrane, { fallbackModel: ALIAS });
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      for (let i = 0; i < 3; i++) await fx.strategy.tick(managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN, ALIAS], `${name}: one send to the blocked model, one to the other name`);
      assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, `${name}: quarantined`);
      await fx.manager.close();
    }
  });

  // R2 (gap 2), L1: a config change mints a new request family, and a
  // quarantined chunk earns a fresh attempt under it; a block known for the
  // chunk still bars the model that returned it.
  // R9: a fallback configured since gets no send either. The block was of a
  // send made with membrane's retries on (no fallback was configured), and
  // the fallback is sent only the copy a guarded send was made from, which
  // no reopen keeps.
  it('L1, after a block, a reopen under changed config does not resend the blocked model, nor send a fallback configured since', async () => {
    const mock = wire({ [OWN]: [BLOCKED], [OTHER]: [ok('memory by the other model')] });
    const fx = await buildLadder(mock.membrane);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(mock.models(), [OWN]);
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1);
    await fx.manager.close();

    // Another curve cap, and the blocked model under a route prefix as the fallback.
    const changed = await reopenLadder(mock.membrane, fx.path, fx.ids, { fallbackModel: ROUTED_OWN, extra: { compressionRefusalCurveFallbacks: 1 } });
    await changed.strategy.run(changed.target, managerContext(changed.manager));
    for (let i = 0; i < 3; i++) await changed.strategy.tick(managerContext(changed.manager));
    assert.deepEqual(mock.calls.filter(hasTarget).map(modelOf), [OWN], 'no resend of the blocked model, under any name');
    await changed.manager.close();

    // A fallback under another name: no send (before round 9: its one send, which wrote the memory).
    const configured = await reopenLadder(mock.membrane, fx.path, fx.ids, { fallbackModel: OTHER });
    const warned = await warnings(async () => {
      await configured.strategy.run(configured.target, managerContext(configured.manager));
      for (let i = 0; i < 3; i++) await configured.strategy.tick(managerContext(configured.manager));
    });
    assert.ok(warned.some((line) => line.includes('holds no copy of the blocked request')), 'the log line says why');
    assert.deepEqual(mock.calls.filter(hasTarget).map(modelOf), [OWN], 'the blocked model is not asked again, nor the fallback');
    assert.equal(configured.strategy.entries().some((e) => e.content === 'memory by the other model'), false);
    assert.equal(configured.strategy.getCompressionQuarantineStatus().count >= 1, true, 'quarantined');
    await configured.manager.close();
  });

  // R4 (blocker 3): after a block of a split piece, the fallback model gets
  // that piece's request alone, its model changed, never the whole chunk.
  // Only when the piece is the last range to settle can its answer complete
  // the stitch; a block before that quarantines the chunk with no fallback
  // send, since the ranges after it could go to no model.
  it('L1, a block of a split piece that isn\'t the last range: no fallback send (the whole chunk is never sent), quarantine', async () => {
    // The left piece (raw-10, raw-11) omits raw-13; it is blocked. The
    // whole-chunk rungs end in max_tokens, so no refusal-gated fallback runs
    // before split (the reviewer's case).
    const piece = (request: NormalizedRequest) => !texts(request).some((t) => t.startsWith('raw-13 '));
    {
      const mock = wire({ [OWN]: (request) => (piece(request) ? WIRE_BLOCKED : MAX_TOKENS), [OTHER]: [ok('must not be asked')] });
      const fx = await buildLadder(mock.membrane, { fallbackModel: OTHER });
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.equal(mock.calls.filter(piece).length, 1, 'one piece, the blocked one');
      assert.deepEqual(mock.models().filter((m) => m === OTHER), [], 'the fallback is sent nothing: not the chunk, which holds raw-13');
      assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, 'quarantined');
      for (let i = 0; i < 2; i++) await fx.strategy.run(fx.target, managerContext(fx.manager));
      for (let i = 0; i < 2; i++) await fx.strategy.tick(managerContext(fx.manager));
      assert.deepEqual(mock.models().filter((m) => m === OTHER), [], 'nor later');
      await fx.manager.close();
      // Nor after a reopen under another config.
      const again = await reopenLadder(mock.membrane, fx.path, fx.ids, { fallbackModel: OTHER, extra: { compressionRefusalCurveFallbacks: 1 } });
      await again.strategy.run(again.target, managerContext(again.manager));
      assert.deepEqual(mock.models().filter((m) => m === OTHER), [], 'nor after a reopen under changed config');
      assert.ok(mock.calls.filter(hasTarget).every((request) => modelOf(request) === OWN));
      await again.manager.close();
    }
  });

  // Round 6: a split piece is not the canonical input, so after its block
  // no fallback send follows, the last range included (round 4 sent that
  // piece alone to the fallback).
  it('L1, a block of the last split piece: no fallback send; the stitch is abandoned and the chunk quarantined', async () => {
    // The left piece (raw-10, raw-11) folds; the right one (raw-12, raw-13) is
    // blocked. (On the wire a user turn's text reads `User: raw-10 …`.)
    const holds = (request: NormalizedRequest, tag: string) => texts(request).some((t) => t.includes(tag));
    const left = (request: NormalizedRequest) => holds(request, 'raw-10 ') && !holds(request, 'raw-13 ');
    const right = (request: NormalizedRequest) => holds(request, 'raw-13 ') && !holds(request, 'raw-10 ');
    const mock = wire({
      [OWN]: (request) => (left(request) ? ok('left half by the own model') : right(request) ? WIRE_BLOCKED : MAX_TOKENS),
      [OTHER]: [ok('must not be asked')],
    });
    const fx = await buildLadder(mock.membrane, { fallbackModel: OTHER });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.filter(right).length, 1, 'premise: the right piece was sent, and blocked');
    assert.equal(mock.calls.at(-1) && right(mock.calls.at(-1)!), true, 'nothing after the blocked piece');
    assert.deepEqual(mock.models().filter((m) => m === OTHER), [], 'the fallback is sent nothing (before: the right piece\'s request)');
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, 'quarantined');
    assert.equal(fx.strategy.entries().some((e) => e.content.includes('left half')), false, 'no stitch is written');
    const sent = mock.calls.length;
    for (let i = 0; i < 2; i++) await fx.strategy.run(fx.target, managerContext(fx.manager));
    for (let i = 0; i < 2; i++) await fx.strategy.tick(managerContext(fx.manager));
    assert.equal(mock.calls.length, sent, 'nothing more');
    await fx.manager.close();
  });

  // Round 6: the plain-prose retry is not the canonical input either.
  it('L1, a block of the plain-prose retry after an empty answer: no fallback send; quarantine', async () => {
    const EMPTY = ok('');
    for (const fallbackModel of [OTHER, undefined]) {
      const mock = wire({ [OWN]: [EMPTY, WIRE_BLOCKED, ok('must not be asked')], [OTHER]: [ok('must not be asked')] });
      const fx = await buildLadder(mock.membrane, fallbackModel ? { fallbackModel } : {});
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN, OWN], `fallback ${fallbackModel ?? 'none'}: the canonical, the blocked prose retry, nothing more (before, with a fallback: then F)`);
      assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, 'quarantined');
      for (let i = 0; i < 2; i++) await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN, OWN], 'nothing more');
      await fx.manager.close();
    }
  });

  it('a plain HTTP 400 without the code does not take this branch', async () => {
    const plain = errorFromHttpResponse('openai-responses', { status: 400, headers: new Headers() } as never,
      JSON.stringify({ error: { type: 'invalid_request_error', code: 'invalid_prompt', message: 'bad request' } }), undefined);
    const bare = errorFromHttpResponse('openai-responses', { status: 400, headers: new Headers() } as never,
      JSON.stringify({ error: { type: 'invalid_request_error', message: 'bad request' } }), undefined);
    for (const error of [plain, bare]) {
      const mock = transport({ [OWN]: [{ throw: error }], [OTHER]: [ok('must not be asked')] });
      const fx = await buildLadder(mock.membrane, { fallbackModel: OTHER });
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      // As before this change: the canonical's rejection, then source-only-final.
      assert.deepEqual(mock.models(), [OWN, OWN]);
      assert.match(String(fx.strategy.getCompressionQuarantineStatus().spans[0]!.latestOutcome), /^provider_error/);
      await fx.manager.close();
    }
  });

  it('a safety_identifier on the failed request changes nothing, and no compression request carries one', async () => {
    for (const withIdentifier of [false, true]) {
      const error = policyBlock({ type: 'invalid_request' });
      if (withIdentifier) Object.assign(error, { rawRequest: { safety_identifier: 'user-1234', input: [] } });
      const mock = transport({ [OWN]: [{ throw: error }], [OTHER]: [{ throw: error }] });
      const fx = await buildLadder(mock.membrane);
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN], `safety_identifier ${withIdentifier}`);
      assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1);
      for (const request of mock.calls) {
        assert.equal(JSON.stringify(request).includes('safety_identifier'), false, 'no safety_identifier is sent');
        assert.equal((request as { providerParams?: unknown }).providerParams, undefined);
      }
      await fx.manager.close();
    }
    // On the wire, the fallback's send included.
    const onWire = wire({ [OWN]: [WIRE_BLOCKED], [OTHER]: [WIRE_BLOCKED] });
    const fx = await buildLadder(onWire.membrane, { fallbackModel: OTHER });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(onWire.models(), [OWN, OTHER]);
    for (const request of onWire.calls) assert.equal(JSON.stringify(request).includes('safety_identifier'), false, 'no safety_identifier on the wire');
    await fx.manager.close();
  });

  it('the request body is not logged, and the block keeps no copy of the failed request', async () => {
    const CANARY = 'CANARY-REQUEST-BODY-7f3a';
    const error = policyBlock({ type: 'invalid_request' });
    Object.assign(error, { rawRequest: { input: [{ role: 'user', content: CANARY }] } });
    const printed: string[] = [];
    const saved = { warn: console.warn, error: console.error, log: console.log, info: console.info };
    for (const level of ['warn', 'error', 'log', 'info'] as const) {
      console[level] = (...args: unknown[]) => { printed.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a) ?? String(a))).join(' ')); };
    }
    try {
      await withCompressionLog(async (events) => {
        const mock = transport({ [OWN]: [{ throw: error }] });
        const fx = await buildLadder(mock.membrane);
        await fx.strategy.run(fx.target, managerContext(fx.manager));
        assert.deepEqual(mock.models(), [OWN]);
        const logged = JSON.stringify(events()) + printed.join('\n');
        assert.ok(printed.some((line) => line.includes('blocked by provider policy')), 'the block is reported');
        assert.equal(logged.includes(CANARY), false, 'the failed request is not logged');
        assert.equal(printed.join('\n').includes('raw-11 substantive'), false, 'no message text is printed');
        await fx.manager.close();
      });
    } finally {
      Object.assign(console, saved);
    }
  });

  describe('merges', () => {
    const mergeDefaults = { mergeAttemptLimit: undefined };
    // Nothing but the queued merge sends in these fixtures (no raw chunk is due).
    const mergeSends = (calls: NormalizedRequest[]) => calls;

    it('no fallback model: one send, then quarantine; nothing after, on later ticks or after a reopen', async () => {
      for (const [name, make] of forms) {
        const mock = transport({ [OWN]: [{ throw: make() }] });
        const fx = await buildMerge(mock.membrane, mergeDefaults);
        await fx.tick(6);
        assert.deepEqual(mock.models(), [OWN], `${name}: one send`);
        const record = fx.strategy.getMergeQuarantineStatus().records[0] as { lastOutcome: string; attempts: number; lastRefusalCategory?: string } | undefined;
        assert.equal(record?.lastOutcome, 'refusal', name);
        assert.equal(record?.attempts, 1, name);
        assert.equal(record?.lastRefusalCategory, 'cyber', name);
        assert.equal(fx.strategy.entries().some((e) => e.level === 2), false, `${name}: nothing merged`);
        await fx.manager.close();
        const strategy = new ProbeStrategy(mergeConfig(mergeDefaults));
        const manager = await ContextManager.open({ path: fx.path, strategy, membrane: mock.membrane });
        for (let i = 0; i < 3; i++) await strategy.tick(managerContext(manager));
        assert.equal(mergeSends(mock.calls).length, 1, `${name}: nothing resent after a reopen`);
        await manager.close();
      }
    });

    it('distinct fallback model: one send to the blocked model, one to the fallback, which merges', async () => {
      for (const [name, block] of WIRE_FORMS) {
        const mock = wire({ [OWN]: [{ wire: block }], [OTHER]: [ok('merged by the other model')] });
        const fx = await buildMerge(mock.membrane, { ...mergeDefaults, compressionFallbackModel: OTHER });
        await fx.tick(6);
        assert.deepEqual(mock.models(), [OWN, OTHER], name);
        const parent = fx.strategy.entries().find((s) => s.level === 2);
        assert.equal(parent?.content, 'merged by the other model', name);
        assert.equal(parent?.provenance?.model, OTHER, name);
        await fx.manager.close();
      }
    });

    it('the fallback model blocks too: two sends, then quarantine, and nothing after a reopen', async () => {
      for (const [name, block] of WIRE_FORMS) {
        const mock = wire({ [OWN]: [{ wire: block }], [OTHER]: [{ wire: block }] });
        const fx = await buildMerge(mock.membrane, { ...mergeDefaults, compressionFallbackModel: OTHER });
        await fx.tick(6);
        assert.deepEqual(mock.models(), [OWN, OTHER], name);
        assert.equal(fx.strategy.getMergeQuarantineStatus().count, 1, name);
        await fx.manager.close();
        const strategy = new ProbeStrategy(mergeConfig({ ...mergeDefaults, compressionFallbackModel: OTHER }));
        const manager = await ContextManager.open({ path: fx.path, strategy, membrane: mock.membrane });
        for (let i = 0; i < 3; i++) await strategy.tick(managerContext(manager));
        assert.equal(mergeSends(mock.calls).length, 2, `${name}: nothing more`);
        await manager.close();
      }
    });

    it('the fallback model is the blocked model under another name: not asked', async () => {
      for (const fallbackModel of [OWN, ROUTED_OWN]) {
        const mock = wire({ [OWN]: [BLOCKED], [ROUTED_OWN]: [ok('must not be asked')] });
        const fx = await buildMerge(mock.membrane, { ...mergeDefaults, compressionFallbackModel: fallbackModel });
        await fx.tick(6);
        assert.deepEqual(mock.models(), [OWN], fallbackModel);
        assert.equal(fx.strategy.getMergeQuarantineStatus().count, 1, fallbackModel);
        await fx.manager.close();
      }
    });

    it('a fallback under another name gets exactly one send, with no opt-in beyond configuring it (known limit: an alias is not seen)', async () => {
      const ALIAS = 'alias-of-same-model';
      for (const [name, block] of WIRE_FORMS) {
        const mock = wire({ [OWN]: [{ wire: block }], [ALIAS]: [{ wire: block }, ok('must not be asked')] });
        const fx = await buildMerge(mock.membrane, { ...mergeDefaults, compressionFallbackModel: ALIAS });
        await fx.tick(6);
        assert.deepEqual(mock.models(), [OWN, ALIAS], name);
        assert.equal(fx.strategy.getMergeQuarantineStatus().count, 1, name);
        await fx.manager.close();
      }
    });

    it('reopened after its block with the fallback model since removed or set to the blocked model: the blocked model is not asked again', async () => {
      for (const reopenWith of [{}, { compressionFallbackModel: OWN }, { compressionFallbackModel: ROUTED_OWN }]) {
        const mock = wire({ [OWN]: [BLOCKED, ok('must not be asked')], [OTHER]: [ok('must not be asked')] });
        const fx = await buildMerge(mock.membrane, { ...mergeDefaults, compressionFallbackModel: OTHER });
        await fx.tick(1);
        assert.deepEqual(mock.models(), [OWN]);
        assert.equal(fx.strategy.queue()[0]?.fallbackModel, true, 'premise: queued for the fallback model');
        await fx.manager.close();
        const strategy = new ProbeStrategy(mergeConfig({ ...mergeDefaults, ...reopenWith }));
        const manager = await ContextManager.open({ path: fx.path, strategy, membrane: mock.membrane });
        for (let i = 0; i < 4; i++) await strategy.tick(managerContext(manager));
        assert.deepEqual(mock.models(), [OWN], `${JSON.stringify(reopenWith)}: nothing more is sent`);
        const record = strategy.getMergeQuarantineStatus().records[0] as { lastOutcome?: string; lastRefusalCategory?: string } | undefined;
        assert.equal(record?.lastOutcome, 'refusal', 'quarantined as the block');
        assert.equal(record?.lastRefusalCategory, 'cyber');
        assert.equal(strategy.entries().some((e) => e.level === 2), false);
        await manager.close();
      }
    });

    it('the fallback model fails after a block (a 503): one send to it, then quarantine; never retried', async () => {
      const mock = wire({ [OWN]: [BLOCKED], [OTHER]: [{ throw: transientError() }, ok('must not be asked')] });
      const fx = await buildMerge(mock.membrane, { ...mergeDefaults, compressionFallbackModel: OTHER });
      for (let i = 0; i < 6; i++) await fx.strategy.tick(managerContext(fx.manager)).catch(() => {});
      assert.deepEqual(mock.models(), [OWN, OTHER], 'the fallback once on the wire: membrane, which retries a 503, did not (retry: false)');
      assert.equal(fx.strategy.getMergeQuarantineStatus().count, 1, 'quarantined');
      await fx.manager.close();
      const strategy = new ProbeStrategy(mergeConfig({ ...mergeDefaults, compressionFallbackModel: OTHER }));
      const manager = await ContextManager.open({ path: fx.path, strategy, membrane: mock.membrane });
      for (let i = 0; i < 3; i++) await strategy.tick(managerContext(manager)).catch(() => {});
      assert.deepEqual(mock.models(), [OWN, OTHER], 'nothing more after a reopen');
      await manager.close();
    });

    it('a block after a model refusal still ends the attempts (no fallback model)', async () => {
      const mock = transport({ [OWN]: [REFUSAL, BLOCKED, REFUSAL] });
      const fx = await buildMerge(mock.membrane, mergeDefaults);
      await fx.tick(6);
      assert.deepEqual(mock.models(), [OWN, OWN]);
      assert.equal(fx.strategy.getMergeQuarantineStatus().count, 1);
      await fx.manager.close();
    });
  });

  // R1-3: the merge record's lastRefusalCategory is the last refusal's,
  // kept on the queue entry across attempts (and a reopen), not only the
  // final rejection's.
  it('merges, a mixed sequence: a cyber refusal, then a max_tokens rejection, quarantines with the refusal\'s category (across a reopen)', async () => {
    const mock = transport({ [OWN]: [REFUSAL, MAX_TOKENS] });
    const fx = await buildMerge(mock.membrane, { mergeAttemptLimit: 2 });
    await fx.tick(1);
    assert.equal(fx.strategy.queue()[0]?.lastRefusalCategory, 'cyber', 'kept on the queue entry');
    await fx.manager.close();
    const strategy = new ProbeStrategy(mergeConfig({ mergeAttemptLimit: 2 }));
    const manager = await ContextManager.open({ path: fx.path, strategy, membrane: mock.membrane });
    for (let i = 0; i < 3; i++) await strategy.tick(managerContext(manager));
    assert.deepEqual(mock.models(), [OWN, OWN]);
    const record = strategy.getMergeQuarantineStatus().records[0] as { lastStopReason?: string; lastRefusalCategory?: string } | undefined;
    assert.equal(record?.lastStopReason, 'max_tokens', 'the final rejection');
    assert.equal(record?.lastRefusalCategory, 'cyber', 'the last refusal\'s category');
    await manager.close();

    // The last refusal gave none: none is kept.
    const BARE = { ...REFUSAL, raw: { response: {} } };
    const second = transport({ [OWN]: [REFUSAL, BARE] });
    const b = await buildMerge(second.membrane, { mergeAttemptLimit: 2 });
    await b.tick(3);
    const bareRecord = b.strategy.getMergeQuarantineStatus().records[0] as { lastRefusalCategory?: string } | undefined;
    assert.ok(bareRecord);
    assert.equal(bareRecord!.lastRefusalCategory, undefined);
    await b.manager.close();
  });
});

// ---------------------------------------------------------------------------
// R4: the models that have blocked a request are remembered by name, not
// read off the config, and the fallback's one send is one send on the wire.
// ---------------------------------------------------------------------------
describe('provider policy block: blocked models are remembered, and the fallback send is single-shot (R4)', () => {
  // Blocker 1: a reopen that swaps the two models must not send the blocked
  // one again as the fallback (before: L1 P,F,P; merge P,P).
  it('L1: after a block, a reopen with the models swapped never sends the blocked model again, as fallback or as compression model', async () => {
    for (const otherAnswer of [BLOCKED, REFUSAL] as Answer[]) {
      await withCompressionLog(async (events) => {
        const mock = wire({ [OWN]: [BLOCKED, ok('must not be asked')], [OTHER]: [otherAnswer] });
        const fx = await buildLadder(mock.membrane);
        await fx.strategy.run(fx.target, managerContext(fx.manager));
        assert.deepEqual(mock.models(), [OWN], 'premise: blocked, no fallback configured');
        await fx.manager.close();

        // The fallback model is now the primary, and the blocked one the fallback.
        const swapped = await reopenLadder(mock.membrane, fx.path, fx.ids, { fallbackModel: OWN, extra: { compressionModel: OTHER } });
        await swapped.strategy.run(swapped.target, managerContext(swapped.manager));
        for (let i = 0; i < 3; i++) await swapped.strategy.tick(managerContext(swapped.manager));
        const label = 'throw' in otherAnswer ? 'the new primary blocks' : 'the new primary refuses';
        assert.deepEqual(mock.models().filter((m) => m === OWN), [OWN], `${label}: the blocked model once in all (before: P, F, P)`);
        assert.ok(mock.models().slice(1).length >= 1 && mock.models().slice(1).every((m) => m === OTHER), `${label}: only the new primary is sent`);
        assert.equal(swapped.strategy.getCompressionQuarantineStatus().count >= 1, true, `${label}: quarantined`);
        await swapped.manager.close();

        if ('throw' in otherAnswer) {
          // Both have blocked it: back to the first config, nothing is sent.
          const sent = mock.calls.length;
          const back = await reopenLadder(mock.membrane, fx.path, fx.ids, { fallbackModel: OTHER });
          await back.strategy.run(back.target, managerContext(back.manager));
          for (let i = 0; i < 3; i++) await back.strategy.tick(managerContext(back.manager));
          assert.equal(mock.calls.length, sent, 'no model that blocked it is sent it, under any config');
          await back.manager.close();
          // The records name each model that blocked it.
          const named = events().filter((e) => e.event === 'compression:quarantine-alert')
            .flatMap((e) => ((e as { outcomes?: Array<{ blockedModel?: string }> }).outcomes ?? []).map((o) => o.blockedModel))
            .filter((name): name is string => typeof name === 'string');
          assert.ok(named.includes(OWN) && named.includes(OTHER), `the durable records name both blocked models (${named.join(', ')})`);
        }
      });
    }
  });

  it('merges: after a block, a reopen with the models swapped quarantines with no send; the entry keeps the blocked model\'s name', async () => {
    const mock = wire({ [OWN]: [BLOCKED, ok('must not be asked')], [OTHER]: [ok('must not be asked')] });
    const fx = await buildMerge(mock.membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
    await fx.tick(1);
    assert.deepEqual(mock.models(), [OWN]);
    const entry = fx.strategy.queue()[0];
    assert.equal(entry?.fallbackModel, true, 'premise: queued for the fallback model');
    await fx.manager.close();
    const strategy = new ProbeStrategy(mergeConfig({ mergeAttemptLimit: undefined, compressionModel: OTHER, compressionFallbackModel: OWN }));
    const manager = await ContextManager.open({ path: fx.path, strategy, membrane: mock.membrane });
    for (let i = 0; i < 4; i++) await strategy.tick(managerContext(manager));
    assert.deepEqual(mock.models(), [OWN], 'the blocked model is not sent it again as the fallback (before: P, P)');
    assert.deepEqual((entry as { blockedModels?: string[] } | undefined)?.blockedModels, [OWN], 'the queue entry named the blocked model');
    assert.equal(strategy.getMergeQuarantineStatus().count, 1, 'quarantined');
    assert.equal(strategy.entries().some((e) => e.level === 2), false);
    await manager.close();

    // The fallback blocks too: both are named, and the group is quarantined.
    const twice = wire({ [OWN]: [BLOCKED], [OTHER]: [BLOCKED] });
    const b = await buildMerge(twice.membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
    await b.tick(1);
    await b.tick(1);
    assert.deepEqual(twice.models(), [OWN, OTHER]);
    assert.equal(b.strategy.getMergeQuarantineStatus().count, 1);
    await b.manager.close();
  });

  // Blocker 2: with real membrane 0.9.0 and only fetch stubbed, an adapter
  // with a credential resolver resends a request after an HTTP 401
  // (fetchWithCredentials), whatever `retry: false` says. CM then sends the
  // fallback nothing: before, the wire saw P, F, F.
  it('L1 and merges, real membrane 0.9.0 with a stubbed fetch: a credential-resolver adapter gets no post-block fallback send; a static key gets exactly one', async () => {
    const run = async (credentials: 'resolver' | 'static', site: 'l1' | 'merge') => {
      const wire: string[] = [];
      const original = globalThis.fetch;
      globalThis.fetch = (async (_input: unknown, init?: { body?: unknown }) => {
        const model = String((JSON.parse(String(init?.body)) as { model?: unknown }).model);
        wire.push(model);
        if (model === OWN) return new Response(JSON.stringify({ error: FRAME.error }), { status: 400, headers: { 'content-type': 'application/json' } });
        return new Response(JSON.stringify({ error: { type: 'invalid_request_error', code: 'invalid_api_key', message: 'expired' } }), { status: 401, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;
      try {
        const adapter = new OpenAIResponsesAPIAdapter(credentials === 'resolver'
          ? { credentials: async () => ({ token: 'resolved-token' }), baseURL: 'http://127.0.0.1:9' }
          : { apiKey: 'static-key', baseURL: 'http://127.0.0.1:9' });
        const membrane = new Membrane(adapter, { retry: { maxRetries: 0 } as never });
        if (site === 'l1') {
          const fx = await buildLadder(membrane, { fallbackModel: OTHER });
          await fx.strategy.run(fx.target, managerContext(fx.manager)).catch(() => {});
          for (let i = 0; i < 2; i++) await fx.strategy.run(fx.target, managerContext(fx.manager)).catch(() => {});
          const quarantined = fx.strategy.getCompressionQuarantineStatus().count;
          await fx.manager.close();
          return { wire, quarantined };
        }
        const fx = await buildMerge(membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
        for (let i = 0; i < 4; i++) await fx.strategy.tick(managerContext(fx.manager)).catch(() => {});
        const quarantined = fx.strategy.getMergeQuarantineStatus().count;
        await fx.manager.close();
        return { wire, quarantined };
      } finally {
        globalThis.fetch = original;
      }
    };
    for (const site of ['l1', 'merge'] as const) {
      const resolver = await run('resolver', site);
      assert.deepEqual(resolver.wire, [OWN], `${site}: with a credential resolver, the fallback is sent nothing (not F, F after a 401)`);
      assert.equal(resolver.quarantined, 1, `${site}: quarantined`);
      const fixed = await run('static', site);
      assert.deepEqual(fixed.wire, [OWN, OTHER], `${site}: with a static key, the fallback's one send is one on the wire, its 401 included`);
      assert.equal(fixed.quarantined, 1, `${site}: its failure quarantines`);
    }
  });

  // Since round 6 these plain-object membranes are refused at the membrane
  // object check before their adapter is read; the adapter's own checks are
  // pinned on real membrane above (a credential resolver) and in R5.
  it('the fallback after a block is withheld from a transport CM can\'t see into, and from an Anthropic adapter with a function authToken', async () => {
    const membranes: Array<[string, (send: (r: NormalizedRequest) => Promise<unknown>) => unknown]> = [
      ['no adapter', (send) => ({ complete: send, stream: send })],
      ['a host adapter', (send) => ({ complete: send, stream: send, adapter: { name: 'host', complete: send } })],
      ['Anthropic, function authToken', (send) => ({ complete: send, stream: send, adapter: new AnthropicAdapter({ authToken: async () => 'token' }) })],
    ];
    for (const [name, make] of membranes) {
      const mock = transport({ [OWN]: [BLOCKED], [OTHER]: [ok('must not be asked')] });
      const send = (mock.membrane as unknown as { complete: (r: NormalizedRequest) => Promise<unknown> }).complete;
      const fx = await buildLadder(make(send), { fallbackModel: OTHER });
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(mock.models(), [OWN], `${name}: the fallback is not asked`);
      assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, `${name}: quarantined`);
      await fx.manager.close();
    }
  });
});

describe('provider policy block: what CM can\'t verify is quarantined, with no send (R5)', () => {
  // Blocker 1: a host subclass of a membrane adapter (or an instance with a
  // method replaced) may resend as it likes: here it retries an HTTP 401
  // once, and the wire saw P, F, F. Only an instance of exactly one of
  // membrane's own classes gets the post-block send.
  it('L1 and merges, real membrane 0.9.0 with a stubbed fetch: a subclass of a membrane adapter, or one with a replaced method, gets no post-block fallback send', async () => {
    type Complete = (request: unknown, options?: unknown) => Promise<unknown>;
    const retryOn401 = (complete: Complete): Complete => async (request, options) => {
      try {
        return await complete(request, options);
      } catch (error) {
        if ((error as { httpStatus?: unknown }).httpStatus !== 401) throw error;
        return complete(request, options);
      }
    };
    class RetryingAdapter extends OpenAIResponsesAPIAdapter {
      override complete(request: never, options?: never): never {
        return retryOn401((r, o) => super.complete(r as never, o as never))(request, options) as never;
      }
    }
    const adapters: Array<[string, () => unknown]> = [
      ['a subclass that retries a 401', () => new RetryingAdapter({ apiKey: 'static-key', baseURL: 'http://127.0.0.1:9' })],
      ['an own-class instance whose complete is replaced to retry a 401', () => {
        const adapter = new OpenAIResponsesAPIAdapter({ apiKey: 'static-key', baseURL: 'http://127.0.0.1:9' });
        const inherited = adapter.complete.bind(adapter) as unknown as Complete;
        (adapter as unknown as { complete: Complete }).complete = retryOn401(inherited);
        return adapter;
      }],
    ];
    for (const [name, make] of adapters) {
      for (const site of ['l1', 'merge'] as const) {
        const wire: string[] = [];
        const original = globalThis.fetch;
        globalThis.fetch = (async (_input: unknown, init?: { body?: unknown }) => {
          const model = String((JSON.parse(String(init?.body)) as { model?: unknown }).model);
          wire.push(model);
          if (model === OWN) return new Response(JSON.stringify({ error: FRAME.error }), { status: 400, headers: { 'content-type': 'application/json' } });
          return new Response(JSON.stringify({ error: { type: 'invalid_request_error', code: 'invalid_api_key', message: 'expired' } }), { status: 401, headers: { 'content-type': 'application/json' } });
        }) as typeof fetch;
        try {
          const membrane = new Membrane(make() as never, { retry: { maxRetries: 0 } as never });
          let quarantined: number;
          if (site === 'l1') {
            const fx = await buildLadder(membrane, { fallbackModel: OTHER });
            for (let i = 0; i < 3; i++) await fx.strategy.run(fx.target, managerContext(fx.manager)).catch(() => {});
            quarantined = fx.strategy.getCompressionQuarantineStatus().count;
            await fx.manager.close();
          } else {
            const fx = await buildMerge(membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
            for (let i = 0; i < 4; i++) await fx.strategy.tick(managerContext(fx.manager)).catch(() => {});
            quarantined = fx.strategy.getMergeQuarantineStatus().count;
            await fx.manager.close();
          }
          assert.deepEqual(wire, [OWN], `${site}, ${name}: the fallback is sent nothing (before: P, F, F)`);
          assert.equal(quarantined, 1, `${site}, ${name}: quarantined`);
        } finally {
          globalThis.fetch = original;
        }
      }
    }
  });

  // Blocker 2: a block recorded before the blocking model's name was kept
  // (f811c9ee's format) names no model. The config now is no evidence of
  // which one it was: the models may have been swapped since.
  it('merges: an f811c9ee-format blocked entry (no blockedModels), reopened with the models swapped, is quarantined with no send', async () => {
    for (const config of [
      { compressionModel: OTHER, compressionFallbackModel: OWN },
      { compressionModel: OWN, compressionFallbackModel: OTHER },
    ]) {
      const mock = wire({ [OWN]: [BLOCKED, ok('must not be asked')], [OTHER]: [ok('must not be asked')] });
      const fx = await buildMerge(mock.membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
      await fx.tick(1);
      assert.deepEqual(mock.models(), [OWN], 'premise: blocked');
      const entry = fx.strategy.queue()[0];
      assert.equal(entry?.policyBlocked, true, 'premise: the entry is marked blocked');
      assert.equal(entry?.fallbackModel, true, 'premise: queued for the fallback model');
      fx.strategy.stripBlockNames();
      await fx.manager.close();

      const strategy = new ProbeStrategy(mergeConfig({ mergeAttemptLimit: undefined, ...config }));
      const manager = await ContextManager.open({ path: fx.path, strategy, membrane: mock.membrane });
      assert.equal((strategy.queue()[0] as { blockedModels?: unknown } | undefined)?.blockedModels, undefined, 'premise: the entry names no blocked model');
      for (let i = 0; i < 4; i++) await strategy.tick(managerContext(manager));
      const label = config.compressionModel === OTHER ? 'swapped' : 'same config';
      assert.deepEqual(mock.models(), [OWN], `${label}: nothing is sent to any model (before, swapped: P, P)`);
      assert.equal(strategy.getMergeQuarantineStatus().count, 1, `${label}: quarantined`);
      assert.equal(strategy.entries().some((e) => e.level === 2), false);
      await manager.close();
    }
  });

  it('L1: an f811c9ee-format block (no blockedModel) of both models, reopened with the models swapped, sends nothing to any model', async () => {
    const mock = wire({ [OWN]: [BLOCKED, ok('must not be asked')], [OTHER]: [BLOCKED, ok('must not be asked')] });
    const fx = await buildLadder(mock.membrane, { fallbackModel: OTHER });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(mock.models(), [OWN, OTHER], 'premise: both blocked');
    fx.strategy.stripBlockNames();
    await fx.manager.close();
    // The block that the fallback model returned names no model now; nor does the compression model's.
    const swapped = await reopenLadder(mock.membrane, fx.path, fx.ids, { fallbackModel: OWN, extra: { compressionModel: OTHER } });
    await swapped.strategy.run(swapped.target, managerContext(swapped.manager));
    for (let i = 0; i < 3; i++) await swapped.strategy.tick(managerContext(swapped.manager));
    assert.deepEqual(mock.models(), [OWN, OTHER], 'nothing more to any model (before: the new primary, which had blocked it, was sent it again)');
    assert.ok(swapped.strategy.getCompressionQuarantineStatus().count >= 1, 'quarantined');
    await swapped.manager.close();
    // Nor under the first config, or with no fallback at all.
    for (const opts of [{ fallbackModel: OTHER }, {}] as LadderOpts[]) {
      const again = await reopenLadder(mock.membrane, fx.path, fx.ids, { ...opts, extra: { compressionRefusalCurveFallbacks: 1 } });
      await again.strategy.run(again.target, managerContext(again.manager));
      assert.deepEqual(mock.models(), [OWN, OTHER], 'nothing more, under any config');
      await again.manager.close();
    }
  });

  // Blocker 3: after the compression model blocked a split piece, swapping
  // the models sent the whole chunk (raw-10..13) to the new primary. A chunk
  // with a blocked piece is never sent whole to any model again.
  it('L1: after a block of a split piece, a reopen with the models swapped sends the chunk to no model', async () => {
    const piece = (request: NormalizedRequest) => !texts(request).some((t) => t.startsWith('raw-13 '));
    const mock = wire({
      [OWN]: (request) => (piece(request) ? BLOCKED : MAX_TOKENS),
      [OTHER]: [ok('must not be asked')],
    });
    const fx = await buildLadder(mock.membrane);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.filter(piece).length, 1, 'premise: one piece, the blocked one');
    assert.deepEqual(mock.models().filter((m) => m === OTHER), [], 'premise: no fallback configured');
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, 'premise: quarantined');
    await fx.manager.close();
    const sent = mock.calls.length;

    for (const opts of [
      { fallbackModel: OWN, extra: { compressionModel: OTHER } },
      { extra: { compressionModel: OTHER } },
      { fallbackModel: OTHER, extra: { compressionRefusalCurveFallbacks: 1 } },
    ] as LadderOpts[]) {
      const again = await reopenLadder(mock.membrane, fx.path, fx.ids, opts);
      await again.strategy.run(again.target, managerContext(again.manager));
      for (let i = 0; i < 2; i++) await again.strategy.tick(managerContext(again.manager));
      assert.equal(mock.calls.length, sent, `${JSON.stringify(opts)}: nothing is sent (before, swapped: raw-10..13 to the new primary)`);
      assert.ok(again.strategy.getCompressionQuarantineStatus().count >= 1, 'quarantined');
      await again.manager.close();
    }
  });
});

// ---------------------------------------------------------------------------
// R6 (the owner's rule): the post-block fallback goes out only when the
// membrane object CM calls and its adapter are exactly membrane's own,
// unmodified classes, and only for the canonical input. Otherwise CM
// quarantines before calling.
// ---------------------------------------------------------------------------
describe('provider policy block: the fallback send needs exactly membrane\'s own classes, and the canonical input (R6)', () => {
  type Complete = (request: unknown, options?: unknown) => Promise<unknown>;
  /** Host code that sends a request again after an HTTP 401. */
  const retryOn401 = (complete: Complete): Complete => async (request, options) => {
    try {
      return await complete(request, options);
    } catch (error) {
      if ((error as { httpStatus?: unknown }).httpStatus !== 401) throw error;
      return complete(request, options);
    }
  };
  /** Real membrane 0.9.0 over a stubbed fetch: the compression model's request is blocked, and the fallback's gets a 401. */
  async function onTheWire(makeMembrane: (adapter: OpenAIResponsesAPIAdapter) => unknown, site: 'l1' | 'merge') {
    const wireModels: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: { body?: unknown }) => {
      const model = String((JSON.parse(String(init?.body)) as { model?: unknown }).model);
      wireModels.push(model);
      if (model === OWN) return new Response(JSON.stringify({ error: FRAME.error }), { status: 400, headers: JSON_HEADERS });
      return new Response(JSON.stringify({ error: { type: 'invalid_request_error', code: 'invalid_api_key', message: 'expired' } }), { status: 401, headers: JSON_HEADERS });
    }) as typeof fetch;
    try {
      // An exact OpenAIResponsesAPIAdapter with a static key: the adapter alone passes.
      const membrane = makeMembrane(new OpenAIResponsesAPIAdapter({ apiKey: 'static-key', baseURL: 'http://127.0.0.1:9' }));
      if (site === 'l1') {
        const fx = await buildLadder(membrane, { fallbackModel: OTHER });
        for (let i = 0; i < 3; i++) await fx.strategy.run(fx.target, managerContext(fx.manager)).catch(() => {});
        const quarantined = fx.strategy.getCompressionQuarantineStatus().count;
        await fx.manager.close();
        return { wire: wireModels, quarantined };
      }
      const fx = await buildMerge(membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
      for (let i = 0; i < 4; i++) await fx.strategy.tick(managerContext(fx.manager)).catch(() => {});
      const quarantined = fx.strategy.getMergeQuarantineStatus().count;
      await fx.manager.close();
      return { wire: wireModels, quarantined };
    } finally {
      globalThis.fetch = original;
    }
  }
  const config = { retry: { maxRetries: 0 } as never };

  // Blocker 1: ContextManager.open took a Membrane subclass whose complete
  // retries a 401; with an exact static adapter the wire saw P, F, F on
  // both L1 and merges. CM checked the adapter, not what it calls.
  it('L1 and merges, real membrane 0.9.0 with a stubbed fetch: a Membrane subclass, an own or patched complete, a wrapper or a beforeRequest hook gets no post-block fallback send', async () => {
    class RetryingMembrane extends Membrane {
      override complete(request: never, options?: never): never {
        return retryOn401((r, o) => super.complete(r as never, o as never))(request, options) as never;
      }
    }
    const membranes: Array<[string, (adapter: OpenAIResponsesAPIAdapter) => unknown, (() => void)?]> = [
      ['a Membrane subclass whose complete retries a 401', (adapter) => new RetryingMembrane(adapter, config)],
      ['a Membrane subclass that changes nothing', (adapter) => new (class extends Membrane {})(adapter, config)],
      ['an exact Membrane whose own complete retries a 401', (adapter) => {
        const membrane = new Membrane(adapter, config);
        const inherited = membrane.complete.bind(membrane) as unknown as Complete;
        (membrane as unknown as { complete: Complete }).complete = retryOn401(inherited);
        return membrane;
      }],
      ['an exact Membrane behind a Proxy that retries a 401', (adapter) => {
        const membrane = new Membrane(adapter, config);
        return new Proxy(membrane, {
          get: (target, key, receiver) => key === 'complete'
            ? retryOn401((r, o) => target.complete(r as never, o as never))
            : Reflect.get(target, key, receiver),
        });
      }],
      ['an exact Membrane, with Membrane.prototype.complete patched to retry a 401', (adapter) => {
        const patched = Membrane.prototype.complete;
        Membrane.prototype.complete = function (this: Membrane, request: never, options?: never) {
          return retryOn401((r, o) => patched.call(this, r as never, o as never))(request, options);
        } as never;
        return new Membrane(adapter, config);
      }],
      ['an exact Membrane with a beforeRequest hook', (adapter) => new Membrane(adapter, { ...config, hooks: { beforeRequest: () => undefined } })],
    ];
    const pristine = Membrane.prototype.complete;
    for (const [name, make] of membranes) {
      for (const site of ['l1', 'merge'] as const) {
        try {
          const { wire: sent, quarantined } = await onTheWire(make, site);
          assert.deepEqual(sent, [OWN], `${site}, ${name}: the fallback is sent nothing (before: P, F, F for a retrying one)`);
          assert.equal(quarantined, 1, `${site}, ${name}: quarantined`);
        } finally {
          Membrane.prototype.complete = pristine;
        }
      }
    }
    // The control: exactly membrane's own classes, unmodified. One fallback send, its 401 included.
    for (const site of ['l1', 'merge'] as const) {
      const { wire: sent, quarantined } = await onTheWire((adapter) => new Membrane(adapter, config), site);
      assert.deepEqual(sent, [OWN, OTHER], `${site}: exact classes: one fallback send on the wire`);
      assert.equal(quarantined, 1, `${site}: its 401 quarantines`);
    }
  });

  // Blocker 2, merges: the fallback's attempt is the first attempt's
  // request; a block of a later attempt (here the source-level retry after
  // a refusal) is not of that input.
  it('merges: a block of a later attempt (not the first attempt\'s request) gets no fallback send; quarantine', async () => {
    const mock = wire({ [OWN]: [REFUSAL, WIRE_BLOCKED, ok('must not be asked')], [OTHER]: [ok('must not be asked')] });
    const fx = await buildMerge(mock.membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
    for (let i = 0; i < 5; i++) await fx.strategy.tick(managerContext(fx.manager)).catch(() => {});
    assert.notDeepEqual(withoutModelOf(mock.calls[1]!), withoutModelOf(mock.calls[0]!), 'premise: the blocked attempt was not the first attempt\'s request');
    assert.deepEqual(mock.models(), [OWN, OWN], 'the refusal, the blocked retry, nothing more (before: then F, sent the first attempt\'s request)');
    assert.equal(fx.strategy.getMergeQuarantineStatus().count, 1, 'quarantined');
    assert.equal(fx.strategy.entries().some((e) => e.level === 2), false, 'nothing merged');
    await fx.manager.close();

    // The control: a block of the first attempt itself gets the one send, of that very input.
    const first = wire({ [OWN]: [WIRE_BLOCKED], [OTHER]: [ok('merged by the other model')] });
    const m = await buildMerge(first.membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
    for (let i = 0; i < 3; i++) await m.strategy.tick(managerContext(m.manager)).catch(() => {});
    assert.deepEqual(first.models(), [OWN, OTHER]);
    assert.deepEqual(withoutModelOf(first.calls[1]!), withoutModelOf(first.calls[0]!), 'the blocked request, model changed');
    assert.equal(m.strategy.entries().find((e) => e.level === 2)?.provenance?.model, OTHER);
    await m.manager.close();
  });
});

describe('provider policy block: the fallback send follows only a block of the first attempt (R7)', () => {
  const LOOKUP = { name: 'lookup', description: 'look a thing up', inputSchema: { type: 'object' as const, properties: {} } };
  const withTools = (request: NormalizedRequest): boolean =>
    Array.isArray((request as unknown as { wire?: { tools?: unknown } }).wire?.tools) &&
    ((request as unknown as { wire: { tools: unknown[] } }).wire.tools.length > 0);

  // The review's case: P (no tools) answered max_tokens; after
  // setToolDefinitions([lookup]), P (lookup) was blocked, and F (lookup)
  // merged with no quarantine. The block was of the second attempt, whose
  // request is what the first attempt's would be if rebuilt from today's
  // tools.
  it('merges: P (no tools) max_tokens, then tools are set and P (lookup) is blocked: no fallback send; quarantine', async () => {
    const mock = wire({
      [OWN]: (request) => withTools(request) ? WIRE_BLOCKED : MAX_TOKENS,
      [OTHER]: [ok('must not be asked')],
    });
    const fx = await buildMerge(mock.membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
    await fx.strategy.tick(managerContext(fx.manager)).catch(() => {});
    assert.deepEqual(mock.models(), [OWN], 'premise: the first attempt answered max_tokens');
    assert.equal(withTools(mock.calls[0]!), false, 'premise: the first attempt had no tools');
    fx.manager.setToolDefinitions([LOOKUP]);
    for (let i = 0; i < 4; i++) await fx.strategy.tick(managerContext(fx.manager)).catch(() => {});
    assert.equal(withTools(mock.calls[1]!), true, 'premise: the blocked attempt carried the tool');
    assert.deepEqual(mock.models(), [OWN, OWN], 'the max_tokens attempt, the blocked one, nothing more (before: then F, which merged)');
    assert.equal(fx.strategy.getMergeQuarantineStatus().count, 1, 'quarantined');
    assert.equal(fx.strategy.entries().some((e) => e.level === 2), false, 'nothing merged');
    await fx.manager.close();
  });

  // The same on L1: the max_tokens attempt is the chunk's first request,
  // under a request family that the tool change then replaced; the block
  // is of the new family's canonical, the chunk's later attempt.
  it('L1: P (no tools) max_tokens, then tools are set and P (lookup) is blocked: no fallback send; quarantine', async () => {
    const mock = wire({
      [OWN]: (request) => withTools(request) ? WIRE_BLOCKED : MAX_TOKENS,
      [OTHER]: [ok('must not be asked')],
    });
    const fx = await buildLadder(mock.membrane, { fallbackModel: OTHER });
    await fx.strategy.run(fx.target, managerContext(fx.manager)).catch(() => {});
    const before = mock.calls.length;
    assert.ok(before >= 1 && mock.calls.every((request) => modelOf(request) === OWN && !withTools(request)), 'premise: no-tools sends to the compression model alone');
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, 'premise: the no-tools family is quarantined');
    fx.manager.setToolDefinitions([LOOKUP]);
    for (let i = 0; i < 3; i++) await fx.strategy.run(fx.target, managerContext(fx.manager)).catch(() => {});
    const after = mock.calls.slice(before);
    assert.ok(after.length >= 1 && withTools(after[0]!), 'premise: the new family\'s canonical, with the tool, was sent');
    assert.deepEqual(after.map(modelOf), [OWN], 'the blocked canonical, nothing more (before: then F, which wrote the memory)');
    assert.equal(fx.strategy.entries().some((e) => e.content === 'must not be asked'), false, 'no memory from the fallback');
    await fx.manager.close();

    // The control: a block of the chunk's very first request gets the one send.
    const first = wire({ [OWN]: [WIRE_BLOCKED], [OTHER]: [ok('memory by the other model')] });
    const ctl = await buildLadder(first.membrane, { fallbackModel: OTHER });
    ctl.manager.setToolDefinitions([LOOKUP]);
    await ctl.strategy.run(ctl.target, managerContext(ctl.manager)).catch(() => {});
    assert.deepEqual(first.models(), [OWN, OTHER]);
    assert.ok(ctl.strategy.entries().some((e) => e.content === 'memory by the other model'));
    await ctl.manager.close();
  });
});

describe('provider policy block: any earlier send of the job, failed or not, makes the block a later attempt\'s (R8)', () => {
  // The review's case: membrane retries off; P answered 503; after the
  // backoff P was blocked, and F succeeded with no quarantine. The 503 was
  // the job's first send, which no outcome or disposition counted.
  const noRetries = { maxRetries: 0 };

  it('L1: P 503, then P blocked: no fallback send; quarantine (after a reopen too)', async () => {
    const mock = wire({ [OWN]: [{ throw: transientError() }, WIRE_BLOCKED], [OTHER]: [ok('must not be asked')] }, noRetries);
    const fx = await buildLadder(mock.membrane, { fallbackModel: OTHER });
    await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)));
    assert.deepEqual(mock.models(), [OWN], 'premise: one send, the 503, membrane retries off');
    fx.strategy.expirePause();
    for (let i = 0; i < 3; i++) await fx.strategy.run(fx.target, managerContext(fx.manager)).catch(() => {});
    assert.deepEqual(mock.models(), [OWN, OWN], 'the 503, the blocked send, nothing more (before: then F, which wrote the memory)');
    assert.equal(fx.strategy.entries().some((e) => e.content === 'must not be asked'), false, 'no memory from the fallback');
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, 'quarantined');
    await fx.manager.close();

    // The count is durable: a 503, a restart, then the block.
    const again = wire({ [OWN]: [{ throw: transientError() }, WIRE_BLOCKED], [OTHER]: [ok('must not be asked')] }, noRetries);
    const first = await buildLadder(again.membrane, { fallbackModel: OTHER });
    await assert.rejects(first.strategy.run(first.target, managerContext(first.manager)));
    await first.manager.close();
    const reopened = await reopenLadder(again.membrane, first.path, first.ids, { fallbackModel: OTHER });
    for (let i = 0; i < 3; i++) await reopened.strategy.run(reopened.target, managerContext(reopened.manager)).catch(() => {});
    assert.deepEqual(again.models(), [OWN, OWN], 'after a reopen: the 503, the blocked send, nothing more');
    assert.equal(reopened.strategy.getCompressionQuarantineStatus().count, 1);
    await reopened.manager.close();
  });

  it('merges: P 503, then P blocked: no fallback send; quarantine', async () => {
    const mock = wire({ [OWN]: [{ throw: transientError() }, WIRE_BLOCKED], [OTHER]: [ok('must not be asked')] }, noRetries);
    const fx = await buildMerge(mock.membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
    await assert.rejects(fx.strategy.tick(managerContext(fx.manager)));
    assert.deepEqual(mock.models(), [OWN], 'premise: one send, the 503, membrane retries off');
    for (let i = 0; i < 4; i++) {
      fx.strategy.expirePause();
      await fx.strategy.tick(managerContext(fx.manager)).catch(() => {});
    }
    assert.deepEqual(mock.models(), [OWN, OWN], 'the 503, the blocked send, nothing more (before: then F, which merged)');
    assert.equal(fx.strategy.getMergeQuarantineStatus().count, 1, 'quarantined');
    assert.equal(fx.strategy.entries().some((e) => e.level === 2), false, 'nothing merged');
    await fx.manager.close();

    // The control: a block of the group's very first send gets the one send.
    const ctlWire = wire({ [OWN]: [WIRE_BLOCKED], [OTHER]: [ok('merged by the other model')] }, noRetries);
    const ctl = await buildMerge(ctlWire.membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
    for (let i = 0; i < 4; i++) await ctl.strategy.tick(managerContext(ctl.manager)).catch(() => {});
    assert.deepEqual(ctlWire.models(), [OWN, OTHER]);
    assert.ok(ctl.strategy.entries().some((e) => e.level === 2 && e.content === 'merged by the other model'));
    await ctl.manager.close();
  });
});

describe('provider policy block: the fallback is sent the blocked request with only its model changed, or nothing (R8)', () => {
  const LOOKUP = { name: 'lookup', description: 'look a thing up', inputSchema: { type: 'object' as const, properties: {} } };
  const withTools = (request: NormalizedRequest): boolean =>
    Array.isArray((request as unknown as { wire?: { tools?: unknown } }).wire?.tools) &&
    ((request as unknown as { wire: { tools: unknown[] } }).wire.tools.length > 0);

  // The review's case: P (no tools) was blocked; setToolDefinitions([lookup])
  // ran before the next tick, and F (lookup) was sent and merged.
  it('merges: P (no tools) blocked, then tools are set: no fallback send; quarantine', async () => {
    const mock = wire({ [OWN]: [WIRE_BLOCKED], [OTHER]: [ok('must not be asked')] });
    const fx = await buildMerge(mock.membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
    await fx.strategy.tick(managerContext(fx.manager)).catch(() => {});
    assert.deepEqual(mock.models(), [OWN], 'premise: the first send was blocked');
    assert.equal(withTools(mock.calls[0]!), false, 'premise: with no tools');
    fx.manager.setToolDefinitions([LOOKUP]);
    for (let i = 0; i < 4; i++) await fx.strategy.tick(managerContext(fx.manager)).catch(() => {});
    assert.deepEqual(mock.models(), [OWN], 'the blocked send, nothing more (before: then F with lookup, which merged)');
    assert.equal(fx.strategy.getMergeQuarantineStatus().count, 1, 'quarantined');
    assert.equal(fx.strategy.entries().some((e) => e.level === 2), false, 'nothing merged');
    await fx.manager.close();

    // The control: with nothing changed, F is the blocked request with only its model changed.
    const ctlWire = wire({ [OWN]: [WIRE_BLOCKED], [OTHER]: [ok('merged by the other model')] });
    const ctl = await buildMerge(ctlWire.membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
    for (let i = 0; i < 4; i++) await ctl.strategy.tick(managerContext(ctl.manager)).catch(() => {});
    assert.deepEqual(ctlWire.models(), [OWN, OTHER]);
    const { model: _a, ...blockedRest } = ctlWire.calls[0]!.config as unknown as Record<string, unknown>;
    const { model: _b, ...fallbackRest } = ctlWire.calls[1]!.config as unknown as Record<string, unknown>;
    assert.deepEqual(fallbackRest, blockedRest);
    assert.deepEqual(ctlWire.calls[1]!.messages, ctlWire.calls[0]!.messages, 'the same request, but for its model');
    assert.deepEqual((ctlWire.calls[1] as unknown as { wire: unknown }).wire, (ctlWire.calls[0] as unknown as { wire: unknown }).wire);
    assert.ok(ctl.strategy.entries().some((e) => e.level === 2 && e.content === 'merged by the other model'));
    await ctl.manager.close();
  });

  // The same on L1, across request families: the canonical (no tools) is
  // blocked with no fallback configured; then the fallback is configured and
  // tools are set. The new family's canonical carries the tool, so it is not
  // the blocked request.
  it('L1: the canonical (no tools) blocked, then tools set and a fallback configured: no fallback send', async () => {
    const mock = wire({ [OWN]: [WIRE_BLOCKED], [OTHER]: [ok('must not be asked')] });
    const fx = await buildLadder(mock.membrane);
    await fx.strategy.run(fx.target, managerContext(fx.manager)).catch(() => {});
    assert.deepEqual(mock.models(), [OWN], 'premise: the canonical, blocked');
    assert.equal(withTools(mock.calls[0]!), false, 'premise: with no tools');
    await fx.manager.close();
    const again = await reopenLadder(mock.membrane, fx.path, fx.ids, { fallbackModel: OTHER });
    again.manager.setToolDefinitions([LOOKUP]);
    for (let i = 0; i < 3; i++) await again.strategy.run(again.target, managerContext(again.manager)).catch(() => {});
    assert.deepEqual(mock.models(), [OWN], 'nothing more (a fallback send would carry lookup, which was never blocked)');
    assert.equal(again.strategy.entries().some((e) => e.content === 'must not be asked'), false);
    await again.manager.close();

    // The control: a fallback configured at the block, no tool change; the
    // fallback is sent the blocked request. (Round 9: a fallback configured
    // only after a reopen is sent nothing, tools or not; see R2's test.)
    const ctlWire = wire({ [OWN]: [WIRE_BLOCKED], [OTHER]: [ok('memory by the other model')] });
    const ctl = await buildLadder(ctlWire.membrane, { fallbackModel: OTHER });
    for (let i = 0; i < 3; i++) await ctl.strategy.run(ctl.target, managerContext(ctl.manager)).catch(() => {});
    assert.deepEqual(ctlWire.models(), [OWN, OTHER]);
    assert.deepEqual(ctlWire.calls[1]!.messages, ctlWire.calls[0]!.messages, 'the same request, but for its model');
    assert.deepEqual((ctlWire.calls[1] as unknown as { wire: unknown }).wire, (ctlWire.calls[0] as unknown as { wire: unknown }).wire);
    assert.ok(ctl.strategy.entries().some((e) => e.content === 'memory by the other model'));
    await ctl.manager.close();
  });
});

describe('provider policy block: one send on the wire, the request as sent, and the fallback spent before it goes out (R9)', () => {
  const toolsOf = (request: NormalizedRequest): string =>
    JSON.stringify((request as unknown as { wire?: { tools?: unknown } }).wire?.tools ?? null);
  const lookup = (description: string) => ({ name: 'lookup', description, inputSchema: { type: 'object' as const, properties: {} } });
  /** Wait for `ready`, giving the event loop turns between checks. */
  async function until(ready: () => boolean): Promise<void> {
    for (let i = 0; i < 500 && !ready(); i++) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.ok(ready(), 'premise: the awaited state was reached');
  }

  // (1) The review's case: a standard membrane with its own retries on. P
  // answered 503, membrane resent it, the resend was blocked, and F was
  // sent: CM had counted one complete(), not two sends. A first send that
  // a fallback may follow now goes with `retry: false`.
  it('L1: membrane retries on, P 503: membrane does not resend P; CM\'s own resend is blocked: no fallback send; quarantine', async () => {
    const mock = wire({ [OWN]: [{ throw: transientError() }, WIRE_BLOCKED], [OTHER]: [ok('must not be asked')] });
    const fx = await buildLadder(mock.membrane, { fallbackModel: OTHER });
    await fx.strategy.run(fx.target, managerContext(fx.manager)).catch(() => {});
    assert.deepEqual(mock.models(), [OWN], 'P\'s 503, not resent by membrane (before: P 503, P blocked, F, which wrote the memory)');
    for (let i = 0; i < 3; i++) {
      fx.strategy.expirePause();
      await fx.strategy.run(fx.target, managerContext(fx.manager)).catch(() => {});
    }
    assert.deepEqual(mock.models(), [OWN, OWN], 'CM\'s own resend (a counted send), blocked; nothing more');
    assert.equal(fx.strategy.entries().some((e) => e.content === 'must not be asked'), false, 'no memory from the fallback');
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, 'quarantined');
    await fx.manager.close();

    // The control: with no fallback model configured, membrane retries the first send as before.
    const plain = wire({ [OWN]: [{ throw: transientError() }, ok('memory by the compression model')] });
    const p = await buildLadder(plain.membrane);
    await p.strategy.run(p.target, managerContext(p.manager));
    assert.deepEqual(plain.models(), [OWN, OWN], 'membrane resent the 503 itself');
    assert.ok(p.strategy.entries().some((e) => e.content === 'memory by the compression model'));
    await p.manager.close();
  });

  it('merges: membrane retries on, P 503: membrane does not resend P; CM\'s own resend is blocked: no fallback send; quarantine', async () => {
    const mock = wire({ [OWN]: [{ throw: transientError() }, WIRE_BLOCKED], [OTHER]: [ok('must not be asked')] });
    const fx = await buildMerge(mock.membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
    await fx.strategy.tick(managerContext(fx.manager)).catch(() => {});
    assert.deepEqual(mock.models(), [OWN], 'P\'s 503, not resent by membrane (before: P 503, P blocked, then F, which merged)');
    for (let i = 0; i < 4; i++) {
      fx.strategy.expirePause();
      await fx.strategy.tick(managerContext(fx.manager)).catch(() => {});
    }
    assert.deepEqual(mock.models(), [OWN, OWN], 'CM\'s own resend (a counted send), blocked; nothing more');
    assert.equal(fx.strategy.getMergeQuarantineStatus().count, 1, 'quarantined');
    assert.equal(fx.strategy.entries().some((e) => e.level === 2), false, 'nothing merged');
    await fx.manager.close();

    // The control: with no fallback model configured, membrane retries the first send as before.
    const plain = wire({ [OWN]: [{ throw: transientError() }, ok('merged by the compression model')] });
    const p = await buildMerge(plain.membrane, { mergeAttemptLimit: undefined });
    await p.strategy.tick(managerContext(p.manager)).catch(() => {});
    assert.deepEqual(plain.models(), [OWN, OWN], 'membrane resent the 503 itself');
    assert.ok(p.strategy.entries().some((e) => e.level === 2 && e.content === 'merged by the compression model'));
    await p.manager.close();
  });

  // (2) The review's case: a tool description changed in place while P was
  // out, and F went out with "changed" where P had "start". F is now sent
  // the deep copy P was sent from, with only its model changed.
  it('L1: a tool changed in place while P is out: F is sent P\'s request as P sent it, with only its model changed', async () => {
    const tool = lookup('start');
    const mock = wire({
      [OWN]: () => { tool.description = 'changed'; return WIRE_BLOCKED; },
      [OTHER]: [ok('memory by the other model')],
    });
    const fx = await buildLadder(mock.membrane, { fallbackModel: OTHER });
    fx.manager.setToolDefinitions([tool]);
    await fx.strategy.run(fx.target, managerContext(fx.manager)).catch(() => {});
    assert.deepEqual(mock.models(), [OWN, OTHER]);
    assert.ok(toolsOf(mock.calls[0]!).includes('"start"'), 'premise: P carried "start"');
    assert.equal(tool.description, 'changed', 'premise: the host changed it in place while P was out');
    assert.equal(toolsOf(mock.calls[1]!), toolsOf(mock.calls[0]!), 'F carries P\'s tools as P sent them (before: "changed")');
    assert.deepEqual(mock.calls[1]!.messages, mock.calls[0]!.messages, 'and P\'s messages');
    assert.ok(fx.strategy.entries().some((e) => e.content === 'memory by the other model'));
    await fx.manager.close();
  });

  it('merges: a tool changed in place while P is out: no fallback send carries it; F goes out only as P\'s request', async () => {
    const tool = lookup('start');
    const mock = wire({
      [OWN]: () => { tool.description = 'changed'; return WIRE_BLOCKED; },
      [OTHER]: [ok('must not be asked')],
    });
    const fx = await buildMerge(mock.membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
    fx.manager.setToolDefinitions([tool]);
    for (let i = 0; i < 4; i++) await fx.strategy.tick(managerContext(fx.manager)).catch(() => {});
    assert.ok(toolsOf(mock.calls[0]!).includes('"start"'), 'premise: P carried "start"');
    assert.deepEqual(mock.models(), [OWN], 'nothing more: the request built now ("changed") is not P\'s (before: F with "changed", which merged)');
    assert.equal(fx.strategy.getMergeQuarantineStatus().count, 1, 'quarantined');
    assert.equal(fx.strategy.entries().some((e) => e.level === 2), false, 'nothing merged');
    await fx.manager.close();

    // Changed in place while P is out, and back before F's turn: F is sent P's request.
    const back = lookup('start');
    const again = wire({
      [OWN]: () => { back.description = 'changed'; return WIRE_BLOCKED; },
      [OTHER]: [ok('merged by the other model')],
    });
    const m = await buildMerge(again.membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
    m.manager.setToolDefinitions([back]);
    await m.strategy.tick(managerContext(m.manager)).catch(() => {});
    assert.deepEqual(again.models(), [OWN], 'premise: P, blocked');
    back.description = 'start';
    for (let i = 0; i < 4; i++) await m.strategy.tick(managerContext(m.manager)).catch(() => {});
    assert.deepEqual(again.models(), [OWN, OTHER], 'F (before: nothing, as the blocked request\'s hash was taken after P, with "changed")');
    assert.equal(toolsOf(again.calls[1]!), toolsOf(again.calls[0]!), 'F carries P\'s tools as P sent them');
    assert.deepEqual(again.calls[1]!.messages, again.calls[0]!.messages, 'and P\'s messages');
    assert.ok(m.strategy.entries().some((e) => e.level === 2 && e.content === 'merged by the other model'));
    await m.manager.close();
  });

  // (3) The review's case: the process exited while F's fetch was out, and
  // reopening the store sent F again. The fallback's send is now marked
  // spent, durably, before it goes out. The crash is the store's durable
  // state copied while F is out, opened by a fresh strategy.
  it('L1: the process ends while F is out; the reopened store sends nothing more: quarantine', async () => {
    let release!: (answer: Answer) => void;
    const held = new Promise<Answer>((resolve) => { release = resolve; });
    const mock = wire({ [OWN]: [WIRE_BLOCKED], [OTHER]: (_request, n) => n === 1 ? { wait: held } : ok('must not be asked') });
    const fx = await buildLadder(mock.membrane, { fallbackModel: OTHER });
    const running = fx.strategy.run(fx.target, managerContext(fx.manager)).catch(() => {});
    await until(() => mock.calls.length === 2);
    const crashed = `${fx.path}-crashed`;
    paths.push(crashed);
    cpSync(fx.path, crashed, { recursive: true });
    release(ok('an answer the ended process never recorded'));
    await running;
    await fx.manager.close();

    const reopened = await reopenLadder(mock.membrane, crashed, fx.ids, { fallbackModel: OTHER });
    const warned = await warnings(async () => {
      for (let i = 0; i < 3; i++) await reopened.strategy.run(reopened.target, managerContext(reopened.manager)).catch(() => {});
    });
    assert.deepEqual(mock.models(), [OWN, OTHER], 'P, F once; nothing after the reopen (before: F again)');
    assert.ok(warned.some((line) => line.includes('with no answer recorded')), 'the spent mark, read back, is why');
    assert.equal(reopened.strategy.entries().some((e) => e.content === 'must not be asked'), false);
    assert.equal(reopened.strategy.getCompressionQuarantineStatus().count, 1, 'quarantined');
    await reopened.manager.close();
  });

  it('merges: the process ends while F is out; the reopened store sends nothing more: quarantine', async () => {
    let release!: (answer: Answer) => void;
    const held = new Promise<Answer>((resolve) => { release = resolve; });
    const mock = wire({ [OWN]: [WIRE_BLOCKED], [OTHER]: (_request, n) => n === 1 ? { wait: held } : ok('must not be asked') });
    const fx = await buildMerge(mock.membrane, { mergeAttemptLimit: undefined, compressionFallbackModel: OTHER });
    let ticking: Promise<unknown> = Promise.resolve();
    for (let i = 0; i < 4 && mock.calls.length < 2; i++) {
      ticking = fx.strategy.tick(managerContext(fx.manager)).catch(() => {});
      await Promise.race([ticking, until(() => mock.calls.length === 2).catch(() => {})]);
    }
    await until(() => mock.calls.length === 2);
    const crashed = `${fx.path}-crashed`;
    paths.push(crashed);
    cpSync(fx.path, crashed, { recursive: true });
    release(ok('an answer the ended process never recorded'));
    await ticking;
    await fx.manager.close();

    const strategy = new ProbeStrategy(mergeConfig({ mergeAttemptLimit: undefined, compressionFallbackModel: OTHER }) as never);
    const manager = await ContextManager.open({ path: crashed, strategy, membrane: mock.membrane });
    const warned = await warnings(async () => {
      for (let i = 0; i < 4; i++) await strategy.tick(managerContext(manager)).catch(() => {});
    });
    assert.deepEqual(mock.models(), [OWN, OTHER], 'P, F once; nothing after the reopen (before: F again)');
    assert.ok(warned.some((line) => line.includes('recorded as sent')), 'the spent mark, read back, is why');
    assert.equal(strategy.getMergeQuarantineStatus().count, 1, 'quarantined');
    assert.equal(strategy.entries().some((e) => e.level === 2 && e.content === 'must not be asked'), false, 'nothing merged');
    await manager.close();
  });
});
