import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { KNOWN_FAILURES } from './_harness/sweep-known-failures.js';
import type { WatchedCall, WatchedTurn } from './_harness/strategy-runner.js';
import { commandFor, DRAIN_STEPS, generateStore, MODES, runStore, sweepSeed } from './_harness/sweep.js';
import { SUMMARIZER_LIMIT, unitsOf } from './_harness/sweep-view.js';

const SEEDS = [10, 13, 17, 19, 32];

const modelOf = (call: WatchedCall): unknown => (call.request as { model?: unknown }).model;

function switchesWithChunksWaiting(turns: readonly WatchedTurn[]): boolean {
  const at = turns.findIndex((turn) => turn.compressionsThisTurn.some((call) => modelOf(call) === 'other-summarizer'));
  return at > 0 && turns[at - 1]!.snapshot.chunks.some((chunk) => !chunk.compressed);
}

describe('invariant sweep over generated stores', () => {
  for (const mode of MODES.keys()) {
    it(`${mode}: later chunks compress, and requests keep calls and results together`, async () => {
      let compiled = 0;
      let refused = 0;
      let compressed = 0;
      let switched = false;
      for (const seed of SEEDS) {
        const { store, turns, failure } = await sweepSeed(seed, mode);
        if (failure !== undefined) assert.fail(failure);
        const overCap = turns.slice(0, -DRAIN_STEPS).filter((turn) => turn.compressionsThisTurn.length > store.calls);
        assert.deepEqual(overCap.map((turn) => turn.turnIndex), [], `premise: seed ${seed} makes at most ${store.calls} calls in a step`);
        compiled += turns.filter((turn) => turn.compiled && turn.compileError === undefined).length;
        refused += turns.flatMap((turn) => turn.compressionsThisTurn).filter((call) => call.refused).length;
        compressed += turns.at(-1)!.snapshot.chunks.filter((chunk) => chunk.compressed).length;
        switched ||= switchesWithChunksWaiting(turns);
      }
      assert.ok(compiled >= 10 * SEEDS.length, `premise: requests were compiled (${compiled})`);
      if (mode.includes('passthrough')) return;
      assert.ok(refused > 0, 'premise: the summarizer refused');
      assert.ok(compressed >= 2 * SEEDS.length, `premise: chunks compressed (${compressed})`);
      assert.ok(switched, 'premise: the model changed while a chunk was waiting');
    });
  }

  it('the seeds cover both budgets, a new head size, a long message and a pin', () => {
    const stores = SEEDS.map((seed) => generateStore(seed, 'autobiographical/kv-stable'));
    const ops = stores.flatMap((store) => store.ops);
    assert.equal(new Set(stores.map((store) => store.budget)).size, 2);
    assert.ok(ops.some((op) => op.op === 'reopen' && op.head !== undefined));
    assert.ok(ops.some((op) => op.op === 'say' && op.tokens > SUMMARIZER_LIMIT));
    assert.ok(ops.some((op) => op.op === 'pin'));
  });

  it('a seed gives the same run twice', async () => {
    const run = async (): Promise<unknown> => {
      const { found, turns } = await runStore(generateStore(17, 'autobiographical/kv-unified'));
      return { found, requests: turns.map((turn) => [turn.rawRequest, turn.compressionsThisTurn]) };
    };
    assert.deepEqual(await run(), await run());
  });

  for (const mode of MODES.keys()) {
    if (!mode.startsWith('autobiographical')) continue;
    it(`${mode}: a pin on one message of a call and its results covers them all (#564)`, async () => {
      const known = KNOWN_FAILURES.find(({ kind }) => kind === 'a pin covers only part of a call and its results')!;
      for (const store of [{ ...known.shownBy, mode }, generateStore(2, mode)]) {
        assert.deepEqual(store.ops.flatMap((op) => (op.op === 'pin' ? [op.alone] : [])), [true], 'premise: the store makes one pin, on one message');
        const { found, turns } = await runStore(store);
        assert.ok(!found.some(({ kind }) => kind === known.kind || kind.startsWith('a crash')), JSON.stringify(found));
        const { back } = store.ops.find((op) => op.op === 'pin')!;
        const { stored } = turns.find(({ pins }) => pins.length > 0)!;
        const { rows } = unitsOf(stored).find((unit) => unit.rows.includes(stored.at(-1 - back)!))!;
        assert.ok(rows.length > 1, 'premise: the pinned message is one of a call and its results');
        assert.deepEqual(turns.at(-1)!.pins, [[rows[0]!.id, rows.at(-1)!.id]], 'the pin is stored over that call and all its results');
      }
    });
  }

  for (const { issue, kind, modes, shownBy } of KNOWN_FAILURES) {
    it(`known failure, ${issue}: ${kind} (${modes.source})`, async () => {
      const { found } = await runStore(shownBy);
      const others = found.filter((f) => !KNOWN_FAILURES.some((k) => k.kind === f.kind && k.modes.test(shownBy.mode)));
      assert.deepEqual(others, [], `its store shows a new failure. Run it: ${commandFor(shownBy)}`);
      assert.ok(found.some((f) => f.kind === kind),
        `${issue} no longer shows here. If it is fixed, remove its entry from test/_harness/sweep-known-failures.ts; found: ${JSON.stringify(found)}`);
    });
  }
});
