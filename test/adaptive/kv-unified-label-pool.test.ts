import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LabelPool, bucketRepresentatives, compose, coverApproximationPool, type Delta, type Label } from '../../src/adaptive/kv-unified-subtree.js';

function randomFrom(seed: number): () => number {
  let state = (seed * 2654435761) >>> 0 || 1;
  return () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

// The rows are only a faster way to write the pruning down: the labels
// that stay, their order and their envelopes are the ones that come out when
// every label is an object and goes into its grid cell one by one.
test('a composition pruned in rows leaves the labels that pruning one by one leaves', () => {
  let taken = 0, left = 0, ties = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const random = randomFrom(seed), upTo = (n: number) => Math.floor(random() * n);
    // Few different values make ties; fractions make sums that depend on their order.
    const value = seed % 2 ? () => 10 * upTo(12) : () => random() * 120;
    const envelope = () => ({ token: value(), continuity: value(), fidelity: value(), cache: value() });
    const cacheRelevant = seed % 3 > 0, maxTokens = 60 + upTo(200), cell = 20 + upTo(100);
    const incoming: Label[] = Array.from({ length: 1 + upTo(60) }, (_, i) => ({
      tokens: value(), extension: value(), continuity: value(), fidelity: value(), pending: [], approximation: envelope(),
      cache: { intact: false, matchedUnits: 0, cachedTokens: upTo(2), cachedUnits: upTo(2) }, trace: { parent: null, ids: [`in${upTo(8)}`], level: i % 2 },
    }));
    const deltas: Delta[] = Array.from({ length: 1 + upTo(60) }, () => ({
      tokens: value(), extension: value(), continuity: value(), fidelity: value(), exitIntact: false, units: 0, marker: null, approximation: envelope(),
      trace: { parent: null, ids: [`under${upTo(8)}`], level: 1 },
    }));
    const cacheKey = (label: Label) => cacheRelevant ? `${label.cache.cachedUnits}:${label.cache.cachedTokens}` : '';
    const signature = (label: Label) => JSON.stringify(label.trace);
    const order = (a: Label, b: Label) => {
      const byNumbers = a.fidelity - b.fidelity || a.continuity - b.continuity || a.tokens - b.tokens || (cacheRelevant ? b.extension - a.extension : 0);
      if (!byNumbers && a !== b) ties++;
      return byNumbers || signature(a).localeCompare(signature(b));
    };

    const oneByOne = (labels: readonly Label[]) => {
      const groups = new Map<string, Label[]>();
      for (const label of labels) {
        if (label.tokens > maxTokens) continue;
        const key = [cacheKey(label), Math.ceil(label.tokens / cell), Math.floor(label.continuity / cell), Math.floor(label.fidelity / (2 * cell))].join('/');
        const group = groups.get(key);
        if (group) group.push(label); else groups.set(key, [label]);
      }
      return [...groups.values()].flatMap((group) => group.length === 1 ? group
        : coverApproximationPool(group, bucketRepresentatives(group, cacheRelevant, order), cacheRelevant));
    };

    // Pruned halfway and again at the end, as a composition over the ceiling is.
    const pool = new LabelPool({ maxTokens, tBucket: cell, kBucket: cell, fBucket: 2 * cell, cacheRelevant, cacheKey, signature });
    let expected: Label[] = [];
    incoming.forEach((label, i) => {
      if (i % 5 === 0) { pool.add(label); expected.push(label); taken++; }
      pool.addAll(label, deltas);
      expected.push(...deltas.map((delta) => compose(label, delta)));
      taken += deltas.length;
      assert.equal(pool.pushed, expected.length);
      if (i !== Math.floor(incoming.length / 2) && i !== incoming.length - 1) return;
      assert.equal(pool.prune(), true);
      expected = oneByOne(expected);
      assert.equal(pool.stored, expected.length, `pool ${seed}`);
    });
    assert.deepEqual(pool.take(), expected, `pool ${seed}`);
    assert.deepEqual(pool.take(), []);
    left += expected.length;
  }
  assert.ok(left < taken / 2, `most labels go: ${left} of ${taken} left`);
  assert.ok(ties > 100, `labels alike in every number: ${ties}`);
});
