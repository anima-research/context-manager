import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LabelPool, compose, pruneLabels, type Delta, type Label } from '../../src/adaptive/kv-unified-subtree.js';

function randomFrom(seed: number): () => number {
  let state = (seed * 2654435761) >>> 0 || 1;
  return () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

// The rows are only a faster way to write the pruning down: the labels
// that stay, their order and their envelopes are the ones `pruneLabels` leaves
// when every label is an object.
test('a composition pruned in rows leaves the labels that pruning one by one leaves', () => {
  let taken = 0, left = 0, ties = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const random = randomFrom(seed), upTo = (n: number) => Math.floor(random() * n);
    // Few different values make ties; fractions make sums that depend on their order.
    const value = seed % 2 ? () => 10 * upTo(12) : () => random() * 120;
    const envelope = () => ({ token: value(), continuity: value(), fidelity: value(), cache: value() });
    const cell = 20 + upTo(100);
    const by = {
      maxTokens: 60 + upTo(200), tBucket: cell, kBucket: cell, fBucket: 2 * cell, cacheRelevant: seed % 3 > 0,
      // Asked for only where labels are alike in every number.
      signature: (label: Label) => { ties++; return JSON.stringify(label.trace); },
    };
    // The solver takes a pool again for its next composition, with other deltas.
    const pool = new LabelPool(by);
    for (const name of ['first', 'second']) {
      const incoming: Label[] = Array.from({ length: 1 + upTo(60) }, (_, i) => ({
        tokens: value(), extension: value(), continuity: value(), fidelity: value(), pending: [], approximation: envelope(),
        cache: { intact: false, matchedUnits: 0, cachedTokens: upTo(2), cachedUnits: upTo(2) }, trace: { parent: null, ids: [`in${upTo(8)}`], level: i % 2 },
      }));
      const deltas: Delta[] = Array.from({ length: 1 + upTo(60) }, () => ({
        tokens: value(), extension: value(), continuity: value(), fidelity: value(), exitIntact: false, units: 0, marker: null, approximation: envelope(),
        trace: { parent: null, ids: [`under${upTo(8)}`], level: 1 },
      }));
      // Pruned halfway and again at the end, as a composition over the ceiling is.
      let expected: Label[] = [];
      incoming.forEach((label, i) => {
        const composed = deltas.map((delta) => compose(label, delta));
        if (i % 5 === 0) { pool.add(label); composed.unshift(label); }
        pool.addAll(label, deltas);
        expected.push(...composed);
        taken += composed.length;
        assert.equal(pool.pushed, expected.length);
        if (i !== Math.floor(incoming.length / 2) && i !== incoming.length - 1) return;
        assert.equal(pool.prune(), true);
        expected = pruneLabels(expected, by);
        assert.equal(pool.stored, expected.length, `${name} composition of pool ${seed}`);
      });
      assert.deepEqual(pool.take(), expected, `${name} composition of pool ${seed}`);
      assert.deepEqual(pool.take(), []);
      left += expected.length;
    }
  }
  assert.ok(left < taken / 2, `most labels go: ${left} of ${taken} left`);
  assert.ok(ties > 100, `labels alike in every number: ${ties}`);
});

test('a pruning that throws leaves nothing behind for the next one', () => {
  const by = { maxTokens: 100, tBucket: 10, kBucket: 10, fBucket: 10, cacheRelevant: false, signature: (label: Label) => JSON.stringify(label.trace) };
  const label = (id: string, tokens: number): Label => ({
    tokens, extension: 0, continuity: 1, fidelity: 1, pending: [], approximation: { token: 0, continuity: 0, fidelity: 0, cache: 0 },
    cache: { intact: false, matchedUnits: 0, cachedTokens: 0, cachedUnits: 0 }, trace: { parent: null, ids: [id], level: 0 },
  });
  // Two groups, and in the first one two labels alike in every number.
  const labels = [label('b', 5), label('a', 5), label('c', 95)];
  const broken = new LabelPool({ ...by, signature: () => { throw new Error('no signature'); } });
  for (const each of labels) broken.add(each);
  assert.throws(() => broken.prune(), /no signature/);
  const pool = new LabelPool(by);
  for (const each of [...labels].reverse()) pool.add(each);
  assert.equal(pool.prune(), true);
  assert.deepEqual(pool.take(), pruneLabels([...labels].reverse(), by));
});
