import { afterEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ContextManager, AutobiographicalStrategy, KnowledgeStrategy, OverBudgetError, PassthroughStrategy } from '../src/index.js';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';
import type { StrategyContext, SummaryEntry } from '../src/types/strategy.js';
import type { ContextEntry, StoredMessage } from '../src/types/index.js';
import type { KvUnifiedReceiptChain } from '../src/adaptive/kv-unified-receipts.js';
import { ParetoKvUnifiedPolicySolver, type ParetoSolveOptions } from '../src/adaptive/kv-unified-pareto.js';
import { SparseLabelCeilingError } from '../src/adaptive/kv-unified.js';

const STORE = './test-kv-unified-integration-store';

afterEach(() => {
  if (existsSync(STORE)) rmSync(STORE, { recursive: true, force: true });
});

const KV_UNIFIED = {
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
};

function strategy(overrides: Record<string, unknown> = {}): AutobiographicalStrategy {
  return new AutobiographicalStrategy({
    adaptiveResolution: true,
    foldingStrategy: 'kv-unified',
    headWindowTokens: 0,
    recentWindowTokens: 100,
    // A copy per strategy: a test below deletes a key from its own block.
    kvUnified: { ...KV_UNIFIED, policy: { ...KV_UNIFIED.policy } },
    ...overrides,
  });
}

function receipts(strategy: AutobiographicalStrategy): KvUnifiedReceiptChain {
  return (strategy as unknown as { kvUnifiedReceipts: KvUnifiedReceiptChain }).kvUnifiedReceipts;
}

// #239: a superseded submission's line names the namespace it was logged for, after its fields, so
// one process's strategies' lines can be told apart.
test('a submission superseded before it settled is logged with its namespace', async (t) => {
  const logged: string[] = [];
  const original = console.error.bind(console);
  t.mock.method(console, 'error', (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.startsWith('[kv-unified]')) logged.push(line);
    else original(...args);
  });
  const first = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: first, namespace: 'agents/wren' });
  manager.addMessage('user', [{ type: 'text', text: 'hello continuity' }]);
  await manager.compile({ maxTokens: 10_000, reserveForResponse: 0 });
  first.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' });
  await manager.compile({ maxTokens: 10_000, reserveForResponse: 0 });
  first.beginKvUnifiedSubmission({ submissionId: 's2', requestHash: 'wire2', layoutHash: 'layout1' });
  assert.deepEqual(logged, [
    '[kv-unified] submission s1 was never settled (no usage event before the next provider call); ' +
      'superseded by s2 ns=agents/wren',
  ]);
  manager.close();
});

// #252: a live solve past the label ceiling compiles on the minimum-token cut.
// The first such solve in the strategy's life is said where its operator
// reads, naming the ceiling, the labels and the engine, and the plan line
// marks each compile whose own solve took it.
test('a live solve past the label ceiling compiles anyway, warns once and marks every plan line', async (t) => {
  const warned: string[] = [];
  const planLines: string[] = [];
  const original = console.error.bind(console);
  t.mock.method(console, 'warn', (...args: unknown[]) => { warned.push(args.map(String).join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.startsWith('[plan-vs-actual]')) planLines.push(line);
    else original(...args);
  });
  t.mock.method(ParetoKvUnifiedPolicySolver.prototype, 'solve', (options: ParetoSolveOptions) => {
    throw new SparseLabelCeilingError(options.labelCeiling!, options.labelCeiling! + 1);
  });
  const live = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: live, namespace: 'agents/wren' });
  manager.addMessage('user', [{ type: 'text', text: 'hello continuity' }]);
  await manager.compile({ maxTokens: 10_000, reserveForResponse: 0 });
  manager.addMessage('assistant', [{ type: 'text', text: 'and once more' }]);
  await manager.compile({ maxTokens: 10_000, reserveForResponse: 0 });
  assert.equal(manager.getRenderStats()?.planVsActual?.ceiling, 'live');
  manager.close();
  assert.deepEqual(warned.filter((line) => line.includes('labelCeiling')), [
    '[kv-unified] labelCeiling 10000 exceeded at 10001 labels (engine: packed, after subtree); ' +
      'that solve took the minimum-token cut, as each one that exceeds it will. A high enough labelCeiling ' +
      'lets this forest\'s search fit, and larger bucket sizes may (said once; [plan-vs-actual] shows ' +
      'ceiling=live for each compile whose own solve did) ns=agents/wren',
  ]);
  assert.equal(planLines.length, 2, planLines.join('\n'));
  for (const line of planLines) assert.ok(line.includes(' ceiling=live'), line);
});

test('discarding the rendering frontier forgets the receipt chain, in memory as well as in the store', async () => {
  const selected = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: selected });
  const persisted = selected as unknown as { store: { getStateJson(id: string): unknown }; kvUnifiedReceiptStateId: string };
  const chain = () => {
    const held = receipts(selected);
    return [held.head, held.leaves.size, held.cache, persisted.store.getStateJson(persisted.kvUnifiedReceiptStateId)] as const;
  };
  manager.addMessage('user', [{ type: 'text', text: 'hello continuity' }]);
  await manager.compile({ maxTokens: 10_000, reserveForResponse: 0 }, undefined, { kvUnifiedImmutablePrefixHash: 'immutable-v1' });
  selected.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' });
  selected.reportKvUnifiedAccepted({ submissionId: 's1', acceptedAt: 1, wireReceipt: wireReceiptFor('wire1', pendingOf(selected).markers) });
  const [head, leaves, cache, stored] = chain();
  assert.ok(head !== null && leaves > 0 && cache !== null && stored !== null, 'premise: a chain to forget');
  selected.discardRenderingFrontier();
  assert.deepEqual(chain(), [null, 0, null, null]);
  manager.close();
});

test('kv-unified presentation commits only after acceptance and survives restart', async () => {
  const first = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: first });
  manager.addMessage('user', [{ type: 'text', text: 'hello continuity' }]);
  await manager.compile(
    { maxTokens: 10_000, reserveForResponse: 0 },
    undefined,
    { kvUnifiedImmutablePrefixHash: 'immutable-v1' },
  );
  assert.equal(receipts(first).head, null, 'compile creates a draft only');
  first.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' });
  assert.equal(receipts(first).head, null, 'submission is not acceptance');
  const markerCount = (
    first as unknown as { kvUnifiedPendingMarkerUnitIndices: number[] }
  ).kvUnifiedPendingMarkerUnitIndices.length;
  first.reportKvUnifiedAccepted({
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
  assert.equal(receipts(first).head?.sequence, 1);
  assert.equal(receipts(first).cache?.immutablePrefixHash, 'immutable-v1');
  manager.close();

  const second = strategy();
  const reopened = await ContextManager.open({ path: STORE, strategy: second });
  assert.equal(receipts(second).head?.sequence, 1);
  assert.ok(receipts(second).leaves.size > 0);
  reopened.close();
});

for (const takesUp of [false, true]) {
  const outcome = takesUp
    ? 'a chain that took up the store since writes the base again and reopens whole'
    : 'the receipt reopens as a fresh chain, said, not as a store that will not open';
  test(`once another instance has replaced its leaf base, ${outcome}`, async (t) => {
    const errors: string[] = [];
    const original = console.error.bind(console);
    t.mock.method(console, 'error', (...args: unknown[]) => {
      const line = args.map(String).join(' ');
      if (line.includes('presentation chain')) errors.push(line);
      else original(...args);
    });
    const first = strategy();
    const manager = await ContextManager.open({ path: STORE, strategy: first });
    const second = strategy();
    const other = await ContextManager.open({ store: manager.getStore(), strategy: second });
    let turn = 0;
    const present = async (through: ContextManager, selected: AutobiographicalStrategy): Promise<void> => {
      const id = `s${++turn}`;
      through.addMessage('user', [{ type: 'text', text: `hello continuity ${turn}` }]);
      await through.compile({ maxTokens: 10_000, reserveForResponse: 0 }, undefined, { kvUnifiedImmutablePrefixHash: 'immutable-v1' });
      selected.beginKvUnifiedSubmission({ submissionId: id, requestHash: id, layoutHash: id });
      selected.reportKvUnifiedAccepted({ submissionId: id, acceptedAt: turn, wireReceipt: wireReceiptFor(id, pendingOf(selected).markers) });
    };
    await present(manager, first);
    await present(other, second);
    const others = receipts(second).head!.receiptHash;
    if (takesUp) (first as unknown as { takeUpStoreState(): void }).takeUpStoreState();
    await present(manager, first);
    const { head, leaves } = receipts(first);
    other.close();
    manager.close();

    const reopening = strategy();
    const reopened = await ContextManager.open({ path: STORE, strategy: reopening });
    assert.deepEqual(receipts(reopening).head, takesUp ? head : null);
    assert.equal(receipts(reopening).leaves.size, takesUp ? leaves.size : 0);
    assert.equal(errors.length, takesUp ? 0 : 1, errors.join('\n'));
    if (!takesUp) assert.ok(errors[0].includes(`leaf base is the table at receipt ${others}`), errors[0]);
    reopened.close();
  });
}

test('kv-unified failed submission clears single flight without committing', async () => {
  const selected = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: selected });
  manager.addMessage('user', [{ type: 'text', text: 'not accepted' }]);
  await manager.compile(
    { maxTokens: 10_000, reserveForResponse: 0 },
    undefined,
    { kvUnifiedImmutablePrefixHash: 'immutable-v1' },
  );
  selected.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' });
  selected.reportKvUnifiedFailed('s1');
  assert.equal(receipts(selected).head, null);
  assert.equal(receipts(selected).inFlightSubmissionId, null);
  manager.close();
});

test('a receipt hash covers which leaves changed, so receipts whose changes differ only in the leaves they name differ in hash', async () => {
  const secondReceipt = async (removed: 0 | 1) => {
    rmSync(STORE, { recursive: true, force: true });
    const selected = strategy();
    const manager = await ContextManager.open({ path: STORE, strategy: selected });
    const ids = [
      manager.addMessage('user', [{ type: 'text', text: 'hello continuity' }]),
      manager.addMessage('assistant', [{ type: 'text', text: 'hello again' }]),
    ];
    await manager.compile({ maxTokens: 10_000, reserveForResponse: 0 });
    selected.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' });
    selected.reportKvUnifiedAccepted({ submissionId: 's1', acceptedAt: 1 });
    manager.removeMessage(ids[removed]);
    await manager.compile({ maxTokens: 10_000, reserveForResponse: 0 });
    selected.beginKvUnifiedSubmission({ submissionId: 's2', requestHash: 'wire2', layoutHash: 'layout2' });
    selected.reportKvUnifiedAccepted({ submissionId: 's2', acceptedAt: 2 });
    const head = receipts(selected).head;
    manager.close();
    assert.ok(head);
    return head;
  };
  const { receiptHash: hashA, changes: changesA, ...restA } = await secondReceipt(0);
  const { receiptHash: hashB, changes: changesB, ...restB } = await secondReceipt(1);
  assert.equal(restA.sequence, 2);
  assert.deepEqual(restA, restB);
  assert.deepEqual(changesA.map((c) => c.value), changesB.map((c) => c.value));
  assert.notDeepEqual(changesA.map((c) => c.leafId), changesB.map((c) => c.leafId));
  assert.notEqual(hashA, hashB);
});

/** The pending compile a begun submission carries, as its acceptance will read it. */
function pendingOf(strategy: AutobiographicalStrategy) {
  const fields = strategy as unknown as {
    kvUnifiedPendingLayout: unknown;
    kvUnifiedPendingMarkerUnitIndices: number[];
    kvUnifiedPendingRender: unknown;
  };
  return {
    layout: fields.kvUnifiedPendingLayout,
    markers: fields.kvUnifiedPendingMarkerUnitIndices.length,
    render: fields.kvUnifiedPendingRender,
  };
}

/** A wire receipt with one marker per boundary the compile marked, so the acceptance builds a reference. */
function wireReceiptFor(requestHash: string, markers: number) {
  return {
    requestHash,
    markers: Array.from({ length: markers }, (_, ordinal) => ({
      ordinal,
      prefixHash: `prefix-${ordinal}`,
      estimatedOffset: ordinal + 1,
    })),
  };
}

/** A store with s1 begun on one compile, then s2 begun on a later compile that has a message more, so
 *  each has its own draft. s2 supersedes s1, and the line that logs it is the one console.error left
 *  unprinted. */
async function twoSubmissions(t: TestContext) {
  const original = console.error.bind(console);
  t.mock.method(console, 'error', (...args: unknown[]) => {
    if (!args.map(String).join(' ').includes('was never settled')) original(...args);
  });
  const selected = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: selected });
  const compile = () => manager.compile(
    { maxTokens: 10_000, reserveForResponse: 0 },
    undefined,
    { kvUnifiedImmutablePrefixHash: 'immutable-v1' },
  );
  manager.addMessage('user', [{ type: 'text', text: 'hello continuity' }]);
  await compile();
  selected.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' });
  const first = pendingOf(selected);
  manager.addMessage('assistant', [{ type: 'text', text: 'hello again' }]);
  await compile();
  selected.beginKvUnifiedSubmission({ submissionId: 's2', requestHash: 'wire2', layoutHash: 'layout2' });
  const second = pendingOf(selected);
  assert.ok(second.markers > 0, "premise: s2's compile marks a boundary");
  assert.ok(second.render, "premise: s2's compile took a render record");
  assert.notEqual(second.layout, first.layout, "premise: s2's draft isn't s1's");
  return { selected, manager, first, second };
}

/** s2's acceptance keeps the reference its own compile describes: its layout, a marker per boundary
 *  and its render record. */
function acceptKeepsS2(selected: AutobiographicalStrategy, second: ReturnType<typeof pendingOf>): void {
  assert.equal(receipts(selected).inFlightSubmissionId, 's2', 's2 is still in flight');
  selected.reportKvUnifiedAccepted({ submissionId: 's2', acceptedAt: 2, wireReceipt: wireReceiptFor('wire2', second.markers) });
  const cache = receipts(selected).cache;
  assert.equal(receipts(selected).head?.submissionId, 's2');
  assert.ok(cache, "s2's acceptance keeps a cache reference");
  assert.equal(cache.immutablePrefixHash, 'immutable-v1');
  assert.equal(cache.layout, second.layout, "it holds s2's own layout");
  assert.equal(cache.markers.length, second.markers);
  assert.equal(cache.render, second.render, "and s2's render record");
}

// The receipt chain takes a late accept or fail for a submission a later one superseded as a
// duplicate, "never a state change" (KvUnifiedReceiptChain.begin), so it must leave the
// in-flight submission's pending compile for that submission's own acceptance.
for (const late of ['accept', 'fail'] as const) {
  test(`a late ${late} for a superseded submission leaves the in-flight one its cache reference`, async (t) => {
    const { selected, manager, first, second } = await twoSubmissions(t);
    if (late === 'accept') {
      selected.reportKvUnifiedAccepted({ submissionId: 's1', acceptedAt: 1, wireReceipt: wireReceiptFor('wire1', first.markers) });
    } else {
      selected.reportKvUnifiedFailed('s1');
    }
    acceptKeepsS2(selected, second);
    manager.close();
  });
}

// The chain refuses a callback for a submission it never began; the strategy hands it on rather than
// dropping it, and the refusal leaves the in-flight submission's pending compile alone.
test('a callback for a submission never begun is refused, and leaves the in-flight one its cache reference', async (t) => {
  const { selected, manager, second } = await twoSubmissions(t);
  assert.throws(
    () => selected.reportKvUnifiedAccepted({ submissionId: 's0', acceptedAt: 1, wireReceipt: wireReceiptFor('wire0', second.markers) }),
    /does not match the in-flight submission/,
  );
  assert.throws(() => selected.reportKvUnifiedFailed('s0'), /does not match the in-flight submission/);
  acceptKeepsS2(selected, second);
  manager.close();
});

test('a dry compile leaves the last real compile\u2019s kv-unified draft markers alone', async () => {
  const selected = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: selected });
  for (let i = 0; i < 12; i++) {
    manager.addMessage(i % 2 ? 'assistant' : 'user', [{ type: 'text', text: `turn ${i} ` + 'word '.repeat(30) }]);
  }
  const budget = { maxTokens: 10_000, reserveForResponse: 0 };
  await manager.compile(budget, undefined, { kvUnifiedImmutablePrefixHash: 'immutable-v1' });
  const draft = () => (selected as unknown as { kvUnifiedDraft: { markerUnitIndices: number[] } | null }).kvUnifiedDraft;
  const before = [...draft()!.markerUnitIndices];
  for (let i = 0; i < 6; i++) {
    manager.addMessage('user', [{ type: 'text', text: `later ${i} ` + 'word '.repeat(30) }]);
  }
  const draftBefore = draft();
  const layoutBefore = (draftBefore as unknown as { layout: unknown }).layout;
  await manager.compile(budget, undefined, { dryRun: true, kvUnifiedImmutablePrefixHash: 'immutable-v1' });
  assert.deepEqual(draft()!.markerUnitIndices, before, 'the submission would carry markers from a layout never sent');
  assert.strictEqual(draft(), draftBefore, 'the draft itself is the real compile\u2019s');
  assert.strictEqual((draft() as unknown as { layout: unknown }).layout, layoutBefore, 'and so is its layout');
  // A real compile at the same point moves the markers, or this test proves nothing.
  await manager.compile(budget, undefined, { kvUnifiedImmutablePrefixHash: 'immutable-v1' });
  assert.notDeepEqual(draft()!.markerUnitIndices, before, 'a real compile re-marks the new layout');
  manager.close();
});

test('a dry compile refuses a kv-unified plan that selects a level with no summary, as a real compile does', async () => {
  // A picker that selects L1 for the first chunk, which has no summary.
  class Unavailable extends AutobiographicalStrategy {
    protected buildPicker(...args: Parameters<AutobiographicalStrategy['buildPicker']>) {
      const picker = super.buildPicker(...args);
      const run = picker.run.bind(picker);
      return Object.assign(Object.create(picker), {
        run: (...runArgs: Parameters<typeof picker.run>) => {
          const result = run(...runArgs);
          const first = runArgs[0].chunks[0];
          if (!first) return result;
          const finalResolutions = new Map(result.finalResolutions);
          finalResolutions.set(first.id, 1);
          // The positional view (levelAt, levelsBySequence) describes the
          // original levels; a stub that replaces the map drops it so the
          // strategy reads the map.
          return { ...result, finalResolutions, levelAt: undefined, levelsBySequence: undefined };
        },
      });
    }
  }
  const base = strategy({ targetChunkTokens: 60 }) as unknown as { config: Record<string, unknown> };
  const selected = new Unavailable(base.config as never);
  const manager = await ContextManager.open({ path: STORE, strategy: selected });
  for (let i = 0; i < 12; i++) {
    manager.addMessage(i % 2 ? 'assistant' : 'user', [{ type: 'text', text: `turn ${i} ` + 'word '.repeat(30) }]);
  }
  const budget = { maxTokens: 10_000, reserveForResponse: 0 };
  await assert.rejects(manager.compile(budget, undefined, { dryRun: true }), /kv-unified selected unavailable L1/);
  await assert.rejects(manager.compile(budget), /kv-unified selected unavailable L1/, 'a real compile refuses it too');
  manager.close();
});

test('kv-unified measures where its entries first differ from the previous compile’s, as other strategies do, and marks them as before', () => {
  const selected = strategy() as unknown as {
    placeCacheMarkers: (
      entries: ContextEntry[],
      head: ReadonlySet<string>,
      tail: ReadonlySet<string>,
    ) => number | null;
  };
  const entries = (edited?: number) => Array.from({ length: 12 }, (_, index) => ({
    index,
    sourceMessageId: `m${index}`,
    sourceRelation: 'copy' as const,
    participant: 'user',
    content: [{ type: 'text' as const, text: (index === edited ? 'y' : 'x').repeat(index === 2 ? 400 : 40) }],
  })) as ContextEntry[];
  const place = (es: ContextEntry[]) => selected.placeCacheMarkers(es, new Set(['m0']), new Set(['m9', 'm10', 'm11']));
  const marks = (es: ContextEntry[]) => es.flatMap((entry, index) => (entry.cacheMarker ? [index] : []));
  const first = entries();
  assert.equal(place(first), null, 'no earlier compile');
  const second = entries(6); // the same length, other bytes
  assert.equal(place(second), 6);
  assert.deepEqual(marks(second), marks(first));
  assert.deepEqual(marks(first), [1, 2, 8, 11]);
});

test('kv-unified reconciles folded, composite, and tail markers to atomic layout units', () => {
  const selected = strategy() as unknown as {
    reconcileKvUnifiedMarkerIndices: (
      entries: ContextEntry[],
      layout: { units: Array<{ kind: 'head' | 'raw' | 'recall' | 'tail'; key: string; tokens: number; offset: number }>; totalTokens: number },
      head: ReadonlySet<string>,
      tail: ReadonlySet<string>,
    ) => number[];
  };
  const entries: ContextEntry[] = [
    {
      index: 0,
      participant: 'user',
      content: [{ type: 'text', text: 'head' }],
      sourceMessageId: 'h',
      sourceRelation: 'copy',
      cacheMarker: true,
    },
    {
      index: 1,
      participant: 'user',
      content: [{ type: 'text', text: 'composite' }],
      sourceMessageIds: ['a', 'b'],
      cacheLayoutKey: 'b',
      sourceRelation: 'copy',
      cacheMarker: true,
    },
    {
      index: 2,
      participant: 'Context Manager',
      content: [{ type: 'text', text: 'recall' }],
      sourceRelation: 'derived',
    },
    {
      index: 3,
      participant: 'resident',
      content: [{ type: 'text', text: 'summary' }],
      cacheLayoutKey: 'L2-7',
      sourceRelation: 'derived',
      cacheMarker: true,
    },
    {
      index: 4,
      participant: 'user',
      content: [{ type: 'text', text: 'tail' }],
      sourceMessageId: 't',
      sourceRelation: 'copy',
      cacheMarker: true,
    },
  ];
  const layout = {
    units: [
      { kind: 'head' as const, key: 'head', tokens: 10, offset: 0 },
      { kind: 'raw' as const, key: 'a', tokens: 10, offset: 10 },
      { kind: 'raw' as const, key: 'b', tokens: 10, offset: 20 },
      { kind: 'recall' as const, key: 'L2-7', tokens: 10, offset: 30 },
      { kind: 'tail' as const, key: 'tail', tokens: 10, offset: 40 },
    ],
    totalTokens: 50,
  };
  assert.deepEqual(
    selected.reconcileKvUnifiedMarkerIndices(entries, layout, new Set(['h']), new Set(['t'])),
    [1, 3, 4, 5],
  );
});

test('kv-unified fails closed when the treeification policy is omitted', async () => {
  const configured = strategy() as unknown as {
    config: { kvUnified?: { treeifyNonContiguousSummaries?: boolean } };
  };
  delete configured.config.kvUnified!.treeifyNonContiguousSummaries;
  const manager = await ContextManager.open({ path: STORE, strategy: configured as unknown as AutobiographicalStrategy });
  manager.addMessage('user', [{ type: 'text', text: 'fail closed' }]);
  await assert.rejects(
    manager.compile({ maxTokens: 10_000, reserveForResponse: 0 }),
    /requires an explicit treeifyNonContiguousSummaries boolean/,
  );
  manager.close();
});

test('kv-unified fails closed when the gap-bearing policy is omitted', async () => {
  const configured = strategy() as unknown as {
    config: {
      kvUnified?: {
        treeifyNonContiguousSummaries?: boolean;
        preserveGapBearingSummaries?: boolean;
      };
    };
  };
  delete configured.config.kvUnified!.preserveGapBearingSummaries;
  const manager = await ContextManager.open({
    path: STORE,
    strategy: configured as unknown as AutobiographicalStrategy,
  });
  manager.addMessage('user', [{ type: 'text', text: 'fail closed' }]);
  await assert.rejects(
    manager.compile({ maxTokens: 10_000, reserveForResponse: 0 }),
    /requires an explicit preserveGapBearingSummaries boolean/,
  );
  manager.close();
});

test('kv-unified continuity relaxation is audited, expiring, and fail-closed', () => {
  const selected = strategy() as unknown as {
    kvUnifiedContinuityMultiplier: (value?: {
      reason: string;
      multiplier: number;
      expiresAt: number;
    }) => number;
  };
  assert.equal(selected.kvUnifiedContinuityMultiplier(), 1);
  assert.equal(selected.kvUnifiedContinuityMultiplier({
    reason: 'surgery',
    multiplier: 0.25,
    expiresAt: Date.now() + 60_000,
  }), 0.25);
  assert.equal(selected.kvUnifiedContinuityMultiplier({
    reason: 'budget-transition',
    multiplier: 0,
    expiresAt: Date.now() - 1,
  }), 1);
  assert.equal(selected.kvUnifiedContinuityMultiplier({
    reason: 'infrastructure',
    multiplier: Number.NaN,
    expiresAt: Date.now() + 60_000,
  }), 1);
  assert.equal(selected.kvUnifiedContinuityMultiplier({
    reason: 'operator',
    multiplier: 0.25,
    expiresAt: Date.now() + 60_000,
  }), 1);
  assert.equal(selected.kvUnifiedContinuityMultiplier({
    reason: 'surgery',
    multiplier: 1.5,
    expiresAt: Date.now() + 60_000,
  }), 1);
  assert.equal(selected.kvUnifiedContinuityMultiplier({
    reason: 'surgery',
    multiplier: 0.25,
    expiresAt: Number.POSITIVE_INFINITY,
  }), 1);
});

test('a non-kv-unified folding strategy supersedes a persisted kv-unified receipt when it presents, not when it loads (#97)', async () => {
  const first = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: first });
  manager.addMessage('user', [{ type: 'text', text: 'presented by kv-unified' }]);
  await manager.compile(
    { maxTokens: 10_000, reserveForResponse: 0 },
    undefined,
    { kvUnifiedImmutablePrefixHash: 'immutable-v1' },
  );
  first.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' });
  const markerCount = (
    first as unknown as { kvUnifiedPendingMarkerUnitIndices: number[] }
  ).kvUnifiedPendingMarkerUnitIndices.length;
  first.reportKvUnifiedAccepted({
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
  assert.equal(receipts(first).head?.sequence, 1);
  manager.close();

  const stableStrategy = () => new AutobiographicalStrategy({
    adaptiveResolution: true,
    foldingStrategy: 'kv-stable',
    headWindowTokens: 0,
    recentWindowTokens: 100,
  });
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.includes('superseded a persisted kv-unified presentation receipt')) warnings.push(line);
    else originalWarn(...args);
  };
  try {
    // Opening is not presenting, and neither is a `dryRun` compile: the
    // receipt must survive both untouched. (A preview that goes through a
    // NON-dry-run compile is a presentation as far as the strategy can tell.)
    const inspector = await ContextManager.open({ path: STORE, strategy: stableStrategy() });
    await inspector.compile({ maxTokens: 10_000, reserveForResponse: 0 }, undefined, { dryRun: true });
    inspector.close();
    assert.equal(warnings.length, 0, 'a load or a dry-run compile must not supersede');
    const inspected = strategy();
    const stillThere = await ContextManager.open({ path: STORE, strategy: inspected });
    assert.equal(receipts(inspected).head?.sequence, 1, 'receipt intact after a kv-stable load and dry run');
    stillThere.close();

    // Presenting is: the first kv-stable compile supersedes it, exactly once.
    const viaStable = await ContextManager.open({ path: STORE, strategy: stableStrategy() });
    viaStable.addMessage('user', [{ type: 'text', text: 'presented by kv-stable' }]);
    await viaStable.compile({ maxTokens: 10_000, reserveForResponse: 0 });
    assert.equal(warnings.length, 1, 'first presentation supersedes');
    viaStable.addMessage('user', [{ type: 'text', text: 'presented again by kv-stable' }]);
    await viaStable.compile({ maxTokens: 10_000, reserveForResponse: 0 });
    assert.equal(warnings.length, 1, 'later presentations do not warn again');
    viaStable.close();

    const back = strategy();
    const reopened = await ContextManager.open({ path: STORE, strategy: back });
    assert.equal(receipts(back).head, null, 'switching back starts from an empty receipt chain');
    assert.equal(receipts(back).leaves.size, 0);
    reopened.close();
  } finally {
    console.warn = originalWarn;
  }
});

test('a failed compile by a non-kv-unified strategy keeps the persisted kv-unified receipt (#98 review)', async () => {
  const first = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: first });
  manager.addMessage('user', [{ type: 'text', text: 'presented by kv-unified' }]);
  await manager.compile(
    { maxTokens: 10_000, reserveForResponse: 0 },
    undefined,
    { kvUnifiedImmutablePrefixHash: 'immutable-v1' },
  );
  first.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' });
  const markerCount = (
    first as unknown as { kvUnifiedPendingMarkerUnitIndices: number[] }
  ).kvUnifiedPendingMarkerUnitIndices.length;
  first.reportKvUnifiedAccepted({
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
  assert.equal(receipts(first).head?.sequence, 1);
  manager.close();

  const stable = new AutobiographicalStrategy({
    adaptiveResolution: true,
    foldingStrategy: 'kv-stable',
    headWindowTokens: 0,
    recentWindowTokens: 100,
  });
  const viaStable = await ContextManager.open({ path: STORE, strategy: stable });
  for (let i = 0; i < 4; i++) {
    viaStable.addMessage('user', [{ type: 'text', text: `unsummarized filler ${i} ${'x'.repeat(1200)}` }]);
  }
  await assert.rejects(
    viaStable.compile({ maxTokens: 300, reserveForResponse: 0 }),
    (error: unknown) => error instanceof OverBudgetError,
    'an over-budget compile must fail, not present',
  );
  viaStable.close();

  const back = strategy();
  const reopened = await ContextManager.open({ path: STORE, strategy: back });
  assert.equal(receipts(back).head?.sequence, 1, 'no presentation replaced the receipt, so it survives');
  reopened.close();
});

test('a failed supersede write is retried by the next presentation (#98 review)', async () => {
  const first = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: first });
  manager.addMessage('user', [{ type: 'text', text: 'presented by kv-unified' }]);
  await manager.compile(
    { maxTokens: 10_000, reserveForResponse: 0 },
    undefined,
    { kvUnifiedImmutablePrefixHash: 'immutable-v1' },
  );
  first.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' });
  const markerCount = (
    first as unknown as { kvUnifiedPendingMarkerUnitIndices: number[] }
  ).kvUnifiedPendingMarkerUnitIndices.length;
  first.reportKvUnifiedAccepted({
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
  assert.equal(receipts(first).head?.sequence, 1);
  manager.close();

  const stable = new AutobiographicalStrategy({
    adaptiveResolution: true,
    foldingStrategy: 'kv-stable',
    headWindowTokens: 0,
    recentWindowTokens: 100,
  });
  const viaStable = await ContextManager.open({ path: STORE, strategy: stable });
  const store = (stable as unknown as { store: { setStateJson(id: string, value: unknown): void } }).store;
  const originalSet = store.setStateJson.bind(store);
  let failures = 0;
  store.setStateJson = (id: string, value: unknown) => {
    if (id.endsWith('/kvunified:presentation-receipt') && failures === 0) {
      failures++;
      throw new Error('injected receipt write failure');
    }
    originalSet(id, value);
  };
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    if (!args.map(String).join(' ').includes('superseded a persisted kv-unified presentation receipt')) {
      originalWarn(...args);
    }
  };
  try {
    viaStable.addMessage('user', [{ type: 'text', text: 'presented by kv-stable' }]);
    await assert.rejects(
      viaStable.compile({ maxTokens: 10_000, reserveForResponse: 0 }),
      /injected receipt write failure/,
    );
    // The flag must still be raised: the same instance retries and succeeds.
    await viaStable.compile({ maxTokens: 10_000, reserveForResponse: 0 });
    assert.equal(failures, 1);
  } finally {
    console.warn = originalWarn;
    store.setStateJson = originalSet;
  }
  viaStable.close();

  const back = strategy();
  const reopened = await ContextManager.open({ path: STORE, strategy: back });
  assert.equal(receipts(back).head, null, 'the retried supersede emptied the chain');
  reopened.close();
});

test('kv-unified sends a sharded tail message as one message, which carries the tail marker', async () => {
  const selected = strategy({ targetChunkTokens: 200, recentWindowTokens: 100_000 });
  const manager = await ContextManager.open({ path: STORE, strategy: selected });
  manager.addMessage('user', [{ type: 'text', text: 'first question' }]);
  manager.addMessage('assistant', [{ type: 'text', text: 'paragraph. '.repeat(1000) }]);
  assert.ok(manager.getAllMessages().filter((message) => message.bodyGroupId).length > 1, 'premise: the last message is sharded');
  const { messages } = await manager.compile({ maxTokens: 100_000, reserveForResponse: 0 }, undefined, { kvUnifiedImmutablePrefixHash: 'v1' });
  const sent = messages as Array<{ participant: string; content: ContentBlock[]; cacheBreakpoint?: boolean }>;
  const replies = sent.filter((message) => message.participant === 'assistant');
  assert.equal(replies.length, 1, 'the sharded message is one message');
  const text = replies[0]!.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
  assert.equal(text.match(/paragraph\./g)?.length, 1000, 'holding every shard');
  assert.equal(sent.at(-1), replies[0], 'as the newest message');
  assert.equal(replies[0]!.cacheBreakpoint, true, 'and it carries the tail marker');
  manager.close();
});

test('kv-unified latent demand keeps no ranking between compiles', async () => {
  // A cross-compile ranking cache replayed stale demand after appends and
  // policy changes, shared one slot with the production-budget shadow pick, and
  // survived branch switches. The host passes none.
  const selected = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: selected });
  manager.addMessage('user', [{ type: 'text', text: 'hello' }]);
  await manager.compile({ maxTokens: 10_000, reserveForResponse: 0 });
  const solver = (selected as unknown as { _lastKvUnified: { options: { latentDemand?: Record<string, unknown> } } })._lastKvUnified;
  assert.ok(solver.options.latentDemand, 'the live adapter ranks latent demand');
  // Stateless knobs may be added; a ranking cache needs somewhere to hold state.
  const latent = solver.options.latentDemand;
  assert.ok(!('cache' in latent), 'latent demand must not carry a ranking cache between compiles');
  for (const [key, value] of Object.entries(latent)) {
    assert.ok(value === null || typeof value !== 'object', `latentDemand.${key} holds state across compiles`);
  }
  manager.close();
});

test('a usage report inside the calibration dead band keeps the kv-unified forest derived across compiles', async () => {
  // Summaries matter here: an applied multiplier reprices every recall pair,
  // and a changed recall cost is what makes the forest decline to derive.
  const membrane = {
    complete: async () => ({
      stopReason: 'end_turn',
      content: [{ type: 'text', text: 'summary ' + 'word '.repeat(20) }],
      usage: { inputTokens: 100, outputTokens: 30 },
    }),
  };
  const selected = strategy({ targetChunkTokens: 60, compressionModel: 'mock' });
  const internals = selected as unknown as {
    summaries: unknown[];
    _lastCompileEstimate: number;
    _calibration: number;
    _lastKvUnified: { lastTimings: { forestDerived: boolean } | null } | null;
  };
  const derived = () => internals._lastKvUnified?.lastTimings?.forestDerived;
  const manager = await ContextManager.open({ path: STORE, strategy: selected, membrane: membrane as never });
  let turn = 0;
  const add = () => {
    manager.addMessage(turn % 2 ? 'assistant' : 'user', [{ type: 'text', text: `turn ${turn} ` + 'word '.repeat(30) }]);
    turn++;
  };
  for (let i = 0; i < 12; i++) add();
  const budget = { maxTokens: 10_000, reserveForResponse: 0 };
  await manager.compile(budget);
  for (let i = 0; i < 6 && internals.summaries.length === 0; i++) await manager.tick();
  assert.ok(internals.summaries.length > 0, 'the fixture needs at least one summary');
  // Let production settle, then take two appends: the second derives.
  for (let i = 0; i < 6; i++) await manager.tick();
  await manager.compile(budget);
  add();
  await manager.compile(budget);
  assert.equal(derived(), true, 'control: an append derives the forest from the previous compile');

  // A host reports the real input total once per compile. A 0.5% miss is the
  // normal case; it must not reprice the store and force a full build.
  selected.reportRealInputTokens(internals._lastCompileEstimate * 1.005);
  assert.equal(internals._calibration, 1);
  add();
  await manager.compile(budget);
  assert.equal(derived(), true, 'a sample inside the dead band keeps cross-compile reuse');

  // A sustained 10% miss leaves the band, is applied, and reprices every
  // recall pair: that compile builds in full, as every compile did before.
  let applied = false;
  for (let i = 0; i < 6 && !applied; i++) {
    selected.reportRealInputTokens(internals._lastCompileEstimate * 1.1);
    applied = internals._calibration !== 1;
    add();
    await manager.compile(budget);
  }
  assert.equal(applied, true);
  assert.equal(derived(), false, 'an applied multiplier change is a full build');
  manager.close();
});

test('one live kv-unified compile stamps its own elapsed time on plan-vs-actual, with the solve inside it', async () => {
  const manager = await ContextManager.open({ path: STORE, strategy: strategy() });
  const added = ['time me', 'timing you', 'and again'];
  for (const [i, text] of added.entries()) manager.addMessage(i % 2 ? 'assistant' : 'user', [{ type: 'text', text }]);
  await manager.compile({ maxTokens: 10_000, reserveForResponse: 0 });
  const pva = manager.getRenderStats()!.planVsActual!;
  assert.equal(pva.messages, added.length, 'messages= is the number of stored messages the compile read');
  assert.ok(Number.isInteger(pva.compileMs) && pva.compileMs! >= 0, `compileMs=${pva.compileMs}`);
  assert.ok(Number.isInteger(pva.solveMs) && pva.solveMs! >= 0, `solveMs=${pva.solveMs}`);
  assert.ok(pva.solveMs! <= pva.compileMs!, `solveMs=${pva.solveMs} exceeds compileMs=${pva.compileMs}`);
  manager.close();
});

test('the production shadow pick leaves plan-vs-actual on the live kv-unified solve', async () => {
  const selected = strategy({ productionBudgetTokens: 50 });
  const internals = selected as unknown as {
    buildPicker: (...args: unknown[]) => unknown;
    _lastKvUnified: unknown;
  };
  const built: unknown[] = [];
  const buildPicker = internals.buildPicker.bind(selected);
  internals.buildPicker = (...args) => {
    const picker = buildPicker(...args);
    built.push(internals._lastKvUnified);
    return picker;
  };
  const manager = await ContextManager.open({ path: STORE, strategy: selected });
  manager.addMessage('user', [{ type: 'text', text: 'live and shadow' }]);
  await manager.compile({ maxTokens: 10_000, reserveForResponse: 0 });
  assert.equal(built.length, 2, 'control: the live pick and the shadow pick each built a kv-unified solver');
  assert.notEqual(built[0], built[1]);
  assert.equal(internals._lastKvUnified, built[0], 'the live solver, not the shadow one, backs the stats');
  manager.close();
});

test('ages are banded at 4 steps per doubling unless the recipe policy says otherwise', async () => {
  const stepsOf = async (kvUnified: Record<string, unknown>) => {
    const selected = strategy({ kvUnified });
    const manager = await ContextManager.open({ path: STORE, strategy: selected });
    manager.addMessage('user', [{ type: 'text', text: 'hello' }]);
    await manager.compile({ maxTokens: 10_000, reserveForResponse: 0 });
    const solver = (selected as unknown as { _lastKvUnified: { options: { policy: { ageBandSteps?: number } } } })._lastKvUnified;
    const steps = solver.options.policy.ageBandSteps;
    manager.close();
    rmSync(STORE, { recursive: true, force: true });
    return steps;
  };
  assert.equal(await stepsOf({ ...KV_UNIFIED }), 4);
  assert.equal(await stepsOf({ ...KV_UNIFIED, policy: { ...(KV_UNIFIED as { policy: object }).policy, ageBandSteps: 0 } }), 0);
  // A caller forwarding an optional setting leaves the key present and undefined.
  assert.equal(await stepsOf({ ...KV_UNIFIED, policy: { ...(KV_UNIFIED as { policy: object }).policy, ageBandSteps: undefined } }), 4);
});

test('the hysteresis certificate is on unless the recipe says false', async () => {
  // A kvUnified block without the key certifies the carried layout on an
  // append; the same block with `hysteresisCertificate: false` runs the full
  // solver, which leaves no certificate on the result.
  const certified = async (kvUnified: Record<string, unknown>) => {
    const selected = strategy({ kvUnified });
    const internals = selected as unknown as {
      _lastKvUnified: { lastResult: { certificate?: unknown } | null; lastTimings: { certificateMs: number } | null } | null;
    };
    const manager = await ContextManager.open({ path: STORE, strategy: selected });
    const budget = { maxTokens: 10_000, reserveForResponse: 0 };
    const prefix = { kvUnifiedImmutablePrefixHash: 'immutable-v1' };
    for (let i = 0; i < 12; i++) manager.addMessage(i % 2 ? 'assistant' : 'user', [{ type: 'text', text: `turn ${i} ` + 'word '.repeat(30) }]);
    await manager.compile(budget, undefined, prefix);
    assert.equal(internals._lastKvUnified?.lastResult?.certificate, undefined, 'a blank-slate solve is never certified');
    // The carried layout is the last ACCEPTED presentation, so accept this one.
    selected.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' });
    const markerCount = (selected as unknown as { kvUnifiedPendingMarkerUnitIndices: number[] }).kvUnifiedPendingMarkerUnitIndices.length;
    selected.reportKvUnifiedAccepted({
      submissionId: 's1',
      acceptedAt: 1,
      wireReceipt: {
        requestHash: 'wire1',
        markers: Array.from({ length: markerCount }, (_, ordinal) => ({ ordinal, prefixHash: `prefix-${ordinal}`, estimatedOffset: ordinal + 1 })),
      },
    });
    manager.addMessage('user', [{ type: 'text', text: 'turn 12 ' + 'word '.repeat(30) }]);
    await manager.compile(budget, undefined, prefix);
    const result = {
      certificate: internals._lastKvUnified?.lastResult?.certificate !== undefined,
      certificateMs: internals._lastKvUnified?.lastTimings?.certificateMs ?? 0,
    };
    manager.close();
    rmSync(STORE, { recursive: true, force: true });
    return result;
  };
  // Epsilon 0 can never be proven: the bound subtracts a roundoff allowance.
  const byDefault = await certified({ ...KV_UNIFIED, adoptEpsilon: 50 });
  assert.equal(byDefault.certificate, true, 'no key: the append is certified');
  assert.ok(byDefault.certificateMs > 0, 'no key: the certificate ran');
  const off = await certified({ ...KV_UNIFIED, adoptEpsilon: 50, hysteresisCertificate: false });
  assert.equal(off.certificate, false, 'false: the full solver decides');
  assert.equal(off.certificateMs, 0, 'false: the certificate never ran');
});

test('the plan-vs-actual line keeps its old prefix, and marks dry runs', async () => {
  const manager = await ContextManager.open({ path: STORE, strategy: strategy() });
  manager.addMessage('user', [{ type: 'text', text: 'live then dry' }]);
  const budget = { maxTokens: 10_000, reserveForResponse: 0 };
  const lines: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].startsWith('[plan-vs-actual]')) lines.push(args[0]);
    else error(...args);
  };
  try {
    await manager.compile(budget);
    assert.equal(manager.getRenderStats()!.planVsActual!.dryRun, undefined, 'a live compile is not marked');
    await manager.compile(budget, undefined, { dryRun: true });
  } finally {
    console.error = error;
  }
  const shape = /^\[plan-vs-actual\] planned=\d+ actual=\d+ delta=[+-]\d+ \([+-]\d+\.\d%\) budgetMet=\w+ exhausted=\w+ moves=\d+ solver=kv-unified messages=1 compileMs=\d+ solveMs=\d+/;
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.match(lines[0], shape);
  assert.doesNotMatch(lines[0], /dryRun/);
  assert.match(lines[1], shape);
  // Its namespace follows its fields (#239).
  assert.match(lines[1], / dryRun=true ns=default$/);
  manager.close();
});

test('messages= counts the strategy view under a strategy with its own chunker', async () => {
  // KnowledgeStrategy replaces the base chunker; the count must not depend on it.
  const manager = await ContextManager.open({
    path: STORE,
    strategy: new KnowledgeStrategy({ adaptiveResolution: true, headWindowTokens: 0, recentWindowTokens: 100 }),
  });
  for (const text of ['one', 'two', 'three']) manager.addMessage('user', [{ type: 'text', text }]);
  await manager.compile({ maxTokens: 10_000, reserveForResponse: 0 });
  assert.equal(manager.getRenderStats()!.planVsActual!.messages, 3);
  manager.close();
});

/** The [plan-vs-actual] lines logged while `fn` runs, read through a stand-in
 *  console: the line goes to console.error, or to console.warn with an overrun
 *  note when the emitter overruns the plan. Lines opening with a tag in
 *  `quiet` are dropped; everything else goes to the real console. */
async function planVsActualLines(fn: () => Promise<void>, quiet: string[] = []): Promise<string[]> {
  const lines: string[] = [];
  const { error, warn } = console;
  const capture = (pass: (...args: unknown[]) => void) => (...args: unknown[]) => {
    const first = args[0];
    if (typeof first === 'string' && first.startsWith('[plan-vs-actual]')) lines.push(first);
    else if (!(typeof first === 'string' && quiet.some((tag) => first.startsWith(tag)))) pass(...args);
  };
  console.error = capture(error);
  console.warn = capture(warn);
  try {
    await fn();
  } finally {
    console.error = error;
    console.warn = warn;
  }
  return lines;
}

/** The fields every [plan-vs-actual] line opens with, through `moves=`. */
const PVA_OPENING =
  String.raw`^\[plan-vs-actual\] planned=\d+ actual=\d+ delta=[+-]\d+ \([+-]\d+\.\d%\) budgetMet=(true|false) exhausted=(true|false)` +
  String.raw` moves=\d+`;
/**
 * The note that ends the line's message when the emitter overruns the plan, then the namespace
 * the line names, which follows its fields and the note (#239).
 */
const PVA_OVERRUN = String.raw`( \u2014 emitter overran the plan; .*)? ns=default$`;
// The floor beside the hard budget, and the queued relief (#415).
const PVA_FLOOR = String.raw` floor=\d+ hardBudget=\d+ queuedRelief=\d+`;

test('a kv-stable compile after a preview that solved with kv-unified logs no solveMs', async () => {
  // buildPicker's kv-stable branch leaves _lastKvUnified as the preview's pick
  // set it, so only the plan's solver keeps those timings off the live line.
  const lines = await planVsActualLines(async () => {
    const manager = await ContextManager.open({ path: STORE, strategy: strategy({ foldingStrategy: 'kv-stable' }) });
    for (const [i, text] of ['one', 'two', 'three'].entries()) manager.addMessage(i % 2 ? 'assistant' : 'user', [{ type: 'text', text }]);
    const budget = { maxTokens: 10_000, reserveForResponse: 0 };
    assert.ok(manager.previewContext(budget, { foldingStrategy: 'kv-unified' }), 'premise: the preview ran');
    await manager.compile(budget);
    manager.close();
  }, ['[picker-config-drift]']);
  assert.equal(lines.length, 2, `one line for each compile: ${JSON.stringify(lines)}`);
  assert.match(lines[0]!, new RegExp(PVA_OPENING + String.raw` solver=kv-unified messages=3 compileMs=\d+ solveMs=\d+` + PVA_FLOOR + ' dryRun=true' + PVA_OVERRUN),
    'premise: the preview solved with kv-unified');
  assert.match(lines[1]!, new RegExp(PVA_OPENING + String.raw` solver=kv-stable messages=3 compileMs=\d+` + PVA_FLOOR + PVA_OVERRUN), 'the live kv-stable compile');
});

test('compileMs spans the select from its start, chunk rebuild included, and no more than the compile call', async () => {
  const selected = strategy();
  // A chunk rebuild that takes at least 30 ms: select() runs it before it plans.
  const internals = selected as unknown as { rebuildChunks: (store: unknown) => void };
  const rebuild = internals.rebuildChunks.bind(selected);
  internals.rebuildChunks = (store) => {
    const until = performance.now() + 30;
    while (performance.now() < until) { /* the rebuild's own time */ }
    rebuild(store);
  };
  const manager = await ContextManager.open({ path: STORE, strategy: selected });
  manager.addMessage('user', [{ type: 'text', text: 'slow to chunk' }]);
  const started = performance.now();
  await manager.compile({ maxTokens: 10_000, reserveForResponse: 0 });
  const elapsed = performance.now() - started;
  const { compileMs } = manager.getRenderStats()!.planVsActual!;
  assert.ok(compileMs! >= 30, `compileMs=${compileMs} leaves out the chunk rebuild`);
  assert.ok(compileMs! <= Math.ceil(elapsed), `compileMs=${compileMs} is longer than the compile call, ${elapsed.toFixed(1)} ms`);
  manager.close();
});

test('a preview marks its plan-vs-actual line and its own stats dryRun, and a dry pass leaves the live stats as the live compile left them', async () => {
  let preview: ReturnType<ContextManager['previewContext']> = null;
  const lines = await planVsActualLines(async () => {
    const manager = await ContextManager.open({ path: STORE, strategy: strategy() });
    for (const [i, text] of ['one', 'two', 'three'].entries()) manager.addMessage(i % 2 ? 'assistant' : 'user', [{ type: 'text', text }]);
    const budget = { maxTokens: 10_000, reserveForResponse: 0 };
    await manager.compile(budget);
    await manager.compile(budget, undefined, { dryRun: true });
    preview = manager.previewContext(budget, undefined, { render: true });
    assert.equal(manager.getRenderStats()!.planVsActual!.dryRun, undefined, 'getRenderStats still describes the live compile');
    manager.close();
  });
  assert.equal(preview!.stats?.planVsActual?.dryRun, true, "the preview's own stats are marked");
  assert.equal(lines.length, 3, `one line for each compile: ${JSON.stringify(lines)}`);
  assert.match(lines[2]!, new RegExp(PVA_OPENING + String.raw` solver=kv-unified messages=3 compileMs=\d+ solveMs=\d+` + PVA_FLOOR + ' dryRun=true' + PVA_OVERRUN),
    "the preview's line");
});

test('messages= counts the strategy view: auxiliary slots merged in, after the view filter', async () => {
  const shown = (message: StoredMessage) => !message.content.some((block) => block.type === 'text' && block.text.includes('hidden'));
  const main = await ContextManager.open({ path: STORE, strategy: new PassthroughStrategy() });
  const reader = await ContextManager.open({
    store: main.getStore(),
    namespace: 'plan-vs-actual/reader',
    isolate: true,
    strategy: strategy(),
    auxiliaryMessageViews: [{}],
    viewFilter: shown,
  });
  for (const text of ['main one', 'main two', 'main hidden']) main.addMessage('user', [{ type: 'text', text }]);
  for (const text of ['reader one', 'reader hidden']) reader.addMessage('user', [{ type: 'text', text }]);
  await reader.compile({ maxTokens: 10_000, reserveForResponse: 0 });
  // Five stored across the two slots, two of them hidden. Unfiltered the view
  // would hold five, and without the merge two, or one once filtered.
  assert.equal(reader.getRenderStats()!.planVsActual!.messages, 3);
  reader.close();
  main.close();
});

test('a quarantined merge is blocked for latent demand by its source-set key', async () => {
  const selected = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: selected });
  manager.addMessage('user', [{ type: 'text', text: 'hello' }]);
  const sourceIds = ['L1-a', 'L1-b'];
  const key = createHash('sha256').update(JSON.stringify(sourceIds), 'utf8').digest('hex');
  manager.getStore().setStateJson('default/autobio:merge-quarantine', [
    { key, level: 2, sourceIds, attempts: 3, lastOutcome: 'refusal', quarantinedAt: 1 },
  ]);
  await manager.compile({ maxTokens: 10_000, reserveForResponse: 0 });
  const solver = (selected as unknown as {
    _lastKvUnified: { options: { latentDemand?: { blocked?: (sourceIds: readonly string[]) => boolean } } };
  })._lastKvUnified;
  const blocked = solver.options.latentDemand?.blocked;
  assert.ok(blocked, 'the recipe-built solver carries the predicate');
  assert.equal(blocked(sourceIds), true, 'the quarantined source set, in order');
  assert.equal(blocked(['L1-a', 'L1-c']), false);
  manager.close();
});

test('latent demand is joint unless the recipe says individual', async () => {
  const modeOf = async (kvUnified: Record<string, unknown>) => {
    const selected = strategy({ kvUnified });
    const manager = await ContextManager.open({ path: STORE, strategy: selected });
    manager.addMessage('user', [{ type: 'text', text: 'hello' }]);
    await manager.compile({ maxTokens: 10_000, reserveForResponse: 0 });
    const solver = (selected as unknown as { _lastKvUnified: { options: { latentDemand?: { mode?: string } } } })._lastKvUnified;
    const mode = solver.options.latentDemand?.mode;
    manager.close();
    rmSync(STORE, { recursive: true, force: true });
    return mode;
  };
  assert.equal(await modeOf({ ...KV_UNIFIED }), 'joint');
  assert.equal(await modeOf({ ...KV_UNIFIED, latentDemandMode: 'individual' }), 'individual');
});

test('a dry select logs no continuity-relaxation line, and a committing compile logs each', async () => {
  const lines: string[] = [];
  const { error, warn } = console;
  const capture = (level: string, pass: (...args: unknown[]) => void) => (...args: unknown[]) => {
    const first = args[0];
    if (typeof first === 'string' && first.startsWith('[kv-continuity-relaxation]')) lines.push(`${level} ${first}`);
    else pass(...args);
  };
  console.error = capture('error', error);
  console.warn = capture('warn', warn);
  const manager = await ContextManager.open({ path: STORE, strategy: strategy() });
  try {
    for (const [i, text] of ['one', 'two', 'three'].entries()) manager.addMessage(i % 2 ? 'assistant' : 'user', [{ type: 'text', text }]);
    const budget = { maxTokens: 10_000, reserveForResponse: 0 };
    const valid = { kvUnifiedContinuityRelaxation: { reason: 'infrastructure' as const, multiplier: 0.5, expiresAt: Date.now() + 60_000 } };
    const expired = { kvUnifiedContinuityRelaxation: { reason: 'infrastructure' as const, multiplier: 0.5, expiresAt: Date.now() - 1 } };
    assert.ok(manager.previewContext(budget, undefined, valid), 'premise: the preview ran');
    manager.previewContext(budget, undefined, expired);
    await manager.compile(budget, undefined, { ...valid, dryRun: true });
    await manager.compile(budget, undefined, { ...expired, dryRun: true });
    assert.deepEqual(lines, [], 'neither a preview nor a dryRun compile logs a line');
    await manager.compile(budget, undefined, valid);
    await manager.compile(budget, undefined, expired);
    assert.equal(lines.length, 2, `one line for each committing compile: ${JSON.stringify(lines)}`);
    assert.match(lines[0]!, /^error \[kv-continuity-relaxation\] reason=infrastructure multiplier=0\.5 expiresAt=/);
    assert.match(lines[1]!, /^warn \[kv-continuity-relaxation\] invalid or expired input; continuity remains at 1 ns=default$/);
  } finally {
    manager.close();
    console.error = error;
    console.warn = warn;
  }
});

const BUDGET = { maxTokens: 10_000, reserveForResponse: 0 };
const PREFIX = { kvUnifiedImmutablePrefixHash: 'immutable-v1' };
const NO_DRAFT = /No kv-unified presentation draft is available for submission/;

function receiptStore(selected: AutobiographicalStrategy): { get(): unknown; set(value: unknown): void } {
  const inner = selected as unknown as {
    store: { getStateJson(id: string): unknown; setStateJson(id: string, value: unknown): void };
    kvUnifiedReceiptStateId: string;
  };
  return {
    get: () => inner.store.getStateJson(inner.kvUnifiedReceiptStateId),
    set: (value) => inner.store.setStateJson(inner.kvUnifiedReceiptStateId, value),
  };
}

async function acceptedStore(): Promise<{ write(value: unknown): void; written(): unknown }> {
  const first = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: first });
  manager.addMessage('user', [{ type: 'text', text: 'hello continuity' }]);
  await manager.compile(BUDGET, undefined, PREFIX);
  first.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' });
  first.reportKvUnifiedAccepted({ submissionId: 's1', acceptedAt: 1, wireReceipt: wireReceiptFor('wire1', pendingOf(first).markers) });
  assert.equal(receipts(first).head?.sequence, 1, 'premise: the presentation was accepted');
  const state = receiptStore(first);
  return {
    written: () => state.get(),
    write: (value) => {
      state.set(value);
      manager.close();
    },
  };
}

test('a submission with an empty id is refused', async () => {
  const selected = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: selected });
  manager.addMessage('user', [{ type: 'text', text: 'hello continuity' }]);
  await manager.compile(BUDGET, undefined, PREFIX);
  assert.throws(
    () => selected.beginKvUnifiedSubmission({ submissionId: '', requestHash: 'wire1', layoutHash: 'layout1' }),
    /submissionId must be non-empty/,
  );
  manager.close();
});

test("a draft compiled on one branch can't be submitted after the strategy is initialized for another", async () => {
  const selected = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: selected });
  manager.addMessage('user', [{ type: 'text', text: 'hello continuity' }]);
  await manager.compile(BUDGET, undefined, PREFIX);
  assert.ok((selected as unknown as { kvUnifiedDraft: unknown }).kvUnifiedDraft, 'premise: the compile left a draft');
  await manager.fork('side');
  assert.throws(() => selected.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' }), NO_DRAFT);
  manager.close();
});

test('a presentation compiled with no immutable prefix hash keeps no cache reference when accepted', async () => {
  const selected = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: selected });
  manager.addMessage('user', [{ type: 'text', text: 'hello continuity' }]);
  await manager.compile(BUDGET, undefined, PREFIX);
  selected.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' });
  selected.reportKvUnifiedAccepted({ submissionId: 's1', acceptedAt: 1, wireReceipt: wireReceiptFor('wire1', pendingOf(selected).markers) });
  assert.notEqual(receipts(selected).cache, null, 'premise: a presentation compiled with the prefix hash keeps a cache reference');
  manager.addMessage('assistant', [{ type: 'text', text: 'and again' }]);
  await manager.compile(BUDGET);
  selected.beginKvUnifiedSubmission({ submissionId: 's2', requestHash: 'wire2', layoutHash: 'layout2' });
  selected.reportKvUnifiedAccepted({ submissionId: 's2', acceptedAt: 2, wireReceipt: wireReceiptFor('wire2', pendingOf(selected).markers) });
  assert.equal(receipts(selected).head?.sequence, 2, 'premise: the presentation was accepted');
  assert.equal(receipts(selected).cache, null);
  manager.close();
});

test('kv-unified with no kvUnified configuration is refused by name', async () => {
  const unconfigured = new AutobiographicalStrategy({
    adaptiveResolution: true, foldingStrategy: 'kv-unified', headWindowTokens: 0, recentWindowTokens: 100,
  });
  const manager = await ContextManager.open({ path: STORE, strategy: unconfigured });
  manager.addMessage('user', [{ type: 'text', text: 'fail closed' }]);
  await assert.rejects(manager.compile(BUDGET), /requires a complete kvUnified configuration; live defaults are forbidden/);
  manager.close();
});

test('a persisted receipt in the current format whose head has no string layout hash is refused when the store opens', async () => {
  const stored = await acceptedStore();
  const state = stored.written() as { head: Record<string, unknown> };
  assert.equal(typeof state.head.layoutHash, 'string', 'premise: the head as written names its layout hash');
  stored.write({ ...state, head: { ...state.head, layoutHash: 42 } });
  await assert.rejects(ContextManager.open({ path: STORE, strategy: strategy() }), /malformed head receipt/);
});

test('a persisted receipt state that is not an object opens as an empty chain', async () => {
  for (const value of ['not a receipt', 7]) {
    const first = strategy();
    const manager = await ContextManager.open({ path: STORE, strategy: first });
    receiptStore(first).set(value);
    manager.close();
    const second = strategy();
    const reopened = await ContextManager.open({ path: STORE, strategy: second });
    assert.deepEqual(receiptStore(second).get(), value, `premise: the reopened store holds ${JSON.stringify(value)}`);
    assert.deepEqual(receipts(second).snapshot(), receipts(strategy()).snapshot(), `${JSON.stringify(value)} opens as a new chain`);
    reopened.close();
    rmSync(STORE, { recursive: true, force: true });
  }
});

async function latentDemandOf(overrides: Record<string, unknown> = {}): Promise<{ mergeThreshold?: number; fallbackRecallTokens?: number; maxCandidates?: number }> {
  const selected = strategy(overrides);
  const manager = await ContextManager.open({ path: STORE, strategy: selected });
  manager.addMessage('user', [{ type: 'text', text: 'hello' }]);
  await manager.compile(BUDGET);
  const solver = (selected as unknown as { _lastKvUnified: { options: { latentDemand?: Record<string, number> } } })._lastKvUnified;
  manager.close();
  rmSync(STORE, { recursive: true, force: true });
  return solver.options.latentDemand ?? {};
}

test("latent demand's settings the recipe leaves unset: merge threshold 6, fallback recall cost the summary target plus 20, and 16 candidates", async () => {
  const defaults = await latentDemandOf();
  assert.equal(defaults.mergeThreshold, 6);
  assert.equal(defaults.fallbackRecallTokens, 2_020);
  assert.equal(defaults.maxCandidates, 16);
  const flat = await latentDemandOf({ hierarchical: false });
  assert.equal(flat.mergeThreshold, 6);
  assert.equal(flat.fallbackRecallTokens, 2_020);
  assert.equal((await latentDemandOf({ summaryTargetTokens: 1_000 })).fallbackRecallTokens, 1_020);
});

test("each leaf's presentation count since it last changed survives the receipt being written and read back", async () => {
  const selected = strategy();
  const manager = await ContextManager.open({ path: STORE, strategy: selected });
  const say = (n: number) => {
    for (let i = 0; i < n; i++) manager.addMessage(i % 2 ? 'assistant' : 'user', [{ type: 'text', text: `turn ${i} ${'words '.repeat(40)}` }]);
  };
  const present = async (id: string) => {
    await manager.compile(BUDGET, undefined, PREFIX);
    selected.beginKvUnifiedSubmission({ submissionId: id, requestHash: `wire-${id}`, layoutHash: `layout-${id}` });
    selected.reportKvUnifiedAccepted({ submissionId: id, acceptedAt: 1, wireReceipt: wireReceiptFor(`wire-${id}`, pendingOf(selected).markers) });
  };
  say(6);
  await present('s1');
  say(6);
  await present('s2');
  const handed = async (using: AutobiographicalStrategy, compiling: ContextManager) => {
    await compiling.compile(BUDGET, undefined, PREFIX);
    const { presentation } = (using as unknown as { _lastKvUnified: { options: { presentation: { currentSeq: number; leaves: ReadonlyMap<string, unknown> } } } })._lastKvUnified.options;
    return { currentSeq: presentation.currentSeq, leaves: new Map(presentation.leaves) };
  };
  const before = await handed(selected, manager);
  assert.equal(before.currentSeq, 2, 'two accepted presentations advance the sequence the solver is handed');
  assert.ok(new Set([...before.leaves.values()].map((leaf) => (leaf as { lastChangedSeq: number }).lastChangedSeq)).size > 1,
    'premise: leaves changed at different presentations');
  manager.close();
  const second = strategy();
  const reopened = await ContextManager.open({ path: STORE, strategy: second });
  assert.deepEqual(await handed(second, reopened), before);
  reopened.close();
});

class PressureStrategy extends AutobiographicalStrategy {
  seedL1(id: string, leaf: string | string[], parentId?: string, responseContent?: ContentBlock[]): void {
    const ids = typeof leaf === 'string' ? [leaf] : leaf;
    this.pushSummary({
      id, level: 1, content: 'memory '.repeat(70), tokens: 70, sourceLevel: 0,
      sourceIds: ids, sourceRange: { first: ids[0]!, last: ids.at(-1)! }, created: 0, parentId, responseContent,
    });
  }

  seedWall(first: string | string[], last: string, carrier?: ContentBlock[], name = 'wall'): void {
    const id = `L2-${name}`;
    const children = [`L1-${name}-a`, `L1-${name}-b`];
    this.seedL1(children[0]!, first, id, carrier);
    this.seedL1(children[1]!, last, id);
    this.pushSummary({
      id, level: 2, content: 'short older memory', tokens: 5, sourceLevel: 1,
      sourceIds: children, sourceRange: { first: typeof first === 'string' ? first : first[0]!, last }, created: 0,
    });
  }

  queueFixtureL3(left = 'L2-left', right = 'L2-right'): void {
    this.enqueueMerge({ level: 3, sourceIds: [left, right] });
  }

  offer(level: number, ...sourceIds: string[]): void {
    this.enqueueMerge({ level, sourceIds });
  }

  offerExact(level: number, sourceIds: string[], first: string, last: string): void {
    this.handleProducedOps([{ level, sourceIds, range: { firstChunkId: first, lastChunkId: last } }]);
  }

  offerRange(level: number, first: string, last: string): void {
    this.handleProducedOps([{ level, range: { firstChunkId: first, lastChunkId: last } }]);
  }

  pickAtThreshold(threshold: number): void {
    this.config.mergeThreshold = threshold;
    this.checkMergeThreshold();
  }

  sweepFixtureQuarantine(): void {
    this.sweepPaidOffMergeQuarantine();
  }

  heldFixtureSources(): Set<string> {
    return this.mergeHeldSourceIds();
  }

  prepareHook?: () => void;
  protected override prepareCompressionRequest(request: NormalizedRequest) {
    this.prepareHook?.();
    return super.prepareCompressionRequest(request);
  }

  queued() {
    return this.mergeQueue.map(({ level, sourceIds }) => ({ level, sourceIds: [...sourceIds] }));
  }

  liveQueue() {
    return structuredClone(this.mergeQueue);
  }

  persistedQueue(): unknown {
    return this.store!.getStateJson(this.mergeQueueStateId);
  }

  writeFixtureQueue(queue: unknown): void {
    this.store!.setStateJson(this.mergeQueueStateId, queue);
  }

  persistedQuarantine(): unknown {
    return this.store!.getStateJson(this.mergeQuarantineStateId);
  }

  writeFixtureQuarantine(records: unknown): void {
    this.store!.setStateJson(this.mergeQuarantineStateId, records);
  }

  editFixtureSummary(id: string, patch: Partial<SummaryEntry>, durableOnly = false): void {
    const saved = this.store!.getStateJson(this.summariesStateId) as SummaryEntry[];
    this.store!.setStateJson(this.summariesStateId, saved.map(s => s.id === id ? { ...s, ...patch } : s));
    if (!durableOnly) this.summaries = this.summaries.map(s => s.id === id ? { ...s, ...patch } : s);
  }

  persistedSummaries(): unknown {
    return this.store!.getStateJson(this.summariesStateId);
  }
}

// The boxed pair is the last L1 run, bracketed by the start of the listing
// and a higher root. Resident threshold production waits for six; nominal
// pressure's existing remainder grammar can already take this exact pair.
for (const shape of ['adjacent', 'disconnected', 'held', 'boxed', 'boxed-disconnected'] as const) {
  test(`nominal budget pressure: ${shape} L1 sources at the compile-to-queue boundary`, async (t) => {
    const selected = new PressureStrategy({
      adaptiveResolution: true, foldingStrategy: 'kv-unified', kvUnified: KV_UNIFIED,
      hierarchical: true, speculativeProduction: false, autoTickOnNewMessage: false,
      headWindowTokens: 0, recentWindowTokens: 35, mergeThreshold: 6, summaryTargetTokens: 20,
      compressionModel: 'mock', overBudgetGraceRatio: 0.1,
      ...(shape === 'held' ? { mergeHoldSummaryIds: ['L1-a'] } : {}),
    });
    let calls = 0;
    const membrane = {
      complete: async () => {
        calls++;
        return {
          stopReason: 'end_turn',
          content: [{ type: 'text', text: 'synthetic consolidated memory' }],
          usage: { inputTokens: 100, outputTokens: 8 },
        };
      },
    };
    const dir = mkdtempSync('./test-kv-pressure-');
    const manager = await ContextManager.open({ path: `${dir}/store`, strategy: selected, membrane: membrane as never });
    t.after(() => {
      manager.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const add = (name: string) => manager.addMessage('user', [{ type: 'text', text: name + ' raw '.repeat(500) }]);
    const boxed = shape === 'boxed' || shape === 'boxed-disconnected';
    const first = boxed ? manager.addMessage('assistant', [
      { type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' },
      { type: 'text', text: 'first' + ' raw '.repeat(500) },
    ]) : add('first');
    const gap = shape === 'disconnected' || shape === 'boxed-disconnected' ? add('protected gap') : null;
    const last = add('last');
    const wall = boxed ? [add('wall first'), add('wall last')] as const : null;
    manager.addMessage('user', [{ type: 'text', text: 'current turn' }]);
    if (wall) selected.seedWall(...wall);
    selected.seedL1('L1-a', first);
    selected.seedL1('L1-b', last);
    if (gap) manager.pinRange(gap, gap);
    const raw = structuredClone(manager.getAllMessages());
    const eligible = shape === 'adjacent' || shape === 'boxed';
    const budget = (maxTokens: number) => ({ maxTokens, reserveForResponse: 0 });
    if (boxed) {
      const roomy = budget(10_000);
      const feasible = manager.previewContext(roomy);
      assert.ok(feasible?.fits && !feasible.exhausted);
      assert.equal(feasible.producedCount, 0);
      await manager.compile(roomy);
      assert.deepEqual(selected.queued(), [], 'ordinary compile does not request the underfull group');
    }
    const probe = manager.previewContext(budget(gap ? 600 : 100));
    assert.ok(probe?.exhausted && !probe.fits, JSON.stringify(probe));
    assert.equal(probe.producedCount, eligible ? 1 : 0);
    if (gap) assert.equal(probe.resolutions[gap], 0);
    if (wall) for (const leaf of wall) {
      assert.equal(probe.resolutions[leaf], 2, 'the higher wall is a real selectable summary');
    }
    assert.deepEqual(probe.clearedBy, []);
    assert.deepEqual(selected.queued(), []);
    const before = selected.persistedQueue();

    // Begin in the grace band, where selection can succeed without a new
    // summary. Demand must still be handed to the real queue.
    const grace = budget(Math.ceil(probe.finalTokens / 1.05));
    const preview = manager.previewContext(grace);
    assert.ok(preview?.exhausted && preview.fits, JSON.stringify(preview));
    assert.deepEqual(selected.persistedQueue(), before, 'preview does not persist demand');
    assert.deepEqual(selected.queued(), [], 'preview does not enqueue demand');
    await manager.compile(grace);
    const expected = eligible ? [{ level: 2, sourceIds: ['L1-a', 'L1-b'] }] : [];
    assert.deepEqual(selected.queued(), expected);
    if (expected.length) assert.deepEqual(selected.persistedQueue(), expected);
    await manager.compile(grace);
    assert.deepEqual(selected.queued(), expected, 'fixed budget does not duplicate pending work');

    // Descend below grace: a request can advertise real background work but
    // must not make the rejected current layout admissible.
    const descent = budget(Math.floor(probe.finalTokens * 0.9));
    await assert.rejects(manager.compile(descent), (error: unknown) => {
      assert.ok(error instanceof OverBudgetError);
      assert.equal(error.diagnostics?.pickerExhausted, true);
      assert.deepEqual(error.clearedBy, expected.length ? ['compression'] : []);
      return true;
    });
    assert.deepEqual(selected.queued(), expected);
    assert.equal(calls, 0, 'compile/preview never run the merge');
    if (expected.length) {
      await manager.tick();
      assert.equal(calls, 1);
      assert.deepEqual(selected.queued(), []);
      assert.deepEqual(selected.persistedQueue(), [], 'landing clears persistent intent');
      const fresh = manager.previewContext(descent);
      assert.ok(fresh?.fits && !fresh.exhausted, JSON.stringify(fresh));
      assert.ok(fresh.finalTokens < probe.finalTokens, 'fresh plan is smaller after landing');
      assert.equal(fresh.resolutions[first], 2);
      assert.equal(fresh.resolutions[last], 2);
      await manager.compile(descent);
      assert.equal(calls, 1, 'explicit later compile can use the landed merge without replay');
    }
    assert.deepEqual(manager.getAllMessages(), raw, 'raw rows and any signed thinking remain unchanged');
  });
}

const pressureBudget = (maxTokens: number) => ({ maxTokens, reserveForResponse: 0 });
const exactPair = [{ level: 2, sourceIds: ['L1-a', 'L1-b'] }];
const acceptedMerge = {
  stopReason: 'end_turn',
  content: [{ type: 'text', text: 'synthetic consolidated memory' }],
  usage: { inputTokens: 100, outputTokens: 8 },
};

async function pressureRunFixture(t: TestContext, options: { gap?: boolean; pressureMergeMaxCandidates?: number } = {}) {
  const dir = mkdtempSync('./test-kv-pressure-');
  const kvUnified = {
    ...KV_UNIFIED,
    preserveGapBearingSummaries: options.gap ?? false,
    pressureMergeMaxCandidates: options.pressureMergeMaxCandidates,
  };
  const selected = new PressureStrategy({
    adaptiveResolution: true, foldingStrategy: 'kv-unified', kvUnified,
    hierarchical: true, speculativeProduction: false, autoTickOnNewMessage: false,
    headWindowTokens: 0, recentWindowTokens: 35, mergeThreshold: 3, summaryTargetTokens: 20,
    compressionModel: 'mock', overBudgetGraceRatio: 0.1,
  });
  const manager = await ContextManager.open({
    path: `${dir}/store`, strategy: selected, membrane: { complete: async () => acceptedMerge } as never,
  });
  t.after(() => { manager.close(); rmSync(dir, { recursive: true, force: true }); });
  const add = (name: string) => manager.addMessage('user', [{ type: 'text', text: name + ' raw '.repeat(500) }]);
  const rows: string[] = [];
  for (let i = 0; i < 9; i++) {
    const row = add(`row ${i}`);
    rows.push(row);
    if (i === 2 && options.gap) {
      add('unowned gap');
      selected.seedL1('L1-2', [row, add('second leaf')]);
    } else {
      selected.seedL1(`L1-${i}`, row);
    }
  }
  manager.addMessage('user', [{ type: 'text', text: 'current turn' }]);
  assert.deepEqual(selected.queued(), []);
  const graceBudget = () => {
    const probe = manager.previewContext(pressureBudget(100));
    assert.ok(probe?.exhausted && !probe.fits, JSON.stringify(probe));
    return pressureBudget(Math.ceil(probe.finalTokens / 1.05));
  };
  return { manager, selected, rows, graceBudget };
}

for (const path of ['threshold', 'pressure', 'range'] as const) {
  test(`${path} regroups healthy neighbours of a source with unprovable live leaves`, async t => {
    const fx = await pressureRunFixture(t, { gap: true });
    const warn = t.mock.method(console, 'warn');
    const left = ['L1-0', 'L1-1'];
    const right = [['L1-3', 'L1-4', 'L1-5'], ['L1-6', 'L1-7', 'L1-8']];
    if (path === 'pressure') {
      await fx.manager.compile(fx.graceBudget());
      const offered = fx.selected.queued().map(q => q.sourceIds);
      assert.deepEqual(offered.sort(), [left, ...right]);
    } else {
      // Refresh listing geometry, not the queue.
      fx.selected.auditStoreTopology(visibleRows(fx.manager));
      if (path === 'threshold') fx.selected.pickAtThreshold(3);
      else fx.selected.offerRange(2, fx.rows[0]!, fx.rows[1]!);
      assert.deepEqual(fx.selected.queued().map(q => q.sourceIds), [left]);
    }
    assert.equal(warn.mock.calls.filter(({ arguments: args }) =>
      String(args[0]).includes('L1-2: lineage_unverifiable')).length, 1, 'excluded root is named once');

    // Pressure can rank both right-hand groups first, and the lane can
    // inspect leftover raw work before dispatching its next merge.
    for (let i = 0; i < 6 && !fx.selected.getSummary('L1-0')?.mergedInto; i++) await fx.manager.tick();
    const parent = fx.selected.getSummary('L1-0')?.mergedInto;
    assert.ok(parent, 'healthy neighbours actually consolidate');
    assert.equal(fx.selected.getSummary('L1-1')?.mergedInto, parent);
    assert.deepEqual(fx.selected.getSummary(parent)?.sourceIds, left);
    assert.equal(fx.selected.getSummary('L1-2')?.mergedInto, undefined);
  });
}

test('one pressure compile shares the archive across new offers and skips it for queued groups', async t => {
  const fx = await pressureRunFixture(t);
  const grace = fx.graceBudget();
  const store = fx.manager.getStore();
  const get = t.mock.method(store, 'getStateJson');
  const archiveReads = () => get.mock.calls.filter(({ arguments: [id] }) => id.endsWith('/autobio:summaries')).length;
  // The slot moves, so the shared copy of the archive can't already be there.
  const slot = store.listStates().map(({ id }) => id).find((id) => id.endsWith('/autobio:summaries'))!;
  store.editStateItem(slot, 0, Buffer.from(JSON.stringify(store.getStateItemJson(slot, 0))));
  await fx.manager.compile(grace);
  assert.equal(fx.selected.queued().length, 3, 'three exact groups actually append');
  const appendReads = archiveReads();
  get.mock.resetCalls();
  await fx.manager.compile(grace);
  assert.equal(fx.selected.queued().length, 3);
  assert.deepEqual({ appendReads, reofferReads: archiveReads() }, { appendReads: 1, reofferReads: 0 });
});

for (const cap of [0, 1]) {
  test(`kvUnified.pressureMergeMaxCandidates=${cap} caps real pressure offers`, async t => {
    const fx = await pressureRunFixture(t, { pressureMergeMaxCandidates: cap });
    const grace = fx.graceBudget();
    assert.equal(fx.manager.previewContext(grace)?.producedCount, cap);
    await fx.manager.compile(grace);
    assert.equal(fx.selected.queued().length, cap);
  });
}

async function pressureRaceFixture(
  t: TestContext,
  options: {
    gap?: boolean | 'inside'; retiredInterior?: boolean; carrier?: boolean; attemptLimit?: number; secondWall?: boolean; fallback?: boolean;
    productionBudgetTokens?: number; pressureMergeMaxCandidates?: number;
  },
  complete: (request: NormalizedRequest) => Promise<unknown>,
) {
  const dir = mkdtempSync('./test-kv-pressure-');
  const path = `${dir}/store`;
  const kvUnified = { ...KV_UNIFIED, pressureMergeMaxCandidates: options.pressureMergeMaxCandidates };
  const makeStrategy = () => new PressureStrategy({
    adaptiveResolution: true, foldingStrategy: 'kv-unified', kvUnified,
    hierarchical: true, speculativeProduction: false, autoTickOnNewMessage: false,
    headWindowTokens: 0, recentWindowTokens: 35, mergeThreshold: 6, summaryTargetTokens: 20,
    compressionModel: 'mock', overBudgetGraceRatio: 0.1, mergeAttemptLimit: options.attemptLimit,
    compressionFallbackModel: options.fallback ? 'mock-fallback' : undefined,
    productionBudgetTokens: options.productionBudgetTokens,
  });
  const open = (strategy: PressureStrategy) => ContextManager.open({
    path, strategy, membrane: { complete } as never,
    viewFilter: (message) => !message.content.some((block) => block.type === 'text' && block.text === 'HIDDEN'),
  });
  const selected = makeStrategy();
  const manager = await open(selected);
  t.after(() => {
    manager.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const add = (name: string) => manager.addMessage('user', [{ type: 'text', text: name + ' raw '.repeat(500) }]);
  // Put a signed L1 in the prefix under a higher root, not in the offered pair.
  const prefix = options.carrier ? [add('prefix first'), add('prefix last')] as const : null;
  const first = add('first');
  const gap = options.gap ? manager.addMessage('user', [{ type: 'text', text: 'HIDDEN' }]) : null;
  const retired = options.retiredInterior ? add('historical interior member') : null;
  const inside = options.gap === 'inside' || retired ? add('first continuation') : null;
  const last = add('last');
  const wall = prefix ?? [add('wall first'), add('wall last')] as const;
  if (options.secondWall) selected.seedWall(add('wall2 first'), add('wall2 last'), undefined, 'wall2');
  const tail = manager.addMessage('user', [{ type: 'text', text: 'current turn' }]);
  selected.seedWall(...wall, prefix ? [
    { type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' },
    { type: 'text', text: 'memory '.repeat(70) },
  ] : undefined);
  selected.seedL1('L1-a', [first, ...(retired ? [retired] : []), ...(inside ? [inside] : [])]);
  selected.seedL1('L1-b', last);
  if (retired) manager.removeMessage(retired);
  const probe = manager.previewContext(pressureBudget(100));
  assert.ok(probe?.exhausted && !probe.fits);
  if (options.pressureMergeMaxCandidates !== 0) {
    assert.equal(probe.producedCount, 1, 'premise: pressure offers the exact pair');
  }
  const grace = pressureBudget(Math.ceil(probe.finalTokens / 1.05));
  const queue = async () => {
    await manager.compile(grace);
    assert.deepEqual(selected.queued(), exactPair);
    assert.deepEqual(selected.persistedQueue(), exactPair);
  };
  return { manager, selected, first, last, wall, tail, gap, grace, queue, makeStrategy, open, add };
}

test('pressure off also disables shadow-demanded merges when the live pick fits', async t => {
  for (const pressureMergeMaxCandidates of [undefined, 0]) {
    const fx = await pressureRaceFixture(t, { productionBudgetTokens: 100, pressureMergeMaxCandidates },
      async () => assert.fail('compile does not dispatch'));
    const roomy = pressureBudget(10_000);
    const live = fx.manager.previewContext(roomy);
    assert.ok(live?.fits && !live.exhausted);
    assert.equal(live.producedCount, 0, 'the under-threshold pair is not welfare demand');
    await fx.manager.compile(roomy);
    assert.deepEqual(fx.selected.persistedQueue() ?? [], pressureMergeMaxCandidates === 0 ? [] : exactPair);
  }
});

test('repeated pressure compiles do not undo transient merge rotation before the next landing', async (t) => {
  let calls = 0;
  const failure = new Error('synthetic transient');
  const fx = await pressureRaceFixture(t, { secondWall: true }, async () => {
    if (++calls === 1) throw failure;
    return acceptedMerge;
  });
  const fresh = { level: 3, sourceIds: ['L2-wall', 'L2-wall2'] };
  await fx.queue();
  fx.selected.queueFixtureL3('L2-wall', 'L2-wall2');

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await assert.rejects(fx.manager.tick(), failure);
  assert.deepEqual(fx.selected.queued(), [fresh, ...exactPair], 'tick rotates behind fresh work');
  for (let i = 0; i < 2; i++) {
    assert.equal(fx.manager.previewContext(fx.grace)?.producedCount, 1, 'the duplicate is offered again');
    await fx.manager.compile(fx.grace);
    assert.deepEqual(fx.selected.persistedQueue(), [...exactPair, fresh], 'rotation is not written');
  }

  await fx.manager.tick();
  assert.equal(calls, 1, 'the lane is still in backoff');
  t.mock.timers.setTime(Date.now() + AutobiographicalStrategy.COMPRESSION_PAUSE_BASE_MS + 1);
  await fx.manager.tick();
  assert.equal(calls, 2);
  const summaries = fx.selected.persistedSummaries() as Array<{ level: number; sourceIds: string[] }>;
  assert.deepEqual(summaries.find((summary) => summary.level === 3)?.sourceIds, fresh.sourceIds,
    'the next tick lands the fresh L3, not the failed L2');
  assert.deepEqual(fx.selected.queued(), exactPair);
  assert.deepEqual(fx.selected.persistedQueue(), exactPair);
});

test('rotated merge reconciliation keeps durable changes and does not persist the rotation on append', async (t) => {
  const transient = new Error('synthetic transient');
  const fx = await pressureRaceFixture(t, { secondWall: true }, async () => { throw transient; });
  const fresh = { level: 3, sourceIds: ['L2-wall', 'L2-wall2'] };
  const added = { level: 3, sourceIds: ['L2-wall3', 'L2-wall4'] };
  await fx.queue();
  fx.selected.queueFixtureL3('L2-wall', 'L2-wall2');
  await assert.rejects(fx.manager.tick(), transient);
  fx.selected.seedWall(fx.add('wall3 first'), fx.add('wall3 last'), undefined, 'wall3');
  fx.selected.seedWall(fx.add('wall4 first'), fx.add('wall4 last'), undefined, 'wall4');

  const store = fx.manager.getStore();
  const set = store.setStateJson.bind(store);
  const failure = new Error('synthetic post-append failure');
  const write = t.mock.method(store, 'setStateJson', (id: string, value: unknown) => {
    set(id, value);
    if (id.endsWith('/autobio:mergeQueue')) throw failure;
  });
  assert.throws(() => fx.selected.queueFixtureL3('L2-wall3', 'L2-wall4'), failure);
  write.mock.restore();
  assert.deepEqual(fx.selected.persistedQueue(), [...exactPair, fresh, added]);
  assert.deepEqual(fx.selected.liveQueue(), [fresh, ...exactPair, added], 'confirmed append preserves live order');

  // Model a sibling removing the third group and updating the failed pair.
  const retry = { ...exactPair[0]!, attempts: 1, lastStopReason: 'max_tokens', hadNonRefusal: true };
  fx.selected.writeFixtureQueue([retry, fresh]);
  fx.selected.queueFixtureL3('L2-wall', 'L2-wall2');
  assert.deepEqual(fx.selected.liveQueue(), [fresh, retry]);

  fx.selected.writeFixtureQueue([added, retry, fresh]);
  fx.selected.queueFixtureL3('L2-wall', 'L2-wall2');
  assert.deepEqual(fx.selected.liveQueue(), [fresh, retry, added], 'durable-only members follow retained work');
  assert.deepEqual(fx.selected.persistedQueue(), [added, retry, fresh]);
});

for (const timing of ['before tick', 'during call', 'during call on a sibling handle'] as const) {
  test(`pressure merge refuses a gap made visible ${timing}`, async (t) => {
    let calls = 0;
    let sibling: ContextManager | undefined;
    const reveal = () => (sibling ?? fx.manager).editMessage(fx.gap!, [{ type: 'text', text: 'VISIBLE' }]);
    const fx = await pressureRaceFixture(t, { gap: true }, async () => {
      calls++;
      if (timing !== 'before tick') reveal();
      return acceptedMerge;
    });
    if (timing === 'during call on a sibling handle') {
      const store = fx.manager.getStore();
      const view = store.view(store.currentBranch().name);
      sibling = await ContextManager.open({ store: view, strategy: new PassthroughStrategy() });
      t.after(() => { sibling!.close(); view.close(); });
    }
    await fx.queue();
    const summaries = fx.selected.persistedSummaries();
    if (timing === 'before tick') reveal();
    await fx.manager.tick();
    assert.equal(calls, timing === 'before tick' ? 0 : 1);
    for (const id of exactPair[0]!.sourceIds) {
      assert.ok(!fx.selected.getSummary(id)?.mergedInto && !fx.selected.getSummary(id)?.parentId, `${id} stays unparented`);
    }
    assert.deepEqual(fx.selected.persistedSummaries(), summaries, 'no parent or edges written');
    assert.deepEqual(fx.selected.persistedQueue(), []);
    assert.equal(fx.selected.getMergeQuarantineStatus().records[0]?.lastOutcome, 'topology_violation');
    assert.ok(fx.manager.previewContext(fx.grace), 'strict preview still accepts the stored forest');
  });
}

for (const gap of [true, 'inside'] as const) {
  test(`pressure reoffers a valid pair after authorization quarantine resolves: ${gap === 'inside' ? 'lineage' : 'topology'}`, async t => {
    let calls = 0;
    const fx = await pressureRaceFixture(t, { gap }, async () => { calls++; return acceptedMerge; });
    await fx.queue();
    fx.manager.editMessage(fx.gap!, [{ type: 'text', text: 'VISIBLE' }]);
    await fx.manager.tick();
    assert.equal(calls, 0);
    const lineage = gap === 'inside';
    assert.equal(fx.selected.getMergeQuarantineStatus().records[0]?.lastOutcome,
      lineage ? 'lineage_unverifiable' : 'topology_violation');
    assert.equal(fx.selected.getCompressionDebt().topologyRefusals, lineage ? 0 : 1);
    assert.equal(fx.selected.getCompressionDebt().state, lineage ? 'degraded' : 'critical');
    fx.manager.removeMessage(fx.gap!);
    assert.equal(fx.selected.getMergeQuarantineStatus().count, 1, 'removal did not clear the record');
    assert.equal(fx.manager.previewContext(fx.grace)?.producedCount, 1);
    assert.equal(fx.selected.getMergeQuarantineStatus().count, 1, 'preview does not clear it');
    await fx.queue();
    assert.equal(fx.selected.getMergeQuarantineStatus().count, 0);
    await fx.manager.tick();
    assert.equal(calls, 1);
  });
}

test('pressure does not reoffer a pair under provider-failure quarantine', async (t) => {
  let calls = 0;
  const fx = await pressureRaceFixture(t, { attemptLimit: 1 }, async () => {
    calls++;
    return { ...acceptedMerge, stopReason: 'max_tokens' };
  });
  await fx.queue();
  await fx.manager.tick();
  assert.equal(calls, 1);
  assert.equal(fx.selected.getMergeQuarantineStatus().count, 1);
  assert.equal(fx.manager.previewContext(fx.grace)?.producedCount, 0);
  await fx.manager.compile(fx.grace);
  assert.deepEqual(fx.selected.queued(), []);
  await fx.manager.tick();
  assert.equal(calls, 1);
});

test('resolved topology reoffer preserves unrelated durable quarantine and queue entries', async (t) => {
  const fx = await pressureRaceFixture(t, { gap: true, secondWall: true }, async () => acceptedMerge);
  await fx.queue();
  fx.manager.editMessage(fx.gap!, [{ type: 'text', text: 'VISIBLE' }]);
  await fx.manager.tick();
  fx.manager.removeMessage(fx.gap!);
  const [topology] = fx.selected.getMergeQuarantineStatus().records;
  assert.equal(topology?.lastOutcome, 'topology_violation');

  // Model a sibling's intervening slot changes, not in A's mirrors.
  const sourceIds = ['L2-wall', 'L2-wall2'];
  const unrelatedRecord = {
    level: 3, sourceIds, attempts: 1, lastOutcome: 'incomplete', lastStopReason: 'max_tokens',
    quarantinedAt: 1,
    key: createHash('sha256').update(JSON.stringify(sourceIds)).digest('hex'),
  };
  const unrelatedQueue = { level: 2, sourceIds: ['L1-wall-a', 'L1-wall-b'], attempts: 1 };
  fx.selected.writeFixtureQuarantine([topology, unrelatedRecord]);
  fx.selected.writeFixtureQueue([unrelatedQueue]);
  await fx.manager.compile(fx.grace);
  assert.deepEqual({
    quarantine: fx.selected.persistedQuarantine(), queue: fx.selected.persistedQueue(),
  }, { quarantine: [unrelatedRecord], queue: [unrelatedQueue, ...exactPair] });
});

test('repeated pressure compiles preserve a sibling retry after a topology refusal resolves', async (t) => {
  const fx = await pressureRaceFixture(t, { gap: true }, async () => acceptedMerge);
  await fx.queue();
  fx.manager.editMessage(fx.gap!, [{ type: 'text', text: 'VISIBLE' }]);
  await fx.manager.tick();
  assert.equal(fx.selected.getMergeQuarantineStatus().records[0]?.lastOutcome, 'topology_violation');
  fx.manager.removeMessage(fx.gap!);

  const store = fx.manager.getStore();
  const view = store.view(store.currentBranch().name);
  const other = fx.makeStrategy();
  const sibling = await ContextManager.open({
    store: view, strategy: other,
    membrane: { complete: async () => ({ ...acceptedMerge, stopReason: 'max_tokens' }) } as never,
  });
  t.after(() => { sibling.close(); view.close(); });
  await sibling.compile(fx.grace);
  await sibling.tick();
  const retry = [{
    ...exactPair[0]!, attempts: 1, lastOutcome: 'incomplete',
    lastStopReason: 'max_tokens', hadNonRefusal: true,
  }];
  assert.deepEqual(other.persistedQueue(), retry);
  assert.deepEqual(other.persistedQuarantine(), []);

  await fx.manager.compile(fx.grace);
  assert.deepEqual(fx.selected.persistedQueue(), retry, 'first compile');
  await fx.manager.compile(fx.grace);
  assert.deepEqual(fx.selected.persistedQueue(), retry, 'second compile');
  assert.deepEqual(fx.selected.queued(), exactPair, 'durable overlap also reconciles the live queue');
});

test('pressure retry after a failed topology reoffer append preserves unrelated durable work', async (t) => {
  const fx = await pressureRaceFixture(t, { gap: true }, async () => acceptedMerge);
  await fx.queue();
  fx.manager.editMessage(fx.gap!, [{ type: 'text', text: 'VISIBLE' }]);
  await fx.manager.tick();
  assert.equal(fx.selected.getMergeQuarantineStatus().records[0]?.lastOutcome, 'topology_violation');
  fx.manager.removeMessage(fx.gap!);
  const record = fx.selected.persistedQuarantine();

  const other = { level: 2, sourceIds: ['L1-wall-a', 'L1-wall-b'], attempts: 2 };
  fx.selected.writeFixtureQueue([other]);
  const store = fx.manager.getStore();
  const set = store.setStateJson.bind(store);
  const failure = new Error('fixture pre-append failure');
  const write = t.mock.method(store, 'setStateJson', (id: string, value: unknown) => {
    if (id.endsWith('/autobio:mergeQueue')) throw failure;
    return set(id, value);
  });
  await assert.rejects(fx.manager.compile(fx.grace), failure);
  write.mock.restore();
  assert.deepEqual(fx.selected.persistedQuarantine(), record, 'the refusal survives a failed append');
  assert.deepEqual(fx.selected.persistedQueue(), [other], 'the append did not land');
  const afterFailure = fx.selected.queued();

  await fx.manager.compile(fx.grace);
  assert.deepEqual(fx.selected.persistedQueue(), [other, ...exactPair]);
  assert.deepEqual(afterFailure, [{ level: other.level, sourceIds: other.sourceIds }]);
});

test('an exact pressure offer does not deduplicate against a stale local queue item', async (t) => {
  const fx = await pressureRaceFixture(t, {}, async () => acceptedMerge);
  await fx.queue();
  const other = { level: 2, sourceIds: ['L1-wall-a', 'L1-wall-b'], attempts: 2 };
  fx.selected.writeFixtureQueue([other]);
  assert.deepEqual(fx.selected.queued(), exactPair, 'A still mirrors the removed pair');
  assert.equal(fx.manager.previewContext(fx.grace)?.producedCount, 1, 'pressure still offers the pair');

  await fx.manager.compile(fx.grace);
  assert.deepEqual(fx.selected.persistedQueue(), [other, ...exactPair]);
  assert.deepEqual(fx.selected.queued(), [{ level: other.level, sourceIds: other.sourceIds }, ...exactPair]);
});

test('pressure cannot reappend or advertise a pair already landed by a sibling', async t => {
  const fx = await pressureRaceFixture(t, {}, async () => assert.fail('A does not dispatch'));
  await fx.queue();
  const view = fx.manager.getStore().view(fx.manager.getStore().currentBranch().name);
  const other = fx.makeStrategy();
  const sibling = await ContextManager.open({
    store: view, strategy: other, membrane: { complete: async () => acceptedMerge } as never,
  });
  t.after(() => { sibling.close(); view.close(); });
  await sibling.tick();
  assert.ok(other.getSummary('L1-a')?.mergedInto);
  assert.deepEqual(fx.selected.persistedQueue(), []);
  assert.deepEqual(fx.selected.queued(), exactPair, 'A mirrors the old queue');
  assert.equal(fx.selected.getSummary('L1-a')?.mergedInto, undefined, 'A has not adopted B’s lineage');
  const descent = pressureBudget(Math.floor(fx.grace.maxTokens * 0.9));
  assert.equal(fx.manager.previewContext(descent)?.producedCount, 1, 'A still offers the pair');
  await assert.rejects(fx.manager.compile(descent), (error: unknown) => {
    assert.ok(error instanceof OverBudgetError);
    assert.deepEqual(error.clearedBy, [], 'an overtaken pair is not pending relief');
    return true;
  });
  assert.deepEqual(fx.selected.persistedQueue(), []);
  assert.deepEqual(fx.selected.queued(), []);
});

test('pressure compile cannot clear a sibling provider veto with a stale topology record', async (t) => {
  let calls = 0;
  let siblingCalls = 0;
  const fx = await pressureRaceFixture(t, { gap: true, attemptLimit: 1, secondWall: true }, async () => {
    calls++;
    return acceptedMerge;
  });
  await fx.queue();
  fx.manager.editMessage(fx.gap!, [{ type: 'text', text: 'VISIBLE' }]);
  await fx.manager.tick();
  assert.equal(calls, 0);
  fx.manager.removeMessage(fx.gap!);
  const stale = fx.selected.getMergeQuarantineStatus().records;
  assert.equal(stale[0]?.lastOutcome, 'topology_violation');

  const store = fx.manager.getStore();
  const view = store.view(store.currentBranch().name);
  const other = fx.makeStrategy();
  const sibling = await ContextManager.open({
    store: view, strategy: other, membrane: { complete: async () => {
      siblingCalls++;
      return { ...acceptedMerge, stopReason: 'max_tokens' };
    } } as never,
  });
  t.after(() => { sibling.close(); view.close(); });
  await sibling.compile(fx.grace);
  assert.deepEqual(other.persistedQueue(), exactPair);
  await sibling.tick();
  const records = other.getMergeQuarantineStatus().records;
  assert.equal(siblingCalls, 1);
  assert.equal(records.length, 1);
  assert.equal(records[0]?.lastStopReason, 'max_tokens');
  assert.equal(records[0]?.key, stale[0]?.key);
  assert.deepEqual(fx.selected.persistedQuarantine(), records);
  assert.deepEqual(fx.selected.getMergeQuarantineStatus().records, records, 'A observes the durable veto');
  assert.equal(fx.manager.previewContext(fx.grace)?.producedCount, 0, 'the veto reaches the picker, not just enqueue');

  const unrelated = [{ level: 3, sourceIds: ['L2-wall', 'L2-wall2'], attempts: 1 }];
  other.writeFixtureQueue(unrelated);
  const before = fx.selected.persistedSummaries();
  await fx.manager.compile(fx.grace);
  const afterCompile = {
    queue: fx.selected.persistedQueue(),
    quarantine: fx.selected.persistedQuarantine(),
  };
  await fx.manager.tick();
  assert.deepEqual({
    afterCompile,
    calls,
    queue: fx.selected.persistedQueue(),
    quarantine: fx.selected.persistedQuarantine(),
    summaries: fx.selected.persistedSummaries(),
  }, {
    afterCompile: { queue: unrelated, quarantine: records },
    calls: 0, queue: unrelated, quarantine: records, summaries: before,
  });
});

test('strict pressure merge lands across an absent historical interior member', async (t) => {
  let calls = 0;
  const fx = await pressureRaceFixture(t, { retiredInterior: true }, async () => { calls++; return acceptedMerge; });
  await fx.queue();
  await fx.manager.tick();
  assert.equal(calls, 1);
  assert.deepEqual(fx.selected.persistedQueue(), []);
  assert.deepEqual(fx.selected.persistedQuarantine() ?? [], []);
  assert.equal(fx.manager.previewContext(fx.grace)?.resolutions[fx.first], 2);
});

test('pressure merge skips the carrier retry while a newly held source waits for release', async (t) => {
  let calls = 0;
  const fx = await pressureRaceFixture(t, { carrier: true }, async (request) => {
    if (++calls === 1) {
      assert.ok(request.messages.some((message) => Array.isArray(message.content) &&
        message.content.some((block) => block.type === 'thinking')), 'premise: first send carries signed recall');
      fx.manager.holdCompression(fx.first);
      throw Object.assign(new Error('invalid_request: thinking blocks cannot be modified'), {
        type: 'invalid_request', retryable: false, httpStatus: 400,
      });
    }
    return acceptedMerge;
  });
  await fx.queue();
  await fx.manager.tick();
  assert.equal(calls, 1, 'no stripped retry over held input');
  assert.deepEqual(fx.selected.persistedQueue(), exactPair, 'no attempt counted, exact work still durable');
  assert.equal(fx.selected.getMergeQuarantineStatus().count, 0);
  await fx.manager.tick();
  assert.equal(calls, 1, 'still held at the next tick');
  fx.manager.releaseCompression(fx.first);
  await fx.manager.tick();
  assert.equal(calls, 2);
  assert.deepEqual(fx.selected.persistedQueue(), []);
  assert.equal(fx.manager.previewContext(fx.grace)?.resolutions[fx.first], 2, 'merge landed after release');
});

for (const timing of ['before', 'after'] as const) {
  test(`pressure merge enqueue recovers after a writer throws ${timing} the write and survives reopen`, async (t) => {
    let calls = 0;
    const fx = await pressureRaceFixture(t, {}, async () => { calls++; return acceptedMerge; });
    const store = fx.manager.getStore();
    const set = store.setStateJson.bind(store);
    const failure = new Error('fixture merge queue write failure');
    const write = t.mock.method(store, 'setStateJson', (id: string, value: unknown) => {
      if (!id.endsWith('/autobio:mergeQueue')) return set(id, value);
      if (timing === 'after') set(id, value);
      throw failure;
    });
    const before = fx.selected.persistedQueue();
    await assert.rejects(fx.manager.compile(fx.grace), failure);
    assert.deepEqual(fx.selected.persistedQueue(), timing === 'before' ? before : exactPair);
    assert.deepEqual(fx.selected.queued(), timing === 'before' ? [] : exactPair);
    write.mock.restore();
    await fx.queue();
    fx.manager.close();
    const selected = fx.makeStrategy();
    const reopened = await fx.open(selected);
    try {
      assert.deepEqual(selected.queued(), exactPair, 'ordered sources reopen from durable intent');
      await reopened.tick();
      assert.equal(calls, 1);
      assert.deepEqual(selected.persistedQueue(), []);
    } finally {
      reopened.close();
    }
  });
}

const carrierRejection = () => Object.assign(new Error('invalid_request: thinking blocks cannot be modified'), {
  type: 'invalid_request', retryable: false, httpStatus: 400,
});

for (const timing of ['hidden throughout', 'before tick', 'during call', 'at carrier rejection'] as const) {
  test(`pressure merge validates an inside-source row: ${timing}`, async (t) => {
    let calls = 0;
    const reveal = () => fx.manager.editMessage(fx.gap!, [{ type: 'text', text: 'VISIBLE' }]);
    const fx = await pressureRaceFixture(t, { gap: 'inside', carrier: timing === 'at carrier rejection' }, async () => {
      if (++calls === 1 && (timing === 'during call' || timing === 'at carrier rejection')) reveal();
      if (calls === 1 && timing === 'at carrier rejection') throw carrierRejection();
      return acceptedMerge;
    });
    await fx.queue();
    const before = fx.selected.persistedSummaries();
    if (timing === 'before tick') reveal();
    await fx.manager.tick();
    assert.equal(calls, timing === 'before tick' ? 0 : 1);
    assert.deepEqual(fx.selected.persistedQueue(), []);
    if (timing === 'hidden throughout') {
      assert.equal(fx.manager.previewContext(fx.grace)?.resolutions[fx.first], 2);
    } else {
      assert.deepEqual(fx.selected.persistedSummaries(), before, 'no parent or child edits');
      assert.equal(fx.selected.getMergeQuarantineStatus().records[0]?.lastOutcome, 'lineage_unverifiable');
    }
  });
}

for (const tail of ['visible', 'hidden'] as const) {
  test(`pressure merge cannot land with filtered-out sources and a ${tail} tail`, async (t) => {
    let calls = 0;
    const fx = await pressureRaceFixture(t, {}, async () => {
      calls++;
      for (const id of [fx.first, fx.last, ...fx.wall, ...(tail === 'hidden' ? [fx.tail] : [])]) {
        fx.manager.editMessage(id, [{ type: 'text', text: 'HIDDEN' }]);
      }
      return acceptedMerge;
    });
    await fx.queue();
    const before = fx.selected.persistedSummaries();
    await fx.manager.tick();
    assert.equal(calls, 1);
    assert.deepEqual(fx.selected.persistedSummaries(), before, 'no parent or child edits');
    assert.deepEqual(fx.selected.persistedQueue(), []);
    assert.equal(fx.selected.getMergeQuarantineStatus().records[0]?.lastOutcome, tail === 'hidden' ? 'lineage_unverifiable' : 'topology_violation');
  });
}

for (const timing of ['no quarantine', 'before tick', 'before carrier retry', 'before landing'] as const) {
  test(`pressure merge consults sibling provider quarantine: ${timing}`, async (t) => {
    let calls = 0;
    let siblingCalls = 0;
    const fx = await pressureRaceFixture(t, { carrier: true, attemptLimit: 1, secondWall: true }, async (request) => {
      if (++calls === 1) {
        assert.ok(request.messages.some((message) => Array.isArray(message.content) &&
          message.content.some((block) => block.type === 'thinking')), 'premise: signed recall');
        if (timing === 'before carrier retry' || timing === 'before landing') await quarantine();
        if (timing !== 'before landing') throw carrierRejection();
      }
      return acceptedMerge;
    });
    await fx.queue();
    const store = fx.manager.getStore();
    const view = store.view(store.currentBranch().name);
    const other = fx.makeStrategy();
    const sibling = await ContextManager.open({
      store: view, strategy: other, membrane: { complete: async () => {
        siblingCalls++;
        return { ...acceptedMerge, stopReason: 'max_tokens' };
      } } as never,
    });
    t.after(() => { sibling.close(); view.close(); });
    const before = fx.selected.persistedSummaries();
    const unrelated = [{ level: 3, sourceIds: ['L2-wall', 'L2-wall2'], attempts: 1 }];
    const quarantine = async () => {
      assert.deepEqual(other.persistedQueue(), exactPair);
      await sibling.tick();
      assert.equal(siblingCalls, 1);
      assert.deepEqual(other.persistedQueue(), []);
      const records = other.getMergeQuarantineStatus().records;
      assert.equal(records.length, 1);
      assert.deepEqual(records[0]!.sourceIds, exactPair[0]!.sourceIds);
      assert.equal(records[0]!.lastStopReason, 'max_tokens');
      assert.deepEqual(fx.selected.persistedQuarantine(), records);
      // Stand in for a sibling queue update on the same durable slot. The
      // stale A head must not write its old queue back over this new tail.
      // Also exercise removing the stale group if it is still in the
      // durable queue, but behind the sibling's newer work.
      other.writeFixtureQueue(timing === 'before landing' ? [...unrelated, ...exactPair] : unrelated);
    };
    if (timing === 'before tick') await quarantine();
    await fx.manager.tick();
    if (timing === 'no quarantine') {
      assert.equal(calls, 2, 'unheld stripped retry lands');
      assert.equal(siblingCalls, 0);
      assert.deepEqual(fx.selected.persistedQueue(), []);
      assert.equal(fx.manager.previewContext(fx.grace)?.resolutions[fx.first], 2);
    } else {
      assert.equal(calls, timing === 'before tick' ? 0 : 1);
      assert.equal(siblingCalls, 1);
      assert.deepEqual(fx.selected.persistedSummaries(), before, 'no parent or child edits');
      assert.deepEqual(fx.selected.persistedQueue(), unrelated, 'keep the sibling queue and retry metadata');
      assert.deepEqual(fx.selected.persistedQuarantine(), other.getMergeQuarantineStatus().records);
    }
  });
}

for (const reveal of [false, true]) {
  test(`L3 merge checks leaves of L1 descendants: gap ${reveal ? 'revealed' : 'hidden'}`, async (t) => {
    const dir = mkdtempSync('./test-kv-pressure-');
    const selected = new PressureStrategy({
      hierarchical: true, speculativeProduction: false, autoTickOnNewMessage: false,
      mergeThreshold: 6, compressionModel: 'mock',
    });
    let calls = 0;
    const manager = await ContextManager.open({
      path: `${dir}/store`, strategy: selected, membrane: { complete: async () => {
        calls++;
        if (reveal) manager.editMessage(gap, [{ type: 'text', text: 'VISIBLE' }]);
        return acceptedMerge;
      } } as never,
      viewFilter: (message) => !message.content.some((block) => block.type === 'text' && block.text === 'HIDDEN'),
    });
    t.after(() => { manager.close(); rmSync(dir, { recursive: true, force: true }); });
    const add = (value: string) => manager.addMessage('user', [{ type: 'text', text: value }]);
    const first = add('first');
    const gap = add('HIDDEN');
    selected.seedWall([first, add('continuation')], add('second child'), undefined, 'left');
    selected.seedWall(add('third child'), add('last'), undefined, 'right');
    selected.queueFixtureL3();
    assert.deepEqual(selected.persistedQueue(), [{ level: 3, sourceIds: ['L2-left', 'L2-right'] }]);
    const before = selected.persistedSummaries();
    await manager.tick();
    assert.equal(calls, 1);
    assert.deepEqual(selected.persistedQueue(), []);
    if (reveal) {
      assert.deepEqual(selected.persistedSummaries(), before, 'no new L3 or rewritten older edges');
      assert.equal(selected.getMergeQuarantineStatus().records[0]?.lastOutcome, 'lineage_unverifiable');
    } else {
      const parent = selected.getSummary('L2-left')?.mergedInto;
      assert.ok(parent);
      assert.deepEqual(selected.getSummary(parent)?.sourceIds, ['L2-left', 'L2-right']);
    }
  });
}
test('nested merge retains live coverage after an interior child endpoint is filtered out', async (t) => {
  const dir = mkdtempSync('./test-kv-nested-');
  const selected = new PressureStrategy({ hierarchical: true, speculativeProduction: false,
    autoTickOnNewMessage: false, mergeThreshold: 6, compressionModel: 'mock' });
  let calls = 0;
  const manager = await ContextManager.open({ path: `${dir}/store`, strategy: selected,
    membrane: { complete: async () => { calls++; return acceptedMerge; } } as never,
    viewFilter: message => !message.content.some(block => block.type === 'text' && block.text === 'HIDDEN'),
  });
  t.after(() => { manager.close(); rmSync(dir, { recursive: true, force: true }); });
  const add = (text: string) => manager.addMessage('user', [{ type: 'text', text }]);
  const a = add('a'), b = add('b'), c = add('c'), d = add('d'), e = add('e');
  selected.seedWall([a, b], c, undefined, 'left');
  selected.seedWall(d, e, undefined, 'right');
  selected.queueFixtureL3();
  manager.editMessage(b, [{ type: 'text', text: 'HIDDEN' }]);
  await manager.tick();
  assert.equal(calls, 1, 'surviving leaves exhaust both outer source spans; native merge should run');
  const parent = selected.getSummary('L2-left')?.mergedInto;
  assert.ok(parent, 'L3 landed');
  assert.deepEqual(selected.getSummary(parent)?.sourceIds, ['L2-left', 'L2-right']);
});

// Adjudication controls use the native exact L3 offer, no pressure-demand
// helper. All stores and provider answers are synthetic.
async function nestedDeletionFixture(t: TestContext, options: {
  carrier?: boolean;
  extraLeaves?: boolean;
  complete?: (request: NormalizedRequest) => Promise<typeof acceptedMerge>;
} = {}) {
  const dir = mkdtempSync('./test-kv-nested-');
  const selected = new PressureStrategy({ hierarchical: true, speculativeProduction: false,
    autoTickOnNewMessage: false, mergeThreshold: 6, compressionModel: 'mock', mergeAttemptLimit: 1 });
  let calls = 0;
  const manager = await ContextManager.open({ path: `${dir}/store`, strategy: selected,
    membrane: { complete: async (request: NormalizedRequest) => { calls++; return options.complete ? options.complete(request) : acceptedMerge; } } as never,
    viewFilter: message => !message.content.some(block => block.type === 'text' && block.text === 'HIDDEN'),
  });
  t.after(() => { manager.close(); rmSync(dir, { recursive: true, force: true }); });
  const add = (text: string) => manager.addMessage('user', [{ type: 'text', text }]);
  const a = add('a');
  const extra = options.extraLeaves ? [add('interior one'), add('interior two')] : [];
  const b = add('b'), gap = add('HIDDEN'), c = add('c'), d = add('d'), e = add('e');
  selected.seedWall([a, ...extra, b], c, options.carrier ? [
    { type: 'thinking', thinking: 'synthetic reasoning', signature: 'synthetic-signature' },
    { type: 'text', text: 'synthetic recall' },
  ] : undefined, 'left');
  selected.seedWall(d, e, undefined, 'right');
  selected.queueFixtureL3();
  manager.editMessage(b, [{ type: 'text', text: 'HIDDEN' }]);
  return { selected, manager, a, b, c, d, e, gap, extra, calls: () => calls,
    hide: (id: string) => manager.editMessage(id, [{ type: 'text', text: 'HIDDEN' }]),
    landed: () => selected.getSummary('L2-left')?.mergedInto };
}

for (const shape of ['unchanged', 'deleted first interior endpoint', 'outer first gone', 'outer last gone',
  'all hidden child', 'all hidden view', 'empty child', 'duplicate live leaf', 'duplicate absent leaf', 'reordered live leaves',
  'wrong source level', 'wrong child level', 'wrong parent', 'conflicting parent', 'malformed range',
  'duplicate child', 'reordered children', 'revealed gap'] as const) {
  test(`nested deletion eligibility: ${shape}`, async t => {
    const fx = await nestedDeletionFixture(t);
    const edit = (id: string, patch: Partial<SummaryEntry>) => fx.selected.editFixtureSummary(id, patch);
    switch (shape) {
      case 'deleted first interior endpoint':
        // L1-left-a loses its first endpoint, but outer L2-left still has a.
        edit('L1-left-a', { sourceIds: [fx.a] , sourceRange: { first: fx.a, last: fx.a } });
        edit('L1-left-b', { sourceIds: [fx.b, fx.c], sourceRange: { first: fx.b, last: fx.c } });
        break;
      case 'outer first gone': fx.hide(fx.a); break;
      case 'outer last gone': fx.hide(fx.e); break;
      case 'all hidden child':
        // A genuinely interior, wholly absent child: neither outer endpoint
        // is hidden, and its historical ownership/parentage is well formed.
        edit('L1-left-a', { sourceIds: [fx.a], sourceRange: { first: fx.a, last: fx.a } });
        fx.selected.seedL1('L1-left-hidden', fx.b, 'L2-left');
        edit('L2-left', { sourceIds: ['L1-left-a', 'L1-left-hidden', 'L1-left-b'] });
        break;
      case 'all hidden view': for (const id of [fx.a, fx.c, fx.d, fx.e]) fx.hide(id); break;
      case 'empty child': edit('L1-left-a', { sourceIds: [] }); break;
      case 'duplicate live leaf': edit('L1-left-a', { sourceIds: [fx.a, fx.a, fx.b] }); break;
      case 'duplicate absent leaf': edit('L1-left-a', { sourceIds: [fx.a, fx.b, fx.b] }); break;
      case 'reordered live leaves': edit('L1-left-a', { sourceIds: [fx.c, fx.a, fx.b], sourceRange: { first: fx.c, last: fx.b } }); break;
      case 'wrong source level': edit('L1-left-a', { sourceLevel: 1 }); break;
      case 'wrong child level': edit('L1-left-a', { level: 2 }); break;
      case 'wrong parent': edit('L1-left-a', { parentId: 'L2-right' }); break;
      case 'conflicting parent': edit('L1-left-a', { mergedInto: 'L2-right' }); break;
      case 'malformed range': edit('L1-left-a', { sourceRange: { first: fx.a, last: fx.c } }); break;
      case 'duplicate child': edit('L2-left', { sourceIds: ['L1-left-a', 'L1-left-a', 'L1-left-b'] }); break;
      case 'reordered children': edit('L2-left', { sourceIds: ['L1-left-b', 'L1-left-a'] }); break;
      case 'revealed gap': fx.manager.editMessage(fx.gap, [{ type: 'text', text: 'VISIBLE' }]); break;
    }
    const before = fx.selected.persistedSummaries();
    await fx.manager.tick();
    const eligible = shape === 'unchanged' || shape === 'deleted first interior endpoint' || shape === 'reordered children';
    assert.equal(fx.calls(), eligible ? 1 : 0);
    if (eligible) {
      assert.ok(fx.landed(), 'native L3 lands');
      assert.deepEqual(fx.selected.getSummary(fx.landed()!)?.sourceIds, ['L2-left', 'L2-right']);
    } else {
      assert.equal(fx.landed(), undefined);
      assert.deepEqual(fx.selected.persistedSummaries(), before, 'no parenting or repair of malformed history');
    }
  });
}

for (const timing of ['before tick', 'before carrier retry', 'before landing'] as const) {
  for (const change of ['stale descendant', 'provider veto', 'gap', 'outer endpoint'] as const) {
    test(`nested deletion revalidation: ${change} ${timing}`, async t => {
      let fx: Awaited<ReturnType<typeof nestedDeletionFixture>>;
      let sibling: ContextManager | undefined;
      let siblingStrategy: PressureStrategy | undefined;
      let siblingCalls = 0;
      const changeNow = async () => {
        if (change === 'stale descendant') {
          // Simulate the durable write of a sibling only. The queued roots
          // and this instance's in-memory child remain unchanged.
          fx.selected.editFixtureSummary('L1-left-a', { parentId: 'L2-other' }, true);
        } else if (change === 'gap') {
          fx.manager.editMessage(fx.gap, [{ type: 'text', text: 'VISIBLE' }]);
        } else if (change === 'outer endpoint') {
          fx.hide(fx.e);
        } else {
          await sibling!.tick();
          assert.equal(siblingCalls, 1, 'sibling really reaches the fake provider');
          const records = siblingStrategy!.getMergeQuarantineStatus().records;
          assert.equal(records.length, 1);
          assert.equal(records[0]!.lastStopReason, 'max_tokens');
          assert.deepEqual(records[0]!.sourceIds, ['L2-left', 'L2-right']);
        }
      };
      fx = await nestedDeletionFixture(t, { carrier: true, complete: async request => {
        if (fx.calls() === 1) {
          assert.ok(request.messages.some(message => Array.isArray(message.content) &&
            message.content.some(block => block.type === 'thinking')), 'premise: carrier retry is available');
          if (timing !== 'before tick') await changeNow();
          if (timing === 'before carrier retry') throw carrierRejection();
        }
        return acceptedMerge;
      } });
      if (change === 'provider veto') {
        const store = fx.manager.getStore();
        const view = store.view(store.currentBranch().name);
        siblingStrategy = new PressureStrategy({ hierarchical: true, speculativeProduction: false,
          autoTickOnNewMessage: false, mergeThreshold: 6, compressionModel: 'mock', mergeAttemptLimit: 1 });
        sibling = await ContextManager.open({ store: view, strategy: siblingStrategy,
          viewFilter: message => !message.content.some(block => block.type === 'text' && block.text === 'HIDDEN'),
          membrane: { complete: async () => { siblingCalls++; return { ...acceptedMerge, stopReason: 'max_tokens' }; } } as never });
        t.after(() => { sibling!.close(); view.close(); });
      }
      if (timing === 'before tick') await changeNow();
      await fx.manager.tick();
      assert.equal(fx.calls(), timing === 'before tick' ? 0 : 1, 'no obsolete retry or early refusal of eligible send');
      assert.equal(fx.landed(), undefined, 'no L3 landing');
      const saved = fx.selected.persistedSummaries() as SummaryEntry[];
      assert.equal(saved.some(s => s.level === 3), false);
      assert.equal(saved.find(s => s.id === 'L2-left')?.mergedInto, undefined);
      if (change === 'provider veto') {
        assert.deepEqual(fx.selected.persistedQuarantine(), siblingStrategy!.persistedQuarantine(), 'durable provider veto survives');
      }
    });
  }
}


test('nested deletion eligible carrier retry still lands', async t => {
  let fx: Awaited<ReturnType<typeof nestedDeletionFixture>>;
  fx = await nestedDeletionFixture(t, { carrier: true, complete: async request => {
    const thinking = request.messages.some(message => Array.isArray(message.content) &&
      message.content.some(block => block.type === 'thinking'));
    assert.equal(thinking, fx.calls() === 1, 'only the retry strips reasoning');
    if (fx.calls() === 1) throw carrierRejection();
    return acceptedMerge;
  } });
  await fx.manager.tick();
  assert.equal(fx.calls(), 2);
  assert.ok(fx.landed());
  assert.deepEqual(fx.selected.getSummary(fx.landed()!)?.sourceIds, ['L2-left', 'L2-right']);
});


test('nested deletion rejects reordered current interior leaves with outer ranges intact', async t => {
  const fx = await nestedDeletionFixture(t, { extraLeaves: true });
  fx.selected.editFixtureSummary('L1-left-a', { sourceIds: [fx.a, fx.extra[1]!, fx.extra[0]!, fx.b] });
  const before = fx.selected.persistedSummaries();
  await fx.manager.tick();
  assert.equal(fx.calls(), 0);
  assert.equal(fx.landed(), undefined);
  assert.deepEqual(fx.selected.persistedSummaries(), before);
});

const wallPair = { level: 3, sourceIds: ['L2-wall', 'L2-wall2'] as [string, string] };
const visibleRows = (manager: ContextManager) =>
  (manager as unknown as { createStrategyContext(): StrategyContext }).createStrategyContext().messageStore.getAll();
const rejectedMerge = { ...acceptedMerge, stopReason: 'max_tokens' };
const refusalMerge = { ...acceptedMerge, stopReason: 'refusal' };

test('tick sends the fallback rung advanced by a sibling', async t => {
  const sent: NormalizedRequest[] = [];
  const fx = await pressureRaceFixture(t, { fallback: true, attemptLimit: 1 }, async request => {
    sent.push(structuredClone(request));
    return acceptedMerge;
  });
  await fx.queue();
  const store = fx.manager.getStore();
  const view = store.view(store.currentBranch().name);
  const other = fx.makeStrategy();
  const primary: NormalizedRequest[] = [];
  const sibling = await ContextManager.open({
    store: view, strategy: other,
    membrane: { complete: async (request: NormalizedRequest) => {
      primary.push(structuredClone(request));
      return refusalMerge;
    } } as never,
  });
  t.after(() => { sibling.close(); view.close(); });
  await sibling.tick();
  assert.equal(primary.length, 1);
  assert.equal(primary[0]!.config.model, 'mock');
  assert.deepEqual(fx.selected.liveQueue(), exactPair, 'A still has the first-attempt entry');
  assert.equal(other.liveQueue()[0]?.fallbackModel, true, 'B advanced the durable rung');

  await fx.manager.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { ...primary[0], config: { ...primary[0]!.config, model: 'mock-fallback' } });
  assert.ok(fx.selected.getSummary('L1-a')?.mergedInto);
  assert.deepEqual(fx.selected.persistedQueue(), []);
});

function providerRecord(level: number, sourceIds: string[]) {
  return { key: createHash('sha256').update(JSON.stringify(sourceIds)).digest('hex'),
    level, sourceIds, lastOutcome: 'incomplete', attempts: 1, quarantinedAt: 1 };
}

for (const outcome of ['landing', 'rejection'] as const) {
  test(`enqueue keeps ownership of an in-flight merge through a durable retry update: ${outcome}`, async t => {
    const fx = await pressureRaceFixture(t, { secondWall: true }, async () => {
      fx.selected.writeFixtureQueue([{ ...exactPair[0], attempts: 1, hadRefusal: true }]);
      fx.selected.queueFixtureL3(...wallPair.sourceIds);
      return outcome === 'landing' ? acceptedMerge : rejectedMerge;
    });
    await fx.queue();
    await fx.manager.tick();
    assert.deepEqual(fx.selected.persistedQueue(), outcome === 'landing' ? [wallPair] : [{
      ...exactPair[0], attempts: 2, hadRefusal: true, hadNonRefusal: true,
      lastOutcome: 'incomplete', lastStopReason: 'max_tokens',
    }, wallPair]);
    assert.deepEqual(fx.selected.liveQueue(), fx.selected.persistedQueue());
    assert.equal(Boolean(fx.selected.getSummary('L1-a')?.mergedInto), outcome === 'landing');
  });
}

test('external landing removes its queued entry after retry fields are reconciled', async t => {
  const fx = await pressureRaceFixture(t, { secondWall: true }, async () => assert.fail('no provider'));
  await fx.queue();
  const { item } = await fx.manager.exportMemoryRequest({ level: 2 });
  // Import's local answer still crosses an await. Interleave a durable
  // retry change and an offer at the compression response boundary.
  const importing = fx.manager.importExternalMemory(item, 'operator memory', { by: 'operator' }, { apply: true });
  fx.selected.writeFixtureQueue([{ ...exactPair[0], attempts: 1 }]);
  fx.selected.queueFixtureL3(...wallPair.sourceIds);
  const result = await importing;
  assert.ok(result.summaryId);
  assert.deepEqual(fx.selected.persistedQueue(), [wallPair]);
});

for (const outcome of ['landing', 'rejection', 'fallback', 'removed'] as const) {
  test(`native queue mutation preserves a sibling's durable tail and retry state: ${outcome}`, async t => {
    const fx = await pressureRaceFixture(t, { secondWall: true, fallback: true, attemptLimit: outcome === 'fallback' ? 2 : 5 }, async () => {
      fx.selected.writeFixtureQueue([
        ...(outcome === 'removed' ? [] : [{ ...exactPair[0], attempts: 1 }]), wallPair,
      ]);
      return outcome === 'landing' ? acceptedMerge : outcome === 'fallback' ? refusalMerge : rejectedMerge;
    });
    await fx.queue();
    await fx.manager.tick();
    const next = outcome === 'fallback'
      ? { ...exactPair[0], attempts: 2, lastOutcome: 'refusal', lastStopReason: 'refusal', hadRefusal: true, fallbackModel: true }
      : { ...exactPair[0], attempts: 2, lastOutcome: 'incomplete', lastStopReason: 'max_tokens', hadNonRefusal: true };
    assert.deepEqual(fx.selected.persistedQueue(), outcome === 'landing' || outcome === 'removed' ? [wallPair] : [next, wallPair]);
    assert.deepEqual(fx.selected.liveQueue(), fx.selected.persistedQueue());
  });
}

test('clearing a quarantine by key preserves sibling additions and deletions', async t => {
  const fx = await pressureRaceFixture(t, { secondWall: true }, async () => assert.fail('no provider'));
  const clear = { ...providerRecord(2, exactPair[0]!.sourceIds), lastOutcome: 'topology_violation' };
  const removed = providerRecord(2, ['older-a', 'older-b']);
  const sibling = providerRecord(3, wallPair.sourceIds);
  fx.selected.writeFixtureQuarantine([clear, removed]);
  fx.selected.getMergeQuarantineStatus();
  fx.selected.writeFixtureQuarantine([clear, sibling]);
  fx.selected.clearMergeQuarantine(clear.key);
  assert.deepEqual(fx.selected.persistedQuarantine(), [sibling]);
  assert.deepEqual(fx.selected.getMergeQuarantineStatus().records, [sibling]);
  fx.selected.clearMergeQuarantine(sibling.key);
  assert.deepEqual(fx.selected.persistedQuarantine(), []);
  assert.deepEqual(fx.selected.persistedQueue(), [wallPair], 'an unseen provider record is explicitly retried');
});

test('quarantine sweep preserves a sibling record over summaries not yet loaded', async t => {
  const fx = await pressureRaceFixture(t, {}, async () => assert.fail('no provider'));
  const old = providerRecord(2, ['missing-a', 'missing-b']);
  const sibling = providerRecord(2, ['new-a', 'new-b']);
  fx.selected.writeFixtureQuarantine([old]);
  fx.selected.getMergeQuarantineStatus();
  const saved = fx.selected.persistedSummaries() as SummaryEntry[];
  const store = fx.manager.getStore();
  const slot = (fx.selected as unknown as { summariesStateId: string }).summariesStateId;
  store.setStateJson(slot, [...saved, ...sibling.sourceIds.map(id => ({ ...saved.at(-1), id }))]);
  fx.selected.writeFixtureQuarantine([old, sibling]);
  fx.selected.sweepFixtureQuarantine();
  assert.deepEqual(fx.selected.persistedQuarantine(), [sibling]);
});

test('quarantine after exhaustion preserves a sibling write since landing authorization', async t => {
  const fx = await pressureRaceFixture(t, { secondWall: true, attemptLimit: 1 }, async () => rejectedMerge);
  await fx.queue();
  const sibling = providerRecord(3, wallPair.sourceIds);
  const warn = console.warn.bind(console);
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    if (String(args[0]).includes('merge response rejected')) fx.selected.writeFixtureQuarantine([sibling]);
    warn(...args);
  });
  await fx.manager.tick();
  assert.deepEqual(fx.selected.getMergeQuarantineStatus().records.map(r => r.key), [
    sibling.key, providerRecord(2, exactPair[0]!.sourceIds).key,
  ]);
});

for (const field of ['text', 'provenance', 'local edit', 'missing slot'] as const) {
  test(`merge cannot land after its durable lineage changes: ${field}`, async t => {
    const fx = await pressureRaceFixture(t, {}, async () => {
      if (field === 'text') {
        fx.selected.editFixtureSummary('L1-a', { content: 'sibling correction' }, true);
      } else if (field === 'provenance') {
        fx.selected.editFixtureSummary('L1-a', { provenance: { stopReason: 'end_turn', requestHash: 'new-provenance' } }, true);
      } else if (field === 'local edit') {
        fx.manager.editSummaryText('L1-a', 'local correction', { by: 'operator' }, { apply: true });
      } else {
        const slot = (fx.selected as unknown as { summariesStateId: string }).summariesStateId;
        fx.manager.getStore().setStateJson(slot, null);
      }
      return acceptedMerge;
    });
    await fx.queue();
    await fx.manager.tick();
    assert.equal(fx.selected.getSummary('L1-a')?.mergedInto, undefined);
    if (field === 'missing slot') assert.equal(fx.selected.persistedSummaries(), null);
    else {
      const summary = (fx.selected.persistedSummaries() as SummaryEntry[]).find(s => s.id === 'L1-a')!;
      if (field === 'text') assert.equal(summary.content, 'sibling correction');
      if (field === 'provenance') assert.equal(summary.provenance?.requestHash, 'new-provenance');
      if (field === 'local edit') assert.equal(summary.content, 'local correction');
    }
    assert.equal(fx.selected.getMergeQuarantineStatus().records[0]?.lastOutcome, 'lineage_unverifiable');
  });
}

test('a source changed in memory only does not merge', async t => {
  const fx = await pressureRaceFixture(t, {}, async () => acceptedMerge);
  await fx.queue();
  (fx.selected as unknown as { summaryById(id: string): SummaryEntry }).summaryById('L1-a').content = 'never written';
  await fx.manager.tick();
  assert.equal((fx.selected.persistedSummaries() as SummaryEntry[]).find(s => s.id === 'L1-a')!.mergedInto, undefined);
  assert.equal(fx.selected.getMergeQuarantineStatus().records[0]?.lastOutcome, 'lineage_unverifiable');
});

test('discarding a refused head preserves the rotation of surviving merges', async t => {
  const transient = new Error('rotate fixture');
  const fx = await pressureRaceFixture(t, { secondWall: true }, async () => { throw transient; });
  await fx.queue();
  fx.selected.queueFixtureL3(...wallPair.sourceIds);
  const add = (text: string) => fx.manager.addMessage('user', [{ type: 'text', text }]);
  fx.selected.seedWall(add('f'), add('g'), undefined, 'third');
  fx.selected.seedWall(add('h'), add('i'), undefined, 'fourth');
  const later = { level: 3, sourceIds: ['L2-third', 'L2-fourth'] };
  fx.selected.queueFixtureL3('L2-third', 'L2-fourth');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await assert.rejects(fx.manager.tick(), transient);
  assert.deepEqual(fx.selected.queued(), [wallPair, later, ...exactPair]);
  fx.selected.writeFixtureQuarantine([providerRecord(3, wallPair.sourceIds)]);
  t.mock.timers.setTime(Date.now() + AutobiographicalStrategy.COMPRESSION_PAUSE_BASE_MS + 1);
  await fx.manager.tick();
  assert.deepEqual(fx.selected.queued(), [later, ...exactPair]);
  assert.deepEqual(fx.selected.persistedQueue(), [...exactPair, later]);
});

test('threshold production skips a live-leaf gap and merges the legal group in the same run', async t => {
  const fx = await nestedDeletionFixture(t);
  fx.selected.writeFixtureQueue([]);
  const [a, , c, d, e, f] = ['a', 'gap', 'c', 'd', 'e', 'f'].map(text =>
    fx.manager.addMessage('user', [{ type: 'text', text }]));
  fx.selected.seedL1('bad', [a!, c!]);
  fx.selected.seedL1('second', d!);
  fx.selected.seedL1('third', e!);
  fx.selected.seedL1('fourth', f!);
  // Refresh the run geometry without arranging or authorizing the group by hand.
  fx.selected.auditStoreTopology(visibleRows(fx.manager));
  fx.selected.pickAtThreshold(2);
  assert.deepEqual(fx.selected.queued().find(q => q.level === 2)?.sourceIds, ['second', 'third', 'fourth']);
  fx.selected.offerExact(2, ['bad', 'second'], a!, d!);
  assert.deepEqual(fx.selected.persistedQueue(), [{ level: 2, sourceIds: ['second', 'third', 'fourth'] }]);
  await fx.manager.tick();
  assert.equal(fx.calls(), 1);
  const parent = fx.selected.getSummary('third')?.mergedInto;
  assert.ok(parent);
  assert.equal(fx.selected.getSummary('second')?.mergedInto, parent);
  assert.deepEqual(fx.selected.getMergeQuarantineStatus().records, []);
});

for (const mode of ['legacy', 'presented'] as const) {
  test(`historical interior child order preserves provable ownership in the ${mode} view`, async t => {
    const fx = await nestedDeletionFixture(t, { extraLeaves: true });
    const [x, y] = fx.extra as [string, string];
    fx.selected.editFixtureSummary('L1-left-a', { sourceIds: [fx.a], sourceRange: { first: fx.a, last: fx.a } });
    fx.selected.seedL1('L1-left-x', x, 'L2-left');
    fx.selected.seedL1('L1-left-y', [y, fx.b], 'L2-left');
    const archivedOrder = ['L1-left-a', 'L1-left-y', 'L1-left-x', 'L1-left-b'];
    fx.selected.editFixtureSummary('L2-left', { sourceIds: archivedOrder });
    if (mode === 'presented') fx.manager.presentRows([]);
    await fx.manager.tick();
    assert.equal(fx.calls(), 1);
    assert.ok(fx.landed());
    assert.deepEqual(fx.selected.getSummary('L2-left')?.sourceIds, archivedOrder, 'the archive is not reordered');
  });
}

test('the loader repairs a null historical alias without blocking a subsequent merge', async t => {
  const fx = await nestedDeletionFixture(t);
  fx.selected.editFixtureSummary('L1-left-a', { parentId: null } as unknown as Partial<SummaryEntry>);
  const store = fx.manager.getStore();
  const view = store.view(store.currentBranch().name);
  const other = new PressureStrategy({ hierarchical: true, mergeThreshold: 6, autoTickOnNewMessage: false, compressionModel: 'mock' });
  let calls = 0;
  const sibling = await ContextManager.open({ store: view, strategy: other,
    viewFilter: message => !message.content.some(block => block.type === 'text' && block.text === 'HIDDEN'),
    membrane: { complete: async () => { calls++; return acceptedMerge; } } as never });
  t.after(() => { sibling.close(); view.close(); });
  assert.equal(other.getSummary('L1-left-a')?.parentId, null);
  assert.equal(other.getSummary('L1-left-a')?.mergedInto, 'L2-left');
  await sibling.tick();
  assert.equal(calls, 1);
  assert.ok(other.getSummary('L2-left')?.mergedInto);
});

test('enqueue reconciliation does not import unreadable or missing-source entries', async t => {
  const fx = await pressureRaceFixture(t, { secondWall: true }, async () => acceptedMerge);
  fx.selected.writeFixtureQueue([null, { level: 2, sourceIds: 1 }, { level: 2, sourceIds: ['absent'] }, wallPair]);
  await fx.manager.compile(fx.grace);
  assert.deepEqual(fx.selected.queued(), [wallPair, ...exactPair]);
  assert.deepEqual(fx.selected.persistedQueue(), [wallPair, ...exactPair]);
});

for (const outcome of ['response', 'request error'] as const) {
  test(`terminal merge rejection is counted despite a late compression hold: ${outcome}`, async t => {
    let calls = 0;
    const fx = await pressureRaceFixture(t, { attemptLimit: 1 }, async () => {
      calls++;
      fx.manager.holdCompression(fx.first);
      if (outcome === 'request error') throw carrierRejection(); // this prompt has no carrier fallback
      return rejectedMerge;
    });
    await fx.queue();
    await fx.manager.tick();
    assert.equal(calls, 1);
    assert.deepEqual(fx.selected.persistedQueue(), []);
    assert.equal(fx.selected.getMergeQuarantineStatus().records[0]?.attempts, 1);
    assert.equal(fx.selected.getSummary('L1-a')?.mergedInto, undefined);
  });
}

for (const timing of ['not sent', 'answer discarded', 'retry refused'] as const) {
  test(`merge receipt distinguishes authorization exits: ${timing}`, async t => {
    let calls = 0;
    const fx = await pressureRaceFixture(t, { carrier: true, gap: true }, async () => {
      calls++;
      if (timing === 'retry refused') throw carrierRejection();
      if (timing === 'answer discarded') reveal();
      return acceptedMerge;
    });
    const reveal = () => fx.manager.editMessage(fx.gap!, [{ type: 'text', text: 'VISIBLE' }]);
    const dir = mkdtempSync('./test-kv-merge-receipt-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = `${dir}/calls.jsonl`;
    const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = path;
    t.after(() => {
      if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
    });
    await fx.queue();
    if (timing === 'not sent') fx.selected.prepareHook = reveal;
    if (timing === 'retry refused') {
      const error = console.error.bind(console);
      let atRetry = false;
      t.mock.method(console, 'error', (...args: unknown[]) => {
        if (String(args[0]).includes('transport rejected reasoning carriers')) {
          atRetry = true;
          reveal(); // after the first rejection recheck, before retry dispatch
        }
        error(...args);
      });
      await fx.manager.tick();
      assert.equal(atRetry, true);
    } else await fx.manager.tick();
    assert.equal(calls, timing === 'not sent' ? 0 : 1);
    assert.equal(fx.selected.getSummary('L1-a')?.mergedInto, undefined);
    const receipt = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .find(line => line.operation === 'merge_l2' && line.event === undefined);
    assert.equal(receipt?.metadata.sends, calls);
    assert.equal(receipt?.metadata.discard_reason, 'topology_violation');
  });
}

test('provider quarantine holds only when the normalized group still has valid ownership', async t => {
  const fx = await nestedDeletionFixture(t);
  const record = providerRecord(3, ['L2-right', 'L2-left']);
  fx.selected.writeFixtureQuarantine([record]);
  fx.selected.auditStoreTopology(visibleRows(fx.manager));
  // The valid historical record must hold even if its order is reversed.
  assert.deepEqual([...fx.selected.heldFixtureSources()], record.sourceIds);
  fx.selected.editFixtureSummary('L1-left-a', { mergedInto: 'L2-right' });
  assert.deepEqual([...fx.selected.heldFixtureSources()], [], 'an ambiguous subtree cannot veto other groups');
  assert.deepEqual(fx.selected.persistedQuarantine(), [record], 'provider record remains inspectable');
});

test('an explicitly empty topology audit never uses chunk order for hidden rows', async t => {
  const fx = await nestedDeletionFixture(t);
  fx.selected.editFixtureSummary('L1-left-a', { sourceIds: [fx.a, fx.c], sourceRange: { first: fx.a, last: fx.c } });
  const listing = [{ id: fx.a }, { id: fx.b }, { id: fx.c }, { id: fx.d }, { id: fx.e }];
  // Control the chunk order independently of the filtered listing.
  const internals = fx.selected as unknown as { chunks: Array<{ messages: { id: string }[]; summaryId?: string }> };
  internals.chunks = [{ messages: listing }];
  assert.ok(fx.selected.auditStoreTopology(listing).length > 0, 'premise: there is a hole in the full listing');
  assert.deepEqual(fx.selected.auditStoreTopology([]), []);
});

for (const forest of ['strict', 'preserve', 'treeify'] as const) {
  test(`next compile selects the merged parent after interior endpoint deletion: ${forest}`, async t => {
    const dir = mkdtempSync('./test-kv-deleted-endpoint-');
    const selected = new PressureStrategy({ hierarchical: true, autoTickOnNewMessage: false,
      adaptiveResolution: true, speculativeProduction: false, foldingStrategy: 'kv-unified',
      kvUnified: { ...KV_UNIFIED, preserveGapBearingSummaries: forest === 'preserve',
        treeifyNonContiguousSummaries: forest === 'treeify' },
      mergeThreshold: 6, compressionModel: 'mock', headWindowTokens: 0, recentWindowTokens: 35,
    });
    const manager = await ContextManager.open({ path: `${dir}/store`, strategy: selected,
      membrane: { complete: async () => acceptedMerge } as never,
      viewFilter: message => !message.content.some(block => block.type === 'text' && block.text === 'HIDDEN'),
    });
    t.after(() => { manager.close(); rmSync(dir, { recursive: true, force: true }); });
    const add = (text: string) => manager.addMessage('user', [{ type: 'text', text: text + ' raw '.repeat(300) }]);
    const a = add('a'), b = add('b'), c = add('c'), d = add('d'), e = add('e');
    manager.addMessage('user', [{ type: 'text', text: 'recent turn' }]);
    selected.seedWall([a, b], c, undefined, 'left');
    selected.seedWall(d, e, undefined, 'right');
    for (const id of ['L2-left', 'L2-right']) selected.editFixtureSummary(id, { content: 'memory '.repeat(150), tokens: 150 });
    selected.queueFixtureL3();
    manager.editMessage(b, [{ type: 'text', text: 'HIDDEN' }]);
    await manager.tick();
    const parent = selected.getSummary('L2-left')?.mergedInto;
    assert.ok(parent);
    const plan = manager.previewContext(pressureBudget(75));
    assert.ok(plan?.fits, JSON.stringify(plan));
    for (const leaf of [a, c, d, e]) assert.equal(plan.resolutions[leaf], 3);
    await manager.compile(pressureBudget(75));
  });
}
