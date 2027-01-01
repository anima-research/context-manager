import { accessSync, constants } from 'node:fs';
import { format } from 'node:util';

import { MembraneError, type ContentBlock } from '@animalabs/membrane';
import {
  AutobiographicalStrategy, KnowledgeStrategy, PassthroughStrategy, WindowedPassthroughStrategy,
  type ContextInjection, type ContextManager, type ContextStrategy, type StoredMessage, type WindowedPassthroughOptions,
} from '../../src/index.js';
import type { StoreTopologyError } from '../../src/strategies/autobiographical.js';
import { KNOWN_FAILURES } from './sweep-known-failures.js';
import { FOLDING_MODES } from './folding-modes.js';
import { AGENT_SYSTEM_PROMPT, runStrategyOnWorkload, snapshotStrategy, type CompressionCallRecord, type StrategySnapshot, type WatchedTurn } from './strategy-runner.js';
import { alarms, everyLaterChunkCompresses } from './sweep-compression.js';
import { PIXELS_PER_TOKEN, pricesMatchRequests } from './sweep-prices.js';
import { rejectedStore, requestsKeepUnitsWhole } from './sweep-requests.js';
import {
  askedPart, CHUNK_TOKENS, isRefusable, memoryText, RECENT_TOKENS, REFUSED, REFUSED_ONCE_RECALLED, RESERVE, sizeOf, StoreView, SUMMARIZER_LIMIT, unitsOf,
  type Alarm, type Invariant, type Violation,
} from './sweep-view.js';
import { RNG, type WorkloadStep } from './workload.js';

const FINAL_CALLS = 240;
export const DRAIN_STEPS = 3;
const MEMORY_DIR = '/dev/shm';
const STORE_ROOT = ((): string | undefined => {
  try { accessSync(MEMORY_DIR, constants.W_OK); return MEMORY_DIR; } catch { return undefined; }
})();

export type SweepOp =
  | { op: 'say'; tokens: number; mark?: 'refused' | 'refused once recalled' }
  | { op: 'round'; calls: number; apart: boolean; tokens: number; text: number }
  | { op: 'pin'; back: number; alone?: boolean }
  | { op: 'remove'; back: number }
  | { op: 'reopen'; head?: number; model?: string }
  | { op: 'new topic' }
  | { op: 'image'; tokens: number; from?: 'a URL' | 'a Responses item'; inResult?: boolean }
  | { op: 'file'; type: FileType; bytes: number; text?: number; inMessage?: boolean; besideImage?: boolean }
  | { op: 'inject'; tokens: number };

type FileType = 'document' | 'audio' | 'video' | 'generated_image';

export interface SweepStore {
  mode: string;
  head: number;
  budget: number;
  calls: number;
  sourceOnlyFallback: boolean;
  envelope?: boolean;
  combinedRecall?: boolean;
  messageCap?: number;
  liveImages?: number;
  ops: SweepOp[];
}

type MakeStrategy = (config: Record<string, unknown>) => ContextStrategy;
export const MODES: ReadonlyMap<string, MakeStrategy> = new Map<string, MakeStrategy>([
  ['passthrough', () => new PassthroughStrategy()],
  ['windowed-passthrough', ({ maxLiveImages, maxMessageTokens }) => new WindowedPassthroughStrategy({
    ...(maxLiveImages === undefined ? {} : { maxLiveImages }), ...(maxMessageTokens === undefined ? {} : { maxMessageTokens }),
  } as WindowedPassthroughOptions)],
  ...FOLDING_MODES.flatMap(([folding, mode]): Array<[string, MakeStrategy]> => [
    [`autobiographical/${folding}`, (config) => new AutobiographicalStrategy({ ...config, ...mode })],
    [`knowledge/${folding}`, (config) => new KnowledgeStrategy({ ...config, ...mode })],
  ]),
]);

const configOf = (store: SweepStore): Record<string, unknown> => ({
  compressionModel: 'summarizer', hierarchical: true, targetChunkTokens: CHUNK_TOKENS, recentWindowTokens: RECENT_TOKENS,
  headWindowTokens: store.head, summaryTargetTokens: 60, mergeThreshold: 2, l1HoldbackChunks: 0,
  quarantineAlarmIntervalMs: 0, minChunkCharsForLLM: 0,
  compressionSourceOnlyFallback: store.sourceOnlyFallback, compressionContextBudgetTokens: SUMMARIZER_LIMIT,
  ...(store.envelope ? { recallEnvelope: 'xml' } : {}), ...(store.combinedRecall ? { positionedRecallPairs: false } : {}),
  ...(store.messageCap ? { maxMessageTokens: store.messageCap } : {}), ...(store.liveImages ? { maxLiveImages: store.liveImages } : {}),
});

// With adaptive resolution a message over 2 * targetChunkTokens is stored in shards; a call must stay under that (#478).
const SHARDS_LONG_TEXT = /flat-profile|oldest-first|kv-/;

export function generateStore(seed: number, mode: string): SweepStore {
  const rng = new RNG(seed);
  const below = (n: number): number => Math.floor(rng.next() * n);
  const often = (p: number): boolean => rng.next() < p;
  const budget = often(0.6) ? 20_000 : 1_500;
  const longest = SHARDS_LONG_TEXT.test(mode) ? 300 : 560;
  let huge = budget > SUMMARIZER_LIMIT ? 1 : 0;
  const ops = Array.from({ length: 24 + below(24) }, (): SweepOp => {
    const at = rng.next();
    if (at < 0.5) return { op: 'say', tokens: 20 + below(60), ...(often(0.06) ? { mark: 'refused' } : often(0.06) ? { mark: 'refused once recalled' } : {}) };
    if (at < 0.52 && huge-- > 0) return { op: 'say', tokens: SUMMARIZER_LIMIT + 500 };
    if (at < 0.55) return { op: 'say', tokens: 450 + below(300) };
    if (at < 0.84) return { op: 'round', calls: 1 + below(4), apart: often(0.5), tokens: 20 + below(80), text: often(0.1) ? longest : below(30) };
    if (at < 0.88) return { op: 'pin', back: below(12) };
    if (at < 0.93) return { op: 'remove', back: below(20) };
    if (at < 0.98) return { op: 'reopen', ...(often(0.4) ? { head: 150 * below(4) } : {}), ...(often(0.3) ? { model: 'other-summarizer' } : {}) };
    return { op: 'new topic' };
  });
  return withExtras(seed, { mode, head: often(0.5) ? 0 : 150, budget, calls: 1 + below(3), sourceOnlyFallback: often(0.5), ops });
}

/** Drawn apart from the ops above, so a seed keeps those. Its messages can differ: an extra shifts who speaks, how words and calls are numbered, and what a pin or a removal reaches. */
function withExtras(seed: number, store: SweepStore): SweepStore {
  const rng = new RNG(seed * 184_989);
  const below = (n: number): number => Math.floor(rng.next() * n);
  const often = (p: number): boolean => rng.next() < p;
  const extra = (): SweepOp => {
    const at = store.budget > SUMMARIZER_LIMIT ? rng.next() : 1;
    if (at < 0.5) return { op: 'image', tokens: 60 + below(1_600), ...(often(0.3) ? { inResult: true } : often(0.2) ? { from: 'a Responses item' } : {}), ...(often(0.2) ? { from: 'a URL' } : {}) };
    if (at < 0.75) {
      const type = (['document', 'document', 'audio', 'video', 'generated_image'] as const)[below(5)]!;
      const inMessage = (type === 'video' || type === 'generated_image') && often(0.5);
      return { op: 'file', type, bytes: 1_000 + below(6_000), ...(inMessage ? { inMessage } : often(0.4) ? { besideImage: true } : {}) };
    }
    return { op: 'inject', tokens: often(0.2) ? 0 : 20 + below(80) };
  };
  const ops = store.ops.flatMap((op) => (often(0.15) ? [extra(), op] : [op]));
  return { ...store, envelope: often(0.5), combinedRecall: often(0.2), ...(often(0.5) ? { liveImages: 1 + below(3) } : {}), ops };
}

const holds = (message: StoredMessage, type: ContentBlock['type']): boolean => message.content.some((b) => b.type === type);
const isResettable = (manager: ContextManager): boolean => 'resetHeadWindow' in manager.getStrategy();

const PNG_START = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];

function imageOf(tokens: number, from: 'a URL' | 'a Responses item' | undefined, id: number): ContentBlock {
  const size = Buffer.alloc(8);
  size.writeUInt32BE(PIXELS_PER_TOKEN, 0);
  size.writeUInt32BE(tokens, 4);
  const data = Buffer.concat([Buffer.from(PNG_START), size]).toString('base64');
  if (from === 'a Responses item') return { type: 'text', text: '', rawItem: { type: 'image_generation_call', id: `ig_${id}`, result: data } } as ContentBlock;
  if (from === 'a URL') return { type: 'image', source: { type: 'url', url: `data:image/png;base64,${data}` } };
  return { type: 'image', source: { type: 'base64', mediaType: 'image/png', data }, tokenEstimate: tokens };
}

const FILE_KINDS: Record<Exclude<FileType, 'generated_image'>, string> = { document: 'application/pdf', audio: 'audio/wav', video: 'video/mp4' };
function fileOf(type: FileType, bytes: number): ContentBlock {
  const data = Buffer.from('%PDF-1.4\n'.padEnd(bytes, '%')).toString('base64');
  return type === 'generated_image' ? { type, data, mimeType: 'image/png' } : { type, source: { type: 'base64', mediaType: FILE_KINDS[type], data } };
}

function workloadOf(ops: readonly SweepOp[]): WorkloadStep[] {
  let messages = 0;
  let calls = 0;
  let speaker: 'User' | 'Claude' = 'Claude';
  const words = (tokens: number, mark = ''): string => {
    const message = messages++;
    return `${mark} ${Array.from({ length: Math.max(1, Math.round(tokens / 2)) }, (_, i) => `m${message}.${i}`).join(' ')}`.trim();
  };
  let injections: ContextInjection[] | undefined;
  const inResult = (content: ContentBlock[]): WorkloadStep[] => {
    speaker = 'User';
    const id = `call_${calls++}`;
    return [
      { participant: 'Claude', callOpen: true, content: [{ type: 'text', text: words(10) }, { type: 'tool_use', id, name: 'fake_tool', input: { q: calls } }] },
      { participant: 'User', content: [{ type: 'tool_result', toolUseId: id, content }] },
    ];
  };
  const stepsOf = (op: SweepOp): WorkloadStep[] => {
    switch (op.op) {
      case 'say': {
        speaker = speaker === 'User' ? 'Claude' : 'User';
        const mark = op.mark === 'refused' ? REFUSED : op.mark ? REFUSED_ONCE_RECALLED : '';
        return [{ participant: speaker, content: [{ type: 'text', text: words(op.tokens, mark) }] }];
      }
      case 'round': {
        speaker = 'User';
        const ids = Array.from({ length: op.calls }, () => `call_${calls++}`);
        const asked: WorkloadStep = {
          participant: 'Claude', callOpen: true,
          content: [
            { type: 'text', text: words(op.text) },
            ...ids.map((id): ContentBlock => ({ type: 'tool_use', id, name: 'fake_tool', input: { q: Number(id.slice('call_'.length)) } })),
          ],
        };
        const results = ids.map((id): ContentBlock => ({ type: 'tool_result', toolUseId: id, content: words(op.tokens) }));
        const answers = op.apart ? results.map((result) => [result]) : [results];
        return [asked, ...answers.map((content, i): WorkloadStep => ({ participant: 'User', content, callOpen: i < answers.length - 1 }))];
      }
      case 'pin':
        return [{ act: (manager) => {
          const stored = manager.getAllMessages();
          const at = stored.at(-1 - op.back);
          if (!at || !('pinRange' in manager.getStrategy())) return;
          const unit = op.alone ? undefined : unitsOf(stored).find(({ rows }) => rows.includes(at));
          manager.pinRange((unit?.rows[0] ?? at).id, (unit?.rows.at(-1) ?? at).id);
        } }];
      case 'remove':
        return [{ act: (manager) => {
          const at = manager.getAllMessages().at(-1 - op.back);
          if (at && !holds(at, 'tool_use') && !holds(at, 'tool_result') && at.bodyGroupId === undefined) manager.removeMessage(at.id);
        } }];
      case 'reopen':
        return [{ reopen: {
          ...(op.head === undefined ? {} : { headWindowTokens: op.head }),
          ...(op.model === undefined ? {} : { compressionModel: op.model }),
        } }];
      case 'new topic':
        return [{ act: (manager) => isResettable(manager) ? manager.resetHeadWindow(words(20)) : undefined }];
      case 'image':
        if (op.inResult) return inResult([{ type: 'text', text: words(10) }, imageOf(op.tokens, op.from, messages)]);
        speaker = op.from === 'a Responses item' ? 'Claude' : 'User';
        return [{ participant: speaker, content: [{ type: 'text', text: words(10) }, imageOf(op.tokens, op.from, messages)] }];
      case 'file': {
        const content: ContentBlock[] = [{ type: 'text', text: words(op.text ?? 10) }, fileOf(op.type, op.bytes)];
        if (!op.inMessage) return inResult([...content, ...(op.besideImage ? [imageOf(400, undefined, messages)] : [])]);
        speaker = 'User';
        return [{ participant: speaker, content }];
      }
      case 'inject':
        injections = op.tokens === 0 ? undefined : [{ namespace: 'sweep', position: 'afterUser', content: [{ type: 'text', text: `injected ${'aside '.repeat(op.tokens / 2)}` }] }];
        return [];
    }
  };
  const steps = ops.flatMap((op) => stepsOf(op).map((step): WorkloadStep => ({ ...step, ...(injections ? { injections } : {}) })));
  const drain: WorkloadStep = { act: () => undefined, callsPerStep: FINAL_CALLS, ...(injections ? { injections } : {}) };
  return [...steps, ...Array.from({ length: DRAIN_STEPS }, () => drain)];
}

function summarize(call: CompressionCallRecord): string | null {
  if (sizeOf(call.inputMessages) > SUMMARIZER_LIMIT) {
    throw new MembraneError({ type: 'context_length', message: 'prompt is too long', httpStatus: 400, retryable: false, rawError: undefined });
  }
  if (isRefusable(call.inputMessages)) return null;
  return memoryText(call.callIndex, JSON.stringify(askedPart(call) ?? '').includes(REFUSED_ONCE_RECALLED) ? REFUSED : '');
}

export interface Found extends Violation { step: number }
export interface SweepRun { found: Found[]; turns: WatchedTurn[]; alarmLines: number }

// The lines by which CM says "can't happen": the guard in compressChunk, and a strategy that fails when it is told of a change (logThrown).
const ALARM = /OVERLAP GUARD|telling the strategy .*failed|\bStrategy .*failed/;

async function quietly<T>(alarm: (line: string) => void, body: () => Promise<T>): Promise<T> {
  const { warn, error, log } = console;
  console.warn = console.error = console.log = (...args: unknown[]) => {
    if (ALARM.test(String(args[0]))) alarm(format(...args).split('\n', 3).join('\n'));
  };
  try { return await body(); } finally { Object.assign(console, { warn, error, log }); }
}

const INVARIANTS: readonly Invariant[] = [
  everyLaterChunkCompresses, requestsKeepUnitsWhole, pricesMatchRequests, (view) => alarms(view, view.now.alarms),
];
/** The cap cuts messages and memories, which the others read as lost. */
const UNDER_A_CAP: readonly Invariant[] = [pricesMatchRequests];

const RUN = 'node dist/scripts/sweep-invariants.js';
export const commandFor = (store: SweepStore): string => `${RUN} --store '${JSON.stringify(store)}'`;

function crash(error: unknown): Violation {
  const { stack } = (error ?? {}) as { stack?: string };
  const [message, ...at] = (stack ?? String(error)).split('\n');
  return { tracker: '#461', kind: `a crash: ${message!.replace(/\d+/g, 'N')}`, detail: [message, ...at.slice(0, 4)].join('\n') };
}

async function withUncaught(report: (error: unknown) => void, body: () => Promise<unknown>): Promise<void> {
  const events = ['uncaughtException', 'unhandledRejection'];
  const before = events.map((event) => [event, process.rawListeners(event) as Array<() => void>] as const);
  for (const event of events) process.removeAllListeners(event).on(event, report);
  try {
    await body();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    for (const [event, listeners] of before) {
      process.removeAllListeners(event);
      for (const listener of listeners) process.on(event, listener);
    }
  }
}

/** Runs must not overlap in one process, since each takes over the console and the handlers of uncaught errors until it ends. It then puts
 *  back the handlers it found, and drops any added meanwhile, so a program with handlers of its own should run it in a separate process. */
export async function runStore(store: SweepStore): Promise<SweepRun> {
  const workload = workloadOf(store.ops);
  const view = new StoreView(store);
  let config = configOf(store);
  let opened: StrategySnapshot;
  let strategy: ContextStrategy;
  const make = (changed?: Record<string, unknown>): ContextStrategy => {
    const made = strategy = MODES.get(store.mode)!(config = { ...config, ...changed });
    if (made instanceof WindowedPassthroughStrategy) view.reAnchor = (made as unknown as { reAnchorFraction: number }).reAnchorFraction;
    if (made instanceof AutobiographicalStrategy) {
      const audit = made.auditStoreTopology.bind(made);
      made.auditStoreTopology = (messages) => {
        opened = snapshotStrategy(made);
        return audit(messages);
      };
    }
    return made;
  };
  const found = new Map<string, Found>();
  const note = (violation: Violation, step: number): unknown => found.has(violation.kind) || found.set(violation.kind, { ...violation, step });
  let alarmLines = 0;
  let unread: Alarm[] = [];
  const turns: WatchedTurn[] = [];
  const run = (): Promise<unknown> => quietly((line) => { alarmLines++; unread.push({ line, snapshot: snapshotStrategy(strategy) }); }, () => runStrategyOnWorkload(
    make,
    workload,
    {
      compressor: summarize, callsPerStep: store.calls, label: 'sweep', storeRoot: STORE_ROOT,
      compileBudget: { maxTokens: store.budget, reserveForResponse: RESERVE },
      compileOptions: { requestOverhead: { system: AGENT_SYSTEM_PROMPT } },
      onTurn: (turn) => {
        turns.push(view.take(turn, unread));
        unread = [];
        for (const invariant of store.messageCap ? UNDER_A_CAP : INVARIANTS) {
          for (const violation of invariant(view, turn.turnIndex === workload.length - 1)) note(violation, turn.turnIndex);
        }
      },
    },
  ));
  const add = (violation: Violation): unknown => found.set(violation.kind, { ...violation, step: turns.length });
  const addCrash = (error: unknown): unknown => add(crash(error));
  await withUncaught(addCrash, () => run().catch((error: StoreTopologyError | undefined) => {
    if (error?.name !== 'StoreTopologyError') throw error;
    add(rejectedStore(view, error, opened, Number(config.headWindowTokens) > 0));
  }).catch(addCrash));
  for (const violation of alarms(view, unread)) note(violation, turns.length);
  return { found: [...found.values()], turns, alarmLines };
}

export async function shortest(store: SweepStore, kind: string, attempts = 150): Promise<SweepStore> {
  const shows = async (candidate: SweepStore): Promise<boolean> => {
    attempts--;
    return runStore(candidate).then(({ found }) => found.some((f) => f.kind === kind));
  };
  let ops = store.ops;
  for (let size = Math.ceil(ops.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let end = ops.length; end > 0 && attempts > 0; end -= size) {
      const fewer = [...ops.slice(0, Math.max(0, end - size)), ...ops.slice(end)];
      if (await shows({ ...store, ops: fewer })) ops = fewer;
    }
  }
  return { ...store, ops };
}

export interface SeedReport { store: SweepStore; turns: WatchedTurn[]; known: Set<string>; alarmLines: number; failure?: string }

export async function sweepSeed(seed: number, mode: string): Promise<SeedReport> {
  const store = generateStore(seed, mode);
  const { found, turns, alarmLines } = await runStore(store);
  const isKnown = (f: Found): boolean => KNOWN_FAILURES.some((k) => !k.avoided && k.kind === f.kind && k.modes.test(mode));
  const known = new Set(found.filter(isKnown).map((f) => f.kind));
  const fresh = found.find((f) => !isKnown(f));
  if (!fresh) return { store, turns, known, alarmLines };
  const small = await shortest(store, fresh.kind);
  const shown = (await runStore(small)).found.find((f) => f.kind === fresh.kind) ?? fresh;
  return { store, turns, known, alarmLines, failure: [
    `${fresh.tracker}: ${fresh.kind}`, `  seed ${seed}, ${mode}, at step ${fresh.step}`,
    `  shortest found, ${small.ops.length} of ${store.ops.length} steps, at step ${shown.step}: ${shown.detail}`,
    ...small.ops.map((op) => `    ${JSON.stringify(op)}`),
    `  run it: ${commandFor(small)}`,
  ].join('\n') };
}
