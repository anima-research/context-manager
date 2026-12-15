/**
 * MessageStores over one store share one copy of the slot's messages, which
 * each one's writes are made to as well.
 *
 * Each used to hold its own copy, which a sibling's write made stale: a
 * local append must not re-certify an id index or messages it changed.
 *
 * Reproducer by Astra (2026-10-07): A stores [A, B, C] and warms its caches;
 * a sibling removes A; A appends D; A.get(id-of-B) returned C under B's id,
 * while the raw slot was correctly [B, C, D]. The append stamped A's index
 * as current although the sibling's removal had shifted every ordinal.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { MessageStore } from '../src/index.js';

/** Count whole-slot materializations of the message slot while `run` executes. */
function countingSlotReads(run: () => void): number {
  const proto = JsStore.prototype as unknown as { getStateJson(id: string): unknown };
  const original = proto.getStateJson;
  let reads = 0;
  proto.getStateJson = function (this: JsStore, id: string) {
    if (id === 'messages') reads++;
    return original.call(this, id);
  };
  try {
    run();
  } finally {
    proto.getStateJson = original;
  }
  return reads;
}

const text = (message: { content: Array<{ type: string }> } | null) =>
  (message?.content[0] as { text?: string } | undefined)?.text;

describe('MessageStore siblings on one store', () => {
  it('a local append does not certify an id index a sibling removal made stale', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-sibling-append-'));
    const root = JsStore.create({ path: join(dir, 'store') });
    try {
      MessageStore.register(root);
      const a = new MessageStore(root);
      const first = a.append('user', [{ type: 'text', text: 'A' }]);
      const second = a.append('user', [{ type: 'text', text: 'B' }]);
      a.append('user', [{ type: 'text', text: 'C' }]);
      a.getAll(); // warm

      const sibling = new MessageStore(root);
      sibling.remove(first.id);
      a.append('user', [{ type: 'text', text: 'D' }]);

      assert.equal(text(a.get(second.id)), 'B', 'B under B\'s id, not C');
      assert.deepEqual(a.getAll().map((m) => text(m)), ['B', 'C', 'D']);
      assert.deepEqual(
        (root.getStateJson('messages') as Array<{ content: Array<{ text: string }> }>).map((m) => m.content[0]!.text),
        ['B', 'C', 'D'],
        'the slot was always right; the index was the liar',
      );
    } finally {
      root.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a local append does not certify a materialized cache a sibling edit made stale', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-sibling-append-edit-'));
    const root = JsStore.create({ path: join(dir, 'store') });
    try {
      MessageStore.register(root);
      const a = new MessageStore(root);
      const first = a.append('user', [{ type: 'text', text: 'A' }]);
      a.append('user', [{ type: 'text', text: 'B' }]);
      a.getAll(); // warm

      const sibling = new MessageStore(root);
      sibling.edit(first.id, [{ type: 'text', text: 'A-edited' }]); // count preserved
      a.append('user', [{ type: 'text', text: 'C' }]);

      assert.deepEqual(a.getAll().map((m) => text(m)), ['A-edited', 'B', 'C']);
      assert.equal(text(a.get(first.id)), 'A-edited');
    } finally {
      root.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a local edit or removal followed by an append keeps a warm cache warm', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-local-edit-append-'));
    const root = JsStore.create({ path: join(dir, 'store') });
    try {
      MessageStore.register(root);
      const a = new MessageStore(root);
      const first = a.append('user', [{ type: 'text', text: 'A' }]);
      const second = a.append('user', [{ type: 'text', text: 'B' }]);
      a.append('user', [{ type: 'text', text: 'C' }]);
      a.getAll(); // warm

      // One instance, its own writes: no whole-slot reload at any point.
      const reads = countingSlotReads(() => {
        a.edit(first.id, [{ type: 'text', text: 'A-edited' }]);
        a.append('user', [{ type: 'text', text: 'D' }]);
        assert.deepEqual(a.getAll().map((m) => text(m)), ['A-edited', 'B', 'C', 'D']);
        a.remove(second.id);
        a.append('user', [{ type: 'text', text: 'E' }]);
        assert.deepEqual(a.getAll().map((m) => text(m)), ['A-edited', 'C', 'D', 'E']);
        assert.equal(text(a.get(first.id)), 'A-edited');
      });
      assert.equal(reads, 0, 'the cache stayed hot through local edit, remove and append');

      // Nor does a sibling's write cost one.
      const sibling = new MessageStore(root);
      const siblingReads = countingSlotReads(() => {
        sibling.edit(first.id, [{ type: 'text', text: 'A-sibling' }]);
        a.append('user', [{ type: 'text', text: 'F' }]);
        assert.equal(text(a.getAll()[0]), 'A-sibling');
      });
      assert.equal(siblingReads, 0, 'a sibling writes to the same messages');
    } finally {
      root.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** A store with two MessageStores on its message slot: `reader`, warmed on [A, B], and `sibling`. */
function siblings(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'cm-sibling-tail-'));
  const root = JsStore.create({ path: join(dir, 'store') });
  t.after(() => {
    root.close();
    rmSync(dir, { recursive: true, force: true });
  });
  MessageStore.register(root);
  const reader = new MessageStore(root);
  const first = reader.append('user', [{ type: 'text', text: 'A' }]);
  reader.append('user', [{ type: 'text', text: 'B' }]);
  reader.getAll(); // warm
  return { root, reader, first, sibling: new MessageStore(root) };
}

const texts = (store: MessageStore) => store.getAll().map((m) => text(m));

/** The indices the message slot's point lookups read while `run` executes, in order. */
function pointLookupsDuring(run: () => void): number[] {
  const proto = JsStore.prototype as unknown as { getStateItemJson(id: string, index: number): unknown };
  const original = proto.getStateItemJson;
  const indices: number[] = [];
  proto.getStateItemJson = function (this: JsStore, id: string, index: number) {
    if (id === 'messages') indices.push(index);
    return original.call(this, id, index);
  };
  try {
    run();
  } finally {
    proto.getStateItemJson = original;
  }
  return indices;
}

describe('MessageStores on one slot share its messages', () => {
  it('a store derived onto a view that already has one open replaces its messages and its index', (t) => {
    const { root, reader, first } = siblings(t);
    const view = (root as JsStore & { view(branch: string): JsStore }).view(root.currentBranch().name);
    const early = new MessageStore(view);
    assert.equal(text(early.get(first.id)), 'A'); // indexed before the removal below
    reader.remove(first.id);
    const derived = reader.deriveOnto(view);
    assert.equal(derived.get(first.id), null);
    assert.deepEqual(texts(derived), ['B']);
    assert.deepEqual(texts(early), ['B']);
  });

  it('a second one reads and holds nothing of its own', (t) => {
    const { root, reader } = siblings(t);
    const held = reader.getAll();
    const reads = countingSlotReads(() => {
      const second = new MessageStore(root);
      assert.equal(second.getAll(), held, 'the same messages, not another copy of them');
      assert.equal(second.sequenceOf(held[1]!.id), held[1]!.sequence);
    });
    assert.equal(reads, 0);
    const isolated = new MessageStore(root, { namespace: 'other' });
    assert.deepEqual(isolated.getAll(), [], "another slot's messages are its own");
  });

  it('an unused one reads nothing, and the first read is one', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-slot-lazy-'));
    const path = join(dir, 'store');
    const written = JsStore.create({ path });
    MessageStore.register(written);
    const ids = ['A', 'B', 'C'].map((s) => new MessageStore(written).append('user', [{ type: 'text', text: s }]).id);
    written.close();
    const root = JsStore.openOrCreate({ path });
    t.after(() => { root.close(); rmSync(dir, { recursive: true, force: true }); });
    let stores: MessageStore[] = [];
    assert.equal(countingSlotReads(() => { stores = [new MessageStore(root), new MessageStore(root)]; }), 0);
    assert.equal(countingSlotReads(() => assert.equal(text(stores[0]!.get(ids[1]!)), 'B')), 1);
    assert.equal(countingSlotReads(() => assert.deepEqual(texts(stores[1]!), ['A', 'B', 'C'])), 0);
  });

  it("messages that are held aren't looked up through chronicle, which would keep a copy of the slot for it", (t) => {
    const { reader, first } = siblings(t);
    reader.append('user', [{ type: 'text', text: 'C' }]);
    const lookups = pointLookupsDuring(() => {
      assert.equal(text(reader.get(first.id)), 'A');
      assert.deepEqual(reader.getWindow(0, 2).messages.map((m) => text(m)), ['A', 'B']);
      reader.edit(first.id, [{ type: 'text', text: 'A-edited' }]);
      assert.equal(text(reader.get(first.id)), 'A-edited');
    });
    assert.deepEqual(lookups, []);
  });

  it('what a write leaves in memory is what the store reads back', (t) => {
    const { root, reader, first } = siblings(t);
    const odd = { type: 'text', text: 'lone \uD800 half', extra: undefined } as never;
    reader.edit(first.id, [odd]);
    const added = reader.append('user', [odd], { z: 1, a: undefined } as never);
    const held = [reader.get(first.id)!, reader.get(added.id)!];
    const view = (root as JsStore & { view(branch: string): JsStore }).view(root.currentBranch().name);
    const cold = new MessageStore(view); // another handle: a copy of its own, read from the store
    assert.notEqual(cold.getAll(), reader.getAll());
    for (const message of held) assert.equal(JSON.stringify(message), JSON.stringify(cold.get(message.id)));
  });

  it("holds a sibling's appends, in order", (t) => {
    const { reader, sibling } = siblings(t);
    const appended = sibling.append('user', [{ type: 'text', text: 'X' }]);
    sibling.append('user', [{ type: 'text', text: 'Y' }]);
    let lookups: number[] = [];
    const reads = countingSlotReads(() => {
      lookups = pointLookupsDuring(() => assert.deepEqual(texts(reader), ['A', 'B', 'X', 'Y']));
    });
    assert.equal(reads, 0, "the sibling's appends cost no reload");
    assert.deepEqual(lookups, [], 'nor a lookup');
    assert.equal(countingSlotReads(() => assert.equal(text(reader.get(appended.id)), 'X')), 0, 'and finds the appended record by id');
  });

  it("keeps its cache through its own append after a sibling's, and through its own edit or removal before one", (t) => {
    const { reader, sibling, first } = siblings(t);
    const reads = countingSlotReads(() => {
      sibling.append('user', [{ type: 'text', text: 'X' }]);
      const own = reader.append('assistant', [{ type: 'text', text: 'C' }]);
      assert.deepEqual(texts(reader), ['A', 'B', 'X', 'C']);
      reader.edit(first.id, [{ type: 'text', text: 'A-edited' }]);
      sibling.append('user', [{ type: 'text', text: 'Y' }]);
      assert.deepEqual(texts(reader), ['A-edited', 'B', 'X', 'C', 'Y']);
      reader.remove(own.id);
      sibling.append('user', [{ type: 'text', text: 'Z' }]);
      assert.deepEqual(texts(reader), ['A-edited', 'B', 'X', 'Y', 'Z']);
    });
    assert.equal(reads, 0, "appends, its own and a sibling's, and its own edit and removal cost no reload");
  });

  for (const write of ['edit', 'remove'] as const) {
    it(`holds a sibling's ${write} and then its append`, (t) => {
      const { reader, sibling, first } = siblings(t);
      if (write === 'edit') sibling.edit(first.id, [{ type: 'text', text: 'A-sibling' }]);
      else sibling.remove(first.id);
      sibling.append('user', [{ type: 'text', text: 'X' }]);
      const reads = countingSlotReads(() => {
        assert.deepEqual(texts(reader), write === 'edit' ? ['A-sibling', 'B', 'X'] : ['B', 'X']);
      });
      assert.equal(reads, 0, `a sibling's ${write} is made to the same messages`);
    });
  }

  it("reloads a slot whose length a write outside MessageStore changed, with a sibling's append", (t) => {
    const { root, reader, sibling } = siblings(t);
    sibling.append('user', [{ type: 'text', text: 'X' }]);
    const raw = root.getStateJson('messages') as unknown[];
    root.setStateJson('messages', raw.slice(1));
    const reads = countingSlotReads(() => {
      assert.deepEqual(texts(reader), ['B', 'X']);
    });
    assert.equal(reads, 1);
  });

  it("reloads when an appended record doesn't read by point lookup", (t) => {
    const { reader, sibling } = siblings(t);
    const proto = JsStore.prototype as unknown as { getStateItemJson(id: string, index: number): unknown };
    const original = proto.getStateItemJson;
    proto.getStateItemJson = function (this: JsStore, id: string, index: number) {
      return id === 'messages' && index === 2 ? null : original.call(this, id, index);
    };
    let reads: number;
    try {
      sibling.append('user', [{ type: 'text', text: 'X' }]);
      reads = countingSlotReads(() => {
        assert.deepEqual(texts(reader), ['A', 'B', 'X']);
      });
    } finally {
      proto.getStateItemJson = original;
    }
    assert.equal(reads, 1, 'the slot is reloaded, not the cache left short');
  });

  it('reloads after a write outside MessageStore that leaves the count as it was', (t) => {
    const { root, reader } = siblings(t);
    const raw = root.getStateJson('messages') as Array<Record<string, unknown>>;
    root.setStateJson('messages', [raw[0], { ...raw[1], id: 'replaced', content: [{ type: 'text', text: 'Z' }] }]);
    const reads = countingSlotReads(() => {
      assert.deepEqual(texts(reader), ['A', 'Z']);
    });
    assert.equal(reads, 1);
  });

  it('reloads on another branch, where the cached records may not be the slot\'s', (t) => {
    // On the side branch a record is replaced outside MessageStore, and a
    // sibling appends one: the slot grew by the one append, as it would have
    // on the first branch.
    const { root, reader, sibling } = siblings(t);
    root.createBranch('side');
    root.switchBranch('side');
    const raw = root.getStateJson('messages') as Array<Record<string, unknown>>;
    root.setStateJson('messages', [raw[0], { ...raw[1], content: [{ type: 'text', text: 'Z' }] }]);
    sibling.append('user', [{ type: 'text', text: 'C' }]);
    const reads = countingSlotReads(() => {
      assert.deepEqual(texts(reader), ['A', 'Z', 'C']);
    });
    assert.equal(reads, 1);
  });
});
