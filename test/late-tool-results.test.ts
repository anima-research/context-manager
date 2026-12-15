import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager, KnowledgeStrategy } from '../src/index.js';
import type { AutobiographicalOptions } from '../src/index.js';
import { lateResultsAsText } from '../src/normalize-tool-messages.js';
import type { Chunk } from '../src/strategies/autobiographical.js';

// #354: parallel calls answered one result to a message, with a chunk ending
// between the results. The later results' call isn't in their chunk's
// request, and the request used to drop them.

const STORE = './test-late-tool-results';
const clean = () => rmSync(STORE, { recursive: true, force: true });
after(clean);

const RESULTS = [1, 2, 3, 4, 5, 6];
const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const long = (label: string, n: number) => `${label} ${'some plain words about the day '.repeat(n)}`;
const use = (id: string, input: unknown = { path: `${id}.txt` }) => ({ type: 'tool_use', id, name: 'read_file', input }) as ContentBlock;
const result = (id: string, content: string | ContentBlock[], extra = {}) => ({ type: 'tool_result', toolUseId: id, content, ...extra }) as ContentBlock;

/** Runs compression to its end over six parallel calls; returns the requests that got a summary. */
async function compress(
  Strategy: typeof AutobiographicalStrategy,
  options: AutobiographicalOptions = {},
  { refuse, turnAfterFirst = false }: { refuse?: (sent: string) => boolean; turnAfterFirst?: boolean } = {},
) {
  clean();
  const answered: string[] = [];
  const membrane = {
    complete: async (request: NormalizedRequest) => {
      const sent = request.messages.flatMap((m) => m.content)
        .map((b) => (b.type === 'text' ? b.text : JSON.stringify(b))).join('\n');
      if (refuse?.(sent)) return { stopReason: 'refusal', content: [], usage: { inputTokens: 1, outputTokens: 0 } };
      answered.push(sent);
      return { stopReason: 'end_turn', content: [text(`memory ${answered.length}.`)], usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const strategy = new Strategy({
    compressionModel: 'mock', targetChunkTokens: 400, headWindowTokens: 0, recentWindowTokens: 200, minChunkCharsForLLM: 0,
    l1HoldbackChunks: 0, hierarchical: true, mergeThreshold: 99, autoTickOnNewMessage: false, ...options,
  });
  const manager = await ContextManager.open({ path: STORE, strategy, membrane: membrane as never });
  manager.setToolDefinitions([{ name: 'read_file', description: 'read', inputSchema: { type: 'object' } }]);
  for (let i = 0; i < 4; i++) manager.addMessage(i % 2 ? 'agent' : 'user', [text(long(`turn-${i}`, 8))]);
  manager.addMessage('agent', RESULTS.map((i) => use(`call-${i}`)));
  for (const i of RESULTS) {
    manager.addMessage('user', [result(`call-${i}`, long(`result-${i}`, 30))]);
    if (turnAfterFirst && i === 1) manager.addMessage('user', [text('turn-9')]);
  }
  for (let i = 10; i < 40; i++) manager.addMessage(i % 2 ? 'agent' : 'user', [text(long(`turn-${i}`, 8))]);
  for (let i = 0; i < 100; i++) await manager.tick();
  const { chunks } = strategy as unknown as { chunks: Chunk[] };
  assert.ok(chunks.length > 0 && chunks.every((c) => c.compressed), 'premise: every chunk is compressed');
  const parted = chunks.filter((c) => c.messages.some((m) => m.content.some((b) => b.type === 'tool_result'))).length > 1;
  const l2 = manager.getSummariesInRange({ level: 2 }).map((s) => answered[Number(/memory (\d+)\./.exec(s.content)![1]) - 1]!);
  await manager.close();
  return { answered, parted, l2 };
}

const reached = (requests: string[]) => RESULTS.filter((i) =>
  requests.some((r) => r.includes(`result-${i} `) && r.includes(`call-${i}.txt`)));

describe('a tool result that lands in a later chunk than its call', () => {
  for (const [name, Strategy] of [['autobiographical', AutobiographicalStrategy], ['Knowledge', KnowledgeStrategy]] as const) {
    it(`reaches the summarizer with its call's name and input, under the ${name} chunker`, async () => {
      const { answered, parted } = await compress(Strategy);
      assert.ok(parted, 'premise: a chunk ends between the results');
      assert.deepEqual(reached(answered), RESULTS);
      assert.ok(answered.some((r) => r.includes('[Result from an earlier tool call: read_file {"path":"call-6.txt"}]')));
    });
  }

  it('reaches the merge over its own chunk\'s summary, whose request holds the raw messages', async () => {
    const { l2, parted } = await compress(AutobiographicalStrategy, { mergeThreshold: 2 });
    assert.ok(parted, 'premise: a chunk ends between the results');
    assert.ok(!l2.some((r) => r.includes('result-1 ') && r.includes('result-6 ')), 'premise: no merge covers every result');
    assert.deepEqual(reached(l2), RESULTS);
  });

  it('reaches the summarizer when split-stitch puts it in a later piece of the same chunk', async () => {
    const { answered, parted } = await compress(
      AutobiographicalStrategy,
      {
        targetChunkTokens: 3000, compressionSourceOnlyFallback: true, compressionSplitFallback: true, compressionRefusalCurveFallbacks: 0,
        compressionSplitMaxCallsPerChunk: 400, compressionSplitMaxCallsPer10Min: 400,
      },
      { turnAfterFirst: true, refuse: (sent) => new Set(sent.match(/(turn|result)-\d+/g)).size > 1 },
    );
    assert.ok(!parted, 'premise: one chunk holds every result');
    assert.deepEqual(reached(answered), RESULTS);
  });
});

describe('lateResultsAsText', () => {
  it('leaves an answered pair as it is, and keeps a late result\'s images and its error', () => {
    const image = { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' } } as unknown as ContentBlock;
    const pair = [{ participant: 'agent', content: [use('b')] }, { participant: 'user', content: [result('b', 'ok')] }];
    const late = { participant: 'user', content: [result('a', [text('half'), image], { isError: true })] };
    const out = lateResultsAsText([late, ...pair], [{ content: [use('a')] }, late, ...pair]);
    assert.deepEqual(out, [
      { participant: 'user', content: [text('[Error from an earlier tool call: read_file {"path":"a.txt"}]\n'), text('half'), image] },
      ...pair,
    ]);
  });

  it('names the id alone when two stored calls share it, and leaves a result no stored call has the id of', () => {
    const late = [{ participant: 'user', content: [result('a', 'x')] }];
    const shared = lateResultsAsText(late, [{ content: [use('a', 1), use('a', 2)] }]);
    assert.deepEqual(shared[0]!.content, [text('[Result from an earlier tool call: a]\n'), text('x')]);
    assert.deepEqual(lateResultsAsText(late, [{ content: [use('b')] }]), late);
  });
});
