import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { MockAdapter, OpenAIResponsesFormatter, type ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager, type CompileResult, type ContextEntry } from '../src/index.js';
import type { RenderStats } from '../src/types/index.js';
import { MessageStore } from '../src/message-store.js';
import { inStore, KNOWN_FAILURES, pdf, say } from './_harness/sweep-known-failures.js';
import type { WatchedCall, WatchedTurn } from './_harness/strategy-runner.js';
import { commandFor, DRAIN_STEPS, generateStore, MODES, runStore, sweepSeed, type SweepOp, type SweepStore } from './_harness/sweep.js';
import { responsesBody } from './_harness/sweep-prices.js';
import { STUB, SUMMARIZER_LIMIT } from './_harness/sweep-view.js';

const SEEDS = [10, 13, 17, 19, 32];

const modelOf = (call: WatchedCall): unknown => (call.request as { model?: unknown }).model;

function switchesWithChunksWaiting(turns: readonly WatchedTurn[]): boolean {
  const at = turns.findIndex((turn) => turn.compressionsThisTurn.some((call) => modelOf(call) === 'other-summarizer'));
  return at > 0 && turns[at - 1]!.snapshot.chunks.some((chunk) => !chunk.compressed);
}

describe('invariant sweep over generated stores', () => {
  for (const mode of MODES.keys()) {
    it(`${mode}: later chunks compress, and requests keep calls and results together and cost their price`, async () => {
      let compiled = 0;
      let refused = 0;
      let compressed = 0;
      let switched = false;
      for (const seed of SEEDS) {
        const { store, turns, failure } = await sweepSeed(seed, mode);
        if (failure !== undefined) assert.fail(failure);
        const overCap = turns.slice(0, -DRAIN_STEPS).filter((turn) => turn.compressionsThisTurn.length > store.calls);
        assert.deepEqual(overCap.map((turn) => turn.turnIndex), [], `premise: seed ${seed} makes at most ${store.calls} calls in a step`);
        compiled += turns.filter((turn) => turn.compiled && turn.compileError === undefined).length;
        refused += turns.flatMap((turn) => turn.compressionsThisTurn).filter((call) => call.refused).length;
        compressed += turns.at(-1)!.snapshot.chunks.filter((chunk) => chunk.compressed).length;
        switched ||= switchesWithChunksWaiting(turns);
      }
      assert.ok(compiled >= 10 * SEEDS.length, `premise: requests were compiled (${compiled})`);
      if (mode.includes('passthrough')) return;
      assert.ok(refused > 0, 'premise: the summarizer refused');
      assert.ok(compressed >= 2 * SEEDS.length, `premise: chunks compressed (${compressed})`);
      assert.ok(switched, 'premise: the model changed while a chunk was waiting');
    });
  }

  it('the seeds cover both budgets, a new head size, a long message, a pin, media and an injection', () => {
    const stores = SEEDS.map((seed) => generateStore(seed, 'autobiographical/kv-stable'));
    const ops = stores.flatMap((store) => store.ops);
    assert.equal(new Set(stores.map((store) => store.budget)).size, 2);
    assert.ok(ops.some((op) => op.op === 'reopen' && op.head !== undefined));
    assert.ok(ops.some((op) => op.op === 'say' && op.tokens > SUMMARIZER_LIMIT));
    assert.ok(ops.some((op) => op.op === 'pin'));
    for (const type of ['document', 'audio', 'generated_image'] as const) assert.ok(ops.some((op) => op.op === 'file' && op.type === type), type);
    for (const setting of ['inMessage', 'besideImage'] as const) assert.ok(ops.some((op) => op.op === 'file' && op[setting]), setting);
    for (const from of ['a URL', 'a Responses item', undefined]) assert.ok(ops.some((op) => op.op === 'image' && op.from === from), from);
    for (const from of ['a URL', undefined]) assert.ok(ops.some((op) => op.op === 'image' && op.inResult && op.from === from), `in a result: ${from}`);
    assert.ok(ops.some((op) => op.op === 'inject' && op.tokens > 0));
    for (const setting of ['envelope', 'combinedRecall', 'liveImages'] as const) {
      assert.equal(new Set(stores.map((store) => Boolean(store[setting]))).size, 2, setting);
    }
  });

  it('a seed gives the same run twice', async () => {
    const run = async (): Promise<unknown> => {
      const { found, turns } = await runStore(generateStore(17, 'autobiographical/kv-unified'));
      return { found, requests: turns.map((turn) => [turn.rawRequest, turn.compressionsThisTurn]) };
    };
    assert.deepEqual(await run(), await run());
  });

  it('a result is not taken for a cut one when both images in it are stripped', async () => {
    const store = inStore('windowed-passthrough', [
      { op: 'file', type: 'generated_image', bytes: 3_000, besideImage: true }, { op: 'image', tokens: 100 },
    ], { liveImages: 1 });
    const { found, turns } = await runStore(store);
    assert.equal(JSON.stringify((turns.at(-1)!.rawRequest as { messages: unknown }).messages).split('[image not shown').length, 3, 'premise: both images were stripped');
    assert.deepEqual(found.filter((f) => f.tracker === '#457'), []);
  });

  for (const { issue, kind, modes, shownBy } of KNOWN_FAILURES) {
    it(`known failure, ${issue}: ${kind} (${modes.source})`, async () => {
      const { found } = await runStore(shownBy);
      const others = found.filter((f) => !KNOWN_FAILURES.some((k) => k.kind === f.kind && k.modes.test(shownBy.mode)));
      assert.deepEqual(others, [], `its store shows a new failure. Run it: ${commandFor(shownBy)}`);
      assert.ok(found.some((f) => f.kind === kind),
        `${issue} no longer shows here. If it is fixed, remove its entry from test/_harness/sweep-known-failures.ts; found: ${JSON.stringify(found)}`);
    });
  }
});

interface Pricing {
  rsEnd(): RenderStats | null;
  estimateTokens(content: ContentBlock[]): number;
  select(...args: unknown[]): ContextEntry[];
  applyImageStripping(entries: ContextEntry[], ...more: unknown[]): unknown;
  createToolResultStub(id: string): { type: 'tool_result'; toolUseId: string; content: string };
  renderCombinedRecallAnswer(...args: unknown[]): { content: ContentBlock[] };
}

describe('the price check of the sweep', () => {
  const strategy = AutobiographicalStrategy.prototype as unknown as Pricing;
  const UNEXPLAINED = 'a request costs other than its price';
  const CHANGED = 'a request goes out other than it was handed over';
  /** After the store's one message. */
  const INJECTED_AT = 1;
  const kindsIn = async (store: SweepStore): Promise<string[]> => (await runStore(store)).found.map((found) => found.kind);
  const memories = inStore('autobiographical/hierarchical', [say(600), say(600), say(600), say(600)], { combinedRecall: true });

  function totalFromTheFinishedEntries({ mock }: TestContext): void {
    const { rsEnd, applyImageStripping } = strategy;
    let finished: ContextEntry[] = [];
    mock.method(strategy, 'applyImageStripping', function (this: Pricing, entries: ContextEntry[], ...more: unknown[]) {
      finished = entries;
      return applyImageStripping.call(this, entries, ...more);
    });
    mock.method(strategy, 'rsEnd', function (this: Pricing) {
      const stats = rsEnd.call(this);
      if (stats) stats.total.tokens = finished.reduce((sum, { content }) => sum + this.estimateTokens(content), 0);
      return stats;
    });
  }

  const cured = [
    'a stripped image is priced whole',
    'a recall pair is priced whole, and the message cap cuts it',
    'a combined recall pair is counted by its summaries, not as it goes out',
    'a result is priced, and the pairing repair leaves it out',
    'a stub the pairing repair adds is not priced',
  ];
  for (const { kind, shownBy } of KNOWN_FAILURES.filter((known) => cured.includes(known.kind))) {
    it(`accepts a total taken from the finished entries, which cures: ${kind}`, async (t) => {
      totalFromTheFinishedEntries(t);
      const found = await kindsIn(shownBy);
      assert.ok(!found.includes(kind) && !found.includes(UNEXPLAINED), found.join('; '));
    });
  }

  it('catches 500 tokens added to the recalled summaries, where a combined pair is known to be counted wrong', async ({ mock }) => {
    const { rsEnd } = strategy;
    mock.method(strategy, 'rsEnd', function (this: Pricing) {
      const stats = rsEnd.call(this);
      if (stats && stats.summaries.l1.tokens > 0) for (const tally of [stats.summaries.l1, stats.total]) tally.tokens += 500;
      return stats;
    });
    assert.ok((await kindsIn(memories)).includes(UNEXPLAINED));
  });

  for (const mode of ['passthrough', 'windowed-passthrough', 'autobiographical/kv-stable']) {
    it(`${mode}: catches an injection that is priced once and sent twice`, async ({ mock }) => {
      const { compile } = ContextManager.prototype;
      mock.method(ContextManager.prototype, 'compile', async function (this: ContextManager, ...args: Parameters<typeof compile>) {
        const result = await compile.apply(this, args);
        for (const list of [result.messages, result.provenance!.messages] as unknown[][]) list.splice(INJECTED_AT, 0, list[INJECTED_AT]);
        assert.match(result.messages[INJECTED_AT]!.participant, /^system_context:/, 'premise: the message sent twice is the injection');
        return result;
      });
      const found = await kindsIn(inStore(mode, [{ op: 'inject', tokens: 98 }, say(20)]));
      assert.ok(found.includes(UNEXPLAINED), found.join('; '));
    });
  }

  /** 125 tokens. */
  const extra = (): ContentBlock => ({ type: 'text', text: 'x'.repeat(362) });

  function afterEachCompile({ mock }: TestContext, change: (result: CompileResult) => void): void {
    const { compile } = ContextManager.prototype;
    mock.method(ContextManager.prototype, 'compile', async function (this: ContextManager, ...args: Parameters<typeof compile>) {
      const result = await compile.apply(this, args);
      change(result);
      return result;
    });
  }

  for (const mode of ['passthrough', 'windowed-passthrough', 'autobiographical/kv-stable']) {
    it(`${mode}: catches an injection whose content is doubled in place after the selection`, async (t) => {
      afterEachCompile(t, ({ messages }) => {
        const { content } = messages.at(-1)!;
        if (content.length === 1) content.push(...content);
      });
      const found = await kindsIn(inStore(mode, [{ op: 'inject', tokens: 98 }, say(20)]));
      assert.ok(found.includes(UNEXPLAINED) && found.includes(CHANGED), found.join('; '));
    });

    it(`${mode}: catches a block added in place to a selected message`, async (t) => {
      afterEachCompile(t, ({ messages }) => { if (messages[0]!.content.length === 1) messages[0]!.content.push(extra()); });
      const found = await kindsIn(inStore(mode, [say(20)]));
      assert.ok(found.includes(UNEXPLAINED) && found.includes(CHANGED), found.join('; '));
    });
  }

  it('catches a system prompt added to a summarizer request', async ({ mock }) => {
    const { complete } = MockAdapter.prototype;
    mock.method(MockAdapter.prototype, 'complete', function (this: MockAdapter, ...args: Parameters<typeof complete>) {
      args[0].system ??= ' extra'.repeat(100);
      return complete.apply(this, args);
    });
    const found = await kindsIn(inStore('knowledge/hierarchical', [say(600)]));
    assert.ok(found.includes(CHANGED), found.join('; '));
  });

  const longer = { description: 'more '.repeat(100) };
  for (const [how, lengthen] of [
    ['', (tool: object) => ({ ...tool, ...longer })],
    [', in place in the schema of its output', (tool: object) => { Object.assign((tool as { parameters: object }).parameters, longer); return tool; }],
  ] as const) {
    it(`catches a longer tool definition in a summarizer request that the Responses formatter alone makes${how}`, async ({ mock }) => {
      const { buildMessages: build } = OpenAIResponsesFormatter.prototype;
      let changed = 0;
      mock.method(OpenAIResponsesFormatter.prototype, 'buildMessages', function (this: OpenAIResponsesFormatter, ...args: Parameters<typeof build>) {
        const built = build.apply(this, args);
        const nativeTools = built.nativeTools?.map((tool) => lengthen(tool as object));
        changed += nativeTools?.length ?? 0;
        return { ...built, nativeTools };
      });
      const found = await kindsIn(inStore('knowledge/hierarchical', [say(600)]));
      assert.ok(changed > 0, 'premise: a request defines a tool');
      assert.ok(found.includes(CHANGED), found.join('; '));
    });
  }

  /** Changes what the strategy selects, with no change to its price. */
  function inEachSelection({ mock }: TestContext, change: (content: ContentBlock[], entries: readonly ContextEntry[]) => ContentBlock[]): void {
    const { select } = strategy;
    mock.method(strategy, 'select', function (this: Pricing, ...args: unknown[]) {
      return select.apply(this, args).map((entry, _, entries) => ({ ...entry, content: change(entry.content, entries) }));
    });
  }

  const picture: SweepOp = { op: 'image', tokens: 1_600 };
  const hasPlaceholder = (entries: readonly ContextEntry[]): boolean =>
    entries.some(({ content }) => content.some((b) => b.type === 'text' && b.text.startsWith('[image not shown')));
  for (const [what, besideStripped, ops] of [
    ['', false, [say(40), picture, say(40)]], [', though another is stripped', true, [picture, picture]],
  ] as const) {
    it(`catches an image the selection prices and drops with no placeholder${what}`, async (t) => {
      let dropped = 0;
      inEachSelection(t, (content, entries) => content.filter((b) => b.type !== 'image' || hasPlaceholder(entries) !== besideStripped || !++dropped));
      const { found } = await runStore(inStore('autobiographical/hierarchical', [...ops], { liveImages: 1 }));
      assert.ok(dropped > 0, 'premise: an image was dropped');
      assert.equal(found.find(({ kind }) => kind === UNEXPLAINED)?.step, 1, `the step with the second message: ${JSON.stringify(found)}`);
    });
  }

  it('catches a call and its result that the selection prices and drops, though a lost result is known to be priced', async (t) => {
    let dropped = 0;
    inEachSelection(t, (content) => {
      const kept = content.filter((b) => b.type !== 'tool_use' && b.type !== 'tool_result');
      dropped += content.length - kept.length;
      return kept.length > 0 ? kept : [{ type: 'text', text: '.' }];
    });
    const found = await kindsIn(inStore('autobiographical/hierarchical', [{ op: 'round', calls: 1, apart: false, tokens: 250, text: 10 }]));
    assert.ok(dropped > 1, 'premise: a call and its result were dropped');
    assert.ok(found.includes(UNEXPLAINED), found.join('; '));
  });

  it('catches a block added to the question of a combined pair after the compile', async (t) => {
    let changed = 0;
    afterEachCompile(t, ({ messages, provenance }) => {
      const at = provenance!.messages.findIndex(({ kind }) => kind === 'summary');
      if (at >= 0) changed = messages[at]!.content.push(extra());
    });
    const found = await kindsIn(memories);
    assert.ok(changed > 0, 'premise: a pair was sent');
    assert.ok(found.includes(UNEXPLAINED) && found.includes(CHANGED), found.join('; '));
  });

  it('catches an image in an opaque Responses item that is sent twice, though such an image is known to be unpriced', async (t) => {
    let changed = 0;
    afterEachCompile(t, ({ messages }) => {
      for (const message of messages) for (const block of message.content as Array<ContentBlock & { rawItem?: { id: string } }>) {
        if (block.rawItem && message.content.length === 2) changed = message.content.push({ ...block, rawItem: { ...block.rawItem, id: 'ig_again' } } as ContentBlock);
      }
    });
    const found = await kindsIn(inStore('autobiographical/kv-stable', [{ op: 'image', tokens: 400, from: 'a Responses item' }]));
    assert.ok(changed > 0, 'premise: the image was sent');
    assert.ok(found.includes(CHANGED), found.join('; '));
  });

  interface Part { type: string; text?: string; image_url?: string }
  /** Changes what goes to the Responses API alone: the parts of each message of the user's, in a copy. */
  function onlyForResponses({ mock }: TestContext, change: (parts: Part[]) => Part[]): void {
    const { buildMessages: build } = OpenAIResponsesFormatter.prototype;
    mock.method(OpenAIResponsesFormatter.prototype, 'buildMessages', function (this: OpenAIResponsesFormatter, ...args: Parameters<typeof build>) {
      const built = build.apply(this, args);
      const items = built.messages as unknown as Array<{ type: string; role?: string; content: Part[] }>;
      const messages = items.map((item) => (item.type === 'message' && item.role === 'user' ? { ...item, content: change(item.content) } : item));
      return { ...built, messages: messages as unknown as typeof built.messages };
    });
  }

  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.resolve('@animalabs/membrane')), 'utf8')) as { version: string };
  const [major, minor] = version.split('.').map(Number) as [number, number];
  const isMarkSent = major > 0 || minor >= 11;
  // The price check counts a marked result by this. A version that sends one in another way fails here, and not as a wrong price.
  it(`membrane ${version} sends a marked result to the Responses API ${isMarkSent ? 'as one part, with the mark (from 0.11.0)' : 'as a string, without the mark (before 0.11.0)'}`, () => {
    const sentAs = (cacheBreakpoint: boolean): unknown => responsesBody([
      { participant: 'Claude', content: [{ type: 'tool_use', id: 'call_0', name: 'fake_tool', input: {} }] },
      { participant: 'User', content: [{ type: 'tool_result', toolUseId: 'call_0', content: 'seen' }], cacheBreakpoint },
    ], {}).input.at(-1)!.output;
    assert.equal(sentAs(false), 'seen');
    assert.deepEqual(sentAs(true), isMarkSent ? [{ type: 'input_text', text: 'seen', prompt_cache_breakpoint: { mode: 'explicit' } }] : 'seen');
  });

  for (const [what, mode, change] of [
    ['a marked result that goes to the Responses API with more text', 'autobiographical/kv-stable', (output: string) => output + ' more'.repeat(40)],
    ['a result that goes to the Responses API as one part with no mark, which no version does', 'passthrough', (text: string) => [{ type: 'input_text', text }]],
    ['a marked result that goes to the Responses API with a second part', 'passthrough', (text: string) =>
      [{ type: 'input_text', text, prompt_cache_breakpoint: { mode: 'explicit' } }, { type: 'input_text', text: ' more'.repeat(200) }]],
  ] as const) {
    it(`catches ${what}`, async ({ mock }) => {
      const { buildMessages: build } = OpenAIResponsesFormatter.prototype;
      let changed = 0;
      mock.method(OpenAIResponsesFormatter.prototype, 'buildMessages', function (this: OpenAIResponsesFormatter, ...args: Parameters<typeof build>) {
        const built = build.apply(this, args);
        const messages = (built.messages as unknown as Array<{ output?: string }>).map((item) =>
          (typeof item.output === 'string' && ++changed ? { ...item, output: change(item.output) } : item));
        return { ...built, messages: messages as unknown as typeof built.messages };
      });
      const found = await kindsIn(inStore(mode, [{ op: 'round', calls: 1, apart: false, tokens: 250, text: 10 }]));
      assert.ok(changed > 0, 'premise: a result was sent');
      assert.ok(found.includes(CHANGED), found.join('; '));
    });
  }

  for (const name of ['User: ', 'Peer: ']) {
    it(`catches "${name}" put before each message for the Responses API alone, which is sent no names`, async (t) => {
      onlyForResponses(t, ([first, ...rest]) => [{ ...first!, text: name + first!.text }, ...rest]);
      const found = await kindsIn(inStore('passthrough', Array.from({ length: 25 }, (): SweepOp[] => [say(10), say(10), { op: 'remove', back: 0 }]).flat()));
      assert.ok(found.includes(UNEXPLAINED) && found.includes(CHANGED), found.join('; '));
    });
  }

  for (const mode of ['passthrough', 'autobiographical/kv-stable']) {
    it(`${mode}: catches parts that hold only a name, added for the Responses API alone`, async (t) => {
      onlyForResponses(t, (parts) => [...parts, ...Array.from({ length: 25 }, () => ({ type: 'input_text', text: 'system_context:sweep: ' }))]);
      const found = await kindsIn(inStore(mode, [say(20)]));
      assert.ok(found.includes(UNEXPLAINED) && found.includes(CHANGED), found.join('; '));
    });
  }

  it('catches short parts added for the Responses API alone, each no larger than the bound allows a block', async (t) => {
    onlyForResponses(t, (parts) => [...parts, ...Array.from({ length: 60 }, () => ({ type: 'input_text', text: 'ok' }))]);
    const found = await kindsIn(inStore('passthrough', [say(20)]));
    assert.ok(found.includes(UNEXPLAINED) && found.includes(CHANGED), found.join('; '));
  });

  it('catches parts that hold only a name, added by the native formatter beyond the one name each message has', async ({ mock }) => {
    const { complete } = MockAdapter.prototype;
    mock.method(MockAdapter.prototype, 'complete', function (this: MockAdapter, ...args: Parameters<typeof complete>) {
      const messages = args[0].messages as Array<{ content: Part[] }>;
      messages[0]!.content.push(...Array.from({ length: 25 }, () => ({ type: 'text', text: 'User: ' })));
      return complete.apply(this, args);
    });
    const found = await kindsIn(inStore('passthrough', [say(20)]));
    assert.ok(found.includes(UNEXPLAINED) && found.includes(CHANGED), found.join('; '));
  });

  it('catches results replaced by a stub after the compile, though a stub of the pairing repair is known to be unpriced', async (t) => {
    let changed = 0;
    afterEachCompile(t, ({ messages }) => messages.forEach(({ participant, content }, i) => {
      if (!content.some((b) => b.type === 'tool_result')) return;
      changed++;
      messages[i] = { participant, content: content.map((b) => (b.type === 'tool_result' ? { ...b, content: STUB } : b)) };
    }));
    const found = await kindsIn(inStore('autobiographical/kv-stable', [{ op: 'round', calls: 1, apart: false, tokens: 250, text: 10 }]));
    assert.ok(changed > 0, 'premise: a result was sent');
    assert.ok(found.includes(UNEXPLAINED) && found.includes(CHANGED), found.join('; '));
  });

  const withData = (change: (data: string) => string) => (parts: Part[]): Part[] => parts.map((part) => {
    if (part.type !== 'input_image') return part;
    const [head, data] = part.image_url!.split(',') as [string, string];
    return { ...part, image_url: `${head},${change(data)}` };
  });

  it('accepts bytes appended to an image for the Responses API alone, which cost nothing', async (t) => {
    let changed = 0;
    onlyForResponses(t, withData((data) => { changed++; return `${data}AAAA`; }));
    const found = await kindsIn(inStore('passthrough', [{ op: 'image', tokens: 300 }]));
    assert.ok(changed > 0, 'premise: the image was sent');
    assert.ok(!found.includes(UNEXPLAINED) && !found.includes(CHANGED), found.join('; '));
  });

  for (const height of [1_400, 1_600]) {
    it(`catches an image of 300 tokens that goes to the Responses API with ${height}`, async (t) => {
      onlyForResponses(t, withData((data) => {
        const bytes = Buffer.from(data, 'base64');
        bytes.writeUInt32BE(height, 20);
        return bytes.toString('base64');
      }));
      const found = await kindsIn(inStore('passthrough', [{ op: 'image', tokens: 300 }]));
      assert.ok(found.includes(CHANGED), found.join('; '));
    });
  }

  /** The compiled message shares its content with the stored row, so a change in place reaches both. */
  async function withImageChangedInPlace(t: TestContext, extraPrice: number): Promise<string[]> {
    let changed = 0;
    afterEachCompile(t, ({ messages, renderStats }) => {
      if (changed++ > 0) return;
      const image = messages[0]!.content[1] as { source: { data: string } };
      image.source.data += 'AAAA';
      renderStats!.total.tokens += extraPrice;
    });
    const { found, turns } = await runStore(inStore('autobiographical/hierarchical', [{ op: 'image', tokens: 1_600 }]));
    const stored = turns[0]!.stored[0]!.content[1] as { source: { data: string } };
    assert.ok(changed > 0 && stored.source.data.endsWith('AAAA'), 'premise: the change reached the stored row');
    return found.map(({ kind }) => kind);
  }

  it('accepts bytes appended in place to an image after the compile, which cost nothing', async (t) => {
    assert.deepEqual(await withImageChangedInPlace(t, 0), []);
  });

  it('catches an image priced twice whose bytes change in place after the compile, and does not take it for a stripped one', async (t) => {
    assert.deepEqual(await withImageChangedInPlace(t, 1_600), [UNEXPLAINED]);
  });

  it('catches a stub longer than the one the pairing repair is known to leave unpriced', async ({ mock }) => {
    const { createToolResultStub: create } = strategy;
    mock.method(strategy, 'createToolResultStub', function (this: Pricing, id: string) {
      const stub = create.call(this, id);
      return { ...stub, content: `${stub.content}${' more'.repeat(80)}` };
    });
    const { shownBy } = KNOWN_FAILURES.find(({ kind }) => kind === 'a stub the pairing repair adds is not priced')!;
    const found = await kindsIn(shownBy);
    assert.ok(found.includes(UNEXPLAINED), found.join('; '));
  });

  it('catches a block the strategy adds to the answer of a combined pair', async ({ mock }) => {
    const { renderCombinedRecallAnswer: render } = strategy;
    mock.method(strategy, 'renderCombinedRecallAnswer', function (this: Pricing, ...args: unknown[]) {
      const rendered = render.apply(this, args);
      return { ...rendered, content: [...rendered.content, extra()] };
    });
    const found = await kindsIn(memories);
    assert.ok(found.includes(UNEXPLAINED), found.join('; '));
  });

  it('catches a plan that leaves out an image by URL, which only the Responses API is sent', async ({ mock }) => {
    const { rsEnd } = strategy;
    let planned = 0;
    mock.method(strategy, 'rsEnd', function (this: Pricing) {
      const stats = rsEnd.call(this);
      if (stats?.planVsActual) planned = stats.planVsActual.planned -= 1_600;
      return stats;
    });
    const found = await kindsIn(inStore('autobiographical/kv-stable', [{ op: 'image', tokens: 300, from: 'a URL' }]));
    assert.ok(planned > 0, 'premise: the plan priced the image at 1,600');
    assert.ok(found.includes(UNEXPLAINED), found.join('; '));
  });

  for (const type of ['document', 'audio', 'video', 'generated_image'] as const) {
    it(`accepts a price of 0 for media of type ${type}, with other media beside it that is not`, async ({ mock }) => {
      const store = MessageStore.prototype as unknown as { computeBlockTokensRaw(block: ContentBlock): number };
      const { computeBlockTokensRaw: price } = store;
      mock.method(store, 'computeBlockTokensRaw', function (this: MessageStore, block: ContentBlock) {
        return block.type === type ? 0 : price.call(this, block);
      });
      const file = (of: typeof type, inMessage: boolean): SweepOp => ({ op: 'file', type: of, bytes: 3_000, inMessage });
      const inMessages = [file('video', true), file('generated_image', true)];
      const inResults = (['document', 'audio', 'video', 'generated_image'] as const).map((of) => file(of, false));
      const image: SweepOp = { op: 'image', tokens: 1_600 };
      const stripped = inStore('autobiographical/hierarchical', [file('generated_image', true), image, image], { liveImages: 1 });
      for (const media of [...[inMessages, inResults].map((ops) => inStore('autobiographical/kv-stable', ops)), stripped]) {
        const found = await kindsIn(media);
        assert.ok(!found.includes(UNEXPLAINED), found.join('; '));
      }
    });
  }

  it('catches a document priced by its pages, as long as no adapter sends one', async ({ mock }) => {
    const store = MessageStore.prototype as unknown as { computeBlockTokensRaw(block: ContentBlock): number };
    const { computeBlockTokensRaw: price } = store;
    mock.method(store, 'computeBlockTokensRaw', function (this: MessageStore, block: ContentBlock) {
      return block.type === 'document' ? 3_100 : price.call(this, block);
    });
    assert.ok((await kindsIn(inStore('autobiographical/kv-stable', [pdf()]))).includes(UNEXPLAINED));
  });
});
