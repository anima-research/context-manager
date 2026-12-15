/**
 * A row that leaves the window costs writes of the size of what it changes.
 *
 * Letting go of a row (onRetracted, unfold) used to write the whole list of
 * summaries, and the whole list of chunk records, for each row that left. On
 * a long-lived agent the summaries alone were 286 MB, and 119 such writes
 * made 85% of two days' growth of the store's log. An entry that changes is
 * now one edit of it, and entries that go are one redaction.
 *
 * The let-go is then more writes than two, so a process can stop at more
 * places in it. Wherever it stops, the next open finishes it: the last test
 * stops one after each of its writes in turn.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import type { MessageId, SummaryEntry } from '../src/index.js';

const dir = mkdtempSync(join(tmpdir(), 'cm-unfold-writes-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const FOLDING = { compressionModel: 'mock', targetChunkTokens: 200, recentWindowTokens: 300, headWindowTokens: 0, mergeThreshold: 3 } as const;
const SUMMARIES = 'agent/autobio:summaries';
const CHUNKS = 'agent/autobio:chunks';
const QUEUE = 'agent/autobio:mergeQueue';

interface ChunkRecord { id: string; sourceIds: MessageId[]; compressed: boolean; summaryId?: string }
type Write = (id: string, ...rest: unknown[]) => unknown;
type Writes = Record<'setStateJson' | 'appendToStateJson' | 'editStateItem' | 'redactStateItems', Write>;

const text = (t: string): ContentBlock => ({ type: 'text', text: t });

function mockMembrane() {
  let calls = 0;
  return {
    complete: async () => ({
      stopReason: 'end_turn',
      content: [text(`[summary ${++calls}] ` + 'mem '.repeat(400))],
      usage: { input_tokens: 10, output_tokens: 10 },
    }),
  } as never;
}

async function quietly<T>(fn: () => Promise<T> | T): Promise<T> {
  const { error, warn } = console;
  console.error = console.warn = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, { error, warn });
  }
}

const open = (path: string) =>
  quietly(() => ContextManager.open({ path, namespace: 'agent', strategy: new AutobiographicalStrategy(FOLDING), membrane: mockMembrane() }));

/** A store of `count` presented messages, every one that can be folded folded, and its ids. */
async function foldedStore(name: string, count: number): Promise<{ path: string; ids: MessageId[] }> {
  const path = join(dir, name);
  const cm = await open(path);
  cm.presentRows([]);
  const ids: MessageId[] = [];
  for (let i = 0; i < count; i++) {
    ids.push(cm.addMessage(i % 2 ? 'Claude' : 'User', [text(`TAG${i} ` + 'word '.repeat(60))]));
    cm.presentRows([ids[i]!]);
  }
  await quietly(async () => { for (let i = 0; i < 2000 && !cm.isReady(); i++) await cm.tick(); });
  assert.ok(cm.isReady(), 'premise: the drain finished');
  cm.close();
  return { path, ids };
}

const listOf = <T>(cm: ContextManager, id: string): T[] => (cm.getStore().getStateJson(id) as T[] | null) ?? [];

/** Every write to the strategy's states while `run` runs, through `each`, which makes it or doesn't. */
async function writesThrough<T>(cm: ContextManager, each: (name: keyof Writes, id: string, make: () => unknown) => unknown, run: () => T): Promise<T> {
  const store = cm.getStore() as unknown as Writes;
  const names = ['setStateJson', 'appendToStateJson', 'editStateItem', 'redactStateItems'] as const;
  for (const name of names) {
    const real = store[name];
    store[name] = (id, ...rest) => each(name, id, () => real.call(store, id, ...rest));
  }
  try {
    return await quietly(run);
  } finally {
    for (const name of names) delete (store as Partial<Writes>)[name];
  }
}

/** Fails unless the summaries and the chunk records agree with each other, and none covers `row`. */
function assertConsistent(cm: ContextManager, row: MessageId, label: string): void {
  const summaries = listOf<SummaryEntry>(cm, SUMMARIES);
  const records = listOf<ChunkRecord>(cm, CHUNKS);
  const byId = new Map(summaries.map((s) => [s.id, s]));
  assert.equal(byId.size, summaries.length, `${label}: no summary is stored twice`);
  for (const s of summaries) {
    assert.ok(!s.sourceIds.includes(row), `${label}: ${s.id} doesn't cover the row that left`);
    if (s.level > 1) for (const id of s.sourceIds) assert.ok(byId.has(id), `${label}: ${s.id} names ${id}, which is stored`);
    const parent = s.parentId ?? s.mergedInto;
    if (parent) assert.ok(byId.get(parent)?.sourceIds.includes(s.id), `${label}: ${s.id}'s parent ${parent} is stored and lists it`);
  }
  for (const r of records) {
    assert.ok(!r.sourceIds.includes(row), `${label}: ${r.id} doesn't hold the row that left`);
    assert.equal(r.compressed, r.summaryId !== undefined, `${label}: ${r.id} is compressed exactly when it names a summary`);
    if (r.summaryId) assert.deepEqual(byId.get(r.summaryId)?.sourceIds, r.sourceIds, `${label}: ${r.id} and its summary cover the same rows`);
  }
}

describe("letting go of a row writes what it changes, not the whole lists", () => {
  it('writes neither list whole, and grows the log by a fraction of them', async () => {
    const { path, ids } = await foldedStore('size', 160);
    const cm = await open(path);
    const row = ids[4]!;
    const summaries = listOf<SummaryEntry>(cm, SUMMARIES);
    assert.ok(summaries.some((s) => s.level === 1 && s.sourceIds.includes(row)), 'premise: the row is folded');
    const logSize = () => { cm.getStore().sync(); return statSync(join(path, 'records.log')).size; };
    const before = logSize();
    const whole: string[] = [];
    await writesThrough(cm, (name, id, make) => {
      if (name === 'setStateJson' && (id === SUMMARIES || id === CHUNKS)) whole.push(id);
      return make();
    }, () => cm.retractRows([row]));
    const grew = logSize() - before;
    const listed = JSON.stringify(summaries).length;
    assert.deepEqual(whole, []);
    assert.ok(grew < listed / 4, `the log grew by ${grew} bytes, for summaries of ${listed}`);
    assertConsistent(cm, row, 'after the let-go');
    cm.close();
  });

  it('stopped after any one of its writes, is finished by the next open', async () => {
    const { path, ids } = await foldedStore('stops', 60);
    const row = ids[4]!;
    /** The summaries and records left once a let-go of the row stops after `writes` of its writes and the store is opened again. */
    const afterStop = async (writes: number) => {
      const copy = join(dir, `stops-${writes}`);
      cpSync(path, copy, { recursive: true });
      const cm = await open(copy);
      let made = 0;
      let stopped = false;
      await writesThrough(cm, (_name, id, make) => {
        const ofLetGo = id === SUMMARIES || id === CHUNKS || id === QUEUE;
        stopped ||= ofLetGo && made === writes;
        if (stopped) return undefined;
        if (ofLetGo) made++;
        return make();
      }, () => { cm.retractRows([row]); cm.close(); });
      const reopened = await open(copy);
      assertConsistent(reopened, row, `stopped after write ${writes}`);
      const left = {
        summaries: listOf<SummaryEntry>(reopened, SUMMARIES).map((s) => [s.id, s.parentId ?? s.mergedInto ?? null]),
        records: listOf<ChunkRecord>(reopened, CHUNKS).map((r) => [r.id, r.sourceIds, r.summaryId ?? null]),
      };
      reopened.close();
      // What the open repaired is stored: the one after it has nothing left to do.
      const again = await open(copy);
      assert.deepEqual(listOf<SummaryEntry>(again, SUMMARIES).map((s) => s.id), left.summaries.map(([id]) => id), `stopped after write ${writes}: settled`);
      again.close();
      return { made, left };
    };
    const whole = await afterStop(Infinity);
    assert.ok(whole.made >= 4, `premise: the let-go is several writes: ${whole.made}`);
    for (let writes = 0; writes < whole.made; writes++) {
      const { made, left } = await afterStop(writes);
      assert.equal(made, writes, 'premise: it stopped there');
      assert.deepEqual(left, whole.left, `stopped after write ${writes} of ${whole.made}: what the whole let-go leaves`);
    }
  });
});
