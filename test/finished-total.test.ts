import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import type { AutobiographicalOptions, CompileResult, RenderStats, StoredMessage, SummaryEntry } from '../src/types/index.js';

const root = mkdtempSync(join(tmpdir(), 'finished-total-'));
after(() => rmSync(root, { recursive: true, force: true }));
let stores = 0;

class SeedableStrategy extends AutobiographicalStrategy {
  seed(id: string, level: 1 | 2, leaves: string[], content: string, tokens: number, extra: Partial<SummaryEntry> = {}): void {
    this.pushSummary({
      id, level, content, tokens, sourceLevel: 0, sourceIds: leaves,
      sourceRange: { first: leaves[0]!, last: leaves.at(-1)! }, created: 0, ...extra,
    });
  }
}

type Message = [participant: string, content: ContentBlock[]];
const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const call = (id: string): ContentBlock => ({ type: 'tool_use', id, name: 'look', input: { at: id } });
const result = (id: string, content: string): ContentBlock => ({ type: 'tool_result', toolUseId: id, content });
const image = (data: string): ContentBlock => ({ type: 'image', source: { type: 'base64', data, mediaType: 'image/png' } });

const MODES = [
  ['hierarchical', { adaptiveResolution: false }],
  ['flat-profile', { adaptiveResolution: true }],
  ['kv-stable', { adaptiveResolution: true, foldingStrategy: 'kv-stable' }],
] as const satisfies ReadonlyArray<readonly [string, AutobiographicalOptions]>;
const ADAPTIVE = MODES.slice(1);
const BUDGET = { maxTokens: 100_000, reserveForResponse: 0 };

async function open(options: AutobiographicalOptions, messages: Message[], path = join(root, `store-${stores++}`)) {
  const strategy = new SeedableStrategy({ headWindowTokens: 0, ...options });
  const manager = await ContextManager.open({ path, strategy });
  const ids = messages.map(([participant, content]) => manager.addMessage(participant, content));
  const store = (manager as unknown as { messageStore: { estimateTokens(message: StoredMessage): number } }).messageStore;
  const price = (content: ContentBlock[]): number => store.estimateTokens({ content } as StoredMessage);
  const sent = (compiled: Pick<CompileResult, 'messages'>): number => compiled.messages.reduce((sum, m) => sum + price(m.content), 0);
  return { manager, strategy, path, ids, price, sent };
}

const sentText = (compiled: CompileResult): string => JSON.stringify(compiled.messages);
const partsOf = ({ head, tail, middleRaw, summaries: { l1, l2, l3 } }: RenderStats): number =>
  [head, tail, middleRaw, l1, l2, l3].reduce((sum, part) => sum + part.tokens, 0);

function assertCountsWhatIsSent(stats: RenderStats, sent: number): void {
  assert.equal(stats.total.tokens, sent, `the total ${stats.total.tokens}, sent ${sent}`);
  assert.equal(partsOf(stats), stats.total.tokens, 'the parts add up to the total');
  if (stats.planVsActual) assert.equal(stats.planVsActual.actual, sent, 'the plan is compared with what is sent');
}

const NOTHING_ABOUT_IT = '[this call\'s result isn\'t shown';
const UNANSWERED: Message[] = [
  ['User', [text('Have a look at the mill, please.')]],
  ['Claude', [text('Looking.'), call('c1')]],
  ['User', [text('And then?')]],
  ['Claude', [text('Nothing yet.')]],
  ['User', [text('Go on.')]],
];
const LOST_RESULT: Message[] = [
  ['User', [text('Have a look at the mill, please.')]],
  ['User', [text('This came late.'), result('gone', '{"row":"of output"} '.repeat(60))]],
  ['Claude', [text('Thank you.')]],
  ['User', [text('Go on.')]],
];

describe("a compile's total is the price of the finished entries", () => {
  for (const [mode, options] of MODES) {
    it(`${mode}: counts a stub the pairing repair adds, in the region of its call`, async () => {
      const { manager, sent } = await open(options, UNANSWERED);
      const compiled = await manager.compile(BUDGET);
      assert.ok(sentText(compiled).includes(NOTHING_ABOUT_IT), 'premise: the repair adds a stub');
      assertCountsWhatIsSent(compiled.renderStats!, sent(compiled));
      assert.equal(compiled.renderStats!.tail.tokens, sent(compiled), 'the recent window holds the call, so its stub too');
      manager.close();
    });

    it(`${mode}: leaves out a result the pairing repair drops`, async () => {
      const { manager, sent } = await open(options, LOST_RESULT);
      const compiled = await manager.compile(BUDGET);
      assert.ok(!sentText(compiled).includes('of output'), 'premise: the repair drops the result');
      assertCountsWhatIsSent(compiled.renderStats!, sent(compiled));
      manager.close();
    });

    it(`${mode}: counts a stripped image as its placeholder (#283)`, async () => {
      const { manager, sent } = await open({ ...options, maxLiveImages: 1 }, ['AAAA', 'BBBB', 'CCCC'].map((data, i): Message => ['User', [text(`picture ${i}`), image(data)]]));
      const compiled = await manager.compile(BUDGET);
      assert.equal(compiled.messages.flatMap((m) => m.content).filter((b) => b.type === 'image').length, 1, 'premise: two of the three are stripped');
      assertCountsWhatIsSent(compiled.renderStats!, sent(compiled));
      manager.close();
    });

    it(`${mode}: a dry compile counts what it would send, and leaves the live stats alone`, async () => {
      const { manager, sent } = await open(options, LOST_RESULT);
      const dry = await manager.compile(BUDGET, undefined, { dryRun: true });
      assertCountsWhatIsSent(dry.renderStats!, sent(dry));
      assert.equal(manager.getRenderStats(), null);
      manager.close();
    });
  }

  for (const [mode, options] of ADAPTIVE) {
    it(`${mode}: a preview's stats count what it would send`, async () => {
      const { manager, price } = await open(options, LOST_RESULT);
      const { stats, entries } = manager.previewContext(BUDGET, undefined, { render: true })!;
      assertCountsWhatIsSent(stats!, entries!.reduce((sum, entry) => sum + price(entry.content), 0));
      manager.close();
    });
  }
});

describe("a recall pair counts as the message cap leaves it", () => {
  const OLD: Message[] = Array.from({ length: 6 }, (_, i): Message => [i % 2 ? 'Claude' : 'User', [text(`old turn ${i}, about the mill`)]]);
  const NEWEST: Message = ['User', [text(`the newest turn ${'Z'.repeat(60)}`)]];
  const memory = (name: string): string => `${name}: ${'what happened in that stretch of the conversation '.repeat(12)}`;

  it('hierarchical, a positioned pair (#305)', async () => {
    const { manager, strategy, ids, sent } = await open({ adaptiveResolution: false, recentWindowTokens: 8, maxMessageTokens: 40 }, [...OLD, NEWEST]);
    strategy.seed('L1-1', 1, ids.slice(0, 6), memory('first'), 200);
    const compiled = await manager.compile(BUDGET);
    assert.match(sentText(compiled), /truncated — original was/, 'premise: the cap cuts the summary');
    assertCountsWhatIsSent(compiled.renderStats!, sent(compiled));
    manager.close();
  });

  for (const recallEnvelope of ['none', 'xml'] as const) {
    it(`hierarchical, a combined pair, envelope ${recallEnvelope}: shared out between the summaries its answer holds (#307)`, async () => {
      const combined = { adaptiveResolution: false, recentWindowTokens: 8, positionedRecallPairs: false, recallEnvelope } as const;
      const seedAll = ({ strategy, ids }: Awaited<ReturnType<typeof open>>): void => {
        strategy.seed('L2-1', 2, ids.slice(0, 2), memory('deep'), 10);
        strategy.seed('L1-2', 1, ids.slice(2, 4), memory('second'), 10);
        strategy.seed('L1-3', 1, ids.slice(4, 6), memory('third'), 10);
      };
      const whole = await open(combined, [...OLD, NEWEST]);
      seedAll(whole);
      const uncut = await whole.manager.compile(BUDGET);
      assertCountsWhatIsSent(uncut.renderStats!, whole.sent(uncut));
      const { l1, l2 } = uncut.renderStats!.summaries;
      assert.ok(Math.abs(l1.tokens - 2 * l2.tokens) < 0.1 * l1.tokens, `two summaries alike cost twice what one does: ${l1.tokens}, ${l2.tokens}`);
      whole.manager.close();

      const capped = await open({ ...combined, maxMessageTokens: 40 }, [...OLD, NEWEST]);
      seedAll(capped);
      const cut = await capped.manager.compile(BUDGET);
      assert.ok(sentText(cut).includes('deep: ') && !sentText(cut).includes('second: '), 'premise: the cap ends in the first summary');
      assertCountsWhatIsSent(cut.renderStats!, capped.sent(cut));
      assert.equal(cut.renderStats!.summaries.l1.tokens, 0, 'a summary the cap leaves out costs nothing');
      capped.manager.close();
    });
  }

  for (const recallEnvelope of ['none', 'xml'] as const) {
    it(`hierarchical, a combined pair the cap cuts, envelope ${recallEnvelope}: each summary counts what the answer holds of it`, async () => {
      const { manager, strategy, ids, price, sent } = await open(
        { adaptiveResolution: false, recentWindowTokens: 8, positionedRecallPairs: false, recallEnvelope, maxMessageTokens: 120 }, [...OLD, NEWEST]);
      strategy.seed('L2-1', 2, ids.slice(0, 2), 'A'.repeat(400), 10);
      strategy.seed('L1-2', 1, ids.slice(2, 6), 'B'.repeat(4_000), 10);
      const compiled = await manager.compile(BUDGET);
      assertCountsWhatIsSent(compiled.renderStats!, sent(compiled));
      const { l1, l2 } = compiled.renderStats!.summaries;
      const answer = compiled.messages[1]!.content;
      const [deep, , second] = answer.map((block) => price([block]));
      assert.ok(answer.length === 3 && deep! > 2 * second!, 'premise: the answer holds the first summary whole, a separator and the start of the second');
      const besides = price(compiled.messages[0]!.content) + price([answer[1]!]);
      for (const [level, { tokens }, held] of [['L2', l2, deep!], ['L1', l1, second!]] as const) {
        assert.ok(tokens >= held && tokens <= held + besides, `${level}: ${tokens}, of which ${held} is its text`);
      }
      manager.close();
    });
  }

  it("keeps the provider's count of an answer's hidden reasoning", async () => {
    const { manager, strategy, ids, sent } = await open({ adaptiveResolution: false, recentWindowTokens: 8 }, [...OLD, NEWEST]);
    const responseContent = [{ type: 'thinking', thinking: '', signature: 'c2ln' }, text('a short memory')] as ContentBlock[];
    strategy.seed('L1-1', 1, ids.slice(0, 6), 'a short memory', 5_000, { responseContent });
    const compiled = await manager.compile(BUDGET);
    const { total } = compiled.renderStats!;
    assert.ok(total.tokens >= 5_000 && total.tokens < 5_000 + sent(compiled), `${total.tokens} counts the measured 5,000 once`);
    manager.close();
  });
});

describe("a summary whose text is replaced costs what its new text does", () => {
  const TOKENS = 300;
  const TIGHT = { maxTokens: 900, reserveForResponse: 0 }; // the adaptive modes fold to fit
  const responseContent = [{ type: 'thinking', thinking: '', signature: 'c2ln' }, text('a short memory')] as ContentBlock[];

  for (const [mode, options] of MODES) {
    it(`${mode}: an edit that keeps the token count drops the reasoning's price, warm, dry and reopened`, async (t) => {
      const warnings: string[] = [];
      t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.join(' ')); });
      const settings = { ...options, recentWindowTokens: 8 };
      const messages = Array.from({ length: 7 }, (_, i): Message => [i % 2 ? 'Claude' : 'User', [text(`turn ${i}, ${'about the mill and the river beside it '.repeat(20)}`)]]);
      const first = await open(settings, messages);
      const { manager, strategy, ids, path, price } = first;
      strategy.seed('L1-1', 1, ids.slice(0, 6), 'a short memory', TOKENS, { responseContent });
      const hidden = TOKENS - price(responseContent);
      assert.ok(hidden > 100, 'premise: the provider counted reasoning the estimate does not see');
      const before = await manager.compile(TIGHT);
      assert.ok(sentText(before).includes('a short memory'), 'premise: the summary is sent');
      assert.equal(before.renderStats!.total.tokens, first.sent(before) + hidden, 'premise: with the reasoning, whose price is now remembered');

      const edit = manager.editSummaryText('L1-1', 'abc'.repeat(TOKENS), { by: 'test' }, { apply: true });
      assert.deepEqual([edit.tokens, edit.droppedResponseBlocks], [TOKENS, 2], 'premise: the same token count, and the reasoning gone');
      const live = await manager.compile(TIGHT);
      const dry = await manager.compile(TIGHT, undefined, { dryRun: true });
      for (const compiled of [live, dry]) assertCountsWhatIsSent(compiled.renderStats!, first.sent(compiled));

      if (mode === 'hierarchical') { // the adaptive plan still reads the remembered price, as before (#459)
        const free = await manager.compile(TIGHT, undefined, { requestOverhead: {}, requestLimitTokens: 10_000 });
        const { selectedTokens } = free.renderStats!.request!;
        const requestLimitTokens = Math.max(selectedTokens!, first.sent(free));
        assert.ok(first.sent(free) + hidden > requestLimitTokens, 'premise: the removed reasoning would take it past the limit');
        await manager.compile(TIGHT, undefined, { requestOverhead: {}, requestLimitTokens });
        assert.deepEqual(warnings.filter((line) => line.includes('past its limit')), []);
      }
      manager.close();

      const again = await open(settings, [], path);
      const reopened = await again.manager.compile(TIGHT);
      assert.deepEqual(reopened.messages.map((m) => m.content), live.messages.map((m) => m.content), 'the same request, whatever its cache markers');
      assertCountsWhatIsSent(reopened.renderStats!, again.sent(reopened));
      again.manager.close();
    });
  }
});

describe("[plan-vs-actual] warns when the selection overruns the plan, not when the repair adds to it", () => {
  const linesOf = (t: { mock: { method: typeof import('node:test').mock.method } }, level: 'warn' | 'error'): string[] => {
    const lines: string[] = [];
    t.mock.method(console, level, (...args: unknown[]) => { if (String(args[0]).startsWith('[plan-vs-actual]')) lines.push(args.join(' ')); });
    return lines;
  };

  for (const [mode, options] of ADAPTIVE) {
    it(`${mode}: a stub the repair adds shows in the line, which isn't a warning`, async (t) => {
      const [warned, logged] = [linesOf(t, 'warn'), linesOf(t, 'error')];
      const { manager } = await open(options, UNANSWERED);
      await manager.compile(BUDGET, undefined, { dryRun: true });
      for (let turn = 0; turn < 3; turn++) await manager.compile(BUDGET);
      const { delta, planned } = manager.getRenderStats()!.planVsActual!;
      assert.ok(delta > planned * 0.02, `premise: the stub weighs ${delta} beside a plan of ${planned}`);
      assert.deepEqual(warned, []);
      assert.equal(logged.length, 4);
      for (const line of logged) assert.ok(line.includes(` delta=+${delta} `), line);
      manager.close();
    });

    it(`${mode}: a selection past the plan is a warning, though the repair drops more than that`, async (t) => {
      const warned = linesOf(t, 'warn');
      const { manager, strategy } = await open(options, LOST_RESULT);
      const inner = strategy as unknown as { rsEnd(selected?: number): RenderStats | null; _plannedTokens: number | null };
      const rsEnd = inner.rsEnd.bind(strategy);
      let selected = 0;
      inner.rsEnd = (count) => { selected = count!; inner._plannedTokens = Math.floor(count! * 0.95); return rsEnd(count); };
      const { planVsActual } = (await manager.compile(BUDGET)).renderStats!;
      assert.ok(planVsActual!.delta < 0, 'premise: the finished request is below the plan');
      assert.equal(warned.length, 1);
      assert.match(warned[0]!, new RegExp(`emitter overran the plan; it selected ${selected},`));
      manager.close();
    });
  }
});

describe("the request limit and calibration go on reading the selection's count (#459)", () => {
  const requestOverhead = { system: 'You are a resident.' };
  const selectedOf = ({ manager, price }: Awaited<ReturnType<typeof open>>): number =>
    manager.getAllMessages().reduce((sum, m) => sum + price(m.content), 0);

  for (const [mode, options] of MODES) {
    it(`${mode}: the limit counts a result the repair drops, and the stub it adds`, async () => {
      const store = await open(options, [...LOST_RESULT, ...UNANSWERED]);
      const { manager, strategy, sent } = store;
      const selected = selectedOf(store);
      const free = await manager.compile(BUDGET, undefined, { requestOverhead });
      const { overheadTokens } = free.renderStats!.request!;
      strategy.reportRealInputTokens(selected + overheadTokens, requestOverhead); // the multiplier stays 1, and is no longer provisional
      const { renderStats } = await manager.compile(BUDGET, undefined, { requestOverhead, requestLimitTokens: 10_000 });
      const { selectedTokens, stubTokens } = renderStats!.request!;
      assert.equal(selectedTokens, selected);
      assert.ok(stubTokens! > 0 && renderStats!.total.tokens < selected, 'premise: a stub, and a dropped result that weighs more');
      const least = selected + stubTokens! + overheadTokens;
      const limited = await manager.compile(BUDGET, undefined, { requestOverhead, requestLimitTokens: least });
      assert.deepEqual(limited.messages, free.messages);
      assert.equal(limited.renderStats!.total.tokens, sent(limited));
      await assert.rejects(manager.compile(BUDGET, undefined, { requestOverhead, requestLimitTokens: least - 1 }), { name: 'OverBudgetError' });
      manager.close();
    });

    it(`${mode}: a window only the repair's text takes past the limit is sent, and the log says so once an hour`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
      const warnings: string[] = [];
      t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.join(' ')); });
      const past = () => warnings.filter((line) => line.includes('past its limit'));
      const { manager, strategy, sent } = await open(options, [
        ['User', [text('hi')]], ['Claude', [call('a')]], ['User', [text('ok')]], ['User', [result('a', 'ok')]], ['User', [text('go')]],
      ]);
      await manager.compile(BUDGET, undefined, { requestOverhead: {} });
      strategy.reportRealInputTokens(29, {}); // the multiplier stays 1, and is no longer provisional
      const limited = { requestOverhead: {}, requestLimitTokens: 43 };
      const compiled = await manager.compile(BUDGET, undefined, { ...limited, dryRun: true });
      assert.deepEqual([compiled.renderStats!.total.tokens, sent(compiled), compiled.renderStats!.request!.selectedTokens], [44, 44, 29]);
      assert.equal(past().length, 0, 'a dry compile sends nothing');
      for (let turn = 0; turn < 3; turn++) await manager.compile(BUDGET, undefined, limited);
      assert.equal(past().length, 1);
      assert.match(past()[0]!, /estimated at 44 tokens, 1 past its limit of 43, .* finished window is 44, including 0 for stubs .* checked 29 selected \+ 0 for stubs = 29\./);
      t.mock.timers.tick(60 * 60_000);
      await manager.compile(BUDGET, undefined, { requestOverhead: {}, requestLimitTokens: 44 });
      assert.equal(past().length, 1, 'a request at its limit is not past it');
      await manager.compile(BUDGET, undefined, limited);
      assert.equal(past().length, 2);
      manager.close();
    });
  }

  it('flat-profile: the warning adds the stubs to the window the strategy checked', async (t) => {
    const warnings: string[] = [];
    t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.join(' ')); });
    const { manager } = await open({ adaptiveResolution: true }, [['User', [text('hello')]]]);
    const budget = { maxTokens: 100_000, reserveForResponse: 17 };
    const hello = (await manager.compile(budget, undefined, { requestOverhead })).renderStats!;
    (manager.getStrategy() as SeedableStrategy).reportRealInputTokens(hello.total.tokens + hello.request!.overheadTokens, requestOverhead);
    for (const [participant, content] of [
      ['Claude', [call('a'), call('b')]], ['User', [text('now?')]], ['User', [result('a', 'ok')]], ['User', [text('go')]],
    ] satisfies Message[]) manager.addMessage(participant, content);
    const { request, total } = (await manager.compile(budget, undefined, { requestOverhead, requestLimitTokens: 10_000 })).renderStats!;
    const checked = request!.selectedTokens! + request!.stubTokens!;
    assert.ok(request!.stubTokens! > 0 && total.tokens > checked, `premise: a stub, and a finished window of ${total.tokens} past the ${checked} checked`);
    const least = checked + request!.overheadTokens + 17;
    await assert.rejects(manager.compile(budget, undefined, { requestOverhead, requestLimitTokens: least - 1 }), { name: 'OverBudgetError' });
    await manager.compile(budget, undefined, { requestOverhead, requestLimitTokens: least });
    const [line, ...more] = warnings.filter((w) => w.includes('past its limit'));
    assert.equal(more.length, 0);
    assert.ok(line!.includes(`finished window is ${total.tokens}, including ${request!.stubTokens} for stubs`), line);
    assert.ok(line!.includes(`checked ${request!.selectedTokens} selected + ${request!.stubTokens} for stubs = ${checked}.`), line);
    manager.close();
  });

  for (const [mode, options] of ADAPTIVE) {
    it(`${mode}: a sample is compared with the window as selected, so the limit's check stays in the provider's units`, async () => {
      const store = await open(options, [...LOST_RESULT, ...UNANSWERED]);
      const selected = selectedOf(store);
      const compiled = await store.manager.compile(BUDGET);
      assert.notEqual(compiled.renderStats!.total.tokens, selected, 'premise');
      store.strategy.reportRealInputTokens(selected * 1.25);
      const next = await store.manager.compile(BUDGET);
      assert.equal(next.renderStats!.calibration!.multiplier, 1.25);
      store.manager.close();
    });
  }
});
