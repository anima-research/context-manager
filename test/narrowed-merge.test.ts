import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { SummaryEntry } from '../src/types/index.js';
import { mergeRecordHoldsIn, narrowRefusedRun } from '../src/strategies/merge-runs.js';
import { strandedInStore } from '../src/repair/topology.js';
import { residentStrategyOptions } from '../scripts/resident-settings.js';
import {
  Autobiographical, FOLDING_MODES, Fixture, Knowledge, POLICY_BLOCK, answer, assertCarried, assertLeftOut, dir, failure, first, quietly, type ProbeClass, type Sent,
} from './fixtures/merge-quarantine-fixture.js';

const ON = { compressionMergeSplitFallback: true };

const shows = (fx: Fixture, request: Sent, summary: SummaryEntry): boolean =>
  request.text.includes(first(summary)) || fx.rawUnder(summary).some((raw) => request.text.includes(raw));

interface Group { fx: Fixture; before: SummaryEntry; sources: SummaryEntry[]; after: SummaryEntry[] }

async function group(name: string, config: Record<string, unknown> = {}, size = 6, Strategy: ProbeClass = Autobiographical): Promise<Group> {
  const fx = await Fixture.grown(name, { ...ON, ...config }, Strategy, 4 * (size + 3));
  const l1s = fx.inOrder(1);
  assert.ok(l1s.length >= size + 3, `premise: a summary before the group and two after it (${l1s.length})`);
  return { fx, before: l1s[0]!, sources: l1s.slice(1, 1 + size), after: l1s.slice(1 + size) };
}

const refuseMergesShowing = ({ fx, sources }: Group, places: number[]): void => {
  const refused = places.flatMap((place) => [first(sources[place - 1]!), ...fx.rawUnder(sources[place - 1]!)]);
  fx.state.refuse = (request) => request.kind === 'merge' && refused.some((text) => request.text.includes(text));
};

async function nextMerge(fx: Fixture): Promise<void> {
  const asked = (): number => fx.sent.filter((request) => request.kind === 'merge').length;
  const from = asked();
  for (let i = 0; i < 10 && asked() === from; i++) await fx.ticks(1);
  assert.equal(asked(), from + 1, 'premise: one more merge was asked for');
}

async function settle(fx: Fixture): Promise<void> {
  for (let i = 0; i < 60 && fx.strategy.queue.length > 0; i++) await fx.ticks(1);
  assert.equal(fx.strategy.queue.length, 0, 'premise: no merge waits');
}

const places = (sources: SummaryEntry[], ids: unknown): number[] =>
  (ids as string[]).map((id) => sources.findIndex((s) => s.id === id) + 1);
const merged = ({ fx, sources }: Group, level = 2): number[][] => fx.inOrder(level).map((s) => places(sources, s.sourceIds));
const held = ({ fx, sources }: Group): number[][] => {
  const settled = new Set([...fx.strategy.all.filter((s) => s.mergedInto).map((s) => s.id), ...fx.strategy.queue.flatMap((m) => m.sourceIds)]);
  return fx.strategy.records().map((r) => places(sources, (r.sourceIds as string[]).filter((id) => !settled.has(id)))).filter((left) => left.length > 0).sort((a, b) => a[0]! - b[0]!);
};
const waiting = ({ fx, sources }: Group): number[][] => fx.strategy.queue.map((m) => places(sources, m.sourceIds));
const keptOut = ({ fx, sources }: Group): number[] =>
  places(sources, fx.strategy.heldIds()).sort();

async function pairWaiting(name: string, refused: number[], config: Record<string, unknown> = {}): Promise<Group> {
  const g = await group(name, config, 3);
  refuseMergesShowing(g, refused);
  await g.fx.merge(2, g.sources);
  await g.fx.ticks(1);
  assert.deepEqual({ waiting: waiting(g), records: held(g), keptOut: keptOut(g) }, { waiting: [[1, 2]], records: [[3]], keptOut: [3] },
    'premise: a pair waits, and the record of its group holds the third summary');
  return g;
}

describe('compressionMergeSplitFallback: a merge refused for its content', () => {
  for (const [refused, expected] of [
    [[1], { merged: [[2, 3], [4, 5, 6]], held: [[1]], refusals: 4 }],
    [[2], { merged: [[4, 5, 6]], held: [[1, 2, 3]], refusals: 5 + 1 }],
    [[5], { merged: [[1, 2, 3]], held: [[4, 5, 6]], refusals: 5 }],
    [[3, 4], { merged: [[1, 2], [5, 6]], held: [[3], [4]], refusals: 5 }],
    [[1, 2, 3, 4, 5, 6], { merged: [], held: [[1, 2, 3], [4, 5, 6]], refusals: 8 }],
  ] as const) {
    it(`with ${refused.join(', ')} of six refused, merges the rest and holds what it can't clear`, async () => {
      const g = await group(`places-${refused.join('-')}`);
      refuseMergesShowing(g, [...refused]);
      await g.fx.merge(2, g.sources);
      await settle(g.fx);
      assert.deepEqual({ merged: merged(g), held: held(g), refusals: g.fx.state.refused }, expected);
      const covered = [...merged(g), ...held(g)].flat().sort();
      assert.deepEqual(covered, [1, 2, 3, 4, 5, 6], 'each summary is merged once or held once');
      if (expected.held.length === 1) assert.equal(g.fx.strategy.records()[0]!.attempts, refused[0] === 1 ? 4 : 5, 'the record counts every refusal that led to it');
      const calls = g.fx.sent.length;
      await g.fx.ticks(5);
      assert.equal(g.fx.sent.length, calls, 'and nothing more is asked for');
      await g.fx.close();
    });
  }

  it('off, holds the whole group after its attempts', async () => {
    const g = await group('off', { compressionMergeSplitFallback: false });
    refuseMergesShowing(g, [3]);
    await g.fx.merge(2, g.sources);
    await g.fx.ticks(1);
    assert.deepEqual({ merged: merged(g), held: held(g), waiting: waiting(g), refusals: g.fx.state.refused },
      { merged: [], held: [[1, 2, 3, 4, 5, 6]], waiting: [], refusals: 2 });
    await g.fx.close();
  });

  it('refused only as a whole, merges as two halves and holds nothing', async () => {
    const g = await group('together');
    g.fx.state.refuse = (request) => request.kind === 'merge' && g.sources.filter((s) => shows(g.fx, request, s)).length > 3;
    await g.fx.merge(2, g.sources);
    await settle(g.fx);
    assert.deepEqual({ merged: merged(g), held: held(g) }, { merged: [[1, 2, 3], [4, 5, 6]], held: [] });
    await g.fx.close();
  });

  it('refused for what its history recalls, merges whole without it', async () => {
    const g = await group('history');
    g.fx.state.refuse = (request) => request.kind === 'merge' && shows(g.fx, request, g.before);
    await g.fx.merge(2, g.sources);
    assert.deepEqual(waiting(g), [[1, 2, 3, 4, 5, 6]], 'the refused group waits whole');
    await settle(g.fx);
    assert.deepEqual({ merged: merged(g), held: held(g), calls: g.fx.state.refused }, { merged: [[1, 2, 3, 4, 5, 6]], held: [], calls: 1 });
    await g.fx.close();
  });

  it('sends each try without history, with its summaries themselves, to the compression model', async () => {
    const g = await group('shape', { compressionFallbackModel: 'other-model' });
    refuseMergesShowing(g, [2]);
    const from = g.fx.sent.length;
    await g.fx.merge(2, g.sources);
    await settle(g.fx);
    const [own, alone, fallback, ...tries] = g.fx.sent.slice(from);
    assert.deepEqual([own!.model, alone!.model, fallback!.model], ['same-model', 'same-model', 'other-model'], 'premise: the fallback model is asked before the group is narrowed');
    assert.ok(shows(g.fx, own!, g.before) && shows(g.fx, fallback!, g.before), 'premise: both with history');
    assert.deepEqual([alone!, ...tries].map((request) => g.sources.map((s, i) => request.text.includes(first(s)) ? i + 1 : 0).filter((n) => n > 0)),
      [[1, 2, 3, 4, 5, 6], [1, 2, 3], [1, 2], [2, 3], [4, 5, 6], [1, 2, 3]], 'the last attempt, then the tries, in order, and the half held once more after the other landed');
    for (const request of tries) {
      assert.equal(request.model, 'same-model');
      assert.ok(!shows(g.fx, request, g.before), 'a try has no history');
      for (const s of g.sources) for (const raw of g.fx.rawUnder(s)) assert.ok(!request.text.includes(raw), 'and nothing from under its summaries');
    }
    await g.fx.close();
  });

  for (const option of ['compressionMergeSourceOnlyFallback', 'compressionMergeSourceOnly'] as const) {
    it(`under ${option}, whose last attempt had no history, doesn't ask for the whole group again`, async () => {
      const g = await group(option, { [option]: true, mergeAttemptLimit: 2 });
      refuseMergesShowing(g, [3]);
      await g.fx.merge(2, g.sources);
      await g.fx.ticks(1);
      assert.deepEqual(waiting(g), [[1, 2, 3], [4, 5, 6]], 'split at the limit');
      await g.fx.close();
    });
  }

  it('narrows only at the limit, and a refused group ends in a bounded number of calls', async () => {
    const g = await group('bounded', { mergeAttemptLimit: 5 });
    refuseMergesShowing(g, [1, 2, 3, 4, 5, 6]);
    await g.fx.merge(2, g.sources);
    await g.fx.ticks(3);
    assert.deepEqual(waiting(g), [[1, 2, 3, 4, 5, 6]]);
    assert.equal(g.fx.strategy.queue[0]!.refusedRun, undefined, 'four refusals narrow nothing');
    await settle(g.fx);
    assert.equal(g.fx.state.refused, 5 + 6, 'five attempts, the last for the group alone, then six tries');
    const calls = g.fx.sent.length;
    const path = g.fx.path;
    await g.fx.ticks(5);
    await g.fx.close();
    const fx = await Fixture.open(path, { ...ON, mergeAttemptLimit: 5 });
    await quietly(() => fx.manager.compile());
    await fx.ticks(5);
    assert.equal(g.fx.sent.length, calls, 'nothing more is asked for');
    assert.equal(fx.sent.length, 0, 'nor after a reopen');
    assert.deepEqual(held({ ...g, fx }), [[1, 2, 3], [4, 5, 6]]);
    await fx.close();
  });

  it('with one attempt, asks for the group alone first, and leaves it in the requests until that is refused', async () => {
    const g = await group('one-attempt', { mergeAttemptLimit: 1 });
    refuseMergesShowing(g, [1, 2, 3, 4, 5, 6]);
    await g.fx.merge(2, g.sources);
    assert.deepEqual({ waiting: waiting(g), out: g.fx.strategy.requestLeavesOut() }, { waiting: [[1, 2, 3, 4, 5, 6]], out: [] });
    await g.fx.ticks(1);
    assert.deepEqual({ waiting: waiting(g), out: places(g.sources, g.fx.strategy.requestLeavesOut()).sort() }, { waiting: [[1, 2, 3], [4, 5, 6]], out: [1, 2, 3, 4, 5, 6] });
    await settle(g.fx);
    assert.equal(g.fx.state.refused, 1 + 7);
    await g.fx.close();
  });

  it('narrows no group whose last attempt, for its summaries alone, was cut short', async () => {
    const g = await group('alone-cut-short');
    const responses = [answer('refusal'), answer('max_tokens', [{ type: 'text', text: 'half a' }])];
    g.fx.state.respond = (request) => request.kind === 'merge' ? responses.shift() : undefined;
    await g.fx.merge(2, g.sources);
    await g.fx.ticks(1);
    assert.deepEqual({ waiting: waiting(g), held: held(g), out: g.fx.strategy.requestLeavesOut() }, { waiting: [], held: [[1, 2, 3, 4, 5, 6]], out: [] });
    await g.fx.close();
  });

  it('narrows a merge of higher summaries', async () => {
    const fx = await Fixture.grown('levels', ON, Autobiographical, 44);
    const l1s = fx.inOrder(1);
    for (let i = 0; i < 8; i += 2) await fx.merge(2, l1s.slice(i, i + 2));
    const sources = fx.inOrder(2);
    const g: Group = { fx, before: l1s[0]!, sources, after: [] };
    fx.state.refuse = (request) => request.kind === 'merge' && (request.text.includes(first(sources[0]!)) || sources[0]!.sourceIds.some((id) => request.text.includes(first(fx.strategy.all.find((s) => s.id === id)!))));
    await fx.merge(3, sources);
    await settle(fx);
    assert.deepEqual({ merged: merged(g, 3), held: held(g) }, { merged: [[3, 4]], held: [[1, 2]] });
    await fx.close();
  });
});

describe('compressionMergeSplitFallback: while a refused group is narrowed', () => {
  it('no other request carries its summaries, and once settled only what is held stays out', async () => {
    const g = await group('waiting');
    const { fx, sources, before, after } = g;
    refuseMergesShowing(g, [3]);
    await fx.merge(2, sources);
    assertCarried(await fx.nextChunkRequest(), sources, "refused only with its history, a chunk's request");
    await nextMerge(fx);
    for (const expected of [[[1, 2, 3], [4, 5, 6]], [[1, 2], [4, 5, 6]]]) {
      assert.deepEqual(waiting(g), expected, 'premise: the tries waiting');
      const request = await fx.nextChunkRequest();
      assertLeftOut(fx, request, sources, "a chunk's request");
      assertCarried(request, [before, ...after], "a chunk's request");
      await nextMerge(fx);
    }
    await settle(fx);
    const request = await fx.nextChunkRequest();
    assertLeftOut(fx, request, [sources[2]!], "a chunk's request");
    assertCarried(request, [before, ...fx.inOrder(2), ...after], "a chunk's request");
    await fx.close();
  });

  it('a store reopened before each try ends the same way', async () => {
    const g = await group('reopened');
    const path = g.fx.path;
    refuseMergesShowing(g, [2]);
    await g.fx.merge(2, g.sources);
    await g.fx.close();
    let refusals = 1;
    let fx = g.fx;
    for (let i = 0; i < 20; i++) {
      fx = await Fixture.open(path, ON);
      if (fx.strategy.queue.length === 0) break;
      refuseMergesShowing({ ...g, fx }, [2]);
      await fx.ticks(1);
      refusals += fx.state.refused;
      await fx.close();
    }
    assert.deepEqual({ merged: merged({ ...g, fx }), held: held({ ...g, fx }), refusals }, { merged: [[4, 5, 6]], held: [[1, 2, 3]], refusals: 5 + 1 });
    await fx.close();
  });

  it('an operator can write the merge of the whole refused group while a part of it waits, and the part goes with no call', async () => {
    const g = await pairWaiting('external', [1]);
    const { result: work } = await quietly(() => g.fx.manager.exportMemoryRequest({ level: 2 }));
    const { result } = await quietly(() => g.fx.manager.importExternalMemory(work.item, 'written elsewhere', { by: 'operator' }, { apply: true }));
    assert.equal(result.applied, true);
    const calls = g.fx.sent.length;
    await settle(g.fx);
    assert.deepEqual({ merged: merged(g), records: g.fx.strategy.records(), calls: g.fx.sent.length }, { merged: [[1, 2, 3]], records: [], calls });
    await g.fx.close();
  });

  it('with a chunk always waiting, each try lets one go first, then runs, however little it would free', async () => {
    const g = await group('busy', { adaptiveResolution: true, foldingStrategy: 'flat-profile', summaryTargetTokens: 20 });
    const { fx } = g;
    refuseMergesShowing(g, [3]);
    await fx.merge(2, g.sources);
    const from = fx.sent.length;
    for (let i = 0; i < 20 && fx.strategy.queue.length > 0; i++) {
      for (; fx.strategy.waiting === 0; await quietly(() => fx.manager.compile())) fx.add(4);
      await fx.ticks(1);
    }
    assert.deepEqual(fx.sent.slice(from).map((request) => request.kind), ['chunk', 'merge', 'chunk', 'merge', 'chunk', 'merge', 'chunk', 'merge']);
    assert.deepEqual({ merged: merged(g), held: held(g) }, { merged: [[1, 2], [4, 5, 6]], held: [[3]] });
    await fx.close();
  });

  it('turned off meanwhile, sends each try that waits and splits none further', async () => {
    const g = await group('turned-off');
    refuseMergesShowing(g, [2]);
    await g.fx.merge(2, g.sources);
    await g.fx.ticks(1);
    assert.deepEqual(waiting(g), [[1, 2, 3], [4, 5, 6]], 'premise: the halves wait');
    g.fx.strategy.set({ compressionMergeSplitFallback: false });
    await settle(g.fx);
    assert.deepEqual({ merged: merged(g), held: held(g), refusals: g.fx.state.refused }, { merged: [[4, 5, 6]], held: [[1, 2, 3]], refusals: 3 + 1 });
    await g.fx.close();
  });

  it('cleared while a part of it waits, the whole group is tried again with its history and all its attempts', async () => {
    const g = await pairWaiting('cleared-meanwhile', [1, 2, 3]);
    g.fx.strategy.set({ mergeAttemptLimit: 3 });
    await quietly(() => g.fx.strategy.clearMergeQuarantine());
    assert.deepEqual({ queue: g.fx.strategy.queue, records: g.fx.strategy.records() }, { queue: [{ level: 2, sourceIds: g.sources.map((s) => s.id) }], records: [] });
    const before = { sent: g.fx.sent.length, refused: g.fx.state.refused };
    await g.fx.ticks(2);
    assert.ok(shows(g.fx, g.fx.sent[before.sent]!, g.before), 'its first request has its history');
    assert.deepEqual({ refused: g.fx.state.refused - before.refused, records: g.fx.strategy.records(), narrowed: g.fx.strategy.queue[0]!.refusedRun },
      { refused: 2, records: [], narrowed: undefined }, 'two refusals of three neither quarantine nor narrow it');
    g.fx.state.refuse = () => false;
    await settle(g.fx);
    assert.deepEqual({ merged: merged(g), records: g.fx.strategy.records() }, { merged: [[1, 2, 3]], records: [] });
    await g.fx.close();
  });

  it('clearing the record of one half leaves the other half its try', async () => {
    const g = await group('cleared-half');
    refuseMergesShowing(g, [2]);
    await g.fx.merge(2, g.sources);
    await g.fx.ticks(1);
    const [one, other] = g.fx.strategy.records();
    await quietly(() => g.fx.strategy.clearMergeQuarantine(String(one!.key)));
    assert.deepEqual(g.fx.strategy.queue.map((m) => [places(g.sources, m.sourceIds), m.refusedRun]), [[[4, 5, 6], other!.key], [[1, 2, 3], undefined]]);
    await g.fx.close();
  });

  it('cleared while a try is being answered, a refusal of that try counts for nothing, and an accepted one lands once', async () => {
    const g = await group('cleared-in-flight', { mergeAttemptLimit: 1 }, 3);
    refuseMergesShowing(g, [2]);
    await g.fx.merge(2, g.sources);
    g.fx.state.respond = (request) => { if (request.kind === 'merge') g.fx.strategy.clearMergeQuarantine(); return undefined; };
    await g.fx.ticks(1);
    const fresh = { queue: [{ level: 2, sourceIds: g.sources.map((s) => s.id) }], records: [] };
    assert.deepEqual({ refused: g.fx.state.refused, queue: g.fx.strategy.queue, records: g.fx.strategy.records() }, { refused: 2, ...fresh });
    g.fx.state.respond = () => undefined;
    await g.fx.ticks(1);
    assert.equal(g.fx.strategy.records().length, 1, 'premise: refused at its limit, it is narrowed again');
    g.fx.state.respond = (request) => { if (request.kind === 'merge') g.fx.strategy.clearMergeQuarantine(); return undefined; };
    g.fx.state.refuse = () => false;
    await settle(g.fx);
    assert.deepEqual({ merged: merged(g), records: g.fx.strategy.records() }, { merged: [[1, 2, 3]], records: [] });
    await g.fx.close();
  });

  it('the alarm asks for an operator only once a group is no longer tried', async () => {
    const g = await group('alarm', { mergeAttemptLimit: 1 }, 3);
    const alarm = async (): Promise<string> => {
      g.fx.strategy.set({ quarantineAlarmIntervalMs: 1 });
      await new Promise((resolve) => setTimeout(resolve, 5));
      const line = (await g.fx.ticks(1)).find((text) => text.includes('merge(s) quarantined'));
      g.fx.strategy.set({ quarantineAlarmIntervalMs: 0 });
      assert.ok(line, 'premise: the alarm sounds');
      return line;
    };
    refuseMergesShowing(g, [3]);
    await g.fx.merge(2, g.sources);
    const meanwhile = await alarm();
    assert.match(meanwhile, /1 merge\(s\) quarantined; 0 of them hold their sources out of merges.* 1 still being tried\. keys=/);
    await settle(g.fx);
    assert.deepEqual(held(g), [[3]], 'premise: one summary is held alone');
    const after = await alarm();
    assert.match(after, /1 merge\(s\) quarantined; 1 of them hold their sources out of merges \(those not merged yet\).*Operator action required .*frees a summary held alone/);
    assert.doesNotMatch(after, /being tried/);
    await g.fx.close();
  });
});

describe('compressionMergeSplitFallback: a try that ends otherwise', () => {
  it('rows retracted from under both summaries of the pair leave the third free to merge, and out of the requests until it does', async () => {
    const fx = await Fixture.open(join(dir, 'retracted-pair'), ON);
    await quietly(() => fx.manager.presentRows([]));
    const rows = fx.add(24);
    await quietly(() => fx.manager.presentRows(rows));
    await fx.compress();
    const [before, ...rest] = fx.inOrder(1);
    const g: Group = { fx, before: before!, sources: rest.slice(0, 3), after: rest.slice(3) };
    refuseMergesShowing(g, [1]);
    await fx.merge(2, g.sources);
    await fx.ticks(1);
    assert.deepEqual({ waiting: waiting(g), keptOut: keptOut(g) }, { waiting: [[1, 2]], keptOut: [3] }, 'premise: a pair waits');
    await quietly(() => fx.manager.retractRows(g.sources.slice(0, 2).flatMap((s) => s.sourceIds), { undone: true }));
    assert.ok(!fx.strategy.all.some((s) => s.id === g.sources[0]!.id || s.id === g.sources[1]!.id), 'premise: both are gone');
    assert.deepEqual({ waiting: waiting(g), keptOut: keptOut(g), out: fx.strategy.requestLeavesOut() }, { waiting: [], keptOut: [], out: [g.sources[2]!.id] });
    await fx.merge(2, [g.sources[2]!, g.after[0]!]);
    assert.equal(fx.inOrder(2).length, 1, 'it merged');
    assert.deepEqual(fx.strategy.requestLeavesOut(), []);
    await fx.close();
  });

  it('a group whose parts wait makes the debt report no more than degraded, and a summary held in the end counts as any quarantine', async () => {
    const g = await pairWaiting('debt', [3]);
    g.fx.add(6);
    await quietly(() => g.fx.manager.compile());
    const report = () => g.fx.strategy.getCompressionDebt(Date.now() + 7 * 60 * 60 * 1000);
    assert.deepEqual([report().state, report().mergeQuarantineCount], ['degraded', 1]);
    const waits = g.fx.strategy.waiting;
    assert.ok(waits > 0, 'premise: an old chunk waits');
    g.fx.state.refuse = (request) => request.kind === 'chunk';
    await settle(g.fx);
    assert.deepEqual(held(g), [[3]], 'premise: one is held alone');
    assert.equal(report().state, 'critical');
    await g.fx.close();
  });

  it('an operator hold on a summary of it quarantines the refused group whole, as without the option', async () => {
    const g = await pairWaiting('hold', [2]);
    g.fx.strategy.set({ mergeHoldSummaryIds: [g.sources[0]!.id] });
    await settle(g.fx);
    assert.deepEqual({ merged: merged(g), held: held(g) }, { merged: [], held: [[1, 2, 3]] });
    assertLeftOut(g.fx, await g.fx.nextChunkRequest(), g.sources, "the next chunk's request");
    await g.fx.close();
  });

  it("an open without the host's view filter, which shows rows between its summaries, quarantines the refused group whole", async () => {
    const path = join(dir, 'unfiltered');
    const host = { viewFilter: (message: { metadata?: Record<string, unknown> }) => message.metadata?.hidden !== true };
    const fx = await Fixture.open(path, ON, Autobiographical, host);
    for (let i = 0; i < 24; i++) {
      fx.add(1);
      if (i % 4 === 3) fx.manager.addMessage('Side', [{ type: 'text', text: 'a side note' }], { hidden: true });
    }
    await fx.compress();
    const [before, ...rest] = fx.inOrder(1);
    const g: Group = { fx, before: before!, sources: rest.slice(0, 3), after: rest.slice(3) };
    refuseMergesShowing(g, [3]);
    await fx.merge(2, g.sources);
    await fx.ticks(1);
    assert.deepEqual({ waiting: waiting(g), keptOut: keptOut(g) }, { waiting: [[1, 2]], keptOut: [3] }, 'premise: a pair waits');
    await fx.close();
    const unfiltered = { ...g, fx: await Fixture.open(path, ON) };
    assert.deepEqual({ waiting: waiting(unfiltered), held: held(unfiltered), keptOut: keptOut(unfiltered) }, { waiting: [], held: [[1, 2, 3]], keptOut: [] },
      'no merge there, and the record holds nothing in that view');
    await unfiltered.fx.close();
    const again = { ...g, fx: await Fixture.open(path, ON, Autobiographical, host) };
    again.fx.added = fx.added;
    assert.deepEqual(keptOut(again), [1, 2, 3]);
    assertLeftOut(again.fx, await again.fx.nextChunkRequest(), g.sources, "the next chunk's request");
    await again.fx.close();
  });

  for (const [what, place, refused, expected] of [
    ['a summary of the pair, the others may merge again and stay out of the requests', 1, [2], { waiting: [], merged: [], keptOut: [], out: [2, 3] }],
    ['the summary left out of it, the pair merges and nothing is held', 3, [3], { waiting: [[1, 2]], merged: [[1, 2]], keptOut: [], out: [] }],
    ['the summary left out of it, a refused pair is held as a pair', 3, [1, 2, 3], { waiting: [[1, 2]], merged: [], keptOut: [1, 2], out: [1, 2] }],
  ] as const) {
    it(`a row retracted from under ${what}`, async () => {
      const fx = await Fixture.open(join(dir, `retracted-${place}-${refused.length}`), ON);
      await quietly(() => fx.manager.presentRows([]));
      const rows = fx.add(24);
      await quietly(() => fx.manager.presentRows(rows));
      await fx.compress();
      const [before, ...rest] = fx.inOrder(1);
      const g: Group = { fx, before: before!, sources: rest.slice(0, 3), after: rest.slice(3) };
      refuseMergesShowing(g, [...refused]);
      await fx.merge(2, g.sources);
      await fx.ticks(1);
      assert.deepEqual({ waiting: waiting(g), keptOut: keptOut(g) }, { waiting: [[1, 2]], keptOut: [3] }, 'premise: a pair waits');
      await quietly(() => fx.manager.retractRows([g.sources[place - 1]!.sourceIds.at(-1)!], { undone: true }));
      assert.deepEqual(waiting(g), expected.waiting);
      for (let i = 0; i < 10 && fx.strategy.queue.length > 0; i++) await fx.ticks(1);
      assert.deepEqual({ merged: merged(g), keptOut: keptOut(g), out: places(g.sources, fx.strategy.requestLeavesOut()).sort() },
        { merged: expected.merged, keptOut: expected.keptOut, out: expected.out });
      await fx.close();
    });
  }

  const cutShort = (request: Sent): unknown => request.kind === 'merge' ? answer('max_tokens', [{ type: 'text', text: 'half a' }]) : undefined;
  for (const [what, pair, row, respond] of [
    ['the last message under the summary left out of a pair is removed, and the pair is refused', [1, 2], -1, undefined],
    ['the first message under it is removed, and the pair is refused', [1, 2], 0, undefined],
    ['the last message under it is removed, and the pair is cut short', [1, 2], -1, cutShort],
    ['the last message under the summary left out of the second pair is removed, and that pair is refused', [2, 3], -1, undefined],
  ] as const) {
    it(`every refused summary stays out where ${what}`, async () => {
      const g = await pairWaiting(`removed-${pair.join('-')}-${row}-${respond ? 'cut' : 'refused'}`, [1, 2, 3]);
      const { fx, sources } = g;
      if (pair[0] === 2) await fx.ticks(1);
      assert.deepEqual(waiting(g), [[...pair]], 'premise: the pair waits');
      const left = sources[pair[0] === 1 ? 2 : 0]!;
      await quietly(() => fx.manager.removeMessage(left.sourceIds.at(row)!));
      if (respond) fx.state.respond = respond;
      await settle(fx);
      fx.state.respond = () => undefined;
      assert.deepEqual({ keptOut: keptOut(g), out: places(sources, fx.strategy.requestLeavesOut()).sort() }, { keptOut: [...pair], out: [1, 2, 3] });
      const calls = fx.sent.length;
      await fx.ticks(5);
      assert.equal(fx.sent.length, calls, 'and nothing more is asked for');
      await fx.close();
      const again = await Fixture.open(fx.path, ON);
      again.added = fx.added;
      const request = await again.nextChunkRequest();
      for (const summary of sources) assert.ok(!request.text.includes(first(summary)), `the next chunk's request leaves out ${summary.id}, after a reopen too`);
      assertCarried(request, [g.before, ...g.after], "the next chunk's request");
      await again.close();
    });
  }

  it('it stays out where it was carried up a level meanwhile', async () => {
    const g = await pairWaiting('carried-meanwhile', [1, 2, 3]);
    const carry = g.fx.strategy.carryUp(g.sources[2]!);
    await settle(g.fx);
    assert.deepEqual(keptOut(g), [1, 2]);
    const out = g.fx.strategy.requestLeavesOut();
    assert.ok([...g.sources, carry].every((s) => out.includes(s.id)), `the carry too (${out})`);
    assertLeftOut(g.fx, await g.fx.nextChunkRequest(), g.sources, "the next chunk's request");
    await g.fx.close();
  });

  it('the record that keeps it out stands when the pair is cleared and merges, until it is cleared itself', async () => {
    const g = await pairWaiting('removed-then-cleared', [1, 2, 3]);
    const { fx, sources } = g;
    await quietly(() => fx.manager.removeMessage(sources[2]!.sourceIds.at(-1)!));
    await settle(fx);
    const [group, pair] = fx.strategy.records();
    assert.deepEqual([group, pair].map((r) => places(sources, r!.sourceIds)), [[1, 2, 3], [1, 2]]);
    fx.state.refuse = () => false;
    await quietly(() => fx.strategy.clearMergeQuarantine(String(pair!.key)));
    await settle(fx);
    assert.deepEqual({ merged: merged(g)[0], out: places(sources, fx.strategy.requestLeavesOut()) }, { merged: [1, 2], out: [3] });
    await quietly(() => fx.strategy.clearMergeQuarantine());
    assert.deepEqual({ records: fx.strategy.records(), out: fx.strategy.requestLeavesOut(), waiting: waiting(g) }, { records: [], out: [], waiting: [] });
    await fx.close();
  });

  for (const [refused, expected] of [[3, { merged: [[1, 2]], held: [[3]] }], [2, { merged: [], held: [[1, 2, 3]] }]] as const) {
    it(`with ${refused} of three refused, whatever write the process stops after, it ends held and every other one merged or held`, async () => {
      const g = await group(`stopped-${refused}`, {}, 3);
      const { fx, sources } = g;
      const store = fx.manager.getStore() as unknown as Record<string, (...args: unknown[]) => unknown>;
      const states = ['summaries', 'mergeQueue', 'merge-quarantine'].map((name) => `default/autobio:${name}`);
      const stops: unknown[][] = [];
      refuseMergesShowing(g, [refused]);
      for (const write of ['setStateJson', 'appendToStateJson', 'editStateItem']) {
        const real = store[write]!.bind(store);
        store[write] = (...args) => {
          const written = real(...args);
          const now = states.map((id) => store.getStateJson!(id) ?? []);
          if (JSON.stringify(now) !== JSON.stringify(stops.at(-1))) stops.push(now);
          return written;
        };
      }
      await fx.merge(2, sources);
      await settle(fx);
      for (const write of ['setStateJson', 'appendToStateJson', 'editStateItem']) delete store[write];
      assert.deepEqual({ merged: merged(g), held: held(g) }, expected, 'premise: narrowed');
      assert.ok(stops.length >= 7, `premise: stops at each write of the queue and the records (${stops.length})`);
      await fx.close();
      for (const [at, stop] of stops.entries()) {
        const again = await Fixture.open(fx.path, ON);
        states.forEach((id, i) => again.manager.getStore().setStateJson(id, stop[i]));
        await again.close();
        const reopened = { ...g, fx: await Fixture.open(fx.path, ON) };
        if (reopened.fx.strategy.queue.some((entry) => entry.refusedRun !== undefined)) {
          assert.ok(places(sources, reopened.fx.strategy.requestLeavesOut()).includes(refused), `stopped after write ${at + 1}: no request carries the refused summary while a part waits`);
        }
        refuseMergesShowing(reopened, [refused]);
        await settle(reopened.fx);
        const out = keptOut(reopened);
        assert.ok(out.includes(refused), `stopped after write ${at + 1}: the refused summary is held (${out})`);
        for (const [i, summary] of sources.entries()) {
          const stored = reopened.fx.strategy.all.find((s) => s.id === summary.id)!;
          assert.ok(stored.mergedInto || out.includes(i + 1), `stopped after write ${at + 1}: ${i + 1} is merged or held`);
        }
        await reopened.fx.close();
      }
    });
  }
});

describe('compressionMergeSplitFallback: two instances sharing a store', () => {
  it("the one that didn't narrow the group leaves its tries out of its requests, and takes them up as they stand", async () => {
    const g = await group('shared');
    refuseMergesShowing(g, [3]);
    g.fx.strategy.queueMerge(2, g.sources.map((s) => s.id));
    const other = { ...g, fx: await Fixture.beside(g.fx, ON) };
    refuseMergesShowing(other, [3]);
    await g.fx.ticks(2);
    assert.deepEqual({ one: waiting(g), other: waiting(other) }, { one: [[1, 2, 3], [4, 5, 6]], other: [[1, 2, 3, 4, 5, 6]] }, 'premise: one narrowed the group');
    assertLeftOut(other.fx, await other.fx.nextChunkRequest(), g.sources, "the other's chunk request");
    await nextMerge(other.fx);
    const asked = other.fx.sent.at(-1)!;
    assert.deepEqual(g.sources.map((s, i) => asked.text.includes(first(s)) ? i + 1 : 0).filter((n) => n > 0), [1, 2, 3], 'it asks for the first half, not the group again');
    await settle(other.fx);
    await settle(g.fx);
    assert.deepEqual({ merged: merged(other), held: held(other), refusals: g.fx.state.refused + other.fx.state.refused },
      { merged: [[1, 2], [4, 5, 6]], held: [[3]], refusals: 3 });
    await other.fx.close();
    await g.fx.close();
  });

  for (const ended of ['refused to the end', 'cleared'] as const) {
    it(`the one whose try the other ${ended} makes no call for it`, async () => {
      const g = await pairWaiting(`stale-${ended.replace(/\W+/g, '-')}`, [1, 2, 3]);
      const other = { ...g, fx: await Fixture.beside(g.fx, ON) };
      refuseMergesShowing(other, [1, 2, 3]);
      if (ended === 'cleared') {
        await quietly(() => other.fx.strategy.clearMergeQuarantine());
        g.fx.state.refuse = () => false;
      } else await settle(other.fx);
      const { result: work } = await quietly(() => g.fx.manager.exportMemoryRequest({ level: 2 }));
      assert.deepEqual(places(g.sources, work.item.sourceIds), [1, 2, 3], 'nor is it offered to an external memory before the next tick');
      const from = g.fx.sent.length;
      await g.fx.ticks(3);
      const asked = g.fx.sent.slice(from).map((request) => g.sources.filter((s) => request.text.includes(first(s)) || g.fx.rawUnder(s).some((raw) => request.text.includes(raw))).length);
      assert.deepEqual({ asked, merged: merged(g), held: held(g) },
        ended === 'cleared' ? { asked: [3], merged: [[1, 2, 3]], held: [] } : { asked: [], merged: [], held: [[1, 2, 3]] });
      await other.fx.close();
      await g.fx.close();
    });
  }
});

describe('compressionMergeSplitFallback: a refused group is tried again', () => {
  const land = async (g: Group): Promise<void> => {
    const [one, two] = g.after;
    await g.fx.merge(2, [one!, two!]);
    await settle(g.fx);
  };

  it('whole, once a later merge lands, and merges if the refusals have stopped', async () => {
    const g = await group('again-healed');
    refuseMergesShowing(g, [1, 2, 3, 4, 5, 6]);
    await g.fx.merge(2, g.sources);
    await settle(g.fx);
    assert.deepEqual(held(g), [[1, 2, 3], [4, 5, 6]], 'premise: both halves held');
    g.fx.state.refuse = () => false;
    await land(g);
    assert.deepEqual({ merged: merged(g).filter((m) => m[0]! > 0), records: g.fx.strategy.records() }, { merged: [[1, 2, 3], [4, 5, 6]], records: [] });
    await g.fx.close();
  });

  it('refused again, is split no further, one call for each half and landing', async () => {
    const g = await group('again-refused');
    refuseMergesShowing(g, [1, 2, 3, 4, 5, 6]);
    await g.fx.merge(2, g.sources);
    await settle(g.fx);
    const refused = g.fx.state.refused;
    await land(g);
    assert.deepEqual({ held: held(g), refusals: g.fx.state.refused - refused }, { held: [[1, 2, 3], [4, 5, 6]], refusals: 1 });
    await g.fx.ticks(3);
    assert.equal(g.fx.state.refused - refused, 1, 'the second half waits for the next landing');
    await g.fx.close();
  });

  it("a half first asked for on another model than its group is tried again back on the group's, before anything lands", async () => {
    const g = await group('again-model');
    refuseMergesShowing(g, [1, 2, 3, 4, 5, 6]);
    await g.fx.merge(2, g.sources);
    await g.fx.ticks(1);
    assert.deepEqual(waiting(g), [[1, 2, 3], [4, 5, 6]], 'premise: the halves wait');
    g.fx.strategy.set({ compressionModel: 'model-b' });
    await settle(g.fx);
    assert.deepEqual(held(g), [[1, 2, 3], [4, 5, 6]], 'premise: both halves held');
    const from = g.fx.sent.length;
    g.fx.strategy.set({ compressionModel: 'same-model' });
    await g.fx.ticks(5);
    assert.deepEqual(g.fx.sent.slice(from).map((request) => [request.model, g.sources.flatMap((s, i) => request.text.includes(first(s)) ? [i + 1] : [])]),
      [['same-model', [1, 2, 3]], ['same-model', [4, 5, 6]]]);
    await g.fx.close();
  });

  it('of three, the first two witnessed, not before a merge lands: the refused pair had another instruction than the three, which is no change', async () => {
    const g = await group('again-witnessed', { witnessedBeforeSequence: 15 }, 3);
    const { fx, sources } = g;
    assert.deepEqual(sources.map((s) => s.witnessed === true), [true, true, false], 'premise: witnessed, witnessed, live');
    fx.state.respond = (request) => shows(fx, request, sources[0]!) ? answer('refusal') : answer('max_tokens', [{ type: 'text', text: 'half a' }]);
    const from = fx.sent.length;
    await fx.merge(2, sources);
    await settle(fx);
    const asked = fx.sent.slice(from).map((request) => sources.flatMap((s, i) => request.text.includes(first(s)) ? [i + 1] : []));
    assert.deepEqual(asked.slice(-3), [[1, 2], [2, 3], [2, 3]], 'premise: one pair refused, the other cut off');
    assert.deepEqual(held(g), [[1, 2, 3]], 'premise: the three are held');
    const calls = fx.sent.length;
    await fx.ticks(5);
    assert.deepEqual([fx.sent.length - calls, (fx.strategy.records()[0]!.triedAlone as Array<{ tries: number }>).map((ask) => ask.tries)], [0, [0]]);
    await fx.close();
  });

  for (const compressionMergeSplitFallback of [false, true]) {
    it(`and still counts as held while that waits, in the alarm and the debt report (option ${compressionMergeSplitFallback ? 'on' : 'off'})`, async () => {
      const grown = await group(`again-counts-${compressionMergeSplitFallback}`, { compressionMergeSplitFallback });
      const [one, two, three, four, five, six] = grown.sources;
      const g = { ...grown, sources: [one!, two!] };
      refuseMergesShowing(g, [1, 2]);
      await g.fx.merge(2, g.sources);
      await settle(g.fx);
      assert.deepEqual(held(g), [[1, 2]], 'premise: refused alone');
      const report = () => g.fx.strategy.getCompressionDebt(Date.now() + 7 * 60 * 60 * 1000);
      g.fx.strategy.queueMerge(2, [three!.id, four!.id]);
      g.fx.strategy.queueMerge(2, [five!.id, six!.id]);
      await g.fx.ticks(1);
      assert.deepEqual(g.fx.strategy.queue.map((m) => m.sourceIds), [[five!.id, six!.id], g.sources.map((s) => s.id)], 'premise: its retry waits behind another merge');
      g.fx.add(6);
      await quietly(() => g.fx.manager.compile());
      assert.deepEqual([report().state, report().mergeQuarantineCount], ['critical', 1]);
      const { lines } = await quietly(() => g.fx.strategy.alarm());
      assert.match(lines.join('\n'), /1 merge\(s\) quarantined; 1 of them hold their sources out of merges.*Operator action required/);
      assert.doesNotMatch(lines.join('\n'), /being tried/);
      await g.fx.close();
    });
  }

  it('a summary left alone is not', async () => {
    const g = await pairWaiting('again-alone', [3]);
    await settle(g.fx);
    g.fx.state.refuse = () => false;
    await land(g);
    assert.deepEqual({ held: held(g), out: keptOut(g) }, { held: [[3]], out: [3] });
    await g.fx.close();
  });
});

describe('compressionMergeSplitFallback: what is no refusal narrows nothing', () => {
  const outcomes: Array<[string, () => unknown]> = [
    ['an answer cut short', () => answer('max_tokens', [{ type: 'text', text: 'half a' }])],
    ['a rejected request', () => failure({ type: 'invalid_request', httpStatus: 400, retryable: false })],
    ["a provider's policy block", POLICY_BLOCK],
    ['a safety error', () => failure({ type: 'safety', httpStatus: 400, retryable: false })],
  ];
  for (const [what, respond] of outcomes) {
    it(`${what} on a group's last attempt quarantines it whole`, async () => {
      const g = await group(`group-${what.replace(/\W+/g, '-')}`, { mergeAttemptLimit: 2 });
      let calls = 0;
      g.fx.state.respond = (request) => request.kind !== 'merge' ? undefined : ++calls === 1 ? answer('refusal') : respond();
      await g.fx.merge(2, g.sources);
      await settle(g.fx);
      assert.deepEqual({ merged: merged(g), held: held(g), calls }, { merged: [], held: [[1, 2, 3, 4, 5, 6]], calls: 2 });
      await g.fx.close();
    });

    it(`${what} on a try quarantines it as it stands`, async () => {
      const g = await group(`try-${what.replace(/\W+/g, '-')}`, { mergeAttemptLimit: 2 });
      const isTry = (request: Sent): boolean => request.kind === 'merge' && shows(g.fx, request, g.sources[0]!) && !shows(g.fx, request, g.sources[5]!);
      let tried = 0;
      g.fx.state.respond = (request) => {
        if (request.kind !== 'merge') return undefined;
        if (isTry(request)) { tried++; return respond(); }
        return shows(g.fx, request, g.sources[0]!) ? answer('refusal') : undefined;
      };
      await g.fx.merge(2, g.sources);
      if (what === 'a safety error') {
        await nextMerge(g.fx);
        await nextMerge(g.fx);
        assert.deepEqual({ tried, waiting: waiting(g), held: held(g) }, { tried: 1, waiting: [[4, 5, 6]], held: [[1, 2, 3]] }, 'one ends the try, before the other half is asked for');
      }
      await settle(g.fx);
      assert.deepEqual({ merged: merged(g), held: held(g) }, { merged: [[4, 5, 6]], held: [[1, 2, 3]] });
      assert.equal(tried, { "a provider's policy block": 1, 'a safety error': 1 + 1 }[what] ?? 2 + 2, 'after its attempts, and after those of one more try once the other half landed');
      await g.fx.close();
    });
  }

  it('a pair that ends so is quarantined together with the summary left out of it', async () => {
    const g = await pairWaiting('pair-cut-short', [3]);
    g.fx.state.respond = (request) => request.kind === 'merge' ? answer('max_tokens', [{ type: 'text', text: 'half a' }]) : undefined;
    await settle(g.fx);
    assert.deepEqual({ merged: merged(g), held: held(g) }, { merged: [], held: [[1, 2, 3]] });
    await g.fx.close();
  });

  it('an overloaded provider decides nothing, of the group or of a try', async () => {
    const g = await group('overload');
    const overload = (request: Sent): unknown => request.kind === 'merge' ? failure({ type: 'server', httpStatus: 529, retryable: true }) : undefined;
    const failing = (fx: Fixture): Promise<unknown> => assert.rejects(quietly(() => fx.strategy.tick(fx.ctx)), /zz provider failure/);
    g.fx.state.respond = overload;
    g.fx.strategy.queueMerge(2, g.sources.map((s) => s.id));
    await failing(g.fx);
    assert.deepEqual({ waiting: waiting(g), narrowed: g.fx.strategy.queue[0]!.refusedRun, held: held(g) },
      { waiting: [[1, 2, 3, 4, 5, 6]], narrowed: undefined, held: [] });
    await g.fx.close();

    const fx = await Fixture.open(g.fx.path, ON);
    const again = { ...g, fx };
    refuseMergesShowing(again, [3]);
    await fx.ticks(2);
    assert.deepEqual(waiting(again), [[1, 2, 3], [4, 5, 6]], 'premise: the halves wait');
    fx.state.respond = overload;
    await failing(fx);
    assert.deepEqual({ waiting: waiting(again).sort(), held: held(again) }, { waiting: [[1, 2, 3], [4, 5, 6]], held: [] });
    await fx.close();
  });

  it("a policy block of a try moves it to the fallback model, whose refusal quarantines it unsplit", async () => {
    const g = await group('blocked-try', { compressionFallbackModel: 'other-model' });
    const tries: Array<string | undefined> = [];
    g.fx.state.respond = (request) => {
      if (request.kind !== 'merge' || !shows(g.fx, request, g.sources[0]!)) return undefined;
      if (shows(g.fx, request, g.sources[5]!)) return answer('refusal');
      tries.push(request.model);
      return request.model === 'same-model' ? POLICY_BLOCK() : answer('refusal');
    };
    await g.fx.merge(2, g.sources);
    await settle(g.fx);
    assert.deepEqual({ merged: merged(g), held: held(g), tries }, { merged: [[4, 5, 6]], held: [[1, 2, 3]], tries: ['same-model', 'other-model'] });
    await g.fx.close();
  });

  it('a pair the fallback model writes after such a block leaves the summary left out of it held', async () => {
    const g = await group('blocked-pair', { compressionFallbackModel: 'other-model' }, 3);
    g.fx.state.respond = (request) => {
      if (request.kind !== 'merge') return undefined;
      if (shows(g.fx, request, g.sources[2]!)) return answer('refusal');
      return request.model === 'same-model' ? POLICY_BLOCK() : undefined;
    };
    await g.fx.merge(2, g.sources);
    await settle(g.fx);
    assert.equal(g.fx.sent.at(-1)!.model, 'other-model', 'premise: the fallback model wrote the pair');
    assert.deepEqual({ merged: merged(g), held: held(g) }, { merged: [[1, 2]], held: [[3]] });
    await g.fx.close();
  });

  for (const [what, respond] of [['fails', outcomes[0]![1]], ['is held for longer than the lane waits', () => failure({ type: 'rate_limit', httpStatus: 429, retryable: true, retryAfterMs: 3_600_000 })]] as const) {
    it(`a group refused on every attempt is narrowed though the fallback model then ${what}`, async () => {
      const g = await group(`fallback-${what.split(' ')[0]}`, { compressionFallbackModel: 'other-model' });
      refuseMergesShowing(g, [3]);
      let asked = 0;
      g.fx.state.respond = (request) => request.model === 'other-model' ? (asked++, respond()) : undefined;
      await g.fx.merge(2, g.sources);
      await settle(g.fx);
      assert.equal(asked, 1, 'premise: the fallback model was asked once');
      assert.deepEqual({ merged: merged(g), held: held(g) }, { merged: [[1, 2], [4, 5, 6]], held: [[3]] });
      await g.fx.close();
    });
  }
});

it('with one attempt, a group refused with its history is asked for alone, then narrowed, though the fallback model then fails', async () => {
  const g = await group('one-attempt-fallback', { mergeAttemptLimit: 1, compressionFallbackModel: 'other-model' });
  refuseMergesShowing(g, [3]);
  g.fx.state.respond = (request) => request.model === 'other-model' ? answer('max_tokens', [{ type: 'text', text: 'half a' }]) : undefined;
  const before = g.fx.sent.length;
  await g.fx.merge(2, g.sources);
  await g.fx.ticks(1);
  assert.deepEqual(g.fx.sent.slice(before).map((request) => request.model), ['same-model', 'other-model']);
  assert.deepEqual({ waiting: waiting(g), out: g.fx.strategy.requestLeavesOut() }, { waiting: [[1, 2, 3, 4, 5, 6]], out: [] });
  await settle(g.fx);
  assert.deepEqual({ merged: merged(g), held: held(g) }, { merged: [[1, 2], [4, 5, 6]], held: [[3]] });
  await g.fx.close();
});

describe('a merge-quarantine record of one summary', () => {
  async function heldAlone(name: string, config: Record<string, unknown> = {}): Promise<Group> {
    const g = await group(name, config);
    refuseMergesShowing(g, [3]);
    await g.fx.merge(2, g.sources);
    await settle(g.fx);
    assert.deepEqual(held(g), [[3]], 'premise: one summary is held alone');
    g.fx.state.refuse = () => false;
    return g;
  }

  it('holds it after a reopen, with the option off too, and the later requests leave it out', async () => {
    const g = await heldAlone('alone-reopened');
    const added = g.fx.added;
    await g.fx.close();
    const fx = await Fixture.open(g.fx.path);
    fx.added = added;
    assert.deepEqual(keptOut({ ...g, fx }), [3]);
    assertLeftOut(fx, await fx.nextChunkRequest(), [g.sources[2]!], "the chunk's request");
    assert.throws(() => assertLeftOut(fx, fx.sent.at(-1)!, fx.inOrder(2).slice(0, 1), 'control'), /control leaves out/);
    await fx.close();
  });

  it('cleared, queues no merge of one and returns it to the requests', async () => {
    const g = await heldAlone('alone-cleared');
    const [record] = g.fx.strategy.records();
    await quietly(() => g.fx.strategy.clearMergeQuarantine(String(record!.key)));
    assert.deepEqual({ held: g.fx.strategy.heldIds(), waiting: waiting(g) }, { held: [], waiting: [] });
    assertCarried(await g.fx.nextChunkRequest(), [g.sources[2]!], "the chunk's request");
    await g.fx.close();
  });

  it('is no work for an external memory, which takes the next group held', async () => {
    const g = await heldAlone('alone-external');
    const work = async (): Promise<string[]> => (await quietly(() => g.fx.manager.exportMemoryRequest({ level: 2 }))).result.item.sourceIds;
    await assert.rejects(work, /would merge nothing into L2 now/);
    g.fx.strategy.set({ compressionMergeSplitFallback: false });
    await g.fx.refusedMerge(2, g.after);
    assert.deepEqual(await work(), g.after.map((s) => s.id));
    await g.fx.close();
  });

  for (const [mode, config] of FOLDING_MODES) {
    it(`leaves it in the agent's context once, between the merges around it (${mode})`, async () => {
      const g = await heldAlone(`alone-${mode}`, config);
      const { result: compiled } = await quietly(() => g.fx.manager.compile({ maxTokens: 900, reserveForResponse: 100 }));
      const text = JSON.stringify(compiled.messages);
      const alone = g.sources[2]!;
      assert.equal(text.split(first(alone)).length - 1, 1, 'its text is there once');
      for (const raw of g.fx.rawUnder(alone)) assert.ok(!text.includes(raw), `without ${raw.trim()} raw beside it`);
      for (const summary of g.sources) {
        const parent = g.fx.strategy.all.find((s) => s.sourceIds.includes(summary.id));
        assert.ok(text.includes(first(summary)) || (parent && text.includes(first(parent))) || g.fx.rawUnder(summary).every((raw) => text.includes(raw)),
          `${summary.id} is shown as itself, in its merge or raw`);
      }
      await g.fx.close();
    });
  }

  const planned = ({ fx }: Group, inputs: Record<string, unknown> = {}): string[] => strandedInStore({
    summaries: fx.strategy.all, records: fx.strategy.chunkList().map((c) => ({ id: c.recordId!, sourceIds: c.messages.map((m) => m.id), compressed: c.compressed, summaryId: c.summaryId })),
    messages: fx.ctx.messageStore.getAll().map((m) => ({ id: m.id })), mergeQuarantine: fx.strategy.records(), mergeQueue: fx.strategy.queue, ...inputs,
  } as never, { mergeThreshold: 99 }).map((s) => s.id);
  const stranded = async ({ fx }: Group) => (await quietly(() => fx.strategy.getStrandedSummaries())).result.summaries!;

  it('is no stray to the strategy or the offline tooling, also while its neighbours are still tried', async () => {
    const g = await group('pair-repair');
    refuseMergesShowing(g, [1]);
    await g.fx.merge(2, g.sources);
    await g.fx.ticks(2);
    assert.deepEqual({ waiting: waiting(g), records: held(g), keptOut: keptOut(g) }, { waiting: [[1, 2], [4, 5, 6]], records: [[3]], keptOut: [3] }, 'premise: a pair waits');
    assert.deepEqual(planned(g), (await stranded(g)).map((s) => s.id));
    assert.ok(!planned(g).includes(g.sources[2]!.id), 'the summary left out of the pair is no stray');
    assert.ok(planned(g, { mergeQuarantine: [] }).includes(g.sources[2]!.id), 'control: without the record it is one');
    await nextMerge(g.fx);
    assert.deepEqual({ waiting: waiting(g), keptOut: keptOut(g) }, { waiting: [[2, 3], [4, 5, 6]], keptOut: [1] }, 'premise: the other pair waits');
    const beside = async (): Promise<unknown> => (await stranded(g)).find((s) => s.id === g.before.id)!.beside;
    const meanwhile = await beside();
    await settle(g.fx);
    const [record] = g.fx.strategy.records();
    assert.deepEqual({ held: held(g), beside: await beside() }, { held: [[1]], beside: [{ kind: 'merge-quarantine', id: record!.key, side: 'after', level: 1 }] });
    assert.deepEqual(meanwhile, await beside(), 'the summary before it is told the same while the pair waits');
    await g.fx.close();
  });

  it('a group that waits to be tried again holds nothing to either, so the newest summary before it is no stray', async () => {
    const g = await group('whole-waiting', { mergeAttemptLimit: 1 });
    await g.fx.merge(2, g.after);
    refuseMergesShowing(g, [3]);
    await g.fx.merge(2, g.sources);
    assert.deepEqual({ waiting: waiting(g), keptOut: keptOut(g) }, { waiting: [[1, 2, 3, 4, 5, 6]], keptOut: [] }, 'premise: the group waits');
    assert.deepEqual({ strategy: await stranded(g), offline: planned(g) }, { strategy: [], offline: [] });
    assert.deepEqual(planned(g, { mergeQueue: [] }), [g.before.id], 'control: while its record holds it, it is one');
    await g.fx.close();
  });

  it('holds the last summary left while it is there, unmerged and at its level, only for a narrowed group', () => {
    const summary = (id: string, fields: Record<string, unknown> = {}) => ({ id, level: 1, sourceRange: { first: id, last: id }, ...fields }) as { id: string; level: number; parent?: string };
    const holds = (left: Record<string, unknown> | undefined, other: Record<string, unknown> = { parent: 'p' }, record: Record<string, unknown> = {}): boolean => {
      const byId = new Map<string, ReturnType<typeof summary>>([...(left ? [['a', summary('a', left)] as const] : []), ['b', summary('b', other)] as const]);
      return mergeRecordHoldsIn({ level: 2, sourceIds: ['a', 'b'], narrowed: true, ...record }, (id) => byId.get(id), (s) => s.parent, new Map([['a', 0], ['b', 2]]));
    };
    assert.equal(holds({}), true);
    assert.equal(holds(undefined), false, 'gone');
    assert.equal(holds({ parent: 'q' }), false, 'merged');
    assert.equal(holds({ level: 2 }), false, 'another level');
    assert.equal(holds({}, {}), false, 'two left that are no longer adjacent');
    assert.equal(holds({}, undefined, { lastOutcome: 'topology_violation' }), false, 'refused for its topology');
    assert.equal(holds({}, undefined, { narrowed: undefined }), false, 'a group that was not narrowed');
  });
});

describe('narrowing, step by step', () => {
  const run = (n: number): string[] => Array.from({ length: n }, (_, i) => `s${i + 1}`);

  it('cuts a run in halves of two or more, and three summaries into their two pairs', () => {
    assert.deepEqual(narrowRefusedRun(run(6), run(6)), [{ sourceIds: ['s1', 's2', 's3'], run: ['s1', 's2', 's3'] }, { sourceIds: ['s4', 's5', 's6'], run: ['s4', 's5', 's6'] }]);
    assert.deepEqual(narrowRefusedRun(run(5), run(5)).map((piece) => piece.sourceIds), [['s1', 's2', 's3'], ['s4', 's5']]);
    assert.deepEqual(narrowRefusedRun(run(3), run(3)), [{ sourceIds: ['s1', 's2'], run: run(3) }]);
    assert.deepEqual(narrowRefusedRun(run(3), ['s1', 's2']), [{ sourceIds: ['s2', 's3'], run: run(3) }]);
    assert.deepEqual(narrowRefusedRun(run(3), ['s2', 's3']), []);
    assert.deepEqual(narrowRefusedRun(run(2), run(2)), []);
  });

  it('whatever is refused, ends in fewer than four calls for every three summaries, and leaves each in one accepted run or held', () => {
    for (let n = 2; n <= 12; n++) {
      for (let mask = 0; mask < 1 << n; mask++) {
        const refused = new Set(run(n).filter((_, i) => mask & (1 << i)));
        const queue = [{ sourceIds: run(n), run: run(n) }];
        const settled: string[] = [];
        let calls = 0;
        while (queue.length > 0) {
          const { sourceIds, run: from } = queue.shift()!;
          assert.ok(++calls < 4 * n / 3, `${n} summaries, ${[...refused]} refused: ${calls} calls`);
          const accepted = calls > 1 && !sourceIds.some((id) => refused.has(id));
          if (accepted && refused.size > 0 && from.length > sourceIds.length) assert.ok(from.some((id) => refused.has(id)), 'what an accepted pair leaves held was refused');
          const next = accepted ? [] : narrowRefusedRun(from, sourceIds);
          if (next.length === 0) settled.push(...from);
          queue.unshift(...next);
          assert.deepEqual([...settled, ...queue.flatMap((piece) => piece.run)].sort(), run(n).sort(), 'at every step each summary is settled or in a try, once');
        }
      }
    }
  });
});

it('one refused summary, whatever request carries it, ends held alone while the rest of the store merges', async () => {
  const fx = await Fixture.open(join(dir, 'end-to-end'), {
    ...ON, mergeThreshold: 6, mergeAttemptLimit: 5, adaptiveResolution: true, foldingStrategy: 'kv-stable', compressionSourceOnlyFallback: true,
  });
  fx.state.refuse = (request) => request.kind === 'merge'
    ? /memory-of-8\b|raw-(8|9|10|11) /.test(request.text)
    : request.text.includes('memory-of-8.');
  for (let i = 0; i < 40; i++) {
    fx.add(4);
    await quietly(() => fx.manager.compile());
    await fx.ticks(4);
  }
  await fx.ticks(40);
  const settledAt = fx.state.refused;
  const refused = fx.inOrder(1).find((s) => s.content.startsWith('memory-of-8.'));
  assert.ok(refused, 'premise: the summary the model refuses was written');
  assert.deepEqual(fx.strategy.heldIds(), [refused.id], 'it is held alone');
  const free = fx.inOrder(1).filter((s) => s.id !== refused.id && !s.mergedInto && !s.parentId);
  assert.ok(free.length < 6, `every full group of the others merged (${free.length} wait)`);
  assert.ok(fx.strategy.chunkList().every((c) => c.compressed), 'and every chunk compressed');
  for (let i = 0; i < 10; i++) {
    fx.add(4);
    await quietly(() => fx.manager.compile());
    await fx.ticks(4);
  }
  assert.equal(fx.state.refused, settledAt, 'the store grows on with no further refusal');
  await fx.close();
});

it('the log says what each refusal is followed by, and names the summary held in the end', async () => {
  const log = join(dir, 'narrowing.jsonl');
  const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
  process.env.CONTEXT_MANAGER_COMPRESSION_LOG = log;
  try {
    const g = await group('receipts', {}, 3);
    refuseMergesShowing(g, [1]);
    g.fx.strategy.queueMerge(2, g.sources.map((s) => s.id));
    const lines = await g.fx.ticks(4);
    assert.deepEqual({ merged: merged(g), held: held(g) }, { merged: [[2, 3]], held: [[1]] }, 'premise: the first is held alone');
    const [a, b, c] = g.sources.map((s) => s.id);
    assert.deepEqual(lines.flatMap((line) => line.match(/L2 merge over .*/)?.[0].replace(/ \(last: .*| ns=default$/, '') ?? []), [
      `L2 merge over 3 summaries refused: trying [${a}, ${b}] without history; ${c} stays quarantined if that lands`,
      `L2 merge over 2 summaries refused: trying [${b}, ${c}] without history; ${a} stays quarantined if that lands`,
    ]);
    const events = readFileSync(log, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as { event?: string; metadata?: { source_ids?: string[]; next?: string[][]; held?: string[] } });
    assert.deepEqual(events.filter((entry) => entry.event === 'merge:narrowed').map(({ metadata }) => ({
      refused: places(g.sources, metadata!.source_ids), next: metadata!.next!.map((ids) => places(g.sources, ids)), held: places(g.sources, metadata!.held),
    })), [
      { refused: [1, 2, 3], next: [[1, 2]], held: [3] },
      { refused: [1, 2], next: [[2, 3]], held: [1] },
    ]);
    await g.fx.close();
  } finally {
    if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
  }
});

it("offline tooling reads the option from a resident's recipe", () => {
  assert.equal(residentStrategyOptions(ON, 'test-model', 'Ada').compressionMergeSplitFallback, true);
});
