/**
 * Real merge scheduling and cache receipts, with a stub for the summarizer.
 * Keep the cut fixed by the budget so the tests isolate marker placement.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnthropicXmlFormatter, NativeFormatter, computeCacheWireReceipt, type ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import { DEFAULT_KV_UNIFIED_WELFARE_POLICY } from '../src/adaptive/kv-unified-policy.js';

const text = (value: string): ContentBlock[] => [{ type: 'text', text: value }];
const memory = (id: string) => id + ' ' + 'memory '.repeat(680);
const budget = (maxTokens: number) => ({ maxTokens, reserveForResponse: 0 });

class Fixture extends AutobiographicalStrategy {
  seed(id: string, level: number, sourceIds: string[], first: string, last: string, parentId?: string) {
    this.pushSummary({
      id, level, sourceLevel: level - 1, sourceIds, sourceRange: { first, last },
      content: memory(id), tokens: 1600, created: 1, parentId,
    });
  }

  firstMerge() { return this.mergeQueue[0]?.sourceIds; }

  merged(ids: string[]) {
    return this.summaries.some(s => s.level === 2 && s.sourceIds.length === ids.length &&
      s.sourceIds.every((id, i) => id === ids[i]));
  }
}

// By default five L2s precede a run of L1s. Only the L1s can merge.
async function fixture(t: TestContext, {
  earlier = 5, trailing = 7, leadingL3 = false, editGap = false, xml = false, Strategy = Fixture,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kv-marker-reuse-'));
  const formatter = xml ? new AnthropicXmlFormatter() : new NativeFormatter();
  let manager!: ContextManager;
  let strategy!: Fixture;
  let gap: string;
  let calls = 0;
  let submissions = 0;
  t.after(async () => {
    try { await manager?.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  async function open() {
    strategy = new Strategy({
      compressionModel: 'mock', headWindowTokens: 0, recentWindowTokens: 600, targetChunkTokens: 6000,
      summaryTargetTokens: 800, mergeThreshold: 6, adaptiveResolution: true, foldingStrategy: 'kv-unified',
      autoTickOnNewMessage: false,
      kvUnified: {
        policy: {
          ...DEFAULT_KV_UNIFIED_WELFARE_POLICY, cacheLambda: 0, continuityLambda: 0,
          budgetUnderLambda: 0, budgetOverLambda: 0,
        },
        tokenBucketSize: 100, continuityBucketSize: 100, fidelityBucketSize: 100, labelCeiling: 100_000,
        adoptEpsilon: 0, treeifyNonContiguousSummaries: false, preserveGapBearingSummaries: false,
        pressureMergeMaxCandidates: 0,
      },
    });
    const membrane = {
      complete: async () => ({
        stopReason: 'end_turn', content: text(memory('merge' + ++calls)), usage: { inputTokens: 4000, outputTokens: 1600 },
      }),
    };
    manager = await ContextManager.open({ path: join(dir, 'store'), strategy, membrane: membrane as never });
  }

  const reopen = async () => { await manager.close(); await open(); };
  const add = (value: string) => manager.addMessage('user', text(value));
  const raw = (id: string) => add('event-' + id + ' ' + 'source '.repeat(1200));
  await open();
  function seedL2(id: string, parentId?: string) {
    const a = raw(id + 'a'), b = raw(id + 'b');
    strategy.seed(id + 'a', 1, [a], a, a, id);
    strategy.seed(id + 'b', 1, [b], b, b, id);
    strategy.seed(id, 2, [id + 'a', id + 'b'], a, b, parentId);
    return { first: a, last: b };
  }
  if (leadingL3) {
    const left = seedL2('left', 'L3-first');
    const right = seedL2('right', 'L3-first');
    strategy.seed('L3-first', 3, ['left', 'right'], left.first, right.last);
  }
  for (let i = 0; i < earlier; i++) seedL2('L2-' + i);
  for (let i = 0; i < trailing; i++) {
    if (editGap && i === 17) {
      gap = add('editable raw body ' + 'item '.repeat(500));
      manager.pinRange(gap, gap);
    }
    const leaf = raw(String(i));
    strategy.seed('L1-' + i, 1, [leaf], leaf, leaf);
  }
  const last = add('current turn');
  await reopen(); // The real open runs checkMergeThreshold on the seeded history.

  async function compile({ accept = true, system = 'v1' } = {}) {
    const floor = manager.previewContext(budget(1000))!.finalTokens;
    const result = await manager.compile(budget(floor + 35), undefined, { kvUnifiedImmutablePrefixHash: system });
    const wire = formatter.buildMessages(result.messages, {
      participantMode: 'multiuser', assistantParticipant: 'Claude',
      promptCaching: true, cacheMarkers: 'cm-owned', systemPrompt: system,
    });
    const receipt = computeCacheWireReceipt({ messages: wire.messages, system: wire.systemContent });
    const marks = result.messages.flatMap((message, i) => message.cacheBreakpoint ? [i] : []);
    assert.ok(marks.length > 0 && marks.length <= 4);
    assert.equal(receipt.markers.length, marks.length, 'one wire marker for each selected breakpoint');
    if (accept) {
      const submissionId = 's' + ++submissions;
      strategy.beginKvUnifiedSubmission({ submissionId, requestHash: receipt.requestHash, layoutHash: submissionId });
      strategy.reportKvUnifiedAccepted({ submissionId, acceptedAt: submissions, wireReceipt: receipt });
    }
    return { marks, prefixes: receipt.markers.map(m => m.prefixHash), messages: result.messages };
  }

  return {
    add, compile, reopen, last,
    editGap: () => manager.editMessage(gap, text('modified raw body ' + 'item '.repeat(500))),
    get manager() { return manager; }, get strategy() { return strategy; },
  };
}

for (const trailing of [6, 7, 8]) {
  test(`kv-unified protects the prefix before the planner merges a run of ${trailing} L1s`, async t => {
    const x = await fixture(t, { trailing });
    await x.compile();
    x.add('one more turn');
    const before = await x.compile();
    const ids = x.strategy.firstMerge()!;
    assert.deepEqual(ids, Array.from({ length: trailing === 7 ? 5 : 6 }, (_, i) => 'L1-' + i));
    // Five unchanged L2 question/answer pairs precede the actual group.
    assert.ok(before.marks.includes(9), 'mark the fifth L2 answer');
    for (let i = 0; i < 64 && !x.strategy.merged(ids); i++) await x.manager.tick();
    assert.ok(x.strategy.merged(ids));
    const after = await x.compile();
    const content = (m: typeof before.messages[number]) => [m.participant, m.content];
    assert.deepEqual(after.messages.slice(0, 10).map(content), before.messages.slice(0, 10).map(content));
    assert.notDeepEqual(after.messages[11]!.content, before.messages[11]!.content);
    assert.ok(after.marks.some(i => i >= 9 && i - 9 < 20), 'a new marker can reach the old prefix');
  });
}

test('a later L1 does not shift the marker into a queued group of L2s', async t => {
  const x = await fixture(t, { leadingL3: true, earlier: 6, trailing: 1 });
  const first = await x.compile();
  assert.deepEqual(x.strategy.firstMerge(), Array.from({ length: 6 }, (_, i) => 'L2-' + i));
  assert.ok(first.marks.includes(1), 'mark the L3 answer before the six L2s');
});

test('before a group queues, its boundary follows the newest same-level run', async t => {
  class Deferred extends Fixture {
    protected override enqueueMerge(): void {}
  }
  const x = await fixture(t, { Strategy: Deferred });
  const first = await x.compile();
  assert.equal(x.strategy.firstMerge(), undefined);
  assert.ok(first.marks.includes(9), 'the preceding L2, ahead of all seven L1s');
});

test('a short append keeps a fallback before an in-place edit', async t => {
  const x = await fixture(t, { earlier: 0, trailing: 24, editGap: true });
  await x.compile();
  x.add('one more turn');
  const before = await x.compile();
  x.editGap();
  const after = await x.compile();
  const changed = before.messages.findIndex((m, i) => JSON.stringify(m.content) !== JSON.stringify(after.messages[i]?.content));
  assert.equal(changed, 34, 'the raw message follows 17 pairs');
  assert.ok(before.marks.some(i => i < changed && after.marks.includes(i)));
});

test('XML keeps its first block when another recall moves the estimated merge boundary', async t => {
  const x = await fixture(t, { earlier: 0, trailing: 12, xml: true });
  const before = await x.compile();
  const id = x.add('new source ' + 'source '.repeat(1200));
  x.strategy.seed('L1-12', 1, [id], id, id);
  x.add('next question');
  const after = await x.compile();
  assert.ok(after.messages.some(m => JSON.stringify(m.content).includes('L1-12')), 'the new recall is rendered');
  assert.equal(after.prefixes[0], before.prefixes[0]);
});

test('XML retains the recall prefixes across a short append and the prior end across a long one', async t => {
  const x = await fixture(t, { xml: true });
  const first = await x.compile();
  x.add('one more turn');
  const short = await x.compile();
  assert.deepEqual(short.prefixes.slice(0, 2), first.prefixes.slice(0, 2));
  for (let i = 0; i < 36; i++) x.add('new ' + i);
  const long = await x.compile();
  assert.ok(long.prefixes.includes(short.prefixes.at(-1)!), 'no earlier XML text split moved');
});

for (const mode of ['a restart', 'an unsent compile']) {
  test(`a long append marks the accepted endpoint after ${mode}`, async t => {
    const x = await fixture(t);
    const accepted = await x.compile();
    if (mode === 'a restart') await x.reopen();
    else {
      for (let i = 0; i < 24; i++) x.add('unsubmitted ' + i);
      await x.compile({ accept: false });
    }
    for (let i = 0; i < 36; i++) x.add('new ' + i);
    const next = await x.compile();
    assert.ok(next.marks.includes(accepted.marks.at(-1)!));
  });
}

for (const count of [19, 20]) {
  test(`one message with ${count} text blocks uses the previous endpoint only outside lookback`, async t => {
    const x = await fixture(t);
    const accepted = await x.compile();
    x.manager.addMessage('user', Array.from({ length: count }, (_, i) => ({ type: 'text', text: 'part ' + i })));
    const next = await x.compile();
    assert.equal(next.messages.at(-1)!.content.length, count);
    assert.equal(next.marks.includes(accepted.marks.at(-1)!), count === 20);
  });
}

test('parallel tool calls and their results each occupy a single lookback position', async t => {
  const x = await fixture(t);
  const accepted = await x.compile();
  const ids = Array.from({ length: 12 }, (_, i) => 'call' + i);
  x.manager.addMessage('Claude', ids.map(id => ({ type: 'tool_use', id, name: 'lookup', input: {} })));
  x.manager.addMessage('user', ids.map(toolUseId => ({ type: 'tool_result', toolUseId, content: 'ok' })));
  const next = await x.compile();
  assert.equal(next.messages.at(-1)!.content.length, ids.length);
  assert.ok(!next.marks.includes(accepted.marks.at(-1)!));
});

for (const change of ['last message', 'system prompt']) {
  test(`a long append skips an invalidated endpoint after a change to the ${change}`, async t => {
    const x = await fixture(t);
    const accepted = await x.compile();
    if (change === 'last message') x.manager.editMessage(x.last, text('edited turn'));
    for (let i = 0; i < 36; i++) x.add('new ' + i);
    const next = await x.compile({ system: change === 'system prompt' ? 'v2' : 'v1' });
    assert.ok(!next.marks.includes(accepted.marks.at(-1)!));
  });
}
