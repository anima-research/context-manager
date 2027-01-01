import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import { strandedInStore } from '../src/repair/topology.js';
import type { SummaryEntry } from '../src/types/index.js';
import {
  Autobiographical, CONFIG, FOLDING_MODES, Fixture, Knowledge, POLICY_BLOCK, answer, assertCarried, assertLeftOut, dir, failure, first, label, quietly, textOf, type Sent,
} from './fixtures/merge-quarantine-fixture.js';

describe('a summary a merge-quarantine record holds, and the requests after it', () => {
  for (const [name, Strategy] of [['AutobiographicalStrategy', Autobiographical], ['KnowledgeStrategy', Knowledge]] as const) {
    it(`${name}: a later chunk's request recalls the summaries around the held ones and leaves the held ones out`, async () => {
      const fx = await Fixture.grown(`chunk-${name}`, {}, Strategy);
      const l1s = fx.inOrder(1);
      assert.ok(l1s.length >= 5, `premise: enough L1s (${l1s.length})`);
      const held = l1s.slice(1, 3);
      await fx.refusedMerge(2, held);
      const request = await fx.nextChunkRequest();
      assertLeftOut(fx, request, held, "the chunk's request");
      assertCarried(request, [l1s[0]!, ...l1s.slice(3)], "the chunk's request");
      await fx.close();
    });

    it(`${name}: a later merge's request leaves the held summaries out, and the merge lands`, async () => {
      const fx = await Fixture.grown(`merge-${name}`, {}, Strategy);
      const l1s = fx.inOrder(1);
      const held = l1s.slice(1, 3);
      await fx.refusedMerge(2, held);
      const before = fx.sent.length;
      await fx.merge(2, l1s.slice(3, 5));
      assert.equal(fx.sent.length, before + 1, 'the merge took one call');
      assertLeftOut(fx, fx.sent[before]!, held, "the merge's request");
      assertCarried(fx.sent[before]!, [l1s[0]!], "the merge's request");
      assert.equal(fx.inOrder(2).length, 1, 'and it landed');
      await fx.close();
    });
  }

  it('a held L2 is left out of a later chunk, a later merge and a transition summary, and so is everything under it', async () => {
    const fx = await Fixture.grown('levels', {}, Autobiographical, 44);
    const l1s = fx.inOrder(1);
    assert.ok(l1s.length >= 10, `premise: enough L1s (${l1s.length})`);
    for (let i = 0; i < 8; i += 2) await fx.merge(2, l1s.slice(i, i + 2));
    const l2s = fx.inOrder(2);
    assert.equal(l2s.length, 4, 'premise: four L2s');
    await fx.merge(3, l2s.slice(0, 2));
    const l3 = fx.inOrder(3);
    assert.equal(l3.length, 1, 'premise: one L3');
    const held = l2s.slice(2);
    await fx.refusedMerge(3, held);
    const under = held.flatMap((s) => s.sourceIds.map((id) => fx.strategy.all.find((x) => x.id === id)!));

    const chunkRequest = await fx.nextChunkRequest();
    assertLeftOut(fx, chunkRequest, [...held, ...under], "the chunk's request");
    assertCarried(chunkRequest, [...l3, ...l1s.slice(8)], "the chunk's request");

    const later = fx.inOrder(1).filter((s) => !s.mergedInto).slice(0, 2);
    const before = fx.sent.length;
    await fx.merge(2, later);
    assertLeftOut(fx, fx.sent[before]!, [...held, ...under], "the merge's request");
    assertCarried(fx.sent[before]!, l3, "the merge's request");

    const asked = fx.sent.length;
    await fx.strategy.generateTransitionSummary(fx.ctx);
    const transition = fx.sent[asked]!;
    assert.equal(transition.kind, 'transition', 'premise: the transition summary was asked');
    assertLeftOut(fx, transition, [...held, ...under], 'the transition summary');
    const landed = fx.inOrder(2).at(-1)!;
    assertCarried(transition, [...l3, landed], 'the transition summary');
    await fx.close();
  });

  it('a pin on a message under a held summary brings back neither that message nor its neighbours', async () => {
    const fx = await Fixture.grown('pinned', {}, Autobiographical, 33);
    const l1s = fx.inOrder(1);
    for (let i = 0; i < 6; i += 2) await fx.merge(2, l1s.slice(i, i + 2));
    const l2s = fx.inOrder(2);
    const held = l2s.slice(1, 3);
    await fx.refusedMerge(3, held);
    const under = held.flatMap((s) => s.sourceIds.map((id) => fx.strategy.all.find((x) => x.id === id)!));
    const pinned = under[0]!.sourceIds[0]!;
    fx.manager.pinRange(pinned, pinned, { name: 'under-a-held-summary' });
    const free = l1s[0]!.sourceIds[0]!;
    fx.manager.pinRange(free, free, { name: 'under-a-free-summary' });
    const request = await fx.nextChunkRequest();
    assertLeftOut(fx, request, [...held, ...under], "the chunk's request");
    assert.ok(request.text.includes(label(fx.ctx.messageStore.get(free)!.content)), 'control: a pin under a summary no record holds still shows its message raw');
    assertCarried(request, [l1s[1]!, ...l1s.slice(6)], "the chunk's request");
    await fx.close();
  });

  it('the raw of a pin under a held summary takes nothing from the recall budget', async () => {
    const fx = await Fixture.grown('pinned-budget');
    const l1s = fx.inOrder(1);
    const held = l1s.slice(1, 3);
    await fx.refusedMerge(2, held);
    const pinned = held[0]!.sourceIds[0]!;
    fx.manager.pinRange(pinned, pinned, { name: 'held-pin' });
    const free = [l1s[0]!, ...l1s.slice(3)];
    fx.strategy.set({ compressionRecallBudgetTokens: free.reduce((n, s) => n + s.tokens + 50, 0) });
    const request = await fx.nextChunkRequest();
    assertCarried(request, free, "the chunk's request");
    assertLeftOut(fx, request, held, "the chunk's request");
    await fx.close();
  });

  for (const [mode, config] of FOLDING_MODES) {
    it(`the agent's own context keeps a held summary, once, with none of its messages raw beside it (${mode})`, async () => {
      const fx = await Fixture.grown(`agent-${mode}`, config);
      const l1s = fx.inOrder(1);
      const held = l1s.slice(1, 3);
      const budget = { maxTokens: 900, reserveForResponse: 100 };
      const { result: before } = await quietly(() => fx.manager.compile(budget));
      await fx.refusedMerge(2, held);
      const { result: compiled } = await quietly(() => fx.manager.compile(budget));
      const text = JSON.stringify(compiled.messages);
      for (const summary of held) {
        assert.equal(text.split(first(summary)).length - 1, 1, `${summary.id} is in the agent's context once`);
        for (const raw of fx.rawUnder(summary)) assert.ok(!text.includes(raw), `${summary.id}'s ${raw.trim()} isn't raw beside it`);
      }
      assert.deepEqual(compiled.messages, before.messages, 'the agent reads what it read before the merge was refused');

      const request = await fx.nextChunkRequest();
      assertLeftOut(fx, request, held, "the chunk's request");
      await fx.close();
    });
  }

  it('a head window that has grown over a held summary shows none of its messages, and the log claims no recall of them', async () => {
    const written = await Fixture.grown('grown-head');
    const held = written.inOrder(1).slice(0, 2);
    await written.refusedMerge(2, held);
    const added = written.added;
    await written.close();

    const fx = await Fixture.open(written.path, { headWindowTokens: 400 });
    fx.added = added;
    fx.add(6);
    await quietly(() => fx.manager.compile());
    const chunk = fx.strategy.chunkList().find((c) => !c.compressed)!;
    const all = fx.ctx.messageStore.getAll();
    const head = fx.strategy.head(fx.ctx.messageStore, all.findIndex((m) => m.id === chunk.messages[0]!.id));
    assert.ok(held[0]!.sourceIds.every((id) => all.findIndex((m) => m.id === id) < head.end), `premise: the head window covers the first held summary (${head.start}..${head.end})`);
    const { lines } = await quietly(() => fx.strategy.run(chunk, fx.ctx));
    assertLeftOut(fx, fx.sent.at(-1)!, held, "the chunk's request");
    assert.deepEqual(lines.filter((line) => line.includes('rendering them via recall pairs')), [], 'no line says the held messages are recalled');
    await fx.close();
  });

  it('a chunk quarantined because its request recalled a refused summary compresses once a record holds that summary', async () => {
    const fx = await Fixture.grown('quarantined-chunk');
    const held = fx.inOrder(1).slice(1, 3);
    fx.state.refuse = (request) => request.text.includes(first(held[0]!));
    fx.add(6);
    await quietly(() => fx.manager.compile());
    await fx.ticks(2);
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, 'premise: the chunk was refused for the summary its request recalled');
    await fx.refusedMerge(2, held);
    await quietly(() => fx.manager.compile());
    const before = fx.sent.length;
    await fx.ticks(4);
    assert.equal(fx.sent.length, before + 1, 'the chunk took one more call');
    assertLeftOut(fx, fx.sent[before]!, held, 'its new request');
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 0, 'and left the quarantine');
    assert.ok(fx.strategy.chunkList().every((c) => c.compressed), 'compressed');
    await fx.close();
  });

  it('the compression log names the summaries a chunk and a merge request leave out, and no key where none is', async () => {
    const log = join(dir, 'receipts.jsonl');
    const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = log;
    try {
      const fx = await Fixture.grown('receipts');
      const l1s = fx.inOrder(1);
      const held = l1s.slice(1, 3);
      await fx.refusedMerge(2, held);
      await fx.nextChunkRequest();
      await fx.merge(2, l1s.slice(3, 5));
      await fx.close();
      const calls = readFileSync(log, 'utf8').trim().split('\n')
        .map((line) => JSON.parse(line) as { event?: string; operation?: string; metadata?: Record<string, unknown> })
        .filter((entry) => entry.event === undefined);
      const named = (operation: string): unknown[] => calls.filter((entry) => entry.operation === operation).map((entry) => entry.metadata!.excluded_summary_ids);
      const ids = held.map((s) => s.id);
      assert.deepEqual(named('compress_l1'), [...l1s.map(() => undefined), ids], 'only the chunk after the record names them');
      assert.deepEqual(named('merge_l2'), [undefined, undefined, ids], 'and only the merge after it');
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
    }
  });

  it('a summary an operator holds for review stays in the requests', async () => {
    const fx = await Fixture.grown('operator-hold');
    const l1s = fx.inOrder(1);
    fx.strategy.set({ mergeHoldSummaryIds: [l1s[1]!.id] });
    assert.deepEqual(fx.strategy.heldIds(), [l1s[1]!.id], 'premise: the operator hold keeps it out of merges');
    assertCarried(await fx.nextChunkRequest(), l1s, "the chunk's request");
    const before = fx.sent.length;
    await fx.merge(2, l1s.slice(3, 5));
    assertCarried(fx.sent[before]!, l1s.slice(0, 3), "the merge's request");
    await fx.close();
  });

  const CUT_SHORT = (): unknown => answer('max_tokens', [{ type: 'text', text: 'half a' }]);
  const TOO_LONG = (): Error => failure({ type: 'context_length', httpStatus: 400, retryable: false });
  const endedBy = async (name: string, config: Record<string, unknown>, responses: Array<() => unknown>) => {
    const fx = await Fixture.grown(name, { mergeAttemptLimit: responses.length, ...config });
    const l1s = fx.inOrder(1);
    const group = l1s.slice(1, 3);
    const left = [...responses];
    fx.state.respond = (request) => request.kind === 'merge' ? left.shift()?.() : undefined;
    fx.strategy.queueMerge(2, group.map((s) => s.id));
    const { lines } = await quietly(async () => { for (let i = 0; i < 10 && fx.strategy.queue.length > 0; i++) await fx.strategy.tick(fx.ctx); });
    assert.equal(left.length, 0, 'premise: each attempt was made');
    assert.deepEqual(fx.strategy.records().map((r) => r.sourceIds), [group.map((s) => s.id)], 'premise: the merge is quarantined');
    assert.deepEqual(fx.strategy.heldIds(), group.map((s) => s.id).sort(), 'premise: its record holds the group out of merges');
    return { fx, l1s, group, said: lines.some((line) => line.includes('later compression requests leave them out')) };
  };
  const reopened = async (fx: Fixture, config: Record<string, unknown> = {}): Promise<Fixture> => {
    await fx.close();
    const again = await Fixture.open(fx.path, config);
    again.added = fx.added;
    return again;
  };

  for (const [what, respond] of [
    ['cut off', CUT_SHORT],
    ['empty', () => answer('end_turn')],
    ['a tool call', () => answer('tool_use', [{ type: 'tool_use', id: 't', name: 'think', input: {} }])],
    ['an error over the request length', TOO_LONG],
  ] as const) {
    it(`a merge that only ever ended in an answer that is ${what} says nothing about its text: every later request recalls its summaries`, async () => {
      const { fx, l1s, said } = await endedBy(`unrefused-${what.replace(/\W+/g, '-')}`, {}, [respond, respond]);
      assert.equal(said, false, 'the quarantine line claims nothing is left out');
      assertCarried(await fx.nextChunkRequest(), l1s, "the chunk's request");
      const before = fx.sent.length;
      await fx.merge(2, l1s.slice(3, 5));
      assertCarried(fx.sent[before]!, l1s.slice(0, 3), "the merge's request");
      await fx.close();
    });
  }

  const REFUSAL = (): unknown => answer('refusal');
  const SAFETY = (): Error => failure({ type: 'safety', httpStatus: 400, retryable: false });
  const FALLBACK = { mergeAttemptLimit: 2, compressionFallbackModel: 'other-model' };

  for (const [what, config, responses] of [
    ['a refusal, and a refusal of its sources alone', {}, [REFUSAL, REFUSAL]],
    ['a refusal of its sources alone, then a failure of the fallback model', FALLBACK, [REFUSAL, REFUSAL, TOO_LONG]],
    ["a provider's policy block, then the fallback model's refusals", FALLBACK, [POLICY_BLOCK, REFUSAL, REFUSAL]],
    ["a refusal, then a provider's policy block of its sources alone", {}, [REFUSAL, POLICY_BLOCK]],
    ["a provider's safety error, on its sources alone too", {}, [SAFETY, SAFETY]],
  ] as const) {
    it(`a merge that met ${what} is remembered as refused, after a reopen too`, async () => {
      const { fx, l1s, group, said } = await endedBy(`refused-alone-${what.replace(/\W+/g, '-')}`, config, [...responses]);
      assert.equal(said, true, 'the quarantine line says what is left out');
      const again = await reopened(fx);
      const request = await again.nextChunkRequest();
      assertLeftOut(again, request, group, "the chunk's request");
      assertCarried(request, [l1s[0]!, ...l1s.slice(3)], "the chunk's request");
      await again.close();
    });
  }

  for (const [what, config, responses] of [
    ['a refusal, then an answer cut off for its sources alone', {}, [REFUSAL, CUT_SHORT]],
    ['a refusal, then a request too long with its sources alone', {}, [REFUSAL, TOO_LONG]],
    ["a safety error, then an answer cut off for its sources alone", {}, [SAFETY, CUT_SHORT]],
    ['a refusal on its last attempt only', {}, [CUT_SHORT, REFUSAL]],
    ['a refusal on the one attempt it has', {}, [REFUSAL]],
    ["a provider's policy block, with no other model to ask", { mergeAttemptLimit: 5 }, [POLICY_BLOCK]],
    ["a provider's policy block, then a failure of the fallback model", { ...FALLBACK, mergeAttemptLimit: 1 }, [POLICY_BLOCK, TOO_LONG]],
  ] as const) {
    it(`a merge that met ${what} was never refused for its sources alone: every later request recalls its summaries`, async () => {
      const { fx, l1s, said } = await endedBy(`unproven-${what.replace(/\W+/g, '-')}`, config, [...responses]);
      assert.equal(said, false, 'the quarantine line claims nothing is left out');
      const again = await reopened(fx);
      assertCarried(await again.nextChunkRequest(), l1s, "the chunk's request");
      await again.close();
    });
  }

  for (const [where, config] of [['the recalled history', {}], ['the head window', { headWindowTokens: 100 }]] as const) {
    it(`a trigger in ${where} costs no merge its group: the last attempt lands, and nothing is left out`, async () => {
      const fx = await Fixture.grown(`outside-${where.replace(/\W+/g, '-')}`, { ...config, mergeAttemptLimit: 5 }, Autobiographical, 40);
      const l1s = fx.inOrder(1);
      if (where === 'the recalled history') await fx.merge(2, l1s.slice(0, 2));
      const [recalled] = fx.inOrder(2);
      const trigger = recalled ? first(recalled) : label(fx.ctx.messageStore.getAll()[0]!.content);
      fx.state.refuse = (request) => request.text.includes(trigger);
      const groups = (recalled ? [2, 4, 6] : [0, 2, 4]).map((at) => l1s.slice(at, at + 2));
      for (const group of groups) {
        const before = fx.sent.length;
        fx.strategy.queueMerge(2, group.map((s) => s.id));
        await fx.ticks(5);
        const sent = fx.sent.slice(before);
        assert.deepEqual(sent.map((request) => request.text.includes(trigger)), [true, true, true, true, false], 'five attempts, the last without what stands before the group');
        assertCarried(sent[4]!, group, 'the last attempt');
      }
      assert.deepEqual(fx.inOrder(2).slice(recalled ? 1 : 0).map((s) => s.sourceIds), groups.map((group) => group.map((s) => s.id)), 'each group merged');
      assert.deepEqual(fx.strategy.records(), []);
      assert.deepEqual(fx.strategy.requestLeavesOut(), []);
      await fx.close();
    });
  }

  it('a blocked merge whose last attempt is never sent, its fallback model gone after a restart, leaves nothing out', async () => {
    const written = await Fixture.grown('never-sent', FALLBACK);
    const l1s = written.inOrder(1);
    const group = l1s.slice(1, 3);
    written.state.respond = (request) => request.kind !== 'merge' ? undefined : request.model === 'same-model' ? POLICY_BLOCK() : REFUSAL();
    written.strategy.queueMerge(2, group.map((s) => s.id));
    await written.ticks(2);
    assert.deepEqual(written.sent.filter((request) => request.kind === 'merge').map((request) => request.model), ['same-model', 'other-model']);
    assert.equal(written.strategy.queue.length, 1, 'premise: the attempt for its sources alone is still to come');
    const fx = await reopened(written, { mergeAttemptLimit: 2 });
    const before = fx.sent.length;
    await fx.ticks(1);
    assert.equal(fx.sent.length, before, 'premise: the blocked model is not asked again');
    assert.deepEqual(fx.strategy.records().map((r) => [r.sourceIds, r.refusedAlone]), [[group.map((s) => s.id), undefined]]);
    assert.deepEqual(fx.strategy.requestLeavesOut(), []);
    assertCarried(await fx.nextChunkRequest(), l1s, "the chunk's request");
    await fx.close();
  });

  it('a merged summary the model refuses in recalled history stays the first a refused chunk expands, however many merge after it', async () => {
    const fx = await Fixture.grown('rescue', { compressionRefusalCurveFallbacks: 1 }, Autobiographical, 40);
    const l1s = fx.inOrder(1);
    await fx.merge(2, l1s.slice(0, 2));
    const [trigger] = fx.inOrder(2);
    fx.state.refuse = (request) => request.text.includes(first(trigger!));
    const landed = async (): Promise<SummaryEntry> => {
      const before = fx.sent.length;
      const chunks = fx.strategy.all.filter((s) => s.level === 1).length;
      await fx.grow(4);
      assert.deepEqual(fx.sent.slice(before).map((request) => request.text.includes(first(trigger!))), [true, false], 'refused once, then accepted');
      const written = fx.strategy.all.filter((s) => s.level === 1);
      assert.equal(written.length, chunks + 1);
      return written.at(-1)!;
    };
    assert.equal((await landed()).provenance?.expandedRecallId, trigger!.id);
    for (const at of [2, 4]) {
      fx.strategy.queueMerge(2, l1s.slice(at, at + 2).map((s) => s.id));
      await fx.ticks(2);
    }
    assert.equal(fx.inOrder(2).length, 3, 'premise: newer merges landed');
    assert.equal((await landed()).provenance?.expandedRecallId, trigger!.id);
    const carry = fx.strategy.carryUp(trigger!);
    assert.equal((await landed()).provenance?.expandedRecallId, carry.id, 'carried up a level, it is still shown as its children');
    await fx.close();
  });

  it('a carry of an older memory does not say what a refused chunk expands first', async () => {
    const fx = await Fixture.grown('rescue-carry', { compressionRefusalCurveFallbacks: 2 }, Autobiographical, 40);
    const l1s = fx.inOrder(1);
    await fx.merge(2, l1s.slice(0, 2));
    await fx.merge(2, l1s.slice(2, 4));
    const l2s = fx.inOrder(2);
    const written: SummaryEntry[] = [];
    const refusedFor = async (trigger: SummaryEntry): Promise<number> => {
      fx.state.refuse = (request) => request.text.includes(first(trigger));
      const before = fx.sent.length;
      await fx.grow(4);
      written.push(fx.strategy.all.at(-1)!);
      assert.equal(written.at(-1)!.provenance?.expandedRecallId, trigger.id);
      return fx.sent.length - before - 1;
    };
    await refusedFor(l2s[1]!);
    await refusedFor(l2s[0]!);
    fx.strategy.carryUp(written[0]!);
    assert.equal(await refusedFor(l2s[0]!), 1, 'the first retry expands what the last chunk needed');
    await fx.close();
  });

  it('a group with nothing before it is refused alone on its second attempt, and its later attempts stay as they were', async () => {
    const fx = await Fixture.grown('nothing-before', { mergeAttemptLimit: 4 });
    const group = fx.inOrder(1).slice(0, 2);
    fx.state.refuse = (request) => request.kind === 'merge';
    fx.strategy.queueMerge(2, group.map((s) => s.id));
    await fx.ticks(5);
    const merges = fx.sent.filter((request) => request.kind === 'merge');
    assert.equal(merges.length, 4);
    assert.equal(merges[3]!.text, merges[1]!.text);
    assert.equal(fx.strategy.records()[0]!.refusedAlone, true);
    await fx.close();
  });

  it('the fallback model has its turn where the compression model refused each attempt but the last, cut off for the sources alone', async () => {
    const fx = await Fixture.grown('fallback-turn', FALLBACK);
    const group = fx.inOrder(1).slice(1, 3);
    const left = [REFUSAL, CUT_SHORT];
    fx.state.respond = (request) => request.kind === 'merge' ? left.shift()?.() : undefined;
    fx.strategy.queueMerge(2, group.map((s) => s.id));
    await fx.ticks(3);
    assert.deepEqual(fx.sent.filter((request) => request.kind === 'merge').map((request) => request.model), ['same-model', 'same-model', 'other-model']);
    assert.deepEqual(fx.inOrder(2).map((s) => s.sourceIds), [group.map((s) => s.id)]);
    await fx.close();
  });

  it('a refusal of the sources alone counts though another instance quarantined the group meanwhile for a failure', async () => {
    const fx = await Fixture.grown('siblings');
    const group = fx.inOrder(1).slice(1, 3);
    let release!: (response: unknown) => void;
    const responses: unknown[] = [REFUSAL(), new Promise((resolve) => { release = resolve; }), CUT_SHORT()];
    fx.state.respond = (request) => request.kind === 'merge' ? responses.shift() : undefined;
    fx.strategy.queueMerge(2, group.map((s) => s.id));
    await fx.ticks(1);
    const sibling = new Autobiographical({ ...CONFIG } as never);
    const membrane = (fx.manager as unknown as { membrane: never }).membrane;
    const { result: manager } = await quietly(() => ContextManager.open({ store: fx.manager.getStore(), strategy: sibling, membrane }));
    await quietly(async () => {
      const pending = fx.strategy.tick(fx.ctx);
      while (responses.length > 1) await new Promise((resolve) => setImmediate(resolve));
      await sibling.tick((manager as unknown as { createStrategyContext(): never }).createStrategyContext());
      assert.deepEqual(sibling.records().map((r) => [r.lastOutcome, r.refusedAlone]), [['incomplete', undefined]], 'premise: the other instance quarantined it, not as refused');
      release(REFUSAL());
      await pending;
    });
    assert.deepEqual(fx.strategy.getMergeQuarantineStatus().records.map((r) => [r.lastOutcome, r.refusedAlone]), [['incomplete', true]]);
    assert.deepEqual(sibling.requestLeavesOut().sort(), group.map((s) => s.id).sort(), 'and the other instance reads it');
    await manager.close();
    await fx.close();
  });

  it('a host that deletes the first message under a refused summary brings none of the group back, though the rest may merge again', async () => {
    const fx = await Fixture.grown('deleted', {}, Autobiographical, 33);
    const l1s = fx.inOrder(1);
    const group = l1s.slice(1, 4);
    await fx.refusedMerge(2, group);
    const gone = group[0]!.sourceIds[0]!;
    await quietly(async () => { fx.manager.removeMessage(gone); await fx.manager.compile(); });
    assert.deepEqual(fx.strategy.heldIds(), [], 'premise: the group can no longer merge as it stands, so its record holds nothing');
    const left = { ...group[0]!, sourceIds: group[0]!.sourceIds.slice(1) };
    const request = await fx.nextChunkRequest();
    assertLeftOut(fx, request, [left, ...group.slice(1)], "the chunk's request");
    assertCarried(request, [l1s[0]!, ...l1s.slice(4)], "the chunk's request");

    await fx.merge(2, group.slice(1));
    const [landed] = fx.inOrder(2);
    assert.deepEqual(landed?.sourceIds, group.slice(1).map((s) => s.id), 'premise: the others merged without it');
    const again = await reopened(fx);
    const later = await again.nextChunkRequest();
    assertLeftOut(again, later, [left], "after a reopen, the chunk's request");
    assertCarried(later, [l1s[0]!, landed!, ...l1s.slice(4)], "after a reopen, the chunk's request");
    await again.close();
  });

  it('a host that takes out a whole summary of a refused group brings the others back no more than that', async () => {
    const fx = await Fixture.open(join(dir, 'retracted'));
    await quietly(() => fx.manager.presentRows([]));
    const rows = fx.add(24);
    await quietly(() => fx.manager.presentRows(rows));
    await fx.compress();
    const group = fx.inOrder(1).slice(1, 3);
    await fx.refusedMerge(2, group);
    await quietly(() => fx.manager.retractRows(group[0]!.sourceIds, { undone: true }));
    assert.ok(!fx.strategy.all.some((s) => s.id === group[0]!.id), 'premise: the first summary is gone');
    const again = await reopened(fx);
    const { result: carried } = await quietly(() => again.strategy.requestLeavesOut());
    assert.deepEqual(carried, [group[1]!.id]);
    await again.close();
  });

  it('a refused summary that was carried up a level is left out as its carry too', async () => {
    const fx = await Fixture.grown('carried');
    const l1s = fx.inOrder(1);
    const group = l1s.slice(1, 3);
    await fx.refusedMerge(2, group);
    const carry = fx.strategy.carryUp(group[1]!);
    const request = await fx.nextChunkRequest();
    assertLeftOut(fx, request, [carry, ...group], "the chunk's request");
    assertCarried(request, [l1s[0]!, ...l1s.slice(3)], "the chunk's request");
    await fx.close();
  });

  it('a transition summary with nothing left to summarize is not asked for, and stores nothing', async () => {
    const fx = await Fixture.grown('transition');
    const l1s = fx.inOrder(1);
    await fx.merge(2, l1s.slice(0, 2));
    await fx.merge(2, l1s.slice(2, 4));
    await fx.refusedMerge(3, fx.inOrder(2));
    const asked = fx.sent.length;
    const stored = fx.ctx.messageStore.getAll().length;
    await quietly(() => assert.rejects(fx.manager.generateTransitionSummary(), /No transition summary was asked for: .* pass the transition text yourself/));
    await quietly(() => assert.rejects(fx.manager.resetHeadWindow(), /No transition summary was asked for/));
    assert.deepEqual({ calls: fx.sent.length - asked, stored: fx.ctx.messageStore.getAll().length - stored }, { calls: 0, stored: 0 });

    fx.strategy.persistQuarantine([]);
    await quietly(() => fx.manager.generateTransitionSummary());
    assert.deepEqual(fx.sent.slice(asked).map((request) => request.kind), ['transition'], 'control: with the record gone it is asked');
    await fx.close();
  });

  it('a transition summary a refused merge takes nothing from is asked for as before', async () => {
    const fx = await Fixture.grown('transition-l1s');
    await fx.refusedMerge(2, fx.inOrder(1).slice(1, 3));
    const asked = fx.sent.length;
    const { result: summary } = await quietly(() => fx.manager.generateTransitionSummary());
    assert.deepEqual(fx.sent.slice(asked).map((request) => request.kind), ['transition']);
    assert.notEqual(summary, '');
    await fx.close();
  });

  it('a transition summary whose head window lies under a refused merge is not asked for', async () => {
    const written = await Fixture.grown('transition-head');
    await written.refusedMerge(2, written.inOrder(1).slice(0, 4));
    const fx = await reopened(written, { headWindowTokens: 100 });
    const asked = fx.sent.length;
    await quietly(() => assert.rejects(fx.manager.generateTransitionSummary(), /No transition summary was asked for/));
    assert.equal(fx.sent.length, asked);
    await fx.close();
  });

  it('a record kept only for what requests leave out makes health degraded, and never critical beside an old chunk', async () => {
    const fx = await Fixture.grown('health');
    const l1s = fx.inOrder(1);
    await fx.refusedMerge(2, l1s.slice(1, 3));
    const [record] = fx.strategy.records();
    fx.add(6);
    await quietly(() => fx.manager.compile());
    const later = Date.now() + 7 * 60 * 60 * 1000;
    const state = (): string => fx.strategy.getCompressionDebt(later).state;
    assert.equal(state(), 'critical', 'control: a record that holds its group');
    fx.strategy.persistQuarantine([]);
    assert.equal(state(), 'degraded', 'control: the old chunk alone');
    fx.strategy.carryUp(l1s[1]!);
    fx.strategy.persistQuarantine([record!]);
    assert.deepEqual(fx.strategy.heldIds(), [], 'premise: the record holds nothing');
    assert.equal(state(), 'degraded');
    assert.equal(fx.strategy.getCompressionDebt(Date.now()).state, 'degraded', 'and it still counts');
    await fx.close();
  });

  it('nor does a record of a group that lost a message under it make health critical', async () => {
    const fx = await Fixture.grown('health-deleted', {}, Autobiographical, 33);
    const group = fx.inOrder(1).slice(1, 4);
    await fx.refusedMerge(2, group);
    await quietly(() => { fx.manager.removeMessage(group[0]!.sourceIds[0]!); return fx.manager.compile(); });
    fx.add(6);
    await quietly(() => fx.manager.compile());
    assert.deepEqual(fx.strategy.heldIds(), [], 'premise: the record holds nothing');
    assert.equal(fx.strategy.getCompressionDebt(Date.now() + 7 * 60 * 60 * 1000).state, 'degraded');
    await fx.close();
  });

  it('the debt report places no message while no group refused alone is on record', async () => {
    const fx = await Fixture.grown('health-cost');
    const strategy = fx.strategy as unknown as { mergePositionIndex(): Map<string, number> };
    const index = strategy.mergePositionIndex.bind(strategy);
    let built = 0;
    strategy.mergePositionIndex = () => { built++; return index(); };
    fx.strategy.getCompressionDebt();
    assert.equal(built, 0);
    await fx.refusedMerge(2, fx.inOrder(1).slice(1, 3));
    built = 0;
    fx.strategy.getCompressionDebt();
    assert.equal(built, 1, 'control: it does for such a group');
    await fx.close();
  });

  it("a head window over a held summary: the merge's log claims no recall of its messages", async () => {
    const written = await Fixture.grown('merge-head');
    const l1s = written.inOrder(1);
    const held = l1s.slice(0, 2);
    await written.refusedMerge(2, held);
    const fx = await reopened(written, { headWindowTokens: 400 });
    const all = fx.ctx.messageStore.getAll();
    const head = fx.strategy.head(fx.ctx.messageStore, all.findIndex((m) => m.id === l1s[3]!.sourceIds[0]));
    assert.ok(held[0]!.sourceIds.every((id) => all.findIndex((m) => m.id === id) < head.end), `premise: the head window covers the first held summary (${head.start}..${head.end})`);
    const before = fx.sent.length;
    fx.strategy.queueMerge(2, l1s.slice(3, 5).map((s) => s.id));
    const lines = await fx.ticks(1);
    assertLeftOut(fx, fx.sent[before]!, held, "the merge's request");
    const covered = Number(lines.find((line) => line.includes('rendering them via recall pairs'))?.match(/autobio: (\d+) head-window/)?.[1] ?? 0);
    const recalled = all.slice(head.start, head.end).filter((m) => !held.some((s) => s.sourceIds.includes(m.id))).length;
    assert.equal(covered, recalled, 'the line counts only what the request recalls or shows');
    await fx.close();
  });

  it('a merge refused for its topology leaves nothing out, and a refused group only what has not merged since', async () => {
    const fx = await Fixture.grown('holds-nothing');
    const l1s = fx.inOrder(1);
    const ids = (summaries: SummaryEntry[]): string[] => summaries.map((s) => s.id);
    await fx.refusedMerge(2, l1s.slice(1, 3));
    const [record] = fx.strategy.records();
    const { refusedAlone: _mark, ...unmarked } = record!;
    fx.strategy.persistQuarantine([{ ...unmarked, lastOutcome: 'topology_violation', lastStopReason: undefined }]);
    assert.deepEqual(fx.strategy.heldIds(), [], 'premise: an authorization refusal holds nothing');
    assertCarried(await fx.nextChunkRequest(), l1s, "the chunk's request");

    fx.strategy.persistQuarantine([]);
    await fx.merge(2, l1s.slice(2, 4));
    const [landed] = fx.inOrder(2);
    assert.deepEqual(landed?.sourceIds, ids(l1s.slice(2, 4)), 'premise: one of the group merged elsewhere');
    fx.strategy.persistQuarantine([record!]);
    assert.deepEqual(fx.strategy.heldIds(), [], 'premise: a group with a merged source holds nothing');
    const request = await fx.nextChunkRequest();
    assertLeftOut(fx, request, [l1s[1]!], "the chunk's request");
    assertCarried(request, [l1s[0]!, landed!, ...l1s.slice(4)], "the chunk's request");
    await fx.close();
  });

  it('a record an older version wrote leaves nothing out, whatever its last attempt, until a clear has the group refused alone', async () => {
    const written = await Fixture.grown('older-record');
    const l1s = written.inOrder(1);
    const held = l1s.slice(1, 3);
    await written.refusedMerge(2, held);
    const [{ refusedAlone, ...older }] = written.strategy.records() as [Record<string, unknown>];
    assert.equal(refusedAlone, true, 'premise: this version marks it');
    written.strategy.persistQuarantine([older]);
    const fx = await reopened(written);
    assertCarried(await fx.nextChunkRequest(), l1s, "after a reopen, the chunk's request");
    fx.strategy.persistQuarantine([{ ...older, lastOutcome: 'provider_error', lastErrorType: 'safety' }]);
    assertCarried(await fx.nextChunkRequest(), l1s, "after a safety error, the chunk's request");
    fx.strategy.persistQuarantine([{ ...older, contentRefused: true }]);
    assertCarried(await fx.nextChunkRequest(), l1s, "with the mark d2132145 set for any refusal, the chunk's request");

    fx.state.refuse = (request) => request.kind === 'merge';
    await quietly(() => fx.strategy.clearMergeQuarantine(String(older.key)));
    assert.deepEqual(fx.strategy.queue.map((m) => m.sourceIds), [older.sourceIds], 'premise: the clear queues the group again');
    for (let i = 0; i < 6 && fx.strategy.queue.length > 0; i++) await fx.ticks(1);
    assertLeftOut(fx, await fx.nextChunkRequest(), held, "once refused alone, the chunk's request");
    await fx.close();
  });

  it("an exported merge of the held group shows the group and leaves another record's group out; an exported chunk leaves both out", async () => {
    const fx = await Fixture.grown('external', {}, Autobiographical, 33);
    const l1s = fx.inOrder(1);
    const one = l1s.slice(1, 3);
    const two = l1s.slice(4, 6);
    await fx.refusedMerge(2, one);
    await fx.refusedMerge(2, two);
    const [newer, older] = fx.strategy.records() as [Record<string, unknown>, Record<string, unknown>];
    fx.strategy.persistQuarantine([{ ...newer, quarantinedAt: 2 }, { ...older, quarantinedAt: 1 }]);

    const { result: merge } = await quietly(() => fx.manager.exportMemoryRequest({ level: 2 }));
    assert.deepEqual(merge.item.sourceIds, two.map((s) => s.id), "premise: the older record's group is the work");
    const mergeText = { kind: 'merge', text: JSON.stringify(merge.request.messages) } as Sent;
    for (const summary of two) for (const raw of fx.rawUnder(summary)) assert.ok(mergeText.text.includes(raw), `the exported merge shows its own source's ${raw.trim()}`);
    assertLeftOut(fx, mergeText, one, 'the exported merge');
    assertCarried(mergeText, [l1s[0]!, l1s[3]!], 'the exported merge');
    const { result: installed } = await quietly(() => fx.manager.importExternalMemory(merge.item, 'written elsewhere', { by: 'operator' }, { apply: true }));
    assert.equal(installed.applied, true, 'and its text is installed');
    assert.ok(two.every((s) => fx.strategy.all.find((x) => x.id === s.id)!.mergedInto === installed.summaryId), 'over the group');

    fx.add(6);
    await quietly(() => fx.manager.compile());
    const chunk = fx.strategy.chunkList().find((c) => !c.compressed)!;
    const { result: exported } = await quietly(() => fx.manager.exportMemoryRequest({ chunkRecordId: chunk.recordId! }));
    const chunkText = { kind: 'chunk', text: JSON.stringify(exported.request.messages) } as Sent;
    assertLeftOut(fx, chunkText, one, 'the exported chunk');
    assert.ok(chunkText.text.includes('written elsewhere'), 'the exported chunk recalls the installed merge');
    await fx.close();
  });

  it('with no tools declared, a tool block only a pin under a held summary would show keeps no later chunk waiting', async () => {
    const path = join(dir, 'tools');
    const declared = await Fixture.open(path);
    declared.manager.setToolDefinitions([{ name: 'probe', description: 'probe', inputSchema: { type: 'object', properties: {} } }]);
    declared.add(1, (i) => [{ type: 'text', text: textOf(i) }, { type: 'tool_use', id: 'call-1', name: 'probe', input: {} } as ContentBlock]);
    declared.add(1, (i) => [{ type: 'tool_result', toolUseId: 'call-1', content: textOf(i) } as ContentBlock]);
    await declared.grow(22);
    const l1s = declared.inOrder(1);
    const held = l1s.slice(0, 2);
    const call = held[0]!.sourceIds[0]!;
    await declared.refusedMerge(2, held);
    declared.manager.pinRange(call, call, { name: 'tool-call' });
    const added = declared.added;
    await declared.close();

    const fx = await Fixture.open(path);
    fx.added = added;
    fx.add(6);
    await quietly(() => fx.manager.compile());
    assert.ok(!(fx.ctx.tools?.length), 'premise: no tools are declared');
    assert.equal(fx.manager.listPins().length, 1, 'premise: the pin stands');
    assert.ok(fx.strategy.waiting > 0, 'premise: a later chunk waits');
    assert.ok(fx.strategy.queued(fx.ctx.messageStore), 'the later chunk counts as work a tick will do');
    const before = fx.sent.length;
    await fx.ticks(1);
    assert.equal(fx.sent.length, before + 1, 'and the tick sends it');
    assertLeftOut(fx, fx.sent[before]!, held, 'its request');
    await fx.close();
  });

  it('one refused summary costs its own merge and stops nothing after it', async () => {
    const hostile = (request: Sent): boolean => /memory-of-\d+\. hostile/.test(request.text) || (request.kind === 'merge' && request.text.includes('hostile-topic'));
    const fx = await Fixture.open(join(dir, 'live'), {
      mergeThreshold: 3, mergeAttemptLimit: 5, compressionSourceOnlyFallback: true, compressionRefusalCurveFallbacks: 2,
      adaptiveResolution: true, foldingStrategy: 'kv-stable',
    });
    fx.state.refuse = hostile;
    const complete = (fx.manager as unknown as { membrane: { complete(request: unknown): Promise<{ content: Array<{ text: string }> }> } }).membrane;
    const answer = complete.complete;
    complete.complete = async (request) => {
      const response = await answer(request);
      const own = JSON.stringify((request as { messages: unknown[] }).messages);
      const chunkText = own.slice(own.indexOf('You will soon form a new memory'));
      if (response.content.length > 0 && own.includes('You will soon form a new memory') && chunkText.includes('hostile-topic')) {
        response.content[0]!.text = response.content[0]!.text.replace(/^(memory-of-\d+\.) /, '$1 hostile ');
      }
      return response;
    };
    for (let i = 0; i < 90; i++) {
      fx.add(1, (n) => [{ type: 'text', text: `${textOf(n)}${n >= 9 && n < 11 ? 'hostile-topic' : ''}` }]);
      if (i % 3 === 2) { await quietly(() => fx.manager.compile()); await fx.ticks(6); }
    }
    await fx.ticks(60);
    const held = fx.strategy.heldIds();
    const refusedMem = fx.strategy.all.filter((s) => s.level === 1 && s.content.includes('hostile'));
    assert.ok(refusedMem.length >= 1, 'premise: the model wrote a memory it then refuses');
    assert.equal(fx.strategy.records().length, 1, 'one merge is quarantined');
    assert.ok(refusedMem.every((s) => held.includes(s.id)), 'the one that holds the refused summary');
    assert.equal(held.length, 3, 'with its group and no more');
    assert.ok(fx.strategy.chunkList().every((c) => c.compressed), 'every chunk is compressed');
    const free = fx.inOrder(1).filter((s) => !held.includes(s.id));
    assert.ok(free.filter((s) => !s.mergedInto).length < 3, `every other full group merged (${free.filter((s) => !s.mergedInto).length} left)`);

    const refused = fx.state.refused;
    for (let i = 0; i < 30; i++) {
      fx.add(1);
      if (i % 3 === 2) { await quietly(() => fx.manager.compile()); await fx.ticks(6); }
    }
    assert.equal(fx.state.refused, refused, 'history that arrives later is refused nothing');
    const { result: compiled } = await quietly(() => fx.manager.compile({ maxTokens: 1500, reserveForResponse: 100 }));
    for (const summary of refusedMem) assert.ok(JSON.stringify(compiled.messages).includes(first(summary)), "the refused summary is still in the agent's context");
    await fx.close();
  });
});

describe('a group refused alone is tried again', () => {
  const REFUSE_MERGES = (request: Sent): boolean => request.kind === 'merge';
  const retries = (fx: Fixture): string[][] => fx.strategy.queue.filter((m) => m.refusedRun !== undefined).map((m) => m.sourceIds);
  const merges = (fx: Fixture): number => fx.sent.filter((request) => request.kind === 'merge').length;
  const idsOf = (group: SummaryEntry[]): string[] => group.map((s) => s.id);
  const storm = async (name: string, groups = 3, config: Record<string, unknown> = {}, refuse = REFUSE_MERGES) => {
    const fx = await Fixture.grown(name, config, Autobiographical, 60);
    const l1s = fx.inOrder(1);
    assert.ok(l1s.length >= 14, `premise: enough L1s (${l1s.length})`);
    fx.state.refuse = refuse;
    const refused = Array.from({ length: groups }, (_, i) => l1s.slice(2 * i, 2 * i + 2));
    for (const group of refused) {
      fx.strategy.queueMerge(2, idsOf(group));
      for (let i = 0; i < 10 && fx.strategy.queue.length > 0; i++) await fx.ticks(1);
    }
    assert.deepEqual(fx.strategy.records().map((r) => [r.sourceIds, r.refusedAlone]), refused.map((group) => [idsOf(group), true]), 'premise: each group is marked');
    assert.deepEqual(fx.strategy.queue, []);
    let at = 2 * groups;
    const land = async (ticks = 1): Promise<void> => {
      fx.strategy.queueMerge(2, idsOf(l1s.slice(at, at += 2)));
      await fx.ticks(ticks);
    };
    return { fx, l1s, refused, land };
  };
  const again = async (fx: Fixture, config: Record<string, unknown> = {}): Promise<Fixture> => {
    await fx.close();
    const next = await Fixture.open(fx.path, config);
    next.added = fx.added;
    return next;
  };

  it('refusals that stop: the next merge that lands brings back every group, one merge at a time', async () => {
    const { fx, refused, land } = await storm('storm');
    await fx.ticks(5);
    assert.equal(merges(fx), 6, 'nothing is tried again while nothing has changed or landed');
    fx.state.refuse = () => false;
    await land();
    for (const group of refused) {
      assert.deepEqual(retries(fx), [idsOf(group)], 'one group waits, the oldest left');
      assert.ok(fx.strategy.requestLeavesOut().includes(group[0]!.id), 'and stays out of requests until it lands');
      for (let i = 0; i < 3 && retries(fx)[0]?.[0] === group[0]!.id; i++) await fx.ticks(1);
    }
    assert.deepEqual([fx.strategy.records(), fx.strategy.queue, fx.strategy.requestLeavesOut()], [[], [], []]);
    assert.deepEqual([fx.state.refused, fx.inOrder(2).length], [6, 4]);
    await fx.close();
  });

  it('another compression model tries the groups again before anything else lands there', async () => {
    const { fx } = await storm('storm-model');
    fx.state.refuse = () => false;
    fx.strategy.set({ compressionModel: 'another-model' });
    await fx.ticks(3);
    assert.deepEqual([fx.strategy.records(), fx.strategy.requestLeavesOut()], [[], []]);
    assert.deepEqual(fx.sent.slice(-3).map((request) => request.model), ['another-model', 'another-model', 'another-model']);
    await fx.close();
  });

  const TOOL = (description: string) => [{ name: 'probe', description, inputSchema: { type: 'object' as const, properties: {} } }];
  const MERGE_TEMPLATE = (word: string) => ({ compressionInstructions: { templates: { merge: `You have just reviewed these memories. ${word} Merge them.` } } });
  for (const [where, put] of [
    ['the system prompt', (fx: Fixture, word: string) => fx.manager.setSystemPrompt(`You are Claude. ${word}`)],
    ['a tool description', (fx: Fixture, word: string) => fx.manager.setToolDefinitions(TOOL(word))],
    ['a custom merge template', (fx: Fixture, word: string) => fx.strategy.set(MERGE_TEMPLATE(word))],
  ] as const) {
    it(`a trigger in ${where} marks every group, and its removal brings them all back`, async () => {
      const fx = await Fixture.grown(`wide-${where.replace(/\W+/g, '-')}`, {}, Autobiographical, 40);
      const l1s = fx.inOrder(1);
      put(fx, 'zz-trigger');
      fx.state.refuse = (request) => request.kind === 'merge' && (request.wide + request.text).includes('zz-trigger');
      const groups = [l1s.slice(0, 2), l1s.slice(2, 4), l1s.slice(4, 6)];
      for (const group of groups) {
        fx.strategy.queueMerge(2, idsOf(group));
        await fx.ticks(3);
      }
      assert.equal(fx.strategy.requestLeavesOut().length, 6, 'premise: every group is left out');
      put(fx, 'harmless');
      const refused = fx.state.refused;
      await fx.ticks(3);
      assert.deepEqual([fx.strategy.records(), fx.strategy.requestLeavesOut()], [[], []]);
      assert.deepEqual(fx.inOrder(2).map((s) => s.sourceIds), groups.map(idsOf));
      assert.equal(fx.state.refused, refused);
      await fx.close();
    });
  }

  class Reworded extends (Autobiographical as unknown as new (config: never) => AutobiographicalStrategy) {
    wording = 'zz-trigger';
    asked = 0;
    protected getSourceMergeInstruction(): string { this.asked++; return `You have just reviewed these memories. ${this.wording} Merge them.`; }
  }
  const reworded = (fx: Fixture): Reworded => fx.strategy as unknown as Reworded;

  it('a release that rewords the instruction a try sends brings the marked groups back: at once before their first try, at the next landing after it', async () => {
    const fx = await Fixture.grown('reworded', {}, Reworded as never, 60);
    const l1s = fx.inOrder(1);
    const trigger = (request: Sent): boolean => request.kind === 'merge' && request.text.includes('zz-trigger');
    const groups = [l1s.slice(0, 2), l1s.slice(4, 6), l1s.slice(6, 8)];
    for (const [i, group] of groups.entries()) {
      fx.state.refuse = REFUSE_MERGES;
      fx.strategy.queueMerge(2, idsOf(group));
      await fx.ticks(3);
      if (i > 0) continue;
      fx.state.refuse = trigger;
      fx.strategy.queueMerge(2, idsOf(l1s.slice(2, 4)));
      await fx.ticks(2);
    }
    assert.deepEqual(fx.strategy.records().map((r) => (r.triedAlone as Array<{ tries: number }>)[0]!.tries), [1, 0, 0], 'premise: one had its first try');
    await fx.close();
    const next = await Fixture.open(fx.path, {}, Reworded as never);
    next.state.refuse = trigger;
    await next.ticks(3);
    assert.equal(next.sent.length, 0, 'the same wording changes nothing');
    reworded(next).wording = 'Harmless.';
    for (let i = 0; i < 6; i++) await next.ticks(1);
    assert.deepEqual([next.strategy.records(), next.state.refused, next.inOrder(2).length], [[], 0, 4]);
    await next.close();
  });

  it('a damaged record that lists no summaries gets no try and stops no tick', async () => {
    const { fx } = await unchanged('empty', () => () => false);
    fx.strategy.persistQuarantine(fx.strategy.records().map((record) => ({ ...record, sourceIds: [], triedAlone: asksOf(fx).map((ask) => ({ ...ask, tries: 0 })) })));
    const calls = fx.sent.length;
    await fx.ticks(2);
    assert.equal(fx.sent.length, calls);
    await fx.close();
  });

  it('a tick renders no instruction for a group whose next try waits for a landing', async () => {
    const fx = await Fixture.grown('rendered', {}, Reworded as never, 60);
    const l1s = fx.inOrder(1);
    fx.state.refuse = REFUSE_MERGES;
    fx.strategy.queueMerge(2, idsOf(l1s.slice(0, 2)));
    await fx.ticks(3);
    let from = reworded(fx).asked;
    await fx.ticks(4);
    assert.equal(reworded(fx).asked - from, 4, 'once a tick before the first try');
    fx.manager.setSystemPrompt('another prompt');
    await fx.ticks(2);
    assert.equal((fx.strategy.records()[0]!.triedAlone as Array<{ tries: number }>)[0]!.tries, 1, 'premise: tried');
    from = reworded(fx).asked;
    await fx.ticks(4);
    assert.equal(reworded(fx).asked, from);
    await fx.close();
  });

  it('a group that is what the model refuses costs one call once a merge has landed, and none for later ones, after a reopen too', async () => {
    const hostile = (request: Sent): boolean => request.kind === 'merge' && /memory-of-0\.|raw-0 /.test(request.text);
    const { fx, refused, land } = await storm('real', 1, {}, hostile);
    await land();
    assert.deepEqual(retries(fx), [idsOf(refused[0]!)]);
    await fx.ticks(1);
    assert.equal(fx.state.refused, 3, 'refused once more');
    const [record] = fx.strategy.records();
    assert.deepEqual([record!.refusedAlone, retries(fx), fx.strategy.requestLeavesOut().sort()], [true, [], idsOf(refused[0]!).sort()], 'the mark stands');
    for (let i = 0; i < 3; i++) await land(2);
    assert.equal(fx.state.refused, 3);
    const next = await again(fx);
    next.state.refuse = hostile;
    next.strategy.queueMerge(2, idsOf(next.inOrder(1).filter((s) => !s.mergedInto && !refused[0]!.some((r) => r.id === s.id)).slice(0, 2)));
    await next.ticks(3);
    assert.deepEqual([next.inOrder(2).length, next.state.refused], [5, 0]);
    await next.close();
  });

  const unchanged = async (name: string, refuse: (group: SummaryEntry[]) => (request: Sent) => boolean, by: 'landing' | 'change' = 'landing') => {
    const { fx, refused: [group], land } = await storm(name, 1);
    if (by === 'landing') {
      fx.state.refuse = () => false;
      await land();
    } else fx.manager.setSystemPrompt('another prompt');
    fx.state.refuse = REFUSE_MERGES;
    await fx.ticks(1);
    assert.deepEqual(asksOf(fx).map(({ tries, landed }) => [tries, landed]), [[1, by === 'landing' ? true : undefined]], `premise: the try after the first ${by} was refused`);
    fx.state.refuse = refuse(group!);
    return { fx, group: group! };
  };
  const asksOf = (fx: Fixture) => (fx.strategy.records()[0]?.triedAlone ?? []) as Array<{ model: string; tries: number; landed?: boolean; at?: number }>;
  const landNext = async (fx: Fixture, group: SummaryEntry[]): Promise<void> => {
    const free = (): SummaryEntry[] => fx.inOrder(1).filter((s) => !s.mergedInto && !s.parentId && !group.some((g) => g.id === s.id)).slice(0, 5);
    if (free().length < 5) await fx.grow(24);
    const before = fx.inOrder(2).length;
    fx.strategy.queueMerge(2, idsOf(free()));
    await fx.ticks(1);
    assert.equal(fx.inOrder(2).length, before + 1, 'premise: a merge landed');
  };

  it('with nothing changed, a healthy group whose first try was refused merges once 50 more summaries were written, after a reopen and beside another instance too', async () => {
    for (const how of ['same', 'reopened', 'beside'] as const) {
      const { fx, group } = await unchanged(`later-${how}`, () => () => false);
      const { at } = asksOf(fx)[0]!;
      const next = how === 'reopened' ? await again(fx) : how === 'beside' ? await Fixture.beside(fx) : fx;
      const [writer, other] = how === 'beside' ? [next, fx] : [next, next];
      while (retries(writer).length === 0) {
        const written = writer.strategy.all.length;
        assert.ok(written - at! < 60, `no try after ${written - at!} summaries`);
        await landNext(writer, group);
        if (retries(writer).length > 0) assert.ok(writer.strategy.all.length - at! >= 50, `a try after only ${writer.strategy.all.length - at!}`);
      }
      (other.strategy as unknown as { reconcileMergeQueue(): void }).reconcileMergeQueue();
      await other.ticks(1);
      assert.equal(merges(other) > 0 && other.sent.at(-1)!.text.includes(first(group[0]!)), true, `${how}: the try was sent`);
      assert.deepEqual([other.strategy.records(), other.strategy.requestLeavesOut()], [[], []], how);
      if (other !== writer) await other.manager.close();
      await writer.close();
    }
  });

  it('with nothing changed, a group the model refuses every time gets its second try 50 summaries after the first, its third 400 after that, and no fourth', async () => {
    const { fx, group } = await unchanged('three', refusing);
    const first3 = asksOf(fx)[0]!.at!;
    const tried: number[] = [];
    const counter = fx.strategy as unknown as { summaryIdCounter: number };
    for (let i = 0; i < 14; i++) {
      const before = asksOf(fx)[0]!.tries;
      await landNext(fx, group);
      await fx.ticks(1);
      const now = asksOf(fx)[0]!;
      if (now.tries > before) tried.push(now.at!);
      if (now.tries === 2 && tried.length === 1 && counter.summaryIdCounter < tried[0]! + 390) counter.summaryIdCounter = tried[0]! + 390;
      if (now.tries === 3) counter.summaryIdCounter += 1000;
    }
    assert.equal(tried.length, 2);
    assert.ok(tried[0]! - first3 >= 50 && tried[0]! - first3 < 60, `second after ${tried[0]! - first3}`);
    assert.ok(tried[1]! - tried[0]! >= 400 && tried[1]! - tried[0]! < 410, `third after ${tried[1]! - tried[0]!}`);
    assert.equal(asksOf(fx)[0]!.tries, 3);
    await fx.close();
  });

  it('after a try that a change brought and the model refused, the next waits for 50 more summaries too, or for another change', async () => {
    for (const changed of [false, true]) {
      const { fx, group } = await unchanged(`by-change-${changed}`, () => () => false, 'change');
      const { at } = asksOf(fx)[0]!;
      await landNext(fx, group);
      assert.deepEqual([retries(fx), asksOf(fx)[0]!.tries], [[], 1], 'the first landing after it brings none');
      if (changed) {
        fx.manager.setSystemPrompt('a third prompt');
        await fx.ticks(2);
        assert.deepEqual([retries(fx), asksOf(fx)[0]!.tries], [[], 1], 'nor does a change alone');
        await landNext(fx, group);
        assert.ok(fx.strategy.all.length - at! < 50, 'premise: the wait is not over');
      } else {
        while (retries(fx).length === 0) {
          const written = fx.strategy.all.length;
          assert.ok(written - at! < 60, `no try after ${written - at!} summaries`);
          await landNext(fx, group);
        }
        assert.ok(fx.strategy.all.length - at! >= 50, `a try after only ${fx.strategy.all.length - at!}`);
      }
      assert.deepEqual(retries(fx), [idsOf(group)]);
      await fx.ticks(1);
      assert.deepEqual(fx.strategy.records(), []);
      await fx.close();
    }
  });

  for (const by of ['landing', 'change'] as const) it(`a record main wrote after a try that a ${by} brought, whose hash covers other text and which has no count, gets its next try at the next landing`, async () => {
    const { fx, group } = await unchanged(`older-${by}`, () => () => false, by);
    fx.strategy.persistQuarantine(fx.strategy.records().map((record) => ({ ...record, triedAlone: asksOf(fx).map(({ at: _at, ...ask }) => ({ ...ask, parts: 'hashed otherwise' })) })));
    await fx.ticks(3);
    assert.deepEqual([retries(fx), fx.strategy.records().length], [[], 1], 'not before');
    await landNext(fx, group);
    assert.deepEqual(retries(fx), [idsOf(group)]);
    await fx.ticks(1);
    assert.deepEqual(fx.strategy.records(), []);
    await fx.close();
  });

  it('many groups the model refuses: each merge that lands tries one of them, each group once', async () => {
    const { fx, refused, land } = await storm('many', 4);
    const before = fx.state.refused;
    const alone = (request: Sent): boolean => refused.some((group) => request.text.includes(first(group[0]!)));
    fx.state.refuse = (request) => request.kind === 'merge' && alone(request);
    for (let i = 1; i <= 3; i++) {
      await land(3);
      assert.equal(fx.state.refused - before, i, 'one more refused call for one more merge landed');
    }
    assert.equal(fx.inOrder(2).length, 3);
    await fx.close();
  });

  const triesOf = (fx: Fixture, group: SummaryEntry[], from: number, model?: string): number =>
    fx.sent.slice(from).filter((request) => request.kind === 'merge' && request.text.includes(first(group[0]!)) && (model === undefined || request.model === model)).length;
  const refusing = (...groups: SummaryEntry[][]) => (request: Sent): boolean => request.kind === 'merge' && groups.some((group) => request.text.includes(first(group[0]!)));

  it('a reworded prompt brings back the healthy groups marked behind one that is really refused, with no other merge landing first', async () => {
    const { fx, l1s, refused: [hostile] } = await storm('behind', 1);
    const from = fx.sent.length;
    fx.state.refuse = (request) => request.kind === 'merge' && (request.wide.includes('zz-trigger') || refusing(hostile!)(request));
    fx.manager.setSystemPrompt('zz-trigger');
    const healthy = [l1s.slice(2, 4), l1s.slice(4, 6)];
    for (const group of healthy) {
      fx.strategy.queueMerge(2, idsOf(group));
      await fx.ticks(4);
    }
    assert.equal(fx.strategy.records().length, 3, 'premise: the healthy groups are marked behind the refused one');
    fx.manager.setSystemPrompt('reworded');
    await fx.ticks(6);
    assert.deepEqual(fx.inOrder(2).map((s) => s.sourceIds), healthy.map(idsOf));
    assert.deepEqual(fx.strategy.records().map((r) => r.sourceIds), [idsOf(hostile!)]);
    assert.ok(triesOf(fx, hostile!, from) <= 3);
    await fx.close();
  });

  it('six changes of prompt, model and tools: a healthy group merges behind one that is really refused', async () => {
    const { fx, refused: [hostile, healthy] } = await storm('six-changes', 2);
    fx.state.refuse = refusing(hostile!);
    const from = fx.sent.length;
    const changes = [
      () => fx.manager.setSystemPrompt('another prompt'),
      ...['model-b', 'same-model', 'model-b'].map((compressionModel) => () => fx.strategy.set({ compressionModel })),
      ...['one', 'two'].map((word) => () => fx.manager.setToolDefinitions(TOOL(word))),
    ];
    for (const [i, change] of changes.entries()) {
      change();
      await fx.ticks(3);
      if (i === 0) assert.deepEqual([fx.inOrder(2).map((s) => s.sourceIds), triesOf(fx, healthy!, from)], [[idsOf(healthy!)], 1], 'at the first change');
    }
    assert.deepEqual(['same-model', 'model-b'].map((model) => triesOf(fx, hostile!, from, model)), [1, 1]);
    await fx.close();
  });

  it('after a landing the group tried least goes first, the oldest among equals, whatever the clock says', async () => {
    const now = Date.now;
    let clock = now();
    Date.now = () => (clock -= 60_000);
    try {
      const { fx, refused: [oldest, second, third], land } = await storm('least-first', 3);
      fx.state.refuse = refusing(oldest!, second!, third!);
      const order: string[] = [];
      for (let i = 0; i < 4; i++) {
        fx.manager.setToolDefinitions(TOOL(`version ${i}`));
        if (i === 0) {
          await fx.ticks(3);
          fx.manager.setToolDefinitions(TOOL('changed again before the first landing'));
        }
        const from = fx.sent.length;
        await land(2);
        order.push([oldest, second, third].map((group) => triesOf(fx, group!, from)).join(''));
      }
      assert.deepEqual(order, ['100', '010', '001', '100']);
      await fx.close();
    } finally { Date.now = now; }
  });

  it('a change tries each marked group once, one at a time, and a model already tried makes no more', async () => {
    const { fx } = await storm('once-per-change', 4);
    const before = merges(fx);
    fx.manager.setSystemPrompt('another prompt');
    for (let i = 1; i <= 4; i++) {
      await fx.ticks(1);
      assert.deepEqual([merges(fx) - before, fx.strategy.queue], [i, []]);
    }
    await fx.ticks(4);
    assert.equal(merges(fx) - before, 4);
    for (let i = 0; i < 12; i++) { fx.strategy.set({ compressionModel: i % 2 ? 'same-model' : 'another-model' }); await fx.ticks(4); }
    assert.equal(merges(fx) - before, 8, 'going back and forth tries each once on the other model');
    await fx.close();
  });

  it('records marked before tries were counted are tried at once, one after the other', async () => {
    const { fx } = await storm('uncounted', 4);
    fx.strategy.persistQuarantine(fx.strategy.records().map(({ triedAlone: _asks, ...record }) => record));
    fx.state.refuse = () => false;
    const before = merges(fx);
    await fx.ticks(4);
    assert.deepEqual([merges(fx) - before, fx.strategy.records()], [4, []]);
    await fx.close();
  });

  it('however often the tools, the prompt and the model change, a group gets three tries on a model, one of them before a merge has landed', async () => {
    const { fx, refused } = await storm('bound', 3);
    await fx.grow(100);
    const from = fx.sent.length;
    let version = 0;
    const change = (modelFor = 1): void => {
      version++;
      fx.manager.setToolDefinitions(TOOL(`version ${version}`));
      if (version % 3 === 0) fx.manager.setSystemPrompt(`prompt ${version}`);
      fx.strategy.set({ compressionModel: Math.floor(version / modelFor) % 2 ? 'model-b' : 'same-model' });
    };
    const counts = (): number[][] => refused.map((group) => ['same-model', 'model-b'].map((model) => triesOf(fx, group, from, model)));
    for (let i = 0; i < 24; i++) { change(); await fx.ticks(1); }
    assert.deepEqual(counts(), [[1, 1], [1, 1], [1, 1]], 'before any merge landed');
    fx.state.refuse = refusing(...refused);
    const others = fx.inOrder(1).slice(6);
    const landings = Math.floor(others.length / 2);
    assert.ok(landings >= 16, `premise: more merges to land than tries are left (${landings})`);
    for (let i = 0; i < landings; i++) {
      change(4);
      fx.strategy.queueMerge(2, idsOf(others.slice(2 * i, 2 * i + 2)));
      await fx.ticks(2);
    }
    assert.equal(fx.inOrder(2).length, landings, 'premise: they landed');
    assert.deepEqual(counts(), [[3, 3], [3, 3], [3, 3]]);
    for (let i = 0; i < 12; i++) { change(); await fx.ticks(1); }
    assert.deepEqual(counts(), [[3, 3], [3, 3], [3, 3]], 'and none after');
    fx.state.refuse = refusing(refused[0]!);
    fx.strategy.set({ compressionModel: 'model-c' });
    await fx.ticks(4);
    assert.deepEqual(fx.strategy.records().map((r) => r.sourceIds), [idsOf(refused[0]!)], 'a third model brings back the healthy ones');
    await fx.close();
  });

  it('tools that change at every call through a spell of refusals: once it ends and a merge lands, every healthy group is back', async () => {
    const { fx, refused, land } = await storm('churn', 3);
    let version = 0;
    const change = (): void => fx.manager.setToolDefinitions(TOOL(`version ${++version}`));
    for (let i = 0; i < 12; i++) { change(); await fx.ticks(1); }
    assert.equal(fx.state.refused, 6 + 3, 'one try each for the changes');
    fx.state.refuse = refusing(refused[0]!);
    await land();
    for (let i = 0; i < 4; i++) { change(); await fx.ticks(1); }
    assert.equal(fx.inOrder(2).length, 1, 'the refused one went first');
    await land();
    for (let i = 0; i < 4; i++) { change(); await fx.ticks(1); }
    assert.deepEqual(fx.strategy.records().map((r) => r.sourceIds), [idsOf(refused[0]!)]);
    await fx.close();
  });

  it('a try queued for one model and sent to another counts for the one that was asked', async () => {
    const { fx, refused: [group] } = await storm('other-model', 1);
    const from = fx.sent.length;
    fx.strategy.set({ compressionModel: 'model-b' });
    fx.state.respond = (request) => request.model === 'model-b' ? failure({ type: 'overloaded', httpStatus: 529, retryable: true }) : undefined;
    await quietly(() => assert.rejects(fx.strategy.tick(fx.ctx)));
    fx.state.respond = () => undefined;
    fx.strategy.set({ compressionModel: 'model-c' });
    const next = await again(fx, { compressionModel: 'model-c' });
    next.state.refuse = REFUSE_MERGES;
    await next.ticks(1);
    const asked = next.strategy.records()[0]!.triedAlone as Array<{ model: string; tries: number }>;
    assert.deepEqual(asked.map(({ model, tries }) => [model, tries]), [['same-model', 0], ['model-c', 1]]);
    next.state.refuse = () => false;
    next.strategy.set({ compressionModel: 'model-b' });
    await next.ticks(1);
    assert.deepEqual([next.strategy.records(), triesOf(fx, group!, from, 'model-b')], [[], 1]);
    await next.close();
  });

  it('a try that waits is dropped unsent where the model it would now go to has had its tries, and one cut off before that is counted', async () => {
    for (const cutOff of [false, true]) {
      const { fx, refused: [group] } = await storm(`spent-${cutOff}`, 1, { mergeAttemptLimit: 3 });
      fx.strategy.set({ compressionModel: 'model-b' });
      await fx.ticks(2);
      fx.strategy.set({ compressionModel: 'model-c' });
      fx.state.respond = (request) => request.kind !== 'merge' ? undefined
        : cutOff ? answer('max_tokens', [{ type: 'text', text: 'half a' }]) : failure({ type: 'overloaded', httpStatus: 529, retryable: true });
      await quietly(() => fx.strategy.tick(fx.ctx).catch(() => undefined));
      assert.deepEqual(retries(fx), [idsOf(group!)], 'premise: the try waits');
      fx.state.respond = () => undefined;
      const from = fx.sent.length;
      const next = await again(fx, { mergeAttemptLimit: 3, compressionModel: 'model-b' });
      next.state.refuse = REFUSE_MERGES;
      await next.ticks(3);
      assert.deepEqual([merges(next), triesOf(fx, group!, from), next.strategy.queue], [0, 0, []]);
      next.strategy.set({ compressionModel: 'model-c' });
      await next.ticks(3);
      assert.equal(merges(next), cutOff ? 0 : 1);
      await next.close();
    }
  });

  it('a tick reads no message for a marked group with no try due, or once it saw that none can be tried', async () => {
    const { fx, refused: [group] } = await storm('idle', 1);
    const strategy = fx.strategy as unknown as { mergePositionIndex(): Map<string, number> };
    const index = strategy.mergePositionIndex.bind(strategy);
    let built = 0;
    strategy.mergePositionIndex = () => { built++; return index(); };
    await fx.ticks(5);
    assert.equal(built, 0, 'nothing is due');
    fx.strategy.set({ mergeHoldSummaryIds: [group![0]!.id] });
    fx.manager.setSystemPrompt('another prompt');
    await fx.ticks(5);
    assert.equal(built, 1, 'due, but held by an operator');
    fx.strategy.set({ mergeHoldSummaryIds: [] });
    fx.state.refuse = () => false;
    fx.manager.setSystemPrompt('a third prompt');
    await fx.ticks(1);
    assert.deepEqual(fx.strategy.records(), [], 'the next change looks again');
    await fx.close();
  });

  it('choosing among many groups checks each record once, and passes over the ones an operator or another record holds too', async () => {
    const { fx, refused } = await storm('choose', 6);
    fx.state.refuse = () => false;
    const strategy = fx.strategy as unknown as { mergeRecordHolds(...args: unknown[]): boolean };
    const holds = strategy.mergeRecordHolds.bind(strategy);
    let checked = 0;
    strategy.mergeRecordHolds = (...args) => { checked++; return holds(...args); };
    const [record] = fx.strategy.records();
    const across = [refused[1]![1]!.id, refused[2]![0]!.id];
    fx.strategy.persistQuarantine([...fx.strategy.records(), { ...record!, key: 'across', sourceIds: across, refusedAlone: false }]);
    fx.strategy.set({ mergeHoldSummaryIds: [refused[0]![1]!.id] });
    const queue = (): void => {
      checked = 0;
      (fx.strategy as unknown as { queueRefusedRetry(ctx: unknown, landed: boolean): void }).queueRefusedRetry(fx.ctx, true);
    };
    queue();
    assert.deepEqual([retries(fx), checked], [[idsOf(refused[3]!)], 7]);
    await fx.close();
  });

  it('a try that meets an overload waits its turn again, with its group still left out', async () => {
    const { fx, refused, land } = await storm('overload', 1);
    fx.state.refuse = () => false;
    await land();
    fx.state.respond = (request) => request.kind === 'merge' ? failure({ type: 'overloaded', httpStatus: 529, retryable: true }) : undefined;
    await quietly(() => assert.rejects(fx.strategy.tick(fx.ctx)));
    assert.deepEqual([retries(fx), fx.strategy.requestLeavesOut().sort()], [[idsOf(refused[0]!)], idsOf(refused[0]!).sort()]);
    const next = await again(fx);
    assert.deepEqual(retries(next), [idsOf(refused[0]!)], 'after a reopen too');
    await next.ticks(1);
    assert.deepEqual([next.strategy.records(), next.inOrder(2).length], [[], 2]);
    await next.close();
  });

  it('a try cut off on each of its attempts leaves the mark as it was, and is not made again for the same requests', async () => {
    const { fx, refused, land } = await storm('cut-off', 1);
    fx.state.refuse = () => false;
    await land();
    fx.state.respond = (request) => request.kind === 'merge' && request.text.includes(first(refused[0]![0]!)) ? answer('max_tokens', [{ type: 'text', text: 'half a' }]) : undefined;
    const before = merges(fx);
    await fx.ticks(4);
    assert.equal(merges(fx) - before, 2, 'mergeAttemptLimit attempts');
    assert.deepEqual([retries(fx), fx.strategy.requestLeavesOut().sort()], [[], idsOf(refused[0]!).sort()]);
    await land(3);
    assert.equal(merges(fx) - before, 3, 'only the merge that landed');
    await fx.close();
  });

  for (const [what, refusal] of [['a safety error', () => failure({ type: 'safety', httpStatus: 400, retryable: false })], ["a provider's policy block", POLICY_BLOCK]] as const) {
    it(`${what} decides a try at once, and the fallback model is not asked`, async () => {
      const { fx, land } = await storm(`decided-${what.replace(/\W+/g, '-')}`, 1, { mergeAttemptLimit: 5 });
      fx.state.refuse = () => false;
      await land();
      fx.strategy.set({ compressionFallbackModel: 'other-model' });
      fx.state.respond = (request) => request.kind === 'merge' ? refusal() : undefined;
      const before = merges(fx);
      await fx.ticks(4);
      assert.deepEqual([merges(fx) - before, retries(fx), fx.strategy.records().map((r) => r.refusedAlone)], [1, [], [true]]);
      await fx.close();
    });
  }

  it('a group a policy block kept from the model is not sent to it again, but to another', async () => {
    const fx = await Fixture.grown('blocked', {}, Autobiographical, 40);
    const l1s = fx.inOrder(1);
    const left = [answer('refusal'), POLICY_BLOCK()];
    fx.state.respond = (request) => request.kind === 'merge' ? left.shift() : undefined;
    fx.strategy.queueMerge(2, idsOf(l1s.slice(0, 2)));
    await fx.ticks(2);
    assert.equal(fx.strategy.records()[0]!.refusedAlone, true, 'premise: marked');
    fx.strategy.queueMerge(2, idsOf(l1s.slice(2, 4)));
    fx.manager.setSystemPrompt('another prompt');
    await fx.ticks(3);
    assert.deepEqual([merges(fx), fx.strategy.records().length], [3, 1]);
    fx.strategy.set({ compressionModel: 'another-model' });
    await fx.ticks(1);
    assert.deepEqual([fx.sent.at(-1)!.model, fx.strategy.records()], ['another-model', []]);
    await fx.close();
  });

  it('a merge the fallback model wrote is no reason to ask the compression model again', async () => {
    const { fx, l1s, refused } = await storm('fallback', 1);
    fx.strategy.set({ compressionFallbackModel: 'other-model' });
    fx.state.refuse = (request) => request.kind === 'merge' && request.model === 'same-model';
    fx.strategy.queueMerge(2, idsOf(l1s.slice(2, 4)));
    await fx.ticks(5);
    assert.equal(fx.sent.at(-1)!.model, 'other-model', 'premise: the fallback model wrote it');
    assert.deepEqual([retries(fx), fx.strategy.records().map((r) => r.sourceIds)], [[], [idsOf(refused[0]!)]]);
    await fx.close();
  });

  it('the offline tooling reads a group whose try waits as the strategy does: as a merge to come, not a hole', async () => {
    const fx = await Fixture.grown('offline', {}, Autobiographical, 60);
    const l1s = fx.inOrder(1);
    await fx.refusedMerge(2, l1s.slice(1, 3));
    fx.strategy.queueMerge(2, idsOf(l1s.slice(3)));
    await fx.ticks(1);
    assert.deepEqual(retries(fx), [idsOf(l1s.slice(1, 3))], 'premise: a try waits');
    const offline = (mergeQueue: unknown[]): string[] => strandedInStore({
      summaries: fx.strategy.all, records: fx.strategy.chunkList().map((c) => ({ id: c.recordId!, sourceIds: c.messages.map((m) => m.id), compressed: c.compressed, summaryId: c.summaryId })),
      messages: fx.ctx.messageStore.getAll().map((m) => ({ id: m.id })), mergeQuarantine: fx.strategy.records(), mergeQueue,
    } as never, { mergeThreshold: 99 }).map((s) => s.id);
    const { result } = await quietly(() => fx.strategy.getStrandedSummaries());
    assert.deepEqual([offline(fx.strategy.queue), result.summaries], [[], []]);
    assert.deepEqual(offline([]), [l1s[0]!.id], 'control: with no try, the record makes the first summary a stray');
    await fx.close();
  });

  it('a clear drops the try that waits and queues the group with all its attempts', async () => {
    const { fx, refused, land } = await storm('clear', 1);
    fx.state.refuse = () => false;
    await land();
    assert.equal(retries(fx).length, 1, 'premise: a try waits');
    await quietly(() => fx.strategy.clearMergeQuarantine());
    assert.deepEqual(fx.strategy.queue.map((m) => [m.sourceIds, m.refusedRun]), [[idsOf(refused[0]!), undefined]]);
    await fx.close();
  });

  it("an operator's hold on one of the group keeps it from being tried, and nothing spins on it", async () => {
    const { fx, refused, land } = await storm('operator', 1);
    fx.strategy.set({ mergeHoldSummaryIds: [refused[0]![0]!.id], compressionModel: 'another-model' });
    fx.state.refuse = () => false;
    await fx.ticks(2);
    await land();
    assert.deepEqual(fx.strategy.queue, []);
    fx.strategy.set({ mergeHoldSummaryIds: [] });
    await land(2);
    assert.deepEqual(fx.strategy.records(), []);
    await fx.close();
  });

  it('of two instances on one store, one that missed how the try ended makes no call for it', async () => {
    for (const end of ['refused', 'cleared'] as const) {
      const { fx, refused, land } = await storm(`beside-${end}`, 1);
      const only = (request: Sent): boolean => request.kind === 'merge' && request.text.includes(first(refused[0]![0]!));
      fx.state.refuse = only;
      await land();
      const sibling = await Fixture.beside(fx);
      sibling.state.refuse = only;
      assert.equal(retries(sibling).length, 1, 'premise: both have the try');
      if (end === 'refused') await sibling.ticks(1);
      else await quietly(() => sibling.strategy.clearMergeQuarantine());
      const before = merges(fx);
      await fx.ticks(1);
      if (end === 'refused') assert.deepEqual([merges(sibling), merges(fx) - before, fx.strategy.queue], [1, 0, []]);
      else assert.ok(!fx.sent.at(-1)!.text.includes('Recall memory'), 'the cleared group starts over with its first attempt');
      await sibling.manager.close();
      await fx.close();
    }
  });

  it('the log says when a group starts being left out, and when a try leaves it so', async () => {
    const log = join(dir, 'marks.jsonl');
    const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = log;
    try {
      const { fx, refused, land } = await storm('marks', 1);
      const [record] = fx.strategy.records();
      const { refusedAlone: _mark, triedAlone: _asks, ...unmarked } = record!;
      fx.strategy.persistQuarantine([unmarked]);
      const asks = record!.triedAlone as Array<{ model: string; parts: string }>;
      const mark = (): Promise<{ lines: string[] }> => quietly(() =>
        (fx.strategy as unknown as { markRefusedAlone(ids: string[], asks: unknown[]): void }).markRefusedAlone(idsOf(refused[0]!), asks));
      assert.match((await mark()).lines.join('\n'), /later compression requests leave them out/);
      assert.deepEqual((await mark()).lines, [], 'once');
      fx.state.refuse = (request) => request.kind === 'merge' && request.text.includes(first(refused[0]![0]!));
      await land();
      assert.match((await fx.ticks(1)).join('\n'), /later compression requests still leave them out/);
      await fx.close();
      const events = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { event?: string }).filter((entry) => entry.event === 'merge:refused-alone');
      assert.equal(events.length, 2);
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
    }
  });
});
