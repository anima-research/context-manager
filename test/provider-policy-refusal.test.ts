import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { MembraneError, OpenAIResponsesAPIAdapter, errorFromHttpResponse } from '@animalabs/membrane';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';

import { ContextManager, AutobiographicalStrategy } from '../src/index.js';
import type { Chunk } from '../src/strategies/autobiographical.js';
import type { StrategyContext, SummaryEntry } from '../src/types/index.js';

// A provider's structured policy block (OpenAI Responses' `cyber_policy`:
// membrane 0.9.0 types an HTTP 400 one `invalid_request` and an in-band one
// (an HTTP 200 body or a stream error frame) `unknown`, and the companion
// change an in-band one `safety`, each non-retryable and keeping the code in
// providerErrorCode) is handled as a model's refusal with the category
// `cyber`: the same rungs, attempt limits, fallback model and quarantine,
// with no attempt beyond what a refusal gets. The scripted membrane below
// answers by the model a request names.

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
    } as never,
  };
}

class ProbeStrategy extends AutobiographicalStrategy {
  seed(entry: SummaryEntry): void { this.pushSummary(entry); }
  qMerge(level: number, sourceIds: string[]): void { this.enqueueMerge({ level, sourceIds }); }
  run(chunk: Chunk, ctx: StrategyContext): Promise<void> { return this.compressChunkHierarchical(chunk, ctx); }
  entries(): SummaryEntry[] { return [...this.summaries]; }
  queue() { return this.mergeQueue.map((item) => ({ ...item })); }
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
  it('takes the refusal path with category cyber, as a real cyber refusal does, and ends in quarantine with no further calls', async () => {
    await withCompressionLog(async (events) => {
      const refused = byModel({ [OWN]: [REFUSAL] });
      const a = await buildL1(refused.membrane);
      await a.strategy.run(a.target, managerContext(a.manager));

      const blocked = byModel({ [OWN]: [BLOCKED] });
      const b = await buildL1(blocked.membrane);
      await b.strategy.run(b.target, managerContext(b.manager));

      assert.deepEqual(blocked.models(), refused.models(), 'the same rungs as a refusal');
      assert.deepEqual(blocked.models(), [OWN, OWN], 'canonical, then source-only-final');
      assert.ok(blocked.calls[1]!.messages.length < blocked.calls[0]!.messages.length, 'the second rung reshaped the request');
      const status = b.strategy.getCompressionQuarantineStatus();
      assert.equal(status.count, 1, 'quarantined');
      assert.equal(status.spans[0]!.latestOutcome, 'refusal', 'as a refusal, not a provider error');
      assert.equal(status.spans[0]!.latestOutcome, a.strategy.getCompressionQuarantineStatus().spans[0]!.latestOutcome);
      assert.equal(b.target.compressed, false);
      assert.equal(b.strategy.entries().length, 1, 'only the seeded L1');

      const attempts = attemptsOf(events()).filter((m) => m.persisted === false);
      assert.ok(attempts.length >= 4, 'both ladders traced');
      for (const attempt of attempts) {
        assert.equal(attempt.stopReason, 'refusal');
        assert.equal(attempt.refusalCategory, 'cyber', 'the category is visible on every attempt');
      }

      // Quarantined: no later run or tick asks again.
      for (let i = 0; i < 3; i++) await b.strategy.run(b.target, managerContext(b.manager));
      for (let i = 0; i < 3; i++) await b.strategy.tick(managerContext(b.manager));
      assert.equal(blocked.calls.length, 2, 'bounded: nothing more is sent');
      await a.manager.close();
      await b.manager.close();
    });
  });

  it('with compressionFallbackModel set, the fallback model is asked once, as after a refusal, and bounded', async () => {
    const answered = byModel({ [OWN]: [BLOCKED], [OTHER]: [ok('memory by the other model')] });
    const a = await buildL1(answered.membrane, { fallbackModel: OTHER });
    await a.strategy.run(a.target, managerContext(a.manager));
    assert.deepEqual(answered.models(), [OWN, OWN, OTHER]);
    const entry = a.strategy.entries().at(-1)!;
    assert.equal(entry.content, 'memory by the other model');
    assert.equal(entry.provenance?.model, OTHER);
    assert.equal(a.strategy.getCompressionQuarantineStatus().count, 0);
    await a.manager.close();

    // The fallback model's provider blocks it too: quarantine, after that one extra call.
    const twice = byModel({ [OWN]: [BLOCKED], [OTHER]: [BLOCKED] });
    const b = await buildL1(twice.membrane, { fallbackModel: OTHER });
    await b.strategy.run(b.target, managerContext(b.manager));
    assert.deepEqual(twice.models(), [OWN, OWN, OTHER]);
    assert.equal(b.strategy.getCompressionQuarantineStatus().count, 1);
    for (let i = 0; i < 3; i++) await b.strategy.run(b.target, managerContext(b.manager));
    for (let i = 0; i < 3; i++) await b.strategy.tick(managerContext(b.manager));
    assert.equal(twice.calls.length, 3, 'bounded: nothing more is sent');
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

  it('membrane 0.9.0 in-band block (type unknown, the exact code), from its own adapter: the refusal path, quarantined and bounded', async () => {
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
        assert.deepEqual(blocked.models(), refused.models(), `${mode}: the same rungs as a refusal`);
        assert.deepEqual(blocked.models(), [OWN, OWN], `${mode}: canonical, then source-only-final`);
        const status = b.strategy.getCompressionQuarantineStatus();
        assert.equal(status.count, 1, `${mode}: quarantined, not rethrown`);
        assert.equal(status.spans[0]!.latestOutcome, 'refusal', `${mode}: as a refusal`);
        assert.equal(b.strategy.pause(), null, `${mode}: no lane pause`);
        const attempts = attemptsOf(events()).filter((m) => m.persisted === false);
        assert.ok(attempts.length >= 4, `${mode}: both ladders traced`);
        for (const attempt of attempts) assert.equal(attempt.refusalCategory, 'cyber', `${mode}: the category is traced on every attempt`);
        for (let i = 0; i < 3; i++) await b.strategy.run(b.target, managerContext(b.manager));
        for (let i = 0; i < 3; i++) await b.strategy.tick(managerContext(b.manager));
        assert.equal(blocked.calls.length, 2, `${mode}: bounded: nothing more is sent`);
        await a.manager.close();
        await b.manager.close();
      });
    }
  });
});

describe('provider policy block: merges', () => {
  it('takes the refusal path with category cyber: the attempt limit holds and the group is quarantined as refused', async () => {
    await withCompressionLog(async (events) => {
      const mock = byModel({ [OWN]: [BLOCKED] });
      const fx = await buildMerge(mock.membrane);
      await fx.tick(3);
      assert.deepEqual(mock.models(), [OWN, OWN, OWN], 'mergeAttemptLimit attempts');
      const status = fx.strategy.getMergeQuarantineStatus();
      assert.equal(status.count, 1);
      assert.equal(status.records[0]!.lastOutcome, 'refusal');
      assert.equal(status.records[0]!.lastStopReason, 'refusal');
      assert.equal(status.records[0]!.lastErrorType, undefined, 'not a provider error');
      assert.notDeepEqual(withoutModelOf(mock.calls[1]!), withoutModelOf(mock.calls[0]!), 'the retries sent other requests, as after a refusal');
      const rejected = events().filter((e) => e.event === 'merge:disposition-rejected');
      assert.equal(rejected.length, 3);
      for (const e of rejected) {
        assert.equal(e.metadata?.outcome, 'refusal');
        assert.equal(e.metadata?.refusal_category, 'cyber', 'the category is visible');
      }
      await fx.tick(5);
      assert.equal(mock.calls.length, 3, 'bounded: no endless loop across ticks');
      assert.equal(fx.strategy.queue().length, 0);
      await fx.manager.close();
    });
  });

  it('with compressionFallbackModel set, the fallback model gets its one attempt, and is bounded', async () => {
    const answered = byModel({ [OWN]: [BLOCKED], [OTHER]: [ok('merged by the other model')] });
    const a = await buildMerge(answered.membrane, { compressionFallbackModel: OTHER });
    await a.tick(4);
    assert.deepEqual(answered.models(), [OWN, OWN, OWN, OTHER]);
    const parent = a.strategy.entries().find((s) => s.level === 2)!;
    assert.equal(parent.content, 'merged by the other model');
    assert.equal(parent.provenance?.model, OTHER);
    await a.manager.close();

    const twice = byModel({ [OWN]: [BLOCKED], [OTHER]: [BLOCKED] });
    const b = await buildMerge(twice.membrane, { compressionFallbackModel: OTHER });
    await b.tick(4);
    assert.deepEqual(twice.models(), [OWN, OWN, OWN, OTHER]);
    assert.equal(b.strategy.getMergeQuarantineStatus().count, 1);
    assert.equal(b.strategy.getMergeQuarantineStatus().records[0]!.lastOutcome, 'refusal');
    await b.tick(5);
    assert.equal(twice.calls.length, 4, 'bounded: nothing more is sent');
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
          assert.ok(record.outcomes.length >= 2, `${name} ${when}: both rungs recorded`);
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
