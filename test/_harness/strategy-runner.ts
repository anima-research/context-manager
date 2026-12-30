/**
 * Shared harness for driving a `ContextStrategy` through a synthetic
 * workload. Used by both the cache bench (which layers cache-prefix
 * analysis on top) and long-context invariant tests (which assert on
 * strategy state shape across many turns).
 *
 * Responsibilities:
 *  - Set up a temporary Chronicle, a `Membrane` wrapping a `MockAdapter`
 *    (with a `NativeFormatter` so each message is a separate, cacheable
 *    provider message), and a `ContextManager` bound to the given strategy.
 *  - Replay the workload turn-by-turn: add the message, drain queued
 *    compression via tick(), compile, run the request through Membrane,
 *    capture the raw provider request.
 *  - Discriminate compression calls from agent calls by a sentinel in the
 *    system prompt — compression calls are routed to the caller-supplied
 *    `compressor` and recorded for later inspection.
 *  - Snapshot the strategy's protected fields (`chunks`, `summaries`)
 *    after each turn so callers can compute invariants over time.
 *
 * What this harness deliberately does NOT do: it does not analyze the
 * captured requests. Cache-stat math lives in the bench driver; invariant
 * assertions live in test files. Keeping this layer mechanism-only means
 * one piece of scaffolding serves both consumers.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  Membrane,
  MockAdapter,
  NativeFormatter,
  type ContentBlock,
  type NormalizedMessage,
  type NormalizedRequest,
  type ProviderRequest,
} from '@animalabs/membrane';
import { ContextManager } from '../../src/context-manager.js';
import { CompressionWithdrawn, isCompressionWithdrawn } from '../../src/compression-withdrawn.js';
import type { CompileResult, ContextEntry, ContextInjection, ContextStrategy, MessageStoreView, SelectOptions, StoredMessage } from '../../src/types/index.js';

import type { WorkloadStep } from './workload.js';

const AGENT_SENTINEL = '[[BENCH_AGENT_TURN]]';
export const AGENT_SYSTEM_PROMPT = `${AGENT_SENTINEL} You are a helpful assistant.`;

/**
 * Compression call captured by the harness. `inputMessages` is the raw
 * messages array the strategy passed to its summarizer — useful for
 * "what was being compressed?" diagnostics but note that messages do
 * not carry their store IDs at this layer (the strategy strips them
 * before composing the prompt), so cross-referencing back to source
 * IDs has to go through the strategy-state snapshot, not this field.
 */
export interface CompressionCallRecord {
  /** 1-indexed across the entire run. */
  callIndex: number;
  /** Turn during which this call fired. */
  turnIndex: number;
  /** Messages array the compressor received. Opaque; shape determined by strategy. */
  inputMessages: unknown[];
}

/** A call as `onTurn` sees it, with the strategy's state when it was made. */
export interface WatchedCall extends CompressionCallRecord {
  request: ProviderRequest;
  refused: boolean;
  /** A copy of the request as the strategy handed it to membrane, before any formatter. */
  asked: NormalizedRequest;
  /** The `estimatedTokens` the strategy recorded for this request in its attempt trace, under `recordTraces`. A merge has no trace. */
  statedTokens: number | null;
  windows: Windows | null;
  snapshot: StrategySnapshot;
}

/** Minimal projection of a `Chunk` exposing only what consumers need. */
export interface ChunkSnapshot {
  messageIds: ReadonlyArray<string>;
  compressed: boolean;
  summaryId?: string;
}

/** Minimal projection of a `SummaryEntry` with the merge pointer normalized. */
export interface SummarySnapshot {
  id: string;
  level: number;
  sourceIds: ReadonlyArray<string>;
  sourceRange: { first: string; last: string };
  /** Either the new `parentId` or the legacy `mergedInto`. */
  parentId?: string;
  content: string;
}

export interface StrategySnapshot {
  /** All summaries — both active and merged-away. Use `parentId` to filter. */
  summaries: ReadonlyArray<SummarySnapshot>;
  chunks: ReadonlyArray<ChunkSnapshot>;
  compressionQueueLength: number;
  heldMerges: ReadonlyArray<ReadonlyArray<string>>;
}

export interface Windows { headStart: number; headEnd: number; recentStart: number }

export interface TurnRecord {
  turnIndex: number;
  /**
   * Raw provider request as observed via onRequest. `null` when compile()
   * itself threw (no request was even attempted). When membrane.complete
   * threw instead, this holds a best-effort reconstruction of what would
   * have been sent — check `compileError` to distinguish it from a request
   * that actually went out.
   */
  rawRequest: unknown | null;
  /** Set when compile() or membrane.complete threw — no request reached the wire. */
  compileError?: string;
  /** Strategy state after the drain loop for this turn. */
  snapshot: StrategySnapshot;
  /** Compression calls that fired during this turn (1-indexed, monotonic across run). */
  compressionsThisTurn: CompressionCallRecord[];
}

/**
 * A turn as `onTurn` sees it. It lists the whole store, so the harness builds
 * it only for `onTurn` and doesn't keep it: kept, it grows with the square of
 * the run's length.
 */
export interface WatchedTurn extends TurnRecord {
  stored: ReadonlyArray<StoredMessage>;
  storedTokens: ReadonlyArray<number>;
  windows: Windows | null;
  pins: ReadonlyArray<readonly [first: string, last: string]>;
  callOpen: boolean;
  compiled: CompileResult | null;
  /** A copy of what the request was to be made of, from before the compile made it: the system prompt, each entry as the strategy
   *  returned it, and each injection as it was passed in; and the stored rows as they were then, whose content the compiled
   *  messages can share. A change after that, in place too, doesn't reach it. */
  handedOver: { system: string; messages: NormalizedMessage[]; stored: StoredMessage[] };
  /** What the compile priced its request at: the select's own figures, or for a strategy that reports none the store's price
   *  of `handedOver`, as a request limit is checked. */
  pricedTokens: number | null;
  compileThrew?: unknown;
  idleBeforeCompile: StrategySnapshot | null;
  /** The drain hit its tick limit: neither idle nor out of calls. */
  drainCutOff: boolean;
  compressionsThisTurn: WatchedCall[];
}

export interface HarnessOptions {
  /**
   * Called when the strategy makes a compression call. Receives the
   * compressor's input messages and the global call index. Should return
   * the summary text. Length controls how big the resulting L1 is; content
   * controls cache-prefix divergence (only matters for cache-stat consumers).
   */
  compressor: (call: CompressionCallRecord) => string | null;
  callsPerStep?: number;
  onTurn?: (turn: WatchedTurn) => void;
  storeRoot?: string;
  /** Read each compression call's attempt trace from the strategy's own compression log. */
  recordTraces?: boolean;
  /**
   * Custom system prompt for agent turns. The harness discriminates agent
   * calls from compression calls by `AGENT_SENTINEL` in the system prompt,
   * so the sentinel is prepended automatically if the given prompt lacks it
   * — without it, every agent turn would be misrouted to `compressor`.
   */
  agentSystemPrompt?: string;
  compileBudget?: { maxTokens: number; reserveForResponse: number };
  compileOptions?: SelectOptions;
  /** Tick-loop iterations per turn (drains queued compression). Default 10. */
  maxTicksPerTurn?: number;
  /** If set, prints one line per turn to stderr while running. */
  verbose?: boolean;
  /** Tag used in the verbose log prefix. */
  label?: string;
}

export interface HarnessResult {
  perTurn: TurnRecord[];
  /** Total compression calls across the run. */
  totalCompressions: number;
  /** Total turns where membrane.complete threw on compile output. */
  compileErrors: number;
}

interface StrategyInternals {
  chunks: ReadonlyArray<{
    messages: ReadonlyArray<{ id: string }>;
    compressed: boolean;
    summaryId?: string;
  }>;
  summaries: ReadonlyArray<{
    id: string;
    level: number;
    sourceIds: ReadonlyArray<string>;
    sourceRange: { first: string; last: string };
    parentId?: string;
    content: string;
    mergedInto?: string;
  }>;
  compressionQueue: ReadonlyArray<number>;
  mergeQuarantine: ReadonlyMap<string, { sourceIds: ReadonlyArray<string> }>;
  getHeadWindowStartIndex(store: MessageStoreView): number;
  getHeadWindowEnd(store: MessageStoreView): number;
  getRecentWindowStart(store: MessageStoreView): number;
}

const QUIET_TICKS = 3;
/**
 * Ticks do no I/O, so without a limit a lane that never settles hangs the
 * process, and no test timeout fires. A tick can also skip a chunk without a
 * call, so the limit isn't per call. The most a sweep step took is about 130.
 */
const GATED_TICKS = 1_000;

class SummarizerAdapter extends MockAdapter {
  readonly refused = new WeakSet<ProviderRequest>();
  override async complete(...args: Parameters<MockAdapter['complete']>): ReturnType<MockAdapter['complete']> {
    const response = await super.complete(...args);
    return this.refused.has(args[0]) ? { ...response, content: [], stopReason: 'refusal' } : response;
  }
}

class GatedMembrane extends Membrane {
  mayCall: () => boolean = () => true;
  asked: NormalizedRequest | null = null;
  override async complete(...args: Parameters<Membrane['complete']>): ReturnType<Membrane['complete']> {
    if (!this.mayCall()) throw new CompressionWithdrawn("this step's calls are spent");
    this.asked = structuredClone(args[0]);
    return super.complete(...args);
  }
}

function stringifySystem(sys: unknown): string {
  if (!sys) return '';
  if (typeof sys === 'string') return sys;
  if (Array.isArray(sys)) {
    return sys
      .map((b) =>
        b && typeof b === 'object' && 'text' in b
          ? (b as { text: string }).text
          : '',
      )
      .join(' ');
  }
  return '';
}

function queueLength(strategy: ContextStrategy): number {
  return (strategy as unknown as Partial<StrategyInternals>).compressionQueue?.length ?? 0;
}

export function snapshotStrategy(strategy: ContextStrategy): StrategySnapshot {
  // Strategy internals are protected; tests and bench both reach in via
  // a structural cast. This mirrors the access pattern in
  // test/adaptive/harness.ts.
  const s = strategy as unknown as Partial<StrategyInternals>;
  const chunks: ChunkSnapshot[] = (s.chunks ?? []).map((c) => ({
    messageIds: c.messages.map((m) => m.id),
    compressed: c.compressed,
    summaryId: c.summaryId,
  }));
  const summaries: SummarySnapshot[] = (s.summaries ?? []).map((sm) => ({
    id: sm.id,
    level: sm.level,
    sourceIds: [...sm.sourceIds],
    sourceRange: { ...sm.sourceRange },
    parentId: sm.parentId ?? sm.mergedInto,
    content: sm.content,
  }));
  return {
    chunks,
    summaries,
    compressionQueueLength: queueLength(strategy),
    heldMerges: [...(s.mergeQuarantine?.values() ?? [])].map((record) => [...record.sourceIds]),
  };
}

const viewOf = (cm: ContextManager): MessageStoreView =>
  (cm as unknown as { messageStore: { createView(): MessageStoreView } }).messageStore.createView();

const LOG_SETTING = 'CONTEXT_MANAGER_COMPRESSION_LOG';

/** Gives each call the estimate of its own trace, and empties the log for the next turn. A request sent again has a trace for each time, in order. */
function takeTraces(log: string, calls: readonly WatchedCall[]): void {
  if (!existsSync(log)) return;
  const stated = new Map<string, number[]>();
  for (const line of readFileSync(log, 'utf8').split('\n')) {
    if (!line.includes('"compression:attempt"')) continue;
    const { requestHash, estimatedTokens, outcome } = (JSON.parse(line) as { metadata: { requestHash: string; estimatedTokens: number; outcome?: string } }).metadata;
    if (outcome === 'admission_rejected') continue; // never sent
    stated.set(requestHash, [...stated.get(requestHash) ?? [], estimatedTokens]);
  }
  rmSync(log);
  for (const call of calls) call.statedTokens = stated.get(createHash('sha256').update(JSON.stringify(call.asked)).digest('hex'))?.shift() ?? null;
}

function windowsOf(strategy: ContextStrategy, view: MessageStoreView): Windows | null {
  const s = strategy as unknown as Partial<StrategyInternals>;
  if (!s.getHeadWindowStartIndex || !s.getHeadWindowEnd || !s.getRecentWindowStart) return null;
  return { headStart: s.getHeadWindowStartIndex(view), headEnd: s.getHeadWindowEnd(view), recentStart: s.getRecentWindowStart(view) };
}

export async function runStrategyOnWorkload(
  strategyFactory: (config?: Record<string, unknown>) => ContextStrategy,
  workload: WorkloadStep[],
  opts: HarnessOptions,
): Promise<HarnessResult> {
  const label = opts.label ?? 'harness';
  const tmpRoot = mkdtempSync(
    join(opts.storeRoot ?? tmpdir(), `cm-harness-${label.replace(/[^a-z0-9]/gi, '_')}-`),
  );
  const tmpPath = join(tmpRoot, 'store.chronicle');
  const traceLog = join(tmpRoot, 'compression.jsonl');
  const logBefore = process.env[LOG_SETTING];

  let totalCompressions = 0;
  let callsThisTurn: CompressionCallRecord[] = [];
  let watchedCalls: WatchedCall[] = [];
  // Current turn index so the compressor callback (invoked synchronously
  // by MockAdapter inside membrane.complete) can stamp records correctly.
  // Kept as a closure variable updated each iteration.
  let currentTurn = -1;

  const adapter: SummarizerAdapter = new SummarizerAdapter({
    completeDelayMs: 0,
    responseGenerator: (req) => {
      const sysText = stringifySystem(
        (req as { system?: unknown }).system,
      );
      const isAgentTurn = sysText.includes(AGENT_SENTINEL);
      if (isAgentTurn) {
        return 'OK';
      }
      const messages =
        ((req as { messages?: unknown[] }).messages as unknown[]) ?? [];
      const record: CompressionCallRecord = {
        callIndex: ++totalCompressions,
        turnIndex: currentTurn,
        inputMessages: messages,
      };
      callsThisTurn.push(record);
      const watched: WatchedCall | undefined = opts.onTurn && {
        ...record,
        request: req,
        refused: false,
        asked: summarizer.asked!,
        statedTokens: null,
        windows: cm && windowsOf(strategy, viewOf(cm)),
        snapshot: snapshotStrategy(strategy),
      };
      if (watched) watchedCalls.push(watched);
      const answer = opts.compressor(record);
      if (answer !== null) return answer;
      if (watched) watched.refused = true;
      adapter.refused.add(req);
      return '';
    },
  });
  const membrane = new Membrane(adapter, { formatter: new NativeFormatter() });
  const summarizer = new GatedMembrane(adapter, { formatter: new NativeFormatter() });

  let cm: ContextManager | null = null;
  let compileErrors = 0;
  let selected: NormalizedMessage[] = [];
  let storedThen: StoredMessage[] = [];
  const makeStrategy = (config?: Record<string, unknown>): ContextStrategy => {
    const made = strategyFactory(config);
    if (opts.onTurn) {
      const select = made.select.bind(made);
      made.select = (...args) => {
        const entries: ContextEntry[] = select(...args);
        selected = structuredClone(entries.map(({ participant, content }) => ({ participant, content })));
        storedThen = structuredClone(args[0].getAll());
        return entries;
      };
    }
    return made;
  };
  let strategy: ContextStrategy;
  const open = async (): Promise<ContextManager> => {
    const manager = await ContextManager.open({
      path: tmpPath,
      strategy,
      membrane: summarizer,
    });
    // Compression defers indefinitely when history contains tool blocks
    // but no tool definitions are declared — declare the one synthetic
    // tool the workload generator emits, or nothing ever compresses.
    manager.setToolDefinitions([
      {
        name: 'fake_tool',
        description: 'synthetic workload tool',
        inputSchema: { type: 'object', properties: {} },
      },
    ]);
    return manager;
  };
  try {
    if (opts.recordTraces) process.env[LOG_SETTING] = traceLog;
    strategy = makeStrategy();
    cm = await open();

    const perTurn: TurnRecord[] = [];
    const budget =
      opts.compileBudget ?? { maxTokens: 100_000, reserveForResponse: 2000 };
    const maxTicks = opts.maxTicksPerTurn ?? 10;
    // Guarantee the sentinel: a custom prompt without it would make every
    // agent turn look like a compression call to the discriminator above.
    const agentSystem =
      opts.agentSystemPrompt === undefined
        ? AGENT_SYSTEM_PROMPT
        : opts.agentSystemPrompt.includes(AGENT_SENTINEL)
          ? opts.agentSystemPrompt
          : `${AGENT_SENTINEL} ${opts.agentSystemPrompt}`;

    for (let i = 0; i < workload.length; i++) {
      currentTurn = i;
      const turn = workload[i];
      const callsPerStep = ('callsPerStep' in turn ? turn.callsPerStep : undefined) ?? opts.callsPerStep;
      callsThisTurn = [];
      watchedCalls = [];
      const made = (): number => callsThisTurn.length;
      summarizer.mayCall = () => callsPerStep === undefined || made() < callsPerStep;
      if ('reopen' in turn) {
        await cm.close();
        strategy = makeStrategy(turn.reopen);
        cm = await open();
      } else if ('act' in turn) {
        await turn.act(cm);
      } else {
        cm.addMessage(turn.participant, turn.content);
      }

      let idleBeforeCompile: StrategySnapshot | null = null;
      let drainCutOff = false;

      if (callsPerStep === undefined) {
        // Drain compression work so the next compile reflects post-tick state.
        for (let k = 0; k < maxTicks; k++) {
          if (cm.isReady()) break;
          await cm.tick();
        }
        // One extra tick: isReady() can flip true the moment the queue empties,
        // but a follow-up merge may still be queued. tick() is a no-op when
        // there's nothing to do.
        await cm.tick();
      } else {
        let ticksLeft = GATED_TICKS;
        for (let quiet = 0; made() < callsPerStep && !idleBeforeCompile && !drainCutOff;) {
          const [before, queued] = [made(), queueLength(strategy)];
          await cm.tick().catch((error: unknown) => { if (!isCompressionWithdrawn(error)) throw error; });
          quiet = made() === before && queueLength(strategy) === queued ? quiet + 1 : 0;
          if (quiet === QUIET_TICKS) idleBeforeCompile = snapshotStrategy(strategy);
          else drainCutOff = --ticksLeft === 0 && made() < callsPerStep;
        }
      }

      let rawReq: unknown = null;
      let compileError: string | undefined;
      let compiled: CompileResult | null = null;
      let compileThrew: unknown;
      const injections: ContextInjection[] | undefined = turn.injections;
      selected = [];
      storedThen = [];
      const injected = structuredClone((injections ?? []).filter(({ position }) => position !== 'system')
        .map(({ namespace, content }) => ({ participant: `system_context:${namespace}`, content })));
      const callOpen = 'callOpen' in turn && turn.callOpen === true;
      if (!callOpen) try {
        // The compile itself can throw (e.g. the adaptive path's
        // newest-turn-retained guard fires when the workload compiles
        // mid-tool-cycle and the trailing orphan tool_use gets trimmed).
        // Count it the same as a downstream composition failure: this
        // harness measures survival, it doesn't require every compile
        // point to be a valid inference point.
        const result = await cm.compile(budget, injections, opts.compileOptions);
        compiled = result;

        // Tag the last compiled message with a cache breakpoint — production
        // agent callers typically mark the last message so the entire prior
        // turn is reusable. Without it, cache analysis becomes meaningless.
        // Invariant tests don't read the cache flag but pay nothing for it.
        const taggedMessages = result.messages.map((m, idx) => {
          const isLast = idx === result.messages.length - 1;
          return isLast ? { ...m, cacheBreakpoint: true } : m;
        });

        const normalized: NormalizedRequest = {
          messages: taggedMessages,
          system: agentSystem,
          config: { model: 'claude-sonnet-4-5', maxTokens: 1000 },
        };

        try {
          await membrane.complete(normalized, {
            onRequest: (r) => {
              rawReq = r;
            },
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          compileError = errMsg;
          compileErrors++;
          // Best-effort fallback so consumers can still see the intent of
          // what would have been sent (cache stats treat it as all-fresh).
          rawReq = {
            system: agentSystem,
            messages: taggedMessages.map((m) => ({
              role:
                m.participant === 'Claude' || m.participant === 'assistant'
                  ? 'assistant'
                  : 'user',
              content: m.content,
            })),
          };
          if (opts.verbose) {
            process.stderr.write(
              `  [${label}] turn ${i + 1} compile error: ${errMsg.slice(0, 120)}\n`,
            );
          }
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        compileThrew = err;
        compileError = errMsg;
        compileErrors++;
        if (opts.verbose) {
          process.stderr.write(
            `  [${label}] turn ${i + 1} compile threw: ${errMsg.slice(0, 120)}\n`,
          );
        }
      }

      const snapshot = snapshotStrategy(strategy);
      if (opts.recordTraces) takeTraces(traceLog, watchedCalls);
      const record: TurnRecord = {
        turnIndex: i,
        rawRequest: rawReq,
        compileError,
        snapshot,
        compressionsThisTurn: callsThisTurn,
      };
      perTurn.push(record);
      if (opts.onTurn) {
        const view = viewOf(cm);
        const stored = cm.getAllMessages();
        const price = (content: ContentBlock[]): number => view.estimateTokens({ content } as StoredMessage);
        const { total, request } = compiled?.renderStats ?? {};
        const handedOver = { system: agentSystem, messages: [...selected, ...injected], stored: storedThen };
        opts.onTurn({
          ...record,
          stored,
          storedTokens: stored.map((message) => view.estimateTokens(message)),
          windows: windowsOf(strategy, view),
          pins: cm.listPins().map((pin) => [pin.firstMessageId, pin.lastMessageId] as const),
          callOpen,
          compiled,
          handedOver,
          pricedTokens: compiled && (total
            ? total.tokens + (request?.injectedTokens ?? 0) + (request?.overheadTokens ?? 0)
            : handedOver.messages.reduce((sum, { content }) => sum + price(content), price([{ type: 'text', text: agentSystem }]))),
          compileThrew,
          idleBeforeCompile,
          drainCutOff,
          compressionsThisTurn: watchedCalls,
        });
      }

      if (opts.verbose) {
        const activeSummaries = snapshot.summaries.filter(
          (s) => !s.parentId,
        ).length;
        process.stderr.write(
          `  [${label}] turn ${i + 1}/${workload.length}: ` +
            `chunks=${snapshot.chunks.length}, ` +
            `summaries(active)=${activeSummaries}, ` +
            `compressions+${callsThisTurn.length} (total ${totalCompressions})\n`,
        );
      }
    }

    return {
      perTurn,
      totalCompressions,
      compileErrors,
    };
  } finally {
    if (opts.recordTraces) {
      if (logBefore === undefined) delete process.env[LOG_SETTING];
      else process.env[LOG_SETTING] = logBefore;
    }
    if (cm) {
      try {
        cm.close();
      } catch {
        /* ignore */
      }
    }
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
