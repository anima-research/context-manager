/**
 * Focused regression tests for issues #489, #498, and #510:
 *   - #489: npm package `files` excludes compiled tests (`dist/test`) and scripts (`dist/scripts`).
 *   - #498: `deliverPresentedUnheard()` does not drop rows queued by a re-entrant read of the window.
 *   - #510: deleting the first or last message under a queued L1 classifies the merge refusal as
 *           `lineage_unverifiable` (non-critical) rather than `topology_violation` (`critical`),
 *           while genuine crossed-ownership refusals remain `critical`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ContextManager } from '../src/context-manager.js';
import { AutobiographicalStrategy } from '../src/strategies/autobiographical.js';
import { observeStoreBranch } from '../src/branch-generation.js';
import type { StoredMessage } from '../src/types/index.js';
import type { SummaryEntry } from '../src/types/strategy.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('#489: npm package excludes compiled tests', () => {
  it('package.json files ships dist/src and src, never dist/test or dist/scripts', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      files?: string[];
      main?: string;
      types?: string;
    };
    assert.ok(Array.isArray(pkg.files), 'package.json must declare files');
    assert.ok(pkg.files.includes('dist/src'), 'must include compiled dist/src');
    assert.ok(pkg.files.includes('src'), 'must include TypeScript src');
    assert.ok(!pkg.files.includes('dist'), 'must not include all of dist (would ship dist/test)');
    assert.ok(!pkg.files.some((entry) => entry.includes('test')), 'must not include test paths');
    assert.equal(pkg.main, 'dist/src/index.js');
    assert.equal(pkg.types, 'dist/src/index.d.ts');
  });
});

describe('#498: presentation drain preserves rows queued by a re-entrant read of the window', () => {
  function msg(id: string, sequence: number): StoredMessage {
    return {
      id,
      sequence,
      participant: 'User',
      content: [{ type: 'text', text: id }],
      timestamp: new Date(1_700_000_000_000 + sequence * 1000),
      metadata: {},
    };
  }

  function makeDrainHarness(initial: StoredMessage[], onGetAll?: (harness: any) => void) {
    const heard: string[] = [];
    const diagLines: string[] = [];
    const rows = [...initial];
    let closed = false;

    const harness = Object.create(ContextManager.prototype) as any;
    harness.closed = false;
    harness.initializationAttempt = 1;
    harness.initializedAttempt = 1;
    harness.deliveringUnheard = false;
    harness.drainingRetracted = false;
    harness.drainingPresented = false;
    harness.retractedUnheard = [];
    harness.presentedUnheard = new Map<string, boolean>();
    harness.presentationObservationFailing = false;
    harness.diag = {
      error: (...args: unknown[]) => diagLines.push(args.map(String).join(' ')),
      warn: (...args: unknown[]) => diagLines.push(args.map(String).join(' ')),
    };
    harness.strategy = {
      name: 'probe',
      onPresented(delivered: StoredMessage[]) {
        for (const r of delivered) heard.push(r.id);
      },
    };
    harness.windowIndex = {
      mode: () => 'presented',
      ordinalOf: (id: string) => {
        const idx = rows.findIndex((r) => r.id === id);
        return idx >= 0 ? idx : undefined;
      },
    };
    harness.presentedMessageView = () => ({
      getAll: () => {
        onGetAll?.(harness);
        return [...rows];
      },
    });
    harness.createStrategyContext = () => ({});
    harness.hookScope = () => ({ branch: 'main', attempt: 1, strategy: harness.strategy });
    harness.inHookScope = () => !closed;

    return { harness, rows, heard, diagLines, setClosed: (v: boolean) => { closed = v; harness.closed = v; } };
  }

  it('delivers a row queued re-entrantly during presentedMessageView().getAll()', () => {
    const m1 = msg('m1', 1);
    const m2 = msg('m2', 2);
    let injected = false;
    const { harness, rows, heard } = makeDrainHarness([m1], (h) => {
      if (!injected) {
        injected = true;
        rows.push(m2);
        // Simulate a re-entrant presentation notification while the retry window is being read.
        h.notifyPresented([m2], false);
      }
    });

    harness.presentedUnheard.set(m1.id, false);
    harness.deliverUnheard();

    assert.deepEqual(heard, ['m1', 'm2'], 're-entrantly queued row m2 must not be dropped');
    assert.equal(harness.presentedUnheard.size, 0);
    assert.equal(harness.drainingPresented, false);
  });

  it('retains both original and re-entrantly queued rows if the window read throws', () => {
    const m1 = msg('m1', 1);
    const m2 = msg('m2', 2);
    let attempts = 0;
    const { harness, rows, heard } = makeDrainHarness([m1], (h) => {
      attempts++;
      if (attempts === 1) {
        rows.push(m2);
        h.notifyPresented([m2], false);
        throw new Error('transient window read error');
      }
    });

    harness.presentedUnheard.set(m1.id, false);
    harness.deliverUnheard();

    assert.deepEqual(heard, [], 'no delivery on failed read');
    assert.equal(harness.presentedUnheard.has('m1'), true, 'original row restored');
    assert.equal(harness.presentedUnheard.has('m2'), true, 're-entrant row preserved');
    assert.equal(harness.drainingPresented, false);

    // Subsequent drain delivers both rows in order.
    harness.deliverUnheard();
    assert.deepEqual(heard, ['m1', 'm2']);
    assert.equal(harness.presentedUnheard.size, 0);
  });
});

describe('#510: deleting first or last message under a queued L1 does not pin health at critical', () => {
  function makeL1(id: string, sourceIds: string[]): SummaryEntry {
    return {
      id,
      level: 1,
      content: `summary ${id}`,
      tokens: 20,
      sourceLevel: 0,
      sourceIds,
      sourceRange: { first: sourceIds[0]!, last: sourceIds.at(-1)! },
      created: Date.now(),
    };
  }

  function makeStrategyWithQueuedL1s(summaries: SummaryEntry[], liveListing: string[]) {
    const strategy = new AutobiographicalStrategy({
      hierarchical: true,
      mergeThreshold: 2,
      autoTickOnNewMessage: false,
      compressionModel: 'mock',
    }) as any;
    const slots = new Map<string, unknown>();
    slots.set(strategy.summariesStateId, summaries);
    slots.set(strategy.mergeQueueStateId, [{ level: 2, sourceIds: summaries.map((s) => s.id) }]);
    slots.set(strategy.mergeQuarantineStateId, []);
    const mockStore = {
      currentBranch: () => ({ id: 'b1', name: 'main' }),
      getStateJson: (k: string) => (slots.has(k) ? structuredClone(slots.get(k)) : null),
      setStateJson: (k: string, v: unknown) => slots.set(k, structuredClone(v)),
    };
    strategy.store = mockStore;
    strategy.loadedBranchIdentity = {
      store: mockStore,
      namespace: strategy.ns,
      strategyGeneration: strategy.compressionBranchGeneration,
      ...observeStoreBranch(mockStore as never),
    };
    strategy.summaries = summaries;
    strategy.chunkRecords = [];
    strategy.chunks = [];
    strategy.mergeQueue = [{ level: 2, sourceIds: summaries.map((s) => s.id) }];
    strategy.diag = { error() {}, warn() {} };
    strategy.refreshStoreOrder(liveListing.map((id) => ({ id })));
    return strategy;
  }

  for (const which of ['first', 'last'] as const) {
    it(`deleting the ${which} message under a queued L1 classifies refusal as lineage_unverifiable (non-critical)`, () => {
      const s1 = makeL1('L1-a', ['m1', 'm2', 'm3']);
      const s2 = makeL1('L1-b', ['m4', 'm5', 'm6']);
      const deleted = which === 'first' ? 'm1' : 'm3';
      const liveListing = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].filter((id) => id !== deleted);
      const strategy = makeStrategyWithQueuedL1s([s1, s2], liveListing);

      const offending = new Set<string>();
      const problem = strategy.liveMergeProblem(2, [s1, s2], undefined, true, undefined, offending);
      assert.ok(problem, 'merge with deleted endpoint must still be refused');
      assert.equal(problem.outcome, 'lineage_unverifiable');
      assert.match(problem.reason, /source position unresolved/);
      assert.equal(offending.has('L1-a'), true, 'unplaced source is still marked offending for regrouping');

      strategy.refuseCrossedMerge(2, ['L1-a', 'L1-b'], problem.reason, problem.outcome);
      const debt = strategy.getCompressionDebt();
      assert.equal(debt.topologyRefusals, 0, 'deleted endpoint must not count as a topology refusal');
      assert.notEqual(debt.state, 'critical', 'compression health must not be pinned at critical');
      assert.equal(debt.state, 'degraded');
    });
  }

  it('genuine non-adjacent / crossed sources remain topology_violation and critical', () => {
    const s1 = makeL1('L1-a', ['m1', 'm2']);
    const s2 = makeL1('L1-b', ['m4', 'm5']);
    // m3 sits visibly between s1 and s2 — true non-adjacent / crossed geometry!
    const liveListing = ['m1', 'm2', 'm3', 'm4', 'm5'];
    const strategy = makeStrategyWithQueuedL1s([s1, s2], liveListing);

    const problem = strategy.liveMergeProblem(2, [s1, s2]);
    assert.ok(problem);
    assert.equal(problem.outcome, 'topology_violation');
    assert.match(problem.reason, /not adjacent in store order/);

    strategy.refuseCrossedMerge(2, ['L1-a', 'L1-b'], problem.reason, problem.outcome);
    const debt = strategy.getCompressionDebt();
    assert.equal(debt.topologyRefusals, 1);
    assert.equal(debt.state, 'critical');
  });
});
