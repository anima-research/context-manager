/**
 * Chronicle's lost durability as a host meets it: each write a host makes in
 * a round, and sync(), throws DurabilityLostError for it and logs it, at most
 * one line in five minutes for a store. Everything else passes as it is.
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
import type { ContextStrategy } from '../src/index.js';

const text = (t: string) => [{ type: 'text' as const, text: t }];
const coded = (message: string, code?: string): Error => Object.assign(new Error(message), code === undefined ? {} : { code });

const RETRIES = 'Durability lost: fsync of the record log failed (EIO); records written since the last good fsync may not have reached the disk';
const STANDS = 'Durability lost: fsync of the record log failed (EIO); records written before it may not have reached the disk, and the store publishes no checkpoint until it is reopened';
const lost = () => coded(RETRIES, 'DurabilityLost');

const SYNCS = ['sync', 'registerState', 'updateStateStrategy', 'createBranchAt', 'switchBranch', 'registerStateFieldIndex'];
const WRITES = [...SYNCS, 'appendJson', 'appendToStateJson', 'appendToStateJsonWithIdentity', 'appendManyToStateJsonWithIdentity', 'editStateItem', 'redactStateItems', 'setStateJson'];
const MINUTE = 60_000;

/** What the disk does now: null while it works, else what the calls in `on` throw. */
interface Disk { fails: { on: readonly string[]; error: () => unknown } | null }

function onDisk(real: JsStore, disk: Disk): JsStore {
  return new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (disk.fails?.on.includes(String(prop))) throw disk.fails.error();
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        return prop === 'view' ? onDisk(result as JsStore, disk) : result;
      };
    },
  });
}

describe('lost durability', () => {
  let dir: string;
  let opened: JsStore[];
  let disk: Disk;
  let store: JsStore;
  let lines: string[];
  let now: number;

  const openStore = (name: string): JsStore => {
    const real = JsStore.openOrCreate({ path: join(dir, name) });
    opened.push(real);
    return onDisk(real, disk);
  };
  const open = (strategy: ContextStrategy = new PassthroughStrategy()) => ContextManager.open({ store, strategy, namespace: 'agents/a' });
  const outage = (error: () => unknown = lost, on: readonly string[] = WRITES) => { disk.fails = { on, error }; };
  const heal = () => { disk.fails = null; };
  function thrownBy(call: () => unknown): unknown {
    try {
      call();
    } catch (error) {
      return error;
    }
    return assert.fail('it should have thrown');
  }
  const loses = (call: () => unknown) => {
    const error = thrownBy(call);
    assert.ok(error instanceof DurabilityLostError, String(error));
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'durability-lost-'));
    opened = [];
    disk = { fails: null };
    store = openStore('store');
    lines = [];
    now = 1;
    mock.method(performance, 'now', () => now);
    mock.method(console, 'error', (...args: unknown[]) => {
      const line = args.map(String).join(' ');
      if (line.includes('durable writes have stopped')) lines.push(line);
    });
  });
  afterEach(() => {
    mock.restoreAll();
    for (const real of opened) if (!real.isClosed()) real.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('each write a host makes in a round, and sync(), names the loss, with one line between them; any other error is the same object', async () => {
    const cm = await open();
    const ids = ['a', 'b', 'c', 'd'].map((t) => cm.addMessage('user', text(t)));
    const provenance = (await cm.compile()).provenance!;
    const calls: Record<string, () => unknown> = {
      sync: () => cm.sync(),
      addMessage: () => cm.addMessage('user', text('e')),
      editMessage: () => cm.editMessage(ids[0]!, text('f')),
      removeMessage: () => cm.removeMessage(ids[3]!),
      removeMessages: () => cm.removeMessages(ids[2]!, ids[3]!),
      presentRows: () => cm.presentRows([]),
      retractRows: () => cm.retractRows([ids[0]!]),
      acceptRound: () => cm.acceptRound({ provenance }),
    };
    // Chronicle's message with a code of its own, and its prefix without its
    // text, are other errors.
    for (const other of [coded('disk full'), coded(RETRIES, 'ProviderError'), coded('Durability lost: another service')]) {
      outage(() => other);
      for (const [name, call] of Object.entries(calls)) assert.ok(thrownBy(call) === other, name);
    }
    assert.equal(lines.length, 0);

    for (const [name, call] of Object.entries(calls)) {
      const error = lost();
      outage(() => error);
      const named = thrownBy(call);
      assert.ok(named instanceof DurabilityLostError, `${name}: ${String(named)}`);
      assert.deepEqual([named.cause, named.message, named.code], [error, RETRIES, 'DurabilityLost'], name);
      assert.equal(lines.length, 1, name);
    }

    // The manager's other calls pass chronicle's error on.
    const raw = lost();
    outage(() => raw);
    await assert.rejects(cm.fork('fork'), (error) => error === raw);
    assert.equal(lines.length, 1);
  });

  it('logs an outage the host\'s sync() met first, and a later one that an add ended the first of', async () => {
    const cm = await open();
    const round = async () => {
      cm.addMessage('user', text('hello'));
      cm.acceptRound({ provenance: (await cm.compile()).provenance! });
    };
    await round();
    outage();
    loses(() => cm.sync());
    for (let i = 0; i < 3; i++) {
      now += MINUTE;
      loses(() => cm.addMessage('user', text('refused')));
    }
    assert.equal(lines.length, 1, 'not at every round');

    heal();
    cm.addMessage('user', text('stored'));
    const provenance = (await cm.compile()).provenance!;
    now += 2 * MINUTE;
    outage();
    loses(() => cm.acceptRound({ provenance }));
    assert.equal(lines.length, 2);
    heal();
    await round();
  });

  it('logs a loss that stands every five minutes at most, while messages are still stored (chronicle 0.6)', async () => {
    const cm = await open();
    outage(() => coded(STANDS, 'GenericFailure'), SYNCS);
    for (let minute = 0; minute < 10; minute++) {
      cm.addMessage('user', text('stored'));
      loses(() => cm.sync());
      now += MINUTE;
    }
    assert.equal(lines.length, 2);
  });

  it('a store and the managers derived from it share the line, which gives the namespace and, once known, the store id; another store logs its own', async () => {
    const parent = await open();
    parent.addMessage('user', text('a'));
    const child = await parent.derive({ branch: 'child', strategy: new PassthroughStrategy() });
    const reopened = await ContextManager.reopenDerived({ store, derivation: child.getDerivation()!, strategy: new PassthroughStrategy() });
    const family = [parent, child, reopened];
    outage();
    for (const cm of family) loses(() => cm.sync());
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^\[context-manager\] .*\(met in namespace agents\/a\)/);
    assert.ok(lines[0]!.endsWith(RETRIES));

    heal();
    const id = child.getStoreId();
    now += 5 * MINUTE;
    outage();
    for (const cm of family) loses(() => cm.sync());
    assert.equal(lines.length, 2);
    assert.ok(lines[1]!.includes(`(met in namespace agents/a, store ${id})`), lines[1]);

    heal();
    const other = await ContextManager.open({ store: openStore('other'), namespace: 'agents/b' });
    outage();
    loses(() => other.sync());
    assert.equal(lines.length, 3);
    assert.match(lines[2]!, /\(met in namespace agents\/b\)/);
  });

  it('the errors that say what a failed write left stay themselves, name the loss as their cause, and are logged', async () => {
    const shards = Object.assign(new PassthroughStrategy(), {
      chunkIngressMessage: () => ({ bodyGroupId: 'body', shards: [0, 1].map((shardIndex) => ({ shardIndex, content: text(`shard ${shardIndex}`) })) }),
    });
    const cm = await open(shards);
    const off = cm.onMessage(() => outage());
    const landed = thrownBy(() => cm.addMessage('user', text('long')));
    off();
    assert.ok(landed instanceof WriteLandedError, String(landed));
    assert.ok(landed.cause instanceof DurabilityLostError);
    assert.ok(landed.message.endsWith(RETRIES));
    assert.equal(landed.landed.length, 1);
    assert.equal(lines.length, 1);

    heal();
    cm.presentRows([]);
    now += 5 * MINUTE;
    outage(lost, [...WRITES, 'getStateJson']);
    const window = thrownBy(() => cm.retractRows([landed.landed[0]!]));
    assert.ok(window instanceof WindowWriteOutcomeUnknownError, String(window));
    assert.ok(window.cause instanceof DurabilityLostError);
    assert.equal(lines.length, 2);

    // The append fails, and the store then can't say its branch.
    heal();
    await cm.setStrategy(new PassthroughStrategy());
    now += 5 * MINUTE;
    let appended = false;
    const error = lost();
    disk.fails = {
      on: { includes: (call: string) => (appended ||= call.startsWith('append')) && (call.startsWith('append') || call === 'currentBranch') } as unknown as string[],
      error: () => error,
    };
    const unknown = thrownBy(() => cm.addMessage('user', text('one row')));
    assert.ok(unknown instanceof WriteOutcomeUnknownError, String(unknown));
    assert.ok(unknown.cause instanceof DurabilityLostError);
    assert.equal(unknown.cause.cause, error);
    assert.equal(lines.length, 3);

    // An error of a strategy's that has another store's loss as its cause isn't this store's.
    heal();
    now += 5 * MINUTE;
    const foreign = new Error('the provider failed', { cause: new DurabilityLostError(lost()) });
    await cm.setStrategy(Object.assign(new PassthroughStrategy(), { chunkIngressMessage: () => { throw foreign; } }));
    assert.equal(thrownBy(() => cm.addMessage('user', text('long'))), foreign);
    assert.equal(lines.length, 3);
  });
});
