import { test } from 'node:test';
import assert from 'node:assert/strict';

import { KvUnifiedReceiptChain, LeafBaseMismatchError } from '../../src/adaptive/kv-unified-receipts.js';

const leaves = (rep: string) => new Map([
  ['a', { repHash: rep, level: rep === 'raw:a' ? 0 : 1, lastChangedSeq: 0 }],
]);

test('kv-unified receipts keep a single flight and advance only on acceptance', () => {
  const chain = new KvUnifiedReceiptChain();
  const first = chain.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves: leaves('raw:a') });
  assert.equal(first.superseded, null);
  assert.equal(chain.inFlightSubmissionId, 's1');
  assert.equal(chain.head?.sequence ?? null, null, 'submission is not acceptance');
  const accepted = chain.accept('s1', 100, null);
  assert.equal(accepted.presentationAdvanced, true);
  assert.equal(chain.head?.sequence, 1);
  assert.equal(chain.leaves.get('a')?.repHash, 'raw:a');
});

test('kv-unified receipts supersede an unsettled flight instead of wedging the next submission', () => {
  // A provider call that died before its usage event (transport error, retry,
  // restart) leaves s1 open; the retry's submission must not fail on it.
  const chain = new KvUnifiedReceiptChain();
  chain.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves: leaves('raw:a') });
  const second = chain.begin({ submissionId: 's2', requestHash: 'r2', layoutHash: 'l2', leaves: leaves('summary:L1') });
  assert.equal(second.superseded, 's1');
  assert.equal(chain.inFlightSubmissionId, 's2');
  assert.equal(chain.head?.sequence ?? null, null, 'superseding never advances presentation');
  // Late callbacks for the superseded flight are duplicates, never state changes.
  assert.deepEqual(chain.accept('s1', 50, null), { presentationAdvanced: false, duplicate: true });
  chain.fail('s1');
  assert.equal(chain.inFlightSubmissionId, 's2');
  const accepted = chain.accept('s2', 100, null);
  assert.equal(accepted.presentationAdvanced, true);
  assert.equal(chain.head?.sequence, 1);
  assert.equal(chain.leaves.get('a')?.repHash, 'summary:L1');
  // A superseded id is remembered as settled across persistence too.
  const reloaded = KvUnifiedReceiptChain.deserialize(chain.serialize());
  assert.deepEqual(reloaded.accept('s1', 51, null), { presentationAdvanced: false, duplicate: true });
});

test('kv-unified receipts clear single flight on failure without changing baselines', () => {
  const chain = new KvUnifiedReceiptChain();
  chain.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves: leaves('raw:a') });
  chain.fail('s1');
  assert.equal(chain.inFlightSubmissionId, null);
  assert.equal(chain.head, null);
  chain.begin({ submissionId: 's2', requestHash: 'r2', layoutHash: 'l2', leaves: leaves('summary:L1') });
  assert.equal(chain.inFlightSubmissionId, 's2');
});

test('kv-unified receipts keep the last accepted cache reference through a failed submission', () => {
  const chain = new KvUnifiedReceiptChain();
  const cache = {
    immutablePrefixHash: 'tools',
    layout: { units: [], totalTokens: 0 },
    markers: [],
  };
  chain.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves: leaves('raw:a') });
  chain.accept('s1', 100, cache);
  chain.begin({ submissionId: 's2', requestHash: 'r2', layoutHash: 'l2', leaves: leaves('summary:L1') });
  chain.fail('s2');
  assert.deepEqual(chain.cache, cache, 'a failed submission leaves the accepted cache reference');
});

test('kv-unified receipts: a failed submission keeps the snapshot the last acceptance left', () => {
  const chain = new KvUnifiedReceiptChain();
  const cache = {
    immutablePrefixHash: 'tools',
    layout: { units: [], totalTokens: 0 },
    markers: [],
  };
  chain.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves: leaves('raw:a') });
  chain.accept('s1', 100, cache, { requestHash: 'r1', markers: [{ ordinal: 0, prefixHash: 'p', estimatedOffset: 1 }] });
  // snapshot(), not serialize(): the failure rightly adds s2 to the settled
  // ids, which serialize() carries and snapshot() doesn't.
  const accepted = chain.snapshot();
  chain.begin({ submissionId: 's2', requestHash: 'r2', layoutHash: 'l2', leaves: leaves('summary:L1') });
  chain.fail('s2');
  assert.deepEqual(chain.snapshot(), accepted, 'a failed submission leaves the snapshot the acceptance left');
  assert.equal(chain.inFlightSubmissionId, null);
});

test('kv-unified receipts: a repeated fail of a settled id, with nothing in flight, changes no state', () => {
  const chain = new KvUnifiedReceiptChain();
  const cache = {
    immutablePrefixHash: 'tools',
    layout: { units: [], totalTokens: 0 },
    markers: [],
  };
  chain.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves: leaves('raw:a') });
  chain.accept('s1', 100, cache, { requestHash: 'r1', markers: [{ ordinal: 0, prefixHash: 'p', estimatedOffset: 1 }] });
  const before = chain.serialize();
  chain.fail('s1');
  assert.deepEqual(chain.serialize(), before, 'a repeated fail of a settled id is a no-op');
  assert.equal(chain.inFlightSubmissionId, null);
});

test('kv-unified keepalive leaves continuity head unchanged but refreshes cache state', () => {
  const chain = new KvUnifiedReceiptChain();
  chain.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'same', leaves: leaves('raw:a') });
  chain.accept('s1', 100, null);
  const head = chain.head;
  const cache = {
    immutablePrefixHash: 'tools',
    layout: { units: [], totalTokens: 0 },
    markers: [],
  };
  chain.begin({ submissionId: 's2', requestHash: 'r1', layoutHash: 'same', leaves: leaves('raw:a') });
  const result = chain.accept('s2', 200, cache);
  assert.equal(result.presentationAdvanced, false);
  assert.equal(chain.head, head);
  assert.equal(chain.cache?.immutablePrefixHash, 'tools');
});

test('kv-unified receipt callbacks are idempotent by unique submission id', () => {
  const chain = new KvUnifiedReceiptChain();
  chain.begin({ submissionId: 's1', requestHash: 'same-content', layoutHash: 'l1', leaves: leaves('raw:a') });
  chain.accept('s1', 100, null);
  assert.deepEqual(chain.accept('s1', 100, null), { presentationAdvanced: false, duplicate: true });
  chain.begin({ submissionId: 's2', requestHash: 'same-content', layoutHash: 'l2', leaves: leaves('summary:L1') });
  chain.accept('s2', 200, null);
  assert.equal(chain.head?.sequence, 2);
  assert.equal(chain.head?.parentReceiptHash?.length, 64);
  assert.notEqual(chain.head?.receiptHash, chain.head?.parentReceiptHash);
});

test('kv-unified receipt state round-trips through a Chronicle-safe JSON shape', () => {
  const chain = new KvUnifiedReceiptChain();
  chain.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves: leaves('raw:a') });
  chain.accept('s1', 100, null, {
    requestHash: 'wire',
    markers: [{ ordinal: 0, prefixHash: 'prefix', estimatedOffset: 123 }],
  });
  const encoded = JSON.parse(JSON.stringify(chain.serialize()));
  const restored = KvUnifiedReceiptChain.deserialize(encoded);
  assert.equal(restored.head?.receiptHash, chain.head?.receiptHash);
  assert.equal(restored.leaves.get('a')?.repHash, 'raw:a');
  assert.equal(restored.wireReceipt?.acceptedAt, 100);
  assert.equal(restored.wireReceipt?.markers[0]?.estimatedOffset, 123);
  assert.deepEqual(restored.accept('s1', 100, null), {
    presentationAdvanced: false,
    duplicate: true,
  });
});

// ── Persisted form (#148) ──────────────────────────────────────────────────

import {
  encodeLeafRuns,
  decodeLeafRuns,
  MAX_DECODED_LEAVES,
  type LeafRun,
  type SerializedReceiptChainV1,
} from '../../src/adaptive/kv-unified-receipts.js';
import type { PresentedLeaf } from '../../src/adaptive/kv-unified-policy.js';

const leaf = (repHash: string, level: number, lastChangedSeq = 1): PresentedLeaf => ({ repHash, level, lastChangedSeq });

test('leaf runs are lossless for every id shape and keep presentation order', () => {
  const entries: Array<[string, PresentedLeaf | null]> = [
    ['10', leaf('summary:L2-1', 2)],
    ['11', leaf('summary:L2-1', 2)],
    ['12', leaf('summary:L2-1', 2)],
    ['14', leaf('summary:L2-1', 2)],       // gap: 13 is not a chunk
    ['007', leaf('summary:L2-1', 2)],      // non-canonical decimal stays verbatim
    ['8', leaf('summary:L2-1', 2)],        // not 007+1 — no range across it
    ['9', leaf('summary:L2-1', 2)],
    ['a', leaf('summary:L2-1', 2)],
    ['b', leaf('summary:L2-1', 2)],
    ['20', leaf('raw:20', 0)],
    ['21', leaf('raw:21', 0)],             // raw with the same clock: one raw run, hashes derived
    ['22', null],
    ['23', null],
    ['24', leaf('raw:24', 0, 1)],          // raw run of one
    ['25', leaf('raw:24', 0, 2)],          // another id's raw hash: literal, its own run
    ['1', leaf('x', 1)],
    ['2', leaf('x', 1)],
    ['3', leaf('x', 1)],
  ];
  const runs = encodeLeafRuns(entries);
  assert.deepEqual(JSON.parse(JSON.stringify(decodeLeafRuns(runs))), entries);
  assert.deepEqual(runs[0].ids, ['10', -2, 2, '007', '8', -1, 'a', 'b']);
  assert.deepEqual(runs.map((r) => (r.value === null ? null : 'repHash' in r.value ? r.value.repHash : 'raw')), [
    'summary:L2-1', 'raw', null, 'raw', 'raw:24', 'x',
  ]);
  assert.deepEqual(runs[1], { value: { raw: true, level: 0, lastChangedSeq: 1 }, ids: ['20', -1] });
  assert.deepEqual(runs[runs.length - 1].ids, ['1', -2]);
  assert.deepEqual(encodeLeafRuns([]), []);
  // Out-of-order ids inside a run are literals, never negative gaps.
  const back = encodeLeafRuns([['5', leaf('x', 1)], ['3', leaf('x', 1)], ['4', leaf('x', 1)]]);
  assert.deepEqual(back[0].ids, ['5', '3', -1]);
  assert.throws(() => decodeLeafRuns([{ value: null, ids: [2] }]), /malformed gap-coded leaf id/);
  // Ids beyond the safe-integer range are never ranged.
  const huge = encodeLeafRuns([['9007199254740993', leaf('x', 1)], ['9007199254740994', leaf('x', 1)]]);
  assert.deepEqual(huge[0].ids, ['9007199254740993', '9007199254740994']);
});

test('raw leaves become a derived run only when the hash is exactly raw:<id>', () => {
  const entries: Array<[string, PresentedLeaf | null]> = [
    ['10', leaf('raw:10', 0, 3)],
    ['11', leaf('raw:11', 0, 3)],
    ['007', leaf('raw:007', 0, 3)],        // leading zeros: literal id, hash still derivable
    ['12', leaf('raw:11', 0, 3)],          // hash of another id: kept verbatim
    ['13', leaf('raw:13 ', 0, 3)],         // trailing space: kept verbatim
    ['14', leaf('raw:14', 0, 4)],          // different clock: its own raw run
    ['a', leaf('raw:a', 1, 4)],
  ];
  const runs = encodeLeafRuns(entries);
  assert.deepEqual(runs, [
    { value: { raw: true, level: 0, lastChangedSeq: 3 }, ids: ['10', -1, '007'] },
    { value: { repHash: 'raw:11', level: 0, lastChangedSeq: 3 }, ids: ['12'] },
    { value: { repHash: 'raw:13 ', level: 0, lastChangedSeq: 3 }, ids: ['13'] },
    { value: { raw: true, level: 0, lastChangedSeq: 4 }, ids: ['14'] },
    { value: { raw: true, level: 1, lastChangedSeq: 4 }, ids: ['a'] },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(decodeLeafRuns(runs))), entries);
  // An all-raw history is one run per clock value, not one per leaf.
  const allRaw: Array<[string, PresentedLeaf]> = [];
  for (let i = 0; i < 5000; i++) allRaw.push([String(i), leaf(`raw:${i}`, 0, 7)]);
  const raw = encodeLeafRuns(allRaw);
  assert.equal(raw.length, 1);
  assert.ok(JSON.stringify(raw).length < 100, `all-raw table is O(1): ${JSON.stringify(raw).length}`);
});

test('decoding validates persisted runs before expanding them', () => {
  const ok = (runs: LeafRun[]) => decodeLeafRuns(runs);
  const bad = (runs: unknown, re: RegExp) => assert.throws(() => decodeLeafRuns(runs as LeafRun[]), re);
  assert.deepEqual(ok([{ value: leaf('x', 1), ids: ['1', -2] }]).map(([id]) => id), ['1', '2', '3']);
  bad('nope', /not an array/);
  bad([null], /malformed leaf run 0/);
  bad([{ value: leaf('x', 1) }], /malformed leaf run 0/);
  bad([{ value: { repHash: 'x', level: -1, lastChangedSeq: 0 }, ids: ['1'] }], /malformed leaf value in run 0/);
  bad([{ value: { repHash: 'x', level: 1.5, lastChangedSeq: 0 }, ids: ['1'] }], /malformed leaf value/);
  bad([{ value: { repHash: '', level: 1, lastChangedSeq: 0 }, ids: ['1'] }], /malformed leaf value/);
  bad([{ value: { raw: true, level: 0 }, ids: ['1'] }], /malformed leaf value/);
  bad([{ value: 'x', ids: ['1'] }], /malformed leaf value/);
  bad([{ value: null, ids: [''] }], /empty leaf id/);
  bad([{ value: null, ids: [1] }], /malformed gap-coded leaf id 1 in run 0/);           // gap before any literal
  bad([{ value: null, ids: ['a', 1] }], /malformed gap-coded/);                          // gap after a non-decimal literal
  bad([{ value: null, ids: ['1', 0] }], /malformed gap-coded/);
  bad([{ value: null, ids: ['1', 1.5] }], /malformed gap-coded/);
  bad([{ value: null, ids: ['1', Number.MAX_SAFE_INTEGER] }], /malformed gap-coded/);  // reconstructed id leaves the safe range
  bad([{ value: null, ids: ['1', -Number.MAX_SAFE_INTEGER] }], /malformed gap-coded/);
  bad([{ value: null, ids: ['1', -(MAX_DECODED_LEAVES + 1)] }], /expand to more than/);
  bad([{ value: null, ids: ['1', -1_000_000] }, { value: null, ids: ['5000000', -1_100_000] }], /expand to more than/);
  assert.equal(decodeLeafRuns([{ value: null, ids: ['a', 'b', 'c'] }], 3).length, 3, 'literal ids up to the bound decode');
  assert.throws(() => decodeLeafRuns([{ value: null, ids: ['a', 'b', 'c', 'd'] }], 3), /expand to more than 3 leaves/, 'literal ids count toward the bound');
  assert.throws(() => decodeLeafRuns([{ value: null, ids: ['1', -2] }, { value: null, ids: ['x'] }], 3), /expand to more than 3 leaves/, 'a literal after a gap counts too');
  assert.throws(() => decodeLeafRuns([{ value: null, ids: ['x'] }, { value: null, ids: ['1', 5, -2] }], 3), /expand to more than 3 leaves/, 'literals and gaps count together across runs');
  bad([{ value: null, ids: ['1', '1'] }], /duplicate leaf id 1/);
  bad([{ value: null, ids: ['2', -1] }, { value: leaf('x', 1), ids: ['3'] }], /duplicate leaf id 3/);
});

test('kv-unified receipt deserialize refuses unknown shapes instead of restoring an empty baseline', () => {
  const bad = (value: unknown, re: RegExp) => assert.throws(() => KvUnifiedReceiptChain.deserialize(value as never), re);
  bad(null, /not an object/);
  bad([], /not an object/);
  bad({}, /unknown persisted shape$/);
  bad({ v: 2, ids: [], reps: [], runs: [] }, /unknown persisted shape \(format 2\)/);
  bad({ format: 3, leafRuns: [] }, /unknown persisted shape \(format 3\)/);
  bad({ format: 2 }, /without a leafRuns array/);
  bad({ format: 2, leafRuns: [{ value: null, ids: ['1'] }] }, /null leaf 1 in the leaf table/);
  bad({ format: 2, leafRuns: [], head: { sequence: 1 } }, /malformed head receipt/);
  bad({ format: 2, leafRuns: [], head: { sequence: 1, receiptHash: 'h', parentReceiptHash: null, submissionId: 's', requestHash: 'r', layoutHash: 'l', acceptedAt: 1, changeRuns: [{ value: null, ids: ['1', '1'] }] } }, /duplicate leaf id/);
  // Minimal valid shapes of both generations.
  assert.equal(KvUnifiedReceiptChain.deserialize({ format: 2, leafRuns: [], head: null, cache: null, settledSubmissionIds: [], wireReceipt: null }).leaves.size, 0);
  assert.equal(KvUnifiedReceiptChain.deserialize({ head: null, leaves: [['a', leaf('x', 1)]], cache: null, settledSubmissionIds: [], wireReceipt: null }).leaves.get('a')?.repHash, 'x');
});

test('the next acceptance after a reload sees unchanged leaves as unchanged', () => {
  const table = new Map<string, PresentedLeaf>();
  for (let i = 0; i < 300; i++) table.set(String(i), leaf(i < 280 ? 'summary:L3-1' : `raw:${i}`, i < 280 ? 3 : 0, 1));
  const live = new KvUnifiedReceiptChain();
  live.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves: table });
  live.accept('s1', 100, null);
  const reloaded = KvUnifiedReceiptChain.deserialize(JSON.parse(JSON.stringify(live.serialize())));
  // Same leaves, new layout: a new receipt with zero changes, identical on both chains.
  for (const chain of [live, reloaded]) {
    chain.begin({ submissionId: 's2', requestHash: 'r2', layoutHash: 'l2', leaves: table });
    assert.equal(chain.accept('s2', 200, null).presentationAdvanced, true);
    assert.deepEqual(chain.head?.changes, []);
  }
  assert.equal(reloaded.head?.receiptHash, live.head?.receiptHash);
  assert.equal(reloaded.head?.parentReceiptHash, live.head?.parentReceiptHash);
  // A fold after the reload is reported against the restored baseline: 20 raws into one summary, one chunk gone.
  const folded = new Map(table);
  for (let i = 280; i < 300; i++) folded.set(String(i), leaf('summary:L1-9', 1, 3));
  folded.delete('0');
  reloaded.begin({ submissionId: 's3', requestHash: 'r3', layoutHash: 'l3', leaves: folded });
  reloaded.accept('s3', 300, null);
  assert.equal(reloaded.head?.changes.length, 21);
  assert.deepEqual(reloaded.head?.changes[0], { leafId: '0', value: null });
  assert.equal(reloaded.leaves.get('0'), undefined);
  assert.equal(reloaded.leaves.get('299')?.repHash, 'summary:L1-9');
});

test('kv-unified receipt chain round-trips through the run-length form and still loads the pre-#148 form', () => {
  const chain = new KvUnifiedReceiptChain();
  const wide = new Map<string, PresentedLeaf>();
  for (let i = 100; i < 160; i++) wide.set(String(i), leaf('summary:L3-1', 3, 1));
  for (let i = 160; i < 170; i++) wide.set(String(i), leaf(`raw:${i}`, 0, 1));
  chain.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves: wide });
  chain.accept('s1', 100, null);
  // Second presentation: a fold replaces ten raws with one summary, one chunk disappears.
  const next = new Map(wide);
  for (let i = 160; i < 170; i++) next.set(String(i), leaf('summary:L1-9', 1, 2));
  next.delete('150');
  chain.begin({ submissionId: 's2', requestHash: 'r2', layoutHash: 'l2', leaves: next });
  chain.accept('s2', 200, { immutablePrefixHash: 'p', layout: { totalTokens: 1, units: [] }, markers: [] } as never);

  const encoded = JSON.parse(JSON.stringify(chain.serialize()));
  assert.equal(encoded.format, 2);
  assert.equal(encoded.leafRuns.length, 2, 'the summary run and the folded run');
  assert.deepEqual(encoded.leafRuns[0].ids, ['100', -49, 2, -8], 'the removed chunk is a gap inside the run, not a new run');
  assert.equal(encoded.head.changeRuns.length, 2, 'one removal, one fold');
  assert.equal('changes' in encoded.head, false);
  assert.equal('leaves' in encoded, false);

  const restored = KvUnifiedReceiptChain.deserialize(encoded);
  assert.deepEqual(restored.head, chain.head, 'head (with its hash and change list) survives verbatim');
  assert.deepEqual([...restored.leaves], [...chain.leaves], 'leaf table and its order survive');
  assert.deepEqual(restored.cache, chain.cache);
  assert.deepEqual(restored.accept('s2', 201, null), { presentationAdvanced: false, duplicate: true });

  // A store written by the previous release still loads.
  const legacy: SerializedReceiptChainV1 = {
    head: chain.head,
    leaves: [...chain.leaves],
    cache: chain.cache,
    settledSubmissionIds: ['s1', 's2'],
    wireReceipt: null,
  };
  const fromLegacy = KvUnifiedReceiptChain.deserialize(JSON.parse(JSON.stringify(legacy)));
  assert.deepEqual(fromLegacy.head, chain.head);
  assert.deepEqual([...fromLegacy.leaves], [...chain.leaves]);
  assert.deepEqual(fromLegacy.accept('s1', 1, null), { presentationAdvanced: false, duplicate: true });
});

test('kv-unified receipt bytes for a long session leaf table stay small', () => {
  // The shape of a long session: thousands of chunks folded under a few
  // hundred summaries, a few dozen raw at the tail.
  const leaves = new Map<string, PresentedLeaf>();
  let id = 1000;
  for (let summary = 0; summary < 150; summary++) {
    for (let k = 0; k < 130; k++) leaves.set(String(id++), leaf(`summary:L4-${summary}`, 4, summary));
    id += 3; // ids of messages that are not chunks
  }
  for (let k = 0; k < 40; k++) leaves.set(String(id++), leaf(`raw:${id}`, 0, 150));
  assert.equal(leaves.size, 150 * 130 + 40);
  const chain = new KvUnifiedReceiptChain({ head: null, leaves, cache: null });
  const bytes = JSON.stringify(chain.serialize()).length;
  const legacyBytes = JSON.stringify({ head: null, leaves: [...leaves], cache: null, settledSubmissionIds: [], wireReceipt: null }).length;
  assert.ok(legacyBytes > 1_000_000, `legacy form is O(leaves): ${legacyBytes}`);
  assert.ok(bytes < 20_000, `run-length form is O(runs): ${bytes}`);
  assert.deepEqual([...KvUnifiedReceiptChain.deserialize(JSON.parse(JSON.stringify(chain.serialize()))).leaves], [...leaves]);
});

test('kv-unified change lists are ordered numerically so a first acceptance stays compact', () => {
  const table = new Map<string, PresentedLeaf>();
  for (let i = 990; i < 1010; i++) table.set(String(i), leaf('summary:L2-1', 2, 1));
  table.set('x', leaf('summary:L2-1', 2, 1));
  const chain = new KvUnifiedReceiptChain();
  chain.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves: table });
  chain.accept('s1', 100, null);
  assert.deepEqual(chain.head?.changes.map((c) => c.leafId), [...table.keys()], '999 sorts before 1000; non-decimal ids after');
  // The order is total: decimals first, then the rest by code point, whatever the insertion order.
  const shuffled = new Map([...table.entries()].reverse());
  const other = new KvUnifiedReceiptChain();
  other.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves: shuffled });
  other.accept('s1', 100, null);
  assert.equal(other.head?.receiptHash, chain.head?.receiptHash, 'same leaves in another insertion order: same receipt');
  const mixed = new Map<string, PresentedLeaf>([['11a', leaf('m', 1)], ['10', leaf('m', 1)], ['2', leaf('m', 1)], ['007', leaf('m', 1)]]);
  const m = new KvUnifiedReceiptChain();
  m.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves: mixed });
  m.accept('s1', 100, null);
  assert.deepEqual(m.head?.changes.map((c) => c.leafId), ['2', '10', '007', '11a']);
  const encoded = chain.serialize();
  assert.deepEqual(encoded.head?.changeRuns, [{ value: { repHash: 'summary:L2-1', level: 2, lastChangedSeq: 1 }, ids: ['990', -19, 'x'] }]);
  // A fresh baseline over a wide id range (ids crossing a digit boundary) is one run, not thousands.
  const wide = new Map<string, PresentedLeaf>();
  for (let i = 1000; i < 76000; i++) wide.set(String(i), leaf(`summary:L3-${Math.floor(i / 150)}`, 3, 1));
  const first = new KvUnifiedReceiptChain();
  first.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves: wide });
  first.accept('s1', 100, null);
  assert.ok(JSON.stringify(first.serialize()).length < 120_000, 'first acceptance of 75k leaves is O(summaries): 500 summaries in the table and 500 in the change list');
});

test('kv-unified settled submission ids are bounded in memory as they are on disk', () => {
  const chain = new KvUnifiedReceiptChain();
  for (let i = 0; i < 300; i++) {
    chain.begin({ submissionId: `s${i}`, requestHash: 'r', layoutHash: `l${i}`, leaves: leaves('raw:a') });
    chain.accept(`s${i}`, i, null);
  }
  assert.equal(chain.serialize().settledSubmissionIds.length, 256);
  assert.deepEqual(chain.accept('s299', 1, null), { presentationAdvanced: false, duplicate: true }, 'recent ids stay settled');
  assert.throws(() => chain.accept('s0', 1, null), /does not match the in-flight submission/, 'an evicted id is simply unknown');
});

test('a legacy chain carrying a format-2 head (rollback, then upgrade) loads and persists again', () => {
  const chain = new KvUnifiedReceiptChain();
  chain.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves: leaves('raw:a') });
  chain.accept('s1', 100, null);
  const v2 = JSON.parse(JSON.stringify(chain.serialize()));
  // A pre-#148 build reads v2's leaf table as empty and keeps the head as
  // loaded. An acceptance that does not advance the presentation (a keepalive,
  // an unchanged layout) persists exactly that: the format-2 head, no leaves.
  const rolledBack = {
    head: v2.head,
    leaves: [],
    cache: null,
    wireReceipt: null,
    settledSubmissionIds: ['s1'],
  } as unknown as SerializedReceiptChainV1;
  const restored = KvUnifiedReceiptChain.deserialize(JSON.parse(JSON.stringify(rolledBack)));
  assert.deepEqual(restored.head?.changes, chain.head?.changes);
  assert.equal(restored.head?.receiptHash, chain.head?.receiptHash);
  assert.equal(restored.leaves.size, 0, 'the lost baseline stays lost; the chain only loads again');
  assert.doesNotThrow(() => restored.serialize());
  restored.begin({ submissionId: 's2', requestHash: 'r2', layoutHash: 'l2', leaves: leaves('summary:L1') });
  assert.equal(restored.accept('s2', 200, null).presentationAdvanced, true);
  assert.equal(restored.head?.parentReceiptHash, chain.head?.receiptHash);
  assert.doesNotThrow(() => JSON.stringify(restored.serialize()));

  // Once the old build advances the presentation, it writes its own legacy
  // head (with `changes`) and leaf table; that shape loaded before this fix too.
  const advanced = {
    head: { ...v2.head, changeRuns: undefined, changes: [{ leafId: 'a', value: { repHash: 'summary:L1', level: 1, lastChangedSeq: 2 } }] },
    leaves: [['a', { repHash: 'summary:L1', level: 1, lastChangedSeq: 2 }]],
    cache: null,
    wireReceipt: null,
    settledSubmissionIds: ['s1', 's2'],
  } as unknown as SerializedReceiptChainV1;
  const reloaded = KvUnifiedReceiptChain.deserialize(JSON.parse(JSON.stringify(advanced)));
  assert.equal(reloaded.leaves.get('a')?.repHash, 'summary:L1');
  assert.doesNotThrow(() => reloaded.serialize());

  // A legacy head with neither shape is refused, not carried.
  const broken = { ...rolledBack, head: { ...v2.head, changeRuns: undefined } };
  assert.throws(() => KvUnifiedReceiptChain.deserialize(JSON.parse(JSON.stringify(broken))), /malformed head receipt/);
});

type Slots = { receipt: unknown; base: unknown };
type Write = { target: 'receipt' | 'base'; value: unknown };

const sortedLeaves = (m: ReadonlyMap<string, PresentedLeaf>) => [...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const viaJson = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const restoreFrom = (slots: Slots) => KvUnifiedReceiptChain.restore(viaJson(slots.receipt), () => viaJson(slots.base ?? null));

/** A long-session-shaped table: big folded runs plus a raw tail. */
function sessionTable(n: number): Map<string, PresentedLeaf> {
  const table = new Map<string, PresentedLeaf>();
  for (let i = 0; i < n; i++) {
    table.set(String(i), i < n - 40 ? leaf(`summary:L3-${Math.floor(i / 97)}`, 3, 1) : leaf(`raw:${i}`, 0, 1));
  }
  return table;
}

/** Drive a chain through `turns` accepts: every third repeats the layout (a
 * keepalive / tool-loop call, which doesn't advance), the rest append two raw
 * leaves and fold a few, and every 25th folds the whole raw tail. Calls
 * `afterAccept` after each settled call. */
function drive(chain: KvUnifiedReceiptChain, start: Map<string, PresentedLeaf>, turns: number, afterAccept: (turn: number) => void): void {
  let table = new Map(start);
  let next = table.size;
  let layout = 0;
  for (let turn = 1; turn <= turns; turn++) {
    if (turn % 3 !== 0) {
      table = new Map(table);
      table.set(String(next), leaf(`raw:${next}`, 0, turn));
      table.set(String(next + 1), leaf(`raw:${next + 1}`, 0, turn));
      next += 2;
      if (turn % 25 === 0) {
        for (const [id, l] of table) if (l.level === 0) table.set(id, leaf(`summary:L1-${turn}`, 1, turn));
      } else if (turn % 2 === 0) {
        table.set(String(next - 9), leaf(`summary:L1-${turn}`, 1, turn));
      }
      layout++;
    }
    chain.begin({ submissionId: `s${turn}`, requestHash: `r${turn}`, layoutHash: `l${layout}`, leaves: table });
    chain.accept(`s${turn}`, turn, { immutablePrefixHash: 'p', layout: { totalTokens: turn, units: [] }, markers: [] } as never);
    afterAccept(turn);
  }
}

test('format 3 writes the leaf table only at compaction, and every persisted state restores the live chain', () => {
  const chain = new KvUnifiedReceiptChain();
  const slots: Slots = { receipt: null, base: null };
  const writes: Write[] = [];
  const write = (target: 'receipt' | 'base', value: unknown) => {
    writes.push({ target, value });
    slots[target] = viaJson(value);
  };
  let fullBytes = 0;
  let receiptBytes = 0;
  drive(chain, sessionTable(5000), 300, () => {
    const before = writes.length;
    chain.persist(write);
    fullBytes += JSON.stringify(chain.serialize()).length;
    for (const w of writes.slice(before)) receiptBytes += JSON.stringify(w.value).length;
    const restored = restoreFrom(slots);
    assert.deepEqual(restored.head, chain.head);
    assert.deepEqual(restored.cache, chain.cache);
    assert.deepEqual(sortedLeaves(restored.leaves), sortedLeaves(chain.leaves));
    const persisted = chain.persistedLeafState!;
    assert.ok(persisted.deltas < 256 && persisted.deltaBytes * persisted.deltas <= 2 * persisted.baseBytes);
  });
  const bases = writes.filter((w) => w.target === 'base').length;
  assert.equal(writes[0].target, 'base', 'a chain with no base writes one first');
  assert.ok(bases >= 2 && bases <= 30, `the table is rewritten at compactions only (${bases} of 300 calls)`);
  assert.ok(receiptBytes * 4 < fullBytes, `format 3 wrote ${receiptBytes} B where rewriting the table wrote ${fullBytes} B`);
});

test('format 3 restores after a crash at any point in its write sequence, starting from a format-2 receipt', () => {
  const chain = new KvUnifiedReceiptChain();
  chain.begin({ submissionId: 's0', requestHash: 'r0', layoutHash: 'l-start', leaves: sessionTable(800) });
  chain.accept('s0', 0, null);
  const initial: Slots = { receipt: viaJson(chain.serialize()), base: null };
  const leavesAt = new Map<string | null, ReturnType<typeof sortedLeaves>>([[chain.head!.receiptHash, sortedLeaves(chain.leaves)]]);
  const writes: Write[] = [];
  drive(chain, chain.leaves as Map<string, PresentedLeaf>, 120, () => {
    leavesAt.set(chain.head?.receiptHash ?? null, sortedLeaves(chain.leaves));
    chain.persist((target, value) => writes.push({ target, value: viaJson(value) }));
  });
  assert.ok(writes.filter((w) => w.target === 'base').length >= 2, 'premise: compactions happened');
  // Each prefix of the writes is what a crash after that write leaves on disk.
  const slots: Slots = { ...initial };
  for (let i = 0; i <= writes.length; i++) {
    if (i > 0) slots[writes[i - 1].target] = writes[i - 1].value;
    const restored = restoreFrom(slots);
    const hash = restored.head?.receiptHash ?? null;
    assert.equal(hash, (slots.receipt as { head: { receiptHash: string } }).head.receiptHash, `after write ${i}: the head in the slot`);
    assert.deepEqual(sortedLeaves(restored.leaves), leavesAt.get(hash), `after write ${i}: the table at that head`);
  }
});

test('format 3 resends what a failed write did not confirm', () => {
  for (let failAt = 0; failAt < 12; failAt++) {
    const chain = new KvUnifiedReceiptChain();
    const slots: Slots = { receipt: null, base: null };
    let n = 0;
    const write = (target: 'receipt' | 'base', value: unknown) => {
      if (n++ === failAt) throw new Error('injected write failure');
      slots[target] = viaJson(value);
    };
    let failures = 0;
    drive(chain, sessionTable(300), 60, () => {
      try {
        chain.persist(write);
      } catch {
        failures++;
        return; // the chain stays live; the next call persists again
      }
      const restored = restoreFrom(slots);
      assert.deepEqual(restored.head, chain.head, `failAt ${failAt}`);
      assert.deepEqual(sortedLeaves(restored.leaves), sortedLeaves(chain.leaves), `failAt ${failAt}`);
    });
    assert.equal(failures, 1, 'premise: one write failed');
  }
});

test('format 3 refuses a receipt its leaf-base slot cannot restore', () => {
  const chain = new KvUnifiedReceiptChain();
  const slots: Slots = { receipt: null, base: null };
  const write = (target: 'receipt' | 'base', value: unknown) => { slots[target] = viaJson(value); };
  drive(chain, sessionTable(50), 4, () => chain.persist(write));
  const receipt = slots.receipt as Record<string, unknown>;
  const base = slots.base as Record<string, unknown>;
  const bad = (s: Slots, re: RegExp) => assert.throws(() => restoreFrom(s), re);
  bad({ receipt, base: null }, /holds no format-3 leaf table/);
  bad({ receipt, base: { ...base, format: 2 } }, /holds no format-3 leaf table/);
  bad({ receipt, base: { ...base, receiptHash: 'another' } }, /leaf base is the table at receipt another/);
  bad({ receipt: { ...receipt, leafBase: undefined }, base }, /without a leafBase reference/);
  bad({ receipt: { ...receipt, leafDeltas: {} }, base }, /without a leafDeltas array/);
  bad({ receipt: { ...receipt, leafBase: { receiptHash: 'h' }, leafDeltas: [{}] }, base: { ...base, receiptHash: 'h' } }, /leaf delta 0 is not an array/);
  // `deserialize` alone never restores format 3: it has no leaf table.
  assert.throws(() => KvUnifiedReceiptChain.deserialize(receipt as never), /unknown persisted shape \(format 3\)/);
});

test('format 3: a base another chain on the namespace compacted over is a LeafBaseMismatchError', () => {
  // Two chains present for one namespace, sharing its two slots (R1-1).
  const slots: Slots = { receipt: null, base: null };
  const write = (target: 'receipt' | 'base', value: unknown) => { slots[target] = viaJson(value); };
  const a = new KvUnifiedReceiptChain();
  const b = new KvUnifiedReceiptChain();
  let mismatch: unknown;
  for (let turn = 1; turn <= 40 && mismatch === undefined; turn++) {
    for (const [name, chain] of [['a', a], ['b', b]] as const) {
      const leaves = new Map(chain.leaves);
      leaves.set(`${name}${turn}`, leaf(`raw:${name}${turn}`, 0, turn));
      chain.begin({ submissionId: `${name}${turn}`, requestHash: `r${name}${turn}`, layoutHash: `l${name}${turn}`, leaves });
      chain.accept(`${name}${turn}`, turn, null);
      chain.persist(write);
      try {
        restoreFrom(slots);
      } catch (error) {
        mismatch = error;
        break;
      }
    }
  }
  assert.ok(mismatch instanceof LeafBaseMismatchError, `got ${String(mismatch)}`);
});

test('format 3 refuses change lists a persisted receipt never carries, and bounds the table they build (R1-2)', () => {
  const chain = new KvUnifiedReceiptChain();
  const slots: Slots = { receipt: null, base: null };
  chain.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves: sessionTable(20) });
  chain.accept('s1', 1, null);
  chain.persist((target, value) => { slots[target] = viaJson(value); });
  const receipt = slots.receipt as { head: { receiptHash: string }; leafBase: { receiptHash: string } };
  assert.equal(receipt.leafBase.receiptHash, receipt.head.receiptHash, 'premise: a compacted receipt');
  const addOne = [{ ids: ['900'], value: leaf('summary:900', 1, 2) }];
  assert.throws(() => restoreFrom({ receipt: { ...receipt, leafDeltas: [addOne] }, base: slots.base }),
    /change lists on top of the table at its own head/);
  assert.throws(() => restoreFrom({ receipt: { ...receipt, head: null, leafDeltas: [addOne] }, base: slots.base }),
    /no head, but with a leaf base or change lists/);
  // Each list alone is under the cap; together they would build a table past it.
  const half = Math.floor(MAX_DECODED_LEAVES / 2) + 1;
  const wide = (from: number) => [{ ids: [String(from), -(half - 1)], value: leaf('summary:wide', 1, 2) }];
  const base = { format: 3, receiptHash: 'b', leafRuns: [] };
  assert.throws(() => restoreFrom({ receipt: { ...receipt, leafBase: { receiptHash: 'b' }, leafDeltas: [wide(0), wide(half), wide(2 * half)] }, base }),
    /expand the table past/);
});

test('format 3: an advance that changes no leaf adds no change list', () => {
  const chain = new KvUnifiedReceiptChain();
  const write = () => {};
  const leaves = sessionTable(30);
  chain.begin({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1', leaves });
  chain.accept('s1', 1, null);
  chain.persist(write);
  chain.begin({ submissionId: 's2', requestHash: 'r2', layoutHash: 'l2', leaves });
  chain.accept('s2', 2, null);
  chain.persist(write);
  assert.equal(chain.head?.sequence, 2, 'premise: the head advanced');
  assert.equal(chain.persistedLeafState?.deltas, 0);
});

test('format 3: after forgetPersistedBase the next persist writes the base again, then the receipt', () => {
  const chain = new KvUnifiedReceiptChain();
  const targets: string[] = [];
  const write = (target: 'receipt' | 'base') => { targets.push(target); };
  drive(chain, sessionTable(100), 4, () => chain.persist(write));
  targets.length = 0;
  drive(chain, chain.leaves as Map<string, PresentedLeaf>, 1, () => chain.persist(write));
  assert.deepEqual(targets, ['receipt'], 'premise: an ordinary persist writes the receipt alone');
  targets.length = 0;
  chain.forgetPersistedBase();
  chain.persist(write);
  assert.deepEqual(targets, ['base', 'receipt']);
});

test('format 3: a chain reopened between compactions keeps the change lists it read, and its settled ids', () => {
  const slots: Slots = { receipt: null, base: null };
  const write = (target: 'receipt' | 'base', value: unknown) => { slots[target] = viaJson(value); };
  let chain = new KvUnifiedReceiptChain();
  let carried = 0;
  for (let turn = 1; turn <= 60; turn++) {
    const leaves = turn === 1 ? sessionTable(800) : new Map(chain.leaves);
    leaves.set(`n${turn}`, leaf(`raw:n${turn}`, 0, turn));
    chain.begin({ submissionId: `s${turn}`, requestHash: `r${turn}`, layoutHash: `l${turn}`, leaves });
    chain.accept(`s${turn}`, turn, null);
    chain.persist(write);
    if ((slots.receipt as { leafDeltas: unknown[] }).leafDeltas.length > 0) carried++;
    const reopened = restoreFrom(slots);
    assert.deepEqual(sortedLeaves(reopened.leaves), sortedLeaves(chain.leaves), `reopened after turn ${turn}`);
    assert.equal(reopened.accept(`s${turn}`, turn, null).duplicate, true, `s${turn} is settled after a reopen`);
    chain = reopened;
  }
  assert.ok(carried > 10, `premise: receipts carried change lists (${carried} of 60)`);
});
