/**
 * The summaries and chunk records are held in memory, and the strategy knows
 * when its lists are still the store's (heldAsStoredAt). While they are, a
 * compression and a merge read neither slot: each read parsed the whole slot
 * to find one index or one id, once per merged source among others. A slot
 * another writer moved, or one that holds a record the load left out, is
 * read as before.
 */

import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsStore } from '@animalabs/chronicle';
import { ContextManager, AutobiographicalStrategy } from '../src/index.js';

const SUMMARIES = 'default/autobio:summaries';
const CHUNKS = 'default/autobio:chunks';
/** A summary only another writer knows. */
const FOREIGN = { id: 'L9-900', level: 9, content: 'x', tokens: 1, sourceLevel: 8, sourceIds: ['gone'], sourceRange: { first: 'gone', last: 'gone' }, created: 1 };
type Row = { id: string; level?: number; mergedInto?: string; compressed?: boolean; summaryId?: string };

const membrane = {
  complete: async () => ({
    content: [{ type: 'text', text: 'A summary of what happened.' }], stopReason: 'end_turn',
    usage: { inputTokens: 80, outputTokens: 20 },
  }),
} as never;

function storePath(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'cm-held-lists-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'store');
}

async function open(path: string): Promise<{ manager: ContextManager; store: JsStore; reads: Map<string, number> }> {
  const strategy = new AutobiographicalStrategy({
    compressionModel: 'test-compression-model', hierarchical: true, mergeThreshold: 3, targetChunkTokens: 100,
    headWindowTokens: 0, recentWindowTokens: 0, l1HoldbackChunks: 0, minChunkCharsForLLM: 0, autoTickOnNewMessage: false,
  });
  const manager = await ContextManager.open({ path, strategy, membrane });
  const store = manager.getStore();
  const reads = new Map<string, number>();
  const read = store.getStateJson.bind(store);
  store.getStateJson = (id: string) => { reads.set(id, (reads.get(id) ?? 0) + 1); return read(id); };
  return { manager, store, reads };
}

function say(manager: ContextManager, n: number): void {
  for (let i = 0; i < n; i++) {
    manager.addMessage(i % 2 ? 'Claude' : 'User', [{ type: 'text', text: `message ${i}: ` + 'a considered sentence about the work at hand. '.repeat(3) }]);
  }
}

async function drain(manager: ContextManager): Promise<void> {
  for (let i = 0; i < 300 && !manager.isReady(); i++) await manager.tick();
  assert.ok(manager.isReady(), `premise: the queue drained (${manager.getPendingWork()?.description})`);
}

const rows = (store: JsStore, id: string): Row[] => JSON.parse(store.getState(id)!.toString('utf8')) as Row[];

/** Every merge edge and chunk link landed on its own stored row. */
function assertLinked(store: JsStore): void {
  const summaries = rows(store, SUMMARIES);
  assert.equal(new Set(summaries.map((s) => s.id)).size, summaries.length, 'no summary stored twice');
  const parents = summaries.filter((s) => (s.level ?? 1) > 1 && s.id !== FOREIGN.id) as Array<Row & { sourceIds: string[] }>;
  assert.ok(parents.length > 0, 'premise: a merge landed');
  for (const parent of parents) {
    for (const id of parent.sourceIds) assert.equal(summaries.find((s) => s.id === id)?.mergedInto, parent.id);
  }
  for (const record of rows(store, CHUNKS).filter((r) => r?.compressed)) {
    assert.ok(summaries.some((s) => s.id === record.summaryId), `${record.id} links its summary`);
  }
}

describe('lists held as the store holds them', () => {
  it('compressions and merges read neither the summaries nor the chunk records', async (t) => {
    const { manager, store, reads } = await open(storePath(t));
    say(manager, 8);
    await drain(manager);
    reads.clear();
    say(manager, 60);
    await drain(manager);
    assertLinked(store);
    assert.deepEqual([reads.get(SUMMARIES) ?? 0, reads.get(CHUNKS) ?? 0], [0, 0]);
    manager.close();
  });

  it("another writer's summary moves the slot, which is then read, and every edit still lands on its own row", async (t) => {
    const { manager, store, reads } = await open(storePath(t));
    say(manager, 8);
    await drain(manager);
    store.setStateJson(SUMMARIES, [FOREIGN, ...rows(store, SUMMARIES)]);
    reads.clear();
    say(manager, 60);
    await drain(manager);
    assertLinked(store);
    assert.ok((reads.get(SUMMARIES) ?? 0) > 0, 'the moved slot was read');
    assert.equal(rows(store, SUMMARIES).find((s) => s.id === FOREIGN.id)?.mergedInto, undefined);
    manager.close();
  });

  it('a stored chunk record the load leaves out shifts no index', async (t) => {
    const path = storePath(t);
    {
      const { manager, store } = await open(path);
      say(manager, 8);
      await drain(manager);
      store.setStateJson(CHUNKS, [{ note: 'no id, no rows' }, ...rows(store, CHUNKS)]);
      manager.sync();
      manager.close();
    }
    const { manager, store } = await open(path);
    say(manager, 60);
    await drain(manager);
    assertLinked(store);
    assert.deepEqual(rows(store, CHUNKS)[0], { note: 'no id, no rows' });
    manager.close();
  });
});
