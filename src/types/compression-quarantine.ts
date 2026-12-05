import type { ContextStrategy } from './strategy.js';

/** Opaque load identity, scoped to this strategy/store/namespace/branch, not its message head. */
export interface CompressionQuarantineBinding {
  namespace: string;
  branch: string;
  loadId: string;
}

export interface CompressionQuarantineRecordView {
  key: string;
  /** Actual native event/claim identity; null for synthetic legacy lineage. */
  generation: string | null;
  /** Trustworthy native generation/key/family, not coverage or eligibility. */
  selectable: boolean;
  chunkSourceHash: string;
  familyKey: string | null;
  canonicalRequestHash: string | null;
  frontierHash: string | null;
  created: number | null;
  recordedModel: string | null;
  /** No historical provider/credential is inferred from a model or aggregate. */
  recordedProvider: null;
  /**
   * The refusal category (such as `cyber`) only when every refusal outcome in
   * this record recorded one and all agree on it; null otherwise, including
   * when any refusal outcome recorded none (records written before categories
   * were kept) and when the record has no refusal outcome. Per outcome in
   * `outcomes`.
   */
  recordedCategory: string | null;
  sourceIds: string[] | null;
  sourceIdsComplete: boolean;
  membership: 'recorded' | 'loaded-chunk' | 'unknown';
  /** Exact source-id hash matches a currently loaded chunk; not an eligibility verdict. */
  loadedChunkMatch: boolean;
  profile: {
    accountingVersion: number | null;
    fallbackLimit: number | null;
    contextBudgetTokens: number | null;
    sourceOnlyFallbackEnabled: boolean | null;
  };
  /**
   * `refusalCategory`: a refusal outcome's recorded category, or null (none
   * recorded, or not a refusal). Optional, so a producer written before it was
   * added still satisfies this type; absent reads as null.
   */
  outcomes: { outcome: string; stopReason: string | null; refusalCategory?: string | null; requestHash: string | null }[];
  outcomesComplete: boolean;
  sameSourceRecords: number;
  /** Current accounting/fallback config matches this recorded request regime, NOT necessarily today’s prepared request hash or cap; not eligibility. */
  countsTowardShapeCap: boolean;
  /** Same-source records in that regime, including this one; zero when it does not count. */
  sameRegimeRecords: number;
  siblingKeys: string[];
  siblingKeysComplete: boolean;
}

export type CompressionQuarantineInspection = {
  status: 'ok';
  binding: CompressionQuarantineBinding;
  configuredModel: string | null;
  configuredProvider: null;
  configuredCredentialAlias: null;
  records: CompressionQuarantineRecordView[];
  totalRecords: number;
  /** Completeness of this selection (an exact-key query is not a full list). */
  complete: boolean;
} | { status: 'unreadable'; reason?: 'ledger-entry' | 'store-read' }
  | { status: 'branchUnavailable' | 'invalidSelection' };

export interface CompressionQuarantineReleaseSelection {
  key: string;
  expectedGeneration: string;
  expectedBinding: CompressionQuarantineBinding;
}

export type CompressionQuarantineReleaseResult = {
  status: 'released';
  key: string;
  generation: string;
  /** Records, not chunks, queue ownership, coverage, or debt. */
  remainingRecords: number;
} | { status: 'unreadable'; reason?: 'ledger-entry' | 'store-read' }
  | { status: 'stale' | 'not-held' | 'unsupported' | 'branchUnavailable' | 'invalidSelection' };

/** Optional capability on the already loaded strategy. Never fall back to legacy clear-all. */
export interface KeyedCompressionQuarantineStrategy extends ContextStrategy {
  inspectCompressionRefusalQuarantine(options?: { key?: string; limit?: number }): CompressionQuarantineInspection;
  /** Write failures throw: the caller must treat the result as uncertain, not retry automatically. */
  releaseCompressionRefusalQuarantine(selection: CompressionQuarantineReleaseSelection): Promise<CompressionQuarantineReleaseResult>;
}

/** Checks only the two methods: unknown input is not established as a full ContextStrategy. */
export function isKeyedCompressionQuarantineStrategy(strategy: unknown): strategy is Pick<KeyedCompressionQuarantineStrategy,
  'inspectCompressionRefusalQuarantine' | 'releaseCompressionRefusalQuarantine'> {
  const candidate = strategy as Partial<KeyedCompressionQuarantineStrategy>;
  return candidate !== null && (typeof candidate === 'object' || typeof candidate === 'function') && typeof candidate.inspectCompressionRefusalQuarantine === 'function' &&
    typeof candidate.releaseCompressionRefusalQuarantine === 'function';
}
