import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { OpenAIResponsesFormatter, type ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, OverBudgetError } from '../src/index.js';
import type { StoredMessage } from '../src/types/index.js';
import { call, image, long, open, result, sum, text, thinking, type Kind } from './body-parts-harness.js';

const BIG = { maxTokens: 1_000_000, reserveForResponse: 0 };
const KINDS: Kind[] = ['adaptive', 'kv-unified'];
const STUB = "this call's result isn't shown";

type Sent = { participant: string; content: ContentBlock[] };
const textOf = (m: Sent): string => m.content.map((b) => (b.type === 'text' ? (b as { text: string }).text : '')).join('');
const allText = (sent: Sent[]): string => sent.map(textOf).join('');
const blocks = (sent: Sent[], test: (b: ContentBlock) => boolean): ContentBlock[] =>
  sent.flatMap((m) => m.content.filter(test));
const images = (sent: Sent[], data: string): number =>
  sent.flatMap((m) => m.content).filter((b) =>
    JSON.stringify(b).includes(`"data":"${data}"`)).length;
const isCall = (id: string) => (b: ContentBlock): boolean => b.type === 'tool_use' && (b as { id: string }).id === id;
const isResult = (id: string) => (b: ContentBlock): boolean =>
  b.type === 'tool_result' && (b as { toolUseId: string }).toolUseId === id;
const nonTextFirst = (m: Sent): boolean => {
  const firstText = m.content.findIndex((b) => b.type === 'text');
  return firstText < 0 || m.content.slice(firstText).every((b) => b.type === 'text');
};

async function story(kind: Kind, config: Record<string, unknown> = {}) {
  const o = await open({ kind, config: { headWindowTokens: 0, recentWindowTokens: 1_000_000, ...config } });
  o.add('u', [text('intro')]);
  const reply = o.add('a', [thinking('THINK-REPLY'), text(long('REPLY')), call('call-1')]);
  const [res] = o.add('u', [result('call-1', 'RESULT-MARK what the tool said')]);
  o.add('a', [text('ok')]);
  const doc = o.add('u', [text('DOC-HEAD '), image('AAAA'), text(long('DOC'))]);
  o.add('a', [text('ok')]);
  o.add('u', [text('next')]);
  return { ...o, reply, res: res!, doc };
}

const PLACES: Record<string, {
  set: (s: Awaited<ReturnType<typeof story>>) => void;
  premise: (s: Awaited<ReturnType<typeof story>>) => string | undefined;
}> = {
  'in the head window': {
    set: (s) => s.strategy.set({ headWindowTokens: 10_000_000, recentWindowTokens: 300 }),
    premise: (s) => (s.strategy.headEnd(s.view()) === s.all().length ? undefined : 'the head holds every message'),
  },
  'raw in the middle': {
    set: (s) => s.strategy.set({ headWindowTokens: 0, recentWindowTokens: 300 }),
    premise: (s) => (s.strategy.recentStart(s.view()) > s.doc.at(-1)! ? undefined : 'the recent window starts after the document'),
  },
  'in the recent window': {
    set: (s) => s.strategy.set({ headWindowTokens: 0, recentWindowTokens: 1_000_000 }),
    premise: (s) => (s.strategy.recentStart(s.view()) === 0 ? undefined : 'the recent window holds every message'),
  },
};

describe("a message stored in parts goes out with every block it was stored with, wherever its parts render", () => {
  for (const kind of KINDS) {
    for (const [place, { set, premise }] of Object.entries(PLACES)) {
      it(`${kind}, ${place}`, async () => {
        const s = await story(kind);
        try {
          const parts = s.all();
          const first = parts[s.reply[0]!]!.content.map((b) => b.type);
          const last = parts[s.reply.at(-1)!]!.content.map((b) => b.type);
          assert.ok(s.reply.length >= 6, `premise: the reply is stored in ${s.reply.length} parts`);
          assert.deepEqual([first, last], [['text', 'thinking', 'tool_use'], ['text']], 'premise: the reply\'s other blocks are stored on its first part');
          set(s);
          assert.equal(premise(s), undefined, 'premise: where the parts render');

          const sent = (await s.manager.compile(BIG)).messages as Sent[];
          assert.equal(blocks(sent, (b) => b.type === 'thinking').length, 1, 'the reply\'s thinking goes out once');
          assert.equal(blocks(sent, isCall('call-1')).length, 1, 'its call goes out once');
          const at = sent.findIndex((m) => m.content.some(isCall('call-1')));
          const answer = sent[at + 1]?.content.find(isResult('call-1')) as { content?: unknown } | undefined;
          assert.equal(answer?.content, 'RESULT-MARK what the tool said', 'the call\'s own result goes out right after it');
          assert.ok(!JSON.stringify(sent).includes(STUB), 'no stub stands in for the result');
          assert.equal(images(sent, 'AAAA'), 1, 'the document\'s image goes out once');
          assert.ok(allText(sent).includes(long('REPLY')) && allText(sent).includes(long('DOC')), 'each text goes out whole, in order');
          for (const m of sent.filter((m) => textOf(m).includes('lorem'))) {
            assert.ok(nonTextFirst(m), `a joined entry sends its other blocks ahead of its text: ${m.content.map((b) => b.type)}`);
          }
        } finally {
          await s.close();
        }
      });
    }
  }
});

describe('raw in the adaptive middle, a body with thinking, a call and an image is priced as every part it sends', () => {
  it('the plan, the emission and the render stats count every part, and a budget of that sends it all where one less is refused', async () => {
    const s = await story('adaptive', { headWindowTokens: 0, recentWindowTokens: 300 });
    try {
      assert.ok(s.strategy.recentStart(s.view()) > s.doc.at(-1)!, 'premise: the bodies render in the middle');
      const parts = sum(s.estimates(), 0);
      const compiled = await s.manager.compile(BIG);
      assert.equal(images(compiled.messages as Sent[], 'AAAA'), 1, 'premise: the middle sends the image');
      const stats = s.manager.getRenderStats()!;
      const { planned, actual } = stats.planVsActual!;
      assert.deepEqual([planned, actual, stats.total.tokens], [parts, parts, parts],
        `planned ${planned}, emitted ${actual}, render stats ${stats.total.tokens}, every part ${parts}`);
      await s.manager.compile({ maxTokens: parts, reserveForResponse: 0 });
      await assert.rejects(s.manager.compile({ maxTokens: parts - 1, reserveForResponse: 0 }), OverBudgetError);
    } finally {
      await s.close();
    }
  });
});

describe('a part sent raw alone goes out with its other blocks ahead of its text', () => {
  for (const kind of KINDS) {
    it(`${kind}: the head ending after a long reply's first part sends its thinking first`, async () => {
      const o = await open({ kind, config: { headWindowTokens: 10_000_000, recentWindowTokens: 300 } });
      try {
        o.add('u', [text('intro')]);
        const reply = o.add('a', [thinking('THINK-LONE'), text(long('LONE'))]);
        o.add('u', [text('next')]);
        o.add('a', [text('ok')]);
        o.strategy.set({ headWindowTokens: sum(o.estimates(), 0, reply[0]! + 1) });
        assert.equal(o.strategy.headEnd(o.view()), reply[0]! + 1, 'premise: the head ends after the reply\'s first part');
        assert.deepEqual(o.all()[reply[0]!]!.content.map((b) => b.type), ['text', 'thinking'], 'premise: the part is stored text first');
        const compiled = await o.manager.compile(BIG);
        const sent = compiled.messages as Sent[];
        assert.deepEqual(sent[1]!.content.map((b) => b.type), ['thinking', 'text'], 'the head\'s last entry is the part, thinking first');
        const named = compiled.provenance!.messages.flatMap((m) => (m.kind === 'raw' ? m.bodies : [])).filter((b) => b.messageId === o.all()[reply[0]!]!.id);
        assert.ok(named.length > 0, 'premise: provenance names the reply\'s body');
        assert.ok(named.every((b) => b.complete), `provenance finds every part carried whole: ${JSON.stringify(named)}`);
      } finally {
        await o.close();
      }
    });
  }
});

describe('a long string result on a part is cut alike wherever the part renders', () => {
  for (const kind of KINDS) {
    it(`${kind}: at maxMessageTokens 10,000, the head, the middle and the recent window send the same cut`, async () => {
      const got: Record<string, unknown> = {};
      for (const [where, config] of Object.entries({
        head: { headWindowTokens: 10_000_000, recentWindowTokens: 300 },
        middle: { headWindowTokens: 0, recentWindowTokens: 300 },
        recent: { headWindowTokens: 0, recentWindowTokens: 1_000_000 },
      })) {
        const o = await open({ kind, config: { ...config, maxMessageTokens: 10_000 } });
        try {
          o.add('u', [text('intro')]);
          o.add('a', [call('call-9')]);
          const parts = o.add('u', [result('call-9', long('RESULT', 60_000)), text(long('AFTER'))]);
          o.add('a', [text('ok')]);
          o.add('u', [text('next')]);
          assert.ok(parts.length > 1 && o.all()[parts[0]!]!.content.some(isResult('call-9')), 'premise: the result is stored on the body\'s first part');
          const [headEnd, recentStart] = [o.strategy.headEnd(o.view()), o.strategy.recentStart(o.view())];
          const region = headEnd > parts[0]! ? 'head' : recentStart <= parts[0]! ? 'recent' : 'middle';
          assert.equal(region, where, `premise: the result's part renders in the ${where} (head ends ${headEnd}, recent starts ${recentStart}, part ${parts[0]})`);
          const sent = (await o.manager.compile(BIG)).messages as Sent[];
          const answer = blocks(sent, isResult('call-9'));
          assert.equal(answer.length, 1, `${where}: the result goes out once`);
          got[where] = (answer[0] as { content: unknown }).content;
          assert.ok(typeof got[where] === 'string' && (got[where] as string).length < long('RESULT', 60_000).length,
            `${where}: the cap cuts it`);
        } finally {
          await o.close();
        }
      }
      assert.equal(got.middle, got.head, 'the middle cuts it as the head does');
      assert.equal(got.recent, got.head, 'the recent window cuts it as the head does');
    });
  }
});

describe("an image in a result pairing repair moves out of a joined entry keeps its own part's verdict", () => {
  for (const kind of KINDS) {
    it(`${kind}: a result stored on a long message's first part, a message after its call, goes up beside the call with its image`, async () => {
      const o = await open({ kind, config: { headWindowTokens: 0, recentWindowTokens: 300, maxLiveImages: 2 } });
      try {
        o.add('u', [text('intro')]);
        o.add('a', [call('call-7')]);
        o.add('u', [text('meanwhile')]);
        const res = o.add('u', [result('call-7', [image('CCCC'), text('shot')]), text(long('RES'))]);
        o.add('a', [text('ok')]);
        o.add('u', [text('next')]);
        assert.ok(res.length > 1 && o.all()[res[0]!]!.content.some(isResult('call-7')), 'premise: the result is on its body\'s first part');
        const sent = (await o.manager.compile(BIG)).messages as Sent[];
        const at = sent.findIndex((m) => m.content.some(isCall('call-7')));
        assert.ok(sent[at + 1]?.content.some(isResult('call-7')), 'premise: pairing repair moved the result up beside its call');
        assert.equal(images(sent, 'CCCC'), 1, 'its image goes out');
      } finally {
        await o.close();
      }
    });
  }
});

describe("an image in a result that pairing repair copies, dropping an orphan sharing its raw form, keeps its own part's verdict", () => {
  const RESULTS_XML = '<function_results>both</function_results>';
  for (const kind of KINDS) {
    it(`${kind}: the result answering its call goes out with its image`, async () => {
      const o = await open({ kind, config: { headWindowTokens: 0, recentWindowTokens: 300, maxLiveImages: 2 } });
      try {
        o.add('u', [text('intro')]);
        o.add('a', [call('call-8')]);
        const res = o.add('u', [
          { type: 'tool_result', toolUseId: 'call-8', content: [image('DDDD'), text('shot')], rawXml: RESULTS_XML } as unknown as ContentBlock,
          { type: 'tool_result', toolUseId: 'call-gone', content: 'nothing called this', rawXml: RESULTS_XML } as unknown as ContentBlock,
          text(long('RES')),
        ]);
        o.add('a', [text('ok')]);
        o.add('u', [text('next')]);
        assert.ok(res.length > 1 && o.all()[res[0]!]!.content.some(isResult('call-8')), 'premise: both results are on the body\'s first part');
        const sent = (await o.manager.compile(BIG)).messages as Sent[];
        assert.ok(!sent.some((m) => m.content.some(isResult('call-gone'))), 'premise: pairing repair dropped the orphan');
        assert.equal(images(sent, 'DDDD'), 1);
      } finally {
        await o.close();
      }
    });
  }
});

describe("a body's bytes stay put while its parts stay in their region", () => {
  for (const kind of KINDS) {
    it(`${kind}: one compile a turn while the recent window's edge crosses a reply with a call`, async () => {
      const o = await open({ kind, config: { headWindowTokens: 0, recentWindowTokens: 12_000 } });
      try {
        o.add('u', [text('intro')]);
        const reply = o.add('a', [thinking('THINK-REPLY'), text(long('REPLY')), call('call-1')]);
        const [res] = o.add('u', [result('call-1', 'RESULT-MARK what the tool said')]);
        const ids = o.all().map((m) => m.id);
        const bodyIds = new Set([...reply.map((i) => ids[i]!), ids[res!]!]);
        let before: { regions: string; bytes: string } | undefined;
        let compared = 0;
        let comparedSplit = 0;
        let crossed = 0;
        let inside = 0;
        for (let turn = 0; turn < 40; turn++) {
          o.add(turn % 2 ? 'u' : 'a', [text(`turn ${turn} ${long('T', 4_000)}`)]);
          const start = o.strategy.recentStart(o.view());
          const positions = o.all().map((m) => m.id);
          const regions = [...bodyIds].map((id) => (positions.indexOf(id) >= start ? 'recent' : 'middle')).join(',');
          if (regions.includes('recent') && regions.includes('middle')) crossed++;
          const sent = (await o.manager.compile(BIG)).messages as Sent[];
          const at = sent.findIndex((m) => m.content.some(isCall('call-1')));
          const answer = sent[at + 1]?.content.find(isResult('call-1')) as { content?: unknown } | undefined;
          assert.equal(answer?.content, 'RESULT-MARK what the tool said', `turn ${turn}: the call's own result follows it`);
          assert.ok(!JSON.stringify(sent).includes(STUB), `turn ${turn}: no stub stands in for the result`);
          if (start > reply[0]! && start <= reply.at(-1)!) {
            inside++;
            assert.deepEqual(
              sent.slice(at, at + 4).map((m) => [m.participant, ...m.content.map((b) => b.type)]),
              [['a', 'thinking', 'tool_use', 'text'], ['user', 'tool_result'], ['a', 'text'], ['u', 'text']],
              `turn ${turn}: the result goes out between the reply's two runs of text`);
            assert.equal(textOf(sent[at]!) + textOf(sent[at + 2]!), long('REPLY'), `turn ${turn}: the two runs are the reply's text`);
            assert.equal(textOf(sent[at + 3]!), '[tool result moved during context repair]', `turn ${turn}: a placeholder stands where the result was`);
          }
          const bytes = JSON.stringify(sent
            .filter((m) => textOf(m).includes('REPLY') || m.content.some(isCall('call-1')) || m.content.some(isResult('call-1')))
            .map((m) => ({ participant: m.participant, content: m.content })));
          if (before && before.regions === regions) {
            let at = 0;
            while (at < bytes.length && bytes[at] === before.bytes[at]) at++;
            assert.ok(at === bytes.length && at === before.bytes.length,
              `turn ${turn}: the body's bytes are unchanged while its parts stay put (${regions}); they differ at ${at}: ` +
              `${JSON.stringify(before.bytes.slice(Math.max(0, at - 80), at + 120))} became ${JSON.stringify(bytes.slice(Math.max(0, at - 80), at + 120))}`);
            compared++;
            if (regions.includes('recent') && regions.includes('middle')) comparedSplit++;
          }
          before = { regions, bytes };
        }
        assert.ok(inside > 0, 'premise: the edge fell inside the reply');
        assert.ok(crossed > 0 && compared > 10 && comparedSplit > 0,
          `premise: the edge crossed the body (${crossed} turns), and turns were compared (${compared}), ${comparedSplit} of them with the body split`);
      } finally {
        await o.close();
      }
    });
  }
});

describe('a Responses reply stored in parts goes out of the middle in the item order the windows send', () => {
  const native = (block: ContentBlock, rawItem: Record<string, unknown>): ContentBlock => ({ ...block, rawItem }) as unknown as ContentBlock;
  for (const kind of KINDS) {
    for (const place of ['raw in the middle', 'in the recent window']) {
      it(`${kind}, ${place}: the reasoning and call items as minted, then the text as a message with no id or phase, then the call's output`, async () => {
        const o = await open({ kind, config: { headWindowTokens: 0, recentWindowTokens: 1_000_000 } });
        try {
          const said = long('REPLY');
          const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque' };
          const message = { type: 'message', id: 'msg_1', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: said }] };
          const fn = { type: 'function_call', id: 'fc_1', call_id: 'call-1', name: 'lookup', arguments: '{"q":"call-1"}' };
          o.add('u', [text('intro')]);
          const reply = o.add('a', [
            native({ type: 'redacted_thinking', data: 'opaque' } as unknown as ContentBlock, reasoning),
            native(text(said), message),
            native(call('call-1'), fn),
          ]);
          const [res] = o.add('u', [result('call-1', 'RESULT-MARK')]);
          o.add('u', [text(long('LATER', 4_000))]);
          o.add('a', [text('ok')]);
          if (place === 'raw in the middle') o.strategy.set({ recentWindowTokens: 300 });
          assert.ok(reply.length > 1, 'premise: the reply is stored in parts');
          const start = o.strategy.recentStart(o.view());
          assert.ok(place === 'raw in the middle' ? start > res! : start === 0, `premise: the reply renders ${place} (recent starts ${start})`);

          const compiled = (await o.manager.compile(BIG)).messages as Sent[];
          const items = new OpenAIResponsesFormatter().buildMessages(compiled as never, { participantMode: 'multiuser', assistantParticipant: 'a' } as never).messages as unknown as Array<Record<string, unknown>>;
          // From 0.11.0 the formatter marks a cache breakpoint with `cache_control` on the item, which its adapter
          // turns into the API's own field or takes off before it sends. Where kv-unified marks isn't this test's question.
          // Only that mark comes off: any other `cache_control` would be a stray one, and fails the comparison.
          const unmarked = items.map(({ cache_control: mark, ...item }) =>
            mark === undefined || isDeepStrictEqual(mark, { type: 'ephemeral' }) ? item : { ...item, cache_control: mark });
          assert.deepEqual(unmarked.slice(1, 5), [
            reasoning,
            fn,
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: said }] },
            { type: 'function_call_output', call_id: 'call-1', output: 'RESULT-MARK' },
          ]);
        } finally {
          await o.close();
        }
      });
    }
  }
});

describe('epoch 7 reprices a store holding a split message the middle now sends differently', () => {
  let seq = 0;
  const msg = (content: ContentBlock[], part?: number): StoredMessage =>
    ({ id: `m${++seq}`, sequence: seq, participant: 'u', content, timestamp: new Date(0), ...(part === undefined ? {} : { bodyGroupId: 'g', shardIndex: part }) }) as StoredMessage;
  const view = (messages: StoredMessage[]) => ({ getAll: () => messages }) as never;
  it("the predicate: a part holding a non-text block, or a part over the cap", () => {
    const reprices = AutobiographicalStrategy.CALIBRATION_EPOCH_REPRICES[7];
    assert.equal(typeof reprices, 'function');
    const at = (config: Record<string, unknown>) => new AutobiographicalStrategy(config as never);
    const split = (second: ContentBlock[]) => [msg([text('first part')], 0), msg(second, 1)];
    assert.equal(reprices!(split([text('x'), image('AAAA')]), at({}), view([])), true, 'a part holding an image');
    assert.equal(reprices!(split([text('x'), call('c')]), at({}), view([])), true, 'a part holding a call');
    assert.equal(reprices!(split([text('x')]), at({}), view([])), false, 'parts of text alone, no cap');
    assert.equal(reprices!(split([text(long('X', 8_000))]), at({ maxMessageTokens: 100 }), view([])), true, 'a part over the cap');
    assert.equal(reprices!(split([text('x')]), at({ maxMessageTokens: 100 }), view([])), false, 'parts under the cap');
    assert.equal(reprices!([msg([text('x'), image('AAAA')])], at({}), view([])), false, 'a message stored whole');
  });
  for (const [name, content, discarded] of [
    ['a split message holding an image: a multiplier from epoch 6 is discarded', () => [text(long('DOC')), image('AAAA')], true],
    ['split messages of text alone: a multiplier from epoch 6 is kept, re-stamped', () => [text(long('DOC'))], false],
  ] as const) {
    it(name, async () => {
      const first = await open();
      const parts = first.add('u', content());
      assert.ok(parts.length > 1 && parts.every((k) => !!first.all()[k]!.bodyGroupId), 'the message is stored in parts');
      first.add('a', [text('ok')]);
      await first.manager.compile(BIG);
      type Calibration = { _calibration: number; calibrationStateId: string; store: { setStateJson(id: string, v: unknown): void; getStateJson(id: string): unknown } };
      const internals = (o: { strategy: unknown }) => o.strategy as Calibration;
      internals(first).store.setStateJson(internals(first).calibrationStateId, { multiplier: 0.8, at: 1, pricing: 6 });
      await first.close(false);
      const again = await open({ dir: first.dir });
      try {
        await again.manager.compile(BIG);
        if (discarded) {
          assert.equal(internals(again)._calibration, 1);
          assert.equal(again.manager.getRenderStats()!.calibration!.reset?.fromEpoch, 6);
        } else {
          assert.equal(internals(again)._calibration, 0.8);
          const saved = internals(again).store.getStateJson(internals(again).calibrationStateId) as { pricing?: number };
          assert.equal(saved.pricing, AutobiographicalStrategy.CALIBRATION_PRICING_EPOCH);
        }
      } finally {
        await again.close();
      }
    });
  }
});
