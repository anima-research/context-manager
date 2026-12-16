import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { rmSync, existsSync } from 'node:fs';
import { ContextManager, KnowledgeStrategy } from '../src/index.js';
import type { ContentBlock } from '@animalabs/membrane';
import type { SummaryEntry } from '../src/types/index.js';

const TEST_STORE_PATH = './test-knowledge-store';

function cleanup() {
  if (existsSync(TEST_STORE_PATH)) {
    rmSync(TEST_STORE_PATH, { recursive: true, force: true });
  }
}

// Helper to access protected state via the strategy instance
function getStrategyState(strategy: KnowledgeStrategy) {
  // Access protected fields for testing via property access
  const s = strategy as any;
  return {
    chunks: s.chunks as Array<{
      index: number;
      startIndex: number;
      endIndex: number;
      messages: any[];
      tokens: number;
      compressed: boolean;
      summaryId?: string;
      phaseType?: string;
    }>,
    summaries: s.summaries as SummaryEntry[],
    compressionQueue: s.compressionQueue as number[],
  };
}

describe('KnowledgeStrategy', () => {
  before(() => cleanup());
  after(() => cleanup());

  describe('Phase Classification', () => {
    it('should classify research tool messages as research', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 100,
        recentWindowTokens: 50,
        researchToolPrefixes: ['mcpl:', 'zulip:'],
      });

      const manager = await ContextManager.open({
        path: TEST_STORE_PATH,
        strategy,
      });

      // Research phase: tool_use with mcpl: prefix
      manager.addMessage('Claude', [{
        type: 'tool_use',
        id: 'tu1',
        name: 'mcpl:search',
        input: { query: 'test' },
      }]);
      manager.addMessage('User', [{
        type: 'tool_result',
        toolUseId: 'tu1',
        content: 'Found 3 results',
      }]);

      // Synthesis phase: plain dialogue
      manager.addMessage('Claude', [{ type: 'text', text: 'Based on the results...' }]);
      manager.addMessage('User', [{ type: 'text', text: 'What do you think?' }]);

      // More research
      manager.addMessage('Claude', [{
        type: 'tool_use',
        id: 'tu2',
        name: 'zulip:fetch_messages',
        input: { stream: 'general' },
      }]);
      manager.addMessage('User', [{
        type: 'tool_result',
        toolUseId: 'tu2',
        content: 'Messages fetched',
      }]);

      // Pad to push messages out of recent window
      for (let i = 0; i < 8; i++) {
        manager.addMessage('User', [{ type: 'text', text: `Padding message ${i} ${'x'.repeat(20)}` }]);
      }

      // Force chunk rebuild by compiling
      await manager.compile();

      const state = getStrategyState(strategy);
      // Should have created chunks with phase types
      const researchChunks = state.chunks.filter(c => c.phaseType === 'research');
      const synthesisChunks = state.chunks.filter(c => c.phaseType === 'synthesis');

      assert.ok(researchChunks.length > 0, 'Should have at least one research chunk');
      assert.ok(synthesisChunks.length > 0, 'Should have at least one synthesis chunk');
      manager.close();
    });

    it('should classify lesson tool messages as lesson', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 100,
        recentWindowTokens: 50,
        lessonToolNames: ['lessons:create'],
      });

      const manager = await ContextManager.open({
        path: TEST_STORE_PATH,
        strategy,
      });

      // Lesson phase
      manager.addMessage('Claude', [{
        type: 'tool_use',
        id: 'tu1',
        name: 'lessons:create',
        input: { title: 'Test Lesson' },
      }]);
      manager.addMessage('User', [{
        type: 'tool_result',
        toolUseId: 'tu1',
        content: 'Lesson created',
      }]);

      // Pad
      for (let i = 0; i < 8; i++) {
        manager.addMessage('User', [{ type: 'text', text: `Padding ${i} ${'x'.repeat(20)}` }]);
      }

      await manager.compile();
      const state = getStrategyState(strategy);
      const lessonChunks = state.chunks.filter(c => c.phaseType === 'lesson');
      assert.ok(lessonChunks.length > 0, 'Should have at least one lesson chunk');
      manager.close();
    });

    it('should classify subagent tool messages as subagent', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 100,
        recentWindowTokens: 50,
        subagentToolPrefixes: ['subagent:'],
      });

      const manager = await ContextManager.open({
        path: TEST_STORE_PATH,
        strategy,
      });

      manager.addMessage('Claude', [{
        type: 'tool_use',
        id: 'tu1',
        name: 'subagent:spawn',
        input: { task: 'research' },
      }]);
      manager.addMessage('User', [{
        type: 'tool_result',
        toolUseId: 'tu1',
        content: 'Subagent result',
      }]);

      for (let i = 0; i < 8; i++) {
        manager.addMessage('User', [{ type: 'text', text: `Padding ${i} ${'x'.repeat(20)}` }]);
      }

      await manager.compile();
      const state = getStrategyState(strategy);
      const subagentChunks = state.chunks.filter(c => c.phaseType === 'subagent');
      assert.ok(subagentChunks.length > 0, 'Should have at least one subagent chunk');
      manager.close();
    });

    it('should inherit tool phase for tool_result without tool_use', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 100,
        recentWindowTokens: 50,
      });

      const manager = await ContextManager.open({
        path: TEST_STORE_PATH,
        strategy,
      });

      // Research tool_use
      manager.addMessage('Claude', [{
        type: 'tool_use',
        id: 'tu1',
        name: 'mcpl:search',
        input: { query: 'test' },
      }]);
      // Standalone tool_result (no tool_use in same message) should inherit research
      manager.addMessage('User', [{
        type: 'tool_result',
        toolUseId: 'tu1',
        content: 'Search results',
      }]);

      for (let i = 0; i < 8; i++) {
        manager.addMessage('User', [{ type: 'text', text: `Padding ${i} ${'x'.repeat(20)}` }]);
      }

      await manager.compile();
      const state = getStrategyState(strategy);
      assert.ok(state.chunks.length > 0, 'premise: a chunk formed');
      assert.strictEqual(state.chunks[0].phaseType, 'research',
        'tool_result should inherit phase from preceding tool_use');
      manager.close();
    });

    it('should classify pure dialogue as synthesis', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 100,
        recentWindowTokens: 50,
      });

      const manager = await ContextManager.open({
        path: TEST_STORE_PATH,
        strategy,
      });

      manager.addMessage('User', [{ type: 'text', text: 'What do you think about X?' }]);
      manager.addMessage('Claude', [{ type: 'text', text: 'I think X is interesting because...' }]);
      manager.addMessage('User', [{ type: 'text', text: 'That makes sense. And Y?' }]);
      manager.addMessage('Claude', [{ type: 'text', text: 'Y connects to X through...' }]);

      for (let i = 0; i < 30; i++) {
        manager.addMessage('User', [{ type: 'text', text: `Padding ${i} ${'x'.repeat(20)}` }]);
      }

      await manager.compile();
      const state = getStrategyState(strategy);
      const synthesisChunks = state.chunks.filter(c => c.phaseType === 'synthesis');
      assert.ok(synthesisChunks.length > 0, 'Pure dialogue should produce synthesis chunks');
      manager.close();
    });

    it('should prioritize lesson over other classifications', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 200,
        recentWindowTokens: 50,
      });

      const manager = await ContextManager.open({
        path: TEST_STORE_PATH,
        strategy,
      });

      // Message with both lesson tool AND research tool — lesson should win
      manager.addMessage('Claude', [
        { type: 'tool_use', id: 'tu1', name: 'mcpl:search', input: {} },
        { type: 'tool_use', id: 'tu2', name: 'lessons:create', input: {} },
      ]);
      manager.addMessage('User', [
        { type: 'tool_result', toolUseId: 'tu1', content: 'found' },
        { type: 'tool_result', toolUseId: 'tu2', content: 'created' },
      ]);

      for (let i = 0; i < 8; i++) {
        manager.addMessage('User', [{ type: 'text', text: `Padding ${i} ${'x'.repeat(20)}` }]);
      }

      await manager.compile();
      const state = getStrategyState(strategy);
      assert.ok(state.chunks.length > 0, 'premise: a chunk formed');
      assert.strictEqual(state.chunks[0].phaseType, 'lesson',
        'Lesson should take priority over research');
      manager.close();
    });
  });

  describe('Phase Classification by configured tool names', () => {
    const names = { researchToolPrefixes: ['find_'], subagentToolPrefixes: ['spawn_'], lessonToolNames: ['note_save'] };

    it('classifies a message with both a subagent call and a research call as subagent', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({ targetChunkTokens: 200, recentWindowTokens: 50, ...names });
      const manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy });

      manager.addMessage('Claude', [
        { type: 'tool_use', id: 'tu1', name: 'find_papers', input: {} },
        { type: 'tool_use', id: 'tu2', name: 'spawn_reader', input: {} },
      ]);
      manager.addMessage('User', [
        { type: 'tool_result', toolUseId: 'tu1', content: 'found' },
        { type: 'tool_result', toolUseId: 'tu2', content: 'spawned' },
      ]);
      for (let i = 0; i < 8; i++) {
        manager.addMessage('User', [{ type: 'text', text: `Padding ${i} ${'x'.repeat(20)}` }]);
      }

      await manager.compile();
      const state = getStrategyState(strategy);
      assert.ok(state.chunks.length > 0, 'premise: a chunk formed');
      assert.strictEqual(state.chunks[0].phaseType, 'subagent');
      manager.close();
    });

    it('matches lesson tool names exactly, not as prefixes', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({ targetChunkTokens: 200, recentWindowTokens: 50, ...names });
      const manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy });

      const call = (id: string, name: string): void => {
        manager.addMessage('Claude', [{ type: 'tool_use', id, name, input: {} }]);
        manager.addMessage('User', [{ type: 'tool_result', toolUseId: id, content: `Result ${id}` }]);
      };
      call('tu1', 'note_save');
      manager.addMessage('Claude', [{ type: 'text', text: 'Saved. Now a draft.' }]);
      manager.addMessage('User', [{ type: 'text', text: 'Go ahead' }]);
      call('tu2', 'note_save_draft');
      call('tu3', 'find_papers'); // research, so the draft's chunk closes
      for (let i = 0; i < 8; i++) {
        manager.addMessage('User', [{ type: 'text', text: `Padding ${i} ${'x'.repeat(20)}` }]);
      }

      await manager.compile();
      const chunks = getStrategyState(strategy).chunks;
      const holding = (name: string) => chunks.find((c) => c.messages.some((m: any) =>
        m.content.some((b: any) => b.type === 'tool_use' && b.name === name)));
      assert.strictEqual(holding('note_save')?.phaseType, 'lesson', 'premise: the configured name is a lesson');
      assert.strictEqual(holding('note_save_draft')?.phaseType, 'synthesis');
      manager.close();
    });

    it('by default, a lesson chunk\'s size limit is targetChunkTokens', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({ targetChunkTokens: 100, recentWindowTokens: 50, ...names });
      const manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy });

      for (let i = 1; i <= 9; i++) {
        const id = `tu${i}`;
        manager.addMessage('Claude', [{ type: 'tool_use', id, name: 'note_save', input: {} }]);
        manager.addMessage('User', [{ type: 'tool_result', toolUseId: id, content: `Saved ${id} ` + 'x'.repeat(64) }]);
      }
      for (let i = 0; i < 8; i++) {
        manager.addMessage('User', [{ type: 'text', text: `Padding ${i} ${'x'.repeat(20)}` }]);
      }

      await manager.compile();
      const lessons = getStrategyState(strategy).chunks.filter((c) => c.phaseType === 'lesson');
      assert.deepStrictEqual(lessons.map((c) => c.messages.length), [6, 6, 6], 'each lesson chunk closes at its third call and result, the first to reach the target');
      for (const c of lessons) {
        assert.ok(c.tokens >= 100 && (c.tokens / 3) * 2 < 100, `premise: two calls and their results stay under the target and three reach it (${c.tokens})`);
      }
      manager.close();
    });
  });

  describe('Semantic Chunking', () => {
    it('should create chunk boundaries at phase transitions', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 5000, // High limit so size doesn't trigger boundaries
        recentWindowTokens: 50,
      });

      const manager = await ContextManager.open({
        path: TEST_STORE_PATH,
        strategy,
      });

      // Research phase (3 messages)
      manager.addMessage('Claude', [{
        type: 'tool_use', id: 'tu1', name: 'mcpl:search', input: {},
      }]);
      manager.addMessage('User', [{
        type: 'tool_result', toolUseId: 'tu1', content: 'Result 1',
      }]);
      manager.addMessage('Claude', [{
        type: 'tool_use', id: 'tu2', name: 'mcpl:get', input: {},
      }]);
      manager.addMessage('User', [{
        type: 'tool_result', toolUseId: 'tu2', content: 'Result 2',
      }]);

      // Synthesis phase (transition should trigger chunk boundary)
      manager.addMessage('Claude', [{ type: 'text', text: 'Based on the research, I conclude...' }]);
      manager.addMessage('User', [{ type: 'text', text: 'Makes sense' }]);
      manager.addMessage('Claude', [{ type: 'text', text: 'Furthermore...' }]);

      // Research again, which closes the synthesis chunk
      manager.addMessage('Claude', [{ type: 'tool_use', id: 'tu3', name: 'mcpl:search', input: {} }]);
      manager.addMessage('User', [{ type: 'tool_result', toolUseId: 'tu3', content: 'Result 3' }]);

      // Pad to push out of recent
      for (let i = 0; i < 6; i++) {
        manager.addMessage('User', [{ type: 'text', text: `Padding ${i} ${'x'.repeat(30)}` }]);
      }

      await manager.compile();
      const state = getStrategyState(strategy);

      // Should have at least 2 chunks: research + synthesis
      assert.ok(state.chunks.length >= 2,
        `Expected at least 2 chunks (research + synthesis), got ${state.chunks.length}`);

      // First chunk should be research, subsequent should include synthesis
      if (state.chunks.length >= 2) {
        const phases = state.chunks.map(c => c.phaseType);
        assert.ok(phases.includes('research'), 'Should have a research chunk');
        assert.ok(phases.includes('synthesis'), 'Should have a synthesis chunk');
      }

      manager.close();
    });
  });

  describe('Rebuilds', () => {
    it('after a message is removed inside a summary\'s span, later compiles serve the rest of the span as that summary, not raw', async () => {
      cleanup();
      let calls = 0;
      const membrane = {
        complete: async () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: `Summary ${++calls}` }] }),
      };
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 100, recentWindowTokens: 50, compressionModel: 'test-model', l1HoldbackChunks: 0, mergeThreshold: 99,
      });
      const manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy, membrane: membrane as any });
      const settle = async () => {
        for (let i = 0; i < 100 && !manager.isReady(); i++) await manager.tick();
        assert.ok(manager.isReady(), 'premise: the strategy settled');
      };
      const texts = (messages: Array<{ content: ContentBlock[] }>) => messages
        .map((m) => m.content.map((b) => (b.type === 'text' ? b.text : '')).join(''));
      const raw = (messages: Array<{ content: ContentBlock[] }>) => texts(messages).filter((text) => /^Talk [0-4] /.test(text));
      try {
        const ids: string[] = [];
        for (let i = 0; i < 24; i++) {
          ids.push(manager.addMessage(i % 2 ? 'Claude' : 'User', [{ type: 'text', text: `Talk ${i} ${'y'.repeat(120)}` }]));
        }
        await manager.compile();
        await settle();
        const first = manager.getSummariesInRange({ level: 1 }).find((s) => s.sourceIds.includes(ids[3]!));
        assert.deepStrictEqual(first?.sourceIds, ids.slice(0, 5), 'premise: one summary covers messages 0 to 4');
        const before = (await manager.compile()).messages;
        assert.deepStrictEqual(raw(before), [], 'premise: they are served as that summary');
        assert.ok(texts(before).includes(first!.content), 'premise: the summary is in the context');

        manager.removeMessage(ids[3]!);
        await manager.compile();
        await settle();

        for (const label of ['the compile after the strategy settles', 'the compile after that']) {
          const { messages } = await manager.compile();
          assert.deepStrictEqual(raw(messages), [], label);
          assert.ok(texts(messages).includes(first!.content), `${label} carries the summary`);
        }
      } finally {
        manager.close();
      }
    });
  });

  describe('Asymmetric L1 Budget', () => {
    it('should cap research summaries at configured budget fraction', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 100,
        recentWindowTokens: 50,
        researchL1BudgetCap: 0.3,
      });

      // Access protected selectL1Summaries via the instance
      const selectL1 = (strategy as any).selectL1Summaries.bind(strategy);

      // Create test summaries: 5 research, 5 synthesis
      const summaries: SummaryEntry[] = [];
      for (let i = 0; i < 5; i++) {
        summaries.push({
          id: `L1-r${i}`, level: 1, content: 'research summary', tokens: 100,
          sourceLevel: 0, sourceIds: [`m${i}`],
          sourceRange: { first: `m${i}`, last: `m${i}` },
          created: Date.now(), phaseType: 'research',
        });
      }
      for (let i = 0; i < 5; i++) {
        summaries.push({
          id: `L1-s${i}`, level: 1, content: 'synthesis summary', tokens: 100,
          sourceLevel: 0, sourceIds: [`m${i + 5}`],
          sourceRange: { first: `m${i + 5}`, last: `m${i + 5}` },
          created: Date.now(), phaseType: 'synthesis',
        });
      }

      const { selected, tokensUsed } = selectL1(summaries, 1000, 1000);

      // Research should be capped at 30% of 1000 = 300 tokens = max 3 entries
      const researchSelected = selected.filter((s: SummaryEntry) => s.phaseType === 'research');
      const researchTokens = researchSelected.reduce((sum: number, s: SummaryEntry) => sum + s.tokens, 0);

      assert.ok(researchTokens <= 300,
        `Research tokens (${researchTokens}) should not exceed 30% cap (300)`);
      assert.ok(researchSelected.length <= 3,
        `Research entries (${researchSelected.length}) should be capped`);

      manager_close_noop();
    });

    it('should guarantee synthesis floor', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 100,
        recentWindowTokens: 50,
        synthesisL1BudgetFloor: 0.4,
      });

      const selectL1 = (strategy as any).selectL1Summaries.bind(strategy);

      // Synthesis entries that together exceed the floor
      const summaries: SummaryEntry[] = [];
      for (let i = 0; i < 10; i++) {
        summaries.push({
          id: `L1-s${i}`, level: 1, content: 'synthesis', tokens: 100,
          sourceLevel: 0, sourceIds: [`m${i}`],
          sourceRange: { first: `m${i}`, last: `m${i}` },
          created: Date.now(), phaseType: 'synthesis',
        });
      }

      const { selected, tokensUsed } = selectL1(summaries, 1000, 1000);

      // Floor is 40% = 400. With 100-token entries, at least 4 should be selected
      const synthesisSelected = selected.filter((s: SummaryEntry) => s.phaseType === 'synthesis');
      assert.ok(synthesisSelected.length >= 4,
        `Should include at least 4 synthesis entries (floor=400, each=100), got ${synthesisSelected.length}`);

      manager_close_noop();
    });

    it('should cap synthesis at configured cap', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 100,
        recentWindowTokens: 50,
        synthesisL1BudgetFloor: 0.4,
        synthesisL1BudgetCap: 0.7,
      });

      const selectL1 = (strategy as any).selectL1Summaries.bind(strategy);

      // Many synthesis entries
      const summaries: SummaryEntry[] = [];
      for (let i = 0; i < 15; i++) {
        summaries.push({
          id: `L1-s${i}`, level: 1, content: 'synthesis', tokens: 100,
          sourceLevel: 0, sourceIds: [`m${i}`],
          sourceRange: { first: `m${i}`, last: `m${i}` },
          created: Date.now(), phaseType: 'synthesis',
        });
      }

      const { selected, tokensUsed } = selectL1(summaries, 1000, 1000);

      // Cap is 70% = 700. With 100-token entries, should select at most 7
      assert.ok(selected.length <= 7,
        `Synthesis should be capped at 70% (max 7 entries), got ${selected.length}`);

      manager_close_noop();
    });

    it('should prioritize synthesis over research', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 100,
        recentWindowTokens: 50,
        researchL1BudgetCap: 0.3,
        synthesisL1BudgetFloor: 0.4,
      });

      const selectL1 = (strategy as any).selectL1Summaries.bind(strategy);

      // Interleaved: synthesis, research, lesson
      const summaries: SummaryEntry[] = [
        // Synthesis
        ...Array.from({ length: 3 }, (_, i) => ({
          id: `L1-s${i}`, level: 1 as const, content: 'synthesis', tokens: 200,
          sourceLevel: 0 as const, sourceIds: [`ms${i}`],
          sourceRange: { first: `ms${i}`, last: `ms${i}` },
          created: Date.now(), phaseType: 'synthesis',
        })),
        // Research
        ...Array.from({ length: 3 }, (_, i) => ({
          id: `L1-r${i}`, level: 1 as const, content: 'research', tokens: 200,
          sourceLevel: 0 as const, sourceIds: [`mr${i}`],
          sourceRange: { first: `mr${i}`, last: `mr${i}` },
          created: Date.now(), phaseType: 'research',
        })),
        // Lessons
        ...Array.from({ length: 2 }, (_, i) => ({
          id: `L1-l${i}`, level: 1 as const, content: 'lesson', tokens: 100,
          sourceLevel: 0 as const, sourceIds: [`ml${i}`],
          sourceRange: { first: `ml${i}`, last: `ml${i}` },
          created: Date.now(), phaseType: 'lesson',
        })),
      ];

      // Budget = 1000
      const { selected } = selectL1(summaries, 1000, 1000);

      // Synthesis should come first (priority 1)
      const synthesisCount = selected.filter((s: SummaryEntry) => s.phaseType === 'synthesis').length;
      const researchCount = selected.filter((s: SummaryEntry) => s.phaseType === 'research').length;
      const lessonCount = selected.filter((s: SummaryEntry) => s.phaseType === 'lesson').length;

      assert.ok(synthesisCount > 0, 'Synthesis should be selected');
      assert.ok(lessonCount > 0, 'Lessons should be selected (high priority)');
      // Research capped at 30% of 1000 = 300, each is 200, so max 1
      assert.ok(researchCount <= 1,
        `Research (${researchCount}) should be capped by 30% budget`);

      manager_close_noop();
    });
  });

  describe('Chunk sizes, boundaries and persistence', () => {
    const names = { researchToolPrefixes: ['find_'], subagentToolPrefixes: ['spawn_'], lessonToolNames: ['note_save'] };

    for (const [phase, tool] of [['research', 'find_papers'], ['subagent', 'spawn_reader']] as const) {
      it(`by default, a ${phase} chunk's size limit is twice targetChunkTokens`, async () => {
        for (const [length, held, chunked, what] of [
          [700, 199, [4], 'one token under twice the target, the chunk takes the next call'],
          [704, 200, [2, 2], 'at twice the target, the chunk closes before the next call'],
        ] as const) {
          cleanup();
          const strategy = new KnowledgeStrategy({ targetChunkTokens: 100, recentWindowTokens: 50, ...names });
          const manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy });

          for (const id of ['tu1', 'tu2']) {
            manager.addMessage('Claude', [{ type: 'tool_use', id, name: tool, input: {} }]);
            manager.addMessage('User', [{ type: 'tool_result', toolUseId: id, content: `Done ${id} ` + 'x'.repeat(length) }]);
          }
          for (let i = 0; i < 8; i++) {
            manager.addMessage('User', [{ type: 'text', text: `Padding ${i} ${'x'.repeat(20)}` }]);
          }

          await manager.compile();
          const chunks = getStrategyState(strategy).chunks.filter((c) => c.phaseType === phase);
          const tokens = chunks.reduce((sum, c) => sum + c.tokens, 0);
          assert.strictEqual(tokens, 2 * held, `premise: each call and its result hold ${held} tokens`);
          assert.deepStrictEqual(chunks.map((c) => c.messages.length), chunked, what);
          manager.close();
        }
      });
    }

    it('a phase change alone doesn\'t close a chunk of one message', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({ targetChunkTokens: 200, recentWindowTokens: 50, ...names });
      const manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy });

      manager.addMessage('User', [{ type: 'text', text: 'Look this up for me.' }]);
      manager.addMessage('Claude', [{ type: 'tool_use', id: 'tu1', name: 'find_papers', input: {} }]);
      manager.addMessage('User', [{ type: 'tool_result', toolUseId: 'tu1', content: 'found' }]);
      for (let i = 0; i < 8; i++) {
        manager.addMessage('User', [{ type: 'text', text: `Padding ${i} ${'x'.repeat(20)}` }]);
      }

      await manager.compile();
      const chunks = getStrategyState(strategy).chunks;
      const call = chunks.find((c) => c.messages.some((m: any) => m.content[0].type === 'tool_use'));
      assert.strictEqual(call?.phaseType, 'research', 'premise: the call is research, so the phase changes after the text');
      assert.deepStrictEqual(chunks[0]!.messages.map((m: any) => m.content[0].type), ['text', 'tool_use', 'tool_result']);
      manager.close();
    });

    it('the last run in the compressible span is no chunk while it can grow, and is sent raw', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({ targetChunkTokens: 200, recentWindowTokens: 50, ...names });
      const manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy });

      manager.addMessage('Claude', [{ type: 'tool_use', id: 'tu1', name: 'find_papers', input: {} }]);
      manager.addMessage('User', [{ type: 'tool_result', toolUseId: 'tu1', content: 'found' }]);
      const last = manager.addMessage('Claude', [{ type: 'text', text: `What the search shows ${'y'.repeat(240)}` }]);
      manager.addMessage('User', [{ type: 'text', text: 'ok' }]);
      manager.addMessage('Claude', [{ type: 'text', text: 'ok' }]);

      const { messages } = await manager.compile();
      const chunks = getStrategyState(strategy).chunks;
      assert.deepStrictEqual(chunks.map((c) => c.messages.length), [2], 'the call and its result close a chunk at the phase change');
      assert.ok(!chunks[0]!.messages.some((m: any) => m.id === last));
      assert.ok(messages.some((m) => m.content.some((b) => b.type === 'text' && b.text.includes('What the search shows'))), 'the last run is sent');
      manager.close();
    });

    it('tool calls summarized as they arrive go into full chunks, each call with its result', async () => {
      cleanup();
      const membrane = {
        complete: async () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: 'Summary' }] }),
      };
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 100, headWindowTokens: 0, recentWindowTokens: 50, mergeThreshold: 99,
        autoTickOnNewMessage: false, compressionModel: 'test-model', ...names,
      });
      const manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy, membrane: membrane as any });
      manager.setToolDefinitions([{ name: 'find_papers', description: 'search', inputSchema: { type: 'object' } }] as never);
      try {
        const ids: string[] = [];
        const add = async (participant: string, block: ContentBlock) => {
          ids.push(manager.addMessage(participant, [block]));
          for (let i = 0; i < 50 && !manager.isReady(); i++) await manager.tick();
          assert.ok(manager.isReady(), 'premise: compression finished before the next message');
        };
        for (let i = 0; i < 20; i++) {
          await add('Claude', { type: 'tool_use', id: `tu${i}`, name: 'find_papers', input: {} });
          await add('User', { type: 'tool_result', toolUseId: `tu${i}`, content: `Result ${i} ${'x'.repeat(150)}` });
        }
        const spans = manager.getSummariesInRange({ level: 1 }).map((s) => s.sourceIds);
        assert.ok(spans.length >= 3, `premise: several summaries (${spans.length})`);
        const covered = spans.flat();
        assert.deepStrictEqual(covered, ids.slice(0, covered.length), 'the summaries cover the oldest messages in order, with no gap and none twice');
        for (const span of spans) {
          assert.ok(span.length % 2 === 0 && span.length >= 6, `a summary covers several whole calls (${span.length} messages)`);
        }
      } finally {
        manager.close();
      }
    });

    it('persists no chunk records, including on reopening a store with summaries', async () => {
      cleanup();
      let calls = 0;
      const membrane = {
        complete: async () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: `Summary ${++calls}` }] }),
      };
      const options = { targetChunkTokens: 100, recentWindowTokens: 50, compressionModel: 'test-model' };
      const hasChunkState = (manager: ContextManager) => manager.getStore().listStates().some((s) => s.id.endsWith('autobio:chunks'));

      let manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy: new KnowledgeStrategy(options), membrane: membrane as any });
      try {
        for (let i = 0; i < 24; i++) {
          manager.addMessage(i % 2 ? 'Claude' : 'User', [{ type: 'text', text: `Talk ${i} ${'y'.repeat(120)}` }]);
        }
        await manager.compile();
        for (let i = 0; i < 100 && !manager.isReady(); i++) await manager.tick();
        assert.ok(manager.getSummariesInRange({ level: 1 }).length > 0, 'premise: the store holds summaries');
        assert.strictEqual(hasChunkState(manager), false);
      } finally {
        manager.close();
      }

      manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy: new KnowledgeStrategy(options), membrane: membrane as any });
      try {
        assert.ok(manager.getSummariesInRange({ level: 1 }).length > 0, 'premise: the reopened store holds the summaries');
        assert.strictEqual(hasChunkState(manager), false, 'after reopening');
      } finally {
        manager.close();
      }
    });
  });

  describe('Compression Prompts', () => {
    it('should produce phase-specific compression instructions', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 100,
        recentWindowTokens: 50,
      });

      const getInstruction = (strategy as any).getCompressionInstruction.bind(strategy);

      const researchChunk = { phaseType: 'research' };
      const synthesisChunk = { phaseType: 'synthesis' };
      const lessonChunk = { phaseType: 'lesson' };
      const subagentChunk = { phaseType: 'subagent' };

      const researchInstr = getInstruction(researchChunk, 2000);
      const synthesisInstr = getInstruction(synthesisChunk, 2000);
      const lessonInstr = getInstruction(lessonChunk, 2000);
      const subagentInstr = getInstruction(subagentChunk, 2000);

      // Each should be different
      assert.notStrictEqual(researchInstr, synthesisInstr);
      assert.notStrictEqual(synthesisInstr, lessonInstr);
      assert.notStrictEqual(lessonInstr, subagentInstr);

      // Each should mention its domain
      assert.ok(researchInstr.includes('research'), 'Research instruction should mention research');
      assert.ok(synthesisInstr.includes('reasoning') || synthesisInstr.includes('conclusions'),
        'Synthesis instruction should mention reasoning/conclusions');
      assert.ok(lessonInstr.includes('lesson') || lessonInstr.includes('knowledge'),
        'Lesson instruction should mention lessons/knowledge');
      assert.ok(subagentInstr.includes('subagent'),
        'Subagent instruction should mention subagent');

      // All should mention [LEAD]
      assert.ok(researchInstr.includes('[LEAD]'));
      assert.ok(synthesisInstr.includes('[LEAD]'));
      assert.ok(lessonInstr.includes('[LEAD]'));
      assert.ok(subagentInstr.includes('[LEAD]'));

      manager_close_noop();
    });

    it('should keep the [LEAD] instruction in merge instructions', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 100,
        recentWindowTokens: 50,
      });

      const getMerge = (strategy as any).getMergeInstruction.bind(strategy);

      const sources: SummaryEntry[] = [
        { id: 'L1-0', level: 1, content: '', tokens: 100, sourceLevel: 0,
          sourceIds: ['m0'], sourceRange: { first: 'm0', last: 'm0' },
          created: Date.now(), phaseType: 'research' },
        { id: 'L1-1', level: 1, content: '', tokens: 100, sourceLevel: 0,
          sourceIds: ['m1'], sourceRange: { first: 'm1', last: 'm1' },
          created: Date.now(), phaseType: 'research' },
        { id: 'L1-2', level: 1, content: '', tokens: 100, sourceLevel: 0,
          sourceIds: ['m2'], sourceRange: { first: 'm2', last: 'm2' },
          created: Date.now(), phaseType: 'synthesis' },
      ];

      const instruction = getMerge(2, sources, 2000);

      assert.ok(instruction.includes('[LEAD]'), 'Should preserve LEAD instruction');

      manager_close_noop();
    });
  });

  describe('Constructor Type Safety', () => {
    it('should classify by the tool prefixes and names it is given', async () => {
      cleanup();
      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 5000,
        recentWindowTokens: 50,
        researchToolPrefixes: ['custom:'],
        subagentToolPrefixes: ['agent:'],
        lessonToolNames: ['learn:save'],
      });

      const manager = await ContextManager.open({
        path: TEST_STORE_PATH,
        strategy,
      });

      const call = (id: string, name: string): void => {
        manager.addMessage('Claude', [{ type: 'tool_use', id, name, input: {} }]);
        manager.addMessage('User', [{ type: 'tool_result', toolUseId: id, content: `Result ${id}` }]);
      };
      call('tu1', 'custom:find');
      manager.addMessage('Claude', [{ type: 'text', text: 'Based on that, I conclude...' }]);
      manager.addMessage('User', [{ type: 'text', text: 'Makes sense' }]);
      call('tu2', 'agent:spawn');
      manager.addMessage('Claude', [{ type: 'text', text: 'The agent reported back.' }]);
      manager.addMessage('User', [{ type: 'text', text: 'Good' }]);
      call('tu3', 'learn:save');
      for (let i = 0; i < 10; i++) {
        manager.addMessage('User', [{ type: 'text', text: `Padding ${i} ${'x'.repeat(40)}` }]);
      }

      await manager.compile();
      const phases = getStrategyState(strategy).chunks.map(c => c.phaseType);
      assert.deepStrictEqual(
        phases.filter((p) => p === 'research' || p === 'subagent' || p === 'lesson').filter((p, i, run) => i === 0 || run[i - 1] !== p),
        ['research', 'subagent', 'lesson'],
        `each call's phase, in the order of the calls: ${phases.join(', ')}`,
      );
      manager.close();
    });

    it('should force hierarchical mode', () => {
      const strategy = new KnowledgeStrategy({ hierarchical: false });
      const config = (strategy as any).config;
      assert.strictEqual(config.hierarchical, true, 'Should force hierarchical: true');
    });

    it('should have correct strategy name', () => {
      const strategy = new KnowledgeStrategy();
      assert.strictEqual(strategy.name, 'knowledge');
    });
  });

  describe('Integration with Compression', () => {
    it('should compress chunks with phase-aware prompts via mock membrane', async () => {
      cleanup();
      let lastRequest: any = null;

      const mockMembrane = {
        complete: async (request: any) => {
          lastRequest = request;
          return {
            stopReason: 'end_turn',
            content: [{ type: 'text', text: 'Summary of the chunk' }],
          };
        },
      };

      const strategy = new KnowledgeStrategy({
        targetChunkTokens: 100,
        recentWindowTokens: 50,
        compressionModel: 'test-compression-model',
        l1HoldbackChunks: 0,
      });

      const manager = await ContextManager.open({
        path: TEST_STORE_PATH,
        strategy,
        membrane: mockMembrane as any,
      });
      manager.setToolDefinitions([
        { name: 'mcpl:search', description: 'search', inputSchema: { type: 'object' } },
        { name: 'mcpl:get', description: 'get', inputSchema: { type: 'object' } },
      ] as never);

      // Research messages
      manager.addMessage('Claude', [{
        type: 'tool_use', id: 'tu1', name: 'mcpl:search', input: {},
      }]);
      manager.addMessage('User', [{
        type: 'tool_result', toolUseId: 'tu1', content: 'Results ' + 'x'.repeat(200),
      }]);
      manager.addMessage('Claude', [{
        type: 'tool_use', id: 'tu2', name: 'mcpl:get', input: {},
      }]);
      manager.addMessage('User', [{
        type: 'tool_result', toolUseId: 'tu2', content: 'More results ' + 'x'.repeat(200),
      }]);

      // Push into compression zone
      for (let i = 0; i < 8; i++) {
        manager.addMessage('User', [{ type: 'text', text: `Pad ${i} ${'x'.repeat(50)}` }]);
      }

      // Trigger compression
      await manager.compile();
      if (!manager.isReady()) {
        await manager.tick();
      }

      assert.ok(lastRequest, 'premise: a compression request was sent');
      const lastMessage = lastRequest.messages[lastRequest.messages.length - 1];
      const text = lastMessage.content.map((b: any) => b.text).join('');
      assert.ok(text.includes('research'),
        'Compression prompt should mention research for research chunks');

      manager.close();
    });
  });
});

describe('KnowledgeStrategy defaults and options', () => {
  before(() => cleanup());
  after(() => cleanup());

  const l1 = (id: string, phaseType: SummaryEntry['phaseType'], tokens: number): SummaryEntry => ({
    id, level: 1, content: id, tokens, sourceLevel: 0, sourceIds: [id],
    sourceRange: { first: id, last: id }, created: Date.now(), phaseType,
  });
  const select = (strategy: KnowledgeStrategy, summaries: SummaryEntry[], room: number) =>
    (strategy as any).selectL1Summaries(summaries, room, room) as { selected: SummaryEntry[]; tokensUsed: number };
  const tokensOf = (summaries: SummaryEntry[], phase: string) =>
    summaries.filter((s) => s.phaseType === phase).reduce((sum, s) => sum + s.tokens, 0);
  const tens = (phase: SummaryEntry['phaseType'], n: number, from = 0) =>
    Array.from({ length: n }, (_, i) => l1(`${phase}${from + i}`, phase, 10));

  function recordingMembrane() {
    const requests: string[] = [];
    return {
      requests,
      complete: async (request: any) => {
        requests.push(request.messages.map((m: any) => m.content.map((b: any) => b.text ?? '').join('')).join('\n'));
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'Summary' }] };
      },
    };
  }
  async function settle(manager: ContextManager, afterTick?: () => void): Promise<void> {
    for (let i = 0; i < 200 && !manager.isReady(); i++) {
      await manager.tick();
      afterTick?.();
    }
    assert.ok(manager.isReady(), 'premise: compression finished');
  }

  class MergeProbe extends KnowledgeStrategy {
    seed(entry: SummaryEntry): void { this.pushSummary(entry); }
    discover(): void { this.checkMergeThreshold(); }
    setListing(rows: ReadonlyArray<{ id: string }>): void { this.refreshStoreOrder(rows); }
    seedQueuedMerge(sourceIds: string[]): void { this.enqueueMerge({ level: 2, sourceIds }); }
    queuedL2s(): string[][] { return this.mergeQueue.filter((m) => m.level === 2).map((m) => m.sourceIds); }
  }

  const mergeConfig = {
    headWindowTokens: 0, recentWindowTokens: 0, autoTickOnNewMessage: false,
    compressionModel: 'test-model', l1HoldbackChunks: 0, adaptiveResolution: false,
    maxSynthesisChunkTokens: 1, mergeThreshold: 2,
  };
  const addDialogue = (manager: ContextManager, n: number): string[] =>
    Array.from({ length: n }, (_, i) =>
      manager.addMessage(i % 2 ? 'Claude' : 'User', [{ type: 'text', text: 'Dialogue ' + 'word '.repeat(60) }]));

  for (const seed of [0, 2]) {
    it(`queues and lands Knowledge L2s ${seed ? 'after appending to a reopened store' : 'in a fresh store'}`, async () => {
      cleanup();
      const membrane = recordingMembrane() as never;
      if (seed) {
        const first = await ContextManager.open({
          path: TEST_STORE_PATH, strategy: new KnowledgeStrategy(mergeConfig), membrane,
        });
        try {
          addDialogue(first, seed + 1); // the last closes the pair before it
          await first.compile();
          await settle(first);
          assert.equal(first.getSummariesInRange({ level: 1 }).length, 1, 'premise: one L1 before reopening');
        } finally {
          await first.close();
        }
      }

      const strategy = new MergeProbe(mergeConfig);
      const manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy, membrane });
      try {
        const appended = addDialogue(manager, 9);
        await manager.compile();
        const offered = new Set<string>();
        await settle(manager, () => {
          for (const ids of strategy.queuedL2s()) offered.add(JSON.stringify(ids));
        });
        assert.equal(manager.getSummariesInRange({ level: 1 }).length, 4 + seed / 2);
        assert.ok(offered.size > 0, 'threshold discovery queued an L2');
        assert.ok(manager.getSummariesInRange({ level: 2 }).some((s) =>
          appended.includes(s.lastMessageId) && offered.has(JSON.stringify(s.sourceIds))),
        'a queued L2 covering an appended L1 landed');
      } finally {
        await manager.close();
      }
    });
  }

  for (const stage of ['discovery', 'queued'] as const) {
    it(`holds a superseded Knowledge L1 out of a merge at ${stage}`, async () => {
      cleanup();
      const strategy = new MergeProbe(mergeConfig);
      const membrane = recordingMembrane();
      const manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy, membrane: membrane as never });
      try {
        const [first, second] = addDialogue(manager, 2);
        const leaf = (id: string, row: string, created: number, mergedInto?: string): SummaryEntry => ({
          id, level: 1, sourceLevel: 0, content: id, tokens: 10, created,
          sourceIds: [row], sourceRange: { first: row, last: row }, mergedInto,
        });
        const old = leaf('old', first!, 1);
        const current = leaf('current', first!, 2, 'parent');
        const neighbour = leaf('neighbour', second!, 3);
        const parent: SummaryEntry = {
          ...current, id: 'parent', level: 2, sourceLevel: 1, sourceIds: [current.id], mergedInto: undefined,
        };
        strategy.seed(old);
        strategy.seed(neighbour);
        strategy.setListing(manager.getAllMessages()); // Isolate the generation check from listing freshness.
        const staleGroup = [old.id, neighbour.id];
        if (stage === 'queued') {
          strategy.seedQueuedMerge(staleGroup);
          assert.deepStrictEqual(strategy.queuedL2s(), [staleGroup], 'premise: the group was queued');
          // A sibling can append a generation without changing the existing payloads.
          for (const entry of [current, parent]) {
            manager.getStore().appendToStateJson('default/autobio:summaries', entry);
          }
          await settle(manager);
          assert.equal(membrane.requests.length, 0, 'the superseded source cannot reach the provider');
          assert.equal(strategy.getMergeQuarantineStatus().records[0]?.lastOutcome, 'lineage_unverifiable');
        } else {
          strategy.seed(current);
          strategy.seed(parent);
          strategy.discover();
          assert.deepStrictEqual(strategy.queuedL2s(), [], 'the superseded source is not offered');
        }
        assert.equal(strategy.getSummary(old.id)?.mergedInto, undefined);
      } finally {
        await manager.close();
      }
    });
  }

  it('merges adjacent L1s after a size recut removes one chunk link', async () => {
    cleanup();
    const config = {
      headWindowTokens: 0, recentWindowTokens: 0, autoTickOnNewMessage: false,
      compressionModel: 'test-model', l1HoldbackChunks: 0,
    };
    const membrane = recordingMembrane() as never;
    const tools = [{ name: 'mcpl:search', description: 'search', inputSchema: { type: 'object' } }] as never;
    const first = await ContextManager.open({
      path: TEST_STORE_PATH, membrane,
      strategy: new KnowledgeStrategy({ ...config, maxSynthesisChunkTokens: 5000, mergeThreshold: 99 }),
    });
    let l1Ids: string[];
    try {
      first.setToolDefinitions(tools);
      const dialogue = Array.from({ length: 4 }, (_, i) =>
        first.addMessage(i % 2 ? 'Claude' : 'User', [{ type: 'text', text: 'Dialogue ' + 'word '.repeat(60) }]));
      const call = first.addMessage('Claude', [{ type: 'tool_use', id: 'search', name: 'mcpl:search', input: {} }]);
      const result = first.addMessage('User', [{ type: 'tool_result', toolUseId: 'search', content: 'Result ' + 'word '.repeat(60) }]);
      first.addMessage('Claude', [{ type: 'text', text: 'Found it.' }]); // closes the research chunk
      await first.compile();
      await settle(first);
      const l1s = first.getSummariesInRange({ level: 1 });
      assert.deepStrictEqual(l1s.map((s) => s.sourceIds), [dialogue, [call, result]], 'premise: adjacent authored L1s');
      l1Ids = l1s.map((s) => s.id);
    } finally {
      await first.close();
    }

    const strategy = new KnowledgeStrategy({ ...config, maxSynthesisChunkTokens: 1, mergeThreshold: 2 });
    const reopened = await ContextManager.open({ path: TEST_STORE_PATH, strategy, membrane });
    try {
      reopened.setToolDefinitions(tools);
      await reopened.compile();
      assert.deepStrictEqual(getStrategyState(strategy).chunks.map((c) => [c.messages.length, c.summaryId]),
        [[2, undefined], [2, undefined], [2, l1Ids[1]]], 'premise: only the research L1 still matches a chunk');
      await settle(reopened);
      assert.deepStrictEqual(reopened.getSummariesInRange({ level: 2 }).map((s) => s.sourceIds), [l1Ids]);
    } finally {
      await reopened.close();
    }
  });

  it('by default, research takes at most 0.3 of the L1 room', () => {
    const strategy = new KnowledgeStrategy({ targetChunkTokens: 100, recentWindowTokens: 50 });
    const { selected } = select(strategy, tens('research', 100), 1000);
    assert.equal(tokensOf(selected, 'research'), 300);
  });

  it('by default, synthesis that has reached its floor takes no summary that would put it past 0.7 of the L1 room', () => {
    const strategy = new KnowledgeStrategy({ targetChunkTokens: 100, recentWindowTokens: 50 });
    const { selected } = select(strategy, tens('synthesis', 100), 1000);
    assert.equal(tokensOf(selected, 'synthesis'), 700);
  });

  it('by default, synthesis under 0.4 of the L1 room takes its next summary past the cap if it fits the room, and at 0.4 it does not', () => {
    const strategy = new KnowledgeStrategy({ targetChunkTokens: 100, recentWindowTokens: 50 });
    const under = select(strategy, [...tens('synthesis', 39), l1('big', 'synthesis', 400)], 1000);
    assert.ok(under.selected.some((s) => s.id === 'big'), 'at 390 of 1,000, under the floor, the 400-token summary goes in');
    const at = select(strategy, [...tens('synthesis', 40), l1('big', 'synthesis', 400)], 1000);
    assert.equal(tokensOf(at.selected, 'synthesis'), 400, 'premise: the small summaries reach the floor');
    assert.ok(!at.selected.some((s) => s.id === 'big'), 'at 400 of 1,000, the floor, the cap keeps it out');
  });

  it('a configured synthesis floor and cap replace the defaults', () => {
    const strategy = new KnowledgeStrategy({
      targetChunkTokens: 100, recentWindowTokens: 50,
      synthesisL1BudgetFloor: 0.5, synthesisL1BudgetCap: 0.6,
    });
    const under = select(strategy, [...tens('synthesis', 49), l1('big', 'synthesis', 300)], 1000);
    assert.ok(under.selected.some((s) => s.id === 'big'), 'at 490 of 1,000, under the 0.5 floor, the 300-token summary goes in');
    const at = select(strategy, [...tens('synthesis', 50), l1('big', 'synthesis', 300)], 1000);
    assert.equal(tokensOf(at.selected, 'synthesis'), 500, 'premise: the small summaries reach the floor');
    assert.ok(!at.selected.some((s) => s.id === 'big'), 'at 500 of 1,000, the floor, the 0.6 cap keeps it out');
    assert.equal(tokensOf(select(strategy, tens('synthesis', 100), 1000).selected, 'synthesis'), 600, 'past the floor, selection stops at the 0.6 cap');
  });

  it('research selection stops at the first summary past the research cap, keeping later ones out', () => {
    const strategy = new KnowledgeStrategy({ targetChunkTokens: 100, recentWindowTokens: 50 });
    assert.deepEqual(select(strategy, [l1('r1', 'research', 100)], 1000).selected.map((s) => s.id), ['r1'], 'premise: the 100-token summary alone is selected');
    const { selected } = select(strategy, [l1('r0', 'research', 400), l1('r1', 'research', 100)], 1000);
    assert.deepEqual(selected.map((s) => s.id), []);
  });

  it('reports the tokens of the summaries it selects', () => {
    const strategy = new KnowledgeStrategy({ targetChunkTokens: 100, recentWindowTokens: 50 });
    const summaries = [l1('s0', 'synthesis', 120), l1('l0', 'lesson', 80), l1('r0', 'research', 50)];
    const { selected, tokensUsed } = select(strategy, summaries, 1000);
    assert.equal(selected.length, 3, 'premise: every summary fits');
    assert.equal(tokensUsed, 250);
  });

  it('a chunk that opens the store with tool results, before any call, gets the dialogue instruction', async () => {
    cleanup();
    const membrane = recordingMembrane();
    const strategy = new KnowledgeStrategy({
      targetChunkTokens: 100, recentWindowTokens: 50, compressionModel: 'test-model', l1HoldbackChunks: 0,
    });
    const manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy, membrane: membrane as any });
    try {
      manager.addMessage('User', [{ type: 'tool_result', toolUseId: 'before-1', content: 'Earlier output ' + 'x'.repeat(120) }]);
      manager.addMessage('User', [{ type: 'tool_result', toolUseId: 'before-2', content: 'More earlier output ' + 'x'.repeat(120) }]);
      for (let i = 0; i < 8; i++) {
        manager.addMessage(i % 2 ? 'User' : 'Claude', [{ type: 'text', text: `Talk ${i} ${'y'.repeat(60)}` }]);
      }
      await manager.compile();
      await settle(manager);
      assert.ok(membrane.requests.length > 0, 'premise: compression requests were sent');
      assert.ok(membrane.requests[0].includes('Capture the reasoning and conclusions'),
        "the store's first chunk, which holds the results, gets the dialogue instruction");
      assert.ok(!membrane.requests.some((r) => r.includes('Summarize the research performed')),
        'and no request gets the research instruction: nothing in the store is a research call');
    } finally {
      manager.close();
    }
  });

  it('a research chunk closes once it reaches maxResearchChunkTokens, when set', async () => {
    cleanup();
    const membrane = recordingMembrane();
    const strategy = new KnowledgeStrategy({
      targetChunkTokens: 100, recentWindowTokens: 50, compressionModel: 'test-model', l1HoldbackChunks: 0,
      maxResearchChunkTokens: 50, mergeThreshold: 99,
    });
    const manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy, membrane: membrane as any });
    manager.setToolDefinitions([{ name: 'mcpl:search', description: 'search', inputSchema: { type: 'object' } }] as never);
    try {
      for (let i = 0; i < 6; i++) {
        manager.addMessage('Claude', [{ type: 'tool_use', id: `tu${i}`, name: 'mcpl:search', input: { q: `query ${i}` } }]);
        manager.addMessage('User', [{ type: 'tool_result', toolUseId: `tu${i}`, content: `Result ${i} ` + 'x'.repeat(200) }]);
      }
      for (let i = 0; i < 8; i++) {
        manager.addMessage(i % 2 ? 'User' : 'Claude', [{ type: 'text', text: `Talk ${i} ${'y'.repeat(60)}` }]);
      }
      await manager.compile();
      await settle(manager);
      const all = manager.getAllMessages();
      const position = new Map(all.map((m, i) => [m.id, i]));
      const research = manager.getSummariesInRange({ level: 1 })
        .filter((s) => position.get(s.firstMessageId)! < 12);
      assert.ok(research.length > 0, 'premise: the research calls were summarized');
      for (const s of research) {
        const span = position.get(s.lastMessageId)! - position.get(s.firstMessageId)! + 1;
        assert.equal(span, 2, `each call and its result pass the 50 tokens set, so each research summary covers one of them (${s.id} covers ${span})`);
      }
    } finally {
      manager.close();
    }
  });

  it('a chunk with too little text for a summary call gets a stub summary that carries the chunk\'s phase', async () => {
    cleanup();
    const membrane = recordingMembrane();
    const strategy = new KnowledgeStrategy({
      targetChunkTokens: 100, recentWindowTokens: 50, compressionModel: 'test-model', l1HoldbackChunks: 0, mergeThreshold: 99,
    });
    const manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy, membrane: membrane as any });
    manager.setToolDefinitions([{ name: 'mcpl:search', description: 'search', inputSchema: { type: 'object' } }] as never);
    try {
      const call = (id: string) => {
        manager.addMessage('Claude', [{ type: 'tool_use', id, name: 'mcpl:search', input: { q: id } }]);
        manager.addMessage('User', [{ type: 'tool_result', toolUseId: id, content: `Result ${id} ` + 'x'.repeat(200) }]);
      };
      call('tu1');
      manager.addMessage('Claude', [{ type: 'text', text: 'ok' }]);
      manager.addMessage('User', [{ type: 'text', text: '.' }]);
      call('tu2');
      for (let i = 0; i < 8; i++) {
        manager.addMessage(i % 2 ? 'User' : 'Claude', [{ type: 'text', text: `Talk ${i} ${'y'.repeat(60)}` }]);
      }
      await manager.compile();
      await settle(manager);
      const stubs = manager.getSummariesInRange({ level: 1 }).filter((s) => s.content.startsWith('(A quiet stretch'));
      assert.equal(stubs.length, 1, 'premise: the two near-empty messages became one stub summary');
      assert.equal(manager.getSummary(stubs[0]!.id)?.phaseType, 'synthesis');
    } finally {
      manager.close();
    }
  });

  it('under adaptive resolution, a portion of a large message is summarized with the reading instruction', async () => {
    cleanup();
    const membrane = recordingMembrane();
    const strategy = new KnowledgeStrategy({
      adaptiveResolution: true, targetChunkTokens: 60, headWindowTokens: 0, recentWindowTokens: 0,
      compressionModel: 'test-model', autoTickOnNewMessage: false,
    });
    const manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy, membrane: membrane as any });
    try {
      manager.addMessage('User', [{ type: 'text', text: 'Here is the paper I mentioned.' }]);
      const paper = Array.from({ length: 4 }, (_, i) => `Paragraph ${i}. ` + 'The argument continues with evidence and claims. '.repeat(4)).join('\n\n');
      manager.addMessage('User', [{ type: 'text', text: paper }]);
      manager.addMessage('Claude', [{ type: 'text', text: 'Thanks, reading it now.' }]);
      assert.ok(manager.getAllMessages().some((m) => m.bodyGroupId), 'premise: the paper is stored in shards');
      await manager.compile();
      await settle(manager);
      assert.ok(membrane.requests.length > 0, 'premise: compression requests were sent');
      assert.ok(membrane.requests.some((r) => r.includes('You have just been reading a substantial body of text')),
        'a shard of the paper is summarized as reading');
    } finally {
      manager.close();
    }
  });
});

// Utility for tests that don't open a manager
function manager_close_noop() {
  // Tests that only use strategy methods directly don't need cleanup
}
