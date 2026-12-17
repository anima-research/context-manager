/**
 * A merge stores its own summary and leaves its sources as they are stored:
 * the store's list gives each summary its parent (withParents).
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsStore } from '@animalabs/chronicle';
import { AutobiographicalStrategy, ContextManager, withParents } from '../src/index.js';
import type { SummaryEntry } from '../src/index.js';
import { settleStoredSummaries, settlingRepaired } from '../src/strategies/settle-summaries.js';

const SUMMARIES = 'default/autobio:summaries';

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
function storePath(): string {
  const root = mkdtempSync(join(tmpdir(), 'cm-parent-from-list-'));
  roots.push(root);
  return join(root, 'store');
}

class Probe extends AutobiographicalStrategy {
  constructor() {
    super({ autoTickOnNewMessage: false, speculativeProduction: false });
  }
  get all(): SummaryEntry[] { return this.summaries; }
  push(entry: SummaryEntry): void { this.pushSummary(entry); }
  /** What a merge writes, in its order: the summary, then each source's parent. */
  merge(id: string, level: number, sourceIds: string[], name = true): void {
    const sources = sourceIds.map((source) => this.summaries.find((s) => s.id === source)!);
    this.pushSummary(entryOf(id, level, sourceIds, { first: sources[0]!.sourceRange.first, last: sources.at(-1)!.sourceRange.last }));
    if (name) for (const source of sources) this.setMergedInto(source, id);
  }
  mark(source: string, parent: string): void { this.setMergedInto(this.summaries.find((s) => s.id === source)!, parent); }
  /** What a row that leaves the window does to the summary over it. */
  letGo(id: string): void {
    (this as unknown as { unfold(seeds: Set<string>, sourcesOf: () => undefined): unknown }).unfold(new Set([id]), () => undefined);
  }
  parentedInStore(ids: string[]): string[] {
    return (this as unknown as { parentedMergeSources(s: SummaryEntry[]): string[] })
      .parentedMergeSources(ids.map((id) => this.summaries.find((s) => s.id === id)!));
  }
  writtenElsewhere(): boolean {
    const own = this as unknown as { heldAsStoredAt: Map<string, unknown>; storeWrittenElsewhere(): boolean };
    own.heldAsStoredAt.clear(); // so that it reads and compares
    return own.storeWrittenElsewhere();
  }
}

function entryOf(id: string, level: number, sourceIds: string[], sourceRange = { first: sourceIds[0]!, last: sourceIds.at(-1)! }): SummaryEntry {
  return { id, level, content: `memory ${id}`, tokens: 5, sourceLevel: level - 1, sourceIds, sourceRange, created: 0 } as SummaryEntry;
}

async function open(path: string): Promise<{ strategy: Probe; manager: ContextManager; store: JsStore; warned: string[] }> {
  const strategy = new Probe();
  const warned: string[] = [];
  const real = console.error;
  const realWarn = console.warn;
  console.error = console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(' ')); };
  try {
    const manager = await ContextManager.open({ path, strategy });
    return { strategy, manager, store: manager.getStore(), warned };
  } finally {
    console.error = real;
    console.warn = realWarn;
  }
}

const parentsOf = (list: unknown) => Object.fromEntries((list as SummaryEntry[]).map((s) => [s.id, s.parentId ?? s.mergedInto ?? null]));
const FOUR = { 'L1-0': 'L2-4', 'L1-1': 'L2-4', 'L1-2': 'L2-5', 'L1-3': 'L2-5', 'L2-4': 'L3-6', 'L2-5': 'L3-6', 'L3-6': null };

/** Four L1s over eight messages, two L2s over them, one L3. */
function build(strategy: Probe, manager: ContextManager): void {
  const ids = Array.from({ length: 8 }, (_, i) => manager.addMessage('user', [{ type: 'text', text: `message ${i}` }]));
  for (let n = 0; n < 4; n++) strategy.push(entryOf(`L1-${n}`, 1, ids.slice(2 * n, 2 * n + 2)));
  strategy.merge('L2-4', 2, ['L1-0', 'L1-1']);
  strategy.merge('L2-5', 2, ['L1-2', 'L1-3']);
  strategy.merge('L3-6', 3, ['L2-4', 'L2-5']);
}

describe('a merge and its sources in the store', () => {
  it('writes the new summary alone, and the parents are there after reopening without a write', async () => {
    const path = storePath();
    let { strategy, manager, store } = await open(path);
    const edits: string[] = [];
    const edit = store.editStateItem.bind(store);
    store.editStateItem = (id: string, ...rest) => { edits.push(id); return edit(id, ...rest); };
    build(strategy, manager);
    assert.deepEqual(edits, [], 'no summary is stored again');
    const stored = store.getStateJson(SUMMARIES) as SummaryEntry[];
    assert.ok(stored.every((s) => s.mergedInto === undefined && s.parentId === undefined));
    assert.deepEqual(parentsOf(strategy.all), FOUR, 'memory has them as before');
    assert.deepEqual(parentsOf(withParents(stored)), FOUR);
    assert.equal(strategy.writtenElsewhere(), false, 'the store says what memory does');
    const head = store.stateHeadOffset(SUMMARIES);
    await manager.close();

    let warned: string[];
    ({ strategy, manager, store, warned } = await open(path));
    assert.deepEqual(parentsOf(strategy.all), FOUR);
    assert.equal(store.stateHeadOffset(SUMMARIES), head, 'the open has nothing to repair');
    assert.ok(!warned.some((line) => line.includes('repaired summary state')), warned.join('\n'));
    await manager.close();
  });

  it('is whole after a crash between its summary and the marks on its sources', async () => {
    const path = storePath();
    let { strategy, manager } = await open(path);
    const ids = Array.from({ length: 4 }, (_, i) => manager.addMessage('user', [{ type: 'text', text: `message ${i}` }]));
    strategy.push(entryOf('L1-0', 1, ids.slice(0, 2)));
    strategy.push(entryOf('L1-1', 1, ids.slice(2)));
    strategy.merge('L2-2', 2, ['L1-0', 'L1-1'], false);
    await manager.close();
    ({ strategy, manager } = await open(path));
    assert.deepEqual(parentsOf(strategy.all), { 'L1-0': 'L2-2', 'L1-1': 'L2-2', 'L2-2': null });
    await manager.close();
  });

  it('is seen by another instance on the store, and at every earlier moment as it was then', async () => {
    const path = storePath();
    const { strategy, manager, store } = await open(path);
    const ids = Array.from({ length: 4 }, (_, i) => manager.addMessage('user', [{ type: 'text', text: `message ${i}` }]));
    strategy.push(entryOf('L1-0', 1, ids.slice(0, 2)));
    strategy.push(entryOf('L1-1', 1, ids.slice(2)));
    const before = store.currentSequence();
    const other = new Probe();
    const second = await ContextManager.open({ store, strategy: other });
    assert.deepEqual(other.parentedInStore(['L1-0', 'L1-1']), [], 'premise: neither has a parent yet');
    strategy.merge('L2-2', 2, ['L1-0', 'L1-1']);
    assert.deepEqual(other.parentedInStore(['L1-0', 'L1-1']), ['L1-0', 'L1-1']);
    assert.deepEqual(parentsOf(other.all), { 'L1-0': 'L2-2', 'L1-1': 'L2-2', 'L2-2': null }, 'and it takes the merge up');
    assert.deepEqual(parentsOf(withParents(store.getStateJsonAt(SUMMARIES, before))), { 'L1-0': null, 'L1-1': null });
    second.close();
    await manager.close();
  });

  it('a second summary over a source leaves the source its parent, whether or not it takes it over', async () => {
    for (const takesOver of [false, true]) {
      const path = storePath();
      let { strategy, manager, store } = await open(path);
      const ids = Array.from({ length: 6 }, (_, i) => manager.addMessage('user', [{ type: 'text', text: `message ${i}` }]));
      for (let n = 0; n < 3; n++) strategy.push(entryOf(`L1-${n}`, 1, ids.slice(2 * n, 2 * n + 2)));
      strategy.merge('L2-3', 2, ['L1-0', 'L1-1']);
      assert.deepEqual(parentsOf(store.getStateJson(SUMMARIES)), { 'L1-0': null, 'L1-1': null, 'L1-2': null, 'L2-3': null });
      strategy.merge('L2-4', 2, ['L1-1', 'L1-2'], takesOver); // without its marks: a crash right after it
      const parent = takesOver ? 'L2-4' : 'L2-3';
      const stored = store.getStateJson(SUMMARIES) as SummaryEntry[];
      assert.equal(stored[1]!.mergedInto, parent, 'two list L1-1, so it says itself which one is its parent');
      assert.equal(stored[0]!.mergedInto, undefined);
      assert.deepEqual(parentsOf(withParents(stored)), { 'L1-0': 'L2-3', 'L1-1': parent, 'L1-2': 'L2-4', 'L2-3': null, 'L2-4': null });
      await manager.close();
      // The load keeps the summary L1-1 names, and drops the other, as it did when every source named its parent.
      ({ strategy, manager, store } = await open(path));
      assert.deepEqual(parentsOf(strategy.all), takesOver
        ? { 'L1-0': null, 'L1-1': 'L2-4', 'L1-2': 'L2-4', 'L2-4': null }
        : { 'L1-0': 'L2-3', 'L1-1': 'L2-3', 'L1-2': null, 'L2-3': null });
      await manager.close();
    }
  });

  it('is written on a source that another writer stored a second time, on both copies, and on no other', async () => {
    const path = storePath();
    let { strategy, manager, store } = await open(path);
    const ids = Array.from({ length: 4 }, (_, i) => manager.addMessage('user', [{ type: 'text', text: `message ${i}` }]));
    strategy.push(entryOf('L1-0', 1, ids.slice(0, 2)));
    strategy.push(entryOf('L1-1', 1, ids.slice(2)));
    store.appendToStateJson(SUMMARIES, entryOf('L1-0', 1, ids.slice(0, 2)));
    strategy.merge('L2-2', 2, ['L1-0', 'L1-1']);
    const stored = store.getStateJson(SUMMARIES) as SummaryEntry[];
    assert.deepEqual(stored.map((s) => [s.id, s.mergedInto]), [['L1-0', 'L2-2'], ['L1-1', undefined], ['L1-0', 'L2-2'], ['L2-2', undefined]]);
    await manager.close();
    ({ strategy, manager } = await open(path));
    assert.deepEqual(parentsOf(strategy.all), { 'L1-0': 'L2-2', 'L1-1': 'L2-2', 'L2-2': null });
    assert.equal(strategy.all.length, 3);
    await manager.close();
  });

  it('a parent that is not in the list is written on the source', async () => {
    const path = storePath();
    const { strategy, manager, store } = await open(path);
    const id = manager.addMessage('user', [{ type: 'text', text: 'message' }]);
    strategy.push(entryOf('L1-0', 1, [id]));
    strategy.mark('L1-0', 'L2-9');
    assert.deepEqual(parentsOf(store.getStateJson(SUMMARIES)), { 'L1-0': 'L2-9' });
    await manager.close();
  });

  it('is undone on a branch from before it, where the sources merge anew, and stays on its own', async () => {
    const path = storePath();
    let { strategy, manager, store } = await open(path);
    const ids = Array.from({ length: 4 }, (_, i) => manager.addMessage('user', [{ type: 'text', text: `message ${i}` }]));
    strategy.push(entryOf('L1-0', 1, ids.slice(0, 2)));
    strategy.push(entryOf('L1-1', 1, ids.slice(2)));
    const last = manager.addMessage('user', [{ type: 'text', text: 'the last one before the merge' }]);
    const main = manager.currentBranch().name;
    strategy.merge('L2-2', 2, ['L1-0', 'L1-1']);
    const merged = { 'L1-0': 'L2-2', 'L1-1': 'L2-2', 'L2-2': null };
    const none = { 'L1-0': null, 'L1-1': null };

    const back = manager.branchAt(last, 'before-the-merge');
    await manager.switchBranch(back);
    assert.deepEqual(parentsOf(strategy.all), none);
    assert.deepEqual(parentsOf(withParents(store.getStateJson(SUMMARIES))), none);
    assert.deepEqual(strategy.parentedInStore(['L1-0', 'L1-1']), [], 'both may merge again');
    strategy.merge('L2-7', 2, ['L1-0', 'L1-1']);
    await manager.switchBranch(main);
    assert.deepEqual(parentsOf(strategy.all), merged);
    await manager.close();

    ({ strategy, manager, store } = await open(path));
    assert.deepEqual(parentsOf(strategy.all), merged);
    await manager.switchBranch(back);
    assert.deepEqual(parentsOf(strategy.all), { 'L1-0': 'L2-7', 'L1-1': 'L2-7', 'L2-7': null });
    await manager.close();
  });

  it('is undone where a summary is let go of: what it was made from has no parent', async () => {
    const path = storePath();
    let { strategy, manager, store } = await open(path);
    build(strategy, manager);
    strategy.letGo('L2-4');
    const left = { 'L1-0': null, 'L1-1': null, 'L1-2': 'L2-5', 'L1-3': 'L2-5', 'L2-5': null };
    assert.deepEqual(parentsOf(strategy.all), left);
    assert.deepEqual(parentsOf(withParents(store.getStateJson(SUMMARIES))), left);
    await manager.close();
    ({ strategy, manager, store } = await open(path));
    assert.deepEqual(parentsOf(strategy.all), left);
    await manager.close();
  });

  it('a parent that the list does not give is written on the source', async () => {
    const path = storePath();
    const { strategy, manager, store } = await open(path);
    const ids = Array.from({ length: 4 }, (_, i) => manager.addMessage('user', [{ type: 'text', text: `message ${i}` }]));
    strategy.push(entryOf('L1-0', 1, ids.slice(0, 2)));
    strategy.push(entryOf('L1-1', 1, ids.slice(2)));
    strategy.merge('L3-2', 3, ['L1-0', 'L1-1']); // two levels up, as no merge writes one
    assert.deepEqual(parentsOf(store.getStateJson(SUMMARIES)), { 'L1-0': 'L3-2', 'L1-1': 'L3-2', 'L3-2': null });
    await manager.close();
  });
});

describe('withParents', () => {
  it('keeps a parent the entry names, and gives none where two list it, or one from another level', () => {
    const named = { ...entryOf('L1-0', 1, ['1']), mergedInto: 'L2-9' };
    const byParentId = { ...entryOf('L1-1', 1, ['2']), parentId: 'L2-9' };
    const list = [
      named, byParentId, entryOf('L1-2', 1, ['3']), entryOf('L1-3', 1, ['4']),
      entryOf('L2-4', 2, ['L1-0', 'L1-1', 'L1-2']), entryOf('L2-5', 2, ['L1-2']), entryOf('L3-6', 3, ['L1-3']),
    ];
    const before = structuredClone(list);
    const given = withParents(list);
    assert.deepEqual(parentsOf(given), { 'L1-0': 'L2-9', 'L1-1': 'L2-9', 'L1-2': null, 'L1-3': null, 'L2-4': null, 'L2-5': null, 'L3-6': null });
    assert.equal(given[0], named, 'an entry that needs nothing is the same object');
    assert.deepEqual(list, before, 'what it is given stays');
  });

  it('takes two stored copies of a parent for one, and leaves what is no summary alone', () => {
    const parent = entryOf('L2-1', 2, ['L1-0']);
    const odd = [null, 7, 'text', { id: 'x' }, { id: 'L2-3', level: 2, sourceIds: 'none' }];
    const given = withParents<unknown[]>([entryOf('L1-0', 1, ['L1-0']), parent, { ...parent }, ...odd]);
    assert.equal((given[0] as SummaryEntry).mergedInto, 'L2-1');
    assert.deepEqual(given.slice(3), odd);
    for (const other of [null, undefined, { not: 'a list' }]) assert.equal(withParents(other), other);
  });

  it('leaves the copies of a summary stored more than once as they are, so that a load keeps the one that names the parent', () => {
    const plain = entryOf('L1-0', 1, ['1']);
    const merged = { ...plain, content: 'the copy that was merged', mergedInto: 'L2-1' };
    for (const copies of [[plain, merged], [merged, plain]]) {
      const list = [...copies, entryOf('L2-1', 2, ['L1-0'])];
      assert.deepEqual(withParents(list), list);
      assert.equal(settleStoredSummaries<SummaryEntry>(withParents(list), []).summaries[0]!.content, merged.content);
    }
  });

  it('gives a random pyramid the parents its merges set, as a load reads the stored ones', () => {
    for (let seed = 1; seed <= 300; seed++) {
      let state = seed * 2654435761 % 4294967296;
      const below = (n: number) => { state = (state * 1664525 + 1013904223) % 4294967296; return Math.floor(state / 4294967296 * n); };
      const marked: SummaryEntry[] = []; // as a store in the earlier form
      let messages = 0;
      for (let step = 0; step < 60; step++) {
        const level = below(4);
        const roots = marked.filter((s) => s.level === level && s.mergedInto === undefined).slice(0, 1 + below(5));
        const id = `L${level + 1}-${marked.length}`;
        if (level === 0) marked.push(entryOf(id, 1, [`m${messages++}`, `m${messages++}`]));
        else if (roots.length > 0) {
          marked.push(entryOf(id, level + 1, roots.map((s) => s.id), { first: roots[0]!.sourceRange.first, last: roots.at(-1)!.sourceRange.last }));
          // Now and then an earlier version marked them, on the entry.
          for (const root of roots) root.mergedInto = id;
        }
      }
      const bare = marked.map(({ mergedInto, ...s }) => (below(4) === 0 && mergedInto !== undefined ? { ...s, mergedInto } : s)) as SummaryEntry[];
      assert.deepEqual(withParents(bare), marked, `seed ${seed}`);
      const [now, then] = [withParents(bare), marked].map((list) => settleStoredSummaries<SummaryEntry>(list, []));
      assert.deepEqual(now!.summaries, then!.summaries, `seed ${seed}: loaded`);
      assert.equal(settlingRepaired(now!), false, `seed ${seed}: nothing to repair`);
      // An earlier version's load, which has only its own repair, comes to the same.
      assert.deepEqual(settleStoredSummaries<SummaryEntry>(bare, []).summaries, marked, `seed ${seed}: in an earlier version`);
    }
  });
});
