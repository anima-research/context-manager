import { accessSync, constants } from 'node:fs';
import { format } from 'node:util';

import { MembraneError, type ContentBlock } from '@animalabs/membrane';
import {
  AutobiographicalStrategy, KnowledgeStrategy, PassthroughStrategy, WindowedPassthroughStrategy,
  type ContextManager, type ContextStrategy, type StoredMessage,
} from '../../src/index.js';
import type { StoreTopologyError } from '../../src/strategies/autobiographical.js';
import { KNOWN_FAILURES } from './sweep-known-failures.js';
import { FOLDING_MODES } from './folding-modes.js';
import { runStrategyOnWorkload, snapshotStrategy, type CompressionCallRecord, type StrategySnapshot, type WatchedTurn } from './strategy-runner.js';
import { alarms, everyLaterChunkCompresses } from './sweep-compression.js';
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
  | { op: 'new topic' };

export interface SweepStore {
  mode: string;
  head: number;
  budget: number;
  calls: number;
  sourceOnlyFallback: boolean;
  ops: SweepOp[];
}

type MakeStrategy = (config: Record<string, unknown>) => ContextStrategy;
export const MODES: ReadonlyMap<string, MakeStrategy> = new Map<string, MakeStrategy>([
  ['passthrough', () => new PassthroughStrategy()],
  ['windowed-passthrough', () => new WindowedPassthroughStrategy()],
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
    if (at < 0.88) {
      const back = below(12);
      // A pin on one message only, where the strategy widens it to the whole call and its results (#564).
      return { op: 'pin', back, ...(mode.startsWith('autobiographical') && back % 2 === 1 ? { alone: true } : {}) };
    }
    if (at < 0.93) return { op: 'remove', back: below(20) };
    if (at < 0.98) return { op: 'reopen', ...(often(0.4) ? { head: 150 * below(4) } : {}), ...(often(0.3) ? { model: 'other-summarizer' } : {}) };
    return { op: 'new topic' };
  });
  return { mode, head: often(0.5) ? 0 : 150, budget, calls: 1 + below(3), sourceOnlyFallback: often(0.5), ops };
}

const holds = (message: StoredMessage, type: ContentBlock['type']): boolean => message.content.some((b) => b.type === type);
const isResettable = (manager: ContextManager): boolean => 'resetHeadWindow' in manager.getStrategy();

function workloadOf(ops: readonly SweepOp[]): WorkloadStep[] {
  let messages = 0;
  let calls = 0;
  let speaker: 'User' | 'Claude' = 'Claude';
  const words = (tokens: number, mark = ''): string => {
    const message = messages++;
    return `${mark} ${Array.from({ length: Math.max(1, Math.round(tokens / 2)) }, (_, i) => `m${message}.${i}`).join(' ')}`.trim();
  };
  const steps = ops.flatMap((op): WorkloadStep[] => {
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
    }
  });
  const drain: WorkloadStep = { act: () => undefined, callsPerStep: FINAL_CALLS };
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

const INVARIANTS: readonly Invariant[] = [everyLaterChunkCompresses, requestsKeepUnitsWhole, (view) => alarms(view, view.now.alarms)];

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
      onTurn: (turn) => {
        turns.push(view.take(turn, unread));
        unread = [];
        for (const invariant of INVARIANTS) {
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
