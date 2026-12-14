import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContextManager, KnowledgeStrategy } from '../src/index.js';
import type { Chunk } from '../src/strategies/autobiographical.js';
import type { StrategyContext } from '../src/types/index.js';

// KnowledgeStrategy cuts its chunks again from the messages at every
// rebuild, so a chunk the compression model refused can come back grown: a
// new source hash over every refused message. The exact-hash
// quarantine didn't hold it, and the refused messages went to the model
// again, to be refused again, once for each new cut. (A recut over part of a refused chunk is still sent:
// quarantined-span.test.ts.)

const dir = mkdtempSync(join(tmpdir(), 'knowledge-recut-quarantine-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const MARK = 'refused-span-mark';
const CONFIG = {
  compressionModel: 'same-model', targetChunkTokens: 100, recentWindowTokens: 0, headWindowTokens: 0,
  autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99, compressionRefusalCurveFallbacks: 0,
};

class KnowledgeProbe extends KnowledgeStrategy {
  closedChunks(): Chunk[] { return this.chunks; }
  run(chunk: Chunk, ctx: StrategyContext): Promise<void> { return this.compressChunkHierarchical(chunk, ctx); }
}

function summarizer() {
  const requests: string[] = [];
  const membrane = {
    complete: async (request: unknown) => {
      const text = JSON.stringify(request);
      requests.push(text);
      if (text.includes(MARK)) {
        return {
          content: [], stopReason: 'refusal', usage: { inputTokens: 100, outputTokens: 0 },
          raw: { response: { stop_details: { category: 'cyber' } } },
        };
      }
      return { content: [{ type: 'text', text: `a memory ${requests.length}` }], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 } };
    },
  };
  return { membrane: membrane as never, requests };
}

const context = (manager: ContextManager): StrategyContext =>
  (manager as unknown as { createStrategyContext(): StrategyContext }).createStrategyContext();
const carriesMark = (chunk: Chunk) => chunk.messages.some((m) => JSON.stringify(m.content).includes(MARK));

describe('KnowledgeStrategy and a refused chunk it cuts again', () => {
  it('holds a recut chunk over the refused messages raw, and sends them to no request', async () => {
    const path = join(dir, 'recut');
    const first = new KnowledgeProbe(CONFIG as never);
    const one = summarizer();
    const opened = await ContextManager.open({ path, strategy: first, membrane: one.membrane });
    for (let i = 0; i < 24; i++) {
      opened.addMessage(i % 2 ? 'Claude' : 'User', [{ type: 'text', text: `${i === 0 ? `${MARK} ` : ''}raw-${i} ${'substantive '.repeat(12)}` }]);
    }
    await opened.compile();
    const refused = first.closedChunks().find(carriesMark)!;
    await first.run(refused, context(opened));
    assert.equal(first.getCompressionQuarantineStatus().count, 1, 'premise: the chunk was refused into the quarantine');
    const refusedIds = refused.messages.map((m) => m.id);
    await opened.close();

    // Larger chunks: the rebuild cuts a chunk over the refused messages and more.
    const strategy = new KnowledgeProbe({ ...CONFIG, targetChunkTokens: 220 } as never);
    const { membrane, requests } = summarizer();
    const manager = await ContextManager.open({ path, strategy, membrane });
    await manager.compile();
    const recut = strategy.closedChunks().find(carriesMark)!;
    const ids = recut.messages.map((m) => m.id);
    assert.notDeepEqual(ids, refusedIds, 'premise: the rebuild cut the refused chunk again');
    assert.ok(refusedIds.every((id) => ids.includes(id)), 'premise: the new chunk holds every refused message');

    await strategy.run(recut, context(manager));
    assert.equal(requests.filter((r) => r.includes(MARK)).length, 0, 'no request carries the refused messages again');
    assert.ok(!recut.compressed, 'the recut chunk stays raw');
    assert.equal(strategy.getCompressionQuarantineStatus().count, 1, 'and no second refusal is quarantined');
    await manager.close();
  });
});
