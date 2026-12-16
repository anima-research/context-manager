/**
 * Compression reads positions, L1 coverage and summaries from indexes the
 * strategy keeps, and used to build its own for every call. Random histories
 * must give the same requests and stored state either way.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import type { SummaryEntry } from '../src/types/index.js';

type Listing = ReadonlyArray<{ id: string }>;
interface Internals {
  chunks: Array<{ messages: Listing }>;
  summaries: SummaryEntry[];
  _storeOrder: Map<string, number>;
  _storeOrderSource: Listing | null | undefined;
  ownedMembers(): { members: string[]; chunkMember: Set<string> };
  stillHeldAsStored(stateId: string): boolean;
  summaryIndex(): ReadonlyMap<string, SummaryEntry>;
  mergePositionIndex(): Map<string, number>;
  l1ByMessageIndex(): Map<string, string>;
  positionIndex(messages: Listing): ReadonlyMap<string, number>;
}
const internals = (strategy: AutobiographicalStrategy) => strategy as unknown as Internals;

/** Read the store each time and build each index anew. */
function asBefore(strategy: AutobiographicalStrategy): void {
  const s = internals(strategy);
  s.stillHeldAsStored = () => false;
  s.summaryIndex = () => new Map(s.summaries.map((summary) => [summary.id, summary]));
  s.positionIndex = (messages) => new Map(messages.map((message, i) => [message.id, i]));
  s.l1ByMessageIndex = () => {
    const map = new Map<string, string>();
    for (const summary of s.summaries) {
      if (summary.level === 1) for (const id of summary.sourceIds) if (!map.has(id)) map.set(id, summary.id);
    }
    return map;
  };
  s.mergePositionIndex = () => {
    const listing = s._storeOrderSource;
    if (listing?.length === 0) return new Map();
    const { members, chunkMember } = s.ownedMembers();
    if (!listing) return new Map(members.map((id, i) => [id, i] as const));
    const index = new Map(s._storeOrder);
    let position = listing.length;
    for (const id of members) if (!index.has(id) && chunkMember.has(id)) index.set(id, position++);
    return index;
  };
}

function random(seed: number): () => number {
  let state = seed;
  return () => ((state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff);
}

const STATES = ['summaries', 'chunks', 'mergeQueue', 'merge-quarantine', 'counter', 'compression-refusal-quarantine-events'];

function statesOf(manager: ContextManager): unknown {
  return Object.fromEntries(STATES.map((id) => {
    let value: unknown;
    try { value = manager.getStore().getStateJson(`default/autobio:${id}`); } catch { value = null; }
    // The store draws event ids at random.
    return [id, JSON.parse(JSON.stringify(value ?? null, (key, inner) => (key === 'eventId' ? undefined : inner)))];
  }));
}

/** A model whose answer depends on every byte of its request, and which refuses some. */
function model(requests: string[]) {
  return {
    complete: async (request: NormalizedRequest) => {
      const hash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
      requests.push(hash);
      const refused = hash.startsWith('0');
      return {
        content: refused ? [] : [{ type: 'text', text: `I remember ${hash} ${'and more '.repeat(8)}` }],
        stopReason: refused ? 'refusal' : 'end_turn',
        usage: { inputTokens: 500, outputTokens: 40 },
      };
    },
  } as never;
}

const strategyFor = (mergeThreshold: number, targetChunkTokens = 120) => new AutobiographicalStrategy({
  adaptiveResolution: true, hierarchical: true, autoTickOnNewMessage: false, compressionModel: 'mock',
  headWindowTokens: 100, recentWindowTokens: 300, targetChunkTokens, summaryTargetTokens: 60,
  minChunkCharsForLLM: 1, mergeThreshold,
});

async function withManager<T>(strategy: AutobiographicalStrategy, membrane: never, work: (manager: ContextManager) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'cm-history-cost-'));
  const manager = await ContextManager.open({ path: join(dir, 'store'), strategy, membrane });
  manager.setToolDefinitions([{ name: 'fake_tool', description: 'synthetic', inputSchema: { type: 'object', properties: {} } }] as never);
  try {
    return await work(manager);
  } finally {
    manager.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const say = (text: string): ContentBlock[] => [{ type: 'text', text }];

/** Turns with tools, edits, removals, pins, holds and compiles, all drawn from `seed`. */
async function history(seed: number, before: boolean) {
  const requests: string[] = [];
  const steps: string[] = [];
  const seen = { l1: 0, merged: 0, refusedRequests: 0 };
  const strategy = strategyFor(3);
  if (before) asBefore(strategy);
  const states = await withManager(strategy, model(requests), async (manager) => {
    const next = random(seed);
    const pick = (n: number) => Math.floor(next() * n);
    const words = (n: number) => Array.from({ length: n }, () => ['alpha', 'beta', 'gamma', 'delta', 'tool', 'memory'][pick(6)]).join(' ');
    const ids: string[] = [];
    let pins: string[] = [];
    let held: string[] = [];
    const attempt = (name: string, work: () => void): void => {
      try { work(); steps.push(name); } catch (error) { steps.push(`${name}: ${(error as Error).message.slice(0, 80)}`); }
    };
    for (let n = 0; n < 220; n++) {
      const roll = next();
      if (roll < 0.62) {
        ids.push(manager.addMessage('user', say(`${n} ${words(20)}`)));
        if (next() < 0.35) {
          ids.push(manager.addMessage('Claude', [...say(words(8)), { type: 'tool_use', id: `t${n}`, name: 'fake_tool', input: { n } } as ContentBlock]));
          ids.push(manager.addMessage('user', [{ type: 'tool_result', toolUseId: `t${n}`, content: words(25) } as ContentBlock]));
        }
        ids.push(manager.addMessage('Claude', say(words(25))));
      } else if (roll < 0.69) {
        attempt('edit', () => manager.editMessage(ids[pick(ids.length)]!, say(`edited ${n} ${words(15)}`)));
      } else if (roll < 0.74) {
        attempt('remove', () => { const [id] = ids.splice(pick(ids.length), 1); manager.removeMessage(id!); });
      } else if (roll < 0.79) {
        attempt('pin', () => { const at = pick(ids.length); pins.push(manager.pinRange(ids[at]!, ids[Math.min(ids.length - 1, at + pick(3))]!)); });
      } else if (roll < 0.83) {
        attempt('unpin', () => { for (const pin of pins) manager.unpin(pin); pins = []; });
      } else if (roll < 0.88) {
        attempt('hold', () => { held.push(...ids.slice(-1 - pick(12))); manager.holdCompression(held); });
      } else if (roll < 0.93) {
        attempt('release', () => { manager.releaseCompression(held); held = []; });
      } else {
        try {
          const { messages } = await manager.compile({ maxTokens: 4_000, reserveForResponse: 200 });
          steps.push(createHash('sha256').update(JSON.stringify(messages)).digest('hex'));
        } catch (error) {
          steps.push(`compile: ${(error as Error).name}`);
        }
      }
      for (let ticks = pick(4); ticks > 0; ticks--) await manager.tick();
    }
    manager.releaseCompression(held);
    for (let quiet = 0; quiet < 3;) { const sent = requests.length; await manager.tick(); quiet = requests.length === sent ? quiet + 1 : 0; }
    seen.l1 = internals(strategy).summaries.filter((s) => s.level === 1).length;
    seen.merged = internals(strategy).summaries.filter((s) => s.level > 1).length;
    seen.refusedRequests = requests.filter((hash) => hash.startsWith('0')).length;
    return statesOf(manager);
  });
  return { requests, steps, states, seen };
}

describe('the indexes compression shares', () => {
  it('give the same requests and stored state as indexes built for each call', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    const seen = { l1: 0, merged: 0, refusedRequests: 0 };
    for (let seed = 1; seed <= 12; seed++) {
      const was = await history(seed, true);
      const is = await history(seed, false);
      assert.deepEqual(is, was, `seed ${seed}`);
      for (const key of ['l1', 'merged', 'refusedRequests'] as const) seen[key] += is.seen[key];
    }
    assert.ok(seen.l1 > 100 && seen.merged > 20 && seen.refusedRequests > 0, `the histories compress, merge and refuse: ${JSON.stringify(seen)}`);
  });

  it('are not built again from every message for one L1', async () => {
    const messages = 800;
    const requests: string[] = [];
    const strategy = strategyFor(6, 400);
    await withManager(strategy, model(requests), async (manager) => {
      for (let n = 0; n < messages; n++) manager.addMessage(n % 2 ? 'Claude' : 'user', say(`${n} ${'word '.repeat(30)}`));
      const l1s = () => internals(strategy).summaries.filter((s) => s.level === 1).length;
      const set = Map.prototype.set;
      let entries = 0;
      const perL1: number[] = [];
      for (let quiet = 0; quiet < 3;) {
        const [sent, landed] = [requests.length, l1s()];
        entries = 0;
        Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) { entries++; return set.call(this, key, value); };
        try { await manager.tick(); } finally { Map.prototype.set = set; }
        if (l1s() > landed) perL1.push(entries);
        quiet = requests.length === sent ? quiet + 1 : 0;
      }
      assert.ok(perL1.length > 20, `premise: ${perL1.length} L1s`);
      const most = Math.max(...perL1.slice(1));
      assert.ok(most < messages, `an L1 put up to ${most} entries in maps, over ${messages} messages`);
    });
  });
});
