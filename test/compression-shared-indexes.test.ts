/**
 * Compression reads message positions, L1 coverage and summaries by id from
 * indexes the strategy keeps and adds to, where each call built its own.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NormalizedRequest } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import type { SummaryEntry } from '../src/types/index.js';

type Settings = { mergeThreshold: number; targetChunkTokens: number };

async function open(path: string, settings: Settings, complete: (request: NormalizedRequest) => Promise<string>): Promise<ContextManager> {
  const strategy = new AutobiographicalStrategy({
    adaptiveResolution: true, hierarchical: true, autoTickOnNewMessage: false, compressionModel: 'mock',
    headWindowTokens: 100, recentWindowTokens: 300, summaryTargetTokens: 60, minChunkCharsForLLM: 1, ...settings,
  });
  const membrane = { complete: async (request: NormalizedRequest) => ({
    content: [{ type: 'text', text: await complete(request) }], stopReason: 'end_turn', usage: { inputTokens: 500, outputTokens: 40 },
  }) };
  const manager = await ContextManager.open({ path, strategy, membrane: membrane as never });
  manager.setToolDefinitions([{ name: 'fake_tool', description: 'synthetic', inputSchema: { type: 'object', properties: {} } }] as never);
  return manager;
}

const add = (manager: ContextManager, n: number) =>
  manager.addMessage(n % 2 ? 'Claude' : 'user', [{ type: 'text', text: `${n} ${'word '.repeat(30)}` }]);
const stored = (manager: ContextManager, id: string): unknown => manager.getStore().getStateJson(`default/autobio:${id}`) ?? null;
const levels = (manager: ContextManager) => ((stored(manager, 'summaries') ?? []) as SummaryEntry[]).map((summary) => summary.level);

async function inTempDir<T>(work: (path: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'cm-shared-indexes-'));
  try { return await work(join(dir, 'store')); } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe('the indexes compression shares', () => {
  it('are not built again from every message for one L1', () => inTempDir(async (path) => {
    const messages = 800;
    let sent = 0;
    const manager = await open(path, { mergeThreshold: 6, targetChunkTokens: 400 }, async () => `I remember span ${++sent}`);
    const ids = new Set<unknown>();
    for (let n = 0; n < messages; n++) ids.add(add(manager, n));
    const l1s = () => levels(manager).filter((level) => level === 1).length;
    const set = Map.prototype.set;
    const perL1: number[] = [];
    for (let quiet = 0; quiet < 3;) {
      const [before, landed] = [sent, l1s()];
      let indexed = 0;
      Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) { if (ids.has(key)) indexed++; return set.call(this, key, value); };
      try { await manager.tick(); } finally { Map.prototype.set = set; }
      if (l1s() > landed) perL1.push(indexed);
      quiet = sent === before ? quiet + 1 : 0;
    }
    manager.close();
    assert.ok(perL1.length > 20, `premise: ${perL1.length} L1s`);
    const most = Math.max(...perL1.slice(1));
    assert.ok(most < messages, `an L1 indexed up to ${most} messages, of ${messages} stored`);
  }));

  it('give what fresh ones give when a message arrives while a call is out', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    // One message per call: during it, or after it with the store then opened anew.
    const run = (during: boolean) => inTempDir(async (path) => {
      const requests: string[] = [];
      const ids: string[] = [];
      const arrive = () => { ids.push(add(manager, ids.length)); };
      const start = () => open(path, { mergeThreshold: 3, targetChunkTokens: 120 }, async (request) => {
        requests.push(JSON.stringify(request));
        await new Promise((resolve) => setImmediate(resolve));
        if (during) arrive();
        return `I remember span ${requests.length}`;
      });
      let manager: ContextManager = await start();
      while (ids.length < 90) arrive();
      for (let quiet = 0; quiet < 3;) {
        const before = requests.length;
        await manager.tick();
        quiet = requests.length === before ? quiet + 1 : 0;
        if (during || quiet > 0) continue;
        arrive();
        manager.close();
        manager = await start();
      }
      const made = levels(manager);
      assert.ok(made.includes(1) && made.includes(2), 'premise: L1s and merges');
      // An id counts every stored record, not only messages: compare the message's place instead.
      const place = new Map<unknown, string>(ids.map((id, n) => [id, `message ${n}`]));
      const state = JSON.parse(JSON.stringify(
        ['summaries', 'chunks', 'mergeQueue'].map((id) => stored(manager, id)), (_, value) => place.get(value) ?? value,
      ));
      manager.close();
      return { requests, state };
    });
    assert.deepEqual(await run(true), await run(false));
  });
});
