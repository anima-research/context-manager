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
