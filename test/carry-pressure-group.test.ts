/**
 * A summary carried up a level (`carryStrandedSummaries`) can be a member of
 * the group pressure relief asks to merge. A select reads the summary it
 * carries in its place, so the planner must find that member through the
 * summary it carries, or the group is never measured and the plan stays
 * wedged over budget.
 *
 * Frontier in store order: [L2 left] [L1 wall] [L2 right] [L1 newest], then
 * the current turn. Merges only take adjacent summaries of one level, so the
 * lone L1 can't merge and the L2s on its two sides can't merge with each
 * other until the wall is carried to L2.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContextManager, OverBudgetError } from '../src/index.js';
import { AutobiographicalStrategy } from '../src/strategies/autobiographical.js';
import type { SummaryEntry } from '../src/types/strategy.js';

const KV_UNIFIED = {
  policy: {
    alpha: 0.7, budgetLowRatio: 0.5, budgetHighRatio: 0.9, budgetUnderLambda: 10, budgetOverLambda: 10,
    cacheLambda: 1, cacheScale: 1000, cacheReadPrice: 0.1, cacheWritePrice: 1.25,
    continuityLambda: 1, continuityScale: 1000, continuityRecencyHalfLifeTokens: 1000,
    continuityRecencyFloor: 0.2, continuityStableHalfLife: 10, continuityStableFloor: 0.25,
  },
  tokenBucketSize: 100, continuityBucketSize: 100, fidelityBucketSize: 100,
  labelCeiling: 10_000, adoptEpsilon: 0,
  treeifyNonContiguousSummaries: false, preserveGapBearingSummaries: false,
};

class Fixture extends AutobiographicalStrategy {
  seedL1(id: string, leaf: string, parentId?: string): void {
    this.pushSummary({
      id, level: 1, content: 'memory '.repeat(70), tokens: 70, sourceLevel: 0,
      sourceIds: [leaf], sourceRange: { first: leaf, last: leaf }, created: 0, ...(parentId ? { parentId } : {}),
    } as SummaryEntry);
  }
  seedL2(id: string, first: string, last: string, parentId?: string): void {
    this.seedL1(`${id}/a`, first, id);
    this.seedL1(`${id}/b`, last, id);
    this.pushSummary({
      id, level: 2, content: 'memory '.repeat(70), tokens: 70, sourceLevel: 1,
      sourceIds: [`${id}/a`, `${id}/b`], sourceRange: { first, last }, created: 0, ...(parentId ? { parentId } : {}),
    } as SummaryEntry);
  }
  seedL3(id: string, leaves: readonly [string, string, string, string]): void {
    this.seedL2(`${id}/x`, leaves[0], leaves[1], id);
    this.seedL2(`${id}/y`, leaves[2], leaves[3], id);
    this.pushSummary({
      id, level: 3, content: 'memory '.repeat(70), tokens: 70, sourceLevel: 2,
      sourceIds: [`${id}/x`, `${id}/y`], sourceRange: { first: leaves[0], last: leaves[3] }, created: 0,
    } as SummaryEntry);
  }
  /** An entry that carries `from` up to `level`, as carry() writes one. */
  seedCarry(id: string, from: string, level: number): void {
    const source = this.summaries.find((s) => s.id === from)!;
    const { parentId: _parentId, mergedInto: _mergedInto, ...memory } = source;
    source.mergedInto = id;
    this.pushSummary({ ...memory, id, level, sourceLevel: level - 1, sourceIds: [from], carriedFrom: from } as SummaryEntry);
  }
  queued(): { level: number; sourceIds: string[] }[] {
    return this.mergeQueue.map(({ level, sourceIds }) => ({ level, sourceIds: [...sourceIds] }));
  }
  carries(): SummaryEntry[] {
    return this.summaries.filter((s) => s.carriedFrom !== undefined);
  }
}

const config = (extra: Record<string, unknown> = {}) => ({
  adaptiveResolution: true, foldingStrategy: 'kv-unified', kvUnified: KV_UNIFIED,
  hierarchical: true, speculativeProduction: true, autoTickOnNewMessage: false,
  headWindowTokens: 0, recentWindowTokens: 35, mergeThreshold: 6, summaryTargetTokens: 20,
  compressionModel: 'mock', overBudgetGraceRatio: 0.1, ...extra,
}) as ConstructorParameters<typeof AutobiographicalStrategy>[0];

function membrane(calls: { n: number }) {
  return {
    complete: async () => {
      calls.n++;
      return { stopReason: 'end_turn', content: [{ type: 'text', text: 'synthetic consolidated memory' }], usage: { inputTokens: 100, outputTokens: 8 } };
    },
  } as never;
}

const budget = (maxTokens: number) => ({ maxTokens, reserveForResponse: 0 });

async function open(path: string, extra?: Record<string, unknown>) {
  const strategy = new Fixture(config(extra));
  const calls = { n: 0 };
  const manager = await ContextManager.open({ path, strategy, membrane: membrane(calls) });
  return { strategy, manager, calls };
}

async function refused(manager: ContextManager, b: ReturnType<typeof budget>): Promise<boolean> {
  try {
    await manager.compile(b);
    return false;
  } catch (error) {
    if (error instanceof OverBudgetError) return true;
    throw error;
  }
}

/** The wedged store, and a budget below its floor. */
async function wedged() {
  const dir = mkdtempSync(join(tmpdir(), 'carry-pressure-group-'));
  const path = join(dir, 'store');
  const { strategy, manager } = await open(path);
  const add = (name: string) => manager.addMessage('user', [{ type: 'text', text: name + ' raw '.repeat(500) }]);
  const m = ['l0', 'l1', 'wall', 'r0', 'r1', 'newest'].map(add);
  manager.addMessage('user', [{ type: 'text', text: 'current turn' }]);
  strategy.seedL2('L2-left', m[0]!, m[1]!);
  strategy.seedL1('L1-wall', m[2]!);
  strategy.seedL2('L2-right', m[3]!, m[4]!);
  strategy.seedL1('L1-newest', m[5]!);
  const floor = manager.previewContext(budget(100))!;
  assert.ok(floor.exhausted && !floor.fits);
  const lowered = budget(Math.floor(floor.finalTokens * 0.8));
  assert.ok(await refused(manager, lowered), 'premise: the store is wedged below its floor');
  assert.deepEqual(strategy.queued(), [], 'premise: without a carry, pressure finds no group');
  manager.close();
  return { dir, path, floor: floor.finalTokens, lowered };
}

test('pressure relief merges a group that holds a carried summary, and the lowered budget then fits', async (t) => {
  const { dir, path, floor, lowered } = await wedged();
  const { strategy, manager } = await open(path, { carryStrandedSummaries: true });
  t.after(() => {
    manager.close();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.ok(await refused(manager, lowered), 'the first compile is still over budget');
  const [carry] = strategy.carries();
  assert.ok(carry, 'premise: the wall is carried up a level');
  assert.equal(carry.level, 2);
  assert.equal(carry.carriedFrom, 'L1-wall');
  assert.deepEqual(strategy.queued(), [{ level: 3, sourceIds: ['L2-left', carry.id, 'L2-right'] }],
    'the group is requested under the ids the host offered, at the level above the carry');

  for (let round = 0; round < 4 && await refused(manager, lowered); round++) await manager.tick();
  const after = manager.previewContext(lowered)!;
  assert.ok(after.fits, `fits after consolidation: ${JSON.stringify({ finalTokens: after.finalTokens, budget: after.budgetTokens })}`);
  assert.ok(after.finalTokens < floor);
});

test('a carry of a carry is found through the whole chain: pressure asks for the merge above it under the outer carry id', async (t) => {
  // [L3 left] [L1 wall carried to L2 as C2, and C2 to L3 as C3] [L3 right] [L1 newest].
  // The inputs list neither carry, only the wall: the host must resolve C3
  // through C2 to the wall, at C3's level, or the group is never priced.
  const dir = mkdtempSync(join(tmpdir(), 'carry-chain-pressure-'));
  const path = join(dir, 'store');
  const seeded = await open(path);
  const add = (name: string) => seeded.manager.addMessage('user', [{ type: 'text', text: name + ' raw '.repeat(500) }]);
  const m = ['l0', 'l1', 'l2', 'l3', 'wall', 'r0', 'r1', 'r2', 'r3', 'newest'].map(add);
  seeded.manager.addMessage('user', [{ type: 'text', text: 'current turn' }]);
  seeded.strategy.seedL3('L3-left', [m[0]!, m[1]!, m[2]!, m[3]!]);
  seeded.strategy.seedL1('L1-wall', m[4]!);
  seeded.strategy.seedCarry('C2', 'L1-wall', 2);
  seeded.strategy.seedCarry('C3', 'C2', 3);
  seeded.strategy.seedL3('L3-right', [m[5]!, m[6]!, m[7]!, m[8]!]);
  seeded.strategy.seedL1('L1-newest', m[9]!);
  const floor = seeded.manager.previewContext(budget(100))!;
  assert.ok(floor.exhausted && !floor.fits);
  seeded.manager.close();

  const { strategy, manager } = await open(path, { carryStrandedSummaries: true });
  t.after(() => {
    manager.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.deepEqual(strategy.carries().map((c) => [c.id, c.level, c.carriedFrom]), [['C2', 2, 'L1-wall'], ['C3', 3, 'C2']],
    'premise: the chain stands as seeded');
  assert.deepEqual(strategy.queued(), [], 'premise: three L3s are below the merge threshold, so only pressure asks');
  assert.ok(await refused(manager, budget(Math.floor(floor.finalTokens * 0.8))));
  assert.deepEqual(strategy.queued(), [{ level: 4, sourceIds: ['L3-left', 'C3', 'L3-right'] }]);
});
