/**
 * #142: KnowledgeStrategy's default tool names are the ones agent-framework
 * gives a tool (`<module>--<tool>`, `mcpl--<server>--<tool>`), beside the
 * older colon ones, and a store written under other names opens as it was.
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { ContextManager, KnowledgeStrategy } from '../src/index.js';
import type { KnowledgeOptions, TokenBudget } from '../src/types/index.js';
import { FOLDING_MODES } from './_harness/folding-modes.js';

const dir = mkdtempSync(join(tmpdir(), 'cm-knowledge-tool-names-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let opened = 0;

const CONFIG: KnowledgeOptions = {
  compressionModel: 'test-model', targetChunkTokens: 400, summaryTargetTokens: 80, headWindowTokens: 0, recentWindowTokens: 0,
  autoTickOnNewMessage: false, l1HoldbackChunks: 0, minChunkCharsForLLM: 0,
};
/** Cuts chunks as before #142, and like that version puts no `chunkRules` on its L1s. */
class EarlierKnowledgeStrategy extends KnowledgeStrategy {
  protected override get chunkRules(): undefined { return undefined; }
}
const INSTRUCTION = {
  research: 'Summarize the research performed',
  subagent: 'Summarize the subagent work',
  lesson: 'Record what knowledge was captured',
  synthesis: 'Capture the reasoning and conclusions',
} as const;

function recordingMembrane(refuse?: string) {
  const requests: string[] = [];
  return {
    requests,
    complete: async (request: unknown) => {
      requests.push(JSON.stringify(request));
      if (refuse && requests.at(-1)!.includes(refuse)) return { stopReason: 'refusal', content: [], usage: { inputTokens: 1, outputTokens: 0 } };
      return { stopReason: 'end_turn', content: [{ type: 'text', text: `Summary ${requests.length} ${'word '.repeat(40)}` }], usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
}

async function open(path: string, options: KnowledgeOptions, tools: readonly string[], Strategy = KnowledgeStrategy, refuse?: string) {
  const membrane = recordingMembrane(refuse);
  const strategy = new Strategy(options);
  const manager = await ContextManager.open({ path, strategy, membrane: membrane as never });
  manager.setToolDefinitions(tools.map((name) => ({ name, description: name, inputSchema: { type: 'object' } })) as never);
  return { manager, requests: membrane.requests };
}

/** What a compile sends, but for its cache markers, which a reopen places anew. */
async function sentBy(manager: ContextManager, budget: TokenBudget) {
  return (await manager.compile(budget)).messages.map(({ participant, content }) => ({ participant, content }));
}

async function settle(manager: ContextManager): Promise<void> {
  for (let i = 0; i < 300 && !manager.isReady(); i++) await manager.tick();
  assert.ok(manager.isReady(), 'premise: compression finished');
}

function call(manager: ContextManager, id: string, name: string, words: number): void {
  manager.addMessage('Claude', [{ type: 'tool_use', id, name, input: { q: id } } as ContentBlock]);
  manager.addMessage('User', [{ type: 'tool_result', toolUseId: id, content: `Result ${id} ${'word '.repeat(words)}` } as ContentBlock]);
}

/** Two calls in one message, or in two, answered together. */
function parallelCalls(manager: ContextManager, id: string, names: readonly string[], together: boolean): void {
  const uses = names.map((name, i) => ({ type: 'tool_use', id: `${id}-${i}`, name, input: {} }) as ContentBlock);
  for (const content of together ? [uses] : uses.map((use) => [use])) manager.addMessage('Claude', content);
  manager.addMessage('User', names.map((_, i) => ({ type: 'tool_result', toolUseId: `${id}-${i}`, content: `Result ${id}-${i} ${'word '.repeat(60)}` }) as ContentBlock));
}

function talk(manager: ContextManager, words: number): void {
  manager.addMessage('User', [{ type: 'text', text: `Question ${'word '.repeat(words)}` }]);
  manager.addMessage('Claude', [{ type: 'text', text: `Answer ${'word '.repeat(words)}` }]);
}

describe('KnowledgeStrategy default tool names', () => {
  for (const [name, phase] of [
    ['mcpl--gitlab--search', 'research'],
    ['zulip--fetch_messages', 'research'], // a server whose toolPrefix is `zulip`
    ['subagent--spawn', 'subagent'],
    ['subagent--return', 'subagent'],
    ['lessons--create', 'lesson'],
    ['lessons--update', 'lesson'],
    ['mcpl:search', 'research'],
    ['zulip:fetch_messages', 'research'],
    ['subagent:spawn', 'subagent'],
    ['lessons:create', 'lesson'],
    ['lessons:update', 'lesson'],
    ['lessons--query', 'synthesis'],
    ['workspace--read', 'synthesis'],
  ] as const) {
    it(`summarizes a ${name} call with the ${phase} instruction`, async () => {
      const { manager, requests } = await open(join(dir, `store-${opened++}`), CONFIG, [name]);
      try {
        call(manager, 'c0', name, 60);
        await manager.compile();
        await settle(manager);
        assert.equal(requests.length, 1);
        assert.deepEqual(Object.entries(INSTRUCTION).filter(([, text]) => requests[0]!.includes(text)).map(([p]) => p), [phase]);
        const [l1] = manager.getSummariesInRange({ level: 1 });
        assert.equal(manager.getSummary(l1!.id)?.phaseType, phase);
      } finally {
        await manager.close();
      }
    });
  }

  it('lets a chunk of research calls run to twice targetChunkTokens', async () => {
    const { manager } = await open(join(dir, `store-${opened++}`), CONFIG, ['mcpl--gitlab--search']);
    try {
      for (let i = 0; i < 12; i++) call(manager, `c${i}`, 'mcpl--gitlab--search', 100);
      await manager.compile();
      const { chunks } = manager.getStrategy() as unknown as { chunks: Array<{ tokens: number; messages: unknown[] }> };
      assert.ok(chunks.length > 1, 'premise: the calls fill more than one chunk');
      const { tokens, messages } = chunks[0]!;
      const pair = tokens / (messages.length / 2); // every call and result is about as long
      assert.ok(tokens >= 800 && tokens - pair < 800, `the first chunk closes at the first pair past 800 tokens: ${tokens}, ${pair} a pair`);
    } finally {
      await manager.close();
    }
  });

  it('takes each list a host sets in place of its default, an empty one too', async () => {
    const TOOLS = ['mcpl--gitlab--search', 'find--papers', 'subagent--spawn', 'lessons--create'];
    const cases: Array<[KnowledgeOptions, string[]]> = [
      [{ researchToolPrefixes: ['find--'] }, ['synthesis', 'research', 'subagent', 'lesson']],
      [{ researchToolPrefixes: [] }, ['synthesis', 'synthesis', 'subagent', 'lesson']],
      [{ subagentToolPrefixes: [] }, ['research', 'synthesis', 'synthesis', 'lesson']],
      [{ lessonToolNames: [] }, ['research', 'synthesis', 'subagent', 'synthesis']],
    ];
    for (const [options, phases] of cases) {
      const seen: string[] = [];
      for (const name of TOOLS) {
        const manager = await ContextManager.open({ path: join(dir, `store-${opened++}`), strategy: new KnowledgeStrategy({ ...CONFIG, ...options }) });
        try {
          call(manager, 'c0', name, 60);
          await manager.compile();
          seen.push((manager.getStrategy() as unknown as { chunks: Array<{ phaseType: string }> }).chunks[0]!.phaseType);
        } finally {
          await manager.close();
        }
      }
      assert.deepEqual(seen, phases, JSON.stringify(options));
    }
  });

  it('sends a short exchange between two research calls to the summarizer, with the work after it', async () => {
    const { minChunkCharsForLLM: _, ...config } = CONFIG;
    const { manager, requests } = await open(join(dir, `store-${opened++}`), config, ['mcpl--gitlab--search']);
    try {
      call(manager, 'c0', 'mcpl--gitlab--search', 60);
      manager.addMessage('User', [{ type: 'text', text: 'Should I publish these figures?' }]);
      manager.addMessage('Claude', [{ type: 'text', text: 'No. Keep the forecast confidential until Friday.' }]);
      call(manager, 'c1', 'mcpl--gitlab--search', 60);
      await manager.compile();
      await settle(manager);
      assert.equal(requests.length, 2);
      assert.ok(requests[1]!.includes('confidential until Friday') && requests[1]!.includes('Result c1') && !requests[1]!.includes('Result c0'));
      assert.ok(!JSON.stringify((await manager.compile()).messages).includes('Nothing happened worth remembering'));
    } finally {
      await manager.close();
    }
  });

  it('keeps a call and its result in one request when its reply was sharded', async () => {
    const { manager, requests } = await open(join(dir, `store-${opened++}`),
      { ...CONFIG, adaptiveResolution: true, maxSynthesisChunkTokens: 1600 }, ['mcpl--gitlab--search']);
    try {
      manager.addMessage('Claude', [
        { type: 'text', text: 'This is the report. '.repeat(180) },
        { type: 'tool_use', id: 'c0', name: 'mcpl--gitlab--search', input: { q: 'UNIQUE-INPUT' } } as ContentBlock,
      ]);
      manager.addMessage('User', [{ type: 'tool_result', toolUseId: 'c0', content: 'UNIQUE-PAYLOAD' } as ContentBlock]);
      assert.ok(manager.getAllMessages().length > 2, 'premise: the reply was sharded, its call on the first shard');
      await manager.compile();
      await settle(manager);
      assert.equal(requests.length, 1);
      assert.ok(requests[0]!.includes('UNIQUE-INPUT') && requests[0]!.includes('UNIQUE-PAYLOAD'));
    } finally {
      await manager.close();
    }
  });

  it('holds only its own chunk together for a call that is never answered', async () => {
    const { manager } = await open(join(dir, `store-${opened++}`), CONFIG, ['mcpl--gitlab--search']);
    try {
      manager.addMessage('Claude', [{ type: 'tool_use', id: 'lost', name: 'mcpl--gitlab--search', input: {} } as ContentBlock]);
      for (let i = 0; i < 4; i++) talk(manager, 100);
      call(manager, 'c0', 'mcpl--gitlab--search', 60);
      talk(manager, 100);
      await manager.compile();
      const { chunks } = manager.getStrategy() as unknown as { chunks: Array<{ phaseType: string; messages: unknown[] }> };
      assert.deepEqual(chunks.map((c) => c.phaseType), ['synthesis', 'synthesis', 'research', 'synthesis']);
    } finally {
      await manager.close();
    }
  });
});

/** Each chunk's length and the L1 it is linked to. */
function chunkLinks(manager: ContextManager): Array<[number, string | undefined]> {
  const { chunks } = manager.getStrategy() as unknown as { chunks: Array<{ messages: unknown[]; summaryId?: string }> };
  return chunks.map((c) => [c.messages.length, c.summaryId]);
}

describe('KnowledgeStrategy reopens a store whose summaries it cut itself', () => {
  it('keeps every chunk under its L1, also after an edit or another minChunkCharsForLLM made a thin run thick', async () => {
    const path = join(dir, `store-${opened++}`);
    const { minChunkCharsForLLM: _, ...config } = CONFIG;
    const first = await open(path, config, ['mcpl--gitlab--search']);
    let short: string;
    for (let i = 0; i < 24; i++) {
      call(first.manager, `c${i}`, 'mcpl--gitlab--search', 100);
      if (i % 8 !== 7) continue;
      short = first.manager.addMessage('User', [{ type: 'text', text: 'Should I publish?' }]);
      first.manager.addMessage('Claude', [{ type: 'text', text: 'No.' }]);
    }
    call(first.manager, 'last', 'mcpl--gitlab--search', 100);
    await first.manager.compile();
    await settle(first.manager);
    const links = chunkLinks(first.manager);
    assert.ok(links.length > 3 && links.every(([, l1]) => l1), 'premise: every chunk has its L1');
    await first.manager.close();
    for (const edit of [false, true]) {
      const { manager } = await open(path, edit ? config : { ...config, minChunkCharsForLLM: 0 }, ['mcpl--gitlab--search']);
      try {
        if (edit) manager.editMessage(short!, [{ type: 'text', text: 'Should I publish? ' + 'word '.repeat(50) }]);
        await manager.compile();
        const now = chunkLinks(manager);
        assert.deepEqual(now.map(([length]) => length), links.map(([length]) => length));
        if (!edit) assert.deepEqual(now, links);
      } finally {
        await manager.close();
      }
    }
  });
});

describe('KnowledgeStrategy reopens a store whose summaries were cut before #142', () => {
  it('cuts under an L1 as before, though the chunk ahead of it has no L1 and now counts as research', async () => {
    const path = join(dir, `store-${opened++}`);
    const TOOL = ['mcpl--gitlab--search'];
    const first = await open(path, CONFIG, TOOL, EarlierKnowledgeStrategy, 'UNIQUE-REFUSED');
    const ids = ['a', 'b', 'c'];
    for (const id of ids) first.manager.addMessage('Claude', [{ type: 'tool_use', id, name: TOOL[0], input: { q: 'UNIQUE-REFUSED' } } as ContentBlock]);
    for (const id of ids) first.manager.addMessage('User', [{ type: 'tool_result', toolUseId: id, content: 'word '.repeat(id === 'a' ? 600 : 20) } as ContentBlock]);
    for (let i = 0; i < 6; i++) talk(first.manager, 40);
    await first.manager.compile();
    for (let i = 0; i < 40 && !first.manager.isReady(); i++) await first.manager.tick();
    const links = chunkLinks(first.manager);
    assert.ok(!links[0]![1] && links[1]![1], `premise: only the first chunk was refused: ${JSON.stringify(links)}`);
    await first.manager.close();
    const { manager } = await open(path, CONFIG, TOOL);
    try {
      await manager.compile();
      assert.deepEqual(chunkLinks(manager).filter(([, l1]) => l1), links.filter(([, l1]) => l1));
    } finally {
      await manager.close();
    }
  });

  const TOOLS = ['mcpl--gitlab--search', 'subagent--spawn', 'lessons--create', 'workspace--read'];
  const BUDGET = { maxTokens: 9000, reserveForResponse: 500 };

  for (const [mode, config] of FOLDING_MODES) {
    it(`${mode}: it opens, compiles as before the reopen, and folds what comes next by phase`, async () => {
      const phases = new Set<string | undefined>();
      // A host that set one list has the other two change under it.
      for (const [seed, lists] of [[1, {}], [2, {}], [3, { researchToolPrefixes: ['mcpl--'] }], [4, { researchToolPrefixes: ['mcpl--'] }]] as const) {
        const path = join(dir, `store-${opened++}`);
        const options = { ...CONFIG, headWindowTokens: 300, recentWindowTokens: 1500, ...config, ...lists } as KnowledgeOptions;
        let state = seed * 7919;
        const random = (): number => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
        let calls = 0;
        const work = (manager: ContextManager, turns: number): void => {
          for (let i = 0; i < turns; i++) {
            const tool = (): string => TOOLS[Math.floor(random() * TOOLS.length)]!;
            const shape = random();
            if (shape < 0.45) call(manager, `c${calls++}`, tool(), 20 + Math.floor(random() * 80));
            else if (shape < 0.6) parallelCalls(manager, `c${calls++}`, [tool(), tool()], shape < 0.52);
            else {
              // A call that is never answered.
              if (shape < 0.65) manager.addMessage('Claude', [{ type: 'tool_use', id: `c${calls++}`, name: tool(), input: {} } as ContentBlock]);
              talk(manager, 15 + Math.floor(random() * 40));
            }
          }
        };

        const first = await open(path, options, TOOLS, EarlierKnowledgeStrategy);
        for (let round = 0; round < 10; round++) {
          work(first.manager, 10);
          await first.manager.compile(BUDGET);
          await settle(first.manager);
        }
        const sent = await sentBy(first.manager, BUDGET);
        const written = first.manager.getSummariesInRange({}).map((s) => s.id);
        const used = new Map(first.manager.getAllMessages().map((m) => [m.id, m.content.flatMap((b) => b.type === 'tool_use' ? [b.name] : [])]));
        const l1s = first.manager.getSummariesInRange({ level: 1 }).map((s) => first.manager.getSummary(s.id)!);
        assert.ok(l1s.every((s) => s.chunkRules === undefined && (seed > 2 || s.phaseType === 'synthesis')), 'premise: every summary was written by the earlier rules');
        assert.ok(l1s.some((s) => new Set(s.sourceIds.flatMap((id) => used.get(id)!)).size > 1), 'premise: one spans calls that are different phases now');
        assert.ok(first.manager.getSummariesInRange({ level: 2 }).length > 0, 'premise: the store holds merged summaries');
        await first.manager.close();

        const { manager, requests } = await open(path, options, TOOLS);
        try {
          assert.deepEqual(await sentBy(manager, BUDGET), sent, `seed ${seed}: the first compile sends what the last one sent`);
          await settle(manager);
          assert.equal(requests.length, 0, `seed ${seed}: nothing is summarized again`);
          assert.deepEqual(manager.getSummariesInRange({}).map((s) => s.id), written);
          work(manager, 12);
          await manager.compile(BUDGET);
          await settle(manager);
          await manager.compile(BUDGET);
          for (const s of manager.getSummariesInRange({ level: 1 })) if (!written.includes(s.id)) phases.add(manager.getSummary(s.id)?.phaseType);
        } finally {
          await manager.close();
        }
      }
      assert.ok(phases.has('research') && phases.has('subagent') && phases.has('lesson'), `new summaries carry their phases: ${[...phases]}`);
    });
  }
});
