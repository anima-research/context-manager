/**
 * #142: KnowledgeStrategy reads the names agent-framework gives a tool
 * (`<module>--<tool>`, `mcpl--<server>--<tool>`) when it summarizes a chunk,
 * beside the older colon ones. They don't move a chunk's ends (#566).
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
const newPath = (): string => join(dir, `store-${opened++}`);

const CONFIG: KnowledgeOptions = {
  compressionModel: 'test-model', targetChunkTokens: 400, summaryTargetTokens: 80, headWindowTokens: 0, recentWindowTokens: 0,
  autoTickOnNewMessage: false, l1HoldbackChunks: 0,
};
/** A host's own lists replace the defaults whole, so these give the behaviour before #142. */
const COLON_NAMES: KnowledgeOptions = {
  researchToolPrefixes: ['mcpl:', 'zulip:'], subagentToolPrefixes: ['subagent:'], lessonToolNames: ['lessons:create', 'lessons:update'],
};
const INSTRUCTION = {
  research: 'Summarize the research performed',
  subagent: 'Summarize the subagent work',
  lesson: 'Record what knowledge was captured',
  synthesis: 'Capture the reasoning and conclusions',
} as const;
const SEARCH = 'mcpl--gitlab--search';
const TOOLS = [SEARCH, 'subagent--spawn', 'lessons--create', 'workspace--read'];

async function open(path: string, options: KnowledgeOptions, refuse = false) {
  const requests: string[] = [];
  const membrane = {
    complete: async (request: unknown) => {
      requests.push(JSON.stringify(request));
      if (refuse) return { stopReason: 'refusal', content: [], usage: { inputTokens: 1, outputTokens: 0 } };
      return { stopReason: 'end_turn', content: [{ type: 'text', text: `Summary ${requests.length} ${'word '.repeat(40)}` }], usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const strategy = new KnowledgeStrategy(options);
  const manager = await ContextManager.open({ path, strategy, membrane: membrane as never });
  manager.setToolDefinitions(TOOLS.map((name) => ({ name, description: name, inputSchema: { type: 'object' } })) as never);
  return { manager, strategy, requests };
}

async function settle(manager: ContextManager): Promise<void> {
  for (let i = 0; i < 300 && !manager.isReady(); i++) await manager.tick();
  assert.ok(manager.isReady(), 'premise: compression finished');
}

const text = (value: string): ContentBlock => ({ type: 'text', text: value });
const use = (id: string, name: string): ContentBlock => ({ type: 'tool_use', id, name, input: { q: id } });
const result = (id: string, words = 60): ContentBlock => ({ type: 'tool_result', toolUseId: id, content: `Result ${id} ${'word '.repeat(words)}` });

function call(manager: ContextManager, id: string, name: string, words?: number): void {
  manager.addMessage('Claude', [use(id, name)]);
  manager.addMessage('User', [result(id, words)]);
}

/** The phase each new L1 was written with, by its tag, once its request is seen to hold that phase's prompt. */
async function phasesOf(options: KnowledgeOptions, write: (manager: ContextManager) => void): Promise<Array<string | undefined>> {
  const { manager, requests } = await open(newPath(), { ...CONFIG, ...options });
  try {
    write(manager);
    await manager.compile();
    await settle(manager);
    const tags = manager.getSummariesInRange({ level: 1 }).map((s) => manager.getSummary(s.id)?.phaseType);
    const asked = requests.map((r) => Object.entries(INSTRUCTION).filter(([, prompt]) => r.includes(prompt)).map(([phase]) => phase).join());
    assert.deepEqual(asked, tags, 'each summary has the prompt of its tag');
    return tags;
  } finally {
    await manager.close();
  }
}

describe('KnowledgeStrategy reads today\'s tool names', () => {
  for (const [name, phase] of [
    [SEARCH, 'research'],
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
    it(`summarizes ${name} calls with the ${phase} prompt and tag`, async () => {
      assert.deepEqual(await phasesOf({}, (m) => { call(m, 'c0', name); call(m, 'c1', name); }), [phase]);
    });
  }

  const DECISION = 'No. Keep the forecast confidential until Friday.';
  for (const [what, phase, write] of [
    ['text ahead of each call', 'research', (m) => {
      for (const id of ['c0', 'c1']) {
        m.addMessage('Claude', [text('Let me look that up.'), use(id, SEARCH)]);
        m.addMessage('User', [result(id)]);
      }
    }],
    ['calls by both their old and new names', 'research', (m) => { m.addMessage('Claude', [use('c0', 'mcpl:search')]); m.addMessage('Claude', [use('c1', SEARCH)]); m.addMessage('User', [result('c0'), result('c1')]); }],
    ['calls of two kinds', 'synthesis', (m) => { call(m, 'c0', SEARCH); call(m, 'c1', 'subagent--spawn'); }],
    ['calls of two kinds in one message', 'synthesis', (m) => { m.addMessage('Claude', [use('c0', SEARCH), use('c1', 'lessons--create')]); m.addMessage('User', [result('c0'), result('c1')]); }],
    ['a call no list knows', 'synthesis', (m) => { call(m, 'c0', SEARCH); call(m, 'c1', 'workspace--read'); }],
    ['a short decision between the calls', 'synthesis', (m) => { call(m, 'c0', SEARCH); m.addMessage('User', [text(DECISION)]); call(m, 'c1', SEARCH); }],
    ['the reply after the calls', 'synthesis', (m) => { call(m, 'c0', SEARCH); m.addMessage('Claude', [text('We should not publish these figures.')]); }],
    ['a decision beside a result', 'synthesis', (m) => { m.addMessage('Claude', [use('c0', SEARCH)]); m.addMessage('User', [result('c0'), text(DECISION)]); }],
    ['an image someone sent', 'synthesis', (m) => { call(m, 'c0', SEARCH); m.addMessage('User', [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'iVBORw0KGgo=' } }]); call(m, 'c1', SEARCH); }],
    ['a result whose call is elsewhere', 'synthesis', (m) => { m.addMessage('User', [result('gone')]); call(m, 'c0', SEARCH); }],
  ] as ReadonlyArray<[string, string, (m: ContextManager) => void]>) {
    it(`summarizes a chunk with ${what} as ${phase}`, async () => {
      assert.deepEqual(await phasesOf({}, write), [phase]);
    });
  }

  it('takes each list a host sets as it is, and today\'s names only for the others', async () => {
    for (const [options, phases] of [
      [{ researchToolPrefixes: ['find--'] }, ['synthesis', 'subagent', 'lesson', 'synthesis']],
      [{ researchToolPrefixes: [] }, ['synthesis', 'subagent', 'lesson', 'synthesis']],
      [{ subagentToolPrefixes: [] }, ['research', 'synthesis', 'lesson', 'synthesis']],
      [{ lessonToolNames: [] }, ['research', 'subagent', 'synthesis', 'synthesis']],
      [{ researchToolPrefixes: ['subagent--', 'workspace--'] }, ['synthesis', 'research', 'lesson', 'research']],
    ] as Array<[KnowledgeOptions, string[]]>) {
      const seen = [];
      for (const name of TOOLS) seen.push(...await phasesOf(options, (m) => call(m, 'c0', name)));
      assert.deepEqual(seen, phases, JSON.stringify(options));
    }
  });
});

describe('KnowledgeStrategy cuts its chunks as before #142', () => {
  /** Each chunk's messages and the L1 it is linked to. */
  const chunksOf = (strategy: KnowledgeStrategy): Array<[string, string | undefined]> =>
    (strategy as unknown as { chunks: Array<{ messages: Array<{ id: string }>; summaryId?: string }> }).chunks
      .map((c) => [c.messages.map((m) => m.id).join(), c.summaryId]);
  const BUDGET: TokenBudget = { maxTokens: 14_000, reserveForResponse: 500 };
  /** What a compile sends, but for its cache markers, which a reopen places anew. */
  const sentBy = async (manager: ContextManager) =>
    (await manager.compile(BUDGET)).messages.map(({ participant, content }) => ({ participant, content }));

  for (const [mode, config] of FOLDING_MODES) {
    it(`${mode}: a store written before opens the same, and what comes next is cut the same`, async () => {
      const phases = new Set<string | undefined>();
      for (const seed of [1, 2, 3]) {
        let state = seed * 7919;
        const random = (): number => (state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff;
        let calls = 0;
        const work = (rounds: number) => Array.from({ length: rounds }, () => {
          const name = TOOLS[Math.floor(random() * TOOLS.length)]!;
          const shape = random();
          const length = 1 + Math.floor(random() * 14);
          return { name, talk: shape < 0.4, ids: Array.from({ length }, () => `c${calls++}`), words: 20 + Math.floor(random() * 80) };
        });
        const add = (manager: ContextManager, rounds: ReturnType<typeof work>): void => {
          for (const { name, talk, ids, words } of rounds) {
            if (talk) for (const who of ['User', 'Claude']) manager.addMessage(who, [text(`Talk ${'word '.repeat(words)}`)]);
            else for (const id of ids) call(manager, id, name, words);
          }
        };
        const path = newPath();
        const options = { ...CONFIG, headWindowTokens: 300, recentWindowTokens: 1500, ...config } as KnowledgeOptions;
        const first = await open(path, { ...options, ...COLON_NAMES });
        for (let round = 0; round < 8; round++) {
          add(first.manager, work(4));
          await first.manager.compile(BUDGET);
          await settle(first.manager);
        }
        const sent = await sentBy(first.manager);
        const chunks = chunksOf(first.strategy);
        const written = first.manager.getSummariesInRange({}).map((s) => s.id);
        assert.ok(first.manager.getSummariesInRange({ level: 2 }).length > 0, 'premise: the store holds merged summaries');
        await first.manager.close();

        const next = work(8);
        const after: Array<ReturnType<typeof chunksOf>> = [];
        // The names as today, and then, in the same store, as before.
        for (const lists of [{}, COLON_NAMES]) {
          const { manager, strategy, requests } = await open(path, { ...options, ...lists });
          try {
            if (after.length === 0) {
              assert.deepEqual(await sentBy(manager), sent, `seed ${seed}: the first compile sends what the last one sent`);
              assert.deepEqual(chunksOf(strategy), chunks);
              await settle(manager);
              add(manager, next);
            }
            await manager.compile(BUDGET);
            await settle(manager);
            await manager.compile(BUDGET);
            after.push(chunksOf(strategy));
            if (after.length === 2) assert.equal(requests.length, 0, 'nothing is summarized again');
            for (const s of manager.getSummariesInRange({ level: 1 })) if (!written.includes(s.id)) phases.add(manager.getSummary(s.id)?.phaseType);
          } finally {
            await manager.close();
          }
        }
        assert.ok(after[0]!.length > chunks.length, 'premise: the work after the reopen made new chunks');
        assert.deepEqual(after[1], after[0], `seed ${seed}: the old names cut and link the same chunks`);
      }
      for (const phase of ['research', 'subagent', 'synthesis']) assert.ok(phases.has(phase), `a new summary is tagged ${phase}: ${[...phases]}`);
    });
  }

  it('sends a chunk refused under the old prompt again, and its success clears the refusal record', async () => {
    const path = newPath();
    const first = await open(path, { ...CONFIG, ...COLON_NAMES }, true);
    call(first.manager, 'c0', SEARCH);
    await first.manager.compile();
    for (let i = 0; i < 20; i++) await first.manager.tick();
    assert.equal(first.strategy.getCompressionQuarantineStatus().count, 1, 'premise: the chunk was refused');
    await first.manager.close();
    for (const [lists, sends, left] of [[COLON_NAMES, 0, 1], [{}, 1, 0]] as const) {
      const { manager, strategy, requests } = await open(path, { ...CONFIG, ...lists });
      try {
        await manager.compile();
        for (let i = 0; i < 20; i++) await manager.tick();
        assert.deepEqual([requests.length, strategy.getCompressionQuarantineStatus().count], [sends, left]);
      } finally {
        await manager.close();
      }
    }
  });
});
