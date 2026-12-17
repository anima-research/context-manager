/** While the strategy's own summaries are still the store's (heldAsStoredAt), a compression and a
 *  merge's marks don't read the stored list. Once another writer moves it, they do. */

import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsStore } from '@animalabs/chronicle';
import { ContextManager, AutobiographicalStrategy, withParents, type SummaryEntry } from '../src/index.js';

const SUMMARIES = 'default/autobio:summaries';
/** A summary only another writer knows. */
const FOREIGN = { id: 'L9-900', level: 9, content: 'x', tokens: 1, sourceLevel: 8, sourceIds: ['gone'], sourceRange: { first: 'gone', last: 'gone' }, created: 1 };

/** Answers in a later job, as a real call does. While `refuse` is set, every request is kept as text and refused. */
function model() {
  const state = { refuse: false, refused: [] as string[] };
  const complete = async (request: { messages: unknown }) => {
    if (state.refuse) state.refused.push(JSON.stringify(request.messages));
    await new Promise(setImmediate);
    return {
      content: state.refuse ? [] : [{ type: 'text', text: 'A summary of what happened.' }],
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
    const rows = withParents(stored(store));
    assert.equal(new Set(rows.map((row) => row.id)).size, rows.length, 'no row was written over another');
    const merges = rows.filter((row) => row.level > 1 && row.id !== FOREIGN.id);
    assert.ok(merges.length > 0, 'premise: a merge landed');
    for (const merge of merges) {
      for (const id of merge.sourceIds) {
        assert.equal(rows.find((row) => row.id === id)?.mergedInto, merge.id);
        assert.equal(stored(store).find((row) => row.id === id)!.mergedInto, undefined, 'the list gives it: nothing is stored on the source');
      }
    }
  });

  it('a summary whose id memory gives twice is written to its own row', async (t) => {
    const { manager, store, strategy } = await open(t, 1000);
    await take(manager, 20);
    const before = stored(store);
    const [first, second] = strategy.held();
    first!.id = second!.id;
    (strategy as unknown as { setMergedInto(entry: SummaryEntry, id: string): void }).setMergedInto(second!, 'L2-900');
    assert.deepEqual(stored(store), before.map((row, i) => (i === 1 ? { ...row, mergedInto: 'L2-900' } : row)));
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
});
