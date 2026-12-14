import { createHash } from 'node:crypto';
import type { ChunkId } from './folding-strategy.js';
import type { PresentedLeaf, ProviderCacheReference } from './kv-unified-policy.js';

export interface PendingPresentationSubmission {
  submissionId: string;
  requestHash: string;
  layoutHash: string;
  leaves: ReadonlyMap<ChunkId, PresentedLeaf>;
}

export interface PresentationDelta {
  leafId: ChunkId;
  value: PresentedLeaf | null;
}

export interface PresentationReceipt {
  sequence: number;
  receiptHash: string;
  parentReceiptHash: string | null;
  submissionId: string;
  requestHash: string;
  layoutHash: string;
  acceptedAt: number;
  changes: readonly PresentationDelta[];
}

export interface ReceiptChainSnapshot {
  head: PresentationReceipt | null;
  leaves: ReadonlyMap<ChunkId, PresentedLeaf>;
  cache: ProviderCacheReference | null;
  wireReceipt?: ObservedCacheWireReceipt | null;
}

export interface ObservedCacheWireReceipt {
  requestHash: string;
  acceptedAt: number;
  markers: Array<{ ordinal: number; prefixHash: string; estimatedOffset: number }>;
}

/** A run of raw (unfolded) leaves. A raw leaf's `repHash` is exactly
 * `raw:<its id>`, so it is derived from the id on decode instead of being
 * stored per leaf; a `repHash` that merely looks like one but does not
 * match the id stays a literal `PresentedLeaf`. */
export interface RawLeafRun {
  raw: true;
  level: number;
  lastChangedSeq: number;
}

/** One run of the run-length encoded leaf table: consecutive leaves (in
 * presentation order) that share the same `PresentedLeaf`, or that are all
 * raw with the same `level` and `lastChangedSeq`. Every chunk folded under
 * one summary shares its representative, so a 23k-leaf table from a
 * six-week session is a few dozen runs (#148).
 *
 * `ids` is the run's leaf ids, gap-coded: a string is a literal id; a positive
 * integer `k` is "the previous id plus k"; a negative integer `-n` is "the next
 * n ids, each the previous plus one". Only canonical-decimal ids (no sign, no
 * leading zeros, safe-integer range) take part in the arithmetic, so the
 * exact id strings and their order survive a round trip; any other id
 * (`"007"`, `"a"`) is kept verbatim and restarts the arithmetic. */
export interface LeafRun {
  value: PresentedLeaf | RawLeafRun | null;
  ids: Array<ChunkId | number>;
}

/** Upper bound on the leaves one persisted table (or change list) may expand
 * to, checked from the gap codes BEFORE any expansion so a corrupt `-n`
 * cannot allocate without limit. Two orders of magnitude above the longest
 * session seen (23k leaves after six weeks). */
export const MAX_DECODED_LEAVES = 2_097_152;

export interface SerializedReceiptHead extends Omit<PresentationReceipt, 'changes'> {
  changeRuns: LeafRun[];
}

/** The persisted form before #148: one `[id, leaf]` pair per presented leaf,
 * so every write cost O(messages) bytes and the record log grew as
 * O(accepted calls × messages). Still accepted by `deserialize`; never
 * written. */
export interface SerializedReceiptChainV1 {
  head: PresentationReceipt | null;
  leaves: Array<[ChunkId, PresentedLeaf]>;
  cache: ProviderCacheReference | null;
  settledSubmissionIds: string[];
  wireReceipt: ObservedCacheWireReceipt | null;
}

export interface SerializedReceiptChainV2 {
  format: 2;
  head: SerializedReceiptHead | null;
  leafRuns: LeafRun[];
  cache: ProviderCacheReference | null;
  settledSubmissionIds: string[];
  wireReceipt: ObservedCacheWireReceipt | null;
}

export type SerializedReceiptChain = SerializedReceiptChainV1 | SerializedReceiptChainV2;

/** The persisted form written since format 3: the receipt slot no longer
 * carries the leaf table. The table lives in a second slot (the leaf base,
 * `SerializedLeafBase`), rewritten only at compaction; the receipt slot names
 * which base it builds on and carries the change lists of every presentation
 * accepted since, oldest first. A write therefore costs O(changes since the
 * last compaction) instead of O(leaves).
 *
 * Restoring takes the base whose `receiptHash` is `leafBase.receiptHash` and
 * applies `leafDeltas`. A base whose `receiptHash` is instead the head's own
 * is the table AT the head, written by a compaction whose follow-up receipt
 * write did not land; it is used as is. Every prefix of the write sequence
 * `persist` issues restores to the chain as of its last receipt write. */
export interface SerializedReceiptChainV3 {
  format: 3;
  head: SerializedReceiptHead | null;
  leafBase: { receiptHash: string | null };
  leafDeltas: LeafRun[][];
  cache: ProviderCacheReference | null;
  settledSubmissionIds: string[];
  wireReceipt: ObservedCacheWireReceipt | null;
}

/** The leaf table at one head receipt (`receiptHash`; null before any). */
export interface SerializedLeafBase {
  format: 3;
  receiptHash: string | null;
  leafRuns: LeafRun[];
}

/** Where `KvUnifiedReceiptChain.persist` writes: the receipt slot or the
 * leaf-base slot. Writes run in the order given, and the store must keep
 * that order: a crash may lose a tail of them, but never one write while
 * keeping a later one. A write that throws stops the sequence and leaves the
 * chain to resend what it had not confirmed. */
export type ReceiptPersistTarget = 'receipt' | 'base';

/** A compaction is due once the change lists, multiplied by their count,
 * exceed twice the base: the square-root rule that minimises base rewrites
 * plus receipt growth per accepted change. It is also due at this many
 * lists, so a restore normally replays at most this many; more only after
 * base writes that failed. */
export const MAX_PERSISTED_LEAF_DELTAS = 256;

/** The leaf-base slot holds neither the base a format-3 receipt names nor
 * the table at its head: another chain wrote one of the two slots of this
 * namespace. The receipt can't be restored, but nothing in it is damaged. */
export class LeafBaseMismatchError extends Error {
  constructor(
    readonly baseReceiptHash: string | null,
    readonly expectedBaseReceiptHash: string | null,
    readonly headReceiptHash: string | null,
  ) {
    super(
      `kv-unified receipt: the leaf base is the table at receipt ${String(baseReceiptHash)}, ` +
        `but the receipt builds on ${String(expectedBaseReceiptHash)} (head ${String(headReceiptHash)})`,
    );
    this.name = 'LeafBaseMismatchError';
  }
}

/** Settled submission ids are only consulted to make a late accept/fail for
 * an already-settled flight a no-op; the persisted form always carried the
 * last 256, this bounds the in-memory set the same way. */
const SETTLED_RETAINED = 256;

/** Pure single-flight receipt state machine. Persistence is layered on its
 * serializable snapshots by the strategy. Identical-layout keepalives update
 * cache state but deliberately do not advance presentation continuity. */
export class KvUnifiedReceiptChain {
  private headValue: PresentationReceipt | null;
  private leavesValue: Map<ChunkId, PresentedLeaf>;
  private cacheValue: ProviderCacheReference | null;
  private wireReceiptValue: ObservedCacheWireReceipt | null;
  private pending: (Omit<PendingPresentationSubmission, 'leaves'> & { leaves: Map<ChunkId, PresentedLeaf> }) | null = null;
  private settled = new Set<string>();
  /** Format-3 persistence: the leaf base the persisted receipt builds on
   * (null until one is written in this chain's lifetime, or restored), the
   * encoded change lists persisted on top of it, and the change lists of
   * presentations accepted since the last receipt write. */
  private persistedBase: { receiptHash: string | null; bytes: number } | null = null;
  private persistedDeltas: LeafRun[][] = [];
  private persistedDeltaBytes = 0;
  private unpersistedDeltas: PresentationDelta[][] = [];

  constructor(snapshot?: ReceiptChainSnapshot) {
    this.headValue = snapshot?.head ?? null;
    this.leavesValue = new Map(snapshot?.leaves ?? []);
    this.cacheValue = snapshot?.cache ?? null;
    this.wireReceiptValue = snapshot?.wireReceipt ?? null;
  }

  /** Restore a persisted chain from a receipt that carries its own leaf
   * table: format 2 (#148) or the pre-#148 shape (a `leaves` array of pairs).
   * Format 3 keeps the table in a second slot and restores through
   * `restore`. Anything else throws: a
   * receipt that silently restored as an empty leaf table would make the
   * next presentation measure continuity against nothing and treat every
   * leaf as changed (#97), which is worse than a loud failure at load. */
  static deserialize(value: SerializedReceiptChain): KvUnifiedReceiptChain {
    if (!isRecord(value)) {
      throw new Error('kv-unified receipt: persisted value is not an object');
    }
    let chain: KvUnifiedReceiptChain;
    if (isSerializedV2(value)) {
      if (!Array.isArray(value.leafRuns)) {
        throw new Error('kv-unified receipt: format 2 without a leafRuns array');
      }
      chain = new KvUnifiedReceiptChain({
        head: value.head == null ? null : deserializeHead(value.head),
        leaves: decodeLeafTable(value.leafRuns),
        cache: value.cache ?? null,
        wireReceipt: value.wireReceipt ?? null,
      });
    } else if (Array.isArray((value as SerializedReceiptChainV1).leaves)) {
      const legacy = value as SerializedReceiptChainV1;
      chain = new KvUnifiedReceiptChain({
        head: legacy.head == null ? null : legacyHead(legacy.head),
        leaves: new Map(legacy.leaves),
        cache: legacy.cache ?? null,
        wireReceipt: legacy.wireReceipt ?? null,
      });
    } else {
      const format = (value as { format?: unknown; v?: unknown }).format ?? (value as { v?: unknown }).v;
      throw new Error(
        `kv-unified receipt: unknown persisted shape${format === undefined ? '' : ` (format ${String(format)})`}`,
      );
    }
    const settled = Array.isArray(value.settledSubmissionIds) ? value.settledSubmissionIds : [];
    chain.settled = new Set(settled.filter((id): id is string => typeof id === 'string').slice(-SETTLED_RETAINED));
    return chain;
  }

  get head(): PresentationReceipt | null { return this.headValue; }
  get leaves(): ReadonlyMap<ChunkId, PresentedLeaf> { return this.leavesValue; }
  get cache(): ProviderCacheReference | null { return this.cacheValue; }
  get wireReceipt(): ObservedCacheWireReceipt | null { return this.wireReceiptValue; }
  get inFlightSubmissionId(): string | null { return this.pending?.submissionId ?? null; }

  /** Bind a new provider submission. An unsettled earlier flight is
   * superseded, not defended: the caller composes a new request only after
   * the previous one is dead (transport error before any usage event, a
   * provider or framework retry, a restart), and `accept` requires the
   * matching in-flight id, so nothing could ever settle it. Throwing here
   * turned every such transient into a second, self-inflicted failure of the
   * retry ("… is still in flight", devops agent 2026-09-16). The superseded
   * id is returned so the strategy can log it; a late accept/fail for it is a
   * duplicate no-op, never a state change. The one duplicate that changes
   * state is an accept or fail carrying the in-flight submission's own id,
   * begun again after that id settled (outside the unique-id contract): it
   * ends that flight. */
  begin(submission: PendingPresentationSubmission): { superseded: string | null } {
    if (!submission.submissionId) throw new Error('kv-unified submissionId must be non-empty');
    let superseded: string | null = null;
    if (this.pending) {
      superseded = this.pending.submissionId;
      this.markSettled(superseded);
      this.pending = null;
    }
    this.pending = { ...submission, leaves: new Map(submission.leaves) };
    return { superseded };
  }

  accept(
    submissionId: string,
    acceptedAt: number,
    cache: ProviderCacheReference | null,
    wireReceipt?: Omit<ObservedCacheWireReceipt, 'acceptedAt'>,
  ): { presentationAdvanced: boolean; duplicate: boolean } {
    if (this.settled.has(submissionId)) {
      // A duplicate carrying the in-flight id ends that flight (begin).
      if (this.pending?.submissionId === submissionId) this.pending = null;
      return { presentationAdvanced: false, duplicate: true };
    }
    const pending = this.requirePending(submissionId);
    this.pending = null;
    this.markSettled(submissionId);
    this.cacheValue = cache;
    if (wireReceipt) this.wireReceiptValue = { ...wireReceipt, acceptedAt };
    if (this.headValue?.layoutHash === pending.layoutHash) {
      return { presentationAdvanced: false, duplicate: false };
    }
    const changes = diffLeaves(this.leavesValue, pending.leaves);
    const sequence = (this.headValue?.sequence ?? 0) + 1;
    const parentReceiptHash = this.headValue?.receiptHash ?? null;
    const receiptPayload = {
      sequence,
      parentReceiptHash,
      submissionId,
      requestHash: pending.requestHash,
      layoutHash: pending.layoutHash,
      acceptedAt,
      changes,
    };
    const receiptHash = createHash('sha256').update(JSON.stringify(receiptPayload)).digest('hex');
    this.headValue = { ...receiptPayload, receiptHash };
    // `begin` already copied the submission's leaves into `pending`, which
    // nothing else references, so the chain takes that map as its own.
    this.leavesValue = pending.leaves;
    if (changes.length > 0) this.unpersistedDeltas.push(changes);
    return { presentationAdvanced: true, duplicate: false };
  }

  fail(submissionId: string): void {
    if (this.settled.has(submissionId)) {
      if (this.pending?.submissionId === submissionId) this.pending = null;
      return;
    }
    this.requirePending(submissionId);
    this.pending = null;
    this.markSettled(submissionId);
  }

  snapshot(): ReceiptChainSnapshot {
    return {
      head: this.headValue,
      leaves: new Map(this.leavesValue),
      cache: this.cacheValue,
      wireReceipt: this.wireReceiptValue,
    };
  }

  serialize(): SerializedReceiptChainV2 {
    return {
      format: 2,
      head: this.headValue ? serializeHead(this.headValue) : null,
      leafRuns: encodeLeafRuns(this.leavesValue),
      cache: this.cacheValue,
      settledSubmissionIds: [...this.settled].slice(-SETTLED_RETAINED),
      wireReceipt: this.wireReceiptValue,
    };
  }

  /** Restore a chain from its receipt slot, reading the leaf-base slot only
   * for a format-3 receipt. Formats 1 and 2 restore as `deserialize` does,
   * and their first `persist` writes a leaf base before the format-3 receipt,
   * so a crash between the two leaves the older receipt (which ignores the
   * base slot) in force. A format-3 receipt whose base slot holds neither
   * the base it names nor the table at its head throws
   * `LeafBaseMismatchError`; any other malformed receipt throws as before
   * (#97). */
  static restore(value: unknown, readBase: () => unknown): KvUnifiedReceiptChain {
    if (!isRecord(value) || value.format !== 3) {
      return KvUnifiedReceiptChain.deserialize(value as unknown as SerializedReceiptChain);
    }
    const receipt = value as unknown as SerializedReceiptChainV3;
    const baseRef = receipt.leafBase as unknown;
    if (!isRecord(baseRef) || !isHashOrNull(baseRef.receiptHash)) {
      throw new Error('kv-unified receipt: format 3 without a leafBase reference');
    }
    if (!Array.isArray(receipt.leafDeltas)) {
      throw new Error('kv-unified receipt: format 3 without a leafDeltas array');
    }
    const head = receipt.head == null ? null : deserializeHead(receipt.head);
    const changing = receipt.leafDeltas.some((runs) => !Array.isArray(runs) || runs.length > 0);
    if (head === null && (baseRef.receiptHash !== null || changing)) {
      throw new Error('kv-unified receipt: format 3 with no head, but with a leaf base or change lists');
    }
    if (head !== null && baseRef.receiptHash === head.receiptHash && changing) {
      throw new Error('kv-unified receipt: format 3 with change lists on top of the table at its own head');
    }
    const base = readBase();
    if (!isRecord(base) || base.format !== 3 || !isHashOrNull(base.receiptHash) || !Array.isArray(base.leafRuns)) {
      throw new Error('kv-unified receipt: format 3, but the leaf-base slot holds no format-3 leaf table');
    }
    const baseRuns = base.leafRuns as LeafRun[];
    const leaves = decodeLeafTable(baseRuns);
    let deltas: LeafRun[][];
    if (base.receiptHash === baseRef.receiptHash) {
      receipt.leafDeltas.forEach((runs, i) => applyLeafDelta(leaves, runs, i));
      deltas = receipt.leafDeltas;
    } else if (base.receiptHash === (head?.receiptHash ?? null)) {
      // A compaction wrote the table at the head; its receipt write didn't land.
      deltas = [];
    } else {
      throw new LeafBaseMismatchError(base.receiptHash, baseRef.receiptHash, head?.receiptHash ?? null);
    }
    const chain = new KvUnifiedReceiptChain({
      head,
      leaves,
      cache: receipt.cache ?? null,
      wireReceipt: receipt.wireReceipt ?? null,
    });
    const settled = Array.isArray(receipt.settledSubmissionIds) ? receipt.settledSubmissionIds : [];
    chain.settled = new Set(settled.filter((id): id is string => typeof id === 'string').slice(-SETTLED_RETAINED));
    chain.persistedBase = { receiptHash: base.receiptHash as string | null, bytes: JSON.stringify(baseRuns).length };
    chain.persistedDeltas = deltas;
    chain.persistedDeltaBytes = deltas.reduce((sum, runs) => sum + JSON.stringify(runs).length, 0);
    return chain;
  }

  /** Persist the chain in format 3 through `write`, in order: normally one
   * receipt write carrying the change lists accepted since the last leaf
   * base; when a compaction is due (or no base has been written yet) the
   * table at the head goes to the base slot, followed by a receipt with no
   * change lists. The chain's record of what is persisted advances after
   * each write returns, so a write that throws is retried, whole, by the
   * next call. */
  persist(write: (target: ReceiptPersistTarget, value: SerializedReceiptChainV3 | SerializedLeafBase) => void): void {
    const base = this.persistedBase;
    if (base === null) {
      this.persistBase(write);
      return;
    }
    let deltas = this.persistedDeltas;
    let deltaBytes = this.persistedDeltaBytes;
    if (this.unpersistedDeltas.length > 0) {
      const fresh = this.unpersistedDeltas.map((changes) => encodeLeafRuns(changes.map((c) => [c.leafId, c.value] as const)));
      deltas = [...deltas, ...fresh];
      deltaBytes += fresh.reduce((sum, runs) => sum + JSON.stringify(runs).length, 0);
    }
    write('receipt', this.serializeV3(base.receiptHash, deltas));
    this.persistedDeltas = deltas;
    this.persistedDeltaBytes = deltaBytes;
    this.unpersistedDeltas = [];
    if (deltas.length >= MAX_PERSISTED_LEAF_DELTAS || deltaBytes * deltas.length > 2 * base.bytes) {
      this.persistBase(write);
    }
  }

  /** Forget which leaf base the persisted receipt builds on, so the next
   * `persist` writes the table again before its receipt. For a chain kept
   * across a reload of the store, where another chain may have rewritten
   * the base slot since this one last wrote it. */
  forgetPersistedBase(): void {
    this.persistedBase = null;
  }

  /** Size of the persisted form, for tests and diagnostics: the leaf base
   * and the change lists the receipt carries on top of it. */
  get persistedLeafState(): { baseReceiptHash: string | null; baseBytes: number; deltas: number; deltaBytes: number } | null {
    const base = this.persistedBase;
    return base === null
      ? null
      : { baseReceiptHash: base.receiptHash, baseBytes: base.bytes, deltas: this.persistedDeltas.length, deltaBytes: this.persistedDeltaBytes };
  }

  private persistBase(write: (target: ReceiptPersistTarget, value: SerializedReceiptChainV3 | SerializedLeafBase) => void): void {
    const receiptHash = this.headValue?.receiptHash ?? null;
    const leafRuns = encodeLeafRuns(this.leavesValue);
    write('base', { format: 3, receiptHash, leafRuns });
    // The base slot now holds the table at the head. Any receipt written from
    // here on must build on it, whether or not the next write lands: the
    // receipt still in the slot restores from it through its head.
    this.persistedBase = { receiptHash, bytes: JSON.stringify(leafRuns).length };
    this.persistedDeltas = [];
    this.persistedDeltaBytes = 0;
    this.unpersistedDeltas = [];
    write('receipt', this.serializeV3(receiptHash, []));
  }

  private serializeV3(baseReceiptHash: string | null, leafDeltas: LeafRun[][]): SerializedReceiptChainV3 {
    return {
      format: 3,
      head: this.headValue ? serializeHead(this.headValue) : null,
      leafBase: { receiptHash: baseReceiptHash },
      leafDeltas,
      cache: this.cacheValue,
      settledSubmissionIds: [...this.settled].slice(-SETTLED_RETAINED),
      wireReceipt: this.wireReceiptValue,
    };
  }

  private markSettled(submissionId: string): void {
    this.settled.add(submissionId);
    if (this.settled.size > SETTLED_RETAINED) {
      // Insertion order: the first key is the oldest settled id.
      for (const oldest of this.settled) {
        this.settled.delete(oldest);
        break;
      }
    }
  }

  private requirePending(submissionId: string): NonNullable<KvUnifiedReceiptChain['pending']> {
    if (!this.pending || this.pending.submissionId !== submissionId) {
      throw new Error(`kv-unified callback ${submissionId} does not match the in-flight submission`);
    }
    return this.pending;
  }
}

function diffLeaves(
  previous: ReadonlyMap<ChunkId, PresentedLeaf>,
  next: ReadonlyMap<ChunkId, PresentedLeaf>,
): PresentationDelta[] {
  // Only the changed leaves need ordering; sorting every id on each accept
  // was most of the cost on large histories. Same order as sorting all ids.
  const changes: PresentationDelta[] = [];
  for (const [leafId, after] of next) {
    const before = previous.get(leafId);
    if (before === after || sameLeaf(before, after)) continue;
    changes.push({ leafId, value: after });
  }
  for (const [leafId, before] of previous) {
    if (!next.has(leafId) && !sameLeaf(before, undefined)) changes.push({ leafId, value: null });
  }
  changes.sort((a, b) => compareLeafIds(a.leafId, b.leafId));
  return changes;
}

/** Change lists are ordered by id: canonical-decimal ids first, numerically
 * (`"999"` before `"1000"`), then every other id by code point. The two
 * groups never interleave, so the order is total and a receipt's `changes`
 * (and hash) do not depend on `Map` insertion order. Plain string order
 * interleaved ids of different digit counts, which broke the runs and gap
 * codes the persisted form relies on (#148). Only the order of NEW receipts
 * is affected; a persisted receipt keeps the order (and hash) it was
 * written with. */
function compareLeafIds(a: ChunkId, b: ChunkId): number {
  const na = canonicalDecimal(a);
  const nb = canonicalDecimal(b);
  if (na !== null && nb !== null) return na - nb;
  if (na !== null) return -1;
  if (nb !== null) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function sameLeaf(a: PresentedLeaf | undefined, b: PresentedLeaf | undefined): boolean {
  return a?.repHash === b?.repHash && a?.level === b?.level && a?.lastChangedSeq === b?.lastChangedSeq;
}

function isSerializedV2(value: SerializedReceiptChain): value is SerializedReceiptChainV2 {
  return 'format' in value && value.format === 2;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRawRun(value: PresentedLeaf | RawLeafRun): value is RawLeafRun {
  return (value as RawLeafRun).raw === true;
}

/** `repHash === \`raw:${id}\`` without building the string per leaf. */
function isRawHash(repHash: string, id: ChunkId): boolean {
  return repHash.length === id.length + 4 && repHash.startsWith('raw:') && repHash.endsWith(id);
}

function sameRunValue(
  a: PresentedLeaf | RawLeafRun | null,
  b: PresentedLeaf | RawLeafRun | null,
): boolean {
  if (a === null || b === null) return a === b;
  if (isRawRun(a) || isRawRun(b)) {
    return isRawRun(a) && isRawRun(b) && a.level === b.level && a.lastChangedSeq === b.lastChangedSeq;
  }
  return sameLeaf(a, b);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validateRunValue(value: unknown, where: string): PresentedLeaf | RawLeafRun | null {
  if (value === null) return null;
  if (!isRecord(value) || !isNonNegativeInt(value.level) || !isNonNegativeInt(value.lastChangedSeq)) {
    throw new Error(`kv-unified receipt: malformed leaf value in ${where}`);
  }
  if (value.raw === true) {
    return { raw: true, level: value.level, lastChangedSeq: value.lastChangedSeq };
  }
  if (typeof value.repHash !== 'string' || value.repHash.length === 0) {
    throw new Error(`kv-unified receipt: malformed leaf value in ${where}`);
  }
  return { repHash: value.repHash, level: value.level, lastChangedSeq: value.lastChangedSeq };
}

const CANONICAL_DECIMAL = /^(?:0|[1-9][0-9]{0,14})$/;

/** The integer an id stands for when it is written as a canonical decimal
 * (no sign, no leading zeros, within the safe-integer range), else null. Only
 * such ids may join a range: `String(n)` must give back the exact id. */
function canonicalDecimal(id: ChunkId): number | null {
  return CANONICAL_DECIMAL.test(id) ? Number(id) : null;
}

/** Run-length encode `[id, value]` entries in the given order. See `LeafRun`. */
export function encodeLeafRuns(
  entries: Iterable<readonly [ChunkId, PresentedLeaf | null]>,
): LeafRun[] {
  const runs: LeafRun[] = [];
  let run: LeafRun | null = null;
  // The integer the previous id in `run` stands for, when it had one.
  let prev: number | null = null;
  for (const [id, leaf] of entries) {
    const value: PresentedLeaf | RawLeafRun | null =
      leaf !== null && isRawHash(leaf.repHash, id)
        ? { raw: true, level: leaf.level, lastChangedSeq: leaf.lastChangedSeq }
        : leaf;
    if (!run || !sameRunValue(run.value, value)) {
      run = { value, ids: [] };
      runs.push(run);
      prev = null;
    }
    const n = canonicalDecimal(id);
    const gap = n !== null && prev !== null ? n - prev : 0;
    if (gap === 1) {
      const last = run.ids[run.ids.length - 1];
      if (typeof last === 'number' && last < 0) run.ids[run.ids.length - 1] = last - 1;
      else run.ids.push(-1);
    } else if (gap > 1) {
      run.ids.push(gap);
    } else {
      // Non-canonical, first in the run, or out of order: literal.
      run.ids.push(id);
    }
    prev = n;
  }
  return runs;
}

/** Inverse of `encodeLeafRuns`: the entries in their original order.
 *
 * The input is persisted state, so it is validated as untrusted before any
 * expansion: run shapes and leaf values, gap tokens (non-zero safe
 * integers that keep every reconstructed id a safe integer, never before a
 * literal), the total expanded count (`MAX_DECODED_LEAVES`), and leaf id
 * uniqueness. A malformed stream throws instead of restoring a table that
 * repeats or drops ids. */
export function decodeLeafRuns(
  runs: readonly LeafRun[],
  maxLeaves: number = MAX_DECODED_LEAVES,
): Array<[ChunkId, PresentedLeaf | null]> {
  if (!Array.isArray(runs)) throw new Error('kv-unified receipt: leaf runs are not an array');
  const overLimit = () => new Error(`kv-unified receipt: leaf runs expand to more than ${maxLeaves} leaves`);
  // Pass 1: validate every token and count the expansion without performing it.
  let total = 0;
  const values: Array<PresentedLeaf | RawLeafRun | null> = [];
  runs.forEach((run, r) => {
    if (!isRecord(run) || !Array.isArray(run.ids)) {
      throw new Error(`kv-unified receipt: malformed leaf run ${r}`);
    }
    values.push(validateRunValue(run.value, `run ${r}`));
    let prev: number | null = null;
    for (const entry of run.ids) {
      if (typeof entry === 'string') {
        if (entry.length === 0) throw new Error(`kv-unified receipt: empty leaf id in run ${r}`);
        prev = canonicalDecimal(entry);
        total += 1;
        if (total > maxLeaves) throw overLimit();
        continue;
      }
      if (
        prev === null ||
        !Number.isSafeInteger(entry) ||
        entry === 0 ||
        !Number.isSafeInteger(prev + Math.abs(entry))
      ) {
        throw new Error(`kv-unified receipt: malformed gap-coded leaf id ${String(entry)} in run ${r}`);
      }
      prev += Math.abs(entry);
      total += entry > 0 ? 1 : -entry;
      if (total > maxLeaves) throw overLimit();
    }
  });
  // Pass 2: expand.
  const out: Array<[ChunkId, PresentedLeaf | null]> = [];
  const seen = new Set<ChunkId>();
  const push = (id: ChunkId, value: PresentedLeaf | RawLeafRun | null): void => {
    if (seen.has(id)) throw new Error(`kv-unified receipt: duplicate leaf id ${id}`);
    seen.add(id);
    out.push([
      id,
      value !== null && isRawRun(value)
        ? { repHash: `raw:${id}`, level: value.level, lastChangedSeq: value.lastChangedSeq }
        : value,
    ]);
  };
  runs.forEach((run, r) => {
    const value = values[r];
    let prev = 0;
    for (const entry of run.ids) {
      if (typeof entry === 'string') {
        push(entry, value);
        prev = canonicalDecimal(entry) ?? 0;
      } else if (entry > 0) {
        prev += entry;
        push(String(prev), value);
      } else {
        for (let k = 0; k < -entry; k++) {
          prev += 1;
          push(String(prev), value);
        }
      }
    }
  });
  return out;
}

function isHashOrNull(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value.length > 0);
}

/** Apply one persisted change list (a receipt's `changes`, run-length
 * encoded) to a leaf table: a null value removes the leaf. */
function applyLeafDelta(leaves: Map<ChunkId, PresentedLeaf>, runs: unknown, index: number): void {
  if (!Array.isArray(runs)) throw new Error(`kv-unified receipt: leaf delta ${index} is not an array of runs`);
  for (const [id, value] of decodeLeafRuns(runs as LeafRun[])) {
    if (value === null) leaves.delete(id);
    else leaves.set(id, value);
  }
  // Each list is bounded on its own; the table they build is bounded too.
  if (leaves.size > MAX_DECODED_LEAVES) {
    throw new Error(`kv-unified receipt: leaf deltas expand the table past ${MAX_DECODED_LEAVES} leaves`);
  }
}

function decodeLeafTable(runs: readonly LeafRun[]): Map<ChunkId, PresentedLeaf> {
  const leaves = new Map<ChunkId, PresentedLeaf>();
  for (const [id, value] of decodeLeafRuns(runs)) {
    if (value === null) throw new Error(`kv-unified receipt: null leaf ${id} in the leaf table`);
    leaves.set(id, value);
  }
  return leaves;
}

function serializeHead(head: PresentationReceipt): SerializedReceiptHead {
  const { changes, ...rest } = head;
  return { ...rest, changeRuns: encodeLeafRuns(changes.map((c) => [c.leafId, c.value] as const)) };
}

/** After a rollback, a pre-#148 build reads a format-2 chain's leaf table as
 * empty and keeps its head as loaded. Until one of its acceptances advances
 * the presentation (a keepalive or an unchanged layout does not), it persists
 * that format-2 head (`changeRuns`, no `changes`) in the legacy shape; the next
 * upgrade then failed in `serializeHead` on `changes.map` (#164). Decode that
 * head; any other head without a `changes` array is malformed. */
function legacyHead(head: unknown): PresentationReceipt {
  if (isRecord(head) && Array.isArray(head.changes)) return head as unknown as PresentationReceipt;
  if (isRecord(head) && Array.isArray(head.changeRuns)) return deserializeHead(head as unknown as SerializedReceiptHead);
  throw new Error('kv-unified receipt: malformed head receipt');
}

function deserializeHead(head: SerializedReceiptHead): PresentationReceipt {
  if (
    !isRecord(head) ||
    !isNonNegativeInt(head.sequence) ||
    typeof head.receiptHash !== 'string' ||
    (head.parentReceiptHash !== null && typeof head.parentReceiptHash !== 'string') ||
    typeof head.submissionId !== 'string' ||
    typeof head.requestHash !== 'string' ||
    typeof head.layoutHash !== 'string' ||
    typeof head.acceptedAt !== 'number' ||
    !Array.isArray(head.changeRuns)
  ) {
    throw new Error('kv-unified receipt: malformed head receipt');
  }
  const { changeRuns, ...rest } = head;
  return { ...rest, changes: decodeLeafRuns(changeRuns).map(([leafId, value]) => ({ leafId, value })) };
}
