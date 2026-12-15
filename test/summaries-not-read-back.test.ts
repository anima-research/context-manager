/**
 * Folding a history doesn't read the stored summaries back.
 *
 * Every compression and merge, and every source a merge marks, used to parse
 * the whole stored list again: hundreds of MB each time on a long-lived
 * agent, beside the same list in memory. The strategy now reads its own list
 * while nothing else has written the state, and the store's once something
 * has.
 */

import { after, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import type { SummaryEntry } from '../src/index.js';

const dir = mkdtempSync(join(tmpdir(), 'cm-read-back-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const SUMMARIES = 'agent/autobio:summaries';
const CHUNKS = 'agent/autobio:chunks';
const text = (t: string): ContentBlock => ({ type: 'text', text: t });

it('folds and merges a history without reading the stored lists back, and reads them once something else writes them', async () => {
  let calls = 0;
  const membrane = {
    complete: async () => ({
      stopReason: 'end_turn',
      content: [text(`[summary ${++calls}] ` + 'mem '.repeat(400))],
      usage: { input_tokens: 10, output_tokens: 10 },
    }),
  } as never;
  const strategy = new AutobiographicalStrategy({ compressionModel: 'mock', targetChunkTokens: 200, recentWindowTokens: 300, headWindowTokens: 0, mergeThreshold: 3 });
  const cm = await ContextManager.open({ path: join(dir, 'store'), namespace: 'agent', strategy, membrane });
  const add = (from: number, to: number) => {
    for (let i = from; i < to; i++) cm.addMessage(i % 2 ? 'Claude' : 'User', [text(`TAG${i} ` + 'word '.repeat(60))]);
  };
  const drain = async () => {
    for (let i = 0; i < 2000 && !cm.isReady(); i++) await cm.tick();
    assert.ok(cm.isReady(), 'premise: the drain finished');
  };
  const store = cm.getStore();
  const read = store.getStateJson.bind(store);
  const reads: string[] = [];
  (store as unknown as { getStateJson: typeof read }).getStateJson = (id: string) => {
    if (id === SUMMARIES || id === CHUNKS) reads.push(id);
    return read(id);
  };

  add(0, 60);
  await drain();
  const stored = read(SUMMARIES) as SummaryEntry[];
  const merged = stored.filter((s) => s.mergedInto);
  assert.ok(merged.length >= 6, `premise: merges marked their sources: ${merged.length}`);
  assert.deepEqual(reads, [], 'neither list was read back');
  for (const s of stored) assert.deepEqual(JSON.parse(JSON.stringify(cm.getSummary(s.id))), s, `${s.id} is stored as it is held`);
  for (const s of merged) {
    assert.ok(stored.find((parent) => parent.id === s.mergedInto)?.sourceIds.includes(s.id), `${s.id} names the parent that lists it`);
  }

  // Another writer moves the state: the next fold sees the store's.
  store.editStateItem(SUMMARIES, 0, Buffer.from(JSON.stringify(stored[0])));
  add(60, 80);
  await drain();
  assert.ok(reads.includes(SUMMARIES), 'the store is read again');
  const now = read(SUMMARIES) as SummaryEntry[];
  assert.equal(new Set(now.map((s) => s.id)).size, now.length, 'no summary was written over another');
  cm.close();
});
