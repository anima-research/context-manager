import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CanonicalSummaryForest } from '../../src/adaptive/kv-unified.js';
import {
  ExactKvUnifiedPolicySolver, continuityLeafBase, fidelityLeafBase, leafLossBases, normalizePolicy, type PresentedLeaf,
} from '../../src/adaptive/kv-unified-policy.js';
import type { PickerChunk } from '../../src/adaptive/picker.js';
import { renderLayout } from '../../src/adaptive/render-offsets.js';
import { KvUnifiedStrategy, type KvUnifiedReuse } from '../../src/adaptive/strategies/kv-unified.js';
import { SummaryTree } from '../../src/adaptive/summary-tree.js';
import { kvHistory } from './kv-history.js';

const budgetOf = (maxTokens: number) => ({ totalBudget: maxTokens, targetBudget: maxTokens, slack: 0 });

test('the loss factors worked out over a run of leaves are the per-leaf ones, bit for bit', () => {
  let state = 99;
  const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  for (const ageBandSteps of [0, 1, 4, 64]) for (const recencyHalfLife of [3.7, 900, 100_000]) for (const stableHalfLife of [0.5, 1, 5, 16]) {
    const policy = normalizePolicy({ ageBandSteps, continuityRecencyHalfLifeTokens: recencyHalfLife, continuityStableHalfLife: stableHalfLife });
    let sequence = 0;
    const chunks = Array.from({ length: 300 }, (_, i): PickerChunk => ({
      id: `c${i}`, sequence: sequence += random() < 0.9 ? 1 : Math.floor(random() * 50), rawTokens: random() < 0.1 ? 0 : random() * 900,
      currentResolution: 0, pinned: false, lockedByAgent: false, salience: random() < 0.5 ? undefined : random() * 1.2,
    }));
    const previous = chunks.map((): PresentedLeaf | undefined =>
      random() < 0.8 ? { level: 0, repHash: '', lastChangedSeq: Math.floor(random() * 80) } : undefined);
    const { fidelity, continuity } = leafLossBases(chunks, previous, 70, policy);
    let age = 0;
    for (let i = chunks.length - 1; i >= 0; i--) {
      const chunk = chunks[i], entry = previous[i];
      const at = `leaf ${i}, ${ageBandSteps} steps, half-lives ${recencyHalfLife} and ${stableHalfLife}`;
      assert.ok(Object.is(fidelity[i], fidelityLeafBase(chunk, sequence, policy)), `fidelity of ${at}`);
      assert.ok(Object.is(continuity[i], entry ? continuityLeafBase(chunk, entry, 70, age + chunk.rawTokens / 2, policy) : 0), `continuity of ${at}`);
      age += chunk.rawTokens;
    }
  }
});

test('over a growing history each solve prices a leaf once, and equals a cold solve and the oracle bit for bit', () => {
  const seen = { certified: 0, searched: 0, demanded: 0 };
  // Only pricing a leaf reads its salience. One proxy per chunk, so a chunk
  // the history kept is still the same object to the next solve.
  let reads = 0;
  const proxies = new WeakMap<PickerChunk, PickerChunk>();
  const counted = (chunk: PickerChunk): PickerChunk => {
    const proxy = proxies.get(chunk) ?? new Proxy(chunk, { get: (target, key) => {
      if (key === 'salience') reads++;
      return Reflect.get(target, key);
    } });
    proxies.set(chunk, proxy);
    return proxy;
  };
  for (let seed = 1; seed <= 12; seed++) {
    const reuse: KvUnifiedReuse = {};
    const history = kvHistory(seed, 40);
    for (let step = history.next(), n = 0; !step.done; n++) {
      const at = `history ${seed}, compile ${n}`;
      const { inputs, maxTokens, options } = step.value;
      const warm = new KvUnifiedStrategy({ ...options, reuse });
      const cold = new KvUnifiedStrategy({ ...options, reuse: {} });
      reads = 0;
      const chunks = inputs.chunks.map(counted);
      const solution = warm.solve({ ...inputs, chunks }, budgetOf(maxTokens));
      const solves = 1 + warm.lastTimings!.demandSolves;
      assert.ok(reads <= solves * chunks.length, `${at}: ${reads} reads of ${chunks.length} leaves in ${solves} solves`);
      const again = cold.solve(inputs, budgetOf(maxTokens));
      assert.deepEqual([...solution.frontier], [...again.frontier], at);
      assert.deepEqual(solution.produced, again.produced, at);
      assert.deepEqual(warm.lastDemandEvaluations, cold.lastDemandEvaluations, at);
      const result = warm.lastResult!;
      if (!result.feasible) { step = history.next(null); continue; }
      if (result.certificate) seen.certified++; else seen.searched++;
      if (solution.produced.length > 0) seen.demanded++;
      const { selected } = result;
      const forest = new CanonicalSummaryForest(inputs);
      assert.equal(selected.renderedTokens, forest.tokensForFrontier(selected.frontier), at);
      const oracle = new ExactKvUnifiedPolicySolver(inputs, forest).scoreCandidates(
        [{ frontier: selected.frontier, renderedTokens: selected.renderedTokens }], { ...options, maxTokens },
        { statesVisited: 0, candidatesGenerated: 1, maxCandidatesAtState: 1, terminalCandidates: 1 });
      assert.ok(oracle.feasible);
      for (const term of ['fidelityLoss', 'continuityLoss', 'cacheChurn', 'budgetPenalty'] as const) {
        assert.ok(Object.is(selected[term], oracle.selected[term]), `${term} of ${at}: ${selected[term]} against ${oracle.selected[term]}`);
      }
      if (result.cacheRelevant) assert.deepEqual(selected.layout, renderLayout(inputs, new SummaryTree(inputs), selected.frontier), at);
      assert.deepEqual(Array.from(solution.levelsBySequence!), inputs.chunks.map((chunk) => solution.frontier.get(chunk.id)), at);
      step = history.next(new Map(solution.frontier));
    }
  }
  assert.ok(seen.certified > 0 && seen.searched > 0 && seen.demanded > 0, `every path is taken: ${JSON.stringify(seen)}`);
});
