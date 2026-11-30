import { createHash } from 'node:crypto';
import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { JsStore } from '@animalabs/chronicle';
import type { ContentBlock, NormalizedRequest, ToolDefinition } from '@animalabs/membrane';
import { Membrane, TimeoutAbortError, abortError } from '@animalabs/membrane';

import { ContextManager, AutobiographicalStrategy, MessageStore, CompressionWithdrawn } from '../src/index.js';
import type { Chunk } from '../src/strategies/autobiographical.js';
import type { StoredMessage, StrategyContext, SummaryEntry } from '../src/types/index.js';

const BASE = './test-compression-recall-curve';
const MODEL = 'same-model';
let sequence = 0;
const paths: string[] = [];

function freshPath(): string {
  const path = `${BASE}-${sequence++}`;
  paths.push(path);
  if (existsSync(path)) rmSync(path, { recursive: true, force: true });
  return path;
}

function cleanup(): void {
  for (const path of paths) {
    if (existsSync(path)) rmSync(path, { recursive: true, force: true });
  }
}

interface RecordedCall {
  request: NormalizedRequest;
  originalRequest?: NormalizedRequest;
}

function response(stopReason: 'refusal' | 'end_turn' | 'max_tokens', text = '') {
  return {
    content: text ? [{ type: 'text', text }] : [],
    stopReason,
    usage: { inputTokens: 100, outputTokens: text ? 20 : 0 },
    raw: {
      response: {
        stop_details: stopReason === 'refusal'
          ? { category: 'reasoning_extraction' }
          : null,
      },
    },
  };
}

function scriptedMembrane(stops: Array<'refusal' | 'end_turn' | 'max_tokens'>) {
  const calls: RecordedCall[] = [];
  return {
    calls,
    membrane: {
      complete: async (request: NormalizedRequest) => {
        const index = calls.length;
        calls.push({
          request: structuredClone(request),
        });
        const stop = stops[index] ?? stops[stops.length - 1] ?? 'refusal';
        return response(stop, stop === 'end_turn' ? `successful memory from attempt ${index}` : '');
      },
    } as never,
  };
}

type AttemptHandler =
  | {
      stop: 'refusal' | 'end_turn' | 'max_tokens';
      text?: string;
      inputTokens?: number;
      topLevelInputTokens?: number;
      cacheCreationTokens?: number;
      cacheReadTokens?: number;
      provider?: string;
      omitUsage?: boolean;
    }
  | { raw: unknown }
  | { error: Error & { type?: string } };

function flexibleMembrane(handlers: AttemptHandler[]) {
  const calls: RecordedCall[] = [];
  return {
    calls,
    membrane: {
      complete: async (request: NormalizedRequest) => {
        const handler = handlers[calls.length] ?? handlers[handlers.length - 1]!;
        calls.push({ request: structuredClone(request), originalRequest: request });
        if ('error' in handler) throw handler.error;
        if ('raw' in handler) return handler.raw;
        const result = response(handler.stop, handler.text ?? '');
        if (handler.inputTokens !== undefined) result.usage.inputTokens = handler.inputTokens;
        if (handler.topLevelInputTokens !== undefined) result.usage.inputTokens = handler.topLevelInputTokens;
        if (handler.cacheCreationTokens !== undefined || handler.cacheReadTokens !== undefined || handler.provider) {
          (result as unknown as { details: { usage: Record<string, number>; model: { provider: string } } }).details = {
            usage: {
              inputTokens: handler.inputTokens ?? result.usage.inputTokens,
              outputTokens: result.usage.outputTokens,
              ...(handler.cacheCreationTokens !== undefined
                ? { cacheCreationTokens: handler.cacheCreationTokens }
                : {}),
              ...(handler.cacheReadTokens !== undefined
                ? { cacheReadTokens: handler.cacheReadTokens }
                : {}),
            },
            model: { provider: handler.provider ?? 'anthropic' },
          };
        }
        if (handler.omitUsage) {
          delete (result as { usage?: unknown }).usage;
          delete (result as { details?: unknown }).details;
        }
        return result;
      },
    } as never,
  };
}

function quarantineEvents(manager: ContextManager): Array<Record<string, unknown>> {
  return quarantineEventsFor(manager, 'default');
}

function quarantineEventsFor(
  manager: ContextManager,
  namespace: string,
): Array<Record<string, unknown>> {
  const value = manager.getStore().getStateJson(
    `${namespace}/autobio:compression-refusal-quarantine-events`,
  );
  return Array.isArray(value) ? value as Array<Record<string, unknown>> : [];
}

/** Wait for `cond`, failing rather than hanging. */
async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/**
 * Count lookups in the compression in-flight registry that find a call
 * already in flight: a producer joining it. The registry is module-private,
 * so this watches Map lookups by its key's shape (five \u0000-joined parts:
 * namespace, quarantine ledger id, branch, generation and family) that return
 * a pending result. A state lock's tail (branch and state id, two parts) never
 * matches. Restore it before anything else runs.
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

class ProbeStrategy extends AutobiographicalStrategy {
  seed(entry: SummaryEntry): void {
    this.pushSummary(entry);
  }

  linkChild(child: SummaryEntry, parentId: string): void {
    this.setMergedInto(child, parentId);
  }

  summariesView(): SummaryEntry[] {
    return [...this.summaries];
  }

  flushSummaries(): void {
    this.store?.setStateJson(this.summariesStateId, this.summaries);
  }

  setCompressionModel(model: string): void {
    this.config.compressionModel = model;
  }

  chunksView(): Chunk[] {
    return [...this.chunks];
  }

  queueOnly(chunkIndex: number): void {
    for (const chunk of this.chunks) chunk.compressed = chunk.index !== chunkIndex;
    this.compressionQueue = [chunkIndex];
    this.mergeQueue = [];
  }

  setTickWork(chunks: Chunk[], queued: number[], merges: Array<{ level: number; sourceIds: string[] }> = []): void {
    for (const chunk of chunks) {
      if (chunk.recordId) continue;
      chunk.recordId = `tick-${chunk.index}`;
      this.appendChunkRecord({
        id: chunk.recordId,
        sourceIds: chunk.messages.map((m) => m.id),
        compressed: chunk.compressed,
      });
    }
    this.chunks = chunks;
    this.compressionQueue = [...queued];
    this.mergeQueue = merges;
  }

  compressionQueueView(): number[] {
    return [...this.compressionQueue];
  }

  afterCompression(action: (chunk: Chunk) => void | Promise<void>): void {
    const compress = this.compressChunkHierarchical.bind(this);
    this.compressChunkHierarchical = async (...args: Parameters<ProbeStrategy['compressChunkHierarchical']>) => {
      await compress(...args);
      await action(args[0]);
    };
  }

  installLegacyCompressionOverride(): void {
    const compress = this.compressChunkHierarchical.bind(this);
    // A pre-existing override may only forward the original two arguments.
    this.compressChunkHierarchical = (chunk: Chunk, ctx: StrategyContext): Promise<void> => compress(chunk, ctx);
  }

  /** Queue a chunk at the tail, with no rebuild, as a plan's demand does (handleProducedOps). */
  queueAtTail(chunkIndex: number): void {
    this.compressionQueue.push(chunkIndex);
  }

  mergeQueueView(): Array<{ level: number; sourceIds: string[] }> {
    return this.mergeQueue.map((item) => ({ level: item.level, sourceIds: [...item.sourceIds] }));
  }

  pinsView(): ReadonlyArray<import('../src/types/index.js').ProtectedRange> {
    return this.pins;
  }

  enqueueMergeForStress(level: number, sourceIds: string[]): void {
    this.enqueueMerge({ level, sourceIds });
  }

  appendChunkRecordForStress(record: import('../src/strategies/autobiographical.js').ChunkRecord): void {
    this.appendChunkRecord(record);
  }

  quarantineKeysView(): string[] {
    const projection = (this as unknown as {
      compressionRefusalQuarantine: Map<string, unknown>;
    }).compressionRefusalQuarantine;
    return [...projection.keys()].sort();
  }

  inputBound(request: NormalizedRequest): number { return (this as unknown as { compressionRequestInputBoundTokens(r: NormalizedRequest): number }).compressionRequestInputBoundTokens(request); }

  run(chunk: Chunk, ctx: StrategyContext): Promise<void> {
    return this.compressChunkHierarchical(chunk, ctx);
  }

  queueView(): number[] {
    return [...this.compressionQueue];
  }

  splitWindowView(): number[] {
    return [...this.splitCallTimes];
  }

  setSplitWindow(times: number[]): void {
    this.splitCallTimes = [...times];
  }

  clearQueues(): void {
    this.compressionQueue = [];
    this.mergeQueue = [];
  }

  drain(ctx: StrategyContext): void {
    (this as unknown as { driveSpeculativeDrain(c: StrategyContext): void }).driveSpeculativeDrain(ctx);
  }
}

function managerContext(manager: ContextManager): StrategyContext {
  return (manager as unknown as { createStrategyContext(): StrategyContext }).createStrategyContext();
}

function text(text: string): ContentBlock {
  return { type: 'text', text };
}

function carrierBlocks(tag: string, text: string): ContentBlock[] {
  return [
    { type: 'thinking', thinking: `private-${tag}`, signature: `sig-${tag}` } as ContentBlock,
    { type: 'redacted_thinking', data: `enc-${tag}` } as ContentBlock,
    { type: 'text', text },
  ];
}

function summary(
  id: string,
  level: number,
  sourceIds: string[],
  first: string,
  last: string,
  tokens = 20,
  content = `authored ${id}`,
): SummaryEntry {
  return {
    id,
    level,
    content,
    tokens,
    sourceLevel: level - 1,
    sourceIds,
    sourceRange: { first, last },
    created: Number(id.replace(/\D/g, '')) || 1,
  };
}

interface Fixture {
  manager: ContextManager;
  strategy: ProbeStrategy;
  ids: string[];
  target: Chunk;
  parents: [SummaryEntry, SummaryEntry];
  children: SummaryEntry[];
}

async function fixture(
  membrane: unknown,
  options: ConstructorParameters<typeof ProbeStrategy>[0] = {},
  path = freshPath(),
): Promise<Fixture> {
  const strategy = new ProbeStrategy({
    compressionModel: MODEL,
    targetChunkTokens: 100,
    recentWindowTokens: 0,
    headWindowTokens: 0,
    autoTickOnNewMessage: false,
    minChunkCharsForLLM: 0,
    mergeThreshold: 99,
    compressionRefusalCurveFallbacks: 3,
    ...options,
  });
  const manager = await ContextManager.open({ path, strategy, membrane: membrane as never });
  const ids: string[] = [];
  for (let i = 0; i < 14; i++) {
    ids.push(manager.addMessage(i % 2 ? 'Claude' : 'User', [
      text(`raw-${i} ` + 'substantive '.repeat(18)),
    ]));
  }

  const children = [
    summary('L1-100', 1, [ids[0]!, ids[1]!], ids[0]!, ids[1]!),
    summary('L1-101', 1, [ids[2]!, ids[3]!], ids[2]!, ids[3]!),
    summary('L1-102', 1, [ids[4]!, ids[5]!], ids[4]!, ids[5]!),
    summary('L1-103', 1, [ids[6]!, ids[7]!], ids[6]!, ids[7]!),
  ];
  for (const child of children) strategy.seed(child);

  // Deliberately reverse direct sourceIds. Expansion must still render the
  // authored children by raw source range while proving the same leaf set.
  const older = summary(
    'L2-200',
    2,
    [children[1]!.id, children[0]!.id],
    ids[0]!,
    ids[3]!,
  );
  const newer = summary(
    'L2-201',
    2,
    [children[3]!.id, children[2]!.id],
    ids[4]!,
    ids[7]!,
  );
  strategy.seed(older);
  strategy.seed(newer);
  for (const child of children.slice(0, 2)) strategy.linkChild(child, older.id);
  for (const child of children.slice(2)) strategy.linkChild(child, newer.id);

  const messages = managerContext(manager).messageStore.getAll();
  const targetMessages = messages.filter((message) => ids.slice(10, 12).includes(message.id));
  const target: Chunk = {
    index: 999,
    startIndex: 10,
    endIndex: 12,
    messages: targetMessages,
    tokens: 100,
    compressed: false,
  };
  return { manager, strategy, ids, target, parents: [older, newer], children };
}

/** Real persisted raw chunks, so onNewMessage can rebuild the queue without test-only boundaries. */
async function queuedRawFixture() {
  const mock = scriptedMembrane(['refusal', 'end_turn']);
  const strategy = new ProbeStrategy({
    compressionModel: MODEL,
    targetChunkTokens: 50,
    headWindowTokens: 0,
    recentWindowTokens: 0,
    autoTickOnNewMessage: false,
    l1HoldbackChunks: 0,
    minChunkCharsForLLM: 0,
    mergeThreshold: 99,
    compressionRefusalCurveFallbacks: 0,
  });
  const manager = await ContextManager.open({ path: freshPath(), strategy, membrane: mock.membrane });
  try {
    for (let i = 0; i < 8; i++) manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`raw-${i} ` + 'word '.repeat(30))]);
    const ctx = managerContext(manager);
    const chunks = strategy.chunksView();
    assert.equal(chunks.length, 2);
    assert.deepEqual(strategy.compressionQueueView(), [0, 1]);
    await strategy.run(chunks[0], ctx);
    assert.equal(mock.calls.length, 1, 'first raw chunk has a persisted quarantine family');
    return { mock, strategy, manager, ctx, chunks };
  } catch (error) {
    manager.close();
    throw error;
  }
}

function recallIds(request: NormalizedRequest): string[] {
  return request.messages.flatMap((message) => message.content.flatMap((block) => {
    if (block.type !== 'text') return [];
    const match = /^\[CM\] Recall memory (.+)\.$/.exec(block.text);
    return match ? [match[1]!] : [];
  }));
}

function seedEquivalentRecallTree(strategy: ProbeStrategy, fx: Fixture): void {
  const children = fx.children.map((entry) => {
    const copy = structuredClone(entry);
    delete copy.mergedInto;
    strategy.seed(copy);
    return copy;
  });
  const parents = fx.parents.map((entry) => {
    const copy = structuredClone(entry);
    delete copy.mergedInto;
    strategy.seed(copy);
    return copy;
  });
  for (const child of children.slice(0, 2)) strategy.linkChild(child, parents[0]!.id);
  for (const child of children.slice(2)) strategy.linkChild(child, parents[1]!.id);
}

function removeRecallPairs(request: NormalizedRequest, ids: Set<string>): NormalizedRequest['messages'] {
  const messages = request.messages;
  const kept: NormalizedRequest['messages'] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    const block = message.content.length === 1 ? message.content[0] : undefined;
    const match = block?.type === 'text'
      ? /^\[CM\] Recall memory (.+)\.$/.exec(block.text)
      : null;
    if (match && ids.has(match[1]!)) {
      i++;
      continue;
    }
    kept.push(message);
  }
  return kept;
}

describe('compression refusal recall curves', () => {
  beforeEach(cleanup);
  after(cleanup);

  it('canonical success stores once and makes no fallback call', async () => {
    const mock = scriptedMembrane(['end_turn']);
    const fx = await fixture(mock.membrane);
    await fx.strategy.run(fx.target, managerContext(fx.manager));

    assert.equal(mock.calls.length, 1);
    const golden = JSON.parse(readFileSync(
      'test/fixtures/compression-canonical-request.json', 'utf8',
    )) as NormalizedRequest;
    golden.tools = undefined;
    assert.deepEqual(mock.calls[0]!.request, golden, 'pre-change canonical request remains byte-shaped');
    assert.deepEqual(recallIds(mock.calls[0]!.request), ['L2-200', 'L2-201']);
    assert.equal(fx.strategy.summariesView().filter((entry) => entry.level === 1).length, 5);
    assert.equal(fx.target.compressed, true);
    assert.equal(quarantineEvents(fx.manager).length, 0, 'normal success appends no quarantine events');
    fx.manager.close();
  });

  it('opt-in recovers a closed whole-response thinking wrapper at the L1 site', async () => {
    const wrapped = '<thinking>\nI remember arriving in the field and being welcomed home.\n</thinking>';
    const mock = flexibleMembrane([{ stop: 'end_turn', text: wrapped }]);
    const fx = await fixture(mock.membrane, { recoverLiteralThinkingWrappedCompression: true });

    await fx.strategy.run(fx.target, managerContext(fx.manager));

    assert.equal(mock.calls.length, 1, 'no plain-prose retry needed');
    assert.equal(fx.target.compressed, true);
    const produced = fx.strategy.summariesView().find((entry) => entry.id === fx.target.summaryId);
    assert.equal(produced?.content, 'I remember arriving in the field and being welcomed home.');
    assert.equal(
      produced?.responseContent,
      undefined,
      'a text-only answer stores no carrier; replay reads the unwrapped content',
    );
    fx.manager.close();
  });

  it('opt-in at L1: an empty canonical answer, then a plain-prose retry that comes back whole-wrapped, stores the retry\'s prose', async () => {
    const mock = flexibleMembrane([
      { stop: 'end_turn', text: '<thinking>an unclosed preamble, no memory' },
      { stop: 'end_turn', text: '<thinking>\nThe retry\'s memory, wrapped whole.\n</thinking>' },
    ]);
    const fx = await fixture(mock.membrane, { recoverLiteralThinkingWrappedCompression: true });

    await fx.strategy.run(fx.target, managerContext(fx.manager));

    assert.equal(mock.calls.length, 2, 'the canonical, then the plain-prose rung');
    assert.equal(fx.target.compressed, true);
    const produced = fx.strategy.summariesView().find((entry) => entry.id === fx.target.summaryId);
    assert.equal(produced?.content, "The retry's memory, wrapped whole.");
    assert.equal(produced?.responseContent, undefined);
    fx.manager.close();
  });

  it('opt-in at L1: a recovery is logged once, with the stored summary\'s id, and a preamble strip logs none', async () => {
    const recovered = (log: string) => readFileSync(log, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === 'compression:literal-thinking-wrapper-recovered');
    const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    const logs: string[] = [];
    try {
      for (const [text, expected] of [
        ['<thinking>\nA memory wrapped whole.\n</thinking>', 1],
        ['<thinking>a preamble</thinking>the memory after it', 0],
      ] as const) {
        const log = `${freshPath()}-recovery.jsonl`;
        logs.push(log);
        process.env.CONTEXT_MANAGER_COMPRESSION_LOG = log;
        const mock = flexibleMembrane([{ stop: 'end_turn', text }]);
        const fx = await fixture(mock.membrane, { recoverLiteralThinkingWrappedCompression: true });
        await fx.strategy.run(fx.target, managerContext(fx.manager));
        fx.manager.close();
        const events = recovered(log);
        assert.equal(events.length, expected, text);
        if (expected) {
          assert.equal((events[0]!.metadata as Record<string, unknown>).summary_id, fx.target.summaryId);
          assert.equal(events[0]!.operation, 'compress_l1');
        }
      }
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
      for (const log of logs) rmSync(log, { force: true });
    }
  });

  it('opt-in at L1: a mention of a thinking tag mid-content is content', async () => {
    const text = 'I noticed the model printed </thinking> in its output, and we laughed about it.';
    const mock = flexibleMembrane([{ stop: 'end_turn', text }]);
    const fx = await fixture(mock.membrane, { recoverLiteralThinkingWrappedCompression: true });

    await fx.strategy.run(fx.target, managerContext(fx.manager));

    assert.equal(mock.calls.length, 1);
    const produced = fx.strategy.summariesView().find((entry) => entry.id === fx.target.summaryId);
    assert.equal(produced?.content, text);
    fx.manager.close();
  });

  it('opt-in at L1: with native reasoning beside the text, a leading preamble is stripped as before and the prose after it kept', async () => {
    const mock = flexibleMembrane([{ raw: {
      stopReason: 'end_turn',
      content: [
        { type: 'thinking', thinking: 'native private reasoning', signature: 'signed' },
        { type: 'text', text: '<thinking>pseudo preamble</thinking>the public memory body' },
      ],
      usage: { inputTokens: 100, outputTokens: 40 },
    } }]);
    const fx = await fixture(mock.membrane, { recoverLiteralThinkingWrappedCompression: true });

    await fx.strategy.run(fx.target, managerContext(fx.manager));

    assert.equal(mock.calls.length, 1);
    const produced = fx.strategy.summariesView().find((entry) => entry.id === fx.target.summaryId);
    assert.equal(produced?.content, 'the public memory body');
    fx.manager.close();
  });

  it('canonical tool_use gets ONE no-tools retry before the curve plan burns (lena 2026-08-06)', async () => {
    // Curve variants vary the recall frontier, not the response mode — a
    // think-first model fails every variant identically. The retry must be
    // the canonical request plus exactly one sentence.
    const mock = flexibleMembrane([
      {
        raw: {
          stopReason: 'tool_use',
          content: [{ type: 'tool_use', id: 'tu-1', name: 'think', input: { content: 'draft…' } }],
          usage: { inputTokens: 100, outputTokens: 50 },
        },
      },
      { stop: 'end_turn', text: 'a memory written as prose after the no-tools retry' },
    ]);
    const fx = await fixture(mock.membrane);
    await fx.strategy.run(fx.target, managerContext(fx.manager));

    assert.equal(mock.calls.length, 2, 'one retry, zero curve-fallback calls');
    assert.notStrictEqual(mock.calls[0].originalRequest!.messages[0],
      mock.calls[1].originalRequest!.messages[0], 'a mode rewrite owns its unchanged message wrappers');
    assert.ok(
      !JSON.stringify(mock.calls[0]!.request).includes('do not call any tools'),
      'first attempt stays byte-identical to the canonical prompt',
    );
    const retry = mock.calls[1]!.request;
    const lastMessage = retry.messages[retry.messages.length - 1]!;
    const lastText = lastMessage.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
    assert.ok(
      lastText.includes('do not call any tools for this'),
      'retry carries the no-tools line on the final instruction message',
    );
    assert.equal(fx.target.compressed, true, 'retry output persists as the L1');
    assert.equal(quarantineEvents(fx.manager).length, 0, 'a healed tool_use leaves no quarantine debt');
    fx.manager.close();
  });

  it('canonical refusal expands newest parent first and stores first successful output', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const fx = await fixture(mock.membrane);
    await fx.strategy.run(fx.target, managerContext(fx.manager));

    assert.equal(mock.calls.length, 2);
    assert.deepEqual(recallIds(mock.calls[0]!.request), ['L2-200', 'L2-201']);
    assert.deepEqual(
      recallIds(mock.calls[1]!.request),
      ['L2-200', 'L1-102', 'L1-103'],
      'newer L2 is expanded first and children follow source chronology',
    );
    const produced = fx.strategy.summariesView().filter(
      (entry) => entry.level === 1 && entry.sourceIds.join(':') === fx.target.messages.map((m) => m.id).join(':'),
    );
    assert.equal(produced.length, 1);
    assert.equal(produced[0]!.content, 'successful memory from attempt 1');
    fx.manager.close();
  });

  it('sends a fallback variant as the canonical request it follows, with one recall pair replaced', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const fx = await fixture(mock.membrane);
    await fx.strategy.run(fx.target, managerContext(fx.manager));

    const canonical = mock.calls[0]!.request;
    const pairIndex = canonical.messages.findIndex((message) =>
      message.content.length === 1 &&
      message.content[0]?.type === 'text' &&
      message.content[0].text === '[CM] Recall memory L2-201.',
    );
    assert.ok(pairIndex >= 0);
    const participant = canonical.messages[pairIndex + 1]!.participant;
    const replacement = fx.children.slice(2).flatMap((child) => [
      { participant: 'Context Manager', content: [text(`[CM] Recall memory ${child.id}.`)] },
      { participant, content: [text(child.content)] },
    ]);
    const expected: NormalizedRequest = {
      ...canonical,
      messages: [
        ...canonical.messages.slice(0, pairIndex),
        ...replacement,
        ...canonical.messages.slice(pairIndex + 2),
      ],
    };
    assert.deepEqual(mock.calls[1]!.request, expected);
    fx.manager.close();
  });

  it('expands the newest Mythos-shaped L3 parent into six L2 children with deeper exact leaves', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const strategy = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      autoTickOnNewMessage: false,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 3,
    });
    const manager = await ContextManager.open({
      path: freshPath(), strategy, membrane: mock.membrane,
    });
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) {
      ids.push(manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`mythos-raw-${i}`)]));
    }
    const topParents: SummaryEntry[] = [];
    for (let family = 0; family < 2; family++) {
      const l2s: SummaryEntry[] = [];
      for (let childIndex = 0; childIndex < 6; childIndex++) {
        const rawIndex = family * 12 + childIndex * 2;
        const l1 = summary(
          `L1-${400 + family * 10 + childIndex}`,
          1,
          [ids[rawIndex]!, ids[rawIndex + 1]!],
          ids[rawIndex]!,
          ids[rawIndex + 1]!,
        );
        const l2 = summary(
          `L2-${500 + family * 10 + childIndex}`,
          2,
          [l1.id],
          ids[rawIndex]!,
          ids[rawIndex + 1]!,
        );
        strategy.seed(l1);
        strategy.seed(l2);
        strategy.linkChild(l1, l2.id);
        l2s.push(l2);
      }
      const top = summary(
        `L3-${600 + family}`,
        3,
        l2s.map((child) => child.id),
        ids[family * 12]!,
        ids[family * 12 + 11]!,
      );
      strategy.seed(top);
      for (const child of l2s) strategy.linkChild(child, top.id);
      topParents.push(top);
    }
    const all = managerContext(manager).messageStore.getAll();
    const target: Chunk = {
      index: 1000,
      startIndex: 26,
      endIndex: 28,
      messages: all.slice(26, 28),
      tokens: 20,
      compressed: false,
    };

    await strategy.run(target, managerContext(manager));
    assert.deepEqual(recallIds(mock.calls[0]!.request), topParents.map((parent) => parent.id));
    assert.deepEqual(
      recallIds(mock.calls[1]!.request),
      ['L3-600', 'L2-510', 'L2-511', 'L2-512', 'L2-513', 'L2-514', 'L2-515'],
    );
    assert.equal(target.compressed, true);
    manager.close();
  });

  it('first curve refusal then second success stores only the second output', async () => {
    const mock = scriptedMembrane(['refusal', 'refusal', 'end_turn']);
    const fx = await fixture(mock.membrane);
    await fx.strategy.run(fx.target, managerContext(fx.manager));

    assert.deepEqual(recallIds(mock.calls[1]!.request), ['L2-200', 'L1-102', 'L1-103']);
    assert.deepEqual(recallIds(mock.calls[2]!.request), ['L1-100', 'L1-101', 'L2-201']);
    const produced = fx.strategy.summariesView().filter(
      (entry) => entry.level === 1 && entry.sourceIds[0] === fx.target.messages[0]!.id,
    );
    assert.equal(produced.length, 1);
    assert.equal(produced[0]!.content, 'successful memory from attempt 2');
    fx.manager.close();
  });

  it('proves exact leaf coverage and leaves every non-replaced message/config/tool deep-equal', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const fx = await fixture(mock.membrane);
    const tools: ToolDefinition[] = [{
      name: 'private_tool',
      description: 'synthetic',
      inputSchema: { type: 'object', properties: { secret: { type: 'string' } } },
    }];
    fx.manager.setToolDefinitions(tools);
    fx.target.messages = [
      {
        ...fx.target.messages[0]!,
        participant: 'Claude',
        content: [
          text('<think>private control state</think> skip_reply'),
          { type: 'tool_use', id: 'tool-1', name: 'private_tool', input: { secret: 'unchanged' } },
        ],
      },
      {
        ...fx.target.messages[1]!,
        participant: 'User',
        content: [{
          type: 'tool_result',
          toolUseId: 'tool-1',
          content: [
            text('private tool output unchanged'),
            { type: 'thinking', thinking: 'nested private state', signature: 'synthetic-signature' },
          ],
        }],
      },
    ];

    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const canonical = mock.calls[0]!.request;
    const variant = mock.calls[1]!.request;
    assert.deepEqual(variant.config, canonical.config);
    assert.deepEqual(variant.tools, canonical.tools);
    assert.deepEqual(
      removeRecallPairs(variant, new Set(['L1-102', 'L1-103'])),
      removeRecallPairs(canonical, new Set(['L2-201'])),
      'fallback changes only the selected authored recall pair',
    );
    const serialized = JSON.stringify(variant);
    assert.match(serialized, /private control state/);
    assert.match(serialized, /skip_reply/);
    assert.match(serialized, /private tool output unchanged/);
    assert.match(serialized, /nested private state/);
    assert.match(serialized, /synthetic-signature/);
    assert.deepEqual(recallIds(variant), ['L2-200', 'L1-102', 'L1-103']);
    fx.manager.close();
  });

  it('uses the canonical authored node when historical duplicate IDs diverge in content and merge state', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const fx = await fixture(mock.membrane);
    const duplicate = {
      ...structuredClone(fx.children[2]!),
      content: 'corrupt historical alternate content',
      mergedInto: undefined,
    };
    fx.manager.getStore().appendToStateJson('default/autobio:summaries', duplicate);

    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 2);
    const variant = mock.calls[1]!.request;
    assert.match(JSON.stringify(variant), /authored L1-102/);
    assert.doesNotMatch(JSON.stringify(variant), /corrupt historical alternate content/);
    assert.deepEqual(recallIds(variant), ['L2-200', 'L1-102', 'L1-103']);
    fx.manager.close();
  });

  it('canonicalizes duplicate IDs seeded before open in both orders without fallback state edits', async () => {
    for (const corruptFirst of [true, false]) {
      const path = freshPath();
      const store = JsStore.openOrCreate({ path });
      MessageStore.register(store);
      store.registerState({
        id: 'default/autobio:summaries',
        strategy: 'append_log',
        deltaSnapshotEvery: 50,
        fullSnapshotEvery: 10,
      });
      const messages = new MessageStore(store);
      const ids: string[] = [];
      for (let i = 0; i < 14; i++) {
        ids.push(messages.append(i % 2 ? 'Claude' : 'User', [
          text(`preopen-${i} ` + 'substantive '.repeat(18)),
        ]).id);
      }
      const children = [
        summary('L1-100', 1, [ids[0]!, ids[1]!], ids[0]!, ids[1]!),
        summary('L1-101', 1, [ids[2]!, ids[3]!], ids[2]!, ids[3]!),
        summary('L1-102', 1, [ids[4]!, ids[5]!], ids[4]!, ids[5]!),
        summary('L1-103', 1, [ids[6]!, ids[7]!], ids[6]!, ids[7]!),
      ];
      const older = summary('L2-200', 2, ['L1-100', 'L1-101'], ids[0]!, ids[3]!);
      const newer = summary('L2-201', 2, ['L1-102', 'L1-103'], ids[4]!, ids[7]!);
      children[0]!.mergedInto = older.id;
      children[1]!.mergedInto = older.id;
      children[2]!.mergedInto = newer.id;
      children[3]!.mergedInto = newer.id;
      const corrupt = {
        ...structuredClone(children[2]!),
        content: 'divergent historical duplicate',
        mergedInto: undefined,
      };
      const orderedDuplicate = corruptFirst ? [corrupt, children[2]!] : [children[2]!, corrupt];
      for (const entry of [
        children[0]!, children[1]!, ...orderedDuplicate, children[3]!, older, newer,
      ]) store.appendToStateJson('default/autobio:summaries', entry);

      const mock = scriptedMembrane(['refusal']);
      const strategy = new ProbeStrategy({
        compressionModel: MODEL,
        targetChunkTokens: 100,
        recentWindowTokens: 0,
        headWindowTokens: 0,
        autoTickOnNewMessage: false,
        minChunkCharsForLLM: 0,
        mergeThreshold: 99,
        compressionRefusalCurveFallbacks: 2,
      });
      const manager = await ContextManager.open({ store, strategy, membrane: mock.membrane });
      const before = structuredClone(store.getStateJson('default/autobio:summaries'));
      const ctx = managerContext(manager);
      await strategy.run({
        index: 999,
        startIndex: 10,
        endIndex: 12,
        messages: ids.slice(10, 12).map((id) => ctx.messageStore.get(id)!),
        tokens: 100,
        compressed: false,
      }, ctx);
      assert.equal(mock.calls.length, 3);
      assert.match(JSON.stringify(mock.calls[1]!.request), /authored L1-102/);
      assert.doesNotMatch(JSON.stringify(mock.calls[1]!.request), /divergent historical duplicate/);
      assert.deepEqual(
        store.getStateJson('default/autobio:summaries'),
        before,
        'fallback must not edit, reorder, or merge persisted authored nodes',
      );
      manager.close();

      const restartMock = scriptedMembrane(['refusal']);
      const restarted = new ProbeStrategy({
        compressionModel: MODEL,
        targetChunkTokens: 100,
        recentWindowTokens: 0,
        headWindowTokens: 0,
        minChunkCharsForLLM: 0,
        mergeThreshold: 99,
        compressionRefusalCurveFallbacks: 2,
      });
      const restartedManager = await ContextManager.open({
        store, strategy: restarted, membrane: restartMock.membrane,
      });
      const restartCtx = managerContext(restartedManager);
      await restarted.run({
        index: 999,
        startIndex: 10,
        endIndex: 12,
        messages: ids.slice(10, 12).map((id) => restartCtx.messageStore.get(id)!),
        tokens: 100,
        compressed: false,
      }, restartCtx);
      assert.equal(restartMock.calls.length, 0);
      assert.deepEqual(store.getStateJson('default/autobio:summaries'), before);
      restartedManager.close();
      store.close();
    }
  });

  it('rejects malformed levels on a deeper recursive edge', async () => {
    const mock = scriptedMembrane(['refusal']);
    const fx = await fixture(mock.membrane);
    const top = summary(
      'L3-300', 3, fx.parents.map((parent) => parent.id), fx.ids[0]!, fx.ids[7]!,
    );
    for (const parent of fx.parents) fx.strategy.linkChild(parent, top.id);
    fx.strategy.seed(top);
    fx.children[0]!.sourceLevel = 7;
    fx.strategy.flushSummaries();

    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 1, 'invalid L3 -> L2 -> L1 edge prevents expansion');
    assert.deepEqual(recallIds(mock.calls[0]!.request), ['L3-300']);
    fx.manager.close();
  });

  it('rejects missing/empty child and duplicate-leaf candidates without fallback provider calls', async () => {
    {
      const mock = scriptedMembrane(['refusal']);
      const fx = await fixture(mock.membrane);
      fx.parents[0].sourceIds = ['missing-child'];
      fx.children[2]!.content = '';
      fx.strategy.flushSummaries();
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.equal(mock.calls.length, 1, 'missing/empty children yield canonical call only');
      fx.manager.close();
    }
    {
      const mock = scriptedMembrane(['refusal']);
      const fx = await fixture(mock.membrane);
      fx.parents[0].sourceIds = ['missing-child'];
      fx.children[2]!.sourceIds = [fx.ids[4]!, fx.ids[4]!];
      fx.strategy.flushSummaries();
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.equal(mock.calls.length, 1, 'duplicate recursive leaves fail exact coverage proof');
      fx.manager.close();
    }
  });

  it('bounds the full normalized request without provider usage and continues after overflow', async () => {
    const mock = flexibleMembrane([
      { stop: 'refusal', omitUsage: true },
      { stop: 'end_turn', text: 'older bounded curve succeeded', inputTokens: 13_000 },
    ]);
    const fx = await fixture(mock.membrane, {
      compressionContextBudgetTokens: 50_000,
      headWindowTokens: 100_000,
    });
    for (const child of fx.children) child.tokens = 1;
    fx.children[2]!.content = 'large newest child '.repeat(900);
    fx.children[3]!.content = 'large newest child '.repeat(900);
    fx.strategy.flushSummaries();
    fx.manager.setToolDefinitions([{
      name: 'large_inventory_tool',
      description: 'schema inventory '.repeat(300),
      inputSchema: {
        type: 'object',
        properties: { payload: { type: 'string', description: 'large field '.repeat(300) } },
      },
    }]);
    fx.target.messages = fx.target.messages.map((message) => ({
      ...message,
      content: [text('large raw chunk '.repeat(300))],
    }));

    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 2, 'oversized newest variant is never sent');
    assert.deepEqual(recallIds(mock.calls[1]!.request), ['L1-100', 'L1-101', 'L2-201']);
    assert.equal(fx.target.compressed, true, 'later bounded candidate still succeeds');
    fx.manager.close();
  });

  it('authoritative canonical input usage dominates the estimate and blocks every fallback', async () => {
    const mock = flexibleMembrane([
      { stop: 'refusal', inputTokens: 90_000 },
      { stop: 'end_turn', text: 'must never be called' },
    ]);
    const fx = await fixture(mock.membrane, {
      compressionContextBudgetTokens: 50_000,
      compressionRefusalCurveFallbacks: 3,
    });

    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 1, 'canonical usage over budget suppresses provider fallbacks');
    const exhausted = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted')!;
    const record = exhausted.record as Record<string, unknown>;
    assert.equal(record.canonicalProviderInputTokens, 90_000);
    assert.match(String(record.accountingSource), /provider_total_input/);
    const plan = record.plan as Array<Record<string, unknown>>;
    assert.ok(plan.length > 0);
    assert.ok(plan.every((item) => item.disposition === 'admission_rejected'));
    assert.ok(plan.every((item) => item.accountingSource === 'canonical_provider_usage_plus_expansion'));
    assert.ok(plan.every((item) => Number(item.boundedInputTokens) > 90_000));
    // The family's record keeps each variant the plan left unsent, with its planned size, after the canonical's refusal.
    const outcomes = exhausted.outcomes as Array<Record<string, unknown>>;
    assert.deepEqual(outcomes.map((outcome) => outcome.outcome), ['refusal', ...plan.map(() => 'admission_rejected')]);
    assert.deepEqual(
      outcomes.slice(1).map((outcome) => [outcome.admittedTokens, outcome.budgetTokens]),
      plan.map((item) => [item.admittedTokens, item.budgetTokens]),
    );
    fx.manager.close();
  });

  it('a recall variant a provider rejects is recorded with its planned size, as a refused one is', async () => {
    const rejected = Object.assign(new Error('zz invalid request'), { type: 'invalid_request', httpStatus: 400, retryable: false });
    const mock = flexibleMembrane([{ stop: 'refusal' }, { error: rejected }]);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 1 });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 2, 'the premise: the canonical, then one recall variant');
    const exhausted = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted')!;
    const plan = (exhausted.record as { plan: Array<Record<string, unknown>> }).plan;
    const variant = (exhausted.outcomes as Array<Record<string, unknown>>).find((outcome) => outcome.outcome === 'provider_error')!;
    assert.equal(variant.errorType, 'invalid_request');
    assert.deepEqual([variant.admittedTokens, variant.budgetTokens], [plan[0]!.admittedTokens, plan[0]!.budgetTokens]);
    fx.manager.close();
  });

  it('provider usage replaces the invariant UTF-8 floor after canonical refusal', async () => {
    const mock = flexibleMembrane([
      { stop: 'refusal', inputTokens: 120_000, cacheCreationTokens: 40_000, cacheReadTokens: 20_000, provider: 'anthropic' },
      { stop: 'end_turn', text: 'provider-counted fallback succeeded', inputTokens: 190_000 },
    ]);
    const fx = await fixture(mock.membrane, {
      compressionContextBudgetTokens: 350_000,
      compressionRefusalCurveFallbacks: 1,
      headWindowTokens: 100_000,
    });
    fx.manager.setToolDefinitions([{
      name: 'huge_invariant_tool_catalog',
      description: 'schema inventory '.repeat(30_000),
      inputSchema: {
        type: 'object',
        properties: { payload: { type: 'string', description: 'large field '.repeat(30_000) } },
      },
    }]);

    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 2, 'observed canonical usage admits one fallback');
    assert.equal(fx.target.compressed, true);
    const requests = mock.calls.map((call) => Buffer.byteLength(JSON.stringify(call.request), 'utf8'));
    assert.ok(requests[0]! > 350_000, 'invariant serialized request exceeds the token budget numerically');
    const exhausted = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted');
    assert.equal(exhausted, undefined, 'successful fallback leaves no quarantine');
    fx.manager.close();
  });

  it('canonical provider accounting includes cache-write and cache-read tokens', async () => {
    const mock = flexibleMembrane([
      { stop: 'refusal', inputTokens: 2, cacheCreationTokens: 210_000, cacheReadTokens: 130_000, provider: 'anthropic' },
      { stop: 'end_turn', text: 'must never be called' },
    ]);
    const fx = await fixture(mock.membrane, {
      compressionContextBudgetTokens: 350_000,
      compressionRefusalCurveFallbacks: 3,
    });

    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 1, 'full cached canonical usage plus output reserve blocks fallbacks');
    const record = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted')!
      .record as Record<string, unknown>;
    assert.equal(record.canonicalProviderInputTokens, 340_002);
    const plan = record.plan as Array<Record<string, unknown>>;
    assert.ok(plan.length > 0);
    assert.ok(plan.every((item) => item.accountingSource === 'canonical_provider_usage_plus_expansion'));
    assert.ok(plan.every((item) => item.disposition === 'admission_rejected'));
    fx.manager.close();
  });

  it('Bedrock cache counters use the same disjoint accounting contract', async () => {
    const mock = flexibleMembrane([
      { stop: 'refusal', inputTokens: 2, cacheCreationTokens: 210_000, cacheReadTokens: 130_000, provider: 'bedrock' },
    ]);
    const fx = await fixture(mock.membrane, {
      compressionContextBudgetTokens: 350_000,
      compressionRefusalCurveFallbacks: 1,
    });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 1);
    const record = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted')!
      .record as Record<string, unknown>;
    assert.equal(record.canonicalProviderInputTokens, 340_002);
    fx.manager.close();
  });

  it('prefers detailed provider usage over the top-level basic usage mirror', async () => {
    const mock = flexibleMembrane([
      {
        stop: 'refusal',
        inputTokens: 100_000,
        topLevelInputTokens: 1,
        cacheCreationTokens: 120_000,
        cacheReadTokens: 80_000,
        provider: 'anthropic',
      },
    ]);
    const fx = await fixture(mock.membrane, {
      compressionContextBudgetTokens: 310_000,
      compressionRefusalCurveFallbacks: 1,
    });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 1, 'detailed total plus output reserve blocks the fallback');
    const record = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted')!
      .record as Record<string, unknown>;
    assert.equal(record.canonicalProviderInputTokens, 300_000);
    fx.manager.close();
  });

  it('a cached non-Anthropic refusal counts its cache reads in the canonical total', async () => {
    // membrane states usage with the cached span outside inputTokens wherever
    // it knows the convention: 200,000 fresh plus 150,000 read from cache is a
    // 350,000-token prompt, on OpenAI as on Anthropic.
    const mock = flexibleMembrane([
      { stop: 'refusal', inputTokens: 200_000, cacheReadTokens: 150_000, provider: 'openai-responses-api' },
      { stop: 'end_turn', text: 'must never be called' },
    ]);
    const fx = await fixture(mock.membrane, {
      compressionContextBudgetTokens: 350_000,
      compressionRefusalCurveFallbacks: 1,
    });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 1, 'the cached span counts, so no expansion fits the budget');
    const record = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted')!
      .record as Record<string, unknown>;
    assert.equal(record.canonicalProviderInputTokens, 350_000);
    const plan = record.plan as Array<Record<string, unknown>>;
    assert.ok(plan.length > 0);
    assert.ok(plan.every((item) => item.accountingSource === 'canonical_provider_usage_plus_expansion'));
    assert.ok(plan.every((item) => item.disposition === 'admission_rejected'));
    fx.manager.close();
  });

  it('a full cache hit on a non-Anthropic provider is the provider\'s count of the prompt', async () => {
    // No fresh input beside 180,000 cached tokens: in membrane's convention a
    // 180,000-token prompt served whole from cache. It replaces the invariant
    // UTF-8 floor, which the huge tool catalog puts past the budget.
    const mock = flexibleMembrane([
      { stop: 'refusal', inputTokens: 0, cacheReadTokens: 180_000, provider: 'openai-responses-api' },
      { stop: 'end_turn', text: 'provider-counted fallback succeeded', inputTokens: 190_000 },
    ]);
    const fx = await fixture(mock.membrane, {
      compressionContextBudgetTokens: 350_000,
      compressionRefusalCurveFallbacks: 1,
      headWindowTokens: 100_000,
    });
    fx.manager.setToolDefinitions([{
      name: 'huge_invariant_tool_catalog',
      description: 'schema inventory '.repeat(30_000),
      inputSchema: {
        type: 'object',
        properties: { payload: { type: 'string', description: 'large field '.repeat(30_000) } },
      },
    }]);

    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 2, 'the cached count admits one fallback');
    assert.equal(fx.target.compressed, true);
    const requests = mock.calls.map((call) => Buffer.byteLength(JSON.stringify(call.request), 'utf8'));
    assert.ok(requests[0]! > 350_000, 'invariant serialized request exceeds the token budget numerically');
    fx.manager.close();
  });

  it('a refusal through membrane itself counts a cache-inclusive provider\'s prompt once', async () => {
    // The sum rests on membrane's normalization, so this crosses it: a real
    // Membrane around an adapter whose provider reports cache reads inside its
    // input count, as OpenAI's does. 10,000 prompt tokens, 8,000 of them read
    // from cache, are 2,000 fresh plus 8,000 cached once membrane has them.
    const adapter = {
      name: 'stub-cache-inclusive',
      usageCacheConvention: 'cache-inclusive' as const,
      calls: 0,
      supportsModel: () => true,
      async complete(request: { model: string }) {
        adapter.calls++;
        return {
          content: [{ type: 'text', text: '' }],
          stopReason: 'refusal',
          usage: { inputTokens: 10_000, outputTokens: 0, cacheReadTokens: 8_000 },
          model: request.model,
          rawRequest: request,
          raw: {},
        };
      },
      async stream(): Promise<never> { throw new Error('the strategy does not stream'); },
    };
    const fx = await fixture(new Membrane(adapter as never) as never, {
      compressionContextBudgetTokens: 10_000,
      compressionRefusalCurveFallbacks: 1,
    });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(adapter.calls, 1, 'no expansion of a 10,000-token prompt fits a 10,000-token budget');
    const record = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted')!
      .record as Record<string, unknown>;
    assert.equal(record.canonicalProviderInputTokens, 10_000);
    fx.manager.close();
  });

  it('zero usage, or usage without an input count, falls back to the complete request bound', async () => {
    // Cache counts with no input count beside them are no observation of the
    // prompt. Through complete(), membrane's Anthropic and Bedrock adapters
    // pass the provider's input count through, so this shape reaches the
    // strategy where such a provider sends none, as from a caller outside
    // membrane.
    const withoutInputCount = response('refusal');
    (withoutInputCount as { usage: Record<string, number> }).usage = { outputTokens: 0 };
    (withoutInputCount as unknown as { details: unknown }).details = {
      usage: { outputTokens: 0, cacheReadTokens: 5 },
      model: { provider: 'openai-responses-api' },
    };
    const cases: Array<[string, AttemptHandler]> = [
      ['zero total', { stop: 'refusal', inputTokens: 0, provider: 'openai-responses-api' }],
      ['no input count', { raw: withoutInputCount }],
    ];
    for (const [label, handler] of cases) {
      const mock = flexibleMembrane([handler]);
      const fx = await fixture(mock.membrane, {
        compressionContextBudgetTokens: 60_000,
        compressionRefusalCurveFallbacks: 1,
      });
      fx.manager.setToolDefinitions([{
        name: 'large_zero_usage_tool',
        description: 'schema inventory '.repeat(20_000),
        inputSchema: { type: 'object', properties: {} },
      }]);
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.equal(mock.calls.length, 1, `${label}: degenerate usage cannot bypass the deterministic floor`);
      const record = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted')!
        .record as Record<string, unknown>;
      assert.equal(record.canonicalProviderInputTokens, undefined, label);
      const plan = record.plan as Array<Record<string, unknown>>;
      assert.ok(plan.length > 0, `${label}: the plan has entries`);
      assert.ok(plan.every(
        (item) => item.accountingSource === 'complete_normalized_request_bound',
      ), label);
      fx.manager.close();
    }
  });

  it('usage absence counts complete huge tools, head, raw input, and normalized config', async () => {
    const mock = flexibleMembrane([{ stop: 'refusal', omitUsage: true }]);
    const hugeModel = `same-model-${'config'.repeat(4_000)}`;
    const fx = await fixture(mock.membrane, {
      compressionContextBudgetTokens: 60_000,
      compressionRefusalCurveFallbacks: 3,
      headWindowTokens: 100_000,
    });
    fx.strategy.setCompressionModel(hugeModel);
    fx.manager.setToolDefinitions([{
      name: 'complete_bound_tool',
      description: 'tool-description '.repeat(1_500),
      inputSchema: {
        type: 'object',
        properties: {
          payload: { type: 'string', description: 'schema-description '.repeat(1_500) },
        },
      },
    }]);
    fx.target.messages = fx.target.messages.map((message) => ({
      ...message,
      content: [text('huge raw request field '.repeat(1_000))],
    }));

    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 1, 'complete deterministic request bound rejects every variant');
    const record = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted')!
      .record as Record<string, unknown>;
    assert.equal(record.canonicalProviderInputTokens, undefined);
    assert.deepEqual(
      (record.normalizedConfig as Record<string, unknown>).requestConfig,
      mock.calls[0]!.request.config,
    );
    const canonicalSerializedBytes = Buffer.byteLength(JSON.stringify(mock.calls[0]!.request), 'utf8');
    assert.ok(Number(record.canonicalRequestBoundTokens) > canonicalSerializedBytes);
    const plan = record.plan as Array<Record<string, unknown>>;
    assert.ok(plan.length > 0);
    assert.ok(plan.every((item) => item.accountingSource === 'complete_normalized_request_bound'));
    assert.ok(plan.every((item) => item.boundedInputTokens === item.deterministicInputBoundTokens));
    assert.ok(plan.every((item) => Number(item.outputReserveTokens) === 16_000));
    assert.ok(plan.every((item) => item.disposition === 'admission_rejected'));
    fx.manager.close();
  });

  it('stale child token metadata is irrelevant to the exact bounded plan and key', async () => {
    const mock = scriptedMembrane(['refusal']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 2 });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const first = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted')!
      .record as Record<string, unknown>;
    await fx.strategy.clearCompressionRefusalQuarantine(String(first.key));
    for (const child of fx.children) child.tokens = 9_999_999;
    fx.strategy.flushSummaries();

    await fx.strategy.run({ ...fx.target, compressed: false }, managerContext(fx.manager));
    const exhaustions = quarantineEvents(fx.manager).filter((event) => event.kind === 'exhausted');
    const second = exhaustions[1]!.record as Record<string, unknown>;
    assert.equal(second.key, first.key);
    assert.deepEqual(second.plan, first.plan);
    assert.equal(mock.calls.length, 6);
    fx.manager.close();
  });

  it('continues across empty output and provider error, then accepts persistable end_turn text', async () => {
    const providerError = Object.assign(new Error('synthetic variant failure'), { type: 'invalid_request' });
    const mock = flexibleMembrane([
      { stop: 'refusal' },
      { stop: 'end_turn', text: '' },
      { error: providerError },
      { stop: 'end_turn', text: 'persistable recovered memory' },
    ]);
    const fx = await fixture(mock.membrane);
    const extraChildren = [
      summary('L1-104', 1, [fx.ids[8]!], fx.ids[8]!, fx.ids[8]!),
      summary('L1-105', 1, [fx.ids[9]!], fx.ids[9]!, fx.ids[9]!),
    ];
    const newest = summary(
      'L2-202', 2, extraChildren.map((child) => child.id), fx.ids[8]!, fx.ids[9]!,
    );
    for (const child of extraChildren) {
      fx.strategy.seed(child);
      fx.strategy.linkChild(child, newest.id);
    }
    fx.strategy.seed(newest);

    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 4);
    assert.deepEqual(
      recallIds(mock.calls[1]!.request).filter((id) => id === 'L1-104' || id === 'L1-105'),
      ['L1-104', 'L1-105'],
    );
    assert.equal(fx.target.compressed, true);
    const produced = fx.strategy.summariesView().find(
      (entry) => entry.sourceIds.join(':') === fx.target.messages.map((message) => message.id).join(':'),
    );
    assert.equal(produced?.content, 'persistable recovered memory');
    assert.equal(quarantineEvents(fx.manager).filter((event) => event.kind === 'exhausted').length, 0);
    fx.manager.close();
  });

  it('quarantines a refused family when every fallback is empty or errors', async () => {
    const providerError = Object.assign(new Error('synthetic size rejection'), { type: 'context_length' });
    const mock = flexibleMembrane([
      { stop: 'refusal' },
      { stop: 'end_turn', text: '' },
      { error: providerError },
    ]);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 2 });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(fx.target.compressed, false);
    const exhausted = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted');
    assert.ok(exhausted);
    assert.deepEqual(
      (exhausted.outcomes as Array<{ outcome: string }>).map((outcome) => outcome.outcome),
      ['refusal', 'unusable_empty', 'provider_error'],
    );
    await fx.strategy.run({ ...fx.target, compressed: false }, managerContext(fx.manager));
    assert.equal(mock.calls.length, 3, 'durable active family suppresses retries');
    fx.manager.close();
  });

  it('records every malformed fallback response as a provider error inside its bounded attempt', async () => {
    const malformed: Array<{ name: string; value: unknown }> = [
      { name: 'missing content', value: { stopReason: 'end_turn' } },
      { name: 'refusal missing content', value: { stopReason: 'refusal' } },
      { name: 'null response', value: null },
      { name: 'string response', value: 'not a response' },
      { name: 'null content', value: { stopReason: 'end_turn', content: null } },
      { name: 'string content', value: { stopReason: 'end_turn', content: 'text' } },
      { name: 'null block', value: { stopReason: 'end_turn', content: [null] } },
      { name: 'malformed text block', value: { stopReason: 'end_turn', content: [{ type: 'text', text: 42 }] } },
    ];
    for (const item of malformed) {
      const mock = flexibleMembrane([
        { stop: 'refusal' },
        { raw: item.value },
      ]);
      const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 1 });
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.equal(mock.calls.length, 2, item.name);
      assert.equal(fx.target.compressed, false, item.name);
      const exhausted = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted')!;
      const outcomes = exhausted.outcomes as Array<{ outcome: string }>;
      assert.deepEqual(outcomes.map((outcome) => outcome.outcome), ['refusal', 'provider_error'], item.name);
      fx.manager.close();
    }
  });

  it('continues after a malformed fallback and persists later end_turn text', async () => {
    const mock = flexibleMembrane([
      { stop: 'refusal' },
      { raw: { stopReason: 'end_turn', content: [null] } },
      { stop: 'end_turn', text: 'later bounded memory' },
    ]);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 2 });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 3);
    assert.equal(fx.target.compressed, true);
    assert.equal(quarantineEvents(fx.manager).length, 0);
    fx.manager.close();
  });

  it('an empty canonical answer exhausts after its plain-prose retry, a truncated one is never canonized, and malformed answers, and two transport failures with nothing landing between them, quarantine nothing', async () => {
    {
      // cm #55 (2026-08-06): an empty generation is no longer a silent
      // skip — after the plain-prose retry also comes back empty, the
      // chunk exhausts into durable quarantine (bounded accounting for
      // every non-success outcome; previously this re-attempted on every
      // maintenance pass forever).
      const mock = flexibleMembrane([{ stop: 'end_turn', text: '' }]);
      const fx = await fixture(mock.membrane);
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.equal(fx.target.compressed, false);
      const exhausted = quarantineEvents(fx.manager).filter((event) => event.kind === 'exhausted');
      assert.equal(exhausted.length, 1, 'empty generations exhaust durably now');
      const outcomes = exhausted[0]!.outcomes as Array<{ outcome: string; curveLabel: string }>;
      assert.ok(outcomes.every((o) => o.outcome === 'unusable_empty'));
      assert.ok(outcomes.some((o) => o.curveLabel === 'canonical-plain-prose'), 'prose retry was attempted first');
      fx.manager.close();
    }
    for (const malformed of [
      { stopReason: 'end_turn' },
      { stopReason: 'end_turn', content: null },
      { stopReason: 'end_turn', content: 'text' },
      { stopReason: 'end_turn', content: [null] },
    ]) {
      const mock = flexibleMembrane([{ raw: malformed }]);
      const fx = await fixture(mock.membrane);
      await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)));
      assert.equal(quarantineEvents(fx.manager).length, 0);
      fx.manager.close();
    }
    {
      // Terminal-disposition gate (2026-08-01): a truncated canonical
      // generation must NOT become a permanent memory, however plausible its
      // text. It rides the bounded fallback machinery ('incomplete') and,
      // with every attempt truncated, exhausts into quarantine.
      const mock = flexibleMembrane([{ stop: 'max_tokens', text: 'canonical partial memory' }]);
      const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 2 });
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.equal(fx.target.compressed, false, 'truncated memory must never be canonized');
      const produced = fx.strategy.summariesView().find(
        (entry) => entry.content === 'canonical partial memory',
      );
      assert.equal(produced, undefined);
      const exhausted = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted');
      assert.ok(exhausted, 'exhaustion is receipted durably');
      const outcomes = (exhausted!.outcomes as Array<{ outcome: string; stopReason?: string }>);
      assert.equal(outcomes[0]!.outcome, 'incomplete');
      assert.equal(outcomes[0]!.stopReason, 'max_tokens');
      assert.ok(outcomes.every((outcome) => outcome.outcome === 'incomplete'));
      fx.manager.close();
    }
    {
      const mock = flexibleMembrane([{ error: new Error('canonical transport failure') }]);
      const fx = await fixture(mock.membrane);
      await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)));
      await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)));
      assert.equal(mock.calls.length, 2, 'canonical errors remain retryable and are not quarantined');
      fx.manager.close();
    }
  });

  it('tick skips an already-quarantined chunk and compresses the next eligible chunk (#55)', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
    try {
      const ctx = managerContext(fx.manager);
      fx.target.index = 0;
      const next: Chunk = { ...fx.target, index: 1, messages: ctx.messageStore.getAll().slice(12, 14) };
      fx.strategy.setTickWork([fx.target, next], []);
      await fx.strategy.run(fx.target, ctx);
      assert.equal(mock.calls.length, 1, 'the first attempt creates real durable quarantine');
      fx.strategy.setTickWork([fx.target, next], [0, 1]);
      await fx.strategy.tick(ctx);
      assert.equal(mock.calls.length, 2, 'one tick must reach the eligible chunk behind quarantine');
      assert.equal(fx.target.compressed, false);
      assert.equal(next.compressed, true);
      assert.deepEqual(fx.strategy.compressionQueueView(), []);
    } finally {
      fx.manager.close();
    }
  });

  it('tick reaches a queued merge after an already-quarantined raw chunk (#55)', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0, hierarchical: true });
    // Recall expansion above intentionally accepts reversed archive children;
    // queued native merges instead require lineage in actual store order.
    for (const parent of fx.parents) parent.sourceIds.reverse();
    fx.strategy.flushSummaries();
    try {
      const ctx = managerContext(fx.manager);
      fx.target.index = 0;
      fx.strategy.setTickWork([fx.target], []);
      await fx.strategy.run(fx.target, ctx);
      assert.equal(mock.calls.length, 1);
      fx.strategy.setTickWork([fx.target], [0], [{ level: 3, sourceIds: fx.parents.map((p) => p.id) }]);
      await fx.strategy.tick(ctx);
      assert.equal(mock.calls.length, 2, 'the merge must run in the same tick as the no-op skip');
      assert.deepEqual(fx.strategy.mergeQueueView(), []);
      assert.equal(fx.target.compressed, false);
      assert.ok(fx.strategy.summariesView().some((s) => s.level === 3));
    } finally {
      fx.manager.close();
    }
  });

  it('one tick exhausts an all-quarantined queue without provider calls, warning once per chunk (#55)', async () => {
    const mock = scriptedMembrane(['refusal']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
    try {
      const ctx = managerContext(fx.manager);
      fx.target.index = 0;
      const next: Chunk = { ...fx.target, index: 1, messages: ctx.messageStore.getAll().slice(12, 14) };
      fx.strategy.setTickWork([fx.target, next], []);
      await fx.strategy.run(fx.target, ctx);
      await fx.strategy.run(next, ctx);
      assert.equal(mock.calls.length, 2);
      const warnings: string[] = [];
      const previous = console.warn;
      console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
      try {
        for (let repeat = 0; repeat < 2; repeat++) {
          fx.strategy.setTickWork([{ ...fx.target }, { ...next }], [0, 1]);
          await fx.strategy.tick(ctx);
          assert.deepEqual(fx.strategy.compressionQueueView(), []);
        }
      } finally {
        console.warn = previous;
      }
      assert.equal(mock.calls.length, 2, 'quarantine skip must not attempt the provider');
      assert.equal(warnings.filter((w) => w.includes('compression quarantine skipped')).length, 2);
    } finally {
      fx.manager.close();
    }
  });

  it('a newly refused compression still consumes the tick (#55)', async () => {
    const mock = scriptedMembrane(['refusal']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0, hierarchical: true });
    // Recall expansion above intentionally accepts reversed archive children;
    // queued native merges instead require lineage in actual store order.
    for (const parent of fx.parents) parent.sourceIds.reverse();
    fx.strategy.flushSummaries();
    try {
      const ctx = managerContext(fx.manager);
      fx.target.index = 0;
      fx.strategy.setTickWork([fx.target], [0], [{ level: 3, sourceIds: fx.parents.map((p) => p.id) }]);
      await fx.strategy.tick(ctx);
      assert.equal(mock.calls.length, 1, 'a paid attempt must not fall through into a second work item');
      assert.equal(fx.strategy.mergeQueueView().length, 1);
      assert.equal(fx.target.compressed, false);
    } finally {
      fx.manager.close();
    }
  });

  it('a tick bounds quarantine scanning even if an await replenishes the queue (#55)', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0, hierarchical: true });
    // Recall expansion above intentionally accepts reversed archive children;
    // queued native merges instead require lineage in actual store order.
    for (const parent of fx.parents) parent.sourceIds.reverse();
    fx.strategy.flushSummaries();
    try {
      const ctx = managerContext(fx.manager);
      fx.target.index = 0;
      fx.strategy.setTickWork([fx.target], []);
      await fx.strategy.run(fx.target, ctx);
      const merges = [{ level: 3, sourceIds: fx.parents.map((p) => p.id) }];
      fx.strategy.setTickWork([fx.target], [0], merges);
      let visited = 0;
      fx.strategy.afterCompression(() => {
        assert.equal(++visited, 1, 'a re-enqueued skip must not extend this tick indefinitely');
        fx.strategy.setTickWork([fx.target], [0], merges);
      });
      await fx.strategy.tick(ctx);
      assert.equal(visited, 1);
      assert.equal(mock.calls.length, 2, 'the bounded scan must still reach a pending merge');
      assert.deepEqual(fx.strategy.compressionQueueView(), [0], 'replenished work belongs to a later tick');
    } finally {
      fx.manager.close();
    }
  });

  it('a legacy two-argument compression override still consumes at most one item per tick (#55)', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0, hierarchical: true });
    // Recall expansion above intentionally accepts reversed archive children;
    // queued native merges instead require lineage in actual store order.
    for (const parent of fx.parents) parent.sourceIds.reverse();
    fx.strategy.flushSummaries();
    try {
      const ctx = managerContext(fx.manager);
      fx.target.index = 0;
      fx.strategy.setTickWork([fx.target], []);
      await fx.strategy.run(fx.target, ctx);
      fx.strategy.setTickWork([fx.target], [0], [{ level: 3, sourceIds: fx.parents.map((p) => p.id) }]);
      fx.strategy.installLegacyCompressionOverride();
      await fx.strategy.tick(ctx);
      assert.equal(mock.calls.length, 1);
      assert.equal(fx.strategy.mergeQueueView().length, 1, 'without a skip notification retain the prior scheduling contract');
    } finally {
      fx.manager.close();
    }
  });

  it('a branch switch during a quarantine skip stops the old tick before it can merge (#55)', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0, hierarchical: true });
    // Recall expansion above intentionally accepts reversed archive children;
    // queued native merges instead require lineage in actual store order.
    for (const parent of fx.parents) parent.sourceIds.reverse();
    fx.strategy.flushSummaries();
    try {
      const ctx = managerContext(fx.manager);
      fx.target.index = 0;
      fx.strategy.setTickWork([fx.target], []);
      await fx.strategy.run(fx.target, ctx);
      fx.strategy.setTickWork([fx.target], [0]);
      fx.strategy.afterCompression(async () => {
        await fx.manager.fork('after-quarantine-skip');
        fx.strategy.setTickWork([fx.target], [], [{ level: 3, sourceIds: fx.parents.map((p) => p.id) }]);
      });
      await fx.strategy.tick(ctx);
      assert.equal(fx.manager.currentBranch().name, 'after-quarantine-skip');
      assert.equal(mock.calls.length, 1, 'old branch work must not consume the new branch merge queue');
      assert.equal(fx.strategy.mergeQueueView().length, 1);
    } finally {
      fx.manager.close();
    }
  });

  it('stale compression indexes do not block the next queued chunk (#55)', async () => {
    const mock = scriptedMembrane(['end_turn']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
    try {
      const ctx = managerContext(fx.manager);
      fx.target.index = 0;
      fx.strategy.setTickWork([fx.target], [999, 0]);
      await fx.strategy.tick(ctx);
      assert.equal(mock.calls.length, 1);
      assert.equal(fx.target.compressed, true);
    } finally {
      fx.manager.close();
    }
  });

  it("a scan that yields after a quarantine skip leaves newer pending work alone", async () => {
    const mock = scriptedMembrane(['refusal']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
    try {
      const ctx = managerContext(fx.manager);
      fx.target.index = 0;
      fx.strategy.setTickWork([fx.target], []);
      await fx.strategy.run(fx.target, ctx);
      fx.strategy.setTickWork([fx.target], [0]);
      const lane = fx.strategy as unknown as { pendingCompression: Promise<void> | null };
      const newer = new Promise<void>(() => {});
      // As after a branch switch: newer work takes the lane while the scan is in its skip.
      fx.strategy.afterCompression(() => { lane.pendingCompression = newer; });
      await fx.strategy.tick(ctx);
      assert.equal(lane.pendingCompression, newer, "the stale scan's finally leaves the newer work's ownership");
    } finally {
      fx.manager.close();
    }
  });

  it('an identity first queued during the scan waits for the next tick', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
    try {
      const ctx = managerContext(fx.manager);
      fx.target.index = 0;
      const next: Chunk = { ...fx.target, index: 1, messages: ctx.messageStore.getAll().slice(12, 14) };
      fx.strategy.setTickWork([fx.target, next], []);
      await fx.strategy.run(fx.target, ctx);
      assert.equal(mock.calls.length, 1);
      // Only the quarantined chunk is queued when the scan takes its snapshot.
      fx.strategy.setTickWork([fx.target, next], [0]);
      let queuedNext = false;
      fx.strategy.afterCompression(() => {
        if (queuedNext) return;
        queuedNext = true;
        fx.strategy.setTickWork([fx.target, next], [1]);
      });
      await fx.strategy.tick(ctx);
      assert.equal(mock.calls.length, 1, 'the identity queued during the scan waits');
      assert.deepEqual(fx.strategy.compressionQueueView(), [1]);
      await fx.strategy.tick(ctx);
      assert.equal(mock.calls.length, 2, 'and runs at the next tick');
      assert.equal(next.compressed, true);
    } finally {
      fx.manager.close();
    }
  });

  it('a queued chunk compressed during the scan\'s yield is passed over', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
    try {
      const ctx = managerContext(fx.manager);
      fx.target.index = 0;
      const next: Chunk = { ...fx.target, index: 1, messages: ctx.messageStore.getAll().slice(12, 14) };
      fx.strategy.setTickWork([fx.target, next], []);
      await fx.strategy.run(fx.target, ctx);
      fx.strategy.setTickWork([fx.target, next], [0, 1]);
      // Another producer compresses the next chunk while the scan yields after its skip.
      fx.strategy.afterCompression((chunk) => { if (chunk === fx.target) next.compressed = true; });
      await fx.strategy.tick(ctx);
      assert.equal(mock.calls.length, 1, 'no call for a chunk already compressed');
      assert.deepEqual(fx.strategy.compressionQueueView(), []);
    } finally {
      fx.manager.close();
    }
  });

  it('the speculative drain goes on past a tick that only consumed a quarantine skip', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
    try {
      const ctx = managerContext(fx.manager);
      fx.target.index = 0;
      const next: Chunk = { ...fx.target, index: 1, messages: ctx.messageStore.getAll().slice(12, 14) };
      fx.strategy.setTickWork([fx.target, next], []);
      await fx.strategy.run(fx.target, ctx);
      fx.strategy.setTickWork([fx.target, next], [0]);
      let queuedNext = false;
      fx.strategy.afterCompression(() => {
        if (queuedNext) return;
        queuedNext = true;
        fx.strategy.setTickWork([fx.target, next], [1]);
      });
      // The first tick consumes only the skip; the drain must still run the next one.
      (fx.strategy as unknown as { driveSpeculativeDrain(ctx: StrategyContext): void }).driveSpeculativeDrain(ctx);
      const deadline = Date.now() + 10_000;
      while (!next.compressed && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(next.compressed, true, 'the drain reached the next chunk');
      assert.equal(mock.calls.length, 2);
      // Let the drain's last hop find the queue empty and stop before the store closes.
      const lane = fx.strategy as unknown as { pendingCompression: Promise<void> | null };
      while (lane.pendingCompression !== null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
      for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      fx.manager.close();
    }
  });

  it('quarantine scanning yields to inbound events while keeping pending work owned (#55)', async () => {
    const events: string[] = [];
    let calls = 0;
    const membrane = {
      complete: async () => {
        events.push(`provider-${++calls}`);
        return calls === 1 ? response('refusal') : response('end_turn', 'a successful next memory');
      },
    };
    const fx = await fixture(membrane, { compressionRefusalCurveFallbacks: 0 });
    let event: Promise<void> | undefined;
    try {
      const ctx = managerContext(fx.manager);
      fx.target.index = 0;
      const next: Chunk = { ...fx.target, index: 1, messages: ctx.messageStore.getAll().slice(12, 14) };
      fx.strategy.setTickWork([fx.target, next], []);
      await fx.strategy.run(fx.target, ctx);
      fx.strategy.setTickWork([fx.target, next], [0, 1]);
      let pendingAtEvent = false;
      let callsAfterReentrantTick = 0;
      fx.strategy.afterCompression(() => {
        if (event) return;
        // Schedule an event after the quarantine check, before the next raw
        // chunk. A resolved-promise loop would starve it until the tick ends.
        event = new Promise<void>((resolve, reject) => {
          setTimeout(() => {
            events.push('inbound-event');
            pendingAtEvent = !!fx.strategy.checkReadiness().pendingWork;
            fx.strategy.tick(ctx).then(() => {
              callsAfterReentrantTick = calls;
              resolve();
            }, reject);
          }, 0);
        });
      });
      await fx.strategy.tick(ctx);
      await event;
      assert.deepEqual(events, ['provider-1', 'inbound-event', 'provider-2']);
      assert.equal(pendingAtEvent, true, 'the cooperative yield remains owned pending work');
      assert.equal(callsAfterReentrantTick, 1, 'an inbound tick cannot start competing compression');
      assert.equal(next.compressed, true);
    } finally {
      await event;
      fx.manager.close();
    }
  });

  it('an inbound queue rebuild cannot spend the scan twice on the same quarantined chunk (#55)', async () => {
    const fx = await queuedRawFixture();
    const rebuilds: Promise<void>[] = [];
    const replacedObjects: boolean[] = [];
    const inspected: string[][] = [];
    try {
      fx.strategy.afterCompression((chunk) => {
        inspected.push(chunk.messages.map((m) => m.id));
        if (chunk.compressed) return;
        // This event runs during tick's cooperative yield. The real manager
        // invokes onNewMessage, replacing chunk objects and restoring [0, 1].
        rebuilds.push(new Promise<void>((resolve) => setTimeout(() => {
          fx.manager.addMessage('User', [text('inbound while the quarantined chunk yields')]);
          replacedObjects.push(fx.strategy.chunksView()[0] !== chunk);
          resolve();
        }, 0)));
      });
      await fx.strategy.tick(fx.ctx);
      await Promise.all(rebuilds);
      assert.equal(fx.mock.calls.length, 2, 'one tick reaches the eligible raw chunk despite the rebuilt head');
      assert.ok(replacedObjects.length > 0 && replacedObjects.every(Boolean));
      const visits = inspected.map((ids) => ids.join(':'));
      assert.equal(new Set(visits).size, visits.length, `a chunk was visited twice: ${visits.join(' | ')}`);
      assert.ok(fx.strategy.summariesView().some((s) => s.sourceIds.join(':') === fx.chunks[1].messages.map((m) => m.id).join(':')));
    } finally {
      await Promise.all(rebuilds);
      fx.manager.close();
    }
  });

  it('a skipped quarantined chunk waits behind fresh work after the next rebuild', async () => {
    const fx = await queuedRawFixture();
    try {
      await fx.strategy.tick(fx.ctx);
      assert.equal(fx.mock.calls.length, 2, 'the tick skipped the quarantined chunk and compressed the next');
      // Inbound traffic rebuilds the queue: the quarantined chunk is raw, so
      // it is queued again, beside the chunks the new messages closed.
      for (let i = 0; i < 8; i++) fx.manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`fresh-${i} ` + 'word '.repeat(30))]);
      const quarantinedIds = fx.chunks[0].messages.map((m) => m.id).join(':');
      const chunks = fx.strategy.chunksView();
      const quarantined = chunks.findIndex((chunk) => chunk.messages.map((m) => m.id).join(':') === quarantinedIds);
      const queue = fx.strategy.compressionQueueView();
      assert.ok(quarantined >= 0 && queue.includes(quarantined), 'the quarantined chunk is queued again');
      assert.ok(queue.some((index) => index !== quarantined && !chunks[index]!.compressed), 'fresh chunks are queued');
      assert.equal(queue.at(-1), quarantined, 'it waits behind the fresh chunks, so they are built first');
    } finally {
      fx.manager.close();
    }
  });

  it('a skipped quarantined chunk that a rebuild queues again during its yield still waits behind fresh work', async () => {
    const fx = await queuedRawFixture();
    const quarantinedIds = fx.chunks[0].messages.map((m) => m.id).join(':');
    const rebuilds: Promise<void>[] = [];
    try {
      fx.strategy.afterCompression((chunk) => {
        if (chunk.compressed || chunk.messages.map((m) => m.id).join(':') !== quarantinedIds) return;
        // Inbound traffic during the skip's yield: its rebuild queues the
        // quarantined chunk again, beside the chunks the new messages close,
        // before tick has given it a failure order.
        rebuilds.push(new Promise<void>((resolve) => setTimeout(() => {
          for (let i = 0; i < 8; i++) fx.manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`fresh-${i} ` + 'word '.repeat(30))]);
          resolve();
        }, 0)));
      });
      await fx.strategy.tick(fx.ctx);
      await Promise.all(rebuilds);
      assert.equal(rebuilds.length, 1, 'the premise: the rebuild ran during the skip');
      assert.equal(fx.mock.calls.length, 2, 'the tick skipped the quarantined chunk and compressed the next');
      const chunks = fx.strategy.chunksView();
      const quarantined = chunks.findIndex((chunk) => chunk.messages.map((m) => m.id).join(':') === quarantinedIds);
      const queue = fx.strategy.compressionQueueView();
      assert.ok(quarantined >= 0 && queue.includes(quarantined), 'the quarantined chunk is queued again');
      assert.ok(queue.some((index) => index !== quarantined && !chunks[index]!.compressed), 'fresh chunks are queued');
      assert.equal(queue.at(-1), quarantined, 'it waits behind the fresh chunks, so they are built first');
    } finally {
      await Promise.all(rebuilds);
      fx.manager.close();
    }
  });

  it('a rebuilt scan resolves original source identities at their current queue indexes (#55)', async () => {
    const fx = await queuedRawFixture();
    const rebuilt = fx.chunks.map((chunk, index) => ({ ...chunk, index: 1 - index })).reverse();
    try {
      let visited = 0;
      fx.strategy.afterCompression((chunk) => {
        visited++;
        if (!chunk.compressed) fx.strategy.setTickWork(rebuilt, [1, 0]);
      });
      await fx.strategy.tick(fx.ctx);
      assert.equal(visited, 2);
      assert.equal(fx.mock.calls.length, 2);
      assert.equal(rebuilt[0].compressed, true, 'the relocated eligible chunk, not a stale object, is compressed');
      assert.equal(rebuilt[1].compressed, false);
    } finally {
      fx.manager.close();
    }
  });

  it('a rebuilt queue can withdraw an original candidate without the scan resurrecting it (#55)', async () => {
    const fx = await queuedRawFixture();
    try {
      let inspected = 0;
      fx.strategy.afterCompression(() => {
        inspected++;
        fx.strategy.setTickWork(fx.chunks.map((chunk) => ({ ...chunk })), [0]);
      });
      await fx.strategy.tick(fx.ctx);
      assert.equal(inspected, 1, 'each original source is inspected at most once');
      assert.equal(fx.mock.calls.length, 1, 'withdrawn eligible work must stay withdrawn');
      assert.deepEqual(fx.strategy.compressionQueueView(), [0]);
    } finally {
      fx.manager.close();
    }
  });

  it('an all-stale compression queue clears readiness with no candidate identities (#55)', async () => {
    const mock = scriptedMembrane(['end_turn']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
    try {
      const ctx = managerContext(fx.manager);
      fx.target.index = 0;
      fx.strategy.setTickWork([fx.target], []);
      await fx.strategy.run(fx.target, ctx);
      assert.equal(fx.target.compressed, true);
      const unqueued: Chunk = {
        index: 1, startIndex: 12, endIndex: 14,
        messages: ctx.messageStore.getAll().slice(12, 14),
        tokens: 100, compressed: false,
      };
      fx.strategy.setTickWork([fx.target, unqueued], [999, 0]);
      assert.equal(fx.strategy.checkReadiness().ready, false, 'raw work plus stale queued entries blocks readiness');
      await fx.strategy.tick(ctx);
      assert.equal(mock.calls.length, 1, 'stale cleanup does not call the provider');
      assert.deepEqual(fx.strategy.compressionQueueView(), []);
      assert.equal(unqueued.compressed, false, 'unqueued raw work stays raw');
      assert.equal(fx.strategy.checkReadiness().ready, true, 'removing the stale entries clears readiness');
    } finally {
      fx.manager.close();
    }
  });

  it('all-refused persists quarantine, stores nothing, and restart skips every provider call', async () => {
    const path = freshPath();
    const firstMock = scriptedMembrane(['refusal']);
    const first = await fixture(firstMock.membrane, { compressionRefusalCurveFallbacks: 2 }, path);
    const targetIds = first.target.messages.map((message) => message.id);
    await first.strategy.run(first.target, managerContext(first.manager));
    assert.equal(firstMock.calls.length, 3);
    assert.equal(first.target.compressed, false);
    assert.equal(
      first.strategy.summariesView().filter((entry) => entry.sourceIds.join(':') === targetIds.join(':')).length,
      0,
    );
    const quarantine = first.manager.getStore().getStateJson(
      'default/autobio:compression-refusal-quarantine-events',
    );
    const events = quarantine as Array<Record<string, unknown>>;
    const record = events.find((event) => event.kind === 'exhausted')?.record as Record<string, unknown>;
    assert.ok(record);
    assert.equal(record.model, MODEL);
    assert.match(String(record.key), /^[a-f0-9]{64}$/);
    assert.match(String(record.chunkSourceHash), /^[a-f0-9]{64}$/);
    assert.match(String(record.frontierHash), /^[a-f0-9]{64}$/);
    assert.match(String(record.canonicalRequestHash), /^[a-f0-9]{64}$/);
    assert.equal(record.fallbackLimit, 2);
    assert.equal((record.plan as unknown[]).length, 2);
    first.manager.close();

    const restartMock = scriptedMembrane(['refusal']);
    const restarted = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 2,
    });
    const manager = await ContextManager.open({ path, strategy: restarted, membrane: restartMock.membrane });
    const ctx = managerContext(manager);
    const messages = targetIds.map((id) => ctx.messageStore.get(id)).filter(Boolean) as StoredMessage[];
    await restarted.run({
      index: 999,
      startIndex: 10,
      endIndex: 12,
      messages,
      tokens: 100,
      compressed: false,
    }, ctx);
    assert.equal(restartMock.calls.length, 0, 'durable quarantine survives process restart');
    manager.close();
  });

  it('ignores a crash-stale legacy claim that has no exhaustion event', async () => {
    const path = freshPath();
    const firstMock = scriptedMembrane(['refusal']);
    const first = await fixture(firstMock.membrane, { compressionRefusalCurveFallbacks: 0 }, path);
    const targetIds = first.target.messages.map((message) => message.id);
    await first.strategy.run(first.target, managerContext(first.manager));
    const exhausted = quarantineEvents(first.manager).find((event) => event.kind === 'exhausted')!;
    const record = exhausted.record as Record<string, unknown>;
    await first.strategy.clearCompressionRefusalQuarantine(String(record.key));
    first.manager.getStore().appendToStateJsonWithIdentity(
      'default/autobio:compression-refusal-quarantine-events',
      { kind: 'claim', key: record.key, record, created: Date.now() },
      'eventId',
      'sequence',
    );
    first.manager.close();

    const restartMock = scriptedMembrane(['end_turn']);
    const restarted = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 0,
    });
    const manager = await ContextManager.open({ path, strategy: restarted, membrane: restartMock.membrane });
    const ctx = managerContext(manager);
    const chunk: Chunk = {
      index: 999,
      startIndex: 10,
      endIndex: 12,
      messages: targetIds.map((id) => ctx.messageStore.get(id)!).filter(Boolean),
      tokens: 100,
      compressed: false,
    };
    await restarted.run(chunk, ctx);
    assert.equal(restartMock.calls.length, 1, 'stale claim cannot suppress canonical retry');
    assert.equal(chunk.compressed, true);
    manager.close();
  });

  it('a quarantine record an earlier release wrote with the old count still holds its chunk', async () => {
    // An earlier release counted this refusal at its fresh input alone, 2,000,
    // where this one counts 10,000, so its record carries another count and
    // another key. It wrote accounting version 2, as this release does, and
    // the family key hashes no count, so the record goes on holding the
    // chunk's request family.
    const path = freshPath();
    const firstMock = flexibleMembrane([
      { stop: 'refusal', inputTokens: 2_000, cacheReadTokens: 8_000, provider: 'openai-responses-api' },
    ]);
    const first = await fixture(firstMock.membrane, { compressionRefusalCurveFallbacks: 0 }, path);
    const targetIds = first.target.messages.map((message) => message.id);
    await first.strategy.run(first.target, managerContext(first.manager));
    const exhausted = quarantineEvents(first.manager).find((event) => event.kind === 'exhausted')!;
    const current = exhausted.record as Record<string, unknown>;
    assert.equal(current.canonicalProviderInputTokens, 10_000, 'premise: this release counts the cached span');
    await first.strategy.clearCompressionRefusalQuarantine(String(current.key));
    const earlier: Record<string, unknown> = {
      ...structuredClone(current),
      key: 'earlier-release-key',
      canonicalProviderInputTokens: 2_000,
      accountingSource: 'provider_total_input+positive_serialized_delta_or_complete_normalized_request_utf8_bound+output_reserve:v2',
      normalizedConfig: { ...(current.normalizedConfig as Record<string, unknown>), accountingVersion: 2 },
    };
    first.manager.getStore().appendToStateJsonWithIdentity(
      'default/autobio:compression-refusal-quarantine-events',
      { kind: 'exhausted', key: earlier.key, record: earlier, outcomes: [], created: Date.now() },
      'eventId',
      'sequence',
    );
    first.manager.close();

    const retryMock = scriptedMembrane(['end_turn']);
    const retried = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      autoTickOnNewMessage: false,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 0,
    });
    const manager = await ContextManager.open({ path, strategy: retried, membrane: retryMock.membrane });
    const ctx = managerContext(manager);
    const chunk: Chunk = {
      index: 999,
      startIndex: 10,
      endIndex: 12,
      messages: targetIds.map((id) => ctx.messageStore.get(id)!).filter(Boolean),
      tokens: 100,
      compressed: false,
    };
    await retried.run(chunk, ctx);
    assert.equal(retryMock.calls.length, 0, 'the earlier record holds the chunk');
    assert.equal(chunk.compressed, false);
    manager.close();
  });

  it('a new accounting version is not blocked by the old per-chunk shape cap', async () => {
    const path = freshPath();
    const firstMock = scriptedMembrane(['refusal']);
    const first = await fixture(firstMock.membrane, { compressionRefusalCurveFallbacks: 0 }, path);
    const targetIds = first.target.messages.map((message) => message.id);
    await first.strategy.run(first.target, managerContext(first.manager));
    const exhausted = quarantineEvents(first.manager).find((event) => event.kind === 'exhausted')!;
    const current = exhausted.record as Record<string, unknown>;
    await first.strategy.clearCompressionRefusalQuarantine(String(current.key));
    for (let i = 0; i < 3; i++) {
      const legacyConfig = { ...(current.normalizedConfig as Record<string, unknown>) };
      delete legacyConfig.accountingVersion;
      const legacy: Record<string, unknown> = {
        ...structuredClone(current),
        key: `legacy-key-${i}`,
        familyKey: `legacy-family-${i}`,
        accountingSource: 'legacy-byte-wall',
        normalizedConfig: legacyConfig,
      };
      if (i === 0) delete legacy.normalizedConfig;
      first.manager.getStore().appendToStateJsonWithIdentity(
        'default/autobio:compression-refusal-quarantine-events',
        { kind: 'exhausted', key: legacy.key, record: legacy, created: Date.now() + i },
        'eventId',
        'sequence',
      );
    }
    first.manager.close();

    const retryMock = scriptedMembrane(['end_turn']);
    const retried = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 0,
    });
    const manager = await ContextManager.open({ path, strategy: retried, membrane: retryMock.membrane });
    const ctx = managerContext(manager);
    const chunk: Chunk = {
      index: 999,
      startIndex: 10,
      endIndex: 12,
      messages: targetIds.map((id) => ctx.messageStore.get(id)!).filter(Boolean),
      tokens: 100,
      compressed: false,
    };
    await retried.run(chunk, ctx);
    assert.equal(retryMock.calls.length, 1, 'v2 accounting earns one fresh canonical attempt');
    assert.equal(chunk.compressed, true);
    manager.close();
  });

  for (const rung of [false, true]) {
    it(rung
      ? 'a quarantined chunk run again makes no call with the tool-prose rung on, though its record gives back the rung\'s options with their keys sorted, as chronicle before 0.5.1 stored them'
      : 'a quarantined chunk run again makes no call with the tool-prose rung off (the control)', async () => {
      // Every call is refused with a provider count, which the stored record's key carries and the gate's doesn't,
      // so only the record's family, in the current request regime, can hold the chunk.
      const mock = flexibleMembrane([{ stop: 'refusal', inputTokens: 100 }]);
      const fx = await fixture(mock.membrane, {
        compressionRefusalCurveFallbacks: 0,
        ...(rung
          ? { compressionToolProseFallback: { intoTool: 'journal', field: 'content', minChars: 100, fromTools: ['skip_reply'] } }
          : {}),
      });
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.ok(mock.calls.length >= 1, 'premise: the first run called the model');
      const exhausted = quarantineEvents(fx.manager).filter((event) => event.kind === 'exhausted');
      assert.equal(exhausted.length, 1, 'premise: the first run quarantined the chunk');
      assert.equal(
        (exhausted[0]!.record as { canonicalProviderInputTokens?: number }).canonicalProviderInputTokens, 100,
        "premise: the stored record's key carries the provider's count",
      );
      if (rung) {
        type Exhausted = { record: { key: string; normalizedConfig: { toolProseFallback: Record<string, unknown> } } };
        const { eventId: _eventId, sequence: _sequence, ...event } = exhausted[0]! as Record<string, unknown> & Exhausted;
        await fx.strategy.clearCompressionRefusalQuarantine(event.record.key);
        const options = event.record.normalizedConfig.toolProseFallback;
        fx.manager.getStore().appendToStateJsonWithIdentity(
          'default/autobio:compression-refusal-quarantine-events',
          {
            ...event,
            record: {
              ...event.record,
              normalizedConfig: {
                ...event.record.normalizedConfig,
                toolProseFallback: Object.fromEntries(Object.keys(options).sort().map((key) => [key, options[key]])),
              },
            },
            created: Date.now(),
          },
          'eventId',
          'sequence',
        );
        const latest = quarantineEvents(fx.manager).filter((entry) => entry.kind === 'exhausted').at(-1) as unknown as Exhausted;
        const stored = latest.record.normalizedConfig.toolProseFallback;
        const built = (fx.strategy as unknown as { toolProseHoistOptions(): object }).toolProseHoistOptions();
        assert.deepEqual(stored, built, 'premise: the stored options are the ones the strategy builds');
        assert.notDeepEqual(Object.keys(stored), Object.keys(built), 'premise: the record gives back their keys in another order');
      }
      const logPath = `${freshPath()}-trace.jsonl`;
      paths.push(logPath);
      const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      process.env.CONTEXT_MANAGER_COMPRESSION_LOG = logPath;
      try {
        for (const run of ['second', 'third']) {
          fx.target.compressed = false;
          const before = mock.calls.length;
          await fx.strategy.run(fx.target, managerContext(fx.manager));
          assert.equal(mock.calls.length - before, 0, `the ${run} run makes no call`);
        }
      } finally {
        if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
      }
      const events = existsSync(logPath)
        ? readFileSync(logPath, 'utf8').trim().split('\n').map((line) => (JSON.parse(line) as { event?: string }).event)
        : [];
      assert.deepEqual(
        events.filter((event) => event === 'compression:quarantine-skipped'),
        ['compression:quarantine-skipped', 'compression:quarantine-skipped'],
        'the quarantine gate skipped each of those runs',
      );
      fx.manager.close();
    });
  }

  it("the tool-prose rung's options make one request regime: its shape cap holds the chunk, and options that differ start another", async () => {
    type RungOptions = { intoTool: string; field?: string; result?: string; minChars?: number; fromTools: string[] };
    const base: RungOptions = { intoTool: 'journal', field: 'content', minChars: 100, fromTools: ['skip_reply'] };
    const rung = (changes: Partial<RungOptions> = {}) => ({ compressionToolProseFallback: { ...base, ...changes } });
    const path = freshPath();
    // The first shape, quarantined at the default context budget.
    const firstMock = flexibleMembrane([{ stop: 'refusal', inputTokens: 100 }]);
    const first = await fixture(firstMock.membrane, { compressionRefusalCurveFallbacks: 0, ...rung() }, path);
    const targetIds = first.target.messages.map((message) => message.id);
    await first.strategy.run(first.target, managerContext(first.manager));
    assert.ok(firstMock.calls.length >= 1, 'premise: the first shape is attempted');
    first.manager.close();
    let exhausted = 0;
    // Each context budget is another request shape of the same chunk.
    const callsFor = async (options: ConstructorParameters<typeof ProbeStrategy>[0]): Promise<number> => {
      const mock = flexibleMembrane([{ stop: 'refusal', inputTokens: 100 }]);
      const strategy = new ProbeStrategy({
        compressionModel: MODEL,
        targetChunkTokens: 100,
        recentWindowTokens: 0,
        headWindowTokens: 0,
        minChunkCharsForLLM: 0,
        mergeThreshold: 99,
        compressionRefusalCurveFallbacks: 0,
        ...options,
      });
      const manager = await ContextManager.open({ path, strategy, membrane: mock.membrane });
      const ctx = managerContext(manager);
      const chunk: Chunk = {
        index: 999,
        startIndex: 10,
        endIndex: 12,
        messages: targetIds.map((id) => ctx.messageStore.get(id)!).filter(Boolean),
        tokens: 100,
        compressed: false,
      };
      await strategy.run(chunk, ctx);
      exhausted = quarantineEvents(manager).filter((event) => event.kind === 'exhausted').length;
      manager.close();
      return mock.calls.length;
    };
    for (const budget of [101_000, 102_000]) {
      assert.ok(await callsFor({ ...rung(), compressionContextBudgetTokens: budget }) >= 1, `premise: the shape at ${budget} is attempted`);
    }
    assert.equal(exhausted, 3, 'premise: each of the three shapes is quarantined');
    assert.equal(
      await callsFor({ ...rung(), compressionContextBudgetTokens: 103_000 }), 0,
      'a fourth shape with the same options is held by the cap of three',
    );
    // Options that differ in any one value, or the rung off, are another regime, which the three records don't fill.
    const others: Array<[string, ConstructorParameters<typeof ProbeStrategy>[0]]> = [
      ['the rung off', {}],
      ['another intoTool', rung({ intoTool: 'notes' })],
      ['another field', rung({ field: 'text' })],
      ['another result', rung({ result: 'zz noted' })],
      ['another minChars', rung({ minChars: 50 })],
      ['another fromTools', rung({ fromTools: ['skip_reply', 'zz_think'] })],
    ];
    for (const [name, options] of others) {
      assert.ok(await callsFor({ ...options, compressionContextBudgetTokens: 103_000 }) >= 1, `with ${name}, the chunk is attempted afresh`);
    }
  });

  it('restart with fallback limit 1→3 invalidates the exhausted plan key', async () => {
    const path = freshPath();
    const firstMock = scriptedMembrane(['refusal']);
    const first = await fixture(firstMock.membrane, { compressionRefusalCurveFallbacks: 1 }, path);
    const targetIds = first.target.messages.map((message) => message.id);
    await first.strategy.run(first.target, managerContext(first.manager));
    assert.equal(firstMock.calls.length, 2);
    const firstRecord = quarantineEvents(first.manager).find((event) => event.kind === 'exhausted')!
      .record as Record<string, unknown>;
    assert.equal(firstRecord.fallbackLimit, 1);
    assert.equal((firstRecord.plan as unknown[]).length, 1);
    first.manager.close();

    const restartMock = scriptedMembrane(['refusal', 'end_turn']);
    const restarted = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 3,
    });
    const manager = await ContextManager.open({ path, strategy: restarted, membrane: restartMock.membrane });
    const ctx = managerContext(manager);
    await restarted.run({
      index: 999,
      startIndex: 10,
      endIndex: 12,
      messages: targetIds.map((id) => ctx.messageStore.get(id)!).filter(Boolean),
      tokens: 100,
      compressed: false,
    }, ctx);
    assert.equal(restartMock.calls.length, 2, 'changed normalized limit retries canonical then fallback');
    manager.close();
  });

  it('restart with a changed admission budget invalidates the exact plan key', async () => {
    const path = freshPath();
    const firstMock = flexibleMembrane([{ stop: 'refusal', inputTokens: 20_000 }]);
    const first = await fixture(firstMock.membrane, {
      compressionRefusalCurveFallbacks: 3,
      compressionContextBudgetTokens: 19_000,
    }, path);
    const targetIds = first.target.messages.map((message) => message.id);
    await first.strategy.run(first.target, managerContext(first.manager));
    assert.equal(firstMock.calls.length, 1, 'low budget rejects every fallback before provider work');
    const record = quarantineEvents(first.manager).find((event) => event.kind === 'exhausted')!
      .record as Record<string, unknown>;
    assert.ok((record.plan as Array<{ disposition: string }>).every(
      (item) => item.disposition === 'admission_rejected',
    ));
    first.manager.close();

    const restartMock = scriptedMembrane(['refusal', 'end_turn']);
    const restarted = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 3,
      compressionContextBudgetTokens: 200_000,
    });
    const manager = await ContextManager.open({ path, strategy: restarted, membrane: restartMock.membrane });
    const ctx = managerContext(manager);
    await restarted.run({
      index: 999,
      startIndex: 10,
      endIndex: 12,
      messages: targetIds.map((id) => ctx.messageStore.get(id)!).filter(Boolean),
      tokens: 100,
      compressed: false,
    }, ctx);
    assert.equal(restartMock.calls.length, 2);
    manager.close();
  });

  it('frontier, chunk, and model changes each invalidate the quarantine key', async () => {
    const mock = scriptedMembrane(['refusal']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 1);

    const frontier = summary('L1-new-frontier', 1, [fx.ids[8]!], fx.ids[8]!, fx.ids[8]!);
    fx.strategy.seed(frontier);
    await fx.strategy.run({ ...fx.target, compressed: false }, managerContext(fx.manager));
    assert.equal(mock.calls.length, 2, 'changed frontier permits canonical retry');

    const ctx = managerContext(fx.manager);
    const changedChunkMessages = fx.ids.slice(11, 13)
      .map((id) => ctx.messageStore.get(id)).filter(Boolean) as StoredMessage[];
    await fx.strategy.run({
      ...fx.target,
      messages: changedChunkMessages,
      compressed: false,
    }, ctx);
    assert.equal(mock.calls.length, 3, 'changed chunk permits canonical retry');
    fx.strategy.setCompressionModel('changed-model');
    await fx.strategy.run({ ...fx.target, compressed: false }, ctx);
    assert.equal(mock.calls.length, 4, 'changed model invalidates prior quarantine');
    assert.equal(mock.calls[3]!.request.config.model, 'changed-model');
    fx.manager.close();
  });

  it('operator clear explicitly permits a canonical-first retry', async () => {
    const mock = scriptedMembrane(['refusal']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
    const ctx = managerContext(fx.manager);
    await fx.strategy.run(fx.target, ctx);
    await fx.strategy.run({ ...fx.target, compressed: false }, ctx);
    assert.equal(mock.calls.length, 1, 'unchanged exhausted key is suppressed');

    await fx.strategy.clearCompressionRefusalQuarantine();
    await fx.strategy.run({ ...fx.target, compressed: false }, ctx);
    assert.equal(mock.calls.length, 2, 'clear permits exactly a new canonical attempt');
    assert.deepEqual(recallIds(mock.calls[1]!.request), ['L2-200', 'L2-201']);
    fx.manager.close();
  });

  it('checkpoints and compacts exhausted history under a finite logical bound', async () => {
    const path = freshPath();
    const store = JsStore.openOrCreate({ path });
    MessageStore.register(store);
    const messageStore = new MessageStore(store);
    const messages: StoredMessage[] = [];
    for (let i = 0; i < 90; i++) {
      messages.push(messageStore.append(i % 2 ? 'Claude' : 'User', [text(`refused-${i}`)]));
    }
    let calls = 0;
    const membrane = {
      complete: async () => {
        calls++;
        return response('refusal');
      },
    } as never;
    const strategy = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      autoTickOnNewMessage: false,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 0,
    });
    const manager = await ContextManager.open({ store, strategy, membrane });
    const ctx = managerContext(manager);
    const previousError = console.error;
    console.error = () => {};
    try {
      for (let i = 0; i < messages.length; i++) {
        await strategy.run({
          index: 20_000 + i,
          startIndex: i,
          endIndex: i + 1,
          messages: [messages[i]!],
          tokens: 10,
          compressed: false,
        }, ctx);
      }
    } finally {
      console.error = previousError;
    }
    const events = quarantineEvents(manager);
    assert.equal(calls, 90);
    assert.ok(events.some((event) => event.kind === 'checkpoint'));
    assert.ok(events.length < 256, `checkpoint should bound ledger, got ${events.length}`);
    await strategy.run({
      index: 20_000,
      startIndex: 0,
      endIndex: 1,
      messages: [messages[0]!],
      tokens: 10,
      compressed: false,
    }, ctx);
    assert.equal(calls, 90, 'checkpoint projection preserves every active exhaustion');
    manager.close();
    store.close();
  });

  it('queue-driven canonical refusal then curve success converges and stores one L1', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const fx = await fixture(mock.membrane);
    const actual = fx.strategy.chunksView().find(
      (chunk) => chunk.messages.every((message) => !fx.children.some((child) => child.sourceIds.includes(message.id))),
    );
    assert.ok(actual, 'fixture has an uncovered persisted chunk');
    fx.strategy.queueOnly(actual.index);

    await fx.manager.tick();
    assert.equal(mock.calls.length, 2);
    assert.equal(actual.compressed, true);
    assert.equal(fx.strategy.summariesView().filter(
      (entry) => entry.level === 1 && entry.sourceIds.join(':') === actual.messages.map((m) => m.id).join(':'),
    ).length, 1);
    assert.equal(fx.manager.isReady(), true, 'compression queue converges');
    fx.manager.close();
  });

  it('a curve-produced L1 still feeds the ordinary merge queue exactly once', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const fx = await fixture(mock.membrane, { mergeThreshold: 2 });
    const spare = summary(
      'L1-spare', 1, [fx.ids[8]!, fx.ids[9]!], fx.ids[8]!, fx.ids[9]!,
    );
    fx.strategy.seed(spare);

    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const produced = fx.strategy.summariesView().find(
      (entry) => entry.sourceIds.join(':') === fx.target.messages.map((message) => message.id).join(':'),
    );
    assert.ok(produced);
    const matching = fx.strategy.mergeQueueView().filter(
      (item) => item.level === 2 && item.sourceIds.includes(spare.id) && item.sourceIds.includes(produced.id),
    );
    assert.equal(matching.length, 1);
    fx.manager.close();
  });

  it('authored recall-curve expansion preserves carrier-bearing summary bodies verbatim', async () => {
    const mock = scriptedMembrane(['refusal', 'end_turn']);
    const fx = await fixture(mock.membrane);
    const carrierById = new Map<string, ContentBlock[]>();
    for (const entry of fx.strategy.summariesView()) {
      const blocks = carrierBlocks(entry.id, entry.content);
      entry.responseContent = blocks;
      carrierById.set(entry.id, blocks);
    }
    fx.strategy.flushSummaries();

    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 2);

    const canonical = mock.calls[0]!.request;
    const canonicalParentHeader = canonical.messages.findIndex((message) =>
      message.participant === 'Context Manager' &&
      message.content[0]?.type === 'text' &&
      message.content[0].text === '[CM] Recall memory L2-200.',
    );
    assert.ok(canonicalParentHeader >= 0);
    assert.deepEqual(
      canonical.messages[canonicalParentHeader + 1]!.content,
      carrierById.get('L2-200'),
    );

    const variant = mock.calls[1]!.request;
    assert.equal(
      variant.messages.some((message) =>
        message.participant === 'Context Manager' &&
        message.content[0]?.type === 'text' &&
        message.content[0].text === '[CM] Recall memory L2-201.',
      ),
      false,
    );
    for (const id of ['L1-102', 'L1-103']) {
      const headerIndex = variant.messages.findIndex((message) =>
        message.participant === 'Context Manager' &&
        message.content[0]?.type === 'text' &&
        message.content[0].text === `[CM] Recall memory ${id}.`,
      );
      assert.ok(headerIndex >= 0, `${id} should appear in the fallback expansion`);
      assert.deepEqual(
        variant.messages[headerIndex + 1]!.content,
        carrierById.get(id),
      );
    }
    assert.equal(quarantineEvents(fx.manager).length, 0);
    fx.manager.close();
  });

  it('emits metadata traces for refusal, curve attempt, success, and persistence', async () => {
    const logPath = `${freshPath()}-trace.jsonl`;
    paths.push(logPath);
    const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = logPath;
    try {
      const mock = scriptedMembrane(['refusal', 'end_turn']);
      const fx = await fixture(mock.membrane);
      for (const entry of fx.strategy.summariesView()) {
        entry.responseContent = carrierBlocks(entry.id, entry.content);
      }
      fx.strategy.flushSummaries();
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      fx.manager.close();

      const rawLog = readFileSync(logPath, 'utf8');
      const entries = rawLog.trim().split('\n').map(
        (line) => JSON.parse(line) as { event?: string; metadata?: Record<string, unknown> },
      );
      const events = entries.map((entry) => entry.event).filter(Boolean);
      assert.ok(events.includes('compression:canonical-refused'));
      assert.ok(events.includes('compression:curve-attempt'));
      assert.ok(events.includes('compression:curve-succeeded'));
      const attempts = entries.filter((entry) => entry.event === 'compression:attempt');
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0]!.metadata?.persisted, false);
      assert.equal(attempts[0]!.metadata?.refusalCategory, 'reasoning_extraction');
      assert.equal(attempts[1]!.metadata?.persisted, true);
      assert.match(String(attempts[1]!.metadata?.requestHash), /^[a-f0-9]{64}$/);
      assert.match(String(attempts[1]!.metadata?.leafCoverageHash), /^[a-f0-9]{64}$/);
      assert.equal(attempts[1]!.metadata?.refusalCategory, undefined);
      assert.equal(rawLog.includes('substantive'), false, 'raw source text must not enter telemetry');
      assert.equal(rawLog.includes('successful memory from attempt 1'), false, 'summary body must not enter telemetry');
      assert.equal(rawLog.includes('private-L2-200'), false, 'reasoning text must not enter telemetry');
      assert.equal(rawLog.includes('enc-L2-200'), false, 'redacted reasoning payload must not enter telemetry');
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
    }
  });

  it('concurrent producers consult durable summaries and persist only one L1', async () => {
    const mock = scriptedMembrane(['end_turn', 'end_turn']);
    // The process-local branch/family registry coalesces the second producer;
    // hold the first until the second has joined, so the race is real.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered = 0;
    const concurrent = {
      complete: async (request: NormalizedRequest) => {
        mock.calls.push({ request: structuredClone(request) });
        entered++;
        await gate;
        return response('end_turn', 'one durable result');
      },
    } as never;
    const path = freshPath();
    const first = await fixture(concurrent, { compressionRefusalCurveFallbacks: 0 }, path);
    const second = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 0,
    });
    const secondManager = await ContextManager.open({
      store: first.manager.getStore(),
      strategy: second,
      membrane: concurrent,
    });
    const secondCtx = managerContext(secondManager);
    const secondMessages = first.target.messages.map(
      (message) => secondCtx.messageStore.get(message.id),
    ).filter(Boolean) as StoredMessage[];
    const secondChunk = { ...first.target, messages: secondMessages, compressed: false };

    // Release the held call only once the second producer has joined it:
    // arriving later, it would reload the durable summary instead, and the
    // test would pass without the in-flight registry.
    const joins = observeInFlightJoins();
    let runs: Promise<unknown>;
    try {
      runs = Promise.all([
        first.strategy.run(first.target, managerContext(first.manager)),
        second.run(secondChunk, secondCtx),
      ]);
      await until(() => joins.count() >= 1, 'the second producer to join the in-flight call');
      assert.equal(entered, 1, 'joined while the first call is held');
    } finally {
      joins.restore();
      release();
    }
    await runs;
    assert.equal(mock.calls.length, 1, 'same-key in-flight registry permits only one provider call');
    const persisted = first.manager.getStore().getStateJson('default/autobio:summaries');
    const targetKey = first.target.messages.map((message) => message.id).join(':');
    const matching = (Array.isArray(persisted) ? persisted : []).filter(
      (entry: SummaryEntry) => entry.level === 1 && entry.sourceIds.join(':') === targetKey,
    );
    assert.equal(matching.length, 1);
    assert.ok(second.summariesView().some(
      (entry) => entry.level === 1 && entry.sourceIds.join(':') === targetKey,
    ), 'same-namespace waiter reloads the durable summary into its own strategy');
    assert.equal(secondChunk.compressed, true);
    secondManager.close();
    first.manager.close();
  });

  type LanePause = { statedUntil: number | null; statedBy: string | null; backoffUntil: number; failures: number } | null;
  const lanePause = (strategy: unknown): LanePause => (strategy as { compressionPause: LanePause }).compressionPause;

  /**
   * Two instances on one store, the second joining the first's in-flight call,
   * which fails with `error`. `seed` runs on the second before it joins.
   */
  async function coalescedFailure(
    error: Error,
    seed?: (strategy: ProbeStrategy, ctx: StrategyContext) => void,
    options: { secondMembrane?: unknown } = {},
  ) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const concurrent = {
      complete: async () => {
        calls++;
        await gate;
        throw error;
      },
    } as never;
    const path = freshPath();
    const first = await fixture(concurrent, { compressionRefusalCurveFallbacks: 0 }, path);
    const second = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 0,
    });
    const secondManager = await ContextManager.open({ store: first.manager.getStore(), strategy: second, membrane: (options.secondMembrane ?? concurrent) as never });
    const secondCtx = managerContext(secondManager);
    const secondMessages = first.target.messages.map(
      (message) => secondCtx.messageStore.get(message.id),
    ).filter(Boolean) as StoredMessage[];
    const secondChunk = { ...first.target, messages: secondMessages, compressed: false };
    seed?.(second, secondCtx);
    const joins = observeInFlightJoins();
    const before = Date.now();
    let runs: Promise<PromiseSettledResult<unknown>[]>;
    try {
      runs = Promise.allSettled([
        first.strategy.run(first.target, managerContext(first.manager)),
        second.run(secondChunk, secondCtx),
      ]);
      await until(() => joins.count() >= 1, 'the second producer to join the in-flight call');
    } finally {
      joins.restore();
      release();
    }
    const [producer, waiter] = await runs;
    assert.equal(calls, 1, "one provider call, the producer's");
    assert.equal(producer!.status, 'rejected');
    assert.equal(waiter!.status, 'rejected');
    assert.equal((waiter as PromiseRejectedResult).reason, error, "the waiter rethrows the producer's failure");
    return {
      before,
      pause: lanePause(second),
      producerPause: lanePause(first.strategy),
      close: () => {
        secondManager.close();
        first.manager.close();
      },
    };
  }

  it("a waiter on another instance's call takes the provider's stated wait from its failure, counting none", async () => {
    const limited = Object.assign(new Error('zz rate limited'), { type: 'rate_limit', httpStatus: 429, retryAfterMs: 120_000 });
    const { before, pause, close } = await coalescedFailure(limited);
    assert.ok(pause && pause.statedUntil !== null && pause.statedUntil >= before + 120_000,
      "the waiter's lane holds for the provider's stated wait, so it doesn't send the same request inside it");
    assert.equal(pause!.failures, 0, 'no failure counted: none of its calls failed');
    assert.equal(pause!.backoffUntil, 0, 'and no backoff of its own');
    close();
  });

  it("a waiter on another membrane takes no pause from the producer's stated wait: the provider stated it for the producer's route", async () => {
    const limited = Object.assign(new Error('zz rate limited'), { type: 'rate_limit', httpStatus: 429, retryAfterMs: 120_000 });
    const elsewhere = { complete: async () => { throw new Error('zz the waiter makes no call of its own'); } };
    const { pause, producerPause, close } = await coalescedFailure(limited, undefined, { secondMembrane: elsewhere });
    assert.ok(producerPause && producerPause.statedUntil !== null, "premise: the producer's own lane holds for the stated wait");
    assert.equal(pause, null, "the waiter's route stated no wait, so its lane takes none");
    close();
  });

  it("with no stated wait, the waiter's lane takes no pause from another instance's failure", async () => {
    const unavailable = Object.assign(new Error('zz overloaded'), { type: 'server', httpStatus: 503, retryable: true });
    const { pause, close } = await coalescedFailure(unavailable);
    assert.equal(pause, null, 'nothing to hold for: its own calls failed none, and the provider stated no wait');
    close();
  });

  it("a waiter with a backoff of its own keeps it, and its failure count, when it takes another instance's stated wait", async () => {
    const limited = Object.assign(new Error('zz rate limited'), { type: 'rate_limit', httpStatus: 429, retryAfterMs: 120_000 });
    const backoffUntil = Date.now() + 600_000;
    const { before, pause, close } = await coalescedFailure(limited, (strategy, ctx) => {
      (strategy as unknown as { compressionPause: unknown }).compressionPause = {
        backoffUntil, statedUntil: null, statedBy: null, failures: 4, membrane: ctx.membrane, model: MODEL, reason: 'zz its own earlier failure',
      };
    });
    assert.ok(pause && pause.statedUntil !== null && pause.statedUntil >= before + 120_000, 'it takes the stated wait');
    assert.equal(pause!.backoffUntil, backoffUntil, 'its own backoff stands');
    assert.equal(pause!.failures, 4, 'and so does its failure count');
    close();
  });

  it("a deferral by the producer's provider admission gives the waiter's lane no pause, since no call was made", async () => {
    const deferral = Object.assign(new Error('zz held; no call was made'), {
      type: 'rate_limit', retryable: true, providerAdmission: 'deferred', retryAfterMs: 120_000,
    });
    const { pause, producerPause, close } = await coalescedFailure(deferral);
    assert.equal(producerPause?.statedBy, 'admission', "the premise: the producer's own lane holds the admission's answer");
    assert.equal(pause, null, "no provider stated a wait: the waiter's next attempt asks the admission itself");
    close();
  });

  it("an aborted call gives the waiter's lane no pause, even with a stated wait on its error", async () => {
    const aborted = Object.assign(new Error('zz aborted'), { name: 'AbortError', retryAfterMs: 60_000 });
    const { pause, close } = await coalescedFailure(aborted);
    assert.equal(pause, null, "only a real call's transient failure paces the waiter");
    close();
  });

  it("a waiter on another instance's compression keeps its own kv-unified submission in flight, and still takes up the store (#166)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const producing = new Promise<void>((resolve) => { entered = resolve; });
    let calls = 0;
    const concurrent = {
      complete: async () => {
        calls++;
        entered();
        await gate;
        return response('end_turn', 'one durable result');
      },
    } as never;
    const path = freshPath();
    const first = await fixture(concurrent, { compressionRefusalCurveFallbacks: 0 }, path);
    const second = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 100,
      headWindowTokens: 0,
      autoTickOnNewMessage: false,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 0,
      adaptiveResolution: true,
      foldingStrategy: 'kv-unified',
      kvUnified: {
        policy: {
          alpha: 0.7,
          budgetLowRatio: 0.5,
          budgetHighRatio: 0.9,
          budgetUnderLambda: 10,
          budgetOverLambda: 10,
          cacheLambda: 1,
          cacheScale: 1000,
          cacheReadPrice: 0.1,
          cacheWritePrice: 1.25,
          continuityLambda: 1,
          continuityScale: 1000,
          continuityRecencyHalfLifeTokens: 1000,
          continuityRecencyFloor: 0.2,
          continuityStableHalfLife: 10,
          continuityStableFloor: 0.25,
        },
        tokenBucketSize: 100,
        continuityBucketSize: 100,
        fidelityBucketSize: 100,
        labelCeiling: 10_000,
        adoptEpsilon: 0,
        treeifyNonContiguousSummaries: false,
        preserveGapBearingSummaries: false,
      },
    } as never);
    const secondManager = await ContextManager.open({
      store: first.manager.getStore(),
      strategy: second,
      membrane: concurrent,
    });
    // The waiter has a presentation in flight: compiled and submitted, not yet accepted.
    await secondManager.compile(
      { maxTokens: 10_000, reserveForResponse: 0 },
      undefined,
      { kvUnifiedImmutablePrefixHash: 'immutable-v1' },
    );
    second.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' });
    const presentation = second as unknown as {
      kvUnifiedDraft: unknown;
      kvUnifiedPendingLayout: unknown;
      kvUnifiedPendingMarkerUnitIndices: number[];
    };
    const draft = presentation.kvUnifiedDraft;
    const submittedLayout = presentation.kvUnifiedPendingLayout;
    assert.ok(draft && submittedLayout, 'compiled and submitted');
    const markerCount = presentation.kvUnifiedPendingMarkerUnitIndices.length;

    const secondCtx = managerContext(secondManager);
    const secondMessages = first.target.messages.map(
      (message) => secondCtx.messageStore.get(message.id),
    ).filter(Boolean) as StoredMessage[];
    const secondChunk = { ...first.target, messages: secondMessages, compressed: false };
    // The waiter's reloads, to show its compression took the coalesced path.
    const reloads: unknown[] = [];
    const probe = second as unknown as { loadPersistedState(options?: unknown): void };
    const reload = probe.loadPersistedState.bind(second);
    probe.loadPersistedState = (options?: unknown) => {
      reloads.push(options);
      reload(options);
    };
    // The first instance's compression is the producer: the second starts only
    // once the first is in its provider call, so it finds the family in flight.
    // compressChunkHierarchical reaches that wait before its first await, so
    // the second has joined it when run() returns its promise.
    const producer = first.strategy.run(first.target, managerContext(first.manager));
    await producing;
    const waiter = second.run(secondChunk, secondCtx);
    // While the second waits, the first writes to the store's shared mirrors.
    const pinId = first.strategy.pinRange(first.ids[12]!, first.ids[13]!);
    release();
    await Promise.all([producer, waiter]);
    assert.equal(calls, 1, 'the second compression waited on the first');
    assert.equal(secondChunk.compressed, true, 'the waiter took up the durable L1');
    assert.ok(second.pinsView().some((pin) => pin.id === pinId), "the waiter took up the other instance's pin");
    const chain = (second as unknown as {
      kvUnifiedReceipts: { inFlightSubmissionId: string | null; head: unknown; cache: { layout: unknown } | null };
    }).kvUnifiedReceipts;
    assert.equal(chain.inFlightSubmissionId, 's1', 'the submission begun before the wait is still in flight');
    assert.deepEqual(reloads, [{ keepKvUnifiedPresentation: true }], 'it took the coalesced path, reloading once');
    assert.equal(presentation.kvUnifiedDraft, draft, 'the draft is kept');
    assert.equal(presentation.kvUnifiedPendingLayout, submittedLayout, 'the submitted layout is kept');

    second.reportKvUnifiedAccepted({
      submissionId: 's1',
      acceptedAt: 123,
      wireReceipt: {
        requestHash: 'wire1',
        markers: Array.from({ length: markerCount }, (_, ordinal) => ({
          ordinal,
          prefixHash: `prefix-${ordinal}`,
          estimatedOffset: ordinal + 1,
        })),
      },
    });
    assert.ok(chain.head, 'the acceptance committed the presentation');
    assert.equal(chain.cache?.layout, submittedLayout, 'with the layout it was submitted with');
    secondManager.close();
    first.manager.close();
  });

  it('same-key concurrent exhaustion makes one provider call and one keyed alert attempt', async () => {
    const mock = scriptedMembrane(['refusal']);
    const path = freshPath();
    const first = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 }, path);
    const second = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 0,
    });
    const secondManager = await ContextManager.open({
      store: first.manager.getStore(), strategy: second, membrane: mock.membrane,
    });
    const secondCtx = managerContext(secondManager);
    const secondChunk = {
      ...first.target,
      messages: first.target.messages.map((message) => secondCtx.messageStore.get(message.id)!),
      compressed: false,
    };

    await Promise.all([
      first.strategy.run(first.target, managerContext(first.manager)),
      second.run(secondChunk, secondCtx),
    ]);
    const events = quarantineEvents(first.manager);
    assert.equal(mock.calls.length, 1);
    assert.equal(events.filter((event) => event.kind === 'claim').length, 0);
    assert.equal(events.filter((event) => event.kind === 'exhausted').length, 1);
    assert.equal(events.filter((event) => event.kind === 'alert_pending').length, 1);
    assert.equal(events.filter((event) => event.kind === 'alert_sent').length, 1);
    assert.equal(second.quarantineKeysView().length, 1,
      'same-namespace waiter reloads the durable quarantine outcome');
    secondManager.close();
    first.manager.close();
  });

  it('distinct namespaces run concurrent success independently and persist both L1s', async () => {
    const calls: RecordedCall[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        calls.push({ request: structuredClone(request) });
        await gate;
        return response('end_turn', `namespace success ${calls.length}`);
      },
    } as never;
    const first = await fixture(membrane, { compressionRefusalCurveFallbacks: 0 });
    const second = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 0,
    });
    const secondManager = await ContextManager.open({
      store: first.manager.getStore(), strategy: second, membrane, namespace: 'beta',
    });
    seedEquivalentRecallTree(second, first);
    const secondCtx = managerContext(secondManager);
    const secondChunk = {
      ...first.target,
      messages: first.target.messages.map((message) => secondCtx.messageStore.get(message.id)!),
      compressed: false,
    };

    const runs = Promise.all([
      first.strategy.run(first.target, managerContext(first.manager)),
      second.run(secondChunk, secondCtx),
    ]);
    // Both calls in flight at once before either is released: had the second
    // joined the first, this would never be reached.
    try {
      await until(() => calls.length >= 2, 'both namespaces to call the provider');
    } finally {
      release();
    }
    await runs;
    assert.equal(calls.length, 2, 'namespace state identities cannot coalesce');
    const targetKey = first.target.messages.map((message) => message.id).join(':');
    for (const namespace of ['default', 'beta']) {
      const persisted = first.manager.getStore().getStateJson(`${namespace}/autobio:summaries`);
      assert.equal((Array.isArray(persisted) ? persisted as SummaryEntry[] : []).filter(
        (entry) => entry.level === 1 && entry.sourceIds.join(':') === targetKey,
      ).length, 1, `${namespace} owns one durable L1`);
    }
    assert.equal(first.target.compressed, true);
    assert.equal(secondChunk.compressed, true);
    secondManager.close();
    first.manager.close();
  });

  it('distinct namespaces run concurrent exhaustion independently and quarantine both', async (t) => {
    const calls: RecordedCall[] = [];
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        calls.push({ request: structuredClone(request) });
        await Promise.resolve();
        return response('refusal');
      },
    } as never;
    const first = await fixture(membrane, { compressionRefusalCurveFallbacks: 0 });
    const second = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 0,
    });
    const secondManager = await ContextManager.open({
      store: first.manager.getStore(), strategy: second, membrane, namespace: 'beta',
    });
    seedEquivalentRecallTree(second, first);
    const secondCtx = managerContext(secondManager);
    const secondChunk = {
      ...first.target,
      messages: first.target.messages.map((message) => secondCtx.messageStore.get(message.id)!),
      compressed: false,
    };

    // Each alert's line names the namespace it alerts for (#239).
    const alerts: string[] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => {
      const line = String(args[0]);
      if (line.startsWith('{') && line.includes('"compression:quarantine-alert"')) {
        alerts.push(String((JSON.parse(line) as { namespace?: unknown }).namespace));
      }
    });
    await Promise.all([
      first.strategy.run(first.target, managerContext(first.manager)),
      second.run(secondChunk, secondCtx),
    ]);
    assert.equal(calls.length, 2);
    for (const namespace of ['default', 'beta']) {
      const events = quarantineEventsFor(first.manager, namespace);
      assert.equal(events.filter((event) => event.kind === 'exhausted').length, 1);
      assert.equal(events.filter((event) => event.kind === 'alert_sent').length, 1);
    }
    assert.deepEqual(alerts.sort(), ['beta', 'default']);
    assert.equal(first.strategy.quarantineKeysView().length, 1);
    assert.equal(second.quarantineKeysView().length, 1);
    secondManager.close();
    first.manager.close();
  });

  it('different-key concurrent exhaustion preserves both durable records and alerts', async () => {
    const calls: RecordedCall[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        calls.push({ request: structuredClone(request) });
        if (calls.length === 2) release();
        await gate;
        return response('refusal');
      },
    } as never;
    const first = await fixture(membrane, { compressionRefusalCurveFallbacks: 0 });
    const second = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 0,
    });
    const secondManager = await ContextManager.open({
      store: first.manager.getStore(), strategy: second, membrane,
    });
    const secondCtx = managerContext(secondManager);
    const otherMessages = first.ids.slice(12, 14)
      .map((id) => secondCtx.messageStore.get(id)).filter(Boolean) as StoredMessage[];
    const otherChunk: Chunk = {
      ...first.target,
      index: 1001,
      startIndex: 12,
      endIndex: 14,
      messages: otherMessages,
      compressed: false,
    };

    await Promise.all([
      first.strategy.run(first.target, managerContext(first.manager)),
      second.run(otherChunk, secondCtx),
    ]);
    const events = quarantineEvents(first.manager);
    assert.equal(calls.length, 2);
    assert.equal(events.filter((event) => event.kind === 'claim').length, 0);
    assert.equal(events.filter((event) => event.kind === 'exhausted').length, 2);
    assert.equal(events.filter((event) => event.kind === 'alert_sent').length, 2);
    secondManager.close();
    first.manager.close();
  });

  it('a stale tombstone cannot clear a newer same-key quarantine generation', async () => {
    const mock = scriptedMembrane(['refusal']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
    const ctx = managerContext(fx.manager);
    await fx.strategy.run(fx.target, ctx);
    const firstExhaustion = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted')!;
    const key = String((firstExhaustion.record as Record<string, unknown>).key);
    await fx.strategy.clearCompressionRefusalQuarantine(key);
    await fx.strategy.run({ ...fx.target, compressed: false }, ctx);
    const exhaustions = quarantineEvents(fx.manager).filter((event) => event.kind === 'exhausted');
    assert.equal(exhaustions.length, 2);
    fx.manager.getStore().appendToStateJson(
      'default/autobio:compression-refusal-quarantine-events',
      {
        kind: 'clear',
        key,
        targetClaimId: firstExhaustion.eventId,
        created: Date.now(),
      },
    );

    const restarted = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 0,
    });
    const restartedManager = await ContextManager.open({
      store: fx.manager.getStore(), strategy: restarted, membrane: mock.membrane,
    });
    const restartedCtx = managerContext(restartedManager);
    const restartedChunk = {
      ...fx.target,
      messages: fx.target.messages.map((message) => restartedCtx.messageStore.get(message.id)!),
      compressed: false,
    };
    await restarted.run(restartedChunk, restartedCtx);
    assert.equal(mock.calls.length, 2, 'new exhaustion survives stale clear event');
    restartedManager.close();
    fx.manager.close();
  });

  const kvUnifiedOptions = {
    recentWindowTokens: 100,
    adaptiveResolution: true,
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
  } as never;

  /** Another instance on the same store, which compresses the target and merges its L1. */
  async function otherInstance(fx: Fixture, membrane: unknown) {
    const other = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      autoTickOnNewMessage: false,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
    });
    const manager = await ContextManager.open({ store: fx.manager.getStore(), strategy: other, membrane: membrane as never });
    const ids = fx.target.messages.map((message) => message.id);
    const write = () => {
      const l1 = summary('L1-900', 1, ids, ids[0]!, ids.at(-1)!, 20, "the other instance's L1");
      other.seed(l1);
      other.seed(summary('L2-901', 2, [l1.id], ids[0]!, ids.at(-1)!, 20, "the other instance's L2"));
      other.linkChild(l1, 'L2-901');
    };
    return { manager, ids, write };
  }

  it("a compression adopts an L1 another instance wrote before it started, with the summary above it, and calls no provider", async () => {
    let calls = 0;
    const membrane = { complete: async () => { calls++; return response('end_turn', 'not needed'); } };
    const fx = await fixture(membrane, { compressionRefusalCurveFallbacks: 0 });
    const other = await otherInstance(fx, membrane);
    other.write();
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(calls, 0, 'no provider call');
    assert.equal(fx.target.compressed, true);
    assert.equal(fx.target.summaryId, 'L1-900');
    const held = new Map(fx.strategy.summariesView().map((entry) => [entry.id, entry]));
    assert.equal(held.get('L1-900')?.mergedInto, 'L2-901', 'it holds the L1 with the summary above it');
    assert.ok(held.has('L2-901'));
    other.manager.close();
    fx.manager.close();
  });

  it("a compression whose L1 another instance writes during the provider call adopts it, keeping its own kv-unified submission in flight", async () => {
    let calls = 0;
    let other!: Awaited<ReturnType<typeof otherInstance>>;
    const membrane = {
      complete: async () => {
        calls++;
        other.write();
        return response('end_turn', 'a paid result the other instance made redundant');
      },
    };
    const fx = await fixture(membrane, { compressionRefusalCurveFallbacks: 0, ...(kvUnifiedOptions as object) });
    other = await otherInstance(fx, membrane);
    await fx.manager.compile({ maxTokens: 10_000, reserveForResponse: 0 }, undefined, { kvUnifiedImmutablePrefixHash: 'immutable-v1' });
    fx.strategy.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' });
    const presentation = fx.strategy as unknown as {
      kvUnifiedDraft: unknown;
      kvUnifiedPendingLayout: unknown;
      kvUnifiedReceipts: { inFlightSubmissionId: string | null };
    };
    const draft = presentation.kvUnifiedDraft;
    const submittedLayout = presentation.kvUnifiedPendingLayout;
    assert.ok(draft && submittedLayout, 'compiled and submitted');
    const reloads: unknown[] = [];
    const probe = fx.strategy as unknown as { loadPersistedState(options?: unknown): void };
    const reload = probe.loadPersistedState.bind(fx.strategy);
    probe.loadPersistedState = (options?: unknown) => {
      reloads.push(options);
      reload(options);
    };
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(calls, 1, 'the compression made its call');
    assert.equal(fx.target.summaryId, 'L1-900', 'then adopted the L1 the other instance wrote meanwhile');
    const overTarget = fx.strategy.summariesView().filter((entry) => entry.level === 1 && entry.sourceIds.join(':') === other.ids.join(':'));
    assert.deepEqual(overTarget.map((entry) => entry.id), ['L1-900'], 'and stored no second L1 over the same messages');
    assert.ok(fx.strategy.summariesView().some((entry) => entry.id === 'L2-901'), 'it holds the summary above it');
    assert.deepEqual(reloads, [{ keepKvUnifiedPresentation: true }], 'the lookup reloaded once, keeping the presentation');
    assert.equal(presentation.kvUnifiedReceipts.inFlightSubmissionId, 's1', 'the submission is still in flight');
    assert.equal(presentation.kvUnifiedDraft, draft, 'the draft is kept');
    assert.equal(presentation.kvUnifiedPendingLayout, submittedLayout, 'the submitted layout is kept');
    other.manager.close();
    fx.manager.close();
  });

  it('reloads branch-scoped quarantine projection on every branch switch', async () => {
    const mock = scriptedMembrane(['refusal']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
    const main = fx.manager.currentBranch().name;
    const fork = fx.manager.getStore().createBranchAt(
      'quarantine-fork', main, fx.manager.getStore().currentSequence(),
    ).name;
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 1);

    await fx.manager.switchBranch(fork);
    const forkCtx = managerContext(fx.manager);
    const forkChunk = {
      ...fx.target,
      messages: fx.target.messages.map((message) => forkCtx.messageStore.get(message.id)!),
      compressed: false,
    };
    await fx.strategy.run(forkChunk, forkCtx);
    assert.equal(mock.calls.length, 2, 'fork inherited pre-quarantine state and may attempt');

    await fx.manager.switchBranch(main);
    const mainCtx = managerContext(fx.manager);
    const mainChunk = {
      ...fx.target,
      messages: fx.target.messages.map((message) => mainCtx.messageStore.get(message.id)!),
      compressed: false,
    };
    await fx.strategy.run(mainChunk, mainCtx);
    assert.equal(mock.calls.length, 2, 'main branch reloads and suppresses its active key');
    fx.manager.close();
  });

  it('discards a pending canonical result when ContextManager switches branches', async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const calls: RecordedCall[] = [];
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        calls.push({ request: structuredClone(request) });
        entered();
        await gate;
        return response('end_turn', 'must be discarded');
      },
    } as never;
    const fx = await fixture(membrane);
    const main = fx.manager.currentBranch().name;
    const fork = fx.manager.getStore().createBranchAt(
      'pending-canonical-fork', main, fx.manager.getStore().currentSequence(),
    ).name;
    const targetKey = fx.target.messages.map((message) => message.id).join(':');
    const run = fx.strategy.run(fx.target, managerContext(fx.manager));
    await started;
    await fx.manager.switchBranch(fork);
    release();
    await run;
    assert.equal(calls.length, 1);
    assert.equal(quarantineEvents(fx.manager).length, 0);
    assert.equal(fx.strategy.summariesView().some(
      (entry) => entry.level === 1 && entry.sourceIds.join(':') === targetKey,
    ), false, 'fork receives no stale summary');

    await fx.manager.switchBranch(main);
    assert.equal(quarantineEvents(fx.manager).length, 0);
    assert.equal(fx.strategy.summariesView().some(
      (entry) => entry.level === 1 && entry.sourceIds.join(':') === targetKey,
    ), false, 'source branch receives no late summary either');
    fx.manager.close();
  });

  it('detects a same-name branch round trip made by another manager on the store', async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const membrane = {
      complete: async () => {
        entered();
        await gate;
        return response('end_turn', 'round-trip stale result');
      },
    } as never;
    const fx = await fixture(membrane);
    const otherStrategy = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
    });
    const otherManager = await ContextManager.open({
      store: fx.manager.getStore(), strategy: otherStrategy, membrane,
    });
    const main = fx.manager.currentBranch().name;
    const fork = fx.manager.getStore().createBranchAt(
      'round-trip-fork', main, fx.manager.getStore().currentSequence(),
    ).name;
    const targetKey = fx.target.messages.map((message) => message.id).join(':');
    const run = fx.strategy.run(fx.target, managerContext(fx.manager));
    await started;
    await otherManager.switchBranch(fork);
    await otherManager.switchBranch(main);
    release();
    await run;
    assert.equal(fx.manager.currentBranch().name, main);
    assert.equal(fx.strategy.summariesView().some(
      (entry) => entry.sourceIds.join(':') === targetKey,
    ), false, 'same branch name is insufficient after a switch round trip');
    assert.equal(quarantineEvents(fx.manager).length, 0);
    otherManager.close();
    fx.manager.close();
  });

  it('discards a pending fallback result and writes no cross-branch quarantine', async () => {
    let release!: () => void;
    let fallbackEntered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { fallbackEntered = resolve; });
    const calls: RecordedCall[] = [];
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        const index = calls.length;
        calls.push({ request: structuredClone(request) });
        if (index === 0) return response('refusal');
        fallbackEntered();
        await gate;
        return response('end_turn', 'stale fallback result');
      },
    } as never;
    const fx = await fixture(membrane);
    const main = fx.manager.currentBranch().name;
    const fork = fx.manager.getStore().createBranchAt(
      'pending-fallback-fork', main, fx.manager.getStore().currentSequence(),
    ).name;
    const targetKey = fx.target.messages.map((message) => message.id).join(':');
    const run = fx.strategy.run(fx.target, managerContext(fx.manager));
    await started;
    await fx.manager.switchBranch(fork);
    release();
    await run;
    assert.equal(calls.length, 2);
    assert.equal(quarantineEvents(fx.manager).length, 0);
    assert.equal(fx.strategy.summariesView().some(
      (entry) => entry.sourceIds.join(':') === targetKey,
    ), false);
    await fx.manager.switchBranch(main);
    assert.equal(quarantineEvents(fx.manager).length, 0);
    assert.equal(fx.strategy.summariesView().some(
      (entry) => entry.sourceIds.join(':') === targetKey,
    ), false);
    fx.manager.close();
  });

  it('rebuilds and can requeue branch-local compression after a discarded provider result', async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const calls: RecordedCall[] = [];
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        const index = calls.length;
        calls.push({ request: structuredClone(request) });
        if (index === 0) {
          entered();
          await gate;
          return response('end_turn', 'discarded queue result');
        }
        return response('end_turn', 'branch-local retry');
      },
    } as never;
    const fx = await fixture(membrane);
    const actual = fx.strategy.chunksView().find((chunk) =>
      chunk.messages.every((message) =>
        !fx.children.some((child) => child.sourceIds.includes(message.id))),
    );
    assert.ok(actual);
    const sourceIds = actual.messages.map((message) => message.id);
    fx.strategy.queueOnly(actual.index);
    const main = fx.manager.currentBranch().name;
    const fork = fx.manager.getStore().createBranchAt(
      'queue-rebuild-fork', main, fx.manager.getStore().currentSequence(),
    ).name;
    const pendingTick = fx.manager.tick();
    await started;
    await fx.manager.switchBranch(fork);
    release();
    await pendingTick;

    const rebuilt = fx.strategy.chunksView().find((chunk) =>
      chunk.messages.map((message) => message.id).join(':') === sourceIds.join(':'),
    );
    assert.ok(rebuilt);
    assert.equal(rebuilt.compressed, false);
    fx.strategy.queueOnly(rebuilt.index);
    await fx.manager.tick();
    assert.equal(calls.length, 2);
    assert.equal(rebuilt.compressed, true, 'new branch can retry after old result is discarded');
    await fx.manager.switchBranch(main);
    assert.equal(fx.strategy.summariesView().some(
      (entry) => entry.sourceIds.join(':') === sourceIds.join(':'),
    ), false, 'retry summary remains branch-local');
    fx.manager.close();
  });

  it('aborts gated initialization after another manager switches either shared-store branch', async () => {
    const mock = scriptedMembrane(['refusal']);
    const fx = await fixture(mock.membrane, {
      compressionRefusalCurveFallbacks: 0,
      mergeThreshold: 99,
    });
    const store = fx.manager.getStore();
    const main = fx.manager.currentBranch().name;
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    fx.strategy.pinRange(fx.ids[0]!, fx.ids[1]!, { name: 'main-pin' });
    fx.strategy.enqueueMergeForStress(2, ['main-queued-source']);
    const fork = store.createBranchAt(
      'initialize-race-fork', main, store.currentSequence(),
    ).name;

    await fx.manager.switchBranch(fork);
    fx.strategy.seed(summary(
      'L1-fork-only', 1, [fx.ids[8]!], fx.ids[8]!, fx.ids[8]!, 7, 'fork-only summary',
    ));
    fx.strategy.pinRange(fx.ids[2]!, fx.ids[3]!, { name: 'fork-pin' });
    fx.strategy.enqueueMergeForStress(2, ['fork-queued-source']);
    fx.strategy.appendChunkRecordForStress({
      id: 'c-9999', sourceIds: [fx.ids[13]!], compressed: false,
    });
    const forkCtx = managerContext(fx.manager);
    await fx.strategy.run({
      ...fx.target,
      index: 10_001,
      messages: [forkCtx.messageStore.get(fx.ids[12]!)!, forkCtx.messageStore.get(fx.ids[13]!)!],
      compressed: false,
    }, forkCtx);

    const stateIds = [
      'summaries', 'chunks', 'counter', 'mergeQueue', 'pins',
      'compression-refusal-quarantine-events',
    ];
    const snapshot = (): Record<string, unknown> => Object.fromEntries(stateIds.map((suffix) => [
      suffix,
      structuredClone(store.getStateJson(`default/autobio:${suffix}`)),
    ]));
    const derived = (strategy: ProbeStrategy) => ({
      summaries: strategy.summariesView(),
      chunks: strategy.chunksView().map((chunk) => ({
        recordId: chunk.recordId,
        sourceIds: chunk.messages.map((message) => message.id),
        compressed: chunk.compressed,
        summaryId: chunk.summaryId,
      })),
      queue: strategy.mergeQueueView(),
      pins: strategy.pinsView(),
      quarantine: strategy.quarantineKeysView(),
    });

    const emptyDerived = {
      summaries: [], chunks: [], queue: [], pins: [], quarantine: [],
    };
    const assertStaleEntrypointsFailClosed = async (
      expectedState: Record<string, unknown>,
    ) => {
      assert.deepEqual(derived(fx.strategy), emptyDerived, 'stale mirrors are cleared');
      await assert.rejects(
        fx.manager.tick(),
        /requires successful strategy initialization/,
      );
      const currentCtx = managerContext(fx.manager);
      await assert.rejects(
        fx.strategy.onNewMessage(currentCtx.messageStore.get(fx.ids[0]!)!, currentCtx),
        /requires reinitialization for the current branch generation/,
      );
      await assert.rejects(
        fx.manager.compile({ maxTokens: 100_000, reserveForResponse: 200 }),
        /requires successful strategy initialization/,
      );
      assert.deepEqual(snapshot(), expectedState, 'stale entrypoints write no durable state');
      assert.deepEqual(derived(fx.strategy), emptyDerived, 'stale entrypoints rebuild no mirrors');
    };

    // Stabilize each branch once before recording its expected durable and
    // derived state. Subsequent changes are therefore evidence of the race,
    // not ordinary migration/rebuild work.
    await fx.manager.switchBranch(main);
    const mainState = snapshot();
    const mainDerived = structuredClone(derived(fx.strategy));
    await fx.manager.switchBranch(fork);
    const forkState = snapshot();
    const forkDerived = structuredClone(derived(fx.strategy));

    const other = new ProbeStrategy({
      compressionModel: MODEL,
      targetChunkTokens: 100,
      recentWindowTokens: 0,
      headWindowTokens: 0,
      minChunkCharsForLLM: 0,
      mergeThreshold: 99,
      compressionRefusalCurveFallbacks: 0,
    });
    const otherManager = await ContextManager.open({
      store, strategy: other, membrane: mock.membrane,
    });

    const gateNextAlertDelivery = (strategy: ProbeStrategy) => {
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { entered = resolve; });
      const target = strategy as unknown as {
        deliverPendingCompressionQuarantineAlerts: (source: unknown) => Promise<void>;
      };
      const original = target.deliverPendingCompressionQuarantineAlerts.bind(strategy);
      target.deliverPendingCompressionQuarantineAlerts = async (source: unknown) => {
        entered();
        await gate;
        await original(source);
      };
      return { release, started };
    };

    // Stale main initializer must not install or persist over fork.
    let gated = gateNextAlertDelivery(fx.strategy);
    const staleMain = fx.manager.switchBranch(main);
    await gated.started;
    await otherManager.switchBranch(fork);
    gated.release();
    await assert.rejects(staleMain, /Branch changed during strategy initialization/);
    assert.deepEqual(snapshot(), forkState);
    assert.deepEqual(derived(other), forkDerived);
    await assertStaleEntrypointsFailClosed(forkState);

    // Reverse the race: stale fork initializer must not touch main.
    gated = gateNextAlertDelivery(fx.strategy);
    const staleFork = fx.manager.switchBranch(fork);
    await gated.started;
    await otherManager.switchBranch(main);
    gated.release();
    await assert.rejects(staleFork, /Branch changed during strategy initialization/);
    assert.deepEqual(snapshot(), mainState);
    assert.deepEqual(derived(other), mainDerived);
    await assertStaleEntrypointsFailClosed(mainState);

    // Branch name equality is insufficient: an away-and-back round trip while
    // initialization is gated must invalidate the requested generation too.
    gated = gateNextAlertDelivery(fx.strategy);
    const staleRoundTrip = fx.manager.switchBranch(main);
    await gated.started;
    await otherManager.switchBranch(fork);
    await otherManager.switchBranch(main);
    gated.release();
    await assert.rejects(staleRoundTrip, /Branch changed during strategy initialization/);
    assert.equal(fx.manager.currentBranch().name, main);
    assert.deepEqual(snapshot(), mainState);
    assert.deepEqual(derived(other), mainDerived);
    await assertStaleEntrypointsFailClosed(mainState);

    otherManager.close();
    fx.manager.close();
  });

  it('replays a durable pending alert with the same key after the crash gap', async () => {
    const mock = scriptedMembrane(['refusal']);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const events = quarantineEvents(fx.manager);
    const pending = events.find((event) => event.kind === 'alert_pending')!;
    const key = String(pending.key);
    const main = fx.manager.currentBranch().name;
    const crashBranch = fx.manager.getStore().createBranchAt(
      'alert-crash-gap', main, Number(pending.sequence),
    ).name;

    await fx.manager.switchBranch(crashBranch);
    const replayed = quarantineEvents(fx.manager);
    const sent = replayed.filter(
      (event) => event.kind === 'alert_sent' && event.alertKey === key,
    );
    assert.equal(sent.length, 1, 'initialization retries the pending keyed alert attempt');
    fx.manager.close();
  });
});

describe('prepared recall expansions', () => {
  after(cleanup);
  it('retains expansion eligibility and prices/hashes the prepared requests for parent and child data URLs', async () => {
    for (const location of ['parent', 'child']) {
      const mock = flexibleMembrane([
        { stop: 'refusal', omitUsage: true }, { stop: 'refusal', omitUsage: true }, { stop: 'refusal', omitUsage: true },
      ]);
      const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 2 });
      const payload = 'U'.repeat(20000);
      const entry = location === 'parent' ? fx.parents[1] : fx.children[2];
      // Two data URLs a JSON escape separates: one preparation must replace both,
      // or the hash recorded for a request differs from the request sent.
      entry.content = 'authored data:image/png;base64,' + payload + '\\ndata:image/png;base64,' + payload;
      fx.strategy.flushSummaries();
      const storedBefore = JSON.stringify(fx.manager.getStore().getStateJson('default/autobio:summaries'));
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.equal(mock.calls.length, 3);
      assert.ok(recallIds(mock.calls[1].request).includes('L1-102'), 'newest parent remains expandable');
      for (const call of mock.calls) assert.ok(!JSON.stringify(call.request).includes(payload));
      const expectedCall = location === 'parent' ? mock.calls[0] : mock.calls[1];
      assert.ok(JSON.stringify(expectedCall.request).includes('omitted from compression prompt'));
      const record = quarantineEvents(fx.manager).map(e => e.record).find(Boolean) as {
        canonicalRequestHash: string; canonicalRequestBoundTokens: number;
        plan: Array<{ requestHash: string; deterministicInputBoundTokens: number }>;
      };
      const hash = (r: NormalizedRequest) => createHash('sha256').update(JSON.stringify(r)).digest('hex');
      assert.equal(record.canonicalRequestHash, hash(mock.calls[0].request));
      assert.equal(record.canonicalRequestBoundTokens, fx.strategy.inputBound(mock.calls[0].request));
      for (const call of mock.calls.slice(1)) {
        const planned = record.plan.find(p => p.requestHash === hash(call.request));
        assert.ok(planned, 'family plan hashes the actual prepared candidate');
        assert.equal(planned.deterministicInputBoundTokens, fx.strategy.inputBound(call.request));
      }
      assert.equal(JSON.stringify(fx.manager.getStore().getStateJson('default/autobio:summaries')), storedBefore);
      fx.manager.close();
    }
  });
});

describe('prepared recall expansions: what is logged', () => {
  after(cleanup);
  it('logs a recall expansion\'s replacements when it is sent, not when it is enumerated', async () => {
    // One fallback: the newer parent's expansion is sent, the older one's
    // is enumerated and never sent.
    for (const location of ['parent', 'child'] as const) {
      const mock = flexibleMembrane([{ stop: 'refusal', omitUsage: true }, { stop: 'refusal', omitUsage: true }]);
      const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 1 });
      const entry = location === 'parent' ? fx.parents[1] : fx.children[2];
      entry.content = 'authored data:image/png;base64,' + 'U'.repeat(20000);
      fx.strategy.flushSummaries();
      const logs: string[] = [];
      const original = console.error;
      console.error = (...parts: unknown[]) => { logs.push(parts.map(String).join(' ')); };
      try {
        await fx.strategy.run(fx.target, managerContext(fx.manager));
      } finally { console.error = original; }
      assert.equal(mock.calls.length, 2, 'the canonical request and one recall expansion');
      const sentWithMarker = mock.calls.filter((call) => JSON.stringify(call.request).includes('omitted from compression prompt'));
      const lines = logs.filter((line) => line.includes('serialized data URL(s) with markers'));
      assert.equal(sentWithMarker.length, 1, `${location}: one sent request carried the data URL`);
      assert.equal(lines.length, 1, `${location}: one line, for the request that was sent`);
      // The request's label ends the line's fields, before the namespace it was logged for (#239).
      assert.equal(lines[0]!.endsWith('[canonical] ns=default'), location === 'parent', `${location}: ${lines[0]}`);
      fx.manager.close();
    }
  });
});

describe('prepared requests are logged when they are sent', () => {
  after(cleanup);
  it('logs the prepared source-only request only if it is sent', async () => {
    const payload = 'V'.repeat(20000);
    for (const [stops, sent] of [[['end_turn'], false], [['refusal', 'end_turn'], true]] as const) {
      const mock = scriptedMembrane([...stops]);
      const fx = await fixture(mock.membrane, {
        compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true,
      });
      fx.target.messages = fx.target.messages.map((m, i) => i ? m : {
        ...m, content: [text('data:image/png;base64,' + payload)],
      });
      const logs: string[] = [];
      const original = console.error;
      console.error = (...parts: unknown[]) => { logs.push(parts.map(String).join(' ')); };
      try {
        await fx.strategy.run(fx.target, managerContext(fx.manager));
      } finally { console.error = original; }
      assert.equal(mock.calls.length, sent ? 2 : 1);
      const lines = logs.filter((line) => line.includes('serialized data URL(s) with markers'));
      assert.deepEqual(lines.map((line) => line.slice(line.lastIndexOf('['))), sent ? ['[canonical] ns=default', '[source-only-final] ns=default'] : ['[canonical] ns=default']);
      fx.manager.close();
    }
  });

  it('logs nothing again for the retries an attempt makes from a sent request (R2-5)', async () => {
    const payload = 'V'.repeat(20000);
    const toolUse: AttemptHandler = {
      raw: {
        stopReason: 'tool_use',
        content: [{ type: 'tool_use', id: 'tu-1', name: 'think', input: { content: 'draft…' } }],
        usage: { inputTokens: 100, outputTokens: 50 },
      },
    };
    // Typed as membrane types a 400: an untyped error is transient, which
    // interrupts the ladder instead of taking the carrier fallback.
    const carrierRejection = Object.assign(
      new Error('invalid_request_error: thinking blocks in this position cannot be modified'),
      { type: 'invalid_request', httpStatus: 400, retryable: false },
    );
    const cases: Array<[string, AttemptHandler[], boolean]> = [
      ['no-tools and tools-less', [toolUse, toolUse, { stop: 'end_turn', text: 'prose after the tools-less retry' }], false],
      ['carrier-stripped', [{ error: carrierRejection }, { stop: 'end_turn', text: 'prose after the carrier-stripped retry' }], true],
    ];
    for (const [name, handlers, carriers] of cases) {
      const mock = flexibleMembrane(handlers);
      const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
      if (carriers) {
        for (const entry of fx.strategy.summariesView()) entry.responseContent = carrierBlocks(entry.id, entry.content);
        fx.strategy.flushSummaries();
      }
      fx.target.messages = fx.target.messages.map((m, i) => i ? m : {
        ...m, content: [text('data:image/png;base64,' + payload)],
      });
      const logs: string[] = [];
      const original = console.error;
      console.error = (...parts: unknown[]) => { logs.push(parts.map(String).join(' ')); };
      try {
        await fx.strategy.run(fx.target, managerContext(fx.manager));
      } finally { console.error = original; }
      assert.equal(mock.calls.length, handlers.length, `${name}: every retry was sent`);
      assert.ok(mock.calls.every((call) => !JSON.stringify(call.request).includes(payload)), `${name}: each send carries the marker`);
      assert.equal(fx.target.compressed, true, `${name}: the last retry's answer is the L1`);
      if (carriers) {
        assert.ok(logs.some((line) => line.includes('transport rejected reasoning carriers')), 'the carrier fallback ran');
        assert.ok(JSON.stringify(mock.calls[0]!.request).includes('private-'), 'the first send carried reasoning');
        assert.ok(!JSON.stringify(mock.calls[1]!.request).includes('private-'), 'the retry was stripped of it');
      }
      const lines = logs.filter((line) => line.includes('serialized data URL(s) with markers'));
      assert.deepEqual(lines.map((line) => line.slice(line.lastIndexOf('['))), ['[canonical] ns=default'], `${name}: ${JSON.stringify(lines)}`);
      fx.manager.close();
    }
  });
});

describe('prepared source-only identity', () => {
  after(cleanup);
  it('records the source-only hash from the prepared dispatched request', async () => {
    const mock = scriptedMembrane(['refusal', 'refusal']);
    const fx = await fixture(mock.membrane, {
      compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true,
    });
    const payload = 'V'.repeat(20000);
    fx.target.messages = fx.target.messages.map((m, i) => i ? m : {
      ...m, content: [text('data:image/png;base64,' + payload)],
    });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 2);
    assert.ok(!JSON.stringify(mock.calls[1].request).includes(payload));
    const record = quarantineEvents(fx.manager).map(e => e.record).find(Boolean) as {
      normalizedConfig: { sourceOnlyFallbackRequestHash: string };
    };
    const actualHash = createHash('sha256').update(JSON.stringify(mock.calls[1].request)).digest('hex');
    assert.equal(record.normalizedConfig.sourceOnlyFallbackRequestHash, actualHash);
    fx.manager.close();
  });
});

describe('tool-prose hoist admission', () => {
  after(cleanup);

  const PROSE = {
    compressionToolProseFallback: { intoTool: 'journal', field: 'content', minChars: 100, fromTools: ['skip_reply'] },
  };

  /** The chunk becomes one skip_reply round whose long reason a hoist moves into journal. */
  function hoistableChunk(fx: Fixture): void {
    fx.manager.setToolDefinitions(['journal', 'skip_reply'].map(name => ({
      name, description: name, inputSchema: { type: 'object' },
    })));
    fx.target.messages = fx.target.messages.map((m, i) => ({
      ...m, participant: i ? 'User' : 'Claude',
      content: i ? [{ type: 'tool_result', toolUseId: 't', content: '{"skipped":true}' } as ContentBlock]
        : [{ type: 'tool_use', id: 't', name: 'skip_reply', input: { reason: 'a private note '.repeat(40) } } as ContentBlock],
    }));
  }

  /** Whether a request carries a hoisted call: a journal call in its messages (the tools declare journal anyway). */
  const hoisted = (request: NormalizedRequest) => request.messages.some((m) => m.content.some(
    (block) => block.type === 'tool_use' && (block as { name: string }).name === 'journal',
  ));

  function exhaustedOutcomes(fx: Fixture): Array<{ curveLabel: string; outcome: string; admittedTokens?: number; budgetTokens?: number }> {
    const exhausted = quarantineEvents(fx.manager).find(e => e.kind === 'exhausted') as {
      outcomes: Array<{ curveLabel: string; outcome: string; admittedTokens?: number; budgetTokens?: number }>;
    };
    return exhausted.outcomes;
  }

  it("admits the canonical's hoist on the canonical's count plus what the hoist adds, and records one over the budget without sending it", async () => {
    const counted = 50_000;
    // Room for it: the hoist is sent.
    const open = flexibleMembrane([{ stop: 'refusal', inputTokens: counted }, { stop: 'refusal' }]);
    const roomy = await fixture(open.membrane, { compressionRefusalCurveFallbacks: 0, compressionContextBudgetTokens: 1_000_000, ...PROSE });
    hoistableChunk(roomy);
    await roomy.strategy.run(roomy.target, managerContext(roomy.manager));
    assert.equal(open.calls.length, 2);
    assert.ok(!hoisted(open.calls[0]!.request) && hoisted(open.calls[1]!.request), 'the second call is the hoist');
    const reserve = open.calls[0]!.request.config.maxTokens;
    const added = roomy.strategy.inputBound(open.calls[1]!.request) - roomy.strategy.inputBound(open.calls[0]!.request);
    assert.ok(added >= 256, `the hoist adds two messages and their bytes (${added})`);
    roomy.manager.close();

    // A budget the canonical fits with one token to spare: what the hoist adds
    // takes it over, so it's recorded and not sent.
    const budget = counted + reserve + 1;
    const tight = flexibleMembrane([{ stop: 'refusal', inputTokens: counted }, { stop: 'refusal' }]);
    const fx = await fixture(tight.membrane, { compressionRefusalCurveFallbacks: 0, compressionContextBudgetTokens: budget, ...PROSE });
    hoistableChunk(fx);
    const logPath = `${freshPath()}-trace.jsonl`;
    paths.push(logPath);
    const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = logPath;
    try {
      await fx.strategy.run(fx.target, managerContext(fx.manager));
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
    }
    assert.equal(tight.calls.length, 1, 'only the canonical is sent');
    const expected = { outcome: 'admission_rejected', admittedTokens: counted + added + reserve, budgetTokens: budget };
    const rejected = exhaustedOutcomes(fx).find(o => o.curveLabel === 'tool-prose-hoist');
    assert.deepEqual(
      { outcome: rejected?.outcome, admittedTokens: rejected?.admittedTokens, budgetTokens: rejected?.budgetTokens },
      expected,
    );
    // Its attempt trace records the same, as a rejected variant's does.
    const traces = readFileSync(logPath, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as { event?: string; metadata?: Record<string, unknown> })
      .filter((entry) => entry.event === 'compression:attempt' && entry.metadata?.curveLabel === 'tool-prose-hoist');
    assert.equal(traces.length, 1);
    const trace = traces[0]!.metadata!;
    assert.deepEqual(
      { outcome: trace.outcome, admittedTokens: trace.admittedTokens, budgetTokens: trace.budgetTokens, latencyMs: trace.latencyMs, persisted: trace.persisted },
      { ...expected, latencyMs: 0, persisted: false },
    );
    fx.manager.close();
  });

  it("prices what a hoist adds from the fields both requests send, so a raw replay form the edit releases isn't credited against it", async () => {
    const counted = 50_000;
    /** The same chunk, its call and result carrying the raw XML the XML formatter replays in their place. */
    function withRawXml(fx: Fixture): void {
      hoistableChunk(fx);
      const reason = 'a private note '.repeat(40);
      const xmlCall = `<function_calls>\n<invoke name="skip_reply">\n<parameter name="reason">${reason}</parameter>\n</invoke>\n</function_calls>`;
      const xmlResult = '<function_results>\n<result>\n<tool_use_id>t</tool_use_id>\n<output>{"skipped":true}</output>\n</result>\n</function_results>';
      fx.target.messages = fx.target.messages.map((m, i) => ({
        ...m, content: m.content.map((b) => ({ ...b, rawXml: i ? xmlResult : xmlCall }) as ContentBlock),
      }));
    }
    const stripped = (r: NormalizedRequest) => ({ ...r, messages: r.messages.map((m) => ({ ...m, content: m.content.map((b) => {
      const c = { ...b } as Record<string, unknown>; delete c.rawXml; delete c.rawItem; return c as unknown as ContentBlock;
    }) })) }) as NormalizedRequest;
    // Room for it: the hoist is sent, and its edit released the call's raw form.
    const open = flexibleMembrane([{ stop: 'refusal', inputTokens: counted }, { stop: 'refusal' }]);
    const roomy = await fixture(open.membrane, { compressionRefusalCurveFallbacks: 0, compressionContextBudgetTokens: 1_000_000, ...PROSE });
    withRawXml(roomy);
    await roomy.strategy.run(roomy.target, managerContext(roomy.manager));
    assert.equal(open.calls.length, 2);
    const [base, hoist] = [open.calls[0]!.request, open.calls[1]!.request];
    const reserve = base.config.maxTokens;
    assert.ok(roomy.strategy.inputBound(hoist) < roomy.strategy.inputBound(base), "the complete bound falls: the released raw form's copy is gone");
    const added = roomy.strategy.inputBound(stripped(hoist)) - roomy.strategy.inputBound(stripped(base));
    assert.ok(added >= 256, `what the fields add (${added})`);
    roomy.manager.close();

    // A budget the hoist misses by what its fields add, though the complete
    // bounds' difference would let it through.
    const budget = counted + reserve + Math.floor(added / 2);
    const tight = flexibleMembrane([{ stop: 'refusal', inputTokens: counted }, { stop: 'refusal' }]);
    const fx = await fixture(tight.membrane, { compressionRefusalCurveFallbacks: 0, compressionContextBudgetTokens: budget, ...PROSE });
    withRawXml(fx);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(tight.calls.length, 1, 'only the canonical is sent');
    const rejected = exhaustedOutcomes(fx).find(o => o.curveLabel === 'tool-prose-hoist');
    assert.deepEqual(
      { outcome: rejected?.outcome, admittedTokens: rejected?.admittedTokens, budgetTokens: rejected?.budgetTokens },
      { outcome: 'admission_rejected', admittedTokens: counted + added + reserve, budgetTokens: budget },
    );
    fx.manager.close();
  });

  it("admits the canonical's hoist on its own bound when the canonical's response carries no usage", async () => {
    // Room for it: the hoist is sent.
    const open = flexibleMembrane([{ stop: 'refusal', omitUsage: true }, { stop: 'refusal' }]);
    const roomy = await fixture(open.membrane, { compressionRefusalCurveFallbacks: 0, compressionContextBudgetTokens: 1_000_000, ...PROSE });
    hoistableChunk(roomy);
    await roomy.strategy.run(roomy.target, managerContext(roomy.manager));
    assert.equal(open.calls.length, 2);
    assert.ok(hoisted(open.calls[1]!.request), 'the second call is the hoist');
    const reserve = open.calls[0]!.request.config.maxTokens;
    const bound = roomy.strategy.inputBound(open.calls[1]!.request);
    roomy.manager.close();

    // A budget the hoist's own bound misses by one token. Read as a count of
    // 0, the missing usage would admit it on what it adds alone.
    const budget = bound + reserve - 1;
    const tight = flexibleMembrane([{ stop: 'refusal', omitUsage: true }, { stop: 'refusal' }]);
    const fx = await fixture(tight.membrane, { compressionRefusalCurveFallbacks: 0, compressionContextBudgetTokens: budget, ...PROSE });
    hoistableChunk(fx);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(tight.calls.length, 1, 'only the canonical is sent');
    const rejected = exhaustedOutcomes(fx).find(o => o.curveLabel === 'tool-prose-hoist');
    assert.deepEqual(
      { outcome: rejected?.outcome, admittedTokens: rejected?.admittedTokens, budgetTokens: rejected?.budgetTokens },
      { outcome: 'admission_rejected', admittedTokens: bound + reserve, budgetTokens: budget },
    );
    fx.manager.close();
  });

  it("admits the canonical's hoist on its own bound when the provider counted only the canonical's carrier-stripped copy", async () => {
    // Typed as membrane types a 400: an untyped error is transient, which
    // interrupts the ladder instead of taking the carrier fallback.
    const carrierRejection = Object.assign(
      new Error('invalid_request_error: thinking blocks in this position cannot be modified'),
      { type: 'invalid_request', httpStatus: 400, retryable: false },
    );
    const withCarriers = (fx: Fixture) => {
      for (const entry of fx.strategy.summariesView()) entry.responseContent = carrierBlocks(entry.id, entry.content);
      fx.strategy.flushSummaries();
    };
    // The carrier fallback says so on stderr, every time.
    const quietly = async (run: () => Promise<unknown>) => {
      const original = console.error;
      console.error = () => {};
      try { await run(); } finally { console.error = original; }
    };
    const counted = 1_000;
    // Room for it: the canonical goes as its stripped copy, then the hoist,
    // built from the canonical with its carriers and first sent with them.
    const open = flexibleMembrane([{ error: carrierRejection }, { stop: 'refusal', inputTokens: counted }, { error: carrierRejection }, { stop: 'refusal' }]);
    const roomy = await fixture(open.membrane, { compressionRefusalCurveFallbacks: 0, compressionContextBudgetTokens: 1_000_000, ...PROSE });
    withCarriers(roomy);
    hoistableChunk(roomy);
    await quietly(() => roomy.strategy.run(roomy.target, managerContext(roomy.manager)));
    assert.equal(open.calls.length, 4, 'the canonical, its stripped copy, the hoist and its stripped copy');
    assert.ok(JSON.stringify(open.calls[0]!.request).includes('private-'), 'the canonical carried reasoning');
    assert.ok(hoisted(open.calls[2]!.request) && JSON.stringify(open.calls[2]!.request).includes('private-'), 'so did the hoist, first');
    const reserve = open.calls[0]!.request.config.maxTokens;
    const bound = roomy.strategy.inputBound(open.calls[2]!.request);
    assert.ok(roomy.strategy.inputBound(open.calls[0]!.request) > counted + 1, 'the stripped count is below what the canonical sends');
    roomy.manager.close();

    // A budget the hoist's own bound misses by one token. Priced on the
    // stripped copy's count, it would fit.
    const budget = bound + reserve - 1;
    const tight = flexibleMembrane([{ error: carrierRejection }, { stop: 'refusal', inputTokens: counted }]);
    const fx = await fixture(tight.membrane, { compressionRefusalCurveFallbacks: 0, compressionContextBudgetTokens: budget, ...PROSE });
    withCarriers(fx);
    hoistableChunk(fx);
    await quietly(() => fx.strategy.run(fx.target, managerContext(fx.manager)));
    assert.equal(tight.calls.length, 2, 'only the canonical and its stripped copy are sent');
    const rejected = exhaustedOutcomes(fx).find(o => o.curveLabel === 'tool-prose-hoist');
    assert.deepEqual(
      { outcome: rejected?.outcome, admittedTokens: rejected?.admittedTokens, budgetTokens: rejected?.budgetTokens },
      { outcome: 'admission_rejected', admittedTokens: bound + reserve, budgetTokens: budget },
    );
    fx.manager.close();
  });

  it("plans the recall-curve variants on their own bound when the provider counted only the canonical's carrier-stripped copy", async () => {
    // Typed as membrane types a 400: an untyped error is transient, which
    // interrupts the ladder instead of taking the carrier fallback.
    const carrierRejection = Object.assign(
      new Error('invalid_request_error: thinking blocks in this position cannot be modified'),
      { type: 'invalid_request', httpStatus: 400, retryable: false },
    );
    const withCarriers = (fx: Fixture) => {
      for (const entry of fx.strategy.summariesView()) entry.responseContent = carrierBlocks(entry.id, entry.content);
      fx.strategy.flushSummaries();
    };
    const quietly = async (run: () => Promise<unknown>) => {
      const original = console.error;
      console.error = () => {};
      try { await run(); } finally { console.error = original; }
    };
    const counted = 1_000;
    // Room for one variant: the canonical goes as its stripped copy, then the
    // variant, built from the canonical with its carriers and first sent with them.
    const open = flexibleMembrane([
      { error: carrierRejection }, { stop: 'refusal', inputTokens: counted },
      { error: carrierRejection }, { stop: 'end_turn', text: 'the variant, sent as its stripped copy' },
    ]);
    const roomy = await fixture(open.membrane, { compressionRefusalCurveFallbacks: 1, compressionContextBudgetTokens: 1_000_000 });
    withCarriers(roomy);
    await quietly(() => roomy.strategy.run(roomy.target, managerContext(roomy.manager)));
    assert.equal(open.calls.length, 4, 'the canonical, its stripped copy, the variant and its stripped copy');
    assert.ok(JSON.stringify(open.calls[2]!.request).includes('private-'), 'the variant carried reasoning, first');
    assert.notEqual(JSON.stringify(open.calls[2]!.request), JSON.stringify(open.calls[0]!.request), 'the third call is a variant');
    const reserve = open.calls[2]!.request.config.maxTokens;
    const bound = roomy.strategy.inputBound(open.calls[2]!.request);
    assert.ok(roomy.strategy.inputBound(open.calls[0]!.request) > counted + 1, 'the stripped count is below what the canonical sends');
    roomy.manager.close();

    // A budget the variant's own bound misses by one token. Planned on the
    // stripped copy's count, it would fit.
    const budget = bound + reserve - 1;
    const tight = flexibleMembrane([{ error: carrierRejection }, { stop: 'refusal', inputTokens: counted }]);
    const fx = await fixture(tight.membrane, { compressionRefusalCurveFallbacks: 1, compressionContextBudgetTokens: budget });
    withCarriers(fx);
    await quietly(() => fx.strategy.run(fx.target, managerContext(fx.manager)));
    assert.equal(tight.calls.length, 2, 'only the canonical and its stripped copy are sent');
    const record = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted')!
      .record as Record<string, unknown>;
    assert.equal(record.canonicalProviderInputTokens, undefined);
    // A rejected variant spends no attempt, so the plan goes on to the next.
    const plan = record.plan as Array<Record<string, unknown>>;
    assert.ok(plan.length >= 1);
    assert.ok(plan.every((item) => item.accountingSource === 'complete_normalized_request_bound' && item.disposition === 'admission_rejected'));
    assert.deepEqual(
      { admittedTokens: plan[0]!.admittedTokens, budgetTokens: plan[0]!.budgetTokens },
      { admittedTokens: bound + reserve, budgetTokens: budget },
    );
    fx.manager.close();
  });

  it("prices a variant's added recall answers as their route sends them: a redacted_thinking block by its reasoning item alone, whose summary only the item holds", async () => {
    const counted = 10_000;
    // Only L2-201's children carry the item, so the variant that swaps
    // L2-201's pair for theirs adds two of them, and L2-200's adds none.
    const withItems = (fx: Fixture) => {
      for (const entry of fx.strategy.summariesView()) {
        if (entry.id !== 'L1-102' && entry.id !== 'L1-103') continue;
        // Both Responses routes send the item alone in the block's place,
        // its summary and its encrypted content; the block's own data
        // doesn't go out beside it.
        const encrypted = 'E'.repeat(4_000);
        entry.responseContent = [{
          type: 'redacted_thinking', data: encrypted,
          rawItem: { type: 'reasoning', id: `rs_${entry.id}`, summary: [{ type: 'summary_text', text: 'S'.repeat(4_000) }], encrypted_content: encrypted },
        } as unknown as ContentBlock, { type: 'text', text: entry.content }];
      }
      fx.strategy.flushSummaries();
    };
    const open = flexibleMembrane([{ stop: 'refusal', inputTokens: counted }, { stop: 'end_turn', text: 'the variant' }]);
    const roomy = await fixture(open.membrane, { compressionRefusalCurveFallbacks: 1, compressionContextBudgetTokens: 1_000_000 });
    withItems(roomy);
    await roomy.strategy.run(roomy.target, managerContext(roomy.manager));
    assert.equal(open.calls.length, 2, 'the canonical, then the first variant');
    assert.ok(JSON.stringify(open.calls[1]!.request).includes('S'.repeat(100)), "the first variant is L2-201's, carrying the items");
    const reserve = open.calls[1]!.request.config.maxTokens;
    roomy.manager.close();

    // A budget the two items overrun (16,000 and more), though the blocks'
    // fields alone (8,000 and more) fit.
    const budget = counted + reserve + 12_000;
    const tight = flexibleMembrane([{ stop: 'refusal', inputTokens: counted }, { stop: 'refusal' }]);
    const fx = await fixture(tight.membrane, { compressionRefusalCurveFallbacks: 1, compressionContextBudgetTokens: budget });
    withItems(fx);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    // L2-201's variant is rejected and spends no attempt, so L2-200's goes.
    assert.equal(tight.calls.length, 2);
    assert.equal(JSON.stringify(tight.calls[1]!.request).includes('S'.repeat(100)), false, "L2-201's variant isn't sent");
    const record = quarantineEvents(fx.manager).find((event) => event.kind === 'exhausted')!.record as Record<string, unknown>;
    const rejected = (record.plan as Array<Record<string, unknown>>).find((item) => item.curveLabel === 'expand:L2-201')!;
    assert.equal(rejected.accountingSource, 'canonical_provider_usage_plus_expansion');
    assert.equal(rejected.disposition, 'admission_rejected');
    // The items, not the whole blocks, whose data adds 8,000 more.
    const delta = rejected.expansionDeltaTokens as number;
    assert.ok(delta >= 16_000 && delta < 24_000, `the two items are priced, not the whole blocks (${delta})`);
    fx.manager.close();
  });

  it("admits the source-only hoist on source-only-final's own count, not the canonical's", async () => {
    const budget = 200_000;
    // The canonical over the budget, as a model with a larger context accepts it.
    const canonical = { stop: 'refusal' as const, inputTokens: budget };
    const open = flexibleMembrane([canonical, { stop: 'refusal', inputTokens: 1_000 }, { stop: 'refusal' }]);
    const roomy = await fixture(open.membrane, {
      compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true, compressionContextBudgetTokens: budget, ...PROSE,
    });
    hoistableChunk(roomy);
    await roomy.strategy.run(roomy.target, managerContext(roomy.manager));
    assert.equal(open.calls.length, 3, 'the canonical, source-only-final and its hoist');
    assert.ok(!hoisted(open.calls[1]!.request) && hoisted(open.calls[2]!.request));
    const outcomes = exhaustedOutcomes(roomy);
    assert.equal(outcomes.find(o => o.curveLabel === 'tool-prose-hoist')?.outcome, 'admission_rejected', "the canonical's hoist is over the budget");
    assert.equal(outcomes.find(o => o.curveLabel === 'source-only-tool-prose-hoist')?.outcome, 'refusal', 'the source-only hoist was sent');
    const reserve = open.calls[1]!.request.config.maxTokens;
    const added = roomy.strategy.inputBound(open.calls[2]!.request) - roomy.strategy.inputBound(open.calls[1]!.request);
    roomy.manager.close();

    // Source-only-final's count with one token to spare: its hoist's own
    // addition takes it over, where the request's bound alone would admit it.
    const counted = budget - reserve - 1;
    assert.ok(roomy.strategy.inputBound(open.calls[2]!.request) + reserve <= budget, 'its bound alone fits');
    const tight = flexibleMembrane([canonical, { stop: 'refusal', inputTokens: counted }, { stop: 'refusal' }]);
    const fx = await fixture(tight.membrane, {
      compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true, compressionContextBudgetTokens: budget, ...PROSE,
    });
    hoistableChunk(fx);
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(tight.calls.length, 2, 'the canonical and source-only-final');
    const rejected = exhaustedOutcomes(fx).find(o => o.curveLabel === 'source-only-tool-prose-hoist');
    assert.deepEqual(
      { outcome: rejected?.outcome, admittedTokens: rejected?.admittedTokens, budgetTokens: rejected?.budgetTokens },
      { outcome: 'admission_rejected', admittedTokens: counted + added + reserve, budgetTokens: budget },
    );
    fx.manager.close();
  });
  describe('admission log decomposition', () => {
    type Admission = {
      baseCurveLabel: string; accountingSource: string; baseProviderInputTokens: number | null;
      expansionDeltaTokens: number; boundedInputTokens: number; outputReserveTokens: number;
      admittedTokens: number; budgetTokens: number; disposition: string;
    };
    type Log = { event?: string; metadata?: Record<string, unknown> & { admission?: Admission } };
    const kinds = ['expansion', 'canonical-hoist', 'source-hoist'] as const;
    type Kind = typeof kinds[number];
    const label = (kind: Kind) => kind === 'expansion' ? 'expand:L2-201'
      : kind === 'canonical-hoist' ? 'tool-prose-hoist' : 'source-only-tool-prose-hoist';
    const baseLabel = (kind: Kind) => kind === 'source-hoist' ? 'source-only-final' : 'canonical';
    const options = (kind: Kind, budget: number) => ({
      compressionContextBudgetTokens: budget,
      compressionRefusalCurveFallbacks: kind === 'expansion' ? 1 : 0,
      compressionSourceOnlyFallback: kind === 'source-hoist',
      ...(kind === 'expansion' ? {} : PROSE),
    });

    async function capture(fx: Fixture, work = () => fx.strategy.run(fx.target, managerContext(fx.manager))): Promise<Log[]> {
      const path = `${freshPath()}-admission.jsonl`;
      paths.push(path);
      const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      process.env.CONTEXT_MANAGER_COMPRESSION_LOG = path;
      try {
        await work();
      } finally {
        if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
      }
      return readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Log);
    }

    function countChunkKeys(fx: Fixture): () => number {
      const seam = fx.strategy as unknown as { chunkKey(chunk: unknown): string };
      const chunkKey = seam.chunkKey;
      let calls = 0;
      seam.chunkKey = function (chunk) { calls++; return chunkKey.call(this, chunk); };
      return () => calls;
    }

    type FailureRun = { chunkKey: string; run: { key: string; domain: string; failures: number; atLanded: number } };
    const failureRuns = (fx: Fixture) => (fx.strategy as unknown as {
      compressionFailureRuns: Map<string, FailureRun>;
    }).compressionFailureRuns;
    const failureSnapshot = (fx: Fixture) => [...failureRuns(fx)].map(([subject, entry]) => ({
      subject, ...entry, run: { ...entry.run, domain: entry.run.domain.split('\u0000').slice(1).join('\u0000') },
    }));
    const admissionDecisionChecks = new WeakMap<Fixture, () => number>();
    async function seedFailureRun(fx: Fixture, membrane: ReturnType<typeof flexibleMembrane>['membrane'], kind?: Kind) {
      const seam = membrane as unknown as { complete(request: NormalizedRequest): Promise<unknown> };
      const complete = seam.complete;
      const outage = Object.assign(new Error('seed provider failure'), { type: 'server_error' });
      seam.complete = async () => { throw outage; };
      try {
        await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), error => error === outage);
        assert.equal(failureRuns(fx).size, 1);
        for (const [subject, entry] of failureRuns(fx)) {
          entry.run.failures = 3;
          // Keep an open gated-rung history through the canonical answer.
          if (kind) entry.run.key = createHash('sha256').update(JSON.stringify({
            runSubject: subject, curveLabel: label(kind), stripped: false,
          })).digest('hex');
        }
      } finally { seam.complete = complete; }
      if (kind) {
        const strategy = fx.strategy as unknown as {
          compressionAdmission(...args: unknown[]): { disposition: string };
          compressionResponseStopReason(...args: unknown[]): unknown;
          prepareCompressionCandidate(request: NormalizedRequest, curveLabel: string): NormalizedRequest;
        };
        const prepare = strategy.prepareCompressionCandidate;
        strategy.prepareCompressionCandidate = function (request, curveLabel) {
          if (curveLabel === label(kind)) assert.equal([...failureRuns(fx).values()][0]?.run.failures, 3,
            'the gated rung still has its open history at preparation');
          return prepare.call(this, request, curveLabel);
        };
        const admission = strategy.compressionAdmission;
        let decisions = 0;
        let answered = false;
        const inspect = strategy.compressionResponseStopReason;
        strategy.compressionResponseStopReason = function (...args) {
          answered = true;
          return inspect.apply(this, args);
        };
        strategy.compressionAdmission = function (...args) {
          const result = admission.apply(this, args);
          if (answered && result.disposition === 'admission_rejected') {
            decisions++;
            assert.equal([...failureRuns(fx).values()][0]?.run.failures, 3,
              'admission rejection preserves the gated rung history at the decision');
          }
          return result;
        };
        admissionDecisionChecks.set(fx, () => decisions);
      }
    }

    async function run(kind: Kind, usage: AttemptHandler, budget: number, carriers = false) {
      // A truncated canonical skips its hoist, making source-only-final the
      // source hoist's base. Its count deliberately differs from that base's.
      const handlers: AttemptHandler[] = kind === 'source-hoist'
        ? [{ stop: 'max_tokens', inputTokens: 777 }, usage, { stop: 'refusal' }]
        : [usage, { stop: 'refusal' }];
      const mock = flexibleMembrane(handlers);
      const fx = await fixture(mock.membrane, options(kind, budget));
      if (kind !== 'expansion') hoistableChunk(fx);
      if (carriers) {
        for (const entry of fx.strategy.summariesView()) entry.responseContent = carrierBlocks(entry.id, entry.content);
        fx.strategy.flushSummaries();
        handlers.unshift({ error: Object.assign(new Error('thinking blocks cannot be modified'), {
          type: 'invalid_request', httpStatus: 400, retryable: false,
        }) });
      }
      try {
        const logs = await capture(fx);
        const trace = logs.find(log => log.event === 'compression:attempt' && log.metadata?.curveLabel === label(kind))?.metadata;
        assert.ok(trace?.admission, `the ${kind} attempt has a decomposition`);
        const curve = logs.find(log => log.event === 'compression:curve-attempt' && log.metadata?.curveLabel === label(kind))?.metadata;
        assert.deepEqual(curve?.admission, trace.admission, 'early and final snapshots agree');
        assert.equal(curve?.outcome, trace.outcome, 'early and final outcomes agree');
        assert.equal(trace.admittedTokens, trace.admission.admittedTokens);
        assert.equal(trace.budgetTokens, trace.admission.budgetTokens);
        for (const log of logs.filter(log => log.event === 'compression:attempt')) {
          if (['canonical', 'source-only-final'].includes(String(log.metadata?.curveLabel))) {
            assert.equal(Object.hasOwn(log.metadata!, 'admission'), false, 'ungated is not a measured zero');
          }
        }
        // None of these log-only fields enters outcomes, progress, plans or keys.
        const durable = JSON.stringify([
          quarantineEvents(fx.manager),
          fx.manager.getStore().getStateJson('default/autobio:compression-family-progress'),
        ]);
        assert.ok(!/"admission"|"baseCurveLabel"|"baseProviderInputTokens"/.test(durable));
        const attempts = JSON.stringify(logs.filter(log => log.event === 'compression:attempt'));
        assert.ok(!/a private note|private-L|sig-L|enc-L|"inputSchema"|"messages"|"content"/.test(attempts), 'no payload in attempt diagnostics');
        for (const call of mock.calls) {
          assert.ok(!JSON.stringify(call.request).includes('baseProviderInputTokens'), 'diagnostics never enter a request');
        }
        return { fx, mock, logs, trace, admission: trace.admission };
      } catch (error) {
        fx.manager.close();
        throw error;
      }
    }

    for (const kind of kinds) {
      for (const observed of [true, false]) {
        it(`${kind}: ${observed ? 'provider count including cache' : 'complete bound'}, admitted, equality and rejected`, async () => {
          const usage: AttemptHandler = observed
            ? { stop: 'refusal', inputTokens: 0, cacheCreationTokens: 100, cacheReadTokens: 900, topLevelInputTokens: 999_999 }
            : { stop: 'refusal', omitUsage: true };
          const roomy = await run(kind, usage, 1_000_000);
          const baseIndex = kind === 'source-hoist' ? 1 : 0;
          const base = roomy.mock.calls[baseIndex]!.request;
          const rewrite = roomy.mock.calls[baseIndex + 1]!.request;
          const delta = Math.max(1, roomy.fx.strategy.inputBound(rewrite) - roomy.fx.strategy.inputBound(base));
          const bounded = observed ? 1_000 + delta : roomy.fx.strategy.inputBound(rewrite);
          const reserve = Math.max(0, Math.ceil(rewrite.config.maxTokens));
          const expected: Admission = {
            baseCurveLabel: baseLabel(kind),
            accountingSource: observed
              ? kind === 'source-hoist' ? 'source_only_provider_usage_plus_expansion' : 'canonical_provider_usage_plus_expansion'
              : 'complete_normalized_request_bound',
            baseProviderInputTokens: observed ? 1_000 : null,
            expansionDeltaTokens: delta, boundedInputTokens: bounded, outputReserveTokens: reserve,
            admittedTokens: bounded + reserve, budgetTokens: 1_000_000, disposition: 'provider_attempt',
          };
          assert.deepEqual(roomy.admission, expected, 'only bounded numeric/enum fields are added');
          assert.equal(roomy.trace.requestHash, createHash('sha256').update(JSON.stringify(rewrite)).digest('hex'));
          assert.notEqual(roomy.trace.estimatedTokens, bounded, 'chars/4 is not the admission bound');
          const calls = kind === 'source-hoist' ? 3 : 2;
          assert.equal(roomy.mock.calls.length, calls, 'no diagnostic provider count call');
          roomy.fx.manager.close();

          const equal = await run(kind, usage, expected.admittedTokens);
          assert.deepEqual(equal.admission, { ...expected, budgetTokens: expected.admittedTokens });
          assert.equal(equal.mock.calls.length, calls, 'equality still admits');
          equal.fx.manager.close();

          const rejected = await run(kind, usage, expected.admittedTokens - 1);
          assert.deepEqual(rejected.admission, {
            ...expected, budgetTokens: expected.admittedTokens - 1, disposition: 'admission_rejected',
          });
          assert.equal(rejected.mock.calls.length, calls - 1, 'rejected rewrite never sent');
          assert.equal(rejected.trace.latencyMs, 0);
          assert.equal(rejected.trace.persisted, false);
          assert.equal(rejected.trace.admittedTokens, expected.admittedTokens, 'existing total retained');
          rejected.fx.manager.close();
        });
      }
    }

    it('zero, invalid and missing input usage is unknown, not measured zero', async () => {
      for (const usage of [
        { inputTokens: 0 }, { inputTokens: -1 }, { inputTokens: NaN }, { cacheReadTokens: 500 },
      ]) {
        const result = await run('canonical-hoist', { raw: { stopReason: 'refusal', content: [], usage } }, 1_000_000);
        assert.equal(result.admission.baseProviderInputTokens, null);
        assert.equal(result.admission.accountingSource, 'complete_normalized_request_bound');
        assert.equal(result.admission.boundedInputTokens, result.fx.strategy.inputBound(result.mock.calls[1]!.request));
        result.fx.manager.close();
      }
    });

    it('a carrier-stripped canonical count is unusable for expansion and hoist admission', async () => {
      for (const kind of ['expansion', 'canonical-hoist'] as const) {
        // The rewrite is rejected, so only the canonical's stripped retry is
        // answered; its positive count must not masquerade as a full-base count.
        const result = await run(kind, { stop: 'refusal', inputTokens: 100 }, 1, true);
        assert.equal(result.mock.calls.length, 2);
        assert.equal(result.admission.baseProviderInputTokens, null);
        assert.equal(result.admission.accountingSource, 'complete_normalized_request_bound');
        assert.equal(result.admission.disposition, 'admission_rejected');
        result.fx.manager.close();
      }
    });

    for (const kind of kinds) {
      for (const fallback of ['empty', 'malformed'] as const) {
        it(`${kind} keeps extracted-empty outcomes and malformed error types in both logs (${fallback})`, async () => {
          const answer: AttemptHandler = fallback === 'empty'
            ? { stop: 'end_turn', text: '<thinking>hidden</thinking>' }
            : { raw: { stopReason: 'end_turn', content: {} } };
          const mock = flexibleMembrane(kind === 'source-hoist'
            ? [{ stop: 'max_tokens' }, { stop: 'refusal' }, answer, { stop: 'refusal' }]
            : [{ stop: 'refusal' }, answer, { stop: 'refusal' }]);
          const fx = await fixture(mock.membrane, options(kind, 1_000_000));
          if (kind !== 'expansion') hoistableChunk(fx);
          try {
            const logs = await capture(fx);
            for (const event of ['compression:curve-attempt', 'compression:attempt']) {
              const trace = logs.find(log => log.event === event && log.metadata?.curveLabel === label(kind))?.metadata;
              assert.ok(trace, `${event} has the attempted rung`);
              assert.equal(trace.outcome, fallback === 'empty' ? 'unusable_empty' : 'provider_error');
              if (fallback === 'malformed') assert.equal(trace.errorType, 'malformed_content');
            }
            assert.equal(fx.target.compressed, false);
          } finally { fx.manager.close(); }
        });
      }
    }

    for (const fallback of ['source-only', 'split'] as const) {
      for (const malformed of [false, true]) it(`${fallback} assessment traces retain empty outcomes and error types (malformed=${malformed})`, async () => {
        const answer: AttemptHandler = malformed
          ? { raw: { stopReason: 'end_turn', content: {} } }
          : { stop: 'end_turn', text: '<thinking>hidden</thinking>' };
        const mock = flexibleMembrane([{ stop: 'refusal' }, ...(fallback === 'split' ? [{ stop: 'refusal' } as AttemptHandler] : []), answer, { stop: 'refusal' }]);
        const fx = await fixture(mock.membrane, {
          compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true,
          compressionSplitFallback: fallback === 'split',
        });
        try {
          const logs = await capture(fx);
          const matches = (log: Log) => fallback === 'split'
            ? String(log.metadata?.curveLabel).startsWith('split:')
            : log.metadata?.curveLabel === 'source-only-final';
          const trace = logs.find(log => log.event === 'compression:attempt' && matches(log))?.metadata;
          assert.ok(trace);
          assert.equal(trace.outcome, malformed ? 'provider_error' : fallback === 'split' ? 'success' : 'unusable_empty');
          if (malformed) assert.equal(trace.errorType, 'malformed_content');
          if (fallback === 'source-only') {
            const curve = logs.find(log => log.event === 'compression:curve-attempt' && matches(log))?.metadata;
            assert.equal(curve?.outcome, trace.outcome);
            assert.equal(curve?.errorType, trace.errorType);
          }
          assert.equal(fx.target.compressed, false);
        } finally { fx.manager.close(); }
      });
    }

    for (const thinkingFirst of [false, true]) it(`thinking-only split parts trace success with wrapper recovery disabled (thinkingFirst=${thinkingFirst})`, async () => {
      const hidden = '<thinking>hidden</thinking>';
      const mock = flexibleMembrane([
        { stop: 'refusal' }, { stop: 'refusal' },
        { stop: 'end_turn', text: thinkingFirst ? hidden : 'first memory' },
        { stop: 'end_turn', text: thinkingFirst ? 'first memory' : hidden },
      ]);
      const fx = await fixture(mock.membrane, {
        compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true,
        compressionSplitFallback: true, recoverLiteralThinkingWrappedCompression: false,
      });
      try {
        const logs = await capture(fx);
        const parts = logs.filter(log => log.event === 'compression:attempt' && String(log.metadata?.curveLabel).startsWith('split:'));
        assert.equal(parts.length, 2);
        assert.ok(parts.every(log => log.metadata?.outcome === 'success'));
        assert.equal(fx.target.compressed, true);
        const memory = fx.strategy.summariesView().find(entry => entry.content.includes('first memory'));
        assert.ok(memory, 'the raw thinking-only fold does not prevent stitching');
        // Pins existing extraction behavior; a future fix may remove non-leading thinking blocks.
        assert.equal(memory.content.includes(hidden), !thinkingFirst,
          'post-stitch extraction removes only a leading thinking block; fold acceptance is unchanged');
      } finally { fx.manager.close(); }
    });

    for (const stage of ['canonical', 'canonical-no-tools', 'canonical-toolless', 'canonical-plain-prose']) {
      it(`${stage} extraction errors never log success`, async () => {
        const toolUse: AttemptHandler = { raw: { ...response('max_tokens', 'preamble'), stopReason: 'tool_use' } };
        const prior: AttemptHandler[] = stage === 'canonical' ? []
          : stage === 'canonical-plain-prose' ? [{ stop: 'end_turn', text: '<thinking>hidden</thinking>' }]
          : stage === 'canonical-no-tools' ? [toolUse] : [toolUse, toolUse];
        const mock = flexibleMembrane([...prior, { raw: { stopReason: 'end_turn' } }]);
        const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
        try {
          const logs = await capture(fx, () => assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), TypeError));
          const trace = logs.find(log => log.event === 'compression:attempt' && log.metadata?.curveLabel === stage)?.metadata;
          assert.ok(trace);
          assert.equal(trace.outcome, 'provider_error');
          assert.equal(trace.errorType, 'malformed_content');
          assert.equal(fx.target.compressed, false);
        } finally { fx.manager.close(); }
      });
    }

    it('planned diagnostics add no pre-dispatch request serializations', async () => {
      const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      const counts: number[] = [];
      try {
        for (const logging of [false, true]) {
          delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
          const mock = flexibleMembrane([{ stop: 'end_turn', text: 'a memory' }]);
          const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
          const seam = fx.strategy as unknown as {
            prepareCompressionCandidate(request: NormalizedRequest, label: string): NormalizedRequest;
          };
          const prepare = seam.prepareCompressionCandidate;
          let serializations = 0;
          seam.prepareCompressionCandidate = function (request, label) {
            const prepared = prepare.call(this, request, label);
            Object.defineProperty(prepared, 'serializationProbe', {
              configurable: true, enumerable: true,
              get() { serializations++; return undefined; },
            });
            return prepared;
          };
          const membrane = mock.membrane as unknown as { complete(request: NormalizedRequest): Promise<unknown> };
          const complete = membrane.complete;
          membrane.complete = async request => {
            counts.push(serializations);
            return complete(request);
          };
          try {
            if (logging) await capture(fx);
            else await fx.strategy.run(fx.target, managerContext(fx.manager));
            assert.equal(fx.target.compressed, true);
          } finally { fx.manager.close(); }
        }
        assert.equal(counts.length, 2);
        assert.ok(counts[0]! > 0, 'the request serialization probe was reached');
        assert.equal(counts[1], counts[0], 'enabled logging adds no pre-dispatch serialization');
      } finally {
        if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
      }
    });

    for (const stripped of [false, true]) it(`a decided expansion retains marked planned-request traces when its final diagnostic cannot serialize (stripped=${stripped})`, async () => {
      const rejection = Object.assign(new Error('thinking blocks cannot be modified'), {
        type: 'invalid_request', httpStatus: 400, retryable: false,
      });
      const mock = flexibleMembrane([
        { stop: 'refusal' }, { error: rejection }, ...(stripped ? [{ error: rejection }] : []), { stop: 'refusal' },
      ]);
      const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
      if (stripped) {
        for (const entry of fx.strategy.summariesView()) entry.responseContent = carrierBlocks(entry.id, entry.content);
        fx.strategy.flushSummaries();
      }
      const membrane = mock.membrane as unknown as { complete(request: NormalizedRequest): Promise<unknown> };
      const complete = membrane.complete;
      membrane.complete = async request => {
        const mutate = mock.calls.length === (stripped ? 2 : 1);
        try { return await complete(request); }
        catch (error) {
          if (mutate) {
            request.config.maxTokens = 123;
            const block = request.messages.flatMap(m => m.content).find(b => b.type === 'text');
            if (block?.type === 'text') block.text = 'mutated shared content';
            Object.assign(request, { cycle: request });
          }
          throw error;
        }
      };
      try {
        const logs = await capture(fx);
        for (const event of ['compression:curve-attempt', 'compression:attempt']) {
          const trace = logs.find(log => log.event === event && log.metadata?.curveLabel === label('expansion'))?.metadata;
          assert.ok(trace);
          assert.equal(trace.requestIdentity, 'planned-fallback');
          assert.equal(trace.outcome, 'provider_error');
          assert.equal(trace.errorType, 'invalid_request');
          assert.equal(trace.requestHash, createHash('sha256').update(JSON.stringify(mock.calls[1]!.request)).digest('hex'));
          assert.ok(Number(trace.latencyMs) > 0);
          assert.ok(trace.admission);
        }
        const durable = JSON.stringify(quarantineEvents(fx.manager));
        assert.equal(durable.includes('planned-fallback'), false, 'the fallback marker is log-only');
        assert.equal(fx.target.compressed, false);
      } finally { fx.manager.close(); }
    });


    for (const kind of kinds) it(`${kind} preserves interrupted gated failure history across logging modes`, async () => {
      const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      const warn = console.warn;
      const snapshots: unknown[] = [];
      try {
        for (const mode of ['off', 'on', 'diagnostic', 'write'] as const) {
          delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
          const outage = Object.assign(new Error('gated outage'), { type: 'server_error' });
          const handlers: AttemptHandler[] = kind === 'source-hoist'
            ? [{ stop: 'max_tokens' }, { stop: 'refusal' }, { error: outage }]
            : [{ stop: 'refusal' }, { error: outage }];
          const mock = flexibleMembrane(handlers);
          const fx = await fixture(mock.membrane, options(kind, 1_000_000));
          if (kind !== 'expansion') hoistableChunk(fx);
          const seam = fx.strategy as unknown as {
            noteCompressionLanded(membrane: unknown, model: string): void;
            compressionFailedAttemptTrace(...args: unknown[]): unknown;
          };
          try {
            await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), e => e === outage);
            assert.equal(failureRuns(fx).size, 1);
            const entry = [...failureRuns(fx).values()][0]!;
            assert.equal(entry.run.key, createHash('sha256').update(JSON.stringify({
              runSubject: [...failureRuns(fx).keys()][0], curveLabel: label(kind), stripped: false,
            })).digest('hex'), 'seed the gated rung, not canonical');
            entry.run.failures = 3;
            seam.noteCompressionLanded(mock.membrane, MODEL);
            let diagnosticHits = 0;
            let warningHits = 0;
            if (mode === 'diagnostic') seam.compressionFailedAttemptTrace = () => {
              diagnosticHits++;
              throw new Error('failed diagnostic');
            };
            const path = `${freshPath()}-history.jsonl`;
            paths.push(path);
            if (mode !== 'off') process.env.CONTEXT_MANAGER_COMPRESSION_LOG = mode === 'write' ? '/dev/null/history.jsonl' : path;
            console.warn = (...args) => {
              if (mode === 'write' && String(args[0]).includes('compression log write failed:')) {
                warningHits++;
                throw new Error('warning sink failed');
              }
            };
            await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), e => e === outage);
            assert.equal([...failureRuns(fx).values()][0]!.run.failures, 4, 'interruption preserves and extends the gated run');
            const interrupted = failureSnapshot(fx);
            [...failureRuns(fx).values()][0]!.run.failures = 7;
            seam.noteCompressionLanded(mock.membrane, MODEL);
            // Only the expansion has a later source-only rung. Let that refuse.
            handlers.push({ error: outage }, { error: outage }, { stop: 'refusal' });
            await fx.strategy.run(fx.target, managerContext(fx.manager));
            const exhausted = quarantineEvents(fx.manager).filter(e => e.kind === 'exhausted').map(e => e.outcomes);
            assert.ok(JSON.stringify(exhausted).includes('persistent-server_error'), 'the preserved history decides the gated rung');
            if (mode === 'diagnostic') assert.ok(diagnosticHits > 0, 'throwing diagnostic seam was reached');
            if (mode === 'write') assert.ok(warningHits > 0, 'throwing warning sink was reached');
            snapshots.push({ interrupted, final: failureSnapshot(fx), exhausted, requests: mock.calls.map(c => c.request) });
          } finally { fx.manager.close(); }
        }
        for (const snapshot of snapshots.slice(1)) assert.deepEqual(snapshot, snapshots[0]);
      } finally {
        console.warn = warn;
        if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
      }
    });

    it('logging leaves exact requests, call counts, family keys, plans and outcomes unchanged', async () => {
      const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      try {
        for (const kind of kinds) {
          const handlers: AttemptHandler[] = [{ stop: 'refusal' }];
          const off = flexibleMembrane(handlers);
          const a = await fixture(off.membrane, options(kind, 1_000_000));
          const on = flexibleMembrane(handlers);
          const b = await fixture(on.membrane, options(kind, 1_000_000));
          if (kind !== 'expansion') { hoistableChunk(a); hoistableChunk(b); }
          try {
            delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
            await seedFailureRun(a, off.membrane, kind);
            await seedFailureRun(b, on.membrane, kind);
            assert.deepEqual(failureSnapshot(b), failureSnapshot(a));
            const aKeys = countChunkKeys(a);
            const bKeys = countChunkKeys(b);
            await a.strategy.run(a.target, managerContext(a.manager));
            await capture(b);
            assert.equal(bKeys(), aKeys(), 'logging invokes no extra chunkKey overrides');
            assert.deepEqual(on.calls.map(c => c.request), off.calls.map(c => c.request));
            const records = (fx: Fixture) => quarantineEvents(fx.manager)
              .filter(e => e.kind === 'exhausted')
              .map(e => {
                const record = e.record as Record<string, unknown>;
                return { key: record.key, familyKey: record.familyKey, plan: record.plan, outcomes: e.outcomes };
              });
            assert.ok(records(a).length > 0);
            assert.equal(typeof records(a)[0]!.key, 'string');
            assert.equal(typeof records(a)[0]!.familyKey, 'string');
            assert.deepEqual(records(b), records(a));
            assert.deepEqual(failureSnapshot(b), failureSnapshot(a));
          } finally { a.manager.close(); b.manager.close(); }
        }
      } finally {
        if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
      }
    });

    for (const mode of ['disabled', 'diagnostic', 'write'] as const) {
      it(mode === 'diagnostic' ? 'throwing admission diagnostics leave compression identical'
        : mode === 'write' ? 'log write failures leave compression identical'
          : 'disabled logging does zero admission diagnostic work', async () => {
        const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        try {
          for (const kind of kinds) {
            for (const scenario of ['refusal', 'end_turn', 'provider-rejected', 'admission-rejected'] as const) {
              const budget = scenario === 'admission-rejected' ? 1 : 1_000_000;
              const finish: AttemptHandler = scenario === 'provider-rejected'
                ? { error: Object.assign(new Error('bad request'), {
                  type: 'invalid_request', httpStatus: 400, retryable: false,
                }) }
                : { stop: scenario === 'end_turn' ? 'end_turn' : 'refusal', text: scenario === 'end_turn' ? 'a memory' : '' };
              const handlers: AttemptHandler[] = kind === 'source-hoist'
                ? [{ stop: 'max_tokens' }, { stop: 'refusal' }, finish]
                : [{ stop: 'refusal' }, finish];
              const control = flexibleMembrane(handlers);
              const probe = flexibleMembrane(handlers);
              let controlFixture: Fixture | undefined;
              let probeFixture: Fixture | undefined;
              const warn = console.warn;
              try {
                const a = controlFixture = await fixture(control.membrane, options(kind, budget));
                const b = probeFixture = await fixture(probe.membrane, options(kind, budget));
                if (kind !== 'expansion') { hoistableChunk(a); hoistableChunk(b); }
                let diagnostics = 0;
                const warnings: string[] = [];
                const seam = b.strategy as unknown as { compressionAdmissionTrace: (...args: unknown[]) => unknown };
                assert.equal(Object.hasOwn(seam, 'compressionAdmissionTrace'), false, 'the seam is a prototype method');
                const original = seam.compressionAdmissionTrace;
                seam.compressionAdmissionTrace = function (...args) {
                  diagnostics++;
                  if (mode === 'diagnostic') throw new Error('diagnostic failed');
                  return original.apply(this, args);
                };
                console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
                delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
                await seedFailureRun(a, control.membrane, kind);
                await seedFailureRun(b, probe.membrane, kind);
                assert.deepEqual(failureSnapshot(b), failureSnapshot(a));
                const aKeys = countChunkKeys(a);
                const bKeys = countChunkKeys(b);
                const [baseline] = await Promise.allSettled([a.strategy.run(a.target, managerContext(a.manager))]);
                const [observed] = await Promise.allSettled([(async () => {
                  if (mode === 'write') {
                    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = '.';
                    await b.strategy.run(b.target, managerContext(b.manager));
                  } else if (mode === 'diagnostic') await capture(b);
                  else await b.strategy.run(b.target, managerContext(b.manager));
                })()]);
                assert.equal(observed!.status, baseline!.status);
                assert.equal(bKeys(), aKeys(), 'diagnostics invoke no extra chunkKey overrides');
                assert.equal(a.target.compressed, scenario === 'end_turn', 'the control reaches the intended outcome');
                assert.equal(control.calls.length, (kind === 'source-hoist' ? 3 : 2)
                  - (scenario === 'admission-rejected' ? 1 : 0));
                if (scenario === 'provider-rejected' || scenario === 'admission-rejected') {
                  const outcome = exhaustedOutcomes(a).find(o => o.curveLabel === label(kind));
                  assert.equal(outcome?.outcome, scenario === 'provider-rejected' ? 'provider_error' : 'admission_rejected',
                    `${kind}: the control exercises ${scenario}`);
                }
                if (scenario === 'admission-rejected') {
                  assert.ok(admissionDecisionChecks.get(a)!() > 0, 'control inspected the rejected admission');
                  assert.ok(admissionDecisionChecks.get(b)!() > 0, 'probe inspected the rejected admission');
                }
                assert.equal(b.target.compressed, a.target.compressed);
                assert.deepEqual(probe.calls, control.calls);
                const records = (fx: Fixture) => quarantineEvents(fx.manager)
                  .filter(e => e.kind === 'exhausted')
                  .map(e => {
                    const r = e.record as Record<string, unknown>;
                    return { key: r.key, familyKey: r.familyKey, plan: r.plan, outcomes: e.outcomes };
                  });
                assert.deepEqual(records(b), records(a));
                assert.deepEqual(failureSnapshot(b), failureSnapshot(a));
                assert.deepEqual(
                  b.manager.getStore().getStateJson('default/autobio:compression-family-progress'),
                  a.manager.getStore().getStateJson('default/autobio:compression-family-progress'),
                );
                if (mode === 'diagnostic') {
                  assert.ok(diagnostics > 0, 'the throwing diagnostic was exercised');
                  assert.ok(warnings.some(w => w.includes(`compression admission diagnostic failed: rung=${label(kind)} chunk=`)));
                  assert.equal(warnings.some(w => w.includes('compression log write failed:')), false);
                }
                else if (mode === 'write') {
                  assert.ok(diagnostics > 0);
                  assert.ok(warnings.some(w => w.includes(`compression log write failed: event=compression:curve-attempt rung=${label(kind)} chunk=`)));
                  assert.equal(warnings.some(w => w.includes('compression admission diagnostic failed:')), false);
                } else assert.equal(diagnostics, 0, 'no diagnostic construction with logging disabled');
              } finally {
                console.warn = warn;
                controlFixture?.manager.close();
                probeFixture?.manager.close();
              }
            }
          }
        } finally {
          if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
          else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
        }
      });
    }

    for (const logging of [false, true]) for (const failure of ['rejection', 'transient'] as const) {
      it(`failed snapshot is isolated: logging=${logging}, ${failure}`, async () => {
        const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        const error = Object.assign(new Error('provider failure'), failure === 'rejection'
          ? { type: 'invalid_request', httpStatus: 400, retryable: false }
          : { type: 'server_error' });
        const mock = flexibleMembrane([{ stop: 'refusal' }, { error }]);
        const membrane = mock.membrane as unknown as { complete(request: NormalizedRequest): Promise<unknown> };
        const complete = membrane.complete;
        let serializations = 0;
        membrane.complete = async request => {
          try { return await complete(request); }
          catch (err) {
            Object.defineProperty(request, 'toJSON', { value: () => {
              serializations++;
              throw new Error('request serialization failed');
            } });
            throw err;
          }
        };
        const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
        let snapshots = 0;
        const seam = fx.strategy as unknown as { compressionFailedAttemptTrace(...args: unknown[]): unknown };
        const snapshot = seam.compressionFailedAttemptTrace;
        seam.compressionFailedAttemptTrace = function (...args) {
          snapshots++;
          return snapshot.apply(this, args);
        };
        try {
          delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
          const run = async () => {
            if (failure === 'transient') {
              await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), err => err === error);
            } else {
              await fx.strategy.run(fx.target, managerContext(fx.manager));
              assert.equal(exhaustedOutcomes(fx).find(o => o.curveLabel === label('expansion'))?.outcome, 'provider_error');
            }
          };
          if (logging) await capture(fx, run);
          else await run();
          assert.equal(mock.calls.length, 2);
          if (!logging || failure === 'transient') {
            assert.equal(serializations, 0, 'no serialization for disabled or interrupted diagnostics');
            assert.equal(snapshots, 0, 'no snapshot construction');
          } else assert.ok(serializations > 0, 'throwing serialization was exercised without changing classification');
        } finally {
          if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
          else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
          fx.manager.close();
        }
      });
    }

    for (const throwBeforeDispatch of [false, true]) {
      it(throwBeforeDispatch ? 'a stripped retry does not serialize the stripped request before dispatch'
        : 'a successful stripped retry with logging off serializes only for its trace', async () => {
        const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        const stringify = JSON.stringify;
        const mock = flexibleMembrane([
          { stop: 'refusal' },
          { error: Object.assign(new Error('thinking blocks cannot be modified'), {
            type: 'invalid_request', httpStatus: 400, retryable: false,
          }) },
          { stop: 'end_turn', text: 'a memory' },
        ]);
        const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
        for (const entry of fx.strategy.summariesView()) entry.responseContent = carrierBlocks(entry.id, entry.content);
        fx.strategy.flushSummaries();
        let serializations = 0;
        let strippedDispatch = false;
        let carrierRequest: NormalizedRequest | undefined;
        const membrane = mock.membrane as unknown as { complete(request: NormalizedRequest): Promise<unknown> };
        const complete = membrane.complete;
        membrane.complete = async request => {
          if (mock.calls.length === 1) carrierRequest = request;
          if (mock.calls.length === 2) strippedDispatch = true;
          return complete(request);
        };
        JSON.stringify = ((value: unknown, ...args: unknown[]) => {
          const request = value as NormalizedRequest | undefined;
          if (carrierRequest && request?.messages && request.messages !== carrierRequest.messages
            && request.system === carrierRequest.system
            && !request.messages.some(m => m.content.some(b => b.type === 'thinking' || b.type === 'redacted_thinking'))) {
            serializations++;
            if (throwBeforeDispatch && !strippedDispatch) throw new Error('serializer unavailable before dispatch');
          }
          return (stringify as (...args: unknown[]) => string)(value, ...args);
        }) as typeof JSON.stringify;
        try {
          delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
          await fx.strategy.run(fx.target, managerContext(fx.manager));
          assert.equal(mock.calls.length, 3);
          assert.equal(strippedDispatch, true);
          assert.equal(fx.target.compressed, true);
          assert.equal(serializations, 2, 'only the success trace hash and token estimate serialize the stripped request');
        } finally {
          JSON.stringify = stringify;
          if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
          else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
          fx.manager.close();
        }
      });
    }

    for (const logging of [false, true]) {
      it(`recall outcome tracing does not re-read text: logging=${logging}`, async () => {
        const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        const mock = flexibleMembrane([{ stop: 'refusal' }, { stop: 'end_turn', text: 'assessed memory' }]);
        const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
        const seam = fx.strategy as unknown as {
          assessFallbackCompressionResponse(response: unknown): { outcome: string; response?: { content: Array<{ text: string }> } };
        };
        const assess = seam.assessFallbackCompressionResponse;
        let reads = 0;
        seam.assessFallbackCompressionResponse = function (response) {
          const result = assess.call(this, response);
          if (result.outcome === 'valid') Object.defineProperty(result.response!.content[0]!, 'text', {
            get() {
              reads++;
              if (reads > 1) throw new Error('extra extraction consumed the answer');
              return 'persisted recall memory';
            },
          });
          return result;
        };
        try {
          delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
          const run = () => fx.strategy.run(fx.target, managerContext(fx.manager));
          if (logging) await capture(fx, run);
          else await run();
          assert.equal(mock.calls.length, 2, 'canonical refusal, then recall expansion');
          assert.equal(reads, 1, 'only summary extraction reads the live text');
          assert.ok(fx.strategy.summariesView().some(s => s.content === 'persisted recall memory'));
        } finally {
          seam.assessFallbackCompressionResponse = assess;
          if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
          else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
          fx.manager.close();
        }
      });
    }

    it('a thinking-only recall expansion logs unusable_empty before the plain-prose retry', async () => {
      const mock = flexibleMembrane([
        { stop: 'refusal' }, { stop: 'end_turn', text: '<thinking>hidden memory</thinking>' },
        { stop: 'end_turn', text: 'plain memory' },
      ]);
      const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
      try {
        const logs = await capture(fx);
        for (const event of ['compression:curve-attempt', 'compression:attempt']) {
          assert.equal(logs.find(log => log.event === event && log.metadata?.curveLabel === label('expansion'))?.metadata?.outcome, 'unusable_empty');
        }
        assert.equal(mock.calls.length, 3);
      } finally { fx.manager.close(); }
    });

    for (const stripped of [false, true]) it(`answered attempts use exact monotonic latency (stripped=${stripped})`, async () => {
      const rejection = { error: Object.assign(new Error('thinking blocks cannot be modified'), {
        type: 'invalid_request', httpStatus: 400, retryable: false,
      }) };
      const mock = flexibleMembrane([...(stripped ? [rejection] : []), { stop: 'end_turn', text: 'memory' }]);
      const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
      const seam = fx.strategy as unknown as { prepareCompressionCandidate(request: NormalizedRequest, label: string): NormalizedRequest };
      const prepare = seam.prepareCompressionCandidate;
      if (stripped) seam.prepareCompressionCandidate = function (request, curveLabel) {
        const prepared = prepare.call(this, request, curveLabel);
        prepared.messages.push({ ...prepared.messages[0]!, content: carrierBlocks('standalone', '').slice(0, 2) });
        return prepared;
      };
      const membrane = mock.membrane as unknown as { complete(request: NormalizedRequest): Promise<unknown> };
      const complete = membrane.complete;
      let time = 100;
      membrane.complete = async request => {
        try { return await complete(request); }
        finally { time += 37.25; }
      };
      const now = performance.now;
      try {
        performance.now = () => time;
        const logs = await capture(fx);
        assert.equal(logs.find(log => log.event === 'compression:attempt' && log.metadata?.curveLabel === 'canonical')?.metadata?.latencyMs, stripped ? 74.5 : 37.25);
        assert.equal(mock.calls.length, stripped ? 2 : 1);
      } finally { performance.now = now; fx.manager.close(); }
    });

    it('local fallback-setup failures do not reuse the carrier provider snapshot', async () => {
      const mock = flexibleMembrane([{ error: Object.assign(new Error('thinking blocks cannot be modified'), {
        type: 'invalid_request', httpStatus: 400, retryable: false,
      }) }]);
      const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
      const seam = fx.strategy as unknown as {
        prepareCompressionCandidate(request: NormalizedRequest, label: string): NormalizedRequest;
        recordCompressionFamilyProgress(...args: unknown[]): void;
      };
      const prepare = seam.prepareCompressionCandidate;
      seam.prepareCompressionCandidate = function (request, curveLabel) {
        const prepared = prepare.call(this, request, curveLabel);
        prepared.messages.push({ ...prepared.messages[0]!, content: carrierBlocks('standalone', '').slice(0, 2) });
        return prepared;
      };
      const record = seam.recordCompressionFamilyProgress;
      let failed = false;
      seam.recordCompressionFamilyProgress = function (...args) {
        if (!failed) {
          failed = true;
          throw Object.assign(new Error('local setup failure'), { type: 'invalid_request', retryable: false, httpStatus: 400 });
        }
        record.apply(this, args);
      };
      try {
        const logs = await capture(fx);
        assert.ok(failed);
        assert.equal(mock.calls.length, 1, 'fallback setup failed before the stripped call');
        assert.equal(logs.some(log => log.event === 'compression:attempt' && log.metadata?.curveLabel === 'canonical'), false);
      } finally { fx.manager.close(); }
    });

    for (const persistent of [false, true]) it(`a decided split part logs the dispatched attempt (persistent=${persistent})`, async () => {
      const error = Object.assign(new Error('split request failed'), persistent
        ? { type: 'server_error', httpStatus: 503, retryable: true }
        : { type: 'invalid_request', httpStatus: 400, retryable: false });
      const mock = flexibleMembrane([{ stop: 'refusal' }, { stop: 'refusal' }, { error }]);
      const fx = await fixture(mock.membrane, {
        compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true, compressionSplitFallback: true,
      });
      try {
        if (persistent) {
          const interrupted = await capture(fx, () => assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), e => e === error));
          assert.equal(interrupted.some(log => log.event === 'compression:attempt' && String(log.metadata?.curveLabel).startsWith('split:')), false);
          const seam = fx.strategy as unknown as {
            compressionFailureRuns: Map<string, { run: { failures: number } }>;
            noteCompressionLanded(membrane: unknown, model: string): void;
          };
          assert.equal(seam.compressionFailureRuns.size, 1);
          for (const entry of seam.compressionFailureRuns.values()) entry.run.failures = 7;
          seam.noteCompressionLanded(mock.membrane, MODEL);
        }
        const logs = await capture(fx);
        const trace = logs.find(log => log.event === 'compression:attempt' && String(log.metadata?.curveLabel).startsWith('split:'))?.metadata;
        assert.ok(trace);
        assert.equal(trace.outcome, 'provider_error');
        assert.equal(trace.errorType, persistent ? 'persistent-server_error:503' : 'invalid_request');
        assert.equal(trace.requestHash, createHash('sha256').update(JSON.stringify(mock.calls.at(-1)!.request)).digest('hex'));
      } finally { fx.manager.close(); }
    });

    it('a successful recall expansion carries admission through curve-succeeded', async () => {
      const mock = flexibleMembrane([{ stop: 'refusal', inputTokens: 1234 }, { stop: 'end_turn', text: 'a memory' }]);
      const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
      try {
        const logs = await capture(fx);
        const succeeded = logs.find(log => log.event === 'compression:curve-succeeded')?.metadata;
        const attempt = logs.find(log => log.event === 'compression:attempt' && log.metadata?.curveLabel === label('expansion'))?.metadata;
        assert.equal(logs.find(log => log.event === 'compression:curve-attempt'
          && log.metadata?.curveLabel === label('expansion'))?.metadata?.outcome, 'success');
        assert.ok(succeeded?.admission);
        assert.deepEqual(succeeded, attempt && (({ chunk_message_ids, chunk_hash, model, ...trace }) => trace)(attempt));
        assert.equal(succeeded.persisted, true);
        assert.equal(succeeded.admission.baseProviderInputTokens, 1234);
        assert.equal(succeeded.admission.boundedInputTokens, 1234 + succeeded.admission.expansionDeltaTokens);
        assert.equal(succeeded.admittedTokens, succeeded.admission.admittedTokens);
        assert.equal(fx.target.compressed, true);
      } finally { fx.manager.close(); }
    });

    it('the logged delta prices sent forms, not released raw replay copies', async () => {
      const mock = flexibleMembrane([{ stop: 'refusal', inputTokens: 50_000 }]);
      const fx = await fixture(mock.membrane, options('canonical-hoist', 1_000_000));
      hoistableChunk(fx);
      fx.target.messages = fx.target.messages.map(m => ({
        ...m, content: m.content.map(b => ({ ...b, rawXml: '<raw>' + 'replay '.repeat(1000) + '</raw>' }) as ContentBlock),
      }));
      try {
        const logs = await capture(fx);
        const [base, rewrite] = mock.calls.map(c => c.request);
        assert.ok(fx.strategy.inputBound(rewrite!) < fx.strategy.inputBound(base!), 'complete bound falls when raw copies are released');
        const sent = (r: NormalizedRequest): NormalizedRequest => ({ ...r, messages: r.messages.map(m => ({
          ...m, content: m.content.map(b => {
            const { rawXml: _raw, ...fields } = b as ContentBlock & { rawXml?: string };
            return fields as ContentBlock;
          }),
        })) });
        const delta = fx.strategy.inputBound(sent(rewrite!)) - fx.strategy.inputBound(sent(base!));
        assert.ok(delta > 1);
        const trace = logs.find(log => log.event === 'compression:attempt' && log.metadata?.curveLabel === 'tool-prose-hoist')?.metadata;
        assert.equal(trace?.admission?.expansionDeltaTokens, delta);
        assert.equal(trace?.admission?.boundedInputTokens, 50_000 + delta);
      } finally { fx.manager.close(); }
    });

    it('reports entry serialization separately with the curve rung and chunk', async () => {
      const mock = flexibleMembrane([{ stop: 'refusal' }, { stop: 'end_turn', text: 'a memory' }]);
      const fx = await fixture(mock.membrane, options('canonical-hoist', 1_000_000));
      hoistableChunk(fx);
      const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      const warn = console.warn;
      const warnings: string[] = [];
      const path = `${freshPath()}-serialization.jsonl`;
      paths.push(path);
      const seam = fx.strategy as unknown as { compressionAdmissionTrace: () => unknown };
      seam.compressionAdmissionTrace = () => ({ toJSON() { throw new Error('entry serialization failed'); } });
      process.env.CONTEXT_MANAGER_COMPRESSION_LOG = path;
      console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
      try {
        await fx.strategy.run(fx.target, managerContext(fx.manager));
        assert.equal(fx.target.compressed, true);
        assert.equal(mock.calls.length, 2);
        assert.ok(warnings.some(w => /compression log serialization failed: event=compression:curve-attempt rung=tool-prose-hoist chunk=[a-f0-9]+/.test(w)));
        assert.equal(warnings.some(w => w.includes('compression log write failed:')), false);
        assert.ok(readFileSync(path, 'utf8').trim().split('\n').every(line => JSON.parse(line)),
          'failed serialization appends no partial entry');
      } finally {
        console.warn = warn;
        if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
        fx.manager.close();
      }
    });

    it('an unwritable opt-in log remains nonfatal for an admitted hoist', async () => {
      const mock = flexibleMembrane([{ stop: 'refusal' }, { stop: 'end_turn', text: 'a memory' }]);
      const fx = await fixture(mock.membrane, options('canonical-hoist', 1_000_000));
      hoistableChunk(fx);
      const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      const warn = console.warn;
      let warnings = 0;
      console.warn = (...args) => { if (args.some(arg => String(arg).includes('compression log write failed'))) { warnings++; throw new Error('warning failed'); } };
      process.env.CONTEXT_MANAGER_COMPRESSION_LOG = '.'; // a directory, not a writable JSONL file
      try {
        await fx.strategy.run(fx.target, managerContext(fx.manager));
        assert.equal(mock.calls.length, 2);
        assert.equal(fx.target.compressed, true);
        assert.ok(warnings > 0, 'the actual write failures were reported');
      } finally {
        console.warn = warn;
        if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
        fx.manager.close();
      }
    });

    it('a resumed source-only hoist logs the count retained from source-only-final', async () => {
      const outage = Object.assign(new Error('temporary outage'), { type: 'server_error' });
      const mock = flexibleMembrane([
        { stop: 'max_tokens', inputTokens: 777 }, { stop: 'refusal', inputTokens: 1234 },
        { error: outage }, { stop: 'end_turn', text: 'memory after the outage' },
      ]);
      const fx = await fixture(mock.membrane, options('source-hoist', 1_000_000));
      hoistableChunk(fx);
      try {
        const interrupted = await capture(fx, () => assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), error => error === outage));
        assert.equal(interrupted.some(log => ['compression:curve-attempt', 'compression:attempt'].includes(log.event ?? '')
          && log.metadata?.curveLabel === label('source-hoist')), false, 'interrupted rungs have no attempt trace');
        assert.equal(interrupted.some(log => log.metadata?.admission), false, 'no admission diagnostic for an interrupted rung');
        assert.equal(mock.calls.length, 3);
        const progress = fx.manager.getStore().getStateJson('default/autobio:compression-family-progress');
        assert.ok(!JSON.stringify(progress).includes('baseProviderInputTokens'));
        const logs = await capture(fx);
        assert.equal(mock.calls.length, 4, 'only the interrupted hoist is sent again');
        assert.deepEqual(mock.calls[3]!.request, mock.calls[2]!.request);
        const trace = logs.find(log => log.event === 'compression:attempt' && log.metadata?.curveLabel === label('source-hoist'))?.metadata;
        assert.equal(trace?.admission?.baseCurveLabel, 'source-only-final');
        assert.equal(trace?.admission?.baseProviderInputTokens, 1234);
        assert.equal(trace?.admission?.accountingSource, 'source_only_provider_usage_plus_expansion');
        const admission = trace!.admission!;
        assert.equal(trace!.admittedTokens, admission.admittedTokens);
        assert.equal(trace!.budgetTokens, admission.budgetTokens);
        assert.equal(admission.boundedInputTokens, 1234 + admission.expansionDeltaTokens);
        assert.equal(admission.admittedTokens, admission.boundedInputTokens + admission.outputReserveTokens);
        const succeeded = logs.find(log => log.event === 'compression:curve-succeeded');
        // Hoists do not expand a parent, so only recall expansions emit curve-succeeded.
        assert.equal(succeeded, undefined);
      } finally { fx.manager.close(); }
    });

    it('a local failure after a successful stripped retry does not reuse the carrier failure snapshot', async () => {
      const mock = flexibleMembrane([
        { error: Object.assign(new Error('thinking blocks cannot be modified'), {
          type: 'invalid_request', httpStatus: 400, retryable: false,
        }) },
        { stop: 'end_turn', text: 'memory' },
      ]);
      const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
      const seam = fx.strategy as unknown as {
        prepareCompressionCandidate(request: NormalizedRequest, label: string): NormalizedRequest;
        resumeCompressionLane(): void;
      };
      const prepare = seam.prepareCompressionCandidate;
      seam.prepareCompressionCandidate = function (request, curveLabel) {
        const prepared = prepare.call(this, request, curveLabel);
        prepared.messages.push({ ...prepared.messages[0]!, content: carrierBlocks('standalone', '').slice(0, 2) });
        return prepared;
      };
      let resumed = false;
      seam.resumeCompressionLane = () => {
        resumed = true;
        throw Object.assign(new Error('local resume failure'), { type: 'invalid_request', retryable: false, httpStatus: 400 });
      };
      try {
        const logs = await capture(fx);
        assert.equal(mock.calls.length, 2);
        assert.ok(resumed);
        assert.equal(logs.some(log => log.event === 'compression:attempt' && log.metadata?.curveLabel === 'canonical'), false);
      } finally { fx.manager.close(); }
    });

    for (const winner of ['canonical', 'canonical-no-tools', 'canonical-toolless', 'canonical-plain-prose']) {
      it(`${winner} logs each answered outcome when the stage succeeds`, async () => {
        const toolUse: AttemptHandler = { raw: { ...response('max_tokens', 'preamble'), stopReason: 'tool_use' } };
        const prior: AttemptHandler[] = winner === 'canonical' ? []
          : winner === 'canonical-plain-prose' ? [{ stop: 'end_turn', text: '<thinking>hidden</thinking>' }]
          : winner === 'canonical-no-tools' ? [toolUse] : [toolUse, toolUse];
        const mock = flexibleMembrane([...prior, { stop: 'end_turn', text: 'usable memory' }]);
        const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
        try {
          const logs = await capture(fx);
          const attempts = logs.filter(log => log.event === 'compression:attempt').map(log => log.metadata!);
          assert.equal(attempts.length, prior.length + 1);
          assert.deepEqual(attempts.map(trace => trace.outcome), [
            ...prior.map(() => winner === 'canonical-plain-prose' ? 'unusable_empty' : 'incomplete'), 'success',
          ]);
          assert.equal(attempts.at(-1)!.curveLabel, winner);
          assert.equal(attempts.at(-1)!.persisted, true);
          assert.equal(fx.target.compressed, true);
        } finally { fx.manager.close(); }
      });
    }

    for (const next of ['canonical-no-tools', 'canonical-toolless', 'canonical-plain-prose']) {
      it(`answered outcomes survive an interrupted ${next} retry`, async () => {
        const toolUse: AttemptHandler = { raw: { ...response('max_tokens', 'preamble'), stopReason: 'tool_use' } };
        const prior: AttemptHandler[] = next === 'canonical-plain-prose'
          ? [{ stop: 'end_turn', text: '<thinking>hidden</thinking>' }]
          : next === 'canonical-no-tools' ? [toolUse] : [toolUse, toolUse];
        const outage = Object.assign(new Error('temporary outage'), { type: 'server_error' });
        const mock = flexibleMembrane([...prior, { error: outage }]);
        const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
        try {
          const logs = await capture(fx, () => assert.rejects(
            fx.strategy.run(fx.target, managerContext(fx.manager)), error => error === outage,
          ));
          const attempts = logs.filter(log => log.event === 'compression:attempt').map(log => log.metadata!);
          assert.equal(mock.calls.length, prior.length + 1);
          assert.equal(attempts.length, prior.length, 'the interrupted call has no trace');
          assert.deepEqual(attempts.map(trace => trace.outcome), prior.map(() =>
            next === 'canonical-plain-prose' ? 'unusable_empty' : 'incomplete'));
          assert.equal(fx.target.compressed, false);
        } finally { fx.manager.close(); }
      });
    }

    for (const stop of ['refusal', 'max_tokens', 'end_turn'] as const) {
      it(`an answered plain-prose ${stop} retry logs its own unsuccessful outcome`, async () => {
        const mock = flexibleMembrane([
          { stop: 'end_turn', text: '<thinking>hidden</thinking>' },
          { stop, text: stop === 'end_turn' ? '<thinking>still hidden</thinking>' : 'not a memory' },
        ]);
        const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
        try {
          const logs = await capture(fx);
          const attempts = logs.filter(log => log.event === 'compression:attempt').map(log => log.metadata!);
          assert.deepEqual(attempts.map(trace => trace.outcome), [
            'unusable_empty', stop === 'end_turn' ? 'unusable_empty' : stop === 'refusal' ? 'refusal' : 'incomplete',
          ]);
          assert.equal(fx.target.compressed, false);
        } finally { fx.manager.close(); }
      });
    }

    for (const retryLabel of ['canonical-no-tools', 'canonical-toolless']) {
      for (const stopReason of ['refusal', 'max_tokens'] as const) {
        it(`${retryLabel} keeps its answered ${stopReason} outcome in attempt logs`, async () => {
          const toolUse: AttemptHandler = { raw: { ...response('max_tokens', ''), stopReason: 'tool_use' } };
          const answers = [toolUse, ...(retryLabel === 'canonical-toolless' ? [toolUse] : [])];
          const mock = flexibleMembrane([...answers, { stop: stopReason }]);
          const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
          try {
            const logs = await capture(fx);
            const trace = logs.find(log => log.event === 'compression:attempt' && log.metadata?.curveLabel === retryLabel)?.metadata;
            assert.ok(trace, 'the canonical-stage retry answered');
            assert.equal(trace.stopReason, stopReason);
            const expected = stopReason === 'refusal' ? 'refusal' : 'incomplete';
            assert.equal(trace.outcome, expected);
            assert.equal(exhaustedOutcomes(fx).find(o => o.curveLabel === retryLabel)?.outcome, expected);
            const incomplete = logs.find(log => log.event === 'compression:canonical-incomplete')?.metadata;
            assert.equal(incomplete?.curveLabel, 'canonical');
            assert.equal(incomplete?.outcome, 'incomplete');
          } finally { fx.manager.close(); }
        });
      }
    }

    for (const rejectedLabel of ['canonical-no-tools', 'canonical-toolless']) {
      it(`canonical rejection identifies the rejected ${rejectedLabel} retry, not an answered request`, async () => {
        const answers: AttemptHandler[] = [{ raw: { ...response('max_tokens', ''), stopReason: 'tool_use' } }];
        if (rejectedLabel === 'canonical-toolless') answers.push({ raw: { ...response('max_tokens', ''), stopReason: 'tool_use' } });
        const mock = flexibleMembrane([...answers, { error: Object.assign(new Error('bad retry'), {
          type: 'invalid_request', httpStatus: 400, retryable: false,
        }) }]);
        const fx = await fixture(mock.membrane, options('expansion', 1_000_000));
        try {
          const logs = await capture(fx);
          const rejected = logs.find(log => log.event === 'compression:canonical-rejected')?.metadata;
          assert.equal(rejected?.curveLabel, rejectedLabel);
          const request = mock.calls.at(-1)!.request;
          assert.equal(rejected?.requestHash, createHash('sha256').update(JSON.stringify(request)).digest('hex'));
          assert.equal(rejected?.messageCount, request.messages.length);
          const estimator = fx.strategy as unknown as { estimateCompressionRequestTokens(request: NormalizedRequest): number };
          assert.equal(rejected?.estimatedTokens, estimator.estimateCompressionRequestTokens(request));
          const attempts = logs.filter(log => log.event === 'compression:attempt');
          for (const label of ['canonical', ...(rejectedLabel === 'canonical-toolless' ? ['canonical-no-tools'] : [])]) {
            const answered = attempts.find(log => log.metadata?.curveLabel === label)?.metadata;
            assert.equal(answered?.stopReason, 'tool_use');
            assert.equal(answered?.outcome, 'incomplete', 'the tool-use answer retains its own outcome');
          }
          const final = attempts.find(log => log.metadata?.curveLabel === rejectedLabel)?.metadata;
          assert.ok(final);
          const { chunk_message_ids, chunk_hash, model, ...trace } = final;
          assert.deepEqual(rejected, trace, 'rejection metadata is the failed retry trace, including latency');
          assert.equal(mock.calls.length, answers.length + 1);
        } finally { fx.manager.close(); }
      });
    }

    it('canonical and source-only-final provider rejections emit attempt traces', async () => {
      const rejected = { error: Object.assign(new Error('bad request'), {
        type: 'invalid_request', httpStatus: 400, retryable: false,
      }) };
      const mock = flexibleMembrane([rejected, rejected]);
      const fx = await fixture(mock.membrane, { ...options('expansion', 1_000_000), compressionSourceOnlyFallback: true });
      try {
        const logs = await capture(fx);
        for (const curveLabel of ['canonical', 'source-only-final']) {
          const traces = logs.filter(log => log.event === 'compression:attempt' && log.metadata?.curveLabel === curveLabel);
          assert.equal(traces.length, 1);
          assert.equal(traces[0]!.metadata?.outcome, 'provider_error');
          if (curveLabel === 'source-only-final') {
            const curve = logs.find(log => log.event === 'compression:curve-attempt' && log.metadata?.curveLabel === curveLabel);
            assert.equal(curve?.metadata?.outcome, 'provider_error');
            assert.equal(curve?.metadata?.requestHash, traces[0]!.metadata?.requestHash);
          }
        }
      } finally { fx.manager.close(); }
    });

    for (const kind of kinds) {
      it(`${kind}: preparation rejection does not fabricate a provider attempt`, async () => {
        const mock = flexibleMembrane(kind === 'source-hoist'
          ? [{ stop: 'max_tokens' }, { stop: 'refusal' }]
          : [{ stop: 'refusal' }]);
        const fx = await fixture(mock.membrane, options(kind, 1_000_000));
        if (kind !== 'expansion') hoistableChunk(fx);
        const seam = fx.strategy as unknown as {
          prepareCompressionCandidate(request: NormalizedRequest, label: string): NormalizedRequest;
        };
        const prepare = seam.prepareCompressionCandidate;
        let reached = false;
        seam.prepareCompressionCandidate = function (request, curveLabel) {
          if (curveLabel === label(kind)) {
            reached = true;
            throw Object.assign(new Error('preparation rejected'), {
              type: 'invalid_request', httpStatus: 400, retryable: false,
            });
          }
          return prepare.call(this, request, curveLabel);
        };
        try {
          const logs = await capture(fx);
          assert.equal(reached, true, 'target preparation hook ran');
          assert.equal(mock.calls.length, kind === 'source-hoist' ? 2 : 1);
          assert.equal(logs.some(log => ['compression:curve-attempt', 'compression:attempt'].includes(log.event ?? '')
            && log.metadata?.curveLabel === label(kind)), false);
        } finally { fx.manager.close(); }
      });
    }

    for (const kind of kinds) for (const stripped of (kind === 'source-hoist' ? [false] : [false, true])) {
      it(`${kind}: provider rejection logs the actual ${stripped ? 'stripped' : 'planned'} request and elapsed time`, async () => {
        const rejection = { error: Object.assign(new Error('bad request'), {
          type: 'invalid_request', httpStatus: 400, retryable: false,
        }) };
        const handlers: AttemptHandler[] = kind === 'source-hoist'
          ? [{ stop: 'max_tokens', inputTokens: 777 }, { stop: 'refusal', inputTokens: 1234 }]
          : [{ stop: 'refusal' }];
        if (stripped) handlers.push({ error: Object.assign(new Error('thinking blocks cannot be modified'), {
          type: 'invalid_request', httpStatus: 400, retryable: false,
        }) });
        handlers.push(rejection);
        const mock = flexibleMembrane(handlers);
        const membrane = mock.membrane as unknown as { complete: (request: NormalizedRequest) => Promise<unknown> };
        const complete = membrane.complete;
        let monotonicTime = 100;
        membrane.complete = async request => {
          try {
            return await complete(request);
          } finally { monotonicTime += 37.25; }
        };
        const fx = await fixture(mock.membrane, options(kind, 1_000_000));
        if (kind !== 'expansion') hoistableChunk(fx);
        if (stripped) {
          for (const entry of fx.strategy.summariesView()) entry.responseContent = carrierBlocks(entry.id, entry.content);
          fx.strategy.flushSummaries();
          const seam = fx.strategy as unknown as {
            prepareCompressionCandidate(request: NormalizedRequest, label: string): NormalizedRequest;
          };
          const prepare = seam.prepareCompressionCandidate;
          seam.prepareCompressionCandidate = function (request, curveLabel) {
            const prepared = prepare.call(this, request, curveLabel);
            if (curveLabel === label(kind)) prepared.messages.push({
              ...prepared.messages[0]!,
              content: carrierBlocks('standalone', '').slice(0, 2),
            });
            return prepared;
          };
        }
        try {
          const now = performance.now;
          let logs: Awaited<ReturnType<typeof capture>>;
          performance.now = () => monotonicTime;
          try { logs = await capture(fx); }
          finally { performance.now = now; }
          const curves = logs.filter(log => log.event === 'compression:curve-attempt' && log.metadata?.curveLabel === label(kind));
          assert.equal(curves.length, 1);
          const trace = curves[0]?.metadata;
          assert.equal(trace?.outcome, 'provider_error');
          assert.ok(trace);
          assert.deepEqual(Object.keys(trace).sort(), [
            'curveLabel', 'recallIds', 'recallLevels', 'leafCoverageHash', 'requestHash',
            'messageCount', 'estimatedTokens', 'latencyMs', 'persisted', 'outcome',
            'errorType', 'admittedTokens', 'budgetTokens', 'admission',
            ...(kind === 'expansion' ? ['expandedParentId', 'expandedChildIds'] : []),
          ].sort());
          assert.equal(trace.errorType, 'invalid_request');
          assert.equal(trace.latencyMs, stripped ? 74.5 : 37.25,
            'exact monotonic elapsed time, including the carrier-rejected call');
          assert.equal(trace.persisted, false);
          assert.equal(trace.messageCount, mock.calls.at(-1)!.request.messages.length);
          assert.equal(trace.requestHash, createHash('sha256').update(JSON.stringify(mock.calls.at(-1)!.request)).digest('hex'));
          if (stripped) {
            assert.equal(mock.calls.at(-1)!.request.messages.length,
              mock.calls.at(-2)!.request.messages.length - 1, 'stripping removes the carrier-only message');
          }
          const estimator = fx.strategy as unknown as { estimateCompressionRequestTokens(request: NormalizedRequest): number };
          assert.equal(trace.estimatedTokens, estimator.estimateCompressionRequestTokens(mock.calls.at(-1)!.request));
          assert.equal(trace.admittedTokens, trace.admission?.admittedTokens);
          assert.equal(trace.budgetTokens, trace.admission?.budgetTokens);
          const attempts = logs.filter(log => log.event === 'compression:attempt' && log.metadata?.curveLabel === label(kind));
          assert.equal(attempts.length, 1);
          const { chunk_message_ids, chunk_hash, model, ...attempt } = attempts[0]!.metadata!;
          assert.deepEqual(attempt, trace);
          assert.deepEqual(chunk_message_ids, fx.target.messages.map(m => m.id));
          assert.equal(typeof chunk_hash, 'string');
          assert.equal(typeof model, 'string');
          assert.equal(trace?.admission?.disposition, 'provider_attempt');
          assert.equal(trace?.admission?.baseProviderInputTokens, kind === 'source-hoist' ? 1234 : 100);
          assert.equal(trace?.admission?.baseCurveLabel, baseLabel(kind));
          assert.equal(mock.calls.length, handlers.length);
          assert.ok(!JSON.stringify(quarantineEvents(fx.manager)).includes('baseProviderInputTokens'));
        } finally { fx.manager.close(); }
      });
    }
  });
});

describe('prepared tool-prose mode rewrite', () => {
  after(cleanup);
  it('prepares newly constructed result text before recording the rewrite hash', async () => {
    const payload = 'W'.repeat(5000);
    const mock = scriptedMembrane(['refusal', 'refusal']);
    const fx = await fixture(mock.membrane, {
      compressionRefusalCurveFallbacks: 0,
      compressionToolProseFallback: {
        intoTool: 'journal', field: 'content', minChars: 100, fromTools: ['skip_reply'],
        result: 'data:image/png;base64,' + payload,
      },
    });
    fx.manager.setToolDefinitions(['journal', 'skip_reply'].map(name => ({
      name, description: name, inputSchema: { type: 'object' },
    })));
    fx.target.messages = fx.target.messages.map((m, i) => ({
      ...m, participant: i ? 'User' : 'Claude',
      content: i ? [{ type: 'tool_result', toolUseId: 't', content: '{"skipped":true}' } as ContentBlock]
        : [{ type: 'tool_use', id: 't', name: 'skip_reply', input: { reason: 'note '.repeat(100) } } as ContentBlock],
    }));
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(mock.calls.length, 2);
    assert.ok(JSON.stringify(mock.calls[1].request).includes('omitted from compression prompt'));
    assert.ok(!JSON.stringify(mock.calls[1].request).includes(payload));
    const exhausted = quarantineEvents(fx.manager).find(e => e.kind === 'exhausted') as {
      outcomes: Array<{ curveLabel: string; requestHash: string }>;
    };
    const outcome = exhausted.outcomes.find(o => o.curveLabel === 'tool-prose-hoist');
    assert.ok(outcome);
    assert.equal(outcome.requestHash, createHash('sha256').update(JSON.stringify(mock.calls[1].request)).digest('hex'));
    fx.manager.close();
  });
});

describe("a host's withdrawal of a compression call (CompressionWithdrawn)", () => {
  after(cleanup);

  // A subclass with a name of its own, as agent-framework's MaintenanceWithdrawnError
  // would be once it extends CompressionWithdrawn.
  class MaintenanceWithdrawnError extends CompressionWithdrawn {
    constructor() {
      super('zz maintenance call withdrawn');
      this.name = 'MaintenanceWithdrawnError';
    }
  }
  // A second copy of this package: no shared class, only the brand.
  const fromAnotherCopy = (): Error => Object.assign(new Error('zz withdrawn by another copy'), {
    [Symbol.for('@animalabs/context-manager:compression-withdrawn')]: true,
  });

  async function quiet<T>(work: () => Promise<T>): Promise<{ logs: string[]; result: PromiseSettledResult<T> }> {
    const logs: string[] = [];
    const original = console.error;
    console.error = (...parts: unknown[]) => { logs.push(parts.map(String).join(' ')); };
    try {
      const [result] = await Promise.allSettled([work()]);
      return { logs, result: result! };
    } finally {
      console.error = original;
    }
  }

  // Date.now reads a clock the test moves, for the work it runs.
  async function withClock<T>(clock: { now: number }, work: () => Promise<T>): Promise<T> {
    const real = Date.now;
    Date.now = () => clock.now;
    try {
      return await work();
    } finally {
      Date.now = real;
    }
  }

  // flexibleMembrane's answers, with a hook that runs as each call arrives, given the call's index.
  function hookedMembrane(handlers: AttemptHandler[], onCall: (index: number) => void) {
    const inner = flexibleMembrane(handlers);
    const complete = (inner.membrane as { complete(request: NormalizedRequest): Promise<unknown> }).complete;
    return {
      calls: inner.calls,
      membrane: {
        complete: async (request: NormalizedRequest) => {
          onCall(inner.calls.length);
          return complete(request);
        },
      } as never,
    };
  }

  const splitOptions = { compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true, compressionSplitFallback: true };
  const partSummary = { stop: 'end_turn' as const, text: 'zz a part summarized ' + 'detail '.repeat(20) };

  it('is rethrown unchanged by each rung of the ladder, recording no outcome and quarantining nothing', async () => {
    // A withdrawal that also carries a cancellation's type is still the host's own, and goes through as itself.
    const shapes = [() => new CompressionWithdrawn(), () => new MaintenanceWithdrawnError(), fromAnotherCopy, () => Object.assign(new MaintenanceWithdrawnError(), { type: 'abort' })];
    // The canonical call, the first and second recall fallbacks, and source-only after them.
    for (const at of [0, 1, 2, 3]) {
      for (const shape of shapes) {
        const withdrawn = shape();
        const handlers = [{ stop: 'refusal' as const }, { stop: 'end_turn' as const, text: '' }, { stop: 'end_turn' as const, text: '' }];
        const mock = flexibleMembrane([...handlers.slice(0, at), { error: withdrawn }]);
        const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 2, compressionSourceOnlyFallback: true });
        const { logs, result } = await quiet(() => fx.strategy.run(fx.target, managerContext(fx.manager)));
        assert.equal(result.status, 'rejected', `at ${at}`);
        assert.equal((result as PromiseRejectedResult).reason, withdrawn, `at ${at}: rethrown unchanged`);
        assert.equal(mock.calls.length, at + 1, `at ${at}: nothing after the withdrawal`);
        assert.equal(fx.target.compressed, false);
        assert.deepEqual(quarantineEvents(fx.manager), [], `at ${at}: nothing recorded`);
        assert.ok(!logs.some((line) => line.includes('Failed to compress chunk')), `at ${at}: not logged as a failure`);
        fx.manager.close();
      }
    }
  });

  it('is rethrown unchanged by the tool-prose rung, recording no outcome and quarantining nothing', async () => {
    for (const shape of [() => new CompressionWithdrawn(), () => new MaintenanceWithdrawnError(), fromAnotherCopy]) {
      const withdrawn = shape();
      // The canonical call refuses, so the tool-prose rung runs first; its call is withdrawn.
      const mock = flexibleMembrane([{ stop: 'refusal' }, { error: withdrawn }]);
      const fx = await fixture(mock.membrane, {
        compressionRefusalCurveFallbacks: 0,
        compressionToolProseFallback: { intoTool: 'journal', field: 'content', minChars: 100, fromTools: ['skip_reply'] },
      });
      fx.manager.setToolDefinitions(['journal', 'skip_reply'].map(name => ({
        name, description: name, inputSchema: { type: 'object' },
      })));
      fx.target.messages = fx.target.messages.map((m, i) => ({
        ...m, participant: i ? 'User' : 'Claude',
        content: i ? [{ type: 'tool_result', toolUseId: 't', content: '{"skipped":true}' } as ContentBlock]
          : [{ type: 'tool_use', id: 't', name: 'skip_reply', input: { reason: 'note '.repeat(100) } } as ContentBlock],
      }));
      const { logs, result } = await quiet(() => fx.strategy.run(fx.target, managerContext(fx.manager)));
      assert.equal(result.status, 'rejected');
      assert.equal((result as PromiseRejectedResult).reason, withdrawn, 'rethrown unchanged');
      assert.equal(mock.calls.length, 2, 'nothing after the withdrawal');
      const messagesOf = (call: number) => JSON.stringify((mock.calls[call]!.request as { messages: unknown }).messages);
      assert.ok(!messagesOf(0).includes('"journal"') && messagesOf(1).includes('"journal"'), 'the withdrawn call was the hoisted request');
      assert.equal(fx.target.compressed, false);
      assert.deepEqual(quarantineEvents(fx.manager), [], 'nothing recorded');
      assert.ok(!logs.some((line) => line.includes('Failed to compress chunk')), 'not logged as a failure');
      fx.manager.close();
    }
  });

  it('is rethrown by a split-stitch part, before it counts as an error', async () => {
    const withdrawn = new MaintenanceWithdrawnError();
    // The canonical call and source-only refuse, so the split rung runs; its first part is withdrawn.
    const mock = flexibleMembrane([{ stop: 'refusal' }, { stop: 'refusal' }, { error: withdrawn }]);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true, compressionSplitFallback: true });
    const { result } = await quiet(() => fx.strategy.run(fx.target, managerContext(fx.manager)));
    assert.equal(result.status, 'rejected');
    assert.equal((result as PromiseRejectedResult).reason, withdrawn);
    assert.equal(mock.calls.length, 3, 'the split part was the call withdrawn');
    assert.deepEqual(quarantineEvents(fx.manager), []);
    fx.manager.close();
  });

  it('gives a withdrawn split part\'s own stamp in the split call window back, and keeps the sent part\'s', async () => {
    const withdrawn = new MaintenanceWithdrawnError();
    // The canonical call and source-only refuse, so the split rung runs: its first part lands, and its second is withdrawn.
    // The clock moves a second as each call arrives, so each part's stamp, taken just before its call, is its own.
    const clock = { now: 1_800_000_000_000 };
    const sentAt: number[] = [];
    const mock = hookedMembrane([{ stop: 'refusal' }, { stop: 'refusal' }, partSummary, { error: withdrawn }], () => {
      sentAt.push(clock.now);
      clock.now += 1_000;
    });
    const fx = await fixture(mock.membrane, splitOptions);
    const { result } = await withClock(clock, () => quiet(() => fx.strategy.run(fx.target, managerContext(fx.manager))));
    assert.equal((result as PromiseRejectedResult).reason, withdrawn);
    assert.equal(mock.calls.length, 4, 'the premise: one part was sent before the next was withdrawn');
    assert.notEqual(sentAt[2], sentAt[3], 'the premise: the two parts were sent at different times');
    assert.deepEqual(fx.strategy.splitWindowView(), [sentAt[2]], 'the window keeps the sent part\'s stamp and gives the withdrawn part\'s back');
    assert.deepEqual(quarantineEvents(fx.manager), []);
    fx.manager.close();
  });

  it('lets a later split send parts that a withdrawn part\'s stamp would have refused at a low window cap', async () => {
    const withdrawn = new MaintenanceWithdrawnError();
    // The first run's split sends one part and has its second withdrawn. The second run resumes at the split, since
    // the family's progress keeps the canonical's and source-only's refusals, and its split sends two parts. A split
    // rung starts only when its window has room for a whole attempt, here two calls of the three allowed in ten
    // minutes, so the second run starts only if the withdrawn part's stamp left the window.
    const mock = flexibleMembrane([
      { stop: 'refusal' }, { stop: 'refusal' }, partSummary, { error: withdrawn },
      partSummary, partSummary,
    ]);
    const fx = await fixture(mock.membrane, { ...splitOptions, compressionSplitMaxCallsPer10Min: 3, compressionSplitMaxCallsPerChunk: 2 });
    const first = await quiet(() => fx.strategy.run(fx.target, managerContext(fx.manager)));
    assert.equal((first.result as PromiseRejectedResult).reason, withdrawn);
    assert.equal(mock.calls.length, 4, 'the premise: the first run sent one part before the next was withdrawn');
    const retry = { ...fx.target, compressed: false };
    const second = await quiet(() => fx.strategy.run(retry, managerContext(fx.manager)));
    assert.equal(second.result.status, 'fulfilled');
    assert.equal(mock.calls.length, 6, 'the later split sent both its parts, and nothing else was asked again');
    assert.equal(retry.compressed, true, 'and compressed the chunk');
    assert.equal(fx.strategy.splitWindowView().length, 3, 'the first run\'s sent part and the later split\'s two fill the window');
    assert.deepEqual(quarantineEvents(fx.manager), []);
    fx.manager.close();
  });

  it('removes no other part\'s stamp when the window dropped the withdrawn part\'s own while its call was out', async () => {
    const withdrawn = new MaintenanceWithdrawnError();
    // The canonical call and source-only refuse, so the split rung runs, and its first part is withdrawn. While that
    // call is out, more than ten minutes pass and another split run starts, as a tick can after a branch reload clears
    // the pending compression. Only a split run's start prunes the window: that one drops this part's stamp and adds
    // its own part's.
    const clock = { now: 1_800_000_000_000 };
    let fx!: Fixture;
    let othersStamp = 0;
    const mock = hookedMembrane([{ stop: 'refusal' }, { stop: 'refusal' }, { error: withdrawn }], (index) => {
      if (index !== 2) return;
      clock.now += 11 * 60_000;
      othersStamp = clock.now;
      fx.strategy.setSplitWindow([othersStamp]);
    });
    fx = await fixture(mock.membrane, splitOptions);
    const { result } = await withClock(clock, () => quiet(() => fx.strategy.run(fx.target, managerContext(fx.manager))));
    assert.equal((result as PromiseRejectedResult).reason, withdrawn);
    assert.equal(mock.calls.length, 3, 'the premise: the split\'s first part was the call withdrawn');
    assert.deepEqual(fx.strategy.splitWindowView(), [othersStamp], 'the refund removes no stamp it did not add');
    fx.manager.close();
  });

  it('leaves the family free: a later call compresses the chunk', async () => {
    const mock = flexibleMembrane([{ stop: 'refusal' }, { error: new CompressionWithdrawn() }, { stop: 'end_turn', text: 'zz summary of the chunk' }]);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 1 });
    await quiet(() => fx.strategy.run(fx.target, managerContext(fx.manager)));
    const retry = { ...fx.target, compressed: false };
    await fx.strategy.run(retry, managerContext(fx.manager));
    assert.equal(mock.calls.length, 3, 'nothing suppressed the retry');
    assert.equal(retry.compressed, true, 'the later call compressed the chunk');
    assert.ok(fx.strategy.summariesView().some((s) => s.level === 1 && String(s.content).includes('zz summary of the chunk')), 'its L1 is kept');
    assert.deepEqual(quarantineEvents(fx.manager), []);
    fx.manager.close();
  });

  it('is rethrown to a waiter coalesced on the same chunk, which records nothing either', async () => {
    const withdrawn = new MaintenanceWithdrawnError();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const membrane = { complete: async () => { calls++; await gate; throw withdrawn; } };
    const fx = await fixture(membrane as never);
    const ctx = managerContext(fx.manager);
    const { logs, result } = await quiet(async () => {
      const producer = fx.strategy.run(fx.target, ctx);
      const waiter = fx.strategy.run(fx.target, ctx);
      release();
      return Promise.allSettled([producer, waiter]);
    });
    const [producer, waiter] = (result as PromiseFulfilledResult<PromiseSettledResult<void>[]>).value;
    assert.equal(calls, 1, 'the waiter made no call of its own');
    assert.equal((producer as PromiseRejectedResult).reason, withdrawn);
    assert.equal((waiter as PromiseRejectedResult).reason, withdrawn, 'the waiter rethrows the same withdrawal');
    assert.deepEqual(quarantineEvents(fx.manager), []);
    assert.ok(!logs.some((line) => line.includes('Failed to compress chunk')), 'and nobody logs it as a failure');
    fx.manager.close();
  });

  it('treats an error that is only named CompressionWithdrawn, without the brand, as a failure', async () => {
    const named = Object.assign(new Error('zz not really withdrawn'), { name: 'CompressionWithdrawn' });
    const mock = flexibleMembrane([{ error: named }]);
    const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
    const { logs, result } = await quiet(() => fx.strategy.run(fx.target, managerContext(fx.manager)));
    assert.equal((result as PromiseRejectedResult).reason, named);
    assert.ok(logs.some((line) => line.includes('Failed to compress chunk')), 'reported as the failure it is');
    fx.manager.close();
  });

  it('names itself and says what it is by default', () => {
    const withdrawn = new CompressionWithdrawn();
    assert.equal(withdrawn.name, 'CompressionWithdrawn');
    assert.equal(withdrawn.message, 'compression call withdrawn by the host');
    assert.ok(withdrawn instanceof Error);
  });

  it('says withdrawn, not error, in the opt-in compression log', async () => {
    const log = `${freshPath()}-calls.jsonl`;
    const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = log;
    try {
      const mock = flexibleMembrane([{ error: new MaintenanceWithdrawnError() }]);
      const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
      await quiet(() => fx.strategy.run(fx.target, managerContext(fx.manager)));
      fx.manager.close();
      const receipts = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => entry.operation === 'compress_l1' && entry.event === undefined);
      assert.equal(receipts.length, 1, 'one receipt for the call');
      assert.equal((receipts[0]!.metadata as Record<string, unknown>).withdrawn, true);
      assert.ok(!('error' in receipts[0]!), 'and no error');
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
      rmSync(log, { force: true });
    }
  });

  it('says withdrawn in the opt-in compression log when the branch moved while the withdrawn call was out', async () => {
    const log = `${freshPath()}-calls.jsonl`;
    const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = log;
    try {
      let move!: () => Promise<void>;
      const membrane = { complete: async () => { await move(); throw new MaintenanceWithdrawnError(); } } as never;
      const fx = await fixture(membrane, { compressionRefusalCurveFallbacks: 0 });
      const main = fx.manager.currentBranch().name;
      const fork = fx.manager.getStore().createBranchAt('zz-withdrawn-fork', main, fx.manager.getStore().currentSequence()).name;
      move = () => fx.manager.switchBranch(fork);
      const { result } = await quiet(() => fx.strategy.run(fx.target, managerContext(fx.manager)));
      // The premise: the branch moved during the call, so the result is discarded, not rethrown.
      assert.equal(fx.manager.currentBranch().name, fork);
      assert.equal(result.status, 'fulfilled');
      fx.manager.close();
      const entries = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
      const receipts = entries.filter((entry) => entry.operation === 'compress_l1' && entry.event === undefined);
      assert.equal(receipts.length, 1, 'one receipt for the call');
      assert.equal((receipts[0]!.metadata as Record<string, unknown>).withdrawn, true);
      assert.ok(!('error' in receipts[0]!), 'and no error');
      const discards = entries.filter((entry) => entry.event === 'compression:branch-result-discarded');
      assert.deepEqual(discards.map((entry) => (entry.metadata as Record<string, unknown>).phase), ['canonical_withdrawn'], 'the discard names the withdrawal, not an error');
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
      rmSync(log, { force: true });
    }
  });

  // A later rung's call on a moved branch: its withdrawal propagates as it is to the call's catch, which marks the
  // receipt withdrawn, while an abort there is discarded by the ladder under that rung's own label.
  for (const kind of ['withdrawal', 'abort'] as const) {
    it(`logs a later rung's ${kind} on a branch that moved while its call was out ${kind === 'withdrawal' ? 'as withdrawn' : 'under that rung'}`, async () => {
      const log = `${freshPath()}-calls.jsonl`;
      const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      process.env.CONTEXT_MANAGER_COMPRESSION_LOG = log;
      try {
        let move!: () => Promise<void>;
        let calls = 0;
        const membrane = {
          complete: async () => {
            calls++;
            if (calls === 1) return response('refusal');
            await move();
            throw kind === 'withdrawal'
              ? new MaintenanceWithdrawnError()
              : Object.assign(new Error('zz aborted'), { name: 'AbortError' });
          },
        } as never;
        const fx = await fixture(membrane, { compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true });
        const main = fx.manager.currentBranch().name;
        const fork = fx.manager.getStore().createBranchAt(`zz-${kind}-fork`, main, fx.manager.getStore().currentSequence()).name;
        move = () => fx.manager.switchBranch(fork);
        const { result } = await quiet(() => fx.strategy.run(fx.target, managerContext(fx.manager)));
        // The premises: the canonical call was refused and the source-only rung's call met the move.
        assert.equal(calls, 2);
        assert.equal(fx.manager.currentBranch().name, fork);
        assert.equal(result.status, 'fulfilled');
        fx.manager.close();
        const entries = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
        const receipts = entries.filter((entry) => entry.operation === 'compress_l1' && entry.event === undefined);
        assert.equal(receipts.length, 1, 'one receipt for the call');
        const discards = entries.filter((entry) => entry.event === 'compression:branch-result-discarded');
        const phases = discards.map((entry) => (entry.metadata as Record<string, unknown>).phase);
        if (kind === 'withdrawal') {
          assert.equal((receipts[0]!.metadata as Record<string, unknown>).withdrawn, true);
          assert.ok(!('error' in receipts[0]!), 'and no error');
          assert.deepEqual(phases, ['canonical_withdrawn'], 'the call discards it as a withdrawal');
        } else {
          assert.ok(!('withdrawn' in (receipts[0]!.metadata as Record<string, unknown>)), 'an abort is no withdrawal');
          assert.deepEqual(phases, ['source-only-final:error'], 'the ladder discards it under the rung that met it');
        }
      } finally {
        if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
        rmSync(log, { force: true });
      }
    });
  }

  it('puts the chunk back at the head of the queue when tick is withdrawn', async () => {
    const withdrawn = new CompressionWithdrawn();
    const mock = flexibleMembrane([{ error: withdrawn }]);
    const fx = await fixture(mock.membrane);
    // A chunk past the seeded L1s, so no guard drops it before the call.
    const covered = new Set(fx.ids.slice(0, 8));
    const chunk = fx.strategy.chunksView().find((c) => c.messages.length > 0 && c.messages.every((m) => !covered.has(m.id)));
    assert.ok(chunk, 'the fixture has a chunk no L1 covers');
    fx.strategy.queueOnly(chunk.index);
    const { logs, result } = await quiet(() => fx.strategy.tick(managerContext(fx.manager)));
    assert.equal(result.status, 'rejected');
    assert.equal((result as PromiseRejectedResult).reason, withdrawn);
    assert.deepEqual(fx.strategy.queueView(), [chunk.index]);
    assert.ok(!logs.some((line) => line.includes('Failed to compress chunk')));
    fx.manager.close();
  });

  it('leaves a withdrawn chunk queued once when a rebuild during the call has queued it again', async () => {
    // The fixture's seeded L1s would let the dedup guard drop the head chunk without a call, so this
    // store has none: the queue's own head is attempted.
    const withdrawn = new CompressionWithdrawn();
    let manager!: ContextManager;
    let head = -1;
    let requeuedDuringCall = false;
    const strategy = new ProbeStrategy({
      compressionModel: MODEL, targetChunkTokens: 100, recentWindowTokens: 0, headWindowTokens: 0,
      autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99,
    });
    const membrane = {
      complete: async () => {
        // A message arrives while the call is out, and the rebuild it starts queues the pending chunks again.
        manager.addMessage('User', [text('zz arrives mid-call ' + 'word '.repeat(10))]);
        requeuedDuringCall = strategy.queueView().includes(head);
        throw withdrawn;
      },
    };
    manager = await ContextManager.open({ path: freshPath(), strategy, membrane: membrane as never });
    for (let i = 0; i < 14; i++) manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`raw-${i} ` + 'substantive '.repeat(18))]);
    head = strategy.queueView()[0]!;
    assert.ok(head !== undefined, 'a chunk is queued');
    const { result } = await quiet(() => strategy.tick(managerContext(manager)));
    assert.equal((result as PromiseRejectedResult).reason, withdrawn);
    assert.ok(requeuedDuringCall, 'the rebuild during the call queued the chunk again');
    const queue = strategy.queueView();
    assert.equal(queue.filter((index) => index === head).length, 1, `queued once: ${JSON.stringify(queue)}`);
    manager.close();
  });

  /** A store with no seeded L1s, so the queue's own head is attempted; complete is the membrane's whole behaviour. */
  async function ownStore(complete: (manager: ContextManager, strategy: ProbeStrategy) => Promise<never>, config: { adaptiveResolution?: boolean; compressionRefusalCurveFallbacks?: number } = {}) {
    let manager!: ContextManager;
    const strategy = new ProbeStrategy({
      compressionModel: MODEL, targetChunkTokens: 100, recentWindowTokens: 0, headWindowTokens: 0,
      autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99, ...config,
    });
    manager = await ContextManager.open({ path: freshPath(), strategy, membrane: { complete: () => complete(manager, strategy) } as never });
    for (let i = 0; i < 14; i++) manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`raw-${i} ` + 'substantive '.repeat(18))]);
    return { manager, strategy };
  }

  it('puts a withdrawn chunk back ahead of the chunks queued behind it', async () => {
    const withdrawn = new CompressionWithdrawn();
    const { manager, strategy } = await ownStore(async () => { throw withdrawn; });
    const before = strategy.queueView();
    assert.ok(before.length > 1, `several chunks are queued: ${JSON.stringify(before)}`);
    const { result } = await quiet(() => strategy.tick(managerContext(manager)));
    assert.equal((result as PromiseRejectedResult).reason, withdrawn);
    assert.deepEqual(strategy.queueView(), before, 'the head is back at the head, the rest in their order');
    manager.close();
  });

  it('moves a withdrawn chunk back to the head, once, when something queued it again at the tail during the call without a rebuild', async () => {
    const withdrawn = new CompressionWithdrawn();
    let head = -1;
    let during: number[] = [];
    const { manager, strategy } = await ownStore(async (_m, s) => {
      // As a plan's demand does (handleProducedOps): at the tail, with no rebuild.
      s.queueAtTail(head);
      during = s.queueView();
      throw withdrawn;
    });
    const before = strategy.queueView();
    head = before[0]!;
    const { result } = await quiet(() => strategy.tick(managerContext(manager)));
    assert.equal((result as PromiseRejectedResult).reason, withdrawn);
    // The premise: other chunks were queued, and the chunk was queued again behind them.
    assert.ok(during.length > 1 && during.at(-1) === head && during.indexOf(head) === during.length - 1, `queued again at the tail: ${JSON.stringify(during)}`);
    assert.deepEqual(strategy.queueView(), before, 'back at the head, once, the rest in their order');
    manager.close();
  });

  it('puts a chunk whose call failed for another reason behind the chunks that haven\'t failed', async () => {
    const failure = new Error('zz provider refused');
    const { manager, strategy } = await ownStore(async () => { throw failure; }, { compressionRefusalCurveFallbacks: 0 });
    const head = strategy.queueView()[0]!;
    assert.ok(strategy.queueView().length >= 2, 'the premise: chunks are queued behind it');
    const { result } = await quiet(() => strategy.tick(managerContext(manager)));
    assert.equal((result as PromiseRejectedResult).reason, failure);
    assert.equal(strategy.queueView().at(-1), head, `put back behind the others: ${JSON.stringify(strategy.queueView())}`);
    manager.close();
  });

  it('leaves a withdrawn chunk out of the queue when a hold placed during the call keeps the rebuild from queuing it', async () => {
    const withdrawn = new CompressionWithdrawn();
    let held: string[] = [];
    let head = -1;
    const { manager, strategy } = await ownStore(async (m, s) => {
      // A surgery's hold lands while the call is out; the host withdraws the call, and a message's arrival rebuilds.
      held = s.chunksView()[head]!.messages.map((message) => message.id);
      m.holdCompression(held, { timeoutMs: 60_000 });
      m.addMessage('User', [text('zz arrives mid-call ' + 'word '.repeat(10))]);
      throw withdrawn;
    });
    head = strategy.queueView()[0]!;
    const { result } = await quiet(() => strategy.tick(managerContext(manager)));
    assert.equal((result as PromiseRejectedResult).reason, withdrawn);
    assert.ok(!strategy.queueView().includes(head), `the held chunk stays out: ${JSON.stringify(strategy.queueView())}`);
    manager.releaseCompression(held);
    manager.addMessage('User', [text('zz after the release ' + 'word '.repeat(10))]);
    assert.ok(strategy.queueView().includes(head), 'the rebuild after the release queues it again');
    manager.close();
  });

  it('puts a withdrawn chunk back at the head when a preview ran while the call was out', async () => {
    const withdrawn = new CompressionWithdrawn();
    let previewed = false;
    let rebuildsDuring = 0;
    let during: number[] = [];
    let rebuilds = 0;
    const { manager, strategy } = await ownStore(async (m, s) => {
      // A host previews its context while the call is out: the preview's dry
      // run rebuilds the chunk table, then puts the table and the queue back.
      const before = rebuilds;
      previewed = m.previewContext({ maxTokens: 100_000, reserveForResponse: 0 } as never) !== null;
      rebuildsDuring = rebuilds - before;
      during = s.queueView();
      throw withdrawn;
    }, { adaptiveResolution: true });
    const probe = strategy as unknown as { rebuildChunks(store: unknown): void };
    const rebuild = probe.rebuildChunks.bind(strategy);
    probe.rebuildChunks = (store) => { rebuilds++; rebuild(store); };
    const head = strategy.queueView()[0]!;
    const { result } = await quiet(() => strategy.tick(managerContext(manager)));
    assert.equal((result as PromiseRejectedResult).reason, withdrawn);
    // The premise: the preview ran a rebuild during the call, and left the queue as tick had it, without the chunk.
    assert.ok(previewed, 'the preview ran');
    assert.ok(rebuildsDuring > 0, 'the preview rebuilt the chunk table');
    assert.ok(!during.includes(head), `the chunk was out of the queue during the call: ${JSON.stringify(during)}`);
    assert.equal(strategy.queueView()[0], head, `back at the head: ${JSON.stringify(strategy.queueView())}`);
    manager.close();
  });

  it('stops the speculative drain quietly', async () => {
    const mock = flexibleMembrane([{ error: new MaintenanceWithdrawnError() }]);
    const fx = await fixture(mock.membrane);
    const covered = new Set(fx.ids.slice(0, 8));
    const chunk = fx.strategy.chunksView().find((c) => c.messages.length > 0 && c.messages.every((m) => !covered.has(m.id)))!;
    fx.strategy.queueOnly(chunk.index);
    const { logs } = await quiet(async () => {
      fx.strategy.drain(managerContext(fx.manager));
      // Until the call is made and the chunk is back (the queue is empty while the call is out),
      // then one more turn of the event loop, for the drain's own handling of the rejection.
      const deadline = Date.now() + 10_000;
      while (!(mock.calls.length === 1 && fx.strategy.queueView().length === 1)) {
        assert.ok(Date.now() < deadline, 'the drain settles');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(mock.calls.length, 1, 'the drain made the call');
    assert.ok(!logs.some((line) => line.includes('speculative-drain error')), logs.join('\n'));
    assert.deepEqual(fx.strategy.queueView(), [chunk.index]);
    fx.manager.close();
  });

  it('leaves a withdrawn merge at the head of its queue, with no rejection recorded', async () => {
    const withdrawn = Object.assign(new MaintenanceWithdrawnError(), { retryable: false, type: 'zz_withdrawn' });
    const mock = flexibleMembrane([{ error: withdrawn }]);
    const fx = await fixture(mock.membrane, { hierarchical: true });
    fx.strategy.clearQueues();
    // Two L1s no L2 has merged yet, past the fixture's seeded tree.
    const a = summary('L1-300', 1, [fx.ids[8]!, fx.ids[9]!], fx.ids[8]!, fx.ids[9]!);
    const b = summary('L1-301', 1, [fx.ids[10]!, fx.ids[11]!], fx.ids[10]!, fx.ids[11]!);
    fx.strategy.seed(a);
    fx.strategy.seed(b);
    fx.strategy.enqueueMergeForStress(2, [a.id, b.id]);
    const before = fx.strategy.mergeQueueView();
    const { logs, result } = await quiet(() => fx.strategy.tick(managerContext(fx.manager)));
    assert.equal(mock.calls.length, 1, 'the merge made its call');
    assert.equal(result.status, 'rejected');
    assert.equal((result as PromiseRejectedResult).reason, withdrawn);
    assert.deepEqual(fx.strategy.mergeQueueView(), before);
    // Even carrying retryable: false and a type, as a non-retryable provider error does, it isn't recorded.
    assert.equal(fx.strategy.getMergeQuarantineStatus().count, 0);
    assert.ok(!logs.some((line) => line.includes('Failed to merge summaries')));
    fx.manager.close();
  });

  it('builds no run of failures on a merge however often it is withdrawn, even shaped like a retryable server error', async () => {
    const withdrawn = Object.assign(new MaintenanceWithdrawnError(), { retryable: true, type: 'server' });
    const mock = flexibleMembrane([{ error: withdrawn }]);
    const fx = await fixture(mock.membrane, { hierarchical: true });
    fx.strategy.clearQueues();
    const a = summary('L1-300', 1, [fx.ids[8]!, fx.ids[9]!], fx.ids[8]!, fx.ids[9]!);
    const b = summary('L1-301', 1, [fx.ids[10]!, fx.ids[11]!], fx.ids[10]!, fx.ids[11]!);
    fx.strategy.seed(a);
    fx.strategy.seed(b);
    fx.strategy.enqueueMergeForStress(2, [a.id, b.id]);
    const before = fx.strategy.mergeQueueView();
    const limit = AutobiographicalStrategy.COMPRESSION_PERSISTENT_FAILURES;
    for (let i = 0; i < limit + 8; i++) await quiet(() => fx.strategy.tick(managerContext(fx.manager)));
    assert.equal(mock.calls.length, limit + 8, 'each tick made the merge call');
    assert.deepEqual(fx.strategy.mergeQueueView(), before, 'the merge is still at the head');
    assert.equal(fx.strategy.getMergeQuarantineStatus().count, 0, 'nothing quarantined');
    assert.equal((fx.strategy as unknown as { mergeFailureRuns: Map<string, unknown> }).mergeFailureRuns.size, 0, 'no run of failures');
    fx.manager.close();
  });

  it('rethrows a merge\'s withdrawal shaped like a carrier rejection, without the stripped retry', async () => {
    // A 400 invalid_request carries its type, which makes it a request-attributable rejection: the stripped retry's
    // other precondition.
    const carrierShape = { httpStatus: 400, type: 'invalid_request', message: 'invalid_request: thinking blocks cannot be modified' };
    // A merge whose prior recall pairs carry reasoning, since the summaries before its span answer with it: the
    // stripped retry's precondition.
    const carrierMerge = async (handlers: AttemptHandler[]) => {
      const mock = flexibleMembrane(handlers);
      const fx = await fixture(mock.membrane, { hierarchical: true });
      fx.strategy.clearQueues();
      for (const entry of fx.strategy.summariesView()) entry.responseContent = carrierBlocks(entry.id, entry.content);
      fx.strategy.flushSummaries();
      const a = summary('L1-300', 1, [fx.ids[8]!, fx.ids[9]!], fx.ids[8]!, fx.ids[9]!);
      const b = summary('L1-301', 1, [fx.ids[10]!, fx.ids[11]!], fx.ids[10]!, fx.ids[11]!);
      fx.strategy.seed(a);
      fx.strategy.seed(b);
      fx.strategy.enqueueMergeForStress(2, [a.id, b.id]);
      const before = fx.strategy.mergeQueueView();
      const { logs, result } = await quiet(() => fx.strategy.tick(managerContext(fx.manager)));
      return { mock, fx, before, logs, result };
    };
    // The premise: without the brand, this shape is a transport rejection of the carriers, which gets the stripped retry.
    const control = await carrierMerge([
      { error: Object.assign(new Error(), carrierShape) },
      { stop: 'end_turn', text: 'zz the merge summarized ' + 'detail '.repeat(20) },
    ]);
    assert.equal(control.mock.calls.length, 2, 'the premise: unbranded, this shape gets the stripped retry');
    assert.ok(control.logs.some((line) => line.includes('transport rejected reasoning carriers')), 'the premise: unbranded, it is taken for a transport rejection');
    control.fx.manager.close();

    const withdrawn = Object.assign(new MaintenanceWithdrawnError(), carrierShape);
    const { mock, fx, before, logs, result } = await carrierMerge([{ error: withdrawn }]);
    assert.ok(JSON.stringify(mock.calls[0]!.request.messages).includes('"thinking"'), 'the premise: the merge request carries reasoning');
    assert.equal((result as PromiseRejectedResult).reason, withdrawn, 'rethrown unchanged');
    assert.equal(mock.calls.length, 1, 'no stripped retry');
    assert.ok(!logs.some((line) => line.includes('transport rejected reasoning carriers')), 'not taken for a transport rejection');
    assert.deepEqual(fx.strategy.mergeQueueView(), before);
    fx.manager.close();
  });

  it('says withdrawn, not error, in a merge receipt in the opt-in compression log', async () => {
    const log = `${freshPath()}-merge-calls.jsonl`;
    const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = log;
    try {
      const mock = flexibleMembrane([{ error: new MaintenanceWithdrawnError() }]);
      const fx = await fixture(mock.membrane, { hierarchical: true });
      fx.strategy.clearQueues();
      const a = summary('L1-300', 1, [fx.ids[8]!, fx.ids[9]!], fx.ids[8]!, fx.ids[9]!);
      const b = summary('L1-301', 1, [fx.ids[10]!, fx.ids[11]!], fx.ids[10]!, fx.ids[11]!);
      fx.strategy.seed(a);
      fx.strategy.seed(b);
      fx.strategy.enqueueMergeForStress(2, [a.id, b.id]);
      await quiet(() => fx.strategy.tick(managerContext(fx.manager)));
      fx.manager.close();
      const receipts = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => entry.operation === 'merge_l2' && entry.event === undefined);
      assert.equal(receipts.length, 1, 'one receipt for the merge call');
      assert.equal((receipts[0]!.metadata as Record<string, unknown>).withdrawn, true);
      assert.ok(!('error' in receipts[0]!), 'and no error');
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
      rmSync(log, { force: true });
    }
  });

  // A host's cancellation of a call already out, by a signal it combined with
  // the one the strategy passes: membrane rejects the call with a
  // cancellation, typed `abort` or named `AbortError` (#241).
  // Membrane's own, an AbortError, and membrane's from another copy of the package, which is no instance of this copy's MembraneError.
  const cancellations = [
    () => abortError(),
    () => new DOMException('The operation was aborted.', 'AbortError'),
    () => Object.assign(new Error('Request was aborted'), { name: 'MembraneError', type: 'abort', retryable: false }),
  ];

  it("takes a host's cancellation of a call as its withdrawal at each rung: rethrown as itself, recording no outcome", async () => {
    // The canonical call, the first and second recall fallbacks, and source-only after them.
    for (const at of [0, 1, 2, 3]) {
      for (const shape of cancellations) {
        const cancelled = shape();
        const handlers = [{ stop: 'refusal' as const }, { stop: 'end_turn' as const, text: '' }, { stop: 'end_turn' as const, text: '' }];
        const mock = flexibleMembrane([...handlers.slice(0, at), { error: cancelled }]);
        const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 2, compressionSourceOnlyFallback: true });
        const { logs, result } = await quiet(() => fx.strategy.run(fx.target, managerContext(fx.manager)));
        assert.equal(result.status, 'rejected', `at ${at}`);
        assert.equal((result as PromiseRejectedResult).reason, cancelled, `at ${at}: rethrown as itself`);
        assert.equal(mock.calls.length, at + 1, `at ${at}: nothing after the cancellation`);
        assert.equal(fx.target.compressed, false);
        assert.deepEqual(quarantineEvents(fx.manager), [], `at ${at}: nothing recorded`);
        assert.ok(!logs.some((line) => line.includes('Failed to compress chunk')), `at ${at}: not logged as a failure`);
        fx.manager.close();
      }
    }
  });

  it("takes a host's cancellation of a split-stitch part as its withdrawal: rethrown as itself, counted as neither a call nor an error", async () => {
    // The canonical call and source-only refuse, so the split rung runs; its first part is cancelled.
    const cancelled = abortError();
    const mock = flexibleMembrane([{ stop: 'refusal' }, { stop: 'refusal' }, { error: cancelled }]);
    const fx = await fixture(mock.membrane, splitOptions);
    const { logs, result } = await quiet(() => fx.strategy.run(fx.target, managerContext(fx.manager)));
    assert.equal(result.status, 'rejected');
    assert.equal((result as PromiseRejectedResult).reason, cancelled, 'rethrown as itself');
    assert.equal(mock.calls.length, 3, 'the split part was the call cancelled');
    const split = fx.strategy as unknown as { lastSplitAttempted?: { calls: number; errors: number }; splitCallTimes: number[] };
    assert.deepEqual(
      { calls: split.lastSplitAttempted?.calls, errors: split.lastSplitAttempted?.errors },
      { calls: 0, errors: 0 },
      'the part counts as neither a call nor an error',
    );
    assert.deepEqual(split.splitCallTimes, [], 'its slot in the call window went back');
    assert.deepEqual(quarantineEvents(fx.manager), []);
    assert.ok(!logs.some((line) => line.includes('split-stitch abandoned')), 'the split was not abandoned on it');
    fx.manager.close();
  });

  it("puts the chunk back at the head of the queue when the host cancels tick's call", async () => {
    const cancelled = abortError();
    const mock = flexibleMembrane([{ error: cancelled }]);
    const fx = await fixture(mock.membrane);
    // A chunk past the seeded L1s, so no guard drops it before the call.
    const covered = new Set(fx.ids.slice(0, 8));
    const chunk = fx.strategy.chunksView().find((c) => c.messages.length > 0 && c.messages.every((m) => !covered.has(m.id)));
    assert.ok(chunk, 'the fixture has a chunk no L1 covers');
    fx.strategy.queueOnly(chunk.index);
    const { logs, result } = await quiet(() => fx.strategy.tick(managerContext(fx.manager)));
    assert.equal(result.status, 'rejected');
    assert.equal((result as PromiseRejectedResult).reason, cancelled, 'rethrown as itself');
    assert.deepEqual(fx.strategy.queueView(), [chunk.index]);
    assert.ok(!logs.some((line) => line.includes('Failed to compress chunk')));
    fx.manager.close();
  });

  it("stops the speculative drain quietly when the host cancels its call", async () => {
    const mock = flexibleMembrane([{ error: abortError() }]);
    const fx = await fixture(mock.membrane);
    const covered = new Set(fx.ids.slice(0, 8));
    const chunk = fx.strategy.chunksView().find((c) => c.messages.length > 0 && c.messages.every((m) => !covered.has(m.id)))!;
    fx.strategy.queueOnly(chunk.index);
    const { logs } = await quiet(async () => {
      fx.strategy.drain(managerContext(fx.manager));
      // As for a withdrawal: until the call is made and the chunk is back, then one more turn of the
      // event loop, for the drain's own handling of the rejection.
      const deadline = Date.now() + 60_000;
      while (!(mock.calls.length === 1 && fx.strategy.queueView().length === 1)) {
        assert.ok(Date.now() < deadline, 'the drain settles');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(mock.calls.length, 1, 'the drain made the call');
    assert.ok(!logs.some((line) => line.includes('speculative-drain error')), logs.join('\n'));
    assert.deepEqual(fx.strategy.queueView(), [chunk.index]);
    fx.manager.close();
  });

  it("leaves a merge whose call the host cancels at the head of its queue, with no rejection recorded", async () => {
    // Membrane's cancellation carries retryable: false and a type, as the
    // provider errors a merge records do.
    const cancelled = abortError();
    const mock = flexibleMembrane([{ error: cancelled }]);
    const fx = await fixture(mock.membrane, { hierarchical: true });
    fx.strategy.clearQueues();
    // Two L1s no L2 has merged yet, past the fixture's seeded tree.
    const a = summary('L1-300', 1, [fx.ids[8]!, fx.ids[9]!], fx.ids[8]!, fx.ids[9]!);
    const b = summary('L1-301', 1, [fx.ids[10]!, fx.ids[11]!], fx.ids[10]!, fx.ids[11]!);
    fx.strategy.seed(a);
    fx.strategy.seed(b);
    fx.strategy.enqueueMergeForStress(2, [a.id, b.id]);
    const before = fx.strategy.mergeQueueView();
    const { logs, result } = await quiet(() => fx.strategy.tick(managerContext(fx.manager)));
    assert.equal(mock.calls.length, 1, 'the merge made its call');
    assert.equal(result.status, 'rejected');
    assert.equal((result as PromiseRejectedResult).reason, cancelled, 'rethrown as itself');
    assert.deepEqual(fx.strategy.mergeQueueView(), before);
    assert.equal(fx.strategy.getMergeQuarantineStatus().count, 0);
    assert.ok(!logs.some((line) => line.includes('Failed to merge summaries')));
    fx.manager.close();
  });

  it("says withdrawn, not error, in a compression's receipt when the host cancels its call", async () => {
    const log = `${freshPath()}-cancel-calls.jsonl`;
    const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = log;
    try {
      const mock = flexibleMembrane([{ error: abortError() }]);
      const fx = await fixture(mock.membrane, { compressionRefusalCurveFallbacks: 0 });
      await quiet(() => fx.strategy.run(fx.target, managerContext(fx.manager)));
      fx.manager.close();
      const receipts = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => entry.operation === 'compress_l1' && entry.event === undefined);
      assert.equal(receipts.length, 1, 'one receipt for the call');
      assert.equal((receipts[0]!.metadata as Record<string, unknown>).withdrawn, true, 'it says withdrawn');
      assert.ok(!('error' in receipts[0]!), 'and no error');
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
      rmSync(log, { force: true });
    }
  });

  it("says withdrawn, not error, in a merge receipt when the host cancels the merge's call, and logs no failure", async () => {
    const log = `${freshPath()}-merge-cancel-calls.jsonl`;
    const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = log;
    try {
      const mock = flexibleMembrane([{ error: abortError() }]);
      const fx = await fixture(mock.membrane, { hierarchical: true });
      fx.strategy.clearQueues();
      const a = summary('L1-300', 1, [fx.ids[8]!, fx.ids[9]!], fx.ids[8]!, fx.ids[9]!);
      const b = summary('L1-301', 1, [fx.ids[10]!, fx.ids[11]!], fx.ids[10]!, fx.ids[11]!);
      fx.strategy.seed(a);
      fx.strategy.seed(b);
      fx.strategy.enqueueMergeForStress(2, [a.id, b.id]);
      const { logs } = await quiet(() => fx.strategy.tick(managerContext(fx.manager)));
      fx.manager.close();
      assert.equal(mock.calls.length, 1, 'the merge made its call');
      const receipts = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => entry.operation === 'merge_l2' && entry.event === undefined);
      assert.equal(receipts.length, 1, 'one receipt for the merge call');
      assert.equal((receipts[0]!.metadata as Record<string, unknown>).withdrawn, true, 'it says withdrawn');
      assert.ok(!('error' in receipts[0]!), 'and no error');
      assert.ok(!logs.some((line) => line.includes('Failed to merge summaries')), 'no failure is logged');
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
      rmSync(log, { force: true });
    }
  });

  it("counts a TimeoutAbortError as the call's failure, not as a cancellation", async () => {
    const timedOut = new TimeoutAbortError('zz no provider progress');
    const mock = flexibleMembrane([{ error: timedOut }]);
    const fx = await fixture(mock.membrane);
    const { logs, result } = await quiet(() => fx.strategy.run(fx.target, managerContext(fx.manager)));
    assert.equal(result.status, 'rejected');
    assert.equal((result as PromiseRejectedResult).reason, timedOut, 'rethrown as itself');
    assert.ok(logs.some((line) => line.includes('Failed to compress chunk')), 'logged as a failure');
    fx.manager.close();
  });

  it('ends a compression at a split part whose call is rejected after the strategy was let go of, abandoning no split', async () => {
    let fx: Awaited<ReturnType<typeof fixture>> | undefined;
    // A rejection, on which a split part abandons its split; a transient
    // failure the split's interrupt() would rethrow anyway.
    const failure = Object.assign(new Error('zz invalid request'), { type: 'invalid_request', retryable: false, httpStatus: 400 });
    // The canonical call and source-only refuse, so the split rung runs; the
    // strategy is let go of as its first part's call arrives, which is then
    // rejected.
    const mock = hookedMembrane([{ stop: 'refusal' }, { stop: 'refusal' }, { error: failure }], (index) => {
      if (index === 2) fx!.strategy.detach();
    });
    fx = await fixture(mock.membrane, splitOptions);
    const { logs, result } = await quiet(() => fx!.strategy.run(fx!.target, managerContext(fx!.manager)));
    assert.equal(result.status, 'fulfilled', 'the compression ended quietly');
    assert.equal(mock.calls.length, 3, "the split part's call was the last");
    assert.ok(!logs.some((line) => line.includes('split-stitch abandoned')), 'no split was abandoned on it');
    fx.manager.close();
  });
});
