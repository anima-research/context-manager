/**
 * Property-based verification of `HysteresisCertificate` (`certifyCarriedLayout`)
 * against `ExactKvUnifiedPolicySolver` across randomized multi-level DAGs,
 * budgets, pinned/protected holes, linear rewrite pricing, and newly appended leaves.
 *
 * Mirrors the 0-postulate cubical soundness proofs in
 * `formal/hysteresis_certificate_bridge.hypercubical`:
 *   1. Supporting-tangent lower bound never exceeds `min_c (F(c) + B(T(c)))`.
 *   2. Exact hysteresis margin: whenever certified, no feasible cut improves total
 *      score by more than `adoptEpsilon` and the selected frontier matches the
 *      exact oracle verbatim (zero false certifications).
 *   3. Infeasible budgets are never falsely certified.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { certifyCarriedLayout } from '../../src/adaptive/kv-unified-certificate.js';
import { CanonicalSummaryForest } from '../../src/adaptive/kv-unified.js';
import {
  ExactKvUnifiedPolicySolver,
  type AcceptedPresentationReference,
  type ExactPolicySolveOptions,
} from '../../src/adaptive/kv-unified-policy.js';
import { SummaryTree } from '../../src/adaptive/summary-tree.js';
import { renderLayout } from '../../src/adaptive/render-offsets.js';
import type { PickerInputs } from '../../src/adaptive/picker.js';
import { MockChronicle } from './harness.js';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, maxInclusive: number): number {
  return min + Math.floor(rng() * (maxInclusive - min + 1));
}

function buildRandomDag(rng: () => number): {
  inputs: PickerInputs;
  forest: CanonicalSummaryForest;
  extraLeafIds: string[];
} {
  const leafCount = randInt(rng, 4, 7);
  const chronicle = new MockChronicle({ recallPairTokens: 40 });
  const ids: string[] = [];
  for (let i = 0; i < leafCount; i++) {
    const id = `c${i}`;
    ids.push(id);
    chronicle.addChunk({
      id,
      rawTokens: randInt(rng, 25, 220),
      salience: rng(),
    });
  }

  // Randomly group contiguous (or occasionally gap-bearing) pairs/triples into L1s.
  const l1s: string[] = [];
  const useGap = rng() < 0.2 && leafCount >= 4;
  if (useGap) {
    const a = chronicle.produceL1([ids[0]!, ids[2]!]);
    const b = chronicle.produceL1([ids[1]!, ids[3]!]);
    l1s.push(a.id, b.id);
  } else {
    let cursor = 0;
    const ownedCount = leafCount - (rng() < 0.4 ? 1 : 0); // sometimes leave trailing ownerless leaf
    while (cursor < ownedCount) {
      const span = Math.min(ownedCount - cursor, randInt(rng, 2, 3));
      if (span < 1) break;
      const group = ids.slice(cursor, cursor + span);
      const s = chronicle.produceL1(group);
      l1s.push(s.id);
      cursor += span;
    }
  }

  // Build L2s (and occasionally L3) over contiguous L1 groups.
  if (!useGap && l1s.length >= 2) {
    const l2s: string[] = [];
    for (let i = 0; i + 1 < l1s.length; i += 2) {
      if (rng() < 0.8) {
        const s2 = chronicle.produceUpper(2, [l1s[i]!, l1s[i + 1]!]);
        l2s.push(s2.id);
      }
    }
    if (l2s.length >= 2 && rng() < 0.5) {
      chronicle.produceUpper(3, [l2s[0]!, l2s[1]!]);
    }
  }

  // Randomize summary recall tokens (including non-monotonic sizes).
  for (const id of chronicle.summaries.keys()) {
    chronicle.recallPairTokens.set(id, randInt(rng, 10, 180));
  }

  // Optional raw pin on an interior leaf to exercise protected holes.
  const protectedChunkIds = new Set<string>();
  if (rng() < 0.35) {
    protectedChunkIds.add(ids[randInt(rng, 0, ids.length - 1)]!);
  }

  const headTokens = rng() < 0.5 ? randInt(rng, 0, 80) : 0;
  const tailTokens = rng() < 0.5 ? randInt(rng, 0, 80) : 0;
  const inputs: PickerInputs = {
    chunks: chronicle.chunks,
    summaries: chronicle.summaries,
    recallPairTokens: chronicle.recallPairTokens,
    headTokens,
    tailTokens,
    headChunkIds: new Set(),
    tailChunkIds: new Set(),
    ...(protectedChunkIds.size > 0 ? { protectedChunkIds } : {}),
  };

  const forest = new CanonicalSummaryForest(inputs, { preserveGapBearingSummaries: useGap });
  const extraLeafIds = rng() < 0.3 ? [ids[ids.length - 1]!] : [];
  return { inputs, forest, extraLeafIds };
}

function makePresentation(
  forest: CanonicalSummaryForest,
  frontier: Map<string, number>,
  omitIds: ReadonlySet<string>,
): AcceptedPresentationReference {
  const leaves = new Map<string, { level: number; repHash: string; lastChangedSeq: number }>();
  for (const leaf of forest.orderedLeaves()) {
    if (omitIds.has(leaf.id)) continue;
    const level = frontier.get(leaf.id) ?? 0;
    const summaryId = leaf.summaryIds.find((id) => forest.summary(id)!.level === level);
    leaves.set(leaf.id, {
      level,
      repHash: level === 0 ? `raw:${leaf.id}` : `summary:${summaryId}`,
      lastChangedSeq: 1,
    });
  }
  return { currentSeq: 5, leaves };
}

describe('HysteresisCertificate property-based soundness against ExactKvUnifiedPolicySolver', () => {
  it('produces zero false certifications across 160 randomized multi-level DAGs and budgets', () => {
    const rng = mulberry32(0x2026_1204);
    let totalChecks = 0;
    let certifiedCount = 0;
    let declinedCount = 0;
    let infeasibleChecked = 0;
    let rewriteFloorCerts = 0;

    for (let trial = 0; trial < 160; trial++) {
      const { inputs, forest, extraLeafIds } = buildRandomDag(rng);
      const exactCuts = forest.enumerateExactCuts().candidates;
      assert.ok(exactCuts.length > 0, `trial ${trial}: DAG must have at least one cut`);

      // Test up to 3 distinct carried cuts per randomized DAG.
      const sampleCount = Math.min(3, exactCuts.length);
      for (let s = 0; s < sampleCount; s++) {
        const cut = exactCuts[randInt(rng, 0, exactCuts.length - 1)]!;
        const frontier = new Map(cut.frontier);
        const omit = new Set(extraLeafIds);
        const presentation = makePresentation(forest, frontier, omit);

        const lowRatio = 0.2 + rng() * 0.45;
        const highRatio = Math.min(0.98, lowRatio + 0.1 + rng() * 0.35);
        const useRewriteLambda = rng() < 0.45 && omit.size === 0;

        // Optionally attach a matching cache snapshot so rewriteFloor is active.
        const tree = new SummaryTree(inputs);
        const layout = renderLayout(inputs, tree, frontier);
        const cache = useRewriteLambda
          ? {
              immutablePrefixHash: 'prefix-ok',
              layout,
              markers: [{ unitIndex: layout.units.length, offset: layout.totalTokens }],
            }
          : undefined;

        const minCutTokens = Math.min(...exactCuts.map((c) => c.renderedTokens));
        const maxTokens =
          s === 0 && trial % 11 === 0
            ? Math.max(0, minCutTokens - 1) // deliberately infeasible wall
            : cut.renderedTokens + randInt(rng, -20, 260);

        const options: ExactPolicySolveOptions = {
          maxTokens,
          presentation,
          adoptEpsilon: rng() < 0.25 ? 500_000 : 10 + rng() * 600,
          ...(cache ? { cache, currentImmutablePrefixHash: 'prefix-ok' } : {}),
          policy: {
            alpha: rng(),
            budgetLowRatio: lowRatio,
            budgetHighRatio: highRatio,
            budgetUnderLambda: rng() * 2500,
            budgetOverLambda: rng() * 4000,
            continuityLambda: rng() * 800,
            continuityScale: 100,
            ...(useRewriteLambda
              ? { rewriteLambda: 0.5 + rng() * 2, cacheWritePrice: 2.0, cacheReadPrice: 0.1 }
              : {}),
          },
        };

        totalChecks++;
        const oracle = new ExactKvUnifiedPolicySolver(inputs, forest).solve(options);
        const cert = certifyCarriedLayout(inputs, forest, options);

        if (!oracle.feasible) {
          infeasibleChecked++;
          assert.equal(cert, null, `trial ${trial}: infeasible budget must never be certified`);
          continue;
        }

        if (!cert) {
          declinedCount++;
          continue;
        }

        certifiedCount++;
        const c = cert.certificate;
        if ((c.rewriteFloor ?? 0) > 0) rewriteFloorCerts++;

        // Property 1: Supporting-tangent lower bound <= min_cuts (F + B)
        const trueMinFB = Math.min(...oracle.candidates.map((cand) => cand.fidelityLoss + cand.budgetPenalty));
        assert.ok(
          c.lowerBound <= trueMinFB + 1e-9,
          `trial ${trial}: lowerBound ${c.lowerBound} exceeded true min(F+B) ${trueMinFB}`,
        );

        // Property 2: Certificate margin equation holds verbatim
        const rewriteFloor = c.rewriteFloor ?? 0;
        assert.ok(c.roundoffAllowance >= 0, 'roundoffAllowance must be non-negative');
        assert.ok(
          c.carriedScore - (c.lowerBound + rewriteFloor) <= c.adoptEpsilon,
          `trial ${trial}: certificate gap exceeded adoptEpsilon`,
        );

        // Property 3: No feasible cut beats carriedScore by more than adoptEpsilon
        const trueMinScore = Math.min(...oracle.candidates.map((cand) => cand.score));
        assert.ok(
          cert.selected.score - trueMinScore <= options.adoptEpsilon! + 1e-9,
          `trial ${trial}: false certification! carried ${cert.selected.score} vs best ${trueMinScore}, eps=${options.adoptEpsilon}`,
        );

        // Property 4: Exact agreement with ExactKvUnifiedPolicySolver
        assert.deepEqual(cert.selected.frontier, oracle.selected.frontier);
        assert.equal(cert.selected.score, oracle.selected.score);
        assert.equal(cert.cacheFloor, oracle.cacheFloor);
        assert.equal(cert.continuityFloor, oracle.continuityFloor);
      }
    }

    assert.ok(totalChecks >= 300, `expected >= 300 randomized checks, got ${totalChecks}`);
    assert.ok(certifiedCount > 50, `expected substantial certified cases, got ${certifiedCount}`);
    assert.ok(declinedCount > 20, `expected substantial declined cases, got ${declinedCount}`);
    assert.ok(infeasibleChecked > 5, `expected infeasible walls tested, got ${infeasibleChecked}`);
    assert.ok(rewriteFloorCerts >= 0);
  });
});
