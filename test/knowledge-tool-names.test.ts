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
/** The defaults before #142. */
const COLON_NAMES: KnowledgeOptions = {
  researchToolPrefixes: ['mcpl:', 'zulip:'], subagentToolPrefixes: ['subagent:'], lessonToolNames: ['lessons:create', 'lessons:update'],
};
const INSTRUCTION = {
  research: 'Summarize the research performed',
  subagent: 'Summarize the subagent work',
  lesson: 'Record what knowledge was captured',
  synthesis: 'Capture the reasoning and conclusions',
} as const;

function recordingMembrane() {
  const requests: string[] = [];
  return {
    requests,
    complete: async (request: unknown) => {
      requests.push(JSON.stringify(request));
      return { stopReason: 'end_turn', content: [{ type: 'text', text: `Summary ${requests.length} ${'word '.repeat(40)}` }], usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
}

async function open(path: string, options: KnowledgeOptions, tools: readonly string[]) {
  const membrane = recordingMembrane();
  const strategy = new KnowledgeStrategy(options);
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
      const { chunks } = manager.getStrategy() as unknown as { chunks: Array<{ tokens: number }> };
      assert.ok(chunks.length > 1, 'premise: the calls fill more than one chunk');
      assert.ok(chunks[0]!.tokens >= 800, `the first chunk closes at 800 tokens, not at dialogue's 600: ${chunks[0]!.tokens}`);
    } finally {
      await manager.close();
    }
  });
});

describe('KnowledgeStrategy reopens a store whose summaries were cut under other tool names', () => {
  const TOOLS = ['mcpl--gitlab--search', 'subagent--spawn', 'lessons--create', 'workspace--read'];
  const BUDGET = { maxTokens: 9000, reserveForResponse: 500 };

  for (const [mode, config] of FOLDING_MODES) {
    it(`${mode}: it opens, compiles as before the reopen, and folds what comes next by phase`, async () => {
      const phases = new Set<string | undefined>();
      for (const seed of [1, 2, 3]) {
        const path = join(dir, `store-${opened++}`);
        const options: KnowledgeOptions = { ...CONFIG, headWindowTokens: 300, recentWindowTokens: 1500, ...config };
        let state = seed * 7919;
        const random = (): number => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
        let calls = 0;
        const work = (manager: ContextManager, turns: number): void => {
          for (let i = 0; i < turns; i++) {
            if (random() < 0.6) call(manager, `c${calls++}`, TOOLS[Math.floor(random() * TOOLS.length)]!, 20 + Math.floor(random() * 80));
            else talk(manager, 15 + Math.floor(random() * 40));
          }
        };

        const first = await open(path, { ...options, ...COLON_NAMES }, TOOLS);
        for (let round = 0; round < 10; round++) {
          work(first.manager, 10);
          await first.manager.compile(BUDGET);
          await settle(first.manager);
        }
        const sent = await sentBy(first.manager, BUDGET);
        const written = first.manager.getSummariesInRange({}).map((s) => s.id);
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
