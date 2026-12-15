/**
 * A summary that will still land in a gap gets a partner (lone L1s, #334's
 * shape by another road).
 *
 * A turn's inputs are pinned raw for the turn (agent-framework's
 * turn-inputs pin). While the turn runs, the chunker cuts the rows after
 * them, so the pinned rows stand as a gap no chunk owns between two runs of
 * L1s. The run before the gap read as interior and merged at two, and the
 * newest run after it merged as it grew. At the turn's end the pin goes, the
 * rows are chunked and their L1 lands between two L2s: alone at its level for
 * good, and every level above splits there. A resident on a long-turn model
 * held 47 such L1s, 40 of them landed after both neighbours had merged, and
 * they stranded 52 summaries above them (~112k tokens of its floor).
 *
 * A gap that will still be filled (a listed message no chunk or L1 owns yet,
 * or a message of a chunk queued and not compressed) now reads as a wait, as
 * a pending retry's hole does, and the member beside it on each side stays
 * out of every group, so what lands has a partner.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';

import { ContextManager } from '../src/index.js';
import { AutobiographicalStrategy } from '../src/strategies/autobiographical.js';
import type { SummaryEntry } from '../src/types/strategy.js';
import { runGroups, runsAtLevel, strandedIn, type StoreRunsInput } from '../src/strategies/merge-runs.js';

function summary(id: string, first: number, last: number, level = 1): SummaryEntry {
  return {
    id, level, content: `s ${id}`, tokens: 100, sourceLevel: level - 1,
    sourceIds: Array.from({ length: last - first + 1 }, (_, i) => `m-${first + i}`),
    sourceRange: { first: `m-${first}`, last: `m-${last}` }, created: 1,
  } as SummaryEntry;
}
const run = (prefix: string, n: number, from: number): SummaryEntry[] =>
  Array.from({ length: n }, (_, i) => summary(`${prefix}${i}`, from + i * 10, from + i * 10 + 9));
const sizes = (groups: SummaryEntry[][]): number[] => groups.map((g) => g.length);
const ids = (groups: SummaryEntry[][]): string[][] => groups.map((g) => g.map((s) => s.id));

describe('the run rule beside a gap that will still be filled', () => {
  const position = new Map(Array.from({ length: 400 }, (_, i) => [`m-${i}`, i] as const));
  const input = (summaries: SummaryEntry[], fill?: (at: number) => boolean): StoreRunsInput<SummaryEntry> => ({
    summaries, parentOf: () => undefined, queued: new Set<string>(), position, held: new Set<string>(), pending: [], spanBase: 1500, mergeK: 6,
    ...(fill ? { fillsAt: fill } : {}),
  });
  // a0..a5 over 0..59, the gap 60..69, b0..b5 over 70..129, a hole at 130..139 nothing fills, c0..c2 over 140..169
  const a = run('a', 6, 0);
  const b = run('b', 6, 70);
  const c = run('c', 3, 140);
  const gap = (at: number) => at >= 60 && at <= 69;

  it('reads the run before the gap as waiting, and keeps its last member back for what lands', () => {
    const [before] = runsAtLevel(input([...a, ...b, ...c], gap), 1).runs;
    assert.equal(before!.waiting, true);
    assert.deepEqual(sizes(runGroups(before!, 6)), [5], 'six before the gap: five, and a5 waits beside it');
    assert.deepEqual(sizes(runGroups(before!, 6, true)), [5], 'with the rest asked for too: a waiting run keeps its partner');
    const [control] = runsAtLevel(input([...a, ...b, ...c]), 1).runs;
    assert.deepEqual([control!.waiting, sizes(runGroups(control!, 6))], [false, [6]], 'control: with no fill, the run is interior and merges whole');
  });

  it('keeps the first member of the run after the gap back for what lands', () => {
    const runs = runsAtLevel(input([...a, ...b, ...c], gap), 1).runs;
    const after = runs[1]!;
    assert.equal(after.fillBefore, true);
    assert.deepEqual(ids(runGroups(after, 6)), [['b1', 'b2', 'b3', 'b4', 'b5']], 'b0 stays beside the gap');
    const control = runsAtLevel(input([...a, ...b, ...c]), 1).runs[1]!;
    assert.deepEqual(ids(runGroups(control, 6)), [['b0', 'b1', 'b2', 'b3', 'b4', 'b5']], 'control: with no fill, b0 merges');
  });

  it('lists no lone summary beside a gap that will be filled as a stray', () => {
    const lone = [summary('a5', 50, 59), summary('b0', 70, 79), ...c];
    assert.deepEqual(strandedIn(runsAtLevel(input(lone, gap), 1).runs), []);
    assert.deepEqual(strandedIn(runsAtLevel(input(lone), 1).runs).map((x) => x.s.id), ['a5', 'b0'], 'control: with no fill, both are strays');
  });

  it('never leaves nothing behind in a waiting run, at thresholds 2 to 6', () => {
    for (let threshold = 2; threshold <= 6; threshold++) {
      for (let n = 1; n <= 3 * threshold + 1; n++) {
        const [waiting] = runsAtLevel(input([...run('w', n, 0).map((s, i) => summary(s.id, i, i)), ...c], (at) => at === n), 1).runs;
        assert.equal(waiting!.waiting, true);
        const taken = runGroups(waiting!, threshold).reduce((sum, g) => sum + g.length, 0);
        assert.ok(n - taken >= 1, `threshold ${threshold}, waiting run of ${n}: ${n - taken} left beside the gap`);
        assert.ok(runGroups(waiting!, threshold).every((g) => g.length >= 2), `threshold ${threshold}, run of ${n}: no group of one`);
      }
    }
  });
});

describe('a turn\'s pinned inputs in the middle of a resident\'s store', () => {
  const STORE = './test-late-fill-lone-l1-store';
  const wipe = () => { if (existsSync(STORE)) rmSync(STORE, { recursive: true, force: true }); };
  after(wipe);
  const membrane = { complete: async () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: 'what happened here, in a few words' }] }) };
  const config = {
    adaptiveResolution: true, hierarchical: true, speculativeProduction: true, autoTickOnNewMessage: false, compressionModel: 'mock',
    headWindowTokens: 0, recentWindowTokens: 80, l1HoldbackChunks: 0, minChunkCharsForLLM: 0, targetChunkTokens: 20, mergeThreshold: 3,
  };

  async function settle(manager: ContextManager, strategy: AutobiographicalStrategy): Promise<void> {
    for (let guard = 0; guard < 200; guard++) {
      const progress = strategy.getProgressSnapshot();
      if (guard > 0 && !progress.pending && progress.l1QueueLength === 0 && progress.mergeQueueLength === 0) return;
      await manager.tick();
    }
    assert.fail('premise: the queues drain');
  }

  it('lands the inputs\' L1 beside a partner once the pin goes, so no L1 is left alone', async () => {
    wipe();
    const strategy = new AutobiographicalStrategy(config as never);
    const manager = await ContextManager.open({ path: STORE, strategy, namespace: 'probe', membrane: membrane as never });
    const { warn } = console;
    console.warn = () => {};
    try {
      const add = (n: number): string[] => Array.from({ length: n }, (_, i) =>
        manager.addMessage(i % 2 ? 'agent' : 'user', [{ type: 'text', text: `message ${i} ` + 'w '.repeat(20) }]));
      add(12); // three chunks of four
      const inputs = add(4); // the turn's inputs, pinned for the turn
      const pin = manager.pinRange(inputs[0]!, inputs[3]!);
      add(24); // the turn's own rows: six chunks past the pinned gap
      await settle(manager, strategy);
      const lane = strategy as unknown as { summaries: SummaryEntry[] };
      assert.ok(lane.summaries.some((s) => s.level === 2), 'premise: merges ran while the inputs were pinned');
      manager.unpin(pin);
      add(8); // the turn ends; the next rows chunk the freed inputs
      await settle(manager, strategy);
      const l1 = lane.summaries.find((s) => s.level === 1 && s.sourceIds.includes(inputs[0]!));
      assert.ok(l1, 'premise: the freed inputs compressed');
      const stranded = strategy.getStrandedSummaries().summaries;
      assert.ok(stranded, 'premise: the stray list was read');
      assert.deepEqual(stranded.map((s) => s.id), [], `no stray; the inputs' L1 ${l1.id} ${l1.mergedInto ? `merged into ${l1.mergedInto}` : 'stands alone'}`);
    } finally {
      console.warn = warn;
      manager.close();
    }
  });
});
