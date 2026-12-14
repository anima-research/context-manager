/**
 * The read memos /healthz and compression lean on (2026-12-14, hostperf):
 * getCompressionDebt ran heldBackChunks over every chunk and re-read the
 * compression quarantine slots on every /healthz, and one compression read
 * the whole persisted summary list several times. On a 276k-message
 * resident that was 11-23% (healthz) and 12-17% (compression) of the host's
 * main-thread time. Each memo is keyed on what it read; these tests pin that
 * a hit gives what a fresh read gives, that a write to what it read makes it
 * read again, and that a caller's edits never reach the memo.
 */

import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert';
import { rmSync, existsSync } from 'node:fs';
import { ContextManager, AutobiographicalStrategy } from '../src/index.js';
import { registerStateIfAbsent } from '../src/state-registration.js';

const PATH = './test-healthz-read-memos';
const cleanup = (): void => { if (existsSync(PATH)) rmSync(PATH, { recursive: true, force: true }); };

type Probe = {
  heldBackChunks(n: number): Set<number>;
  heldBackChunksUncached(n: number): Set<number>;
  readCompressionQuarantineProjection(strict?: boolean): Map<string, unknown>;
  readPersistedSummariesShared(): unknown;
  summariesStateId: string;
  compressionRefusalQuarantineLedgerStateId: string;
};

async function open(): Promise<{ manager: ContextManager; strategy: Probe; reads: Map<string, number> }> {
  const strategy = new AutobiographicalStrategy({ targetChunkTokens: 60, autoTickOnNewMessage: false }) as unknown as Probe;
  const manager = await ContextManager.open({ path: PATH, strategy: strategy as never });
  const store = manager.getStore() as unknown as { getStateJson: (id: string) => unknown };
  const reads = new Map<string, number>();
  const original = store.getStateJson.bind(store);
  store.getStateJson = (id: string) => { reads.set(id, (reads.get(id) ?? 0) + 1); return original(id); };
  return { manager, strategy, reads };
}

function say(manager: ContextManager, n: number): void {
  for (let i = 0; i < n; i++) {
    manager.addMessage(i % 2 ? 'Claude' : 'user', [{ type: 'text', text: `message ${i} ` + 'word '.repeat(40) }]);
  }
}

describe('read memos behind /healthz and compression', () => {
  beforeEach(cleanup);
  after(cleanup);

  it('heldBackChunks answers as a fresh scan does, before and after the chunks change', async () => {
    const { manager, strategy } = await open();
    say(manager, 40);
    manager.queryMessages({});
    for (const holdback of [1, 2, 3]) {
      assert.deepEqual([...strategy.heldBackChunks(holdback)].sort(), [...strategy.heldBackChunksUncached(holdback)].sort());
      assert.deepEqual([...strategy.heldBackChunks(holdback)].sort(), [...strategy.heldBackChunksUncached(holdback)].sort(), 'a hit');
    }
    const before = [...strategy.heldBackChunks(1)];
    const mine = strategy.heldBackChunks(1);
    mine.clear();
    assert.deepEqual([...strategy.heldBackChunks(1)], before, "a caller's edit doesn't reach the memo");
    say(manager, 40);
    manager.queryMessages({});
    assert.deepEqual([...strategy.heldBackChunks(1)].sort(), [...strategy.heldBackChunksUncached(1)].sort(), 'after more chunks');
    const debtA = JSON.stringify((strategy as unknown as { getCompressionDebt(now: number): unknown }).getCompressionDebt(1));
    const debtB = JSON.stringify((strategy as unknown as { getCompressionDebt(now: number): unknown }).getCompressionDebt(1));
    assert.equal(debtA, debtB, 'the same debt twice');
  });

  it('the quarantine projection is read once per head, and a ledger write reads it again', async () => {
    const { manager, strategy, reads } = await open();
    say(manager, 10);
    const ledger = strategy.compressionRefusalQuarantineLedgerStateId;
    const first = strategy.readCompressionQuarantineProjection();
    const count = reads.get(ledger) ?? 0;
    const second = strategy.readCompressionQuarantineProjection();
    assert.equal(reads.get(ledger) ?? 0, count, 'a hit reads no slot');
    assert.deepEqual([...second], [...first]);
    second.set('caller-only', {});
    assert.ok(!strategy.readCompressionQuarantineProjection().has('caller-only'), "a caller's edit doesn't reach the memo");
    // A strict read isn't answered by a lenient projection.
    strategy.readCompressionQuarantineProjection(true);
    assert.equal(reads.get(ledger) ?? 0, count + 1, 'strict after lenient reads');
    strategy.readCompressionQuarantineProjection(false);
    assert.equal(reads.get(ledger) ?? 0, count + 1, 'lenient after strict is a hit');
    // Any write to the ledger slot moves its head.
    const store = manager.getStore();
    registerStateIfAbsent(store, { id: ledger, strategy: 'append_log' } as never);
    (store as unknown as { appendToStateJson: (id: string, v: unknown) => void }).appendToStateJson(ledger, { kind: 'noise' });
    strategy.readCompressionQuarantineProjection();
    assert.ok((reads.get(ledger) ?? 0) > count + 1, 'a moved head reads again');
  });

  it('the shared summary list is read once per head and again after a write', async () => {
    const { manager, strategy, reads } = await open();
    say(manager, 10);
    const id = strategy.summariesStateId;
    const a = strategy.readPersistedSummariesShared();
    const n = reads.get(id) ?? 0;
    const b = strategy.readPersistedSummariesShared();
    assert.equal(reads.get(id) ?? 0, n, 'a hit reads no slot');
    assert.deepEqual(b, a);
    const store = manager.getStore();
    registerStateIfAbsent(store, { id, strategy: 'append_log' } as never);
    (store as unknown as { appendToStateJson: (id: string, v: unknown) => void }).appendToStateJson(
      id, { id: 'x', level: 1, sourceIds: ['m'], content: 'x', tokens: 1 });
    strategy.readPersistedSummariesShared();
    assert.equal(reads.get(id) ?? 0, n + 1, 'a moved head reads again');
  });
});
