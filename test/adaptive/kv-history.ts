import { CanonicalSummaryForest } from '../../src/adaptive/kv-unified.js';
import type { AcceptedPresentationReference, PresentedLeaf, ProviderCacheReference } from '../../src/adaptive/kv-unified-policy.js';
import type { PickerInputs } from '../../src/adaptive/picker.js';
import { renderLayout } from '../../src/adaptive/render-offsets.js';
import type { KvUnifiedOptions } from '../../src/adaptive/strategies/kv-unified.js';
import { SummaryTree } from '../../src/adaptive/summary-tree.js';
import { MockChronicle } from './harness.js';

export interface HistoryCompile {
  readonly inputs: PickerInputs;
  readonly maxTokens: number;
  readonly options: KvUnifiedOptions;
}

/** The compiles of one growing history. Before each, messages arrive, the
 * oldest open ones are summarized, and at random summaries merge, costs are
 * recalibrated, a message is pinned, unpinned, locked or let go, and the
 * immutable prefix changes. `next(frontier)` hands back the cut the compile
 * chose; most are accepted and become the next compile's presentation and
 * cache reference, as a host's receipts do (an unmoved leaf keeps its entry
 * object). `next(null)`: the compile was refused. */
export function* kvHistory(seed: number, compiles: number): Generator<HistoryCompile, void, ReadonlyMap<string, number> | null> {
  let state = seed * 2654435761 >>> 0 || 1;
  const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const below = (n: number) => Math.floor(random() * n);
  const history = new MockChronicle({ recallPairTokens: 40, mergeThreshold: 3 });
  const append = () => {
    const chunk = history.addChunk({ id: `m${history.chunks.length}`, rawTokens: 20 + below(200) });
    if (random() < 0.5) chunk.salience = random();
  };
  for (let i = 0; i < 6; i++) append();
  const policy = {
    alpha: 0.7, budgetLowRatio: 0.6, budgetHighRatio: 0.85, budgetUnderLambda: 1_000, budgetOverLambda: 4_000,
    cacheLambda: 100, cacheScale: 500, cacheReadPrice: 0.1, cacheWritePrice: 2,
    continuityLambda: 100, continuityScale: 500, continuityRecencyHalfLifeTokens: 900, continuityRecencyFloor: 0.2,
    continuityStableHalfLife: 5, continuityStableFloor: 0.25, ageBandSteps: seed % 4 === 0 ? 0 : 4,
  };
  const wall = 2_000 + below(1_500);
  const adoptEpsilon = [10, 200, 1_000][seed % 3];
  let presentation: AcceptedPresentationReference | undefined;
  let cache: ProviderCacheReference | undefined;
  for (let compile = 0; compile < compiles; compile++) {
    for (let k = below(4); k >= 0; k--) append();
    const open = history.chunks.filter((chunk) => !chunk.l1Id);
    while (open.length >= 10) history.produceL1(open.splice(0, 4).map((chunk) => chunk.id));
    if (random() < 0.3) history.preProduceUpperLevels();
    const some = history.chunks[below(history.chunks.length)];
    const event = random();
    if (event < 0.15) some.rawTokens += below(20);
    else if (event < 0.3) {
      for (const id of history.summaries.keys()) if (random() < 0.3) history.recallPairTokens.set(id, 20 + below(60));
    } else if (event < 0.4 && !some.lockedByAgent) some.pinned = !some.pinned;
    else if (event < 0.5 && !some.pinned) {
      some.lockedByAgent = !some.lockedByAgent;
      some.currentResolution = presentation?.leaves.get(some.id)?.level ?? 0;
    }
    const head = history.chunks[0], tail = history.chunks.slice(-2);
    const inputs: PickerInputs = {
      chunks: random() < 0.5 ? history.chunks.map((chunk) => ({ ...chunk })) : [...history.chunks],
      summaries: new Map(history.summaries), recallPairTokens: new Map(history.recallPairTokens),
      headTokens: head.rawTokens, tailTokens: tail[0].rawTokens + tail[1].rawTokens + 7,
      headChunkIds: new Set([head.id]), tailChunkIds: new Set(tail.map((chunk) => chunk.id)),
    };
    const frontier = yield {
      inputs, maxTokens: random() < 0.1 ? wall * 0.8 : wall,
      options: {
        policy, adoptEpsilon, tokenBucketSize: 200, continuityBucketSize: 200, fidelityBucketSize: 400, labelCeiling: 100_000,
        treeifyNonContiguousSummaries: false, preserveGapBearingSummaries: false, hysteresisCertificate: true,
        latentDemand: { mergeThreshold: 3, fallbackRecallTokens: 40, maxCandidates: 8, mode: 'joint' },
        ...(presentation ? { presentation } : {}), ...(cache ? { cache } : {}),
        currentImmutablePrefixHash: random() < 0.1 ? 'changed' : 'prefix',
      },
    };
    if (!frontier || random() < 0.2) continue;
    const before = presentation;
    const currentSeq = (before?.currentSeq ?? 0) + 1;
    presentation = {
      currentSeq,
      leaves: new Map(new CanonicalSummaryForest(inputs).orderedLeaves().map((leaf): [string, PresentedLeaf] => {
        const level = frontier.get(leaf.id) ?? 0;
        const repHash = leaf.repHashes[leaf.availableLevels.indexOf(level)];
        const entry = before?.leaves.get(leaf.id);
        return [leaf.id, entry && entry.level === level && entry.repHash === repHash ? entry : { level, repHash, lastChangedSeq: currentSeq }];
      })),
    };
    const layout = renderLayout(inputs, new SummaryTree(inputs), frontier);
    const units = layout.units.length;
    cache = { immutablePrefixHash: 'prefix', layout, markers: [Math.ceil(units / 2), units].map((unitIndex) => ({
      unitIndex, offset: layout.units[unitIndex]?.offset ?? layout.totalTokens })) };
  }
}
