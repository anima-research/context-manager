/** A merge reads the stored summaries once for all its marks, and each mark lands on its own row. */

import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextManager, AutobiographicalStrategy, type SummaryEntry } from '../src/index.js';

const SUMMARIES = 'default/autobio:summaries';
const membrane = {
  complete: async () => ({
    content: [{ type: 'text', text: 'A summary of what happened.' }], stopReason: 'end_turn',
    usage: { inputTokens: 80, outputTokens: 20 },
  }),
} as never;

it('a merge reads the stored summaries once for all its marks', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-merge-marks-'));
  const strategy = new AutobiographicalStrategy({
    compressionModel: 'test-compression-model', hierarchical: true, mergeThreshold: 3, targetChunkTokens: 100,
    headWindowTokens: 0, recentWindowTokens: 0, l1HoldbackChunks: 0, minChunkCharsForLLM: 0, autoTickOnNewMessage: false,
  });
  const manager = await ContextManager.open({ path: join(dir, 'store'), strategy, membrane });
  t.after(() => {
    manager.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = manager.getStore();
  // How many whole reads had been made by the time of each mark, by merge.
  let reads = 0;
  const marks = new Map<string, number[]>();
  const read = store.getStateJson.bind(store);
  store.getStateJson = (id) => { if (id === SUMMARIES) reads++; return read(id); };
  const edit = store.editStateItem.bind(store);
  store.editStateItem = (id, index, value) => {
    if (id === SUMMARIES) {
      const { mergedInto } = JSON.parse(String(value)) as SummaryEntry;
      if (mergedInto) marks.set(mergedInto, [...(marks.get(mergedInto) ?? []), reads]);
    }
    return edit(id, index, value);
  };

  for (let i = 0; i < 60; i++) {
    manager.addMessage(i % 2 ? 'Claude' : 'User', [{ type: 'text', text: `message ${i}: ` + 'a considered sentence about the work at hand. '.repeat(3) }]);
  }
  for (let i = 0; i < 300 && !manager.isReady(); i++) await manager.tick();

  const rows = read(SUMMARIES) as SummaryEntry[];
  const merges = rows.filter((row) => row.level > 1);
  assert.ok(merges.length > 0, 'premise: a merge landed');
  assert.equal(new Set(rows.map((row) => row.id)).size, rows.length, 'no row was written over another');
  for (const merge of merges) {
    for (const id of merge.sourceIds) assert.equal(rows.find((row) => row.id === id)?.mergedInto, merge.id);
    const readsAt = marks.get(merge.id) ?? [];
    assert.equal(readsAt.length, merge.sourceIds.length, 'premise: one mark for each source');
    assert.deepEqual(readsAt, readsAt.map(() => readsAt[0]), 'no read between the marks');
  }
});
