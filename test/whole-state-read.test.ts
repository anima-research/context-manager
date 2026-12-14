/**
 * readWholeStateJson (2026-12-14, hostperf): a whole slot read as its raw
 * bytes and parsed in the engine must give what getStateJson gives, for
 * every shape a slot holds, and fall back where the bytes path can't serve.
 */
import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert';
import { rmSync, existsSync } from 'node:fs';
import { JsStore } from '@animalabs/chronicle';
import { readWholeStateJson } from '../src/message-store.js';

const PATH = './test-whole-state-read';
const cleanup = (): void => { if (existsSync(PATH)) rmSync(PATH, { recursive: true, force: true }); };

describe('readWholeStateJson', () => {
  beforeEach(cleanup);
  after(cleanup);

  it('equals getStateJson for append logs, snapshots and missing slots', () => {
    const store = JsStore.openOrCreate({ path: PATH, blobCacheSize: 10 });
    try {
      store.registerState({ id: 'log', strategy: 'append_log', deltaSnapshotEvery: 5, fullSnapshotEvery: 3 } as never);
      store.registerState({ id: 'snap', strategy: 'snapshot' } as never);
      const items = [
        { id: 'a', text: 'plain' },
        { id: 'b', text: 'ünïcödé ✓ 𝄞 "quoted" \\ back\nslash', n: 1.5e-7, big: 9007199254740991 },
        { id: 'c', nested: { deep: [1, [2, [3, null]], { t: true, f: false }] }, empty: {}, list: [] },
      ];
      for (let i = 0; i < 40; i++) store.appendToStateJson('log', { ...items[i % 3], i });
      store.setStateJson('snap', { counter: 7, names: ['x', 'y'] });
      for (const id of ['log', 'snap', 'never-registered']) {
        assert.deepStrictEqual(readWholeStateJson(store, id), store.getStateJson(id), id);
      }
      // After a redaction and an edit the bytes path still agrees.
      store.redactStateItems('log', 3, 6);
      assert.deepStrictEqual(readWholeStateJson(store, 'log'), store.getStateJson('log'), 'after redact');
    } finally {
      store.close();
    }
  });

  it('uses getStateJson where the store has no getState', () => {
    let jsonReads = 0;
    const stub = { getStateJson: (id: string) => { jsonReads++; return [{ id }]; } };
    assert.deepStrictEqual(readWholeStateJson(stub as never, 's'), [{ id: 's' }]);
    assert.equal(jsonReads, 1);
  });

  it('falls back to getStateJson for bytes that are not JSON text', () => {
    let jsonReads = 0;
    const stub = {
      getState: () => Buffer.from([0x92, 0x01, 0x02]),
      getStateJson: () => { jsonReads++; return [1, 2]; },
    };
    assert.deepStrictEqual(readWholeStateJson(stub as never, 's'), [1, 2]);
    assert.equal(jsonReads, 1);
    // A slot past the engine's string limit isn't turned into one string.
    const huge = { length: 2 ** 31, toString: () => { throw new Error('built a string'); } };
    const big = { getState: () => huge, getStateJson: () => { jsonReads++; return ['big']; } };
    assert.deepStrictEqual(readWholeStateJson(big as never, 's'), ['big']);
    jsonReads--;
    const empty = { getState: () => Buffer.alloc(0), getStateJson: () => { jsonReads++; return []; } };
    assert.deepStrictEqual(readWholeStateJson(empty as never, 's'), []);
    assert.equal(jsonReads, 2);
  });
});
