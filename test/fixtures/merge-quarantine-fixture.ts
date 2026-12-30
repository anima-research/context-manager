import { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContextManager, AutobiographicalStrategy, KnowledgeStrategy } from '../../src/index.js';
import type { Chunk } from '../../src/strategies/autobiographical.js';
import type { ContentBlock } from '@animalabs/membrane';
import type { MessageStoreView, StrategyContext, SummaryEntry } from '../../src/types/index.js';

export const dir = mkdtempSync(join(tmpdir(), 'held-summary-'));
after(() => rmSync(dir, { recursive: true, force: true }));

export const CONFIG = {
  compressionModel: 'same-model', targetChunkTokens: 100, recentWindowTokens: 0, headWindowTokens: 0,
  autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99, mergeAttemptLimit: 2, hierarchical: true,
  l1HoldbackChunks: 0, compressionRefusalCurveFallbacks: 0, quarantineAlarmIntervalMs: 0,
};

const KV_UNIFIED = {
  policy: {
    alpha: 0.7, budgetLowRatio: 0.5, budgetHighRatio: 0.9, budgetUnderLambda: 10, budgetOverLambda: 10,
    cacheLambda: 1, cacheScale: 1000, cacheReadPrice: 0.1, cacheWritePrice: 1.25,
    continuityLambda: 1, continuityScale: 1000, continuityRecencyHalfLifeTokens: 1000, continuityRecencyFloor: 0.2,
    continuityStableHalfLife: 10, continuityStableFloor: 0.25,
  },
  tokenBucketSize: 100, continuityBucketSize: 100, fidelityBucketSize: 100, labelCeiling: 10_000, adoptEpsilon: 0,
  treeifyNonContiguousSummaries: false, preserveGapBearingSummaries: false,
};
export const FOLDING_MODES: ReadonlyArray<readonly [name: string, config: Record<string, unknown>]> = [
  ['hierarchical', {}],
  ['flat-profile', { adaptiveResolution: true }],
  ['oldest-first', { adaptiveResolution: true, foldingStrategy: 'oldest-first' }],
  ['kv-stable', { adaptiveResolution: true, foldingStrategy: 'kv-stable' }],
  ['kv-unified', { adaptiveResolution: true, foldingStrategy: 'kv-unified', kvUnified: KV_UNIFIED }],
];

export interface Probe extends AutobiographicalStrategy {
  readonly all: SummaryEntry[];
  readonly queue: Array<{ level: number; sourceIds: string[]; attempts?: number; refusedRun?: string }>;
  readonly waiting: number;
  chunkList(): Chunk[];
  heldIds(): string[];
  records(): Array<Record<string, unknown>>;
  persistQuarantine(records: Array<Record<string, unknown>>): void;
  queueMerge(level: number, sourceIds: string[]): void;
  set(options: Record<string, unknown>): void;
  run(chunk: Chunk, ctx: StrategyContext): Promise<void>;
  head(store: MessageStoreView, pos: number): { start: number; end: number };
  queued(store: MessageStoreView): boolean;
  requestLeavesOut(): string[];
  carryUp(summary: SummaryEntry): SummaryEntry;
  alarm(): void;
}
export type ProbeClass = new (config: never) => Probe;

function probe<T extends new (...args: any[]) => AutobiographicalStrategy>(Strategy: T) {
  return class extends Strategy {
    get all(): SummaryEntry[] { return this.summaries; }
    get queue(): Array<{ level: number; sourceIds: string[]; attempts?: number; refusedRun?: string }> { return this.mergeQueue; }
    get waiting(): number { return this.compressionQueue.length; }
    chunkList(): Chunk[] { return this.chunks; }
    heldIds(): string[] { return [...this.mergeHeldSourceIds()].sort(); }
    records(): Array<Record<string, unknown>> { return [...this.mergeQuarantine.values()].map((r) => ({ ...r })); }
    persistQuarantine(records: Array<Record<string, unknown>>): void { this.store?.setStateJson(this.mergeQuarantineStateId, records); }
    queueMerge(level: number, sourceIds: string[]): void { this.enqueueMerge({ level, sourceIds }); }
    set(options: Record<string, unknown>): void { Object.assign(this.config, options); }
    run(chunk: Chunk, ctx: StrategyContext): Promise<void> { return this.compressChunkHierarchical(chunk, ctx); }
    head(store: MessageStoreView, pos: number): { start: number; end: number } { return this.headAsOf(store, pos); }
    queued(store: MessageStoreView): boolean { return this.compressionWorkQueued(store, 'hierarchical'); }
    requestLeavesOut(): string[] { return [...(this as unknown as { requestExclusions(q: undefined): { summaryIds: Set<string> } }).requestExclusions(undefined).summaryIds]; }
    alarm(): void {
      this.set({ quarantineAlarmIntervalMs: 1 });
      this.soundMergeQuarantineAlarmIfNeeded();
      this.set({ quarantineAlarmIntervalMs: 0 });
    }
    carryUp(summary: SummaryEntry): SummaryEntry {
      const carry = { ...summary, id: `${summary.id}-carried`, level: summary.level + 1, sourceLevel: summary.level, sourceIds: [summary.id], carriedFrom: summary.id };
      this.pushSummary(carry as SummaryEntry);
      this.setMergedInto(this.all.find((s) => s.id === summary.id)!, carry.id);
      return carry as SummaryEntry;
    }
  };
}
export const Autobiographical: ProbeClass = probe(AutobiographicalStrategy);
export const Knowledge: ProbeClass = probe(KnowledgeStrategy);

export interface Sent { kind: 'chunk' | 'merge' | 'transition'; text: string; wide: string; model?: string }

export const answer = (stopReason: string, content: unknown[] = []): unknown => ({ content, stopReason, usage: { inputTokens: 100, outputTokens: 1 } });
export const failure = (fields: Record<string, unknown>): Error => Object.assign(new Error('zz provider failure'), fields);
export const POLICY_BLOCK = (): Error => failure({ type: 'safety', providerErrorCode: 'cyber_policy', httpStatus: 400, retryable: false });

function summarizer() {
  const sent: Sent[] = [];
  const state = { refuse: (_request: Sent): boolean => false, respond: (_request: Sent): unknown => undefined, refused: 0, answered: 0 };
  const membrane = {
    complete: async (request: { messages: Array<{ content: ContentBlock[] }>; system?: unknown; tools?: unknown; config?: { model?: string } }) => {
      const blocks = request.messages.flatMap((m) => m.content.map((b) => JSON.stringify(b)));
      const text = blocks.join('\n');
      const opening = blocks.findIndex((b) => b.includes('You will soon form a new memory'));
      const kind = opening >= 0 ? 'chunk' : /You have just reviewed|Please consolidate/.test(text) ? 'merge' : 'transition';
      const entry: Sent = { kind, text, wide: JSON.stringify([request.system, request.tools]), model: request.config?.model };
      sent.push(entry);
      const other = state.respond(entry);
      if (other instanceof Error) throw other;
      if (other !== undefined) return other;
      if (state.refuse(entry)) {
        state.refused++;
        return {
          content: [], stopReason: 'refusal', usage: { inputTokens: 100, outputTokens: 0 },
          raw: { response: { stop_details: { category: 'cyber' } } },
        };
      }
      const label = kind === 'chunk'
        ? `memory-of-${blocks.slice(opening).join('\n').match(/raw-(\d+) /)?.[1]}.`
        : `${kind}-${++state.answered}.`;
      return { content: [{ type: 'text', text: `${label} ${'remembered '.repeat(6)}` }], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } };
    },
  };
  return { membrane: membrane as never, sent, state };
}

const context = (manager: ContextManager): StrategyContext =>
  (manager as unknown as { createStrategyContext(): StrategyContext }).createStrategyContext();

export async function quietly<T>(body: () => Promise<T> | T): Promise<{ result: T; lines: string[] }> {
  const saved = { warn: console.warn, error: console.error };
  const lines: string[] = [];
  console.warn = console.error = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
  try { return { result: await body(), lines }; } finally { Object.assign(console, saved); }
}

export const textOf = (i: number): string => `raw-${i} ${'substantive '.repeat(12)}`;
export const label = (content: unknown): string => {
  const n = JSON.stringify(content).match(/raw-(\d+) /)?.[1];
  assert.ok(n !== undefined, `premise: a fixture message carries its raw-N label (${JSON.stringify(content).slice(0, 80)})`);
  return `raw-${n} `;
};
export const first = (summary: SummaryEntry): string => summary.content.split(' ')[0]!;

export class Fixture {
  added = 0;
  private constructor(
    readonly path: string, readonly strategy: Probe, readonly manager: ContextManager,
    readonly sent: Sent[], readonly state: ReturnType<typeof summarizer>['state'],
  ) {}

  static async open(
    path: string, config: Record<string, unknown> = {}, Strategy: ProbeClass = Autobiographical,
    host: Pick<Parameters<typeof ContextManager.open>[0], 'viewFilter'> = {},
  ): Promise<Fixture> {
    const strategy = new Strategy({ ...CONFIG, ...config } as never);
    const { membrane, sent, state } = summarizer();
    const { result: manager } = await quietly(() => ContextManager.open({ path, strategy, membrane, ...host }));
    return new Fixture(path, strategy, manager, sent, state);
  }

  static async beside(other: Fixture, config: Record<string, unknown> = {}): Promise<Fixture> {
    const strategy = new Autobiographical({ ...CONFIG, ...config } as never);
    const { membrane, sent, state } = summarizer();
    const { result: manager } = await quietly(() => ContextManager.open({ store: other.manager.getStore(), strategy, membrane }));
    const fx = new Fixture(other.path, strategy, manager, sent, state);
    fx.added = other.added;
    return fx;
  }

  static async grown(name: string, config: Record<string, unknown> = {}, Strategy: ProbeClass = Autobiographical, messages = 24): Promise<Fixture> {
    const fx = await Fixture.open(join(dir, name), config, Strategy);
    await fx.grow(messages);
    return fx;
  }

  get ctx(): StrategyContext { return context(this.manager); }

  async ticks(n: number): Promise<string[]> {
    const { lines } = await quietly(async () => { for (let i = 0; i < n; i++) await this.strategy.tick(this.ctx); });
    return lines;
  }

  add(messages: number, content: (i: number) => ContentBlock[] = (i) => [{ type: 'text', text: textOf(i) }]): string[] {
    const ids: string[] = [];
    for (let i = 0; i < messages; i++, this.added++) ids.push(this.manager.addMessage(this.added % 2 ? 'Claude' : 'User', content(this.added)));
    return ids;
  }

  async compress(): Promise<void> {
    await quietly(() => this.manager.compile());
    for (let i = 0; i < 60 && this.strategy.waiting > 0; i++) await this.ticks(1);
    assert.equal(this.strategy.waiting, 0, 'premise: no chunk waits');
  }

  async grow(messages: number): Promise<void> {
    this.add(messages);
    await this.compress();
  }

  inOrder(level: number): SummaryEntry[] {
    const at = new Map(this.ctx.messageStore.getAll().map((m, i) => [m.id, i] as const));
    return this.strategy.all.filter((s) => s.level === level).sort((a, b) => at.get(a.sourceRange.first)! - at.get(b.sourceRange.first)!);
  }

  async merge(level: number, sources: SummaryEntry[]): Promise<void> {
    this.strategy.queueMerge(level, sources.map((s) => s.id));
    assert.equal(this.strategy.queue.length, 1, 'premise: the merge is queued alone');
    await this.ticks(1);
  }

  async refusedMerge(level: number, sources: SummaryEntry[]): Promise<void> {
    const before = this.strategy.records().length;
    const refuse = this.state.refuse;
    this.state.refuse = (request) => request.kind === 'merge';
    await this.merge(level, sources);
    await this.ticks(1);
    this.state.refuse = refuse;
    assert.deepEqual(this.strategy.records().slice(before).map((r) => r.sourceIds), [sources.map((s) => s.id)], 'premise: the refused merge is quarantined');
    const held = new Set(this.strategy.heldIds());
    assert.ok(sources.every((s) => held.has(s.id)), 'premise: its record holds its sources');
  }

  async nextChunkRequest(): Promise<Sent> {
    this.add(6);
    await quietly(() => this.manager.compile());
    const chunk = this.strategy.chunkList().find((c) => !c.compressed);
    assert.ok(chunk, 'premise: a new chunk waits');
    const before = this.sent.length;
    await quietly(() => this.strategy.run(chunk, this.ctx));
    assert.equal(this.sent.length, before + 1, 'the chunk took one call');
    assert.ok(chunk.compressed, 'the chunk compressed');
    return this.sent[before]!;
  }

  rawUnder(summary: SummaryEntry): string[] {
    if (summary.level === 1) return summary.sourceIds.map((id) => label(this.ctx.messageStore.get(id)!.content));
    return summary.sourceIds.flatMap((id) => this.rawUnder(this.strategy.all.find((s) => s.id === id)!));
  }

  async close(): Promise<void> { await this.manager.close(); }
}

export function assertLeftOut(fx: Fixture, request: Sent, summaries: SummaryEntry[], what: string): void {
  for (const summary of summaries) {
    assert.ok(!request.text.includes(first(summary)), `${what} leaves out ${summary.id}'s text (${first(summary)})`);
    assert.ok(!request.text.includes(`Recall memory ${summary.id}.`), `${what} asks for no recall of ${summary.id}`);
    for (const raw of fx.rawUnder(summary)) assert.ok(!request.text.includes(raw), `${what} doesn't show ${summary.id}'s ${raw.trim()} raw instead`);
  }
}
export function assertCarried(request: Sent, summaries: SummaryEntry[], what: string): void {
  for (const summary of summaries) assert.ok(request.text.includes(first(summary)), `${what} recalls ${summary.id} (${first(summary)})`);
}
