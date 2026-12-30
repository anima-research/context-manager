/**
 * #142: KnowledgeStrategy reads the names agent-framework gives a tool
 * (`<module>--<tool>`, `mcpl--<server>--<tool>`) when it summarizes a chunk,
 * beside the older colon ones. They don't move a chunk's ends (#566), or bring
 * back a chunk held for its refusals.
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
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

/** `refuse` says which requests, as JSON, the model refuses. */
async function open(path: string, options: KnowledgeOptions, refuse: (request: string) => boolean = () => false) {
  const requests: string[] = [];
  const membrane = {
    complete: async (request: unknown) => {
      requests.push(JSON.stringify(request));
      if (refuse(requests.at(-1)!)) return { stopReason: 'refusal', content: [], usage: { inputTokens: 1, outputTokens: 0 } };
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

/** Each chunk's messages and tokens, and the L1 it is linked to. */
const chunksOf = (strategy: KnowledgeStrategy): Array<[string, number, string | undefined]> =>
  (strategy as unknown as { chunks: Array<{ messages: Array<{ id: string }>; tokens: number; summaryId?: string }> }).chunks
    .map((c) => [c.messages.map((m) => m.id).join(), c.tokens, c.summaryId]);
/** Each summary's sources and parent, by its id. */
const linksOf = (manager: ContextManager) => Object.fromEntries(manager.getSummariesInRange({}).map(({ id }) => {
  const { sourceIds, mergedInto } = manager.getSummary(id)!;
  return [id, [sourceIds, mergedInto]];
}));
const copyOf = (path: string): string => {
  const copy = newPath();
  cpSync(path, copy, { recursive: true });
  return copy;
};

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
    ['a decision ahead of a search', 'synthesis', (m) => { call(m, 'c0', SEARCH); m.addMessage('Claude', [text(DECISION), use('c1', SEARCH)]); m.addMessage('User', [result('c1')]); }],
    ['a decision between two searches in one message', 'synthesis', (m) => { m.addMessage('Claude', [use('c0', SEARCH), text(DECISION), use('c1', SEARCH)]); m.addMessage('User', [result('c0'), result('c1')]); }],
    ['blank text ahead of a search', 'research', (m) => { m.addMessage('Claude', [text(' \n'), use('c0', SEARCH)]); m.addMessage('User', [result('c0')]); }],
    ['text ahead of a subagent call', 'subagent', (m) => { m.addMessage('Claude', [text('I will split this up.'), use('c0', 'subagent--spawn')]); m.addMessage('User', [result('c0')]); }],
    ['text ahead of a lesson call', 'lesson', (m) => { m.addMessage('Claude', [text('Worth keeping.'), use('c0', 'lessons--create')]); m.addMessage('User', [result('c0')]); }],
    ['a decision after a subagent call in its message', 'synthesis', (m) => { m.addMessage('Claude', [use('c0', 'subagent--spawn'), text(DECISION)]); m.addMessage('User', [result('c0')]); }],
    ['a decision beside a subagent\'s result', 'synthesis', (m) => { m.addMessage('Claude', [use('c0', 'subagent--spawn')]); m.addMessage('User', [result('c0'), text(DECISION)]); }],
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

        // The same later work, on a copy by each set of names: neither sees the other's cuts.
        const next = work(8);
        const folded = [];
        for (const lists of [{}, COLON_NAMES]) {
          const copy = copyOf(path);
          let { manager, strategy, requests } = await open(copy, { ...options, ...lists });
          assert.deepEqual(await sentBy(manager), sent, `seed ${seed}: the first compile sends what the last one sent`);
          assert.deepEqual(chunksOf(strategy), chunks);
          await settle(manager);
          add(manager, next);
          await manager.compile(BUDGET);
          await settle(manager);
          await manager.compile(BUDGET);
          const later = { chunks: chunksOf(strategy), links: linksOf(manager) };
          for (const s of manager.getSummariesInRange({ level: 1 })) if (!lists.researchToolPrefixes && !written.includes(s.id)) phases.add(manager.getSummary(s.id)?.phaseType);
          await manager.close();
          folded.push(later);

          ({ manager, strategy, requests } = await open(copy, { ...options, ...(lists === COLON_NAMES ? {} : COLON_NAMES) }));
          await manager.compile(BUDGET);
          await settle(manager);
          assert.deepEqual([chunksOf(strategy), linksOf(manager), requests.length], [later.chunks, later.links, 0], 'the other names read the store the same');
          await manager.close();
        }
        assert.ok(folded[0]!.chunks.length > chunks.length, 'premise: the work after the reopen made new chunks');
        assert.deepEqual(folded[0], folded[1], `seed ${seed}: both cut, link and merge the same`);
      }
      for (const phase of ['research', 'subagent', 'synthesis']) assert.ok(phases.has(phase), `a new summary is tagged ${phase}: ${[...phases]}`);
    });
  }

  it('sizes a run of lesson calls as before', async () => {
    for (const lists of [{}, COLON_NAMES]) {
      const { manager, strategy } = await open(newPath(), { ...CONFIG, ...lists });
      for (const id of ['c0', 'c1', 'c2']) call(manager, id, 'lessons--create', 180);
      await manager.compile();
      // By the lesson limit it would close after the second pair.
      assert.equal(chunksOf(strategy).length, 1);
      await manager.close();
    }
  });
});

describe('KnowledgeStrategy leaves a chunk held that was refused before #142', () => {
  const run = async (manager: ContextManager): Promise<void> => {
    await manager.compile();
    for (let i = 0; i < 40; i++) await manager.tick();
    await manager.compile();
  };
  /** Opens the store, folds what it can, and says how many requests that took and how many refusal records are left. */
  const visit = async (path: string, options: KnowledgeOptions, refuse?: (request: string) => boolean) => {
    const { manager, strategy, requests } = await open(path, { ...CONFIG, ...options }, refuse);
    try {
      await run(manager);
      return { sent: requests.length, records: strategy.getCompressionQuarantineStatus().count, requests, chunks: chunksOf(strategy), links: linksOf(manager) };
    } finally {
      await manager.close();
    }
  };
  const counts = ({ sent, records }: { sent: number; records: number }) => [sent, records];
  const all = (): boolean => true;
  const refused = async (options: KnowledgeOptions): Promise<string> => {
    const path = newPath();
    const { manager } = await open(path, CONFIG);
    call(manager, 'c0', SEARCH);
    await manager.close();
    assert.deepEqual(counts(await visit(path, options, all)), [1, 1], 'premise: the chunk was refused');
    return path;
  };

  it('until its record is cleared, and then asks with the new prompt', async () => {
    const path = await refused(COLON_NAMES);
    for (let i = 0; i < 2; i++) assert.deepEqual(counts(await visit(path, {})), [0, 1]);
    const { manager, strategy, requests } = await open(path, CONFIG);
    await strategy.clearCompressionRefusalQuarantine();
    await run(manager);
    await manager.close();
    assert.equal(requests.length, 1);
    assert.ok(requests[0]!.includes(INSTRUCTION.research));
    assert.deepEqual(counts(await visit(path, {})), [0, 0]);
  });

  it('and one refused under the new prompt too', async () => {
    const path = await refused({});
    for (let i = 0; i < 2; i++) assert.deepEqual(counts(await visit(path, {})), [0, 1]);
  });

  it('until its request changes otherwise, as before', async () => {
    const path = await refused(COLON_NAMES);
    const changed = { compressionContextBudgetTokens: 150_000 };
    for (const lists of [COLON_NAMES, {}]) assert.deepEqual(counts(await visit(copyOf(path), { ...lists, ...changed }, all)), [1, 2]);
    assert.deepEqual(counts(await visit(path, { ...changed }, all)), [1, 2]);
    // Both requests have a record now, one under each prompt.
    for (const options of [{}, changed]) assert.deepEqual(counts(await visit(path, options)), [0, 2]);
  });

  it('at three records, with a source-only fallback, whose request holds the prompt too', async () => {
    const path = newPath();
    const { manager } = await open(path, CONFIG);
    call(manager, 'c0', SEARCH);
    await manager.close();
    const fallback = { compressionSourceOnlyFallback: true };
    const at = (budget: number) => ({ ...fallback, compressionContextBudgetTokens: budget });
    for (const budget of [100_000, 101_000]) await visit(path, { ...COLON_NAMES, ...at(budget) }, all);
    // One more try makes three, under whichever prompt.
    const upgraded = copyOf(path);
    assert.deepEqual(counts(await visit(upgraded, at(102_000), all)), [2, 3]);
    assert.deepEqual(counts(await visit(upgraded, at(103_000), all)), [0, 3]);
    await visit(path, { ...COLON_NAMES, ...at(102_000) }, all);
    for (const lists of [COLON_NAMES, {}]) assert.deepEqual(counts(await visit(path, { ...lists, ...at(103_000) })), [0, 3]);
  });

  /** Refuses the chunk holding the result `id` while asked for as discussion. */
  const refusesAsDiscussion = (id: string) => (request: string): boolean => request.includes(`Result ${id} `) && request.includes(INSTRUCTION.synthesis);

  it('so no merge spans it, and the store opens after a pin inside it', async () => {
    const path = newPath();
    const options = { mergeThreshold: 3 };
    const { manager } = await open(path, { ...CONFIG, ...options });
    for (const [id, name, words] of [['a', 'lessons--create', 540], ['b', SEARCH, 280], ['c', SEARCH, 280], ['d', 'lessons--create', 540]] as const) call(manager, id, name, words);
    await manager.close();
    const first = await visit(path, { ...options, ...COLON_NAMES }, refusesAsDiscussion('b'));
    assert.deepEqual([first.chunks.map(([, , l1]) => l1 !== undefined), first.records], [[true, false, true], 1], 'premise: only the middle chunk was refused');
    for (const lists of [COLON_NAMES, {}]) {
      const copy = copyOf(path);
      const second = await visit(copy, { ...options, ...lists }, refusesAsDiscussion('b'));
      assert.deepEqual([second.sent, second.records, second.links], [0, 1, first.links]);
      const pinning = await open(copy, { ...CONFIG, ...options, ...lists });
      const b = second.chunks[1]![0].split(',');
      pinning.manager.pinRange(b[0]!, b[1]!);
      await pinning.manager.close();
      assert.deepEqual((await visit(copy, { ...options, ...lists }, all)).links, first.links);
    }
  });

  it('so no L1 spans a pin in strict kv-unified', async () => {
    const [, strict] = FOLDING_MODES.find(([mode]) => mode === 'kv-unified')!;
    const path = newPath();
    const options = { ...strict, targetChunkTokens: 3000 } as KnowledgeOptions;
    const { manager } = await open(path, { ...CONFIG, ...options });
    call(manager, 'b', SEARCH, 1500);
    const pinned = manager.addMessage('User', [text('Pinned')]);
    call(manager, 'c', SEARCH, 1500);
    manager.pinRange(pinned, pinned);
    await manager.close();
    const first = await visit(path, { ...options, ...COLON_NAMES }, refusesAsDiscussion('b'));
    assert.deepEqual([first.chunks.length, first.records], [1, 1], 'premise: one chunk across the pin was refused');
    for (let i = 0; i < 2; i++) assert.deepEqual(counts(await visit(path, options, refusesAsDiscussion('b'))), [0, 1]);
  });
});
