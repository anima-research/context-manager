/**
 * inheritCalibration: a context built from a copy of another agent's
 * messages (a fork) starts at that agent's multiplier, where its own store
 * has no calibration yet. Without it the fork priced the copy at 1, and a
 * copy its parent measured at 0.63 came out over the fork's budget.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
import { ContextManager, AutobiographicalStrategy, KnowledgeStrategy } from '../src/index.js';

const dir = mkdtempSync(join(tmpdir(), 'inherit-calibration-'));
const BUDGET = { maxTokens: 100_000, reserveForResponse: 2_000 };
after(() => rmSync(dir, { recursive: true, force: true }));

type Internals = {
  _calibration: number;
  _calibrationProvisional: { fromEpoch: number | null } | null;
  calibrationStateId: string;
  store: { setStateJson(id: string, value: unknown): void } | null;
};

async function open(name: string, strategy: AutobiographicalStrategy) {
  const membrane = new Membrane(new MockAdapter({}), { formatter: new NativeFormatter() });
  const cm = await ContextManager.open({ path: join(dir, name), strategy, membrane });
  for (let i = 0; i < 6; i++) cm.addMessage(i % 2 ? 'Claude' : 'User', [{ type: 'text', text: `turn ${i} ${'lorem ipsum '.repeat(120)}` }]);
  const factor = () => (cm as unknown as { messageStore: { getTokenCalibration(): number } }).messageStore.getTokenCalibration();
  return { cm, factor };
}

const knowledge = () => new KnowledgeStrategy({ targetChunkTokens: 5_000, recentWindowTokens: 50_000, compressionModel: 'mock' });
const adaptive = () => new AutobiographicalStrategy({
  targetChunkTokens: 5_000, recentWindowTokens: 50_000, compressionModel: 'mock', adaptiveResolution: true,
});

describe('inheritCalibration', () => {
  it('prices a hierarchical select by the inherited multiplier, which it would otherwise price at 1', async () => {
    const plain = await open('plain', knowledge());
    await plain.cm.compile(BUDGET);
    assert.strictEqual(plain.factor(), 1, 'premise: a hierarchical select loads no calibration');
    plain.cm.close();

    const strategy = knowledge();
    strategy.inheritCalibration(0.63);
    const fork = await open('fork', strategy);
    await fork.cm.compile(BUDGET);
    assert.strictEqual(fork.factor(), 0.63);
    fork.cm.close();
  });

  it('starts an adaptive select at the inherited multiplier, provisional, where the store has no record', async () => {
    const strategy = adaptive();
    strategy.inheritCalibration(0.63);
    const fork = await open('adaptive-fork', strategy);
    await fork.cm.compile(BUDGET);
    const internals = strategy as unknown as Internals;
    assert.deepStrictEqual([internals._calibration, internals._calibrationProvisional], [0.63, { fromEpoch: null }]);
    assert.strictEqual(fork.factor(), 0.63);
    fork.cm.close();
  });

  it("leaves a store's own calibration record in force", async () => {
    const first = adaptive();
    const seeded = await open('own-record', first);
    await seeded.cm.compile(BUDGET);
    const internals = first as unknown as Internals;
    internals.store!.setStateJson(internals.calibrationStateId,
      { multiplier: 1.2, at: 1, pricing: AutobiographicalStrategy.CALIBRATION_PRICING_EPOCH });
    seeded.cm.close();

    const strategy = adaptive();
    strategy.inheritCalibration(0.63);
    const reopened = await open('own-record', strategy);
    await reopened.cm.compile(BUDGET);
    assert.strictEqual((strategy as unknown as Internals)._calibration, 1.2);
    reopened.cm.close();
  });

  it('clamps to the range the learner keeps, and refuses a multiplier that is not positive and finite', () => {
    const strategy = knowledge();
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => strategy.inheritCalibration(bad), RangeError);
    }
    strategy.inheritCalibration(0.1);
    assert.strictEqual((strategy as unknown as { _inheritedCalibration: number })._inheritedCalibration, 0.6);
    strategy.inheritCalibration(5);
    assert.strictEqual((strategy as unknown as { _inheritedCalibration: number })._inheritedCalibration, 1.8);
  });
});
