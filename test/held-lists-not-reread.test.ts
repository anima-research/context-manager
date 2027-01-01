/** While the strategy's own summaries are still the store's (heldAsStoredAt), a compression and a
 *  merge's marks don't read the stored list. Once another writer moves it, they do. */

import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsStore } from '@animalabs/chronicle';
import { ContextManager, AutobiographicalStrategy, type SummaryEntry } from '../src/index.js';
import { placeItems, unplaceItems } from './_harness/placed-store.js';

const SUMMARIES = 'default/autobio:summaries';
/** A summary only another writer knows. */
const FOREIGN = { id: 'L9-900', level: 9, content: 'x', tokens: 1, sourceLevel: 8, sourceIds: ['gone'], sourceRange: { first: 'gone', last: 'gone' }, created: 1 };

/** Answers in a later job, as a real call does, with `during` run before it. While `refuse` is set, every request is kept whole, as text, and refused. */
function model() {
  const state = { refuse: false, refused: [] as string[], text: 'A summary of what happened.', during: (): void => {} };
  const complete = async (request: unknown) => {
    if (state.refuse) state.refused.push(JSON.stringify(request));
    await new Promise(setImmediate);
    state.during();
    return {
      content: state.refuse ? [] : [{ type: 'text', text: state.text }],
      stopReason: state.refuse ? 'refusal' : 'end_turn', usage: { inputTokens: 80, outputTokens: 20 },
    };
  };
  return Object.assign(state, { membrane: { complete } as never });
}

/** Counts the whole reads of the stored summaries, in all and during each mark. */
class Counted extends AutobiographicalStrategy {
  reads = 0;
  readonly readsPerMark: number[] = [];
  held(): SummaryEntry[] { return this.summaries; }
  /** Carries a summary up a level alone, as executeMerge's carry does. */
  carryAlone(summary: SummaryEntry): SummaryEntry {
    const { mergedInto: _mergedInto, ...rest } = summary;
    const carried = { ...rest, id: `L${summary.level + 1}-900`, level: summary.level + 1, sourceLevel: summary.level, sourceIds: [summary.id], carriedFrom: summary.id } as SummaryEntry;
    this.pushSummary(carried);
    this.setMergedInto(summary, carried.id);
    return carried;
  }
  protected override setMergedInto(entry: SummaryEntry, mergedIntoId: string): void {
    const before = this.reads;
    super.setMergedInto(entry, mergedIntoId);
    this.readsPerMark.push(this.reads - before);
  }
}

async function open(
  t: TestContext, mergeThreshold: number, { membrane } = model(), fallbacks = 3,
): Promise<{ manager: ContextManager; store: JsStore; strategy: Counted }> {
  const dir = mkdtempSync(join(tmpdir(), 'cm-held-lists-'));
  const strategy = new Counted({
    compressionModel: 'test-compression-model', hierarchical: true, mergeThreshold, targetChunkTokens: 100, compressionRefusalCurveFallbacks: fallbacks,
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

/** Add 8 messages and let the compressions they make due be refused. The requests among them that show a merged summary are recall variants. */
async function refused(manager: ContextManager, strategy: Counted, calls: ReturnType<typeof model>): Promise<{ variants: string[]; compressions: number }> {
  calls.refuse = true;
  for (let i = 0; i < 8; i++) manager.addMessage('User', [{ type: 'text', text: `later ${i}: ${'one more considered sentence. '.repeat(8)}` }]);
  for (let i = 0; i < 4; i++) await manager.tick();
  const merged = strategy.held().filter((summary) => summary.mergedInto).map((summary) => `Recall memory ${summary.id}.`);
  const variants = calls.refused.filter((sent) => merged.some((header) => sent.includes(header)));
  const compressions = calls.refused.length - variants.length;
  assert.ok(compressions > 0, 'premise: a compression was refused');
  return { variants, compressions };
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

  it('a summary whose id memory gives twice is written to its own row', async (t) => {
    const { manager, store, strategy } = await open(t, 1000);
    await take(manager, 20);
    const before = stored(store);
    const [first, second, third] = strategy.held();
    first!.id = second!.id;
    const marking = strategy as unknown as { setMergedInto(entry: SummaryEntry, id: string): void };
    marking.setMergedInto(second!, 'L2-900');
    assert.deepEqual(stored(store), before.map((row, i) => (i === 1 ? { ...row, mergedInto: 'L2-900' } : row)));
    // That write doesn't make memory the store's list again: the next one looks its place up in the store too.
    strategy.reads = 0;
    marking.setMergedInto(third!, 'L2-900');
    assert.ok(strategy.reads > 0, 'the stored list was read');
    assert.deepEqual(stored(store), before.map((row, i) => (i === 1 || i === 2 ? { ...row, mergedInto: 'L2-900' } : row)));
  });

  for (const changed of [false, true]) {
    it(`a refused compression ${changed ? 'tries no' : 'tries a'} recall variant over summaries ${changed ? 'changed in memory only' : 'the store holds'}`, async (t) => {
      const calls = model();
      const { manager, strategy } = await open(t, 3, calls);
      await take(manager, 60);
      const leaves = strategy.held().filter((summary) => summary.level === 1 && summary.mergedInto);
      assert.ok(leaves.length > 0, 'premise: a merge landed');
      if (changed) for (const leaf of leaves) leaf.content = 'never written';
      const { variants } = await refused(manager, strategy, calls);
      assert.equal(variants.length > 0, !changed);
      assert.ok(!calls.refused.some((sent) => sent.includes('never written')));
    });
  }

  it('a refused compression reads the stored list once for all its recall variants', async (t) => {
    const calls = model();
    const { manager, strategy } = await open(t, 3, calls);
    await take(manager, 60);
    strategy.reads = 0;
    const { variants, compressions } = await refused(manager, strategy, calls);
    assert.ok(variants.length > compressions, `premise: more variants (${variants.length}) than compressions (${compressions})`);
    assert.ok(strategy.reads <= compressions, `${strategy.reads} reads for ${compressions} refused compressions`);
  });

  it('a recall variant the store does not hold leaves its turn to the next one, and is named once', async (t) => {
    const calls = model();
    const { manager, strategy } = await open(t, 3, calls, 1);
    await take(manager, 60);
    const at = new Map(manager.getAllMessages().map((message, i) => [message.id, i]));
    const parents = strategy.held().filter((summary) => summary.level > 1 && !summary.mergedInto)
      .sort((a, b) => at.get(b.sourceRange.last)! - at.get(a.sourceRange.last)!);
    assert.ok(parents.length > 1, 'premise: two parents a variant can open');
    const [newest, next] = parents;
    for (const child of strategy.held()) if (newest!.sourceIds.includes(child.id)) child.content = 'never written';
    const lines: string[] = [];
    for (const method of ['warn', 'error'] as const) t.mock.method(console, method, (...args: unknown[]) => { lines.push(args.join(' ')); });
    const { variants } = await refused(manager, strategy, calls);
    assert.ok(variants.some((sent) => next!.sourceIds.some((id) => sent.includes(`Recall memory ${id}.`))), "the next parent's variant was sent");
    const named = lines.filter((line) => line.includes('recall variant'));
    assert.equal(named.length, 1, named.join('\n'));
    assert.ok(named[0]!.includes(`[${newest!.id}]`), named[0]);
  });

  // The variants are decided before the first call, and all of them stand: the ones left would show the parent's old text beside another's children.
  for (const [what, write] of [
    ['another manager edits its parent', (parent, other) => other.editSummaryText(parent.id, 'edited meanwhile', { by: 'another manager' }, { apply: true })],
    ['another manager edits a child of its parent', (parent, other) => other.editSummaryText(parent.sourceIds[0]!, 'edited meanwhile', { by: 'another manager' }, { apply: true })],
    ['another manager takes out a row under its parent', (parent, other) => other.retractRows([parent.sourceRange.first], { undone: true })],
    ['the same manager takes out a row under its parent', (parent, _other, own) => own.retractRows([parent.sourceRange.first], { undone: true })],
    ["the same manager's edit of a child of its parent is refused by the store", (parent, _other, own) => {
      const store = own.getStore();
      const write = store.editStateItem;
      store.editStateItem = () => { throw new Error('zz no write'); };
      try {
        assert.throws(() => own.editSummaryText(parent.sourceIds[0]!, 'edited meanwhile', { by: 'test' }, { apply: true }), /zz no write/);
      } finally {
        store.editStateItem = write;
      }
      assert.equal(own.getSummary(parent.sourceIds[0]!)!.content, 'edited meanwhile', 'premise: only memory has the edit');
      assert.ok(!stored(store).some((row) => row.content === 'edited meanwhile'), 'premise: only memory has the edit');
    }],
  ] as Array<[string, (parent: SummaryEntry, other: ContextManager, own: ContextManager) => void]>) {
    it(`the newest parent's recall variant is sent as built before the first call where ${what} during it`, async (t) => {
      const calls = model();
      const { manager, store, strategy } = await open(t, 3, calls, 1);
      await take(manager, 60);
      const at = new Map(manager.getAllMessages().map((message, i) => [message.id, i]));
      const [newest, next] = strategy.held().filter((summary) => summary.level > 1 && !summary.mergedInto)
        .sort((a, b) => at.get(b.sourceRange.last)! - at.get(a.sourceRange.last)!);
      assert.ok(newest && next, 'premise: two parents a variant can open');
      manager.editSummaryText(newest.id, 'the old text of the newest parent', { by: 'test' }, { apply: true });
      const parent = structuredClone(newest);
      const children = parent.sourceIds.map((id) => structuredClone(strategy.held().find((summary) => summary.id === id)!));
      const second = await ContextManager.open({ store, strategy: new Counted(strategy['config']), membrane: model().membrane });
      t.after(() => second.close());
      let writes = 0;
      calls.during = () => { if (calls.refuse && writes === 0) { write(parent, second, manager); writes++; } };
      await refused(manager, strategy, calls);
      assert.ok(writes > 0, 'premise: the write came during the canonical call');
      // The whole request: the canonical one, with the parent's pair replaced by its children's.
      const request = JSON.parse(calls.refused[0]!) as { messages: Array<{ participant: string; content: unknown }> };
      const expected = request.messages;
      const pair = expected.findIndex((message) => JSON.stringify(message.content).includes(`Recall memory ${parent.id}.`));
      assert.ok(JSON.stringify(expected[pair + 1]!.content).includes(parent.content), 'premise: the canonical request shows the parent');
      const { participant } = expected[pair + 1]!;
      expected.splice(pair, 2, ...children.flatMap((child) => [
        { participant: 'Context Manager', content: [{ type: 'text', text: `[CM] Recall memory ${child.id}.` }] },
        { participant, content: [{ type: 'text', text: child.content }] },
      ]));
      assert.deepEqual(JSON.parse(calls.refused[1]!), request);
      assert.ok(!calls.refused[1]!.includes(parent.content), "the parent's old text is not sent again");
    });
  }

  // A model can answer with half of a surrogate pair, and the store keeps U+FFFD for it. Were memory to keep
  // the half, the variants built from it would be dropped, and the next attempt would be another family's.
  it('a refused chunk pays for each request once where a summary was answered with half a surrogate pair', async (t) => {
    const calls = model();
    calls.text = 'A summary cut in half \ud83d';
    const { manager, store, strategy } = await open(t, 3, calls);
    await take(manager, 60);
    assert.ok(stored(store).some((row) => row.level > 1 && row.content.endsWith('\ufffd')), 'premise: the store replaced a half');
    assert.deepEqual(strategy.held().map((summary) => summary.content), stored(store).map((row) => row.content));
    const { variants } = await refused(manager, strategy, calls);
    assert.ok(variants.length > 0, 'the recall variants were sent');
    for (let i = 0; i < 4; i++) {
      await manager.compile({ maxTokens: 100_000, reserveForResponse: 0 }); // queues the refused chunks again
      await manager.tick();
    }
    assert.equal(new Set(calls.refused.map((sent) => JSON.stringify((JSON.parse(sent) as { messages: unknown }).messages))).size, calls.refused.length, 'no request was sent twice');
  });

  // getSummary hands out memory's own entry, and nothing tells the strategy that a host changed it.
  it('an edit of a summary whose id a host changed in memory is written over no stored row', async (t) => {
    const { manager, store, strategy } = await open(t, 1000);
    await take(manager, 20);
    const before = stored(store);
    manager.getSummary(before[0]!.id)!.id = 'L1-99';
    manager.editSummaryText('L1-99', 'edited', { by: 'test' }, { apply: true });
    assert.deepEqual(stored(store), before);
    // Memory isn't trusted as the store's list any more: the next write looks its place up there.
    await new Promise(setImmediate); // the shared copy goes
    strategy.reads = 0;
    manager.editSummaryText(before[1]!.id, 'edited', { by: 'test' }, { apply: true });
    assert.ok(strategy.reads > 0, 'the stored list was read');
    assert.deepEqual(stored(store).map((row) => [row.id, row.content]), before.map((row, i) => [row.id, i === 1 ? 'edited' : row.content]));
  });

  it('a mark whose stored row could not be read is placed by the stored list', async (t) => {
    const { manager, store, strategy } = await open(t, 1000);
    await take(manager, 20);
    const before = stored(store);
    const own = store as unknown as Record<string, unknown>;
    own.getStateItemJson = () => { throw new Error('zz no item'); };
    strategy.reads = 0;
    try { (strategy as unknown as { setMergedInto(entry: SummaryEntry, id: string): void }).setMergedInto(strategy.held()[1]!, 'L2-900'); } finally { delete own.getStateItemJson; }
    assert.ok(strategy.reads > 0, 'the stored list was read');
    assert.deepEqual(stored(store), before.map((row, i) => (i === 1 ? { ...row, mergedInto: 'L2-900' } : row)));
  });

  for (const [what, by] of [
    ['throws when read', { get by(): string { throw new Error('zz by'); } }],
    ['cannot be made JSON', { by: 1n as unknown as string }],
  ] as const) {
    it(`an edit whose author ${what} changes nothing, in memory or in the store`, async (t) => {
      const { manager, store, strategy } = await open(t, 1000);
      await take(manager, 20);
      const before = stored(store);
      assert.throws(() => strategy.editSummaryText(before[0]!.id, 'edited', by, { apply: true }));
      assert.deepEqual(JSON.parse(JSON.stringify(strategy.held())), before);
      assert.deepEqual(stored(store), before);
    });
  }

  it('an edit of an entry that cannot be made JSON changes nothing, and an author is read once', async (t) => {
    const { manager, store, strategy } = await open(t, 1000);
    await take(manager, 20);
    const before = stored(store);
    const [first, second] = strategy.held() as Array<SummaryEntry & { extra?: bigint }>;
    first!.extra = 1n; // as a load gives a very large integer
    assert.throws(() => strategy.editSummaryText(first!.id, 'edited', { by: 'test' }, { apply: true }), TypeError);
    delete first!.extra;
    assert.deepEqual(JSON.parse(JSON.stringify(strategy.held())), before);
    let read = 0;
    const by = { toJSON: () => { if (read++ > 0) throw new Error('zz again'); return 'an author'; } } as unknown as string;
    strategy.editSummaryText(second!.id, 'edited', { by }, { apply: true });
    assert.equal(stored(store)[1]!.external?.by, 'an author');
    assert.deepEqual(stored(store), JSON.parse(JSON.stringify(strategy.held())));
  });

  it("an edit is written where the store can't give the list's revision", async (t) => {
    const { manager, store, strategy } = await open(t, 1000);
    await take(manager, 20);
    const before = stored(store);
    const own = store as unknown as Record<string, unknown>;
    own.stateHeadOffset = () => { throw new Error('zz no revision'); };
    try { manager.editSummaryText(before[1]!.id, 'edited', { by: 'test' }, { apply: true }); } finally { delete own.stateHeadOffset; }
    assert.deepEqual(stored(store).map((row) => row.content), before.map((row, i) => (i === 1 ? 'edited' : row.content)));
  });

  it('an edited text is held as the store keeps it', async (t) => {
    const { manager, store, strategy } = await open(t, 1000);
    await take(manager, 20);
    const id = strategy.held()[0]!.id;
    strategy.editSummaryText(id, 'edited \ud83d', { by: 'test' }, { apply: true });
    assert.equal(strategy.held()[0]!.content, 'edited \ufffd');
    assert.deepEqual(stored(store), JSON.parse(JSON.stringify(strategy.held())));
  });

  it('an edited text whose place the store refused to look up is held as the store would keep it', async (t) => {
    const { manager, store, strategy } = await open(t, 1000);
    await take(manager, 20);
    store.setStateJson(SUMMARIES, stored(store)); // another writer's, so the place is looked up in the store
    const read = store.getStateJson;
    store.getStateJson = () => { throw new Error('zz no read'); };
    try {
      assert.throws(() => strategy.editSummaryText(strategy.held()[0]!.id, 'edited \ud83d', { by: 'test' }, { apply: true }), /zz no read/);
    } finally {
      store.getStateJson = read;
    }
    assert.equal(strategy.held()[0]!.content, 'edited \ufffd');
  });

  it('a mark that the store refused to look up leaves memory not trusted as its list', async (t) => {
    const { manager, store, strategy } = await open(t, 1000);
    await take(manager, 20);
    const before = stored(store);
    const [first, second] = strategy.held();
    const marking = strategy as unknown as { setMergedInto(entry: SummaryEntry, id: string): void };
    const own = store as unknown as Record<string, unknown>;
    const read = own.getStateJson;
    own.getStateLen = () => { throw new Error('zz no count'); };
    own.getStateJson = () => { throw new Error('zz no read'); };
    try {
      assert.throws(() => marking.setMergedInto(first!, 'L2-900'), /zz no read/);
    } finally {
      delete own.getStateLen;
      own.getStateJson = read;
    }
    assert.deepEqual(stored(store), before, 'premise: only memory has the mark');
    strategy.reads = 0;
    marking.setMergedInto(second!, 'L2-900');
    assert.ok(strategy.reads > 0, 'the stored list was read');
    assert.deepEqual(stored(store), before.map((row, i) => (i === 1 ? { ...row, mergedInto: 'L2-900' } : row)));
  });

  it('the shared copy of one store is not another store\'s', async (t) => {
    const { manager, store, strategy } = await open(t, 1000);
    await take(manager, 8);
    const inside = strategy as unknown as { store: unknown; readPersistedSummariesShared(): SummaryEntry[] };
    assert.ok(inside.readPersistedSummariesShared().length > 0, 'premise: the shared copy is there');
    // Another store whose branch and head read the same.
    inside.store = { currentBranch: () => store.currentBranch(), stateHeadOffset: (id: string) => store.stateHeadOffset(id), getStateJson: () => [] };
    try {
      assert.deepEqual(inside.readPersistedSummariesShared(), []);
    } finally {
      inside.store = store;
    }
  });

  // A carried parent's variant shows the children of the summary it was carried from (#553).
  for (const changed of [false, true]) {
    it(`a carried parent's recall variant is ${changed ? 'not sent where its children changed in memory only' : 'sent where the store holds its children'}`, async (t) => {
      const calls = model();
      const { manager, strategy } = await open(t, 3, calls);
      await take(manager, 60);
      const parent = strategy.held().filter((summary) => summary.level > 1 && !summary.mergedInto).at(-1)!;
      const carried = strategy.carryAlone(parent);
      const children = strategy.held().filter((summary) => parent.sourceIds.includes(summary.id));
      assert.ok(children.length > 1, 'premise: the carried summary was merged from others');
      if (changed) children[0]!.content = 'never written';
      await refused(manager, strategy, calls);
      assert.ok(calls.refused.some((sent) => sent.includes(`Recall memory ${carried.id}.`)), 'premise: a request recalls the carried parent');
      const opened = calls.refused.filter((sent) => children.every((child) => sent.includes(`Recall memory ${child.id}.`)));
      assert.equal(opened.length > 0, !changed);
      assert.ok(!calls.refused.some((sent) => sent.includes('never written')));
    });
  }
});

/** The one way a held list could do harm is to differ from the store's while the strategy takes it for that list. */
describe("the strategy never takes its list for the store's where the two differ", () => {
  const inside = (strategy: Counted) => strategy as unknown as {
    heldList(stateId: string, mirror: readonly unknown[]): boolean;
    pushSummary(entry: SummaryEntry): void;
    setMergedInto(entry: SummaryEntry, id: string): void;
  };
  /** Whether the strategy takes its list for the store's, having checked that it then is. */
  const trusts = (store: JsStore, strategy: Counted, when: string): boolean => {
    const trusted = inside(strategy).heldList(SUMMARIES, strategy.held());
    if (trusted) assert.deepEqual(JSON.parse(JSON.stringify(strategy.held())), stored(store), when);
    return trusted;
  };
  const another = (summary: SummaryEntry, n: number): SummaryEntry => ({ ...summary, id: `L1-${900 + n}`, content: `another ${n}` });

  it('a second manager on the store, writing in turn', async (t) => {
    const { manager, store, strategy } = await open(t, 3);
    await take(manager, 20);
    const other = new Counted(strategy['config']);
    const second = await ContextManager.open({ store, strategy: other, membrane: model().membrane });
    t.after(() => second.close());
    assert.ok(trusts(store, strategy, 'before') && trusts(store, other, 'before'), 'premise: both hold the list');
    inside(other).setMergedInto(other.held()[0]!, 'L2-900');
    assert.equal(trusts(store, strategy, 'after the other marked'), false);
    assert.equal(trusts(store, other, 'after its own mark'), true);
    // Its own write over the other's doesn't make its list the store's again.
    inside(strategy).pushSummary(another(strategy.held()[1]!, 1));
    assert.equal(trusts(store, strategy, 'after its own append'), false);
    assert.equal(trusts(store, other, "after the first's append"), false);
  });

  for (const value of [{}, 'no list', 42, null]) {
    it(`a stored ${JSON.stringify(value)} where the list belongs`, async (t) => {
      const { manager, store, strategy } = await open(t, 1000);
      const trusted = () => inside(strategy).heldList(SUMMARIES, strategy.held());
      assert.equal(trusted(), true, 'premise: a list never written is held as an empty one');
      store.setStateJson(SUMMARIES, value);
      await manager.setStrategy(strategy);
      assert.equal(trusted(), false, 'after the load');
      (strategy as unknown as { storeWrittenElsewhere(): boolean }).storeWrittenElsewhere();
      assert.equal(trusted(), false, 'after a compare');
      inside(strategy).pushSummary({ ...FOREIGN });
      assert.equal(trusted(), false, 'after an append');
    });
  }

  for (const landed of [false, true]) {
    it(`a write that ${landed ? 'lands and then throws' : 'the store refuses'}`, async (t) => {
      const { manager, store, strategy } = await open(t, 1000);
      await take(manager, 20);
      const own = store as unknown as Record<string, (...args: unknown[]) => unknown>;
      const writes: Array<[string, () => void]> = [
        ['appendToStateJson', () => inside(strategy).pushSummary(another(strategy.held()[1]!, 1))],
        ['editStateItem', () => inside(strategy).setMergedInto(strategy.held()[0]!, 'L2-900')],
      ];
      for (const [name, write] of writes) {
        await manager.setStrategy(strategy);
        assert.ok(trusts(store, strategy, name), 'premise: the list is held');
        const real = own[name]!;
        own[name] = (...args) => {
          if (landed) real.apply(store, args);
          throw new Error('zz');
        };
        try { assert.throws(write, /zz/); } finally { delete own[name]; }
        assert.equal(trusts(store, strategy, `after ${name} threw`), false);
      }
    });
  }

  it('a branch forked, written and left again', async (t) => {
    const { manager, store, strategy } = await open(t, 1000);
    await take(manager, 20);
    const main = store.currentBranch().name;
    const before = stored(store);
    await manager.fork('side');
    inside(strategy).setMergedInto(strategy.held()[0]!, 'L2-900');
    assert.equal(trusts(store, strategy, 'on the fork'), true);
    // A host that moves the store itself, before the strategy loads again.
    store.switchBranch(main);
    assert.equal(trusts(store, strategy, 'the store moved under it'), false);
    await manager.switchBranch(main);
    assert.equal(trusts(store, strategy, 'loaded again'), true);
    assert.deepEqual(stored(store), before);
  });

  it('a write of the list lets the shared copy go', async (t) => {
    const { manager, strategy } = await open(t, 1000);
    await take(manager, 20);
    const shared = strategy as unknown as { readPersistedSummariesShared(): unknown; _persistedSummariesMemo: unknown };
    shared.readPersistedSummariesShared();
    assert.ok(shared._persistedSummariesMemo, 'premise: a copy is shared');
    inside(strategy).setMergedInto(strategy.held()[0]!, 'L2-900');
    assert.equal(shared._persistedSummariesMemo, null);
  });

  it('a reload lets the shared copy go before it reads the list', async (t) => {
    const { manager, store, strategy } = await open(t, 1000);
    await take(manager, 20);
    const shared = strategy as unknown as { readPersistedSummariesShared(): unknown; _persistedSummariesMemo: unknown; takeUpStoreState(): void };
    shared.readPersistedSummariesShared();
    assert.ok(shared._persistedSummariesMemo, 'premise: a copy is shared');
    const read = store.getStateJson;
    const during: unknown[] = [];
    store.getStateJson = (id: string) => { if (id === SUMMARIES) during.push(shared._persistedSummariesMemo); return read(id); };
    try { shared.takeUpStoreState(); } finally { store.getStateJson = read; }
    assert.deepEqual(during, [null]);
  });
});

describe('summaries held as the store holds them, on a store that says where it keeps each item', () => {
  /** As `open`, without counting the reads the harness makes to work out the places: it reads the whole list for them,
   *  so these tests show which calls the strategy makes, not what a chronicle with places would read. */
  async function openPlaced(t: TestContext, mergeThreshold: number, calls = model()): Promise<Awaited<ReturnType<typeof open>> & { read: number[]; places(): Set<number> }> {
    const { read } = placeItems();
    t.after(unplaceItems);
    const opened = await open(t, mergeThreshold, calls);
    const store = opened.store as unknown as { getStateItemPlaces(id: string): Buffer | null };
    const places = store.getStateItemPlaces.bind(store);
    store.getStateItemPlaces = (id) => {
      const before = opened.strategy.reads;
      try { return places(id); } finally { opened.strategy.reads = before; }
    };
    const now = (): Set<number> => new Set(Array.from(new BigUint64Array(new Uint8Array(store.getStateItemPlaces(SUMMARIES)!).buffer), Number));
    return { ...opened, read, places: now };
  }

  it('compressions and merges ask for places and items, not for the list as JSON, and each mark lands on its own row', async (t) => {
    const { manager, store, strategy } = await openPlaced(t, 3);
    await take(manager, 60);
    assert.equal(strategy.reads, 0);
    const rows = stored(store);
    const merges = rows.filter((row) => row.level > 1);
    assert.ok(merges.length > 0, 'premise: a merge landed');
    for (const merge of merges) {
      for (const id of merge.sourceIds) assert.equal(rows.find((row) => row.id === id)?.mergedInto, merge.id);
    }
  });

  it("after another writer's summary moves the list, each mark still lands on its own row, and none asks for the list as JSON", async (t) => {
    const { manager, store, strategy } = await openPlaced(t, 3);
    await take(manager, 8);
    store.setStateJson(SUMMARIES, [FOREIGN, ...stored(store)]);
    await take(manager, 60);
    assert.deepEqual(strategy.readsPerMark.filter((reads) => reads > 0), []);
    const rows = stored(store);
    assert.equal(new Set(rows.map((row) => row.id)).size, rows.length, 'no row was written over another');
    const merges = rows.filter((row) => row.level > 1 && row.id !== FOREIGN.id);
    assert.ok(merges.length > 0, 'premise: a merge landed');
    for (const merge of merges) {
      for (const id of merge.sourceIds) assert.equal(rows.find((row) => row.id === id)?.mergedInto, merge.id);
    }
  });

  it("a merge's check asks the store, not memory that lost a mark", async (t) => {
    const { manager, store, strategy } = await openPlaced(t, 3);
    await take(manager, 60);
    const sources = strategy.held().filter((summary) => summary.level === 1 && summary.mergedInto).slice(0, 3);
    assert.equal(sources.length, 3, 'premise: a merge landed');
    const before = stored(store);
    for (const source of sources) delete source.mergedInto;
    const parented = (strategy as unknown as { parentedMergeSources(sources: SummaryEntry[]): string[] }).parentedMergeSources(sources);
    assert.deepEqual(parented, sources.map((source) => source.id));
    assert.deepEqual(stored(store), before);
  });

  it("after another writer's summary moves the list, a compression reads that summary, not the ones from before", async (t) => {
    const { manager, store, strategy, read, places } = await openPlaced(t, 1000);
    await take(manager, 60);
    store.appendToStateJson(SUMMARIES, FOREIGN);
    await take(manager, 8);
    (strategy as unknown as { storedSummaries(): unknown }).storedSummaries(); // the newest too: nothing has asked for it yet
    const before = places();
    const count = stored(store).length;
    store.appendToStateJson(SUMMARIES, { ...FOREIGN, id: 'L9-901' });
    strategy.reads = read.length = 0;
    await take(manager, 20);
    assert.ok(stored(store).length > count + 1, 'premise: it compressed');
    const listed = places();
    assert.ok(read.some((place) => listed.has(place)), 'premise: it asked the store');
    assert.deepEqual([strategy.reads, read.filter((place) => before.has(place)).length], [0, 0]);
  });

  for (const changed of [false, true]) {
    it(`a refused compression ${changed ? 'tries no' : 'tries a'} recall variant over summaries ${changed ? 'changed in memory only' : 'the store holds'}, and reads no summary twice`, async (t) => {
      const calls = model();
      const { manager, strategy, read, places } = await openPlaced(t, 3, calls);
      await take(manager, 60);
      const leaves = strategy.held().filter((summary) => summary.level === 1 && summary.mergedInto);
      assert.ok(leaves.length > 0, 'premise: a merge landed');
      if (changed) for (const leaf of leaves) leaf.content = 'never written';
      strategy.reads = read.length = 0;
      const { variants } = await refused(manager, strategy, calls);
      assert.equal(variants.length > 0, !changed);
      assert.ok(!calls.refused.some((sent) => sent.includes('never written')));
      assert.equal(strategy.reads, 0);
      // A text changed in memory is compared with the stored one again, once.
      const summaries = places();
      const times = new Map<number, number>();
      for (const place of read) if (summaries.has(place)) times.set(place, (times.get(place) ?? 0) + 1);
      assert.ok(Math.max(0, ...times.values()) <= 1, `a summary was read ${Math.max(...times.values())} times`);
    });
  }
});
