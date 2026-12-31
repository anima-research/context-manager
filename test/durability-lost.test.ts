/**
 * Chronicle's lost durability as a host meets it: each write a host makes in
 * a round, and sync(), throws DurabilityLostError for it and logs a line, at
 * most one in five minutes for a manager. The error is looked at only as it
 * leaves the outermost call, so nothing it runs can change the call's outcome.
 *
 * The failed fsync is simulated: a store handle throws what chronicle throws.
 * From 0.8 every write but a blob's tries the lost fsync again, and is refused
 * while that fails; on 0.6 and 0.7 only syncs and checkpoints throw, until the
 * store is reopened.
 */

import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import {
  ContextManager, DurabilityLostError, PassthroughStrategy, WindowWriteOutcomeUnknownError, WriteLandedError, WriteOutcomeUnknownError,
} from '../src/index.js';
import type { CompileProvenance, ContextStrategy } from '../src/index.js';

const text = (t: string) => [{ type: 'text' as const, text: t }];
const coded = (message: string, code?: string): Error => Object.assign(new Error(message), code === undefined ? {} : { code });

const RETRIES = 'Durability lost: fsync of the record log failed (EIO); records written since the last good fsync may not have reached the disk';
const STANDS = 'Durability lost: fsync of the record log failed (EIO); records written before it may not have reached the disk, and the store publishes no checkpoint until it is reopened';
const lost = () => coded(RETRIES, 'DurabilityLost');

const SYNCS = ['sync', 'registerState', 'updateStateStrategy', 'createBranchAt', 'switchBranch', 'registerStateFieldIndex'];
const WRITES = [...SYNCS, 'appendJson', 'appendToStateJson', 'appendToStateJsonWithIdentity', 'appendManyToStateJsonWithIdentity', 'editStateItem', 'redactStateItems', 'setStateJson'];
const MINUTE = 60_000;

/** A strategy that stores each message as two shards. */
const sharding = (): ContextStrategy => Object.assign(new PassthroughStrategy(), {
  chunkIngressMessage: () => ({ bodyGroupId: 'body', shards: [0, 1].map((shardIndex) => ({ shardIndex, content: text(`shard ${shardIndex}`) })) }),
});

describe('lost durability', () => {
  let dir: string;
  let real: JsStore;
  /** The store, whose calls `failing` picks throw what it gives. */
  let store: JsStore;
  let failing: ((call: string) => unknown) | null;
  let lines: string[];
  /** Host code the logger runs on the line. */
  let onLine: () => void;
  let now: number;

  const open = (strategy: ContextStrategy = new PassthroughStrategy(), namespace = 'agents/a') => ContextManager.open({ store, strategy, namespace });
  const outage = (error: unknown = lost(), on = WRITES) => { failing = (call) => (on.includes(call) ? error : undefined); };
  const heal = () => { failing = null; };
  function thrownBy(call: () => unknown): unknown {
    try {
      call();
    } catch (error) {
      return error;
    }
    return assert.fail('it should have thrown');
  }
  const loses = (call: () => unknown, what?: string) => {
    const error = thrownBy(call);
    assert.ok(error instanceof DurabilityLostError, `${what}: ${String(error)}`);
    return error;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'durability-lost-'));
    real = JsStore.openOrCreate({ path: join(dir, 'store') });
    failing = null;
    store = new Proxy(real, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const error = failing?.(String(prop));
          if (error !== undefined) throw error;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    lines = [];
    onLine = () => {};
    now = 1;
    mock.method(performance, 'now', () => now);
    mock.method(console, 'error', (...args: unknown[]) => {
      const line = args.map(String).join(' ');
      if (!line.includes("chronicle's lost-durability error")) return;
      onLine();
      lines.push(line);
    });
  });
  afterEach(() => {
    mock.restoreAll();
    if (!real.isClosed()) real.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('each write a host makes in a round, and sync(), names the loss and logs it; any other error is the same object', async () => {
    const cm = await open();
    const ids = ['a', 'b', 'c', 'd', 'gone'].map((t) => cm.addMessage('user', text(t)));
    // Another namespace on the same messages, whose window keeps a row removed here.
    const second = await open(new PassthroughStrategy(), 'agents/second');
    second.presentRows([ids[4]!]);
    cm.removeMessage(ids[4]!);
    const provenance = (await cm.compile()).provenance!;
    const calls: Record<string, () => unknown> = {
      sync: () => cm.sync(),
      addMessage: () => cm.addMessage('user', text('e')),
      editMessage: () => cm.editMessage(ids[0]!, text('f')),
      removeMessage: () => cm.removeMessage(ids[3]!),
      removeMessages: () => cm.removeMessages(ids[2]!, ids[3]!),
      presentRows: () => cm.presentRows([]),
      retractRows: () => cm.retractRows([ids[0]!]),
      retractRemoved: () => second.retractRemoved([ids[4]!]),
      retractAbsentRows: () => second.retractAbsentRows(),
      acceptRound: () => cm.acceptRound({ provenance }),
    };
    // Chronicle's message with a code of its own, its prefix without its
    // text, and an error already named are passed as they are.
    for (const other of [
      coded('disk full'), coded(RETRIES, 'ProviderError'), coded('Durability lost: another service'), { message: [RETRIES] }, NaN,
      new DurabilityLostError(lost()),
    ]) {
      outage(other);
      for (const [name, call] of Object.entries(calls)) assert.ok(Object.is(thrownBy(call), other), name);
    }
    assert.equal(lines.length, 0);

    // By its code from 0.7, by its message on 0.6.
    for (const loss of [coded('fsync failed', 'DurabilityLost'), coded(STANDS, 'GenericFailure'), coded(RETRIES)]) {
      outage(loss);
      for (const [name, call] of Object.entries(calls)) {
        now += 5 * MINUTE;
        lines = [];
        const named = loses(call, name);
        assert.deepEqual([named.cause, named.message, named.code], [loss, loss.message, 'DurabilityLost'], name);
        assert.equal(lines.length, 1, name);
        assert.match(lines[0]!, /^\[context-manager\] .*0\.8 or later each sync, .* tries the fsync again.*0\.6 and 0\.7 only reopening .* ns=agents\/(a|second)$/, name);
        assert.ok(lines[0]!.includes(loss.message), name);
      }
    }

    // The manager's other calls pass chronicle's error on.
    const raw = lost();
    outage(raw);
    now += 5 * MINUTE;
    lines = [];
    await assert.rejects(cm.fork('fork'), (error) => error === raw);
    assert.equal(lines.length, 0);
  });

  it('logs again once five minutes have passed since the last line, whatever happened between, and not before', async () => {
    const cm = await open();
    outage();
    loses(() => cm.sync());
    heal();
    cm.addMessage('user', text('stored'));
    outage();
    now += 5 * MINUTE - 1;
    loses(() => cm.addMessage('user', text('refused')));
    assert.equal(lines.length, 1);
    now += 1;
    loses(() => cm.addMessage('user', text('refused')));
    assert.equal(lines.length, 2);
  });

  it('a logger or a clock that throws changes no error, and the line it lost doesn\'t count', async () => {
    const cm = await open();
    const fail = () => { throw new Error('broken'); };
    outage();
    onLine = fail;
    loses(() => cm.sync());
    onLine = () => {};
    const clock = mock.method(performance, 'now', fail);
    loses(() => cm.sync());
    clock.mock.mockImplementation(() => now);
    assert.equal(lines.length, 0);
    loses(() => cm.sync());
    assert.equal(lines.length, 1);
  });

  it('a clock or a logger that throws doesn\'t forget an earlier line', async () => {
    const cm = await open();
    outage();
    loses(() => cm.sync());
    const clock = mock.method(performance, 'now', () => { throw new Error('broken'); });
    loses(() => cm.sync());
    clock.mock.mockImplementation(() => now);
    loses(() => cm.sync());
    assert.equal(lines.length, 1);

    // The clock meets the loss itself, which logs a line, and then throws.
    now += 5 * MINUTE;
    let reads = 0;
    clock.mock.mockImplementation(() => {
      if (++reads > 1) return now;
      loses(() => cm.sync());
      throw new Error('broken');
    });
    loses(() => cm.sync());
    loses(() => cm.sync());
    assert.equal(lines.length, 2);

    // So does the logger, five minutes on, as its own line is being written.
    now += 5 * MINUTE;
    onLine = () => {
      onLine = () => {};
      now += 5 * MINUTE;
      loses(() => cm.sync());
      throw new Error('broken');
    };
    loses(() => cm.sync());
    loses(() => cm.sync());
    assert.equal(lines.length, 3);
  });

  it('the line stays one line and names its namespace, whatever that holds', async () => {
    outage(lost(), ['sync']);
    for (const [namespace, label] of [
      ['a\r\nsecond', '"a\\r\\nsecond"'], ['a\u2028b\x85c', '"a\\u2028b\\u0085c"'], ['', '""'], ['100%s "q"', '100%s "q"'], [undefined, 'default'],
    ] as const) {
      const cm = await ContextManager.open({ store, strategy: new PassthroughStrategy(), namespace });
      lines = [];
      loses(() => cm.sync());
      assert.equal(lines.length, 1);
      assert.ok(lines[0]!.endsWith(`resumes them. ns=${label}`), lines[0]);
      assert.doesNotMatch(lines[0]!, /[\p{Cc}\u2028\u2029]/u);
    }
  });

  it('a message the logger adds isn\'t taken for the refused one', async () => {
    const cm = await open();
    onLine = () => { heal(); cm.addMessage('audit', text('log')); };
    outage();
    loses(() => cm.addMessage('user', text('refused')));
    assert.deepEqual(cm.getAllMessages().map((m) => m.participant), ['audit']);
  });

  it('nor is one that reading the thrown error adds', async () => {
    const cm = await open();
    const problem = { get code() { heal(); cm.addMessage('audit', text('log')); return 'Unrelated'; } };
    outage(problem);
    assert.ok(thrownBy(() => cm.addMessage('user', text('refused'))) === problem);
    assert.deepEqual(cm.getAllMessages().map((m) => m.participant), ['audit']);
  });

  it('a logger that closes the manager and throws doesn\'t hide a partial add', async () => {
    const cm = await open(sharding());
    Object.assign(cm, { ownsStore: true }); // so close() closes the failing handle
    cm.onMessage(() => outage(lost(), [...WRITES, 'close']));
    mock.method(console, 'error', (line: unknown) => {
      if (String(line).includes("chronicle's lost-durability error")) cm.close();
      throw new Error('the logger failed');
    });
    const landed = thrownBy(() => cm.addMessage('user', text('long')));
    assert.ok(landed instanceof WriteLandedError, String(landed));
    assert.deepEqual(landed.landed, cm.getAllMessages().map((m) => m.id));
    assert.equal(landed.landed.length, 1);
    assert.ok(cm.isClosed());
  });

  it('the errors that say what a failed write left are thrown as they are, over chronicle\'s own error, and logged', async () => {
    const error = lost();
    const cm = await open(sharding());
    const off = cm.onMessage(() => outage(error));
    const landed = thrownBy(() => cm.addMessage('user', text('long')));
    off();
    assert.ok(landed instanceof WriteLandedError, String(landed));
    assert.equal(landed.cause, error);
    assert.equal(lines.length, 1);

    heal();
    cm.presentRows([]);
    now += 5 * MINUTE;
    outage(error, [...WRITES, 'getStateJson']);
    const window = thrownBy(() => cm.retractRows([landed.landed[0]!]));
    assert.ok(window instanceof WindowWriteOutcomeUnknownError, String(window));
    assert.equal(window.cause, error);
    assert.equal(lines.length, 2);
    // As a host that builds one itself reads it.
    assert.equal(new WindowWriteOutcomeUnknownError('presentRows', { entering: ['1'], leaving: [] }, error, null).cause, error);

    // The append fails, and the store then can't say its branch.
    heal();
    await cm.setStrategy(new PassthroughStrategy());
    now += 5 * MINUTE;
    let appended = false;
    failing = (call) => {
      if (call.startsWith('append')) appended = true;
      return appended && (call.startsWith('append') || call === 'currentBranch') ? error : undefined;
    };
    const unknown = thrownBy(() => cm.addMessage('user', text('one row')));
    assert.ok(unknown instanceof WriteOutcomeUnknownError, String(unknown));
    assert.equal(unknown.cause, error);
    assert.equal(lines.length, 3);
  });

  it('only the outermost call names and logs: a call a listener makes inside it throws chronicle\'s own error', async () => {
    const cm = await open();
    const error = lost();
    let inner: unknown;
    cm.onMessage(() => {
      outage(error);
      inner = thrownBy(() => cm.sync());
      heal();
    });
    cm.addMessage('user', text('stored'));
    assert.equal(inner, error);
    assert.equal(lines.length, 0);
  });

  it('a loss that host code inside the call throws, another store\'s included, is named and logged too', async () => {
    const error = lost();
    const cm = await open(Object.assign(new PassthroughStrategy(), { chunkIngressMessage: () => { throw error; } }));
    assert.equal(loses(() => cm.addMessage('user', text('hello'))).cause, error);
    assert.equal(lines.length, 1);
  });

  it('acceptRound reads the clock before the usage', async () => {
    const cm = await open();
    cm.addMessage('user', text('hello'));
    const provenance = (await cm.compile()).provenance as CompileProvenance;
    const clock = new Error('the clock failed');
    mock.method(Date, 'now', () => { throw clock; });
    assert.equal(thrownBy(() => cm.acceptRound({ provenance, get usage(): never { throw new Error('the usage failed'); } })), clock);
  });
});
