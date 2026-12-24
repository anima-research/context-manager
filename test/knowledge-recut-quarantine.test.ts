import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContextManager, KnowledgeStrategy } from '../src/index.js';
import type { StrategyContext } from '../src/types/index.js';

// A recut over part of a refused chunk is still sent: quarantined-span.test.ts.

const dir = mkdtempSync(join(tmpdir(), 'knowledge-recut-quarantine-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const CONFIG = {
  compressionModel: 'same-model', targetChunkTokens: 1000, summaryTargetTokens: 50, recentWindowTokens: 0, headWindowTokens: 0,
  autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99, compressionRefusalCurveFallbacks: 0,
};

class KnowledgeProbe extends KnowledgeStrategy {
  get ledgerId() { return this.compressionRefusalQuarantineLedgerStateId; }
  tail() { return this.chunks.at(-1)!; }
  queued(ctx: StrategyContext): boolean { return this.compressionWorkQueued(ctx.messageStore, 'hierarchical'); }
  relief(): number { return this.queuedReliefTokens(); }
}

/** A store whose one chunk, the open tail, the model refuses until `accept`. */
async function open(name: string, config: Record<string, unknown> = {}) {
  const strategy = new KnowledgeProbe({ ...CONFIG, ...config } as never);
  const model = { calls: 0, accept: false };
  const membrane = {
    complete: async () => {
      model.calls++;
      return model.accept
        ? { content: [{ type: 'text', text: 'a memory' }], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 } }
        : { content: [], stopReason: 'refusal', usage: { inputTokens: 100, outputTokens: 0 }, raw: { response: { stop_details: { category: 'cyber' } } } };
    },
  };
  const manager = await ContextManager.open({ path: join(dir, name), strategy, membrane: membrane as never });
  const ctx = (manager as unknown as { createStrategyContext(): StrategyContext }).createStrategyContext();
  /** The tail grows by a message, and is queued again. */
  const grow = async (): Promise<void> => {
    manager.addMessage('User', [{ type: 'text', text: 'substantive '.repeat(12) }]);
    await manager.compile();
  };
  /** The calls a tick makes. */
  const tick = async (): Promise<number> => {
    const before = model.calls;
    await strategy.tick(ctx);
    return model.calls - before;
  };
  const refuse = async (sizes: number): Promise<void> => {
    for (let size = 1; size <= sizes; size++) {
      await grow();
      assert.ok(await tick() > 0, `size ${size} is a fresh attempt`);
    }
  };
  return { strategy, model, manager, ctx, grow, tick, refuse };
}

describe('KnowledgeStrategy and a refused chunk that grows', () => {
  for (const [name, config] of [['default', {}], ['source-only fallback', { compressionSourceOnlyFallback: true }]] as const) {
    it(`counts each size it was refused at toward the shape cap, then holds it raw (${name})`, async () => {
      const { strategy, manager, ctx, grow, tick, refuse } = await open(`cap ${name}`, config);
      await refuse(3);
      await grow();
      assert.equal(strategy.queued(ctx), false, 'the fourth size is no queued work');
      assert.equal(strategy.relief(), 0, 'and no relief');
      assert.deepEqual(strategy.previewCarries({ asDrain: true }), { steps: [] }, 'and no chunk a drain waits for');
      const { count, spans } = strategy.getCompressionQuarantineStatus();
      const ids = strategy.tail().messages.map((m) => m.id);
      assert.deepEqual([count, spans.map((s) => [s.firstMessageId, s.lastMessageId, s.records])], [3, [[ids[0], ids.at(-1), 3]]],
        'the status names one span, over the chunk as it stands');

      assert.equal(await tick(), 0, 'a tick sends it in no request');
      assert.ok(!strategy.tail().compressed, 'and it stays raw');

      await strategy.clearCompressionRefusalQuarantine();
      await grow();
      assert.ok(strategy.queued(ctx) && strategy.relief() > 0, 'premise: only the quarantine kept it out of both counts');
      await manager.close();
    });
  }

  for (const config of [{ compressionFallbackModel: 'other-model' }, { compressionModel: 'other-model' }, { compressionSourceOnlyFallback: true }]) {
    it(`sends a held chunk again under ${JSON.stringify(config)}, and its L1 clears every record`, async () => {
      const name = `release ${Object.entries(config)}`;
      const first = await open(name);
      await first.refuse(3);
      await first.manager.close();

      const { strategy, model, manager, grow, tick } = await open(name, config);
      model.accept = true;
      await grow();
      assert.equal(await tick(), 1);
      assert.ok(strategy.tail().compressed);
      assert.equal(strategy.getCompressionQuarantineStatus().count, 0);
      await manager.close();
    });
  }

  for (const [what, damage] of [
    ['not a list', (ids: string[]) => ids.join()],
    ['a list its hash is not of', (ids: string[]) => ids.slice(1)],
  ] as const) {
    it(`goes by the hash alone where a record's ids are ${what}`, async () => {
      const { strategy, manager, ctx, grow, tick, refuse } = await open(`damaged ${what}`);
      await refuse(2);
      const store = manager.getStore();
      const ledger = store.getStateJson(strategy.ledgerId) as { record?: { sourceIds: unknown } }[];
      for (const { record } of ledger) if (record) record.sourceIds = damage(record.sourceIds as string[]);
      store.setStateJson(strategy.ledgerId, ledger);
      await grow();
      assert.ok(strategy.queued(ctx), 'neither record holds the grown chunk');
      assert.ok(await tick() > 0, 'and it is sent');
      await manager.close();
    });
  }
});
