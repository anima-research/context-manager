/**
 * A summary that lands in a gap after both its neighbours merged, and
 * `carryStrandedSummaries`.
 *
 * agent-framework pins a turn's inputs raw for the turn. In a long turn the
 * chunker cuts the rows after them and those merge, so when the pin goes the
 * inputs' L1 lands between two higher summaries. No merge takes it there, and
 * it parts every level above. The option carries it up to its neighbours'
 * level, whenever it lands and however high they have climbed by then.
 *
 * What stands alone is read from the summaries here, not from
 * getStrandedSummaries, so a summary the strategy leaves alone and doesn't
 * list fails these tests.
 */

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';

import { ContextManager } from '../src/index.js';
import { AutobiographicalStrategy } from '../src/strategies/autobiographical.js';
import type { SummaryEntry } from '../src/types/strategy.js';

const STORE = './test-late-fill-lone-l1-store';
const CHUNK = 4; // messages a chunk takes at this size
const wipe = () => rmSync(STORE, { recursive: true, force: true });

interface Lane {
  summaries: SummaryEntry[];
  mergeQueue: Array<{ sourceIds: string[] }>;
  pendingCompressionWork?: { chunk: { messages: Array<{ id: string }> } };
  enqueueMergeForRange(level: number, first: string, last: string): void;
}

async function openStore(mergeThreshold: number, carryStrandedSummaries: boolean) {
  let onCall: (() => Promise<void>) | undefined;
  const membrane = {
    complete: async () => {
      const held = onCall;
      onCall = undefined;
      await held?.();
      return { stopReason: 'end_turn', content: [{ type: 'text', text: 'what happened here, in a few words' }] };
    },
  };
  const strategy = new AutobiographicalStrategy({
    adaptiveResolution: true, hierarchical: true, speculativeProduction: true, autoTickOnNewMessage: false, compressionModel: 'mock',
    headWindowTokens: 0, recentWindowTokens: 80, l1HoldbackChunks: 0, minChunkCharsForLLM: 0, targetChunkTokens: 20,
    mergeThreshold, carryStrandedSummaries,
  } as never);
  const manager = await ContextManager.open({ path: STORE, strategy, namespace: 'probe', membrane: membrane as never });
  const lane = strategy as unknown as Lane;
  const rows: string[] = [];
  const settle = async (): Promise<void> => {
    for (let guard = 0; guard < 200; guard++) {
      const progress = strategy.getProgressSnapshot();
      if (guard > 0 && !progress.pending && progress.l1QueueLength === 0 && progress.mergeQueueLength === 0) return;
      await manager.tick();
    }
    assert.fail('premise: the queues drain');
  };
  const add = (n: number): string[] => {
    const from = rows.length;
    for (let i = from; i < from + n; i++) rows.push(manager.addMessage(i % 2 ? 'agent' : 'user', [{ type: 'text', text: `message ${i} ` + 'w '.repeat(20) }]));
    return rows.slice(from);
  };
  /** Add a chunk's worth at a time, each settled, as a turn's rounds arrive. */
  const grow = async (n: number): Promise<void> => {
    for (let i = 0; i < n; i += CHUNK) { add(CHUNK); await settle(); }
  };
  /** The summaries with no parent, and where each stands. */
  const roots = () => {
    const at = new Map(rows.map((id, i) => [id, i] as const));
    return lane.summaries.filter((s) => !(s.parentId ?? s.mergedInto))
      .map((s) => ({ id: s.id, level: s.level, first: at.get(s.sourceRange.first)!, last: at.get(s.sourceRange.last)! }));
  };
  /** Each of them that stands beside none of its level, less the level's last, which waits to grow. */
  const alone = (): string[] => roots().filter((s, _, all) => {
    const peers = all.filter((x) => x.level === s.level);
    return peers.some((x) => x.first > s.last) && !peers.some((x) => x.last + 1 === s.first || x.first === s.last + 1);
  }).map((s) => s.id).sort();
  const l1Over = (row: string) => lane.summaries.find((s) => s.level === 1 && s.sourceIds.includes(row));
  return { strategy, manager, lane, rows, settle, add, grow, roots, alone, l1Over, holdNextCall: (hold: () => Promise<void>) => { onCall = hold; } };
}

describe('a summary that lands late in a gap', () => {
  const { warn } = console;
  afterEach(() => { console.warn = warn; wipe(); });

  /** A turn of `during` rows over pinned inputs, after `before` rows; `inCall` runs while the inputs' own compression call is out. */
  async function turn(carry: boolean, before: number, during: number, inCall?: (lane: Lane, rows: string[]) => void) {
    wipe();
    console.warn = () => {};
    const s = await openStore(3, carry);
    try {
      await s.grow(before);
      const inputs = s.add(CHUNK);
      const pin = s.manager.pinRange(inputs[0]!, inputs.at(-1)!);
      await s.grow(during);
      s.manager.unpin(pin);
      let ran = false;
      if (inCall) {
        s.holdNextCall(async () => {
          assert.ok(s.lane.pendingCompressionWork?.chunk.messages.some((m) => m.id === inputs[0]), 'premise: the call out is the inputs\' own');
          inCall(s.lane, s.rows);
          ran = true;
        });
      }
      s.add(2 * CHUNK);
      await s.settle();
      assert.equal(ran, inCall !== undefined, 'premise: what runs in the call ran');
      const late = s.l1Over(inputs[0]!);
      assert.ok(late, 'premise: the freed inputs compressed');
      const beside = s.roots().filter((x) => x.last + 1 === before || x.first === before + CHUNK).map((x) => x.level);
      return { merged: !!late.mergedInto, alone: s.alone(), beside };
    } finally { s.manager.close(); }
  }

  const demand = (lane: Lane, rows: string[]): void => {
    const before = lane.mergeQueue.length;
    for (let i = 0; i < 2; i++) lane.enqueueMergeForRange(2, rows[0]!, rows.at(-1)!);
    assert.ok(lane.mergeQueue.length > before, 'premise: the demand took a group beside the gap');
  };

  for (const { name, before, during, level, inCall } of [
    { name: 'after a short turn', before: 12, during: 24, level: 2 },
    { name: 'after a turn long enough for L3s on both sides', before: 36, during: 72, level: 3 },
    { name: 'when a compile demands merges beside it during its own model call', before: 8, during: 12, level: 2, inCall: demand },
  ]) {
    it(`folds in ${name}`, async () => {
      const off = await turn(false, before, during, inCall);
      assert.deepEqual([off.merged, off.beside], [false, [level, level]], 'control: with the option off, it stands alone between higher summaries');
      const on = await turn(true, before, during, inCall);
      assert.deepEqual([on.merged, on.alone], [true, []]);
    });
  }

  it('beside a pin that stays, leaves nothing alone that the stray list doesn\'t name', async () => {
    wipe();
    console.warn = () => {};
    const s = await openStore(6, true);
    try {
      await s.grow(24);
      const pinned = s.add(CHUNK);
      s.manager.pinRange(pinned[0]!, pinned.at(-1)!);
      await s.grow(40);
      const listed = s.strategy.getStrandedSummaries().summaries;
      assert.ok(listed, 'premise: the stray list was read');
      assert.deepEqual(s.alone(), listed.map((x) => x.id).sort());
      assert.equal(s.lane.summaries.find((x) => x.level === 1 && !x.mergedInto && s.rows.indexOf(x.sourceRange.last) < 48), undefined, 'no L1 waits beside the pin');
    } finally { s.manager.close(); }
  });
});
