/**
 * Regression tests for the message-store materialized-cache rework
 * (2026-07-25).
 *
 * `getAllInternal()` caches the deserialized messages array keyed on the
 * STORE-GLOBAL chronicle sequence. Before this fix, ANY write to any other
 * state slot (summary appends, autobio counters, framework/state, …)
 * bumped the sequence and invalidated the cache — so ingest-time chunk
 * rebuilds (which call getAll() on every new message) paid a full
 * state-slot re-materialization per message. On a 13.5k-message store with
 * inline images that was ~10s of blocked event loop per ingested message:
 * ambient traffic arrived faster than it could be ingested and the agent
 * looked permanently wedged (the mythos incident).
 *
 * The fix: mutators write through the cache (append pushes, edit replaces,
 * remove splices; range/bodyGroup removals invalidate), and when only
 * foreign slots moved the sequence the cache revalidates in O(1) via
 * item-count + last-record identity instead of re-materializing.
 *
 * These tests pin CORRECTNESS of every new cache path. (The perf win is
 * measured, not asserted — timing assertions flake in CI.)
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import { rmSync, existsSync } from 'node:fs';
import { ContextManager, AutobiographicalStrategy } from '../src/index.js';
import { registerStateIfAbsent } from '../src/state-registration.js';
import type { ContentBlock } from '@animalabs/membrane';

const TEST_STORE_PATH = './test-message-store-cache';

function cleanup(): void {
  if (existsSync(TEST_STORE_PATH)) {
    rmSync(TEST_STORE_PATH, { recursive: true, force: true });
  }
}

function textBlock(text: string): ContentBlock[] {
  return [{ type: 'text', text }];
}

function texts(manager: ContextManager): string[] {
  const { messages } = manager.queryMessages({});
  return messages.map((m) => {
    const b = m.content[0];
    return b && b.type === 'text' ? b.text : `[${b?.type}]`;
  });
}

async function openManager(): Promise<ContextManager> {
  // Autobiographical strategy so background state appends (counters,
  // resolutions, …) interleave with message appends — exactly the foreign
  // sequence bumps the revalidation path exists for.
  const strategy = new AutobiographicalStrategy({ targetChunkTokens: 300 });
  const manager = await ContextManager.open({ path: TEST_STORE_PATH, strategy });
  // The foreign slot the tests write, registered first, so the tests don't
  // rely on a chronicle creating a slot on its first write.
  registerStateIfAbsent(manager.getStore(), { id: 'test/foreign-slot', strategy: 'snapshot' });
  return manager;
}

describe('MessageStore — materialized cache write-through & revalidation', () => {
  before(cleanup);
  after(cleanup);
  beforeEach(cleanup);

  it('append write-through: reads after each append see exactly the appended tail', async () => {
    const manager = await openManager();

    const expected: string[] = [];
    for (let i = 0; i < 10; i++) {
      // Interleave a read between appends so the cache is warm when the
      // next append writes through it (the hot ingest pattern).
      manager.addMessage('user', textBlock(`m${i}`));
      expected.push(`m${i}`);
      assert.deepEqual(texts(manager), expected, `after append ${i}`);
    }
  });

  it('foreign state-slot writes do not corrupt or stale the cache (revalidation path)', async () => {
    const manager = await openManager();
    const store = manager.getStore();

    manager.addMessage('user', textBlock('a'));
    manager.addMessage('user', textBlock('b'));
    assert.deepEqual(texts(manager), ['a', 'b'], 'warm the cache');

    // Bump the store-global sequence with writes the messages slot never
    // sees. Pre-fix this invalidated the cache (correct but quadratic);
    // post-fix the O(1) revalidation must return the SAME content.
    store.setStateJson('test/foreign-slot', { tick: 1 });
    store.setStateJson('test/foreign-slot', { tick: 2 });
    assert.deepEqual(texts(manager), ['a', 'b'], 'unchanged after foreign writes');

    // And a subsequent append still lands correctly on the revalidated cache.
    manager.addMessage('user', textBlock('c'));
    assert.deepEqual(texts(manager), ['a', 'b', 'c'], 'append after revalidation');
  });

  it('foreign state-slot writes keep the mapped getAll() array; own writes replace it', async () => {
    const manager = await openManager();
    const store = manager.getStore();
    manager.addMessage('user', textBlock('a'));
    const id = manager.addMessage('user', textBlock('b'));
    const warm = manager.getAllMessages();
    store.setStateJson('test/foreign-slot', { tick: 1 });
    assert.strictEqual(manager.getAllMessages(), warm, 'same array across a foreign write');
    manager.addMessage('user', textBlock('c'));
    const appended = manager.getAllMessages();
    assert.notStrictEqual(appended, warm, 'append replaces the array');
    assert.strictEqual(appended[0], warm[0], 'append keeps earlier message objects');
    manager.editMessage(id, textBlock('B'));
    const edited = manager.getAllMessages();
    assert.notStrictEqual(edited, appended, 'edit replaces the array');
    assert.deepEqual(texts(manager), ['a', 'B', 'c']);
  });

  it('edit write-through: edited content is visible without re-materialization', async () => {
    const manager = await openManager();

    const id = manager.addMessage('user', textBlock('original'));
    manager.addMessage('user', textBlock('tail'));
    assert.deepEqual(texts(manager), ['original', 'tail']);

    manager.editMessage(id, textBlock('edited'));
    assert.deepEqual(texts(manager), ['edited', 'tail'], 'edit visible through cache');

    // Edit is also correct when foreign writes intervene before the read.
    manager.getStore().setStateJson('test/foreign-slot', { tick: 3 });
    assert.deepEqual(texts(manager), ['edited', 'tail'], 'edit survives revalidation');
  });

  it('remove write-through: single removal splices correctly at head, middle, and tail', async () => {
    const manager = await openManager();

    const ids: string[] = [];
    for (const t of ['a', 'b', 'c', 'd', 'e']) {
      ids.push(manager.addMessage('user', textBlock(t)));
    }
    assert.deepEqual(texts(manager), ['a', 'b', 'c', 'd', 'e']);

    manager.removeMessage(ids[2]); // middle
    assert.deepEqual(texts(manager), ['a', 'b', 'd', 'e'], 'middle removal');

    manager.removeMessage(ids[0]); // head
    assert.deepEqual(texts(manager), ['b', 'd', 'e'], 'head removal');

    manager.removeMessage(ids[4]); // tail
    assert.deepEqual(texts(manager), ['b', 'd'], 'tail removal');

    // Appends after removals continue from the correct state.
    manager.addMessage('user', textBlock('f'));
    assert.deepEqual(texts(manager), ['b', 'd', 'f'], 'append after removals');
  });

  it('range removal invalidates cleanly', async () => {
    const manager = await openManager();

    const ids: string[] = [];
    for (const t of ['a', 'b', 'c', 'd', 'e']) {
      ids.push(manager.addMessage('user', textBlock(t)));
    }
    assert.deepEqual(texts(manager), ['a', 'b', 'c', 'd', 'e'], 'warm the cache');

    manager.removeMessages(ids[1], ids[3]);
    assert.deepEqual(texts(manager), ['a', 'e'], 'range removed');

    manager.addMessage('user', textBlock('f'));
    assert.deepEqual(texts(manager), ['a', 'e', 'f'], 'append after range removal');
  });

  it('branch operations see the correct per-branch message set', async () => {
    const manager = await openManager();

    manager.addMessage('user', textBlock('a'));
    const forkId = manager.addMessage('user', textBlock('b'));
    manager.addMessage('user', textBlock('c'));
    assert.deepEqual(texts(manager), ['a', 'b', 'c'], 'warm the cache on the main branch');

    manager.branchAt(forkId, 'fork-test');
    // branchAt creates the branch without switching — the warm cache must
    // still serve the current branch unchanged.
    assert.deepEqual(texts(manager), ['a', 'b', 'c'], 'current branch unchanged after branchAt');

    await manager.switchBranch('fork-test');
    // The fork contains messages up to and including the fork point; the
    // cache is keyed by branch name and must not leak the old branch's tail.
    assert.deepEqual(texts(manager), ['a', 'b'], 'fork sees the truncated set');

    manager.addMessage('user', textBlock('d'));
    assert.deepEqual(texts(manager), ['a', 'b', 'd'], 'append on the fork');
  });

  // A branch cut at the slot's newest message holds exactly the cached
  // messages, so switching to it keeps the materialized cache instead of
  // re-reading the whole slot (getStateJson): on a 275k-message resident
  // each such switch blocked the loop for 1.3-1.9 s (a suppress cuts one).
  function countFullReads(manager: ContextManager): { reads: number } {
    const store = manager.getStore() as unknown as { getStateJson: (id: string) => unknown; getState: (id: string) => unknown };
    const counter = { reads: 0 };
    const original = store.getStateJson.bind(store);
    const originalBytes = store.getState.bind(store);
    store.getStateJson = (id: string) => {
      if (id.endsWith('messages')) counter.reads++;
      return original(id);
    };
    store.getState = (id: string) => {
      if (id.endsWith('messages')) counter.reads++;
      return originalBytes(id);
    };
    return counter;
  }

  it('a switch to a branch cut at the head keeps the cache, and writes after it stay per-branch', async () => {
    const manager = await openManager();
    const main = manager.currentBranch().name;
    manager.addMessage('user', textBlock('a'));
    manager.addMessage('user', textBlock('b'));
    const head = manager.addMessage('user', textBlock('c'));
    assert.deepEqual(texts(manager), ['a', 'b', 'c'], 'warm the cache');
    const counter = countFullReads(manager);

    manager.branchAt(head, 'at-head');
    await manager.switchBranch('at-head');
    assert.deepEqual(texts(manager), ['a', 'b', 'c'], 'the branch at the head holds every message');
    assert.equal(counter.reads, 0, 'no full re-read for a branch at the same slot head');

    // Writes on the new branch go through the re-homed cache.
    manager.addMessage('user', textBlock('d'));
    const second = manager.queryMessages({}).messages[1]!;
    manager.removeMessage(second.id);
    assert.deepEqual(texts(manager), ['a', 'c', 'd'], 'append and removal on the new branch');

    // The branch it came from never saw them.
    await manager.switchBranch(main);
    assert.deepEqual(texts(manager), ['a', 'b', 'c'], 'the original branch is unchanged');
    await manager.switchBranch('at-head');
    assert.deepEqual(texts(manager), ['a', 'c', 'd'], 'and the new one kept its writes');
  });

  it('a branch cut before the head is still read in full', async () => {
    const manager = await openManager();
    manager.addMessage('user', textBlock('a'));
    const cut = manager.addMessage('user', textBlock('b'));
    manager.addMessage('user', textBlock('c'));
    assert.deepEqual(texts(manager), ['a', 'b', 'c']);
    const counter = countFullReads(manager);
    manager.branchAt(cut, 'earlier');
    await manager.switchBranch('earlier');
    assert.deepEqual(texts(manager), ['a', 'b']);
    assert.ok(counter.reads >= 1, 'another head means another value: re-read');
  });

  it('a cache that survives a reopen-free round trip across many head branches stays exact', async () => {
    const manager = await openManager();
    const expected: string[] = [];
    let last = '';
    for (let i = 0; i < 30; i++) {
      last = manager.addMessage('user', textBlock(`m${i}`));
      expected.push(`m${i}`);
    }
    assert.deepEqual(texts(manager), expected);
    for (let k = 0; k < 5; k++) {
      manager.branchAt(last, `hop-${k}`);
      await manager.switchBranch(`hop-${k}`);
      last = manager.addMessage('user', textBlock(`hop${k}`));
      expected.push(`hop${k}`);
      assert.deepEqual(texts(manager), expected, `after hop ${k}`);
    }
    // A fresh manager on the same store reads the same thing from disk.
    await manager.close();
    const reopened = await openManager();
    await reopened.switchBranch('hop-4');
    assert.deepEqual(texts(reopened), expected, 'disk agrees with the re-homed cache');
  });
});
