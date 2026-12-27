import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ContentBlock } from '@animalabs/membrane';
import { ContextManager } from '../src/index.js';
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
