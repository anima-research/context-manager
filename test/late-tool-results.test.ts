import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager, KnowledgeStrategy } from '../src/index.js';
import type { AutobiographicalOptions } from '../src/index.js';
import type { Chunk } from '../src/strategies/autobiographical.js';

// A chunk can end between a call and its result: between parallel results
// stored one to a message (#354), or inside a long reply stored in pieces,
// whose calls are on the first piece.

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
  { refuse, onFirst, turnAfterFirst = false, reply, held = 0 }:
    { refuse?: (sent: string) => boolean; onFirst?: (manager: ContextManager) => void; turnAfterFirst?: boolean; reply?: string; held?: number } = {},
) {
  clean();
  const answered: string[] = [];
  const membrane = {
    complete: async (request: NormalizedRequest) => {
      const sent = request.messages.flatMap((m) => m.content)
        .map((b) => (b.type === 'text' ? b.text : JSON.stringify(b))).join('\n');
      if (answered.length === 0) onFirst?.(manager);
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
  const calls = RESULTS.map((i) => use(`call-${i}`));
  const results = RESULTS.map((i) => result(`call-${i}`, long(`result-${i}`, 30)));
  manager.addMessage('agent', reply ? [text(reply), ...calls] : calls);
  for (const content of reply ? [results] : results.map((r) => [r])) {
    manager.addMessage('user', content);
    if (turnAfterFirst && content[0] === results[0]) manager.addMessage('user', [text('turn-9')]);
  }
  for (let i = 10; i < 40; i++) manager.addMessage(i % 2 ? 'agent' : 'user', [text(long(`turn-${i}`, 8))]);
  for (let i = 0; i < 100; i++) await manager.tick();
  const { chunks } = strategy as unknown as { chunks: Chunk[] };
  assert.ok(chunks.length > held, 'premise: there are chunks to compress');
  assert.equal(chunks.filter((c) => !c.compressed).length, held, 'chunks left raw');
  const holds = (c: Chunk, type: string) => c.messages.some((m) => m.content.some((b) => b.type === type));
  const parted = chunks.some((c) => holds(c, 'tool_result') && !holds(c, 'tool_use'));
  const l2 = manager.getSummariesInRange({ level: 2 }).map((s) => answered[Number(/memory (\d+)\./.exec(s.content)![1]) - 1]!);
  await manager.close();
  return { answered, parted, l2 };
}

const SPLIT: AutobiographicalOptions = {
  compressionSourceOnlyFallback: true, compressionSplitFallback: true, compressionRefusalCurveFallbacks: 0,
  compressionSplitMaxCallsPerChunk: 400, compressionSplitMaxCallsPer10Min: 4000,
};

const reached = (requests: string[]) => RESULTS.filter((i) =>
  requests.some((r) => r.includes(`result-${i} `) && r.includes(`call-${i}.txt`)));

describe('a tool result that lands in a later chunk than its call', () => {
  for (const [name, Strategy] of [['autobiographical', AutobiographicalStrategy], ['Knowledge', KnowledgeStrategy]] as const) {
    it(`reaches the summarizer with its call's name and input, under the ${name} chunker`, async () => {
      const { answered, parted } = await compress(Strategy);
      assert.ok(parted, 'premise: a chunk ends between the calls and a result');
      assert.deepEqual(reached(answered), RESULTS);
      assert.ok(answered.some((r) => r.includes('[Result from an earlier tool call: read_file {"path":"call-6.txt"}]')));
    });
  }

  it('reaches the summarizer when the reply that made the calls is long enough to be stored in pieces', async () => {
    const { answered, parted } = await compress(AutobiographicalStrategy, { adaptiveResolution: true }, { reply: long('reply', 300) });
    assert.ok(parted, 'premise: a chunk ends between the calls and a result');
    assert.deepEqual(reached(answered), RESULTS);
  });

  it('reaches the merge over its own chunk\'s summary, whose request holds the raw messages', async () => {
    const { l2, parted } = await compress(AutobiographicalStrategy, { mergeThreshold: 2 });
    assert.ok(parted, 'premise: a chunk ends between the calls and a result');
    assert.ok(!l2.some((r) => r.includes('result-1 ') && r.includes('result-6 ')), 'premise: no merge covers every result');
    assert.deepEqual(reached(l2), RESULTS);
  });

  it('reaches the summarizer when split-stitch puts it in a later piece of the same chunk', async () => {
    const { answered, parted } = await compress(
      AutobiographicalStrategy,
      { targetChunkTokens: 3000, ...SPLIT },
      { turnAfterFirst: true, refuse: (sent) => new Set(sent.match(/(turn|result)-\d+/g)).size > 1 },
    );
    assert.ok(!parted, 'premise: one chunk holds every result');
    assert.deepEqual(reached(answered), RESULTS);
  });

  it('reaches the source-only fallback, which sends copies of the messages', async () => {
    let refused = 0;
    const { answered, parted } = await compress(
      AutobiographicalStrategy, { compressionSourceOnlyFallback: true }, { refuse: (sent) => sent.includes('Recall memory') && ++refused > 0 });
    assert.ok(parted, 'premise: a chunk ends between the calls and a result');
    assert.ok(refused > 0, 'premise: requests with recalled memories are refused');
    assert.deepEqual(reached(answered), RESULTS);
  });

  it('reaches the summarizer when messages are removed during the run, and the store reads the rest anew', async () => {
    const { answered, parted } = await compress(AutobiographicalStrategy, {}, { onFirst: (manager) => {
      const last = manager.getAllMessages().at(-1)!.id;
      manager.removeMessages(last, last);
    } });
    assert.ok(parted, 'premise: a chunk ends between the calls and a result');
    assert.deepEqual(reached(answered), RESULTS);
  });

  // The refusal of a chunk over what its calls said must not follow their results into the next chunks.
  for (const [where, options, alsoRefused] of [
    ['the first request and a merge', { mergeThreshold: 2 }, () => false],
    ['the source-only fallback', { compressionSourceOnlyFallback: true }, (sent: string) => sent.includes('Recall memory')],
    ['a split piece', SPLIT, (sent: string) => new Set(sent.match(/result-\d+/g)).size > 1],
  ] as const) {
    it(`carries nothing a quarantined call said into ${where}`, async () => {
      const { answered, l2 } = await compress(AutobiographicalStrategy, options, { refuse: (sent) => sent.includes('.txt') || alsoRefused(sent), held: 1 });
      for (const i of RESULTS.slice(1)) {
        for (const requests of where.includes('merge') ? [answered, l2] : [answered]) {
          assert.ok(requests.some((r) => r.includes(`[Result from an earlier tool call: call-${i}]`) && r.includes(`result-${i} `)), `result ${i} is sent with its call's id`);
        }
      }
    });
  }
});
