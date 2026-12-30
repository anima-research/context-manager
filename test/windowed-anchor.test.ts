/**
 * Windowed passthrough's anchor over the agent's window (agent-framework
 * #291, src/strategies/windowed-passthrough.ts).
 *
 * While the window is the record (legacy mode) the anchor is a sequence, as
 * it always was, and the slot holds `{ anchor }`. Once a host presents rows
 * the anchor is an index ordinal: the window is the row at it and every row
 * presented after it. A sequence anchor is converted where a branch is
 * first read in presented mode, to the ordinal of the first row in the
 * window stored at that sequence or after, so the window at the conversion
 * is the one the sequence gave, where no row stored before the sequence has
 * been presented after the row it names since the write-down; it is written
 * as `{ anchor, ordinal, v: 2 }`
 * when it is made (an anchor of 0, the start, isn't written, since it
 * converts to the whole window whenever it is converted; a write that
 * fails is made again by the next compile that isn't a dryRun, or
 * getAnchorOrdinal() (getAnchor() doesn't): see presentedAnchor), keeping the
 * sequence for a release that reads it alone,
 * so a reload reads the ordinal back rather than converting again. From
 * then on a row stored before the anchor's sequence and presented later is
 * in the window, which a sequence anchor leaves out. A re-anchor or
 * setAnchorOrdinal writes `moved: true` beside them, so setAnchor of the
 * sequence the anchor has converts it again rather than keeping it.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, existsSync } from 'node:fs';
import type { ContentBlock } from '@animalabs/membrane';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager, WindowedPassthroughStrategy } from '../src/index.js';
import type { CompileResult } from '../src/index.js';

const BASE = './test-windowed-anchor';
let storeSeq = 0;
function freshPath(): string {
  const path = `${BASE}-${storeSeq++}`;
  if (existsSync(path)) rmSync(path, { recursive: true, force: true });
  return path;
}
after(() => {
  for (let i = 0; i < storeSeq + 1; i++) {
    const p = `${BASE}-${i}`;
    if (existsSync(p)) rmSync(p, { recursive: true, force: true });
  }
});

const ANCHOR = 'zz/windowed:anchor';
const BIG = { maxTokens: 1_000_000, reserveForResponse: 0 };
const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
/** About 51 tokens a message, so a budget of 250 holds four. */
const long = (t: string): ContentBlock[] => text(`${t}-${'x'.repeat(200)}`);
const OVERFLOW = { maxTokens: 300, reserveForResponse: 50 };

function texts(result: CompileResult): string[] {
  return result.messages.map((m) => (m.content[0] as { text: string }).text.split('-')[0]!);
}

async function open(path: string, options: { viewFilter?: (m: { metadata?: Record<string, unknown> }) => boolean } = {}) {
  const strategy = new WindowedPassthroughStrategy({ anchorStateId: ANCHOR });
  const cm = await ContextManager.open({ path, namespace: 'zz', strategy, ...(options as object) });
  return { cm, strategy };
}

function slot(cm: ContextManager): unknown {
  return cm.getStore().getStateJson(ANCHOR);
}

function sequenceOf(cm: ContextManager, id: string): number {
  return cm.getMessage(id)!.sequence;
}

describe('windowed passthrough: the anchor while the window is the record', () => {
  it('stays a sequence, and the slot holds { anchor } as it always has', async () => {
    const { cm, strategy } = await open(freshPath());
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map((t) => cm.addMessage('u', long(t)));
    strategy.setAnchor(sequenceOf(cm, ids[1]!));
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, ids[1]!) });
    assert.equal(strategy.getAnchorOrdinal(), undefined, 'no ordinal in legacy mode');

    // A re-anchor writes the same shape.
    const result = await cm.compile(OVERFLOW);
    assert.ok(result.messages.length < 5, 'the overflow re-anchored');
    assert.deepEqual(slot(cm), { anchor: strategy.getAnchor() });
    assert.equal(cm.windowMode(), 'legacy');
    cm.close();
  });

  // CM #350 bot review, wave 5, finding 35: in legacy mode a move has no
  // ordinal to look up, so it reads no listing of the record.
  it('a move reads no listing of the record', async () => {
    const { cm, strategy } = await open(freshPath());
    const ids = ['a', 'b', 'c'].map((t) => cm.addMessage('u', text(t)));
    const own = cm as unknown as { mergedMessageView: () => unknown };
    const merged = own.mergedMessageView;
    let moving = false;
    let listings = 0;
    own.mergedMessageView = function (this: unknown) {
      if (moving) listings++;
      return merged.call(this);
    };
    try {
      for (const id of ids) {
        moving = true;
        strategy.setAnchor(sequenceOf(cm, id));
        moving = false;
        cm.addMessage('u', text('after'));
      }
    } finally {
      delete (own as { mergedMessageView?: unknown }).mergedMessageView;
    }
    assert.equal(cm.windowMode(), 'legacy', 'setup: legacy mode');
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, ids[2]!) }, 'setup: the moves were made');
    assert.equal(listings, 0, 'no move read the merged record');
    cm.close();
  });
});

describe('windowed passthrough: a sequence anchor once rows are presented', () => {
  it('converts to the same window at the first presentation, and writes the conversion when it makes it', async () => {
    const { cm, strategy } = await open(freshPath());
    const ids = ['a', 'b', 'c', 'd', 'e'].map((t) => cm.addMessage('u', text(t)));
    const anchor = sequenceOf(cm, ids[2]!);
    strategy.setAnchor(anchor);
    const legacy = await cm.compile(BIG);
    assert.deepEqual(texts(legacy), ['c', 'd', 'e']);

    cm.presentRows([]);
    // A preview converts for itself and writes nothing.
    const head = cm.getStore().currentSequence();
    assert.deepEqual(texts(await cm.compile(BIG, undefined, { dryRun: true })), ['c', 'd', 'e']);
    assert.deepEqual(slot(cm), { anchor });
    assert.equal(cm.getStore().currentSequence(), head, 'a preview writes nothing');
    const converted = await cm.compile(BIG);
    assert.deepEqual(converted.messages, legacy.messages, 'byte-identical across the first presentation');
    assert.equal(strategy.getAnchorOrdinal(), cm.ordinalOf(ids[2]!), 'the first row in the window stored at the anchor or after');
    // The work item's measure of the same place: the rows before it in the
    // window are the presented rows stored before the anchor.
    const window = cm.getPresentedMessages();
    const listed = window.findIndex((m) => cm.ordinalOf(m.id)! >= strategy.getAnchorOrdinal()!);
    assert.equal(listed, window.filter((m) => m.sequence < anchor).length);
    assert.equal(strategy.getAnchor(), anchor);
    // The compile that converted the anchor wrote it (review CM-L). Before,
    // only the next move wrote it, which left a reload to convert the
    // sequence again against a window that may have changed since.
    assert.deepEqual(slot(cm), { anchor, ordinal: cm.ordinalOf(ids[2]!), v: 2 }, 'the compile that converted it wrote it');

    strategy.setAnchor(sequenceOf(cm, ids[3]!));
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, ids[3]!), ordinal: cm.ordinalOf(ids[3]!), v: 2 });
    assert.deepEqual(texts(await cm.compile(BIG)), ['d', 'e']);
    cm.close();
  });

  it('converts an earlier release\'s slot on each branch where it is read, and writes it there', async () => {
    const path = freshPath();
    let { cm } = await open(path);
    const ids = ['a', 'b', 'c', 'd'].map((t) => cm.addMessage('u', text(t)));
    cm.presentRows([]);
    // What a release before this one leaves: a bare sequence, here on main
    // and, by the fork, on a branch made from it.
    cm.getStore().setStateJson(ANCHOR, { anchor: sequenceOf(cm, ids[1]!) });
    const main = cm.currentBranch().name;
    await cm.fork('zz-older');
    await cm.switchBranch(main);
    cm.close();

    let strategy: WindowedPassthroughStrategy;
    ({ cm, strategy } = await open(path));
    // The load is read-only; the read that converts writes the conversion
    // (review CM-L: before, nothing was written until the next move).
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, ids[1]!) }, 'read-only on load');
    assert.equal(strategy.getAnchorOrdinal(), cm.ordinalOf(ids[1]!));
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, ids[1]!), ordinal: cm.ordinalOf(ids[1]!), v: 2 });
    assert.deepEqual(texts(await cm.compile(BIG)), ['b', 'c', 'd']);

    // Main moves on and writes its anchor as an ordinal.
    const e = cm.addMessage('u', text('e'));
    cm.presentRows([e]);
    strategy.setAnchor(sequenceOf(cm, e));
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, e), ordinal: cm.ordinalOf(e), v: 2 });

    // The older branch, switched to underneath as a host's undo does,
    // converts its own slot when it is read, and writes it there; main's is
    // untouched.
    cm.getStore().switchBranch('zz-older');
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, ids[1]!) });
    assert.equal(strategy.getAnchorOrdinal(), cm.ordinalOf(ids[1]!));
    assert.deepEqual(texts(await cm.compile(BIG)), ['b', 'c', 'd']);
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, ids[1]!), ordinal: cm.ordinalOf(ids[1]!), v: 2 });
    cm.getStore().switchBranch(main);
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, e), ordinal: cm.ordinalOf(e), v: 2 });
    assert.equal(strategy.getAnchorOrdinal(), cm.ordinalOf(e));
    assert.deepEqual(texts(await cm.compile(BIG)), ['e']);
    cm.close();
  });

  // Review CM-L: the conversion was kept in memory only, so a reload
  // converted the sequence again against the window as it stood then. Once
  // a row stored before the sequence was presented again after the first
  // conversion, the reload started the window after it, a change of window
  // with no move. Each fails on the build before the conversion was written.
  it('a converted anchor survives a reload after an older row is presented again', async () => {
    const path = freshPath();
    let { cm, strategy } = await open(path);
    const [, b] = ['a', 'b'].map((t) => cm.addMessage('u', text(t)));
    // A tune-out starts at the head in legacy mode: the slot is a sequence
    // past every row.
    const start = cm.getStore().currentSequence() + 1;
    strategy.setAnchor(start);
    assert.deepEqual(slot(cm), { anchor: start });
    cm.presentRows([]);
    assert.deepEqual(texts(await cm.compile(BIG)), ['b'], 'the first compile converts it: no row is stored at the start or after, so it holds the newest');
    const ordinal = strategy.getAnchorOrdinal();
    assert.equal(ordinal, cm.indexLength());
    assert.deepEqual(slot(cm), { anchor: start, ordinal, v: 2 });

    // b, stored before the start, is taken out and presented again, as an
    // undo and its redo do; c arrives and is presented.
    cm.retractRows([b!]);
    cm.presentRows([b!]);
    const c = cm.addMessage('u', text('c'));
    cm.presentRows([c]);
    assert.deepEqual(texts(await cm.compile(BIG)), ['b', 'c']);
    cm.close();

    ({ cm, strategy } = await open(path));
    assert.equal(strategy.getAnchorOrdinal(), ordinal, 'the ordinal the window was sent from');
    assert.deepEqual(texts(await cm.compile(BIG)), ['b', 'c'], 'the same window: converting the start again would leave b out');
    cm.close();
  });

  it('a conversion a read makes is written by that read', async () => {
    // The reviewer's probe: the anchor is read, not compiled, before the
    // older row is presented again.
    const path = freshPath();
    let { cm, strategy } = await open(path);
    const [, b] = ['a', 'b'].map((t) => cm.addMessage('u', text(t)));
    const start = cm.getStore().currentSequence() + 1;
    strategy.setAnchor(start);
    cm.presentRows([]);
    const ordinal = strategy.getAnchorOrdinal();
    assert.deepEqual(slot(cm), { anchor: start, ordinal, v: 2 });
    cm.retractRows([b!]);
    cm.presentRows([b!]);
    const c = cm.addMessage('u', text('c'));
    cm.presentRows([c]);
    assert.deepEqual(cm.renderAsNewest([b!, c]), [text('b'), text('c')]);
    cm.close();

    ({ cm, strategy } = await open(path));
    assert.deepEqual(cm.renderAsNewest([b!, c]), [text('b'), text('c')], 'renderAsNewest reads the same window');
    assert.deepEqual(texts(await cm.compile(BIG)), ['b', 'c']);
    cm.close();
  });
});

describe('windowed passthrough: a failed write of the anchor', () => {
  /** Makes the next `count` writes of the anchor slot throw; returns the undo. */
  function failAnchorWrites(cm: ContextManager, count: number): () => void {
    const store = cm.getStore() as unknown as { setStateJson: (id: string, value: unknown) => unknown };
    const write = store.setStateJson;
    let left = count;
    store.setStateJson = function (this: unknown, id: string, value: unknown) {
      if (id === ANCHOR && left > 0) {
        left--;
        throw new Error('zz-slot-write-failed');
      }
      return write.call(this, id, value);
    };
    return () => { store.setStateJson = write; };
  }

  it('a conversion whose write fails is written at the next read, so a reload keeps the window sent', async () => {
    const path = freshPath();
    let { cm, strategy } = await open(path);
    const [, b] = ['a', 'b'].map((t) => cm.addMessage('u', text(t)));
    const start = cm.getStore().currentSequence() + 1;
    strategy.setAnchor(start);
    cm.presentRows([]);
    const restore = failAnchorWrites(cm, 2);
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(' ')); };
    try {
      // The compile converts the anchor; its write fails, and so does the
      // first try again.
      assert.deepEqual(texts(await cm.compile(BIG)), ['b'], 'no row is past the anchor, so it holds the newest');
      const ordinal = strategy.getAnchorOrdinal();
      assert.equal(ordinal, cm.indexLength());
      assert.deepEqual(slot(cm), { anchor: start }, 'setup: the conversion is unwritten');
      const said = warned.filter((line) => line.includes('[windowed-passthrough]'));
      assert.equal(said.length, 1, warned.join('\n'));
      assert.match(said[0]!, new RegExp(`the anchor converted to ordinal ${ordinal} couldn't be written; it is tried again at each compile that isn't a dryRun and each getAnchorOrdinal\\(\\) \\(getAnchor\\(\\) doesn't read it\\) until a write lands, and a reload before then converts its sequence ${start} again: zz-slot-write-failed`));

      // b, stored before the start, is taken out and presented again; c
      // arrives and is presented. The next compile writes the conversion.
      cm.retractRows([b!]);
      cm.presentRows([b!]);
      const c = cm.addMessage('u', text('c'));
      cm.presentRows([c]);
      assert.deepEqual(texts(await cm.compile(BIG)), ['b', 'c']);
      assert.deepEqual(slot(cm), { anchor: start, ordinal, v: 2 }, 'the conversion as it was made, written');
      assert.equal(warned.filter((line) => line.includes('[windowed-passthrough]')).length, 1, 'a try again that fails says nothing more');
    } finally {
      console.warn = warn;
      restore();
    }
    cm.close();

    ({ cm, strategy } = await open(path));
    assert.deepEqual(texts(await cm.compile(BIG)), ['b', 'c'], 'converting the start again would leave b out');
    cm.close();
  });

  it('a move whose write throws is written at the next read too', async () => {
    const path = freshPath();
    let { cm, strategy } = await open(path);
    cm.presentRows([]);
    const ids = ['a', 'b', 'c'].map((t) => cm.addMessage('u', text(t)));
    cm.presentRows(ids);
    const restore = failAnchorWrites(cm, 1);
    try {
      assert.throws(() => strategy.setAnchorOrdinal(cm.ordinalOf(ids[1]!)!), /zz-slot-write-failed/);
    } finally {
      restore();
    }
    assert.equal(slot(cm), null, 'setup: the move is unwritten');
    assert.deepEqual(texts(await cm.compile(BIG)), ['b', 'c'], 'the window is the move\'s');
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, ids[1]!), ordinal: cm.ordinalOf(ids[1]!), v: 2, moved: true });
    cm.close();
    ({ cm, strategy } = await open(path));
    assert.deepEqual(texts(await cm.compile(BIG)), ['b', 'c']);
    cm.close();
  });
});

describe('windowed passthrough: a move retried after its write threw', () => {
  // Wave 2, finding 41: a retry of the same move returned at the equality
  // check, reporting success with the slot still unwritten.
  function failAnchorWrites(cm: ContextManager, count: number): () => void {
    const store = cm.getStore() as unknown as { setStateJson: (id: string, value: unknown) => unknown };
    const write = store.setStateJson;
    let left = count;
    store.setStateJson = function (this: unknown, id: string, value: unknown) {
      if (id === ANCHOR && left > 0) {
        left--;
        throw new Error('zz-slot-write-failed');
      }
      return write.call(this, id, value);
    };
    return () => { store.setStateJson = write; };
  }

  it('setAnchor of the same sequence writes it again, and its failure reaches the caller', async () => {
    const { cm, strategy } = await open(freshPath());
    const ids = ['a', 'b', 'c'].map((t) => cm.addMessage('u', text(t)));
    const start = sequenceOf(cm, ids[1]!);
    const restore = failAnchorWrites(cm, 2);
    try {
      assert.throws(() => strategy.setAnchor(start), /zz-slot-write-failed/);
      assert.throws(() => strategy.setAnchor(start), /zz-slot-write-failed/, 'the retry wrote the slot, which threw again');
    } finally {
      restore();
    }
    assert.equal(slot(cm), null, 'setup: still unwritten');
    strategy.setAnchor(start);
    assert.deepEqual(slot(cm), { anchor: start }, 'the retry that lands writes the move');
    cm.close();
  });

  it('setAnchorOrdinal of the same ordinal writes it again, and its failure reaches the caller', async () => {
    const { cm, strategy } = await open(freshPath());
    cm.presentRows([]);
    const ids = ['a', 'b', 'c'].map((t) => cm.addMessage('u', text(t)));
    cm.presentRows(ids);
    const ordinal = cm.ordinalOf(ids[1]!)!;
    // The move's write, the read's try again and the retry's write all throw.
    const restore = failAnchorWrites(cm, 3);
    try {
      assert.throws(() => strategy.setAnchorOrdinal(ordinal), /zz-slot-write-failed/);
      assert.throws(() => strategy.setAnchorOrdinal(ordinal), /zz-slot-write-failed/, 'the retry wrote the slot, which threw again');
    } finally {
      restore();
    }
    assert.equal(slot(cm), null, 'setup: still unwritten');
    strategy.setAnchorOrdinal(ordinal);
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, ids[1]!), ordinal, v: 2, moved: true }, 'the retry that lands writes the move');
    cm.close();
  });
});

describe('windowed passthrough: a move whose lookup in the window throws', () => {
  // Wave 6, finding 5: each setter set one field of the move before the
  // window's lookup that gives the other, which can throw (the index can't
  // be read), so a retry with the same value read as the move made and
  // returned, converting and writing nothing.
  function failLookup(strategy: WindowedPassthroughStrategy, name: 'ordinalFrom' | 'sequenceFrom'): () => void {
    const window = (strategy as unknown as { window: Record<string, (n: number) => number | undefined> }).window;
    const lookup = window[name]!;
    window[name] = () => { throw new Error('zz-index-unreadable'); };
    return () => { window[name] = lookup; };
  }

  it('setAnchor keeps nothing of the move, so a retry with the same sequence makes it and writes it', async () => {
    const path = freshPath();
    let { cm, strategy } = await open(path);
    cm.presentRows([]);
    const ids = ['a', 'b', 'c'].map((t) => cm.addMessage('u', text(t)));
    cm.presentRows(ids);
    assert.deepEqual(texts(await cm.compile(BIG)), ['a', 'b', 'c'], 'setup: the whole window');
    const start = sequenceOf(cm, ids[1]!);
    const restore = failLookup(strategy, 'ordinalFrom');
    try {
      assert.throws(() => strategy.setAnchor(start), /zz-index-unreadable/);
    } finally {
      restore();
    }
    strategy.setAnchor(start);
    assert.deepEqual(slot(cm), { anchor: start, ordinal: cm.ordinalOf(ids[1]!), v: 2 }, 'the retry wrote the move');
    assert.deepEqual(texts(await cm.compile(BIG)), ['b', 'c'], 'and the window follows it');
    cm.close();
    ({ cm, strategy } = await open(path));
    assert.deepEqual(texts(await cm.compile(BIG)), ['b', 'c'], 'across a reopen');
    cm.close();
  });

  it('setAnchorOrdinal keeps nothing of the move, so a retry with the same ordinal makes it and writes it', async () => {
    const path = freshPath();
    let { cm, strategy } = await open(path);
    cm.presentRows([]);
    const ids = ['a', 'b', 'c'].map((t) => cm.addMessage('u', text(t)));
    cm.presentRows(ids);
    assert.deepEqual(texts(await cm.compile(BIG)), ['a', 'b', 'c'], 'setup: the whole window');
    const ordinal = cm.ordinalOf(ids[1]!)!;
    const restore = failLookup(strategy, 'sequenceFrom');
    try {
      assert.throws(() => strategy.setAnchorOrdinal(ordinal), /zz-index-unreadable/);
    } finally {
      restore();
    }
    strategy.setAnchorOrdinal(ordinal);
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, ids[1]!), ordinal, v: 2, moved: true }, 'the retry wrote the move');
    assert.deepEqual(texts(await cm.compile(BIG)), ['b', 'c'], 'and the window follows it');
    cm.close();
    ({ cm, strategy } = await open(path));
    assert.deepEqual(texts(await cm.compile(BIG)), ['b', 'c'], 'across a reopen');
    cm.close();
  });
});

describe('windowed passthrough: the anchor as an ordinal', () => {
  it('setAnchor(currentSequence()) past the last row maps to the index length, and keeps every row presented after', async () => {
    const { cm, strategy } = await open(freshPath());
    cm.presentRows([]);
    const [a, b] = ['a', 'b'].map((t) => cm.addMessage('u', text(t)));
    cm.presentRows([a!, b!]);
    // c and d arrive during a turn and aren't presented yet; then a
    // tune-out starts, at the store's head.
    const c = cm.addMessage('u', text('c'));
    const d = cm.addMessage('u', text('d'));
    const start = cm.getStore().currentSequence();
    strategy.setAnchor(start);
    assert.equal(strategy.getAnchorOrdinal(), cm.indexLength(), 'no row in the window is stored at the head or after');
    assert.deepEqual(slot(cm), { anchor: start, ordinal: cm.indexLength(), v: 2 });
    assert.deepEqual(texts(await cm.compile(BIG)), ['b'], 'the newest row presented, until one is past the anchor');
    assert.equal(strategy.getAnchorOrdinal(), cm.indexLength(), 'the compile leaves the anchor where it was set');

    // Presented after the tune-out started, they are in its window, though
    // the record has c, at least, before it.
    cm.presentRows([c, d]);
    assert.ok(sequenceOf(cm, c) < strategy.getAnchor(), 'c was stored before the anchor\'s sequence');
    assert.deepEqual(texts(await cm.compile(BIG)), ['c', 'd']);
    // A sequence anchor would have left c out: the inclusion rule changes
    // by design.
    const bySequence = cm.getPresentedMessages().filter((m) => m.sequence >= start).map((m) => m.id);
    assert.ok(!bySequence.includes(c));

    // The same sequence again, as a host sets a tune-out's start at a
    // restart, keeps the window.
    const e = cm.addMessage('u', text('e'));
    cm.presentRows([e]);
    const ordinal = strategy.getAnchorOrdinal();
    strategy.setAnchor(start);
    assert.equal(strategy.getAnchorOrdinal(), ordinal);
    assert.deepEqual(texts(await cm.compile(BIG)), ['c', 'd', 'e']);
    cm.close();
  });

  it('a row stored before the anchor\'s row but presented after it is inside the window', async () => {
    const path = freshPath();
    const { cm, strategy } = await open(path);
    cm.presentRows([]);
    const x = cm.addMessage('u', text('x'));
    const y = cm.addMessage('u', text('y'));
    cm.presentRows([y]);
    cm.presentRows([x]);
    strategy.setAnchor(sequenceOf(cm, y));
    assert.equal(strategy.getAnchorOrdinal(), cm.ordinalOf(y));
    assert.deepEqual(texts(await cm.compile(BIG)), ['y', 'x']);

    // renderAsNewest renders by the same rule as the compile sends.
    const [renderedX] = cm.renderAsNewest([x])!;
    assert.deepEqual(renderedX, text('x'));
    strategy.setAnchor(sequenceOf(cm, x) + 1);
    // y is the first row in the window stored at x's sequence + 1 or after.
    assert.equal(strategy.getAnchorOrdinal(), cm.ordinalOf(y));
    const z = cm.addMessage('u', text('z'));
    cm.presentRows([z]);
    strategy.setAnchorOrdinal(cm.ordinalOf(x)!);
    assert.deepEqual(cm.renderAsNewest([y, x]), [null, text('x')], 'y is before the anchor now');
    assert.deepEqual(texts(await cm.compile(BIG)), ['x', 'z']);
    // The slot's sequence is x's, which converted would start the window at
    // y, the first row in it stored there or after: a reopen reads the
    // ordinal, not the sequence, and `moved` says setAnchor converts it.
    const ordinal = cm.ordinalOf(x);
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, x), ordinal, v: 2, moved: true });
    cm.close();
    const reopened = await open(path);
    assert.equal(reopened.strategy.getAnchorOrdinal(), ordinal);
    assert.deepEqual(texts(await reopened.cm.compile(BIG)), ['x', 'z']);
    reopened.cm.close();
  });

  it('re-anchors by ordinal on overflow, persists it beside the row\'s sequence, and stays byte-stable', async () => {
    const path = freshPath();
    const { cm, strategy } = await open(path);
    cm.presentRows([]);
    const ids = Array.from({ length: 10 }, (_, i) => cm.addMessage('u', long(`m${i}`)));
    // Presented out of record order: the odd rows, then the even ones.
    cm.presentRows(ids.filter((_, i) => i % 2 === 1));
    cm.presentRows(ids.filter((_, i) => i % 2 === 0));

    const first = await cm.compile(OVERFLOW);
    assert.ok(first.messages.length < 10, 'the overflow re-anchored');
    const startId = cm.getPresentedMessages().find((m) => texts(first)[0] === (m.content[0] as { text: string }).text.split('-')[0])!.id;
    assert.equal(strategy.getAnchorOrdinal(), cm.ordinalOf(startId));
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, startId), ordinal: cm.ordinalOf(startId), v: 2, moved: true });

    const second = await cm.compile(OVERFLOW);
    assert.deepEqual(second.messages.map((m) => m.content), first.messages.map((m) => m.content), 'no growth, no move');

    // A row taken out before the anchor moves no other row's ordinal, so
    // the window keeps its start.
    const before = cm.getPresentedMessages()[0]!.id;
    cm.retractRows([before]);
    const third = await cm.compile(OVERFLOW);
    assert.deepEqual(third.messages.map((m) => m.content), first.messages.map((m) => m.content));
    const ordinal = cm.ordinalOf(startId);
    assert.equal(strategy.getAnchorOrdinal(), ordinal);
    cm.close();

    // A reopen reads the ordinal back.
    const reopened = await open(path);
    assert.equal(reopened.strategy.getAnchorOrdinal(), ordinal);
    assert.deepEqual(texts(await reopened.cm.compile(OVERFLOW)), texts(first));
    reopened.cm.close();
  });

  it('setAnchor of the sequence the anchor has converts it again once a re-anchor moved it, to a row at that sequence too, across a reopen', async () => {
    const path = freshPath();
    let { cm, strategy } = await open(path);
    cm.presentRows([]);
    const [x, y, p1, p2, p3] = ['x', 'y', 'p1', 'p2', 'p3'].map((t) => cm.addMessage('u', long(t)));
    cm.presentRows([x!, y!, p1!, p2!, p3!]);
    // A tune-out starts at x.
    const start = sequenceOf(cm, x!);
    strategy.setAnchor(start);
    assert.equal(strategy.getAnchorOrdinal(), cm.ordinalOf(x!));
    assert.deepEqual(slot(cm), { anchor: start, ordinal: cm.ordinalOf(x!), v: 2 }, 'set, not moved: no flag');
    // x is taken out and presented again, after the rest.
    cm.retractRows([x!]);
    cm.presentRows([x!]);
    // The overflow keeps the newest, x: the anchor moves to x's new
    // ordinal, and its sequence is x's, the tune-out's start.
    assert.deepEqual(texts(await cm.compile(OVERFLOW)), ['x']);
    assert.equal(strategy.getAnchorOrdinal(), cm.ordinalOf(x!));
    assert.equal(strategy.getAnchor(), start, 'the same sequence as the tune-out\'s start');
    assert.deepEqual(slot(cm), { anchor: start, ordinal: cm.ordinalOf(x!), v: 2, moved: true }, 'the slot says the anchor moved');
    cm.close();

    // At a restart the host sets the tune-out's start again: it is converted,
    // to y, the first row in the window stored at it or after, not kept at x.
    ({ cm, strategy } = await open(path));
    strategy.setAnchor(start);
    assert.equal(strategy.getAnchorOrdinal(), cm.ordinalOf(y!));
    assert.deepEqual(slot(cm), { anchor: start, ordinal: cm.ordinalOf(y!), v: 2 }, 'set again: the flag is cleared');
    // Set once more, it is kept, though converted again it would start at
    // p1 now that y is presented again after the rest.
    const ordinal = strategy.getAnchorOrdinal();
    cm.retractRows([y!]);
    cm.presentRows([y!]);
    strategy.setAnchor(start);
    assert.equal(strategy.getAnchorOrdinal(), ordinal);
    assert.notEqual(cm.ordinalOf(p1!), ordinal, 'the fixture tells keeping from converting');

    // setAnchorOrdinal moves it too: the sequence it keeps is that of the
    // row at the ordinal, and setAnchor of that sequence converts it.
    strategy.setAnchorOrdinal(cm.ordinalOf(p3!)!);
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, p3!), ordinal: cm.ordinalOf(p3!), v: 2, moved: true });
    strategy.setAnchor(sequenceOf(cm, p3!));
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, p3!), ordinal: cm.ordinalOf(p3!), v: 2 });
    cm.close();
  });

  it('counts the window before the view filter, so a host\'s filter doesn\'t move it', async () => {
    const path = freshPath();
    const filtered = await open(path, { viewFilter: (m) => !m.metadata?.hidden });
    let cm = filtered.cm;
    cm.presentRows([]);
    const a = cm.addMessage('u', text('a'));
    const h = cm.addMessage('u', text('h'), { hidden: true });
    const b = cm.addMessage('u', text('b'));
    cm.presentRows([a, h, b]);
    filtered.strategy.setAnchorOrdinal(cm.ordinalOf(h)!);
    assert.deepEqual(texts(await cm.compile(BIG)), ['b']);
    cm.close();

    const unfiltered = await open(path);
    cm = unfiltered.cm;
    assert.equal(unfiltered.strategy.getAnchorOrdinal(), cm.ordinalOf(h));
    assert.deepEqual(texts(await cm.compile(BIG)), ['h', 'b']);
    cm.close();
  });

  it('setAnchorOrdinal refuses in legacy mode and outside the index', async () => {
    const { cm, strategy } = await open(freshPath());
    const a = cm.addMessage('u', text('a'));
    assert.throws(() => strategy.setAnchorOrdinal(0), /no row has been presented on this branch/);
    cm.presentRows([]);
    for (const bad of [-1, 0.5, cm.indexLength() + 1, Number.NaN]) {
      assert.throws(() => strategy.setAnchorOrdinal(bad), RangeError);
    }
    // No row is at the index length: the sequence beside it is the head's
    // as the call found it (the slot's write comes after).
    const head = cm.getStore().currentSequence();
    strategy.setAnchorOrdinal(cm.indexLength());
    assert.deepEqual(slot(cm), { anchor: head, ordinal: cm.indexLength(), v: 2, moved: true });
    strategy.setAnchorOrdinal(cm.ordinalOf(a)!);
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, a), ordinal: cm.ordinalOf(a), v: 2, moved: true });
    cm.close();
  });
});

describe('windowed passthrough: a persisted anchor that names no place', () => {
  async function reopenWarned(path: string) {
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(' ')); };
    try {
      return { ...(await open(path)), warned };
    } finally {
      console.warn = warn;
    }
  }

  it('an ordinal past the index length resets to 0, as a sequence past the head does', async () => {
    const path = freshPath();
    let { cm } = await open(path);
    cm.addMessage('u', text('a'));
    const b = cm.addMessage('u', text('b'));
    cm.presentRows([]);
    // The sequence beside the bad ordinal is b's, not 0 (review CM-P): with
    // 0 there, a load that kept the sequence, or converted it, would pass
    // as a reset. Kept, it would start the window at b.
    cm.getStore().setStateJson(ANCHOR, { anchor: sequenceOf(cm, b), ordinal: 1_000, v: 2 });
    cm.close();

    const reopened = await reopenWarned(path);
    cm = reopened.cm;
    assert.ok(
      reopened.warned.some((w) => w.startsWith('[windowed-passthrough] persisted anchor ordinal 1000 is past the window index\'s length 3') && w.endsWith(' ns=zz')),
      reopened.warned.join('\n'),
    );
    assert.equal(reopened.strategy.getAnchor(), 0);
    assert.equal(reopened.strategy.getAnchorOrdinal(), cm.ordinalOf(cm.getAllMessages()[0]!.id));
    assert.deepEqual(texts(await cm.compile(BIG)), ['a', 'b'], 'the window from its start, not from b');
    cm.close();
  });

  it('a format-2 slot whose ordinal is missing or not a whole number from 0 is warned of, and its sequence converted again', async () => {
    // Wave 2, finding 42: such a slot was read as a sequence slot with no word.
    for (const ordinal of [undefined, -1, 1.5, '1']) {
      const path = freshPath();
      let { cm } = await open(path);
      cm.addMessage('u', text('a'));
      const b = cm.addMessage('u', text('b'));
      cm.presentRows([]);
      cm.getStore().setStateJson(ANCHOR, { anchor: sequenceOf(cm, b), ...(ordinal === undefined ? {} : { ordinal }), v: 2 });
      cm.close();

      const reopened = await reopenWarned(path);
      cm = reopened.cm;
      const named = ordinal === undefined ? 'missing' : JSON.stringify(ordinal);
      assert.ok(
        reopened.warned.some((w) => w.startsWith(`[windowed-passthrough] persisted anchor ordinal ${named} is not an ordinal`) &&
          w.includes(`its sequence ${sequenceOf(cm, b)} is converted again`)),
        `${named}: ${reopened.warned.join('\n')}`,
      );
      assert.deepEqual(texts(await cm.compile(BIG)), ['b'], `${named}: the window from b, by its sequence`);
      cm.close();
    }
  });

  it('a sequence past the head resets to 0 in presented mode too', async () => {
    const path = freshPath();
    let { cm } = await open(path);
    cm.addMessage('u', text('a'));
    cm.presentRows([]);
    cm.getStore().setStateJson(ANCHOR, { anchor: 1_000_000, ordinal: 1, v: 2 });
    cm.close();

    const reopened = await reopenWarned(path);
    cm = reopened.cm;
    assert.ok(reopened.warned.some((w) => w.startsWith('[windowed-passthrough] persisted anchor 1000000 is past the branch head')), reopened.warned.join('\n'));
    assert.equal(reopened.strategy.getAnchor(), 0);
    assert.deepEqual(texts(await cm.compile(BIG)), ['a']);
    cm.close();
  });

  it('a branch switched to underneath without the anchor takes its own, from its start', async () => {
    const { cm, strategy } = await open(freshPath());
    cm.presentRows([]);
    const ids = ['m1', 'm2'].map((t) => cm.addMessage('u', text(t)));
    cm.presentRows(ids);
    const main = cm.currentBranch().name;
    await cm.fork('zz-alt');
    await cm.switchBranch(main);
    const m3 = cm.addMessage('u', text('m3'));
    cm.presentRows([m3]);
    strategy.setAnchor(sequenceOf(cm, m3));
    assert.deepEqual(texts(await cm.compile(BIG)), ['m3']);

    cm.getStore().switchBranch('zz-alt');
    assert.equal(strategy.getAnchor(), 0, 'the in-memory anchor is not carried over');
    assert.equal(strategy.getAnchorOrdinal(), cm.ordinalOf(ids[0]!));
    assert.deepEqual(texts(await cm.compile(BIG)), ['m1', 'm2']);
    assert.equal(slot(cm), null, 'an anchor at the start is converted in memory only: it is the whole window whenever it is converted');
    cm.getStore().switchBranch(main);
    assert.equal(strategy.getAnchorOrdinal(), cm.ordinalOf(m3));
    cm.close();
  });
});

describe('windowed passthrough: a slot of another version', () => {
  /** Runs `body` with console.warn captured. */
  async function warnedDuring<T>(body: () => Promise<T> | T): Promise<{ value: T; warned: string[] }> {
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(' ')); };
    try {
      return { value: await body(), warned };
    } finally {
      console.warn = warn;
    }
  }

  it('a later version\'s slot loads as no anchor, with a warning, and no move writes over it', async () => {
    const path = freshPath();
    let { cm } = await open(path);
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map((t) => cm.addMessage('u', long(t)));
    cm.presentRows([]);
    const later = { anchor: sequenceOf(cm, ids[2]!), ordinal: 2, v: 3, zz: { kept: ['as', 'written'] } };
    cm.getStore().setStateJson(ANCHOR, later);
    const written = JSON.stringify(slot(cm));
    cm.close();

    const reopened = await warnedDuring(() => open(path));
    ({ cm } = reopened.value);
    const { strategy } = reopened.value;
    assert.ok(
      reopened.warned.some((w) => w.startsWith('[windowed-passthrough] the anchor slot of main is in format 3, which this version (format 2) doesn\'t read; the window starts at 0, and the slot isn\'t written over') && w.endsWith(' ns=zz')),
      reopened.warned.join('\n'),
    );
    assert.equal(strategy.getAnchor(), 0, 'its anchor isn\'t read');
    assert.deepEqual(texts(await cm.compile(BIG)), ['a', 'b', 'c', 'd', 'e', 'f']);

    // Every way the anchor moves keeps the move in memory and the slot as
    // the later version wrote it, byte for byte, without another warning.
    const moves = await warnedDuring(async () => {
      strategy.setAnchor(sequenceOf(cm, ids[3]!));
      assert.deepEqual(texts(await cm.compile(BIG)), ['d', 'e', 'f'], 'the move holds in memory');
      assert.equal(JSON.stringify(slot(cm)), written);
      strategy.setAnchorOrdinal(cm.ordinalOf(ids[1]!)!);
      assert.deepEqual(texts(await cm.compile(BIG)), ['b', 'c', 'd', 'e', 'f']);
      assert.equal(JSON.stringify(slot(cm)), written);
      const result = await cm.compile(OVERFLOW);
      assert.ok(result.messages.length < 5, 'the overflow re-anchored');
      assert.equal(JSON.stringify(slot(cm)), written);
    });
    assert.deepEqual(moves.warned.filter((w) => w.startsWith('[windowed-passthrough] the anchor slot')), [], 'the load said it once');
    cm.close();

    // A reopen reads it so again: the moves were never written.
    const again = await warnedDuring(() => open(path));
    assert.equal(again.value.strategy.getAnchor(), 0);
    assert.equal(JSON.stringify(slot(again.value.cm)), written);
    again.value.cm.close();
  });

  it('a slot a later version writes after the load isn\'t written over either, and that is said once', async () => {
    const { cm, strategy } = await open(freshPath());
    const ids = ['a', 'b', 'c'].map((t) => cm.addMessage('u', text(t)));
    strategy.setAnchor(sequenceOf(cm, ids[1]!));
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, ids[1]!) }, 'setup: the legacy form');
    cm.getStore().setStateJson(ANCHOR, { anchor: sequenceOf(cm, ids[0]!), v: 4 });
    const written = JSON.stringify(slot(cm));
    const moves = await warnedDuring(() => {
      strategy.setAnchor(sequenceOf(cm, ids[2]!));
      strategy.setAnchor(sequenceOf(cm, ids[0]!));
    });
    assert.equal(JSON.stringify(slot(cm)), written);
    const said = moves.warned.filter((w) => w.startsWith('[windowed-passthrough] the anchor slot of main is in format 4, a later version\'s'));
    assert.equal(said.length, 1, moves.warned.join('\n'));
    assert.equal(strategy.getAnchor(), sequenceOf(cm, ids[0]!), 'the anchor is kept in memory');
    cm.close();
  });

  it('a slot naming a v that isn\'t a later version\'s loads as no anchor, and the next move writes over it', async () => {
    const path = freshPath();
    let { cm } = await open(path);
    const ids = ['a', 'b', 'c'].map((t) => cm.addMessage('u', text(t)));
    cm.getStore().setStateJson(ANCHOR, { anchor: sequenceOf(cm, ids[1]!), v: 1 });
    cm.close();

    const reopened = await warnedDuring(() => open(path));
    ({ cm } = reopened.value);
    const { strategy } = reopened.value;
    assert.ok(
      reopened.warned.some((w) => w.startsWith('[windowed-passthrough] the anchor slot of main is in format 1, which this version (format 2) doesn\'t read; the window starts at 0, and the next move of the anchor writes over it')),
      reopened.warned.join('\n'),
    );
    assert.equal(strategy.getAnchor(), 0);
    assert.deepEqual(texts(await cm.compile(BIG)), ['a', 'b', 'c']);
    strategy.setAnchor(sequenceOf(cm, ids[2]!));
    assert.deepEqual(slot(cm), { anchor: sequenceOf(cm, ids[2]!) });
    cm.close();
  });
});

describe('windowed passthrough: a format-2 slot on a branch whose window is the record', () => {
  // Wave 6, finding 18: a branch with no window index reads a format-2
  // slot by its sequence and leaves its ordinal (loadBranchState), and no
  // test reached that: both derived-context tests inherit the index.
  it('is read by its sequence, and the first presentation converts that sequence, not the slot\'s ordinal', async () => {
    const path = freshPath();
    let { cm, strategy } = await open(path);
    const ids = ['a', 'b', 'c', 'd'].map((t) => cm.addMessage('u', text(t)));
    // An ordinal that would start the window at b once rows are presented.
    cm.getStore().setStateJson(ANCHOR, { anchor: sequenceOf(cm, ids[2]!), ordinal: 1, v: 2 });
    cm.close();

    ({ cm, strategy } = await open(path));
    assert.equal(cm.windowMode(), 'legacy', 'setup: no window index on the branch');
    assert.equal(strategy.getAnchor(), sequenceOf(cm, ids[2]!), 'the sequence is read');
    assert.equal(strategy.getAnchorOrdinal(), undefined, 'and the ordinal left');
    assert.deepEqual(texts(await cm.compile(BIG)), ['c', 'd'], 'the window starts at the sequence');

    cm.presentRows([]);
    assert.equal(strategy.getAnchorOrdinal(), cm.ordinalOf(ids[2]!), 'the first presentation converts the sequence');
    assert.notEqual(cm.ordinalOf(ids[2]!), 1, "premise: c's ordinal isn't the slot's");
    assert.deepEqual(texts(await cm.compile(BIG)), ['c', 'd'], 'and the window is the one the sequence gave');
    cm.close();
  });
});

describe('windowed passthrough: a derived context', () => {
  const supported = typeof (JsStore.prototype as unknown as { view?: unknown }).view === 'function';
  const skip = supported ? false : 'installed @animalabs/chronicle has no JsStore.view (branch-bound handles)';

  it('inherits an anchor written as an ordinal and sends the parent\'s window', { skip }, async () => {
    const { cm: parent, strategy } = await open(freshPath());
    parent.presentRows([]);
    const ids = Array.from({ length: 8 }, (_, i) => parent.addMessage('u', long(`m${i}`)));
    parent.presentRows(ids);
    const sent = await parent.compile(OVERFLOW);
    assert.ok(sent.messages.length < 8, 'the parent re-anchored');
    assert.equal((slot(parent) as { v?: number }).v, 2);

    const childStrategy = new WindowedPassthroughStrategy({ anchorStateId: ANCHOR });
    const child = await parent.derive({ branch: 'zz/child', strategy: childStrategy });
    // The child has the parent's window index (derive lists it among the
    // manager's own states), so it reads the slot by ordinal. A branch
    // without that index would read it by the sequence beside it.
    assert.equal(childStrategy.getAnchor(), strategy.getAnchor());
    assert.equal(child.windowMode(), 'presented');
    assert.equal(childStrategy.getAnchorOrdinal(), strategy.getAnchorOrdinal());
    assert.deepEqual((await child.compile(OVERFLOW)).messages.map((m) => m.content), sent.messages.map((m) => m.content));
    child.close();
    parent.close();
  });

  it('a child reopened before it moves its anchor reads the ordinal against the window it inherited', { skip }, async () => {
    // A row stored before the anchor's sequence and presented after its row
    // is in the window by ordinal and out of it by sequence, so the two
    // readings send different windows. Before derive carried the index, the
    // child read this slot by sequence, in legacy mode; and once it had
    // written its own index, a reopen read the parent's ordinal against it.
    const path = freshPath();
    const { cm: parent, strategy } = await open(path);
    parent.presentRows([]);
    const early = parent.addMessage('u', long('early'));
    const ids = Array.from({ length: 3 }, (_, i) => parent.addMessage('u', long(`m${i}`)));
    parent.presentRows(ids);
    strategy.setAnchorOrdinal(parent.ordinalOf(ids[1]!)!);
    parent.presentRows([early]);
    const sent = await parent.compile(BIG);
    assert.deepEqual(texts(sent), ['m1', 'm2', 'early']);
    const ordinal = strategy.getAnchorOrdinal();

    const child = await parent.derive({ branch: 'zz/child', strategy: new WindowedPassthroughStrategy({ anchorStateId: ANCHOR }) });
    assert.deepEqual(texts(await child.compile(BIG)), ['m1', 'm2', 'early']);
    const derivation = child.getDerivation()!;
    child.close();
    parent.close();

    const root = await ContextManager.open({ path, namespace: 'zz', strategy: new WindowedPassthroughStrategy({ anchorStateId: ANCHOR }) });
    const reopenedStrategy = new WindowedPassthroughStrategy({ anchorStateId: ANCHOR });
    const reopened = await ContextManager.reopenDerived({ store: root.getStore(), derivation, strategy: reopenedStrategy });
    assert.equal(reopenedStrategy.getAnchorOrdinal(), ordinal);
    assert.deepEqual(texts(await reopened.compile(BIG)), ['m1', 'm2', 'early']);
    reopened.close();
    root.close();
  });
});
