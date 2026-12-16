/** While the strategy's own summaries are still the store's (heldAsStoredAt), a compression and a
 *  merge's marks don't read the stored list. Once another writer moves it, they do. */

import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsStore } from '@animalabs/chronicle';
import { ContextManager, AutobiographicalStrategy, type SummaryEntry } from '../src/index.js';

const SUMMARIES = 'default/autobio:summaries';
/** A summary only another writer knows. */
const FOREIGN = { id: 'L9-900', level: 9, content: 'x', tokens: 1, sourceLevel: 8, sourceIds: ['gone'], sourceRange: { first: 'gone', last: 'gone' }, created: 1 };

const membrane = {
  complete: async () => ({
    content: [{ type: 'text', text: 'A summary of what happened.' }], stopReason: 'end_turn',
    usage: { inputTokens: 80, outputTokens: 20 },
  }),
} as never;

/** Counts the whole reads of the stored summaries, in all and during each mark. */
class Counted extends AutobiographicalStrategy {
  reads = 0;
  readonly readsPerMark: number[] = [];
  protected override setMergedInto(entry: SummaryEntry, mergedIntoId: string): void {
    const before = this.reads;
    super.setMergedInto(entry, mergedIntoId);
    this.readsPerMark.push(this.reads - before);
  }
}

async function open(t: TestContext, mergeThreshold: number): Promise<{ manager: ContextManager; store: JsStore; strategy: Counted }> {
  const dir = mkdtempSync(join(tmpdir(), 'cm-held-lists-'));
  const strategy = new Counted({
    compressionModel: 'test-compression-model', hierarchical: true, mergeThreshold, targetChunkTokens: 100,
    headWindowTokens: 0, recentWindowTokens: 0, l1HoldbackChunks: 0, minChunkCharsForLLM: 0, autoTickOnNewMessage: false,
  });
  const manager = await ContextManager.open({ path: join(dir, 'store'), strategy, membrane });
  t.after(() => {
    manager.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = manager.getStore();
  const read = store.getStateJson.bind(store);
  store.getStateJson = (id: string) => { if (id === SUMMARIES) strategy.reads++; return read(id); };
  return { manager, store, strategy };
}

/** Add `n` messages and run every compression and merge they make due. */
async function take(manager: ContextManager, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    manager.addMessage(i % 2 ? 'Claude' : 'User', [{ type: 'text', text: `message ${i}: ` + 'a considered sentence about the work at hand. '.repeat(3) }]);
  }
  for (let i = 0; i < 300 && !manager.isReady(); i++) await manager.tick();
  assert.ok(manager.isReady(), `premise: the queue drained (${manager.getPendingWork()?.description})`);
}

const stored = (store: JsStore): SummaryEntry[] => JSON.parse(store.getState(SUMMARIES)!.toString('utf8')) as SummaryEntry[];

describe('summaries held as the store holds them', () => {
  it('a compression does not read the stored list', async (t) => {
    const { manager, store, strategy } = await open(t, 1000);
    await take(manager, 8);
    const before = stored(store).length;
    strategy.reads = 0;
    await take(manager, 60);
    assert.ok(stored(store).length > before, 'premise: it compressed');
    assert.equal(strategy.reads, 0);
  });

  it("marking a merge's sources does not read the stored list", async (t) => {
    const { manager, strategy } = await open(t, 3);
    await take(manager, 60);
    assert.ok(strategy.readsPerMark.length > 0, 'premise: a merge landed');
    assert.deepEqual(strategy.readsPerMark.filter((reads) => reads > 0), []);
  });

  it("after another writer's summary moves the list, each mark still lands on its own row", async (t) => {
    const { manager, store } = await open(t, 3);
    await take(manager, 8);
    store.setStateJson(SUMMARIES, [FOREIGN, ...stored(store)]);
    await take(manager, 60);
    const rows = stored(store);
    assert.equal(new Set(rows.map((row) => row.id)).size, rows.length, 'no row was written over another');
    const merges = rows.filter((row) => row.level > 1 && row.id !== FOREIGN.id);
    assert.ok(merges.length > 0, 'premise: a merge landed');
    for (const merge of merges) {
      for (const id of merge.sourceIds) assert.equal(rows.find((row) => row.id === id)?.mergedInto, merge.id);
    }
  });
});
