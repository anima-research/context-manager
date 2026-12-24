/**
 * branch-switch-unsaved: a branch selection that the store makes and then
 * fails to save, and one that leaves the store on another branch.
 *
 * Chronicle 0.6 and 0.7 select a branch before they checkpoint the
 * selection, and a failed checkpoint leaves the selection in effect. The
 * manager takes that as a switch that is made and not saved: the call
 * rejects, saying so, and the manager refuses work until it is initialized
 * on the branch. Chronicle 0.8 keeps the open store on its branch, so
 * there the switch is a refusal. Each test of a real failed checkpoint runs on the chronicle
 * that behaves as it says; the other tests make the store's answer with
 * wrappers.
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { JsStore } from '@animalabs/chronicle';

import { ContextManager, InitializationSupersededError, PassthroughStrategy } from '../src/index.js';
import { observeStoreBranch } from '../src/branch-generation.js';

const dir = mkdtempSync(join(tmpdir(), 'branch-switch-unsaved-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const NS = 'agents/Ada';
let stores = 0;

/** Runs `body` while the store's branch file can't be written: a directory stands at its path. */
function withBranchFileBlocked<T>(path: string, body: () => T): T {
  const file = join(path, 'branches.bin');
  renameSync(file, `${file}.held`);
  mkdirSync(file);
  try {
    return body();
  } finally {
    rmdirSync(file);
    renameSync(`${file}.held`, file);
  }
}

/** Whether this chronicle keeps a selection whose checkpoint fails, as 0.6 and 0.7 do. */
const KEEPS_UNSAVED = ((): boolean => {
  const path = join(dir, 'probe');
  const store = JsStore.openOrCreate({ path });
  try {
    store.createBranch('probe', 'main');
    let failed = false;
    withBranchFileBlocked(path, () => {
      try {
        store.switchBranch('probe');
      } catch {
        failed = true;
      }
    });
    if (!failed) throw new Error('setup: a switch whose checkpoint is blocked didn\'t fail, so the probe can\'t tell this chronicle');
    return store.currentBranch().name === 'probe';
  } finally {
    store.close();
  }
})();
const ON_KEEPING = { skip: KEEPS_UNSAVED ? false : 'this chronicle keeps the open store on its branch where a selection\'s checkpoint fails' };
const ON_UNDOING = { skip: KEEPS_UNSAVED ? 'this chronicle keeps a selection whose checkpoint fails' : false };

describe('a branch selection that the store makes and does not save', () => {
  it('leaves the store on a branch whose switch failed its checkpoint, with the manager refusing work until it is initialized there', ON_KEEPING, async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      const id = manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      const store = manager.getStore();
      store.createBranch('elsewhere', 'main');
      const native = store.switchBranch.bind(store);
      store.switchBranch = (name: string) => withBranchFileBlocked(path, () => native(name));
      try {
        await assert.rejects(manager.switchBranch('elsewhere'), /Branch selection elsewhere took effect, and then the switch failed, so the selection may not be saved: sync\(\) saves it once the store can write, and setStrategy\(getStrategy\(\)\) initializes this manager on it; on chronicle 0\.6 and 0\.7, a store that lost durability saves nothing until it is opened again, and the store opened again is on the branch that it last saved: /);
      } finally {
        store.switchBranch = native;
      }
      assert.equal(store.currentBranch().name, 'elsewhere', 'the store is on the branch it selected');
      assert.throws(() => manager.editMessage(id, [{ type: 'text', text: 'an edit' }]), /requires successful strategy initialization/, 'the manager refuses work there');
      const unsynced = join(dir, `copy-${stores++}`);
      cpSync(path, unsynced, { recursive: true });
      const before = JsStore.open({ path: unsynced });
      try {
        assert.equal(before.currentBranch().name, 'main', 'setup: before sync(), the saved selection is the old one');
      } finally {
        before.close();
      }
      store.sync();
      const copy = join(dir, `copy-${stores++}`);
      cpSync(path, copy, { recursive: true });
      const saved = JsStore.open({ path: copy });
      try {
        assert.equal(saved.currentBranch().name, 'elsewhere', 'sync() saved the selection, before any close');
      } finally {
        saved.close();
      }
      await manager.setStrategy(manager.getStrategy());
      assert.equal(manager.currentBranch().name, 'elsewhere');
      manager.editMessage(id, [{ type: 'text', text: 'an edit' }]);
    } finally {
      manager.close();
    }
  });

  it('leaves the store on a branch that fork created and selected, when the selection fails its checkpoint', ON_KEEPING, async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      const id = manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      const store = manager.getStore();
      const native = store.switchBranch.bind(store);
      store.switchBranch = (name: string) => withBranchFileBlocked(path, () => native(name));
      try {
        await assert.rejects(manager.fork('forked'), /Branch selection forked \(created\) took effect, and then the switch failed/);
      } finally {
        store.switchBranch = native;
      }
      assert.equal(store.currentBranch().name, 'forked');
      assert.throws(() => manager.editMessage(id, [{ type: 'text', text: 'an edit' }]), /requires successful strategy initialization/);
      store.sync();
      await manager.setStrategy(manager.getStrategy());
      assert.equal(manager.currentBranch().name, 'forked');
    } finally {
      manager.close();
    }
  });

  it('takes a switch whose checkpoint fails for a refusal where the store keeps the open store on its branch, and names the branch that a fork created', ON_UNDOING, async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      const id = manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      const store = manager.getStore();
      store.createBranch('elsewhere', 'main');
      const native = store.switchBranch.bind(store);
      store.switchBranch = (name: string) => withBranchFileBlocked(path, () => native(name));
      try {
        await assert.rejects(manager.switchBranch('elsewhere'), (error: unknown) => error instanceof Error && !/Branch selection/.test(error.message));
        assert.equal(store.currentBranch().name, 'main', 'the store stays where it was');
        manager.editMessage(id, [{ type: 'text', text: 'an edit' }]);
        await assert.rejects(manager.fork('forked'), /^Error: Branch selection forked \(created\) was refused, and the store stays on its branch: branch forked exists, and the loaded branch stays usable: /);
      } finally {
        store.switchBranch = native;
      }
      assert.equal(store.currentBranch().name, 'main');
      assert.ok(store.listBranches().some((branch) => branch.name === 'forked'), 'the branch that the fork created is there');
      manager.editMessage(id, [{ type: 'text', text: 'another edit' }]);
    } finally {
      manager.close();
    }
  });

  it('leaves the manager uninitialized where a failed native switch left the store on another branch', async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      const id = manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      const store = manager.getStore();
      store.createBranch('elsewhere', 'main');
      store.createBranch('asked', 'main');
      const switchBranch = store.switchBranch.bind(store);
      store.switchBranch = (name: string) => {
        if (name === 'asked') {
          switchBranch('elsewhere');
          throw new Error('zz the switch went elsewhere');
        }
        return switchBranch(name);
      };
      try {
        await assert.rejects(manager.switchBranch('asked'), /Branch selection asked failed, and the store is on elsewhere: the manager is uninitialized; setStrategy\(getStrategy\(\)\) initializes it where the store is, and sync\(\) saves the store's selection once the store can write; on chronicle 0\.6 and 0\.7, a store that lost durability saves nothing until it is opened again, and the store opened again is on the branch that it last saved: zz the switch went elsewhere/);
      } finally {
        store.switchBranch = switchBranch;
      }
      assert.equal(store.currentBranch().name, 'elsewhere');
      assert.throws(() => manager.editMessage(id, [{ type: 'text', text: 'an edit' }]), /requires successful strategy initialization/);
      store.switchBranch = (name: string) => {
        switchBranch(name);
        throw undefined;
      };
      try {
        await assert.rejects(manager.switchBranch('asked'), /Branch selection asked took effect, and then the switch failed/, 'a native error of any value');
      } finally {
        store.switchBranch = switchBranch;
      }
    } finally {
      manager.close();
    }
  });

  it('leaves the manager uninitialized where the store can\'t say which branch it is on after a failed switch', async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      const id = manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      const store = manager.getStore();
      store.createBranch('asked', 'main');
      const switchBranch = store.switchBranch.bind(store);
      const currentBranch = store.currentBranch.bind(store);
      let switched = false;
      store.switchBranch = () => {
        switched = true;
        throw new Error('zz no switch');
      };
      store.currentBranch = () => {
        if (switched) throw new Error('zz no read');
        return currentBranch();
      };
      try {
        await assert.rejects(manager.switchBranch('asked'), /Branch selection asked failed, and the store can't say which branch it is on: the manager is uninitialized/);
      } finally {
        store.switchBranch = switchBranch;
        store.currentBranch = currentBranch;
      }
      assert.throws(() => manager.editMessage(id, [{ type: 'text', text: 'an edit' }]), /requires successful strategy initialization/);
    } finally {
      manager.close();
    }
  });

  it('moves the store\'s branch generation for a switch that took effect and then failed, so a move away and back shows', async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      const store = manager.getStore();
      store.createBranch('elsewhere', 'main');
      const native = store.switchBranch.bind(store);
      const before = observeStoreBranch(store).generation;
      store.switchBranch = (name: string) => {
        native(name);
        throw new Error('zz the save failed');
      };
      try {
        await assert.rejects(manager.switchBranch('elsewhere'), /took effect, and then the switch failed/);
      } finally {
        store.switchBranch = native;
      }
      native('main');
      assert.ok(observeStoreBranch(store).generation > before, 'back on main, the generation is a new one');
    } finally {
      manager.close();
    }
  });

  it('says where reconciliation found the store, and that a newer selection superseded this one, where a read during the failed switch moves it', async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      const id = manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      const store = manager.getStore();
      store.createBranch('elsewhere', 'main');
      store.createBranch('third', 'main');
      const native = store.switchBranch.bind(store);
      const currentBranch = store.currentBranch.bind(store);
      let reads = -1;
      let onRead: (read: number) => void = () => {};
      store.switchBranch = (name: string) => {
        const branch = native(name);
        if (name !== 'elsewhere') return branch;
        reads = 0;
        throw new Error('zz the save failed');
      };
      store.currentBranch = () => {
        if (reads >= 0) onRead(++reads);
        return currentBranch();
      };
      try {
        onRead = (read) => {
          if (read === 2) native('third');
        };
        await assert.rejects(manager.switchBranch('elsewhere'), /took effect and then the switch failed, and reconciliation found third: the selection may not be saved; .*; on chronicle 0\.6 and 0\.7, a store that lost durability saves nothing until it is opened again, and the store opened again is on the branch that it last saved: /);
        reads = -1;
        await manager.setStrategy(manager.getStrategy());
        let newer: Promise<void> | undefined;
        onRead = (read) => {
          if (read === 1) newer = manager.switchBranch('main');
        };
        await assert.rejects(manager.switchBranch('elsewhere'), (error: unknown) => {
          assert.ok(error instanceof InitializationSupersededError);
          assert.match(error.message, /^ContextManager\.switchBranch to branch "elsewhere" threw, and a newer initialization superseded it: zz the save failed$/);
          assert.equal((error.cause as Error).message, 'zz the save failed');
          return true;
        });
        reads = -1;
        await newer;
        assert.equal(manager.currentBranch().name, 'main', 'the newer selection stands');

        for (const [where, moveTo] of [['after the switch took effect', undefined], ['with the store on a third branch', 'third']] as const) {
          store.switchBranch = (name: string) => {
            const branch = native(name === 'elsewhere' && moveTo ? moveTo : name);
            if (name !== 'elsewhere') return branch;
            reads = 0;
            throw new Error('zz the save failed');
          };
          onRead = (read) => {
            if (read === 2) newer = manager.switchBranch('main');
          };
          await assert.rejects(manager.switchBranch('elsewhere'), (error: unknown) => {
            assert.ok(error instanceof InitializationSupersededError, where);
            assert.equal((error.cause as Error).message, 'zz the save failed', `${where}: the native error is the cause`);
            return true;
          });
          reads = -1;
          await newer;
          assert.equal(manager.currentBranch().name, 'main', `${where}: the newer selection stands`);
          assert.doesNotThrow(() => manager.editMessage(id, [{ type: 'text', text: 'an edit' }]), `${where}: and the manager works there`);
        }
      } finally {
        store.switchBranch = native;
        store.currentBranch = currentBranch;
      }
    } finally {
      manager.close();
    }
  });

  it('names the branch that fork() created where the store refuses the switch and stays on its branch', async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      const id = manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      const store = manager.getStore();
      const switchBranch = store.switchBranch.bind(store);
      store.switchBranch = () => {
        throw new Error('zz no switch');
      };
      try {
        await assert.rejects(manager.fork(), (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /^Branch selection (fork-\d+) \(created\) was refused, and the store stays on its branch: branch \1 exists, and the loaded branch stays usable: zz no switch$/);
          assert.equal((error.cause as Error).message, 'zz no switch');
          const created = /^Branch selection (\S+)/.exec(error.message)![1]!;
          assert.ok(store.listBranches().some((branch) => branch.name === created), 'the branch named is in the store');
          return true;
        });
      } finally {
        store.switchBranch = switchBranch;
      }
      assert.equal(store.currentBranch().name, 'main');
      manager.editMessage(id, [{ type: 'text', text: 'an edit' }]);
    } finally {
      manager.close();
    }
  });

  it('names the branch that marking the generation found, where a read during it moves the store again', async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      const store = manager.getStore();
      store.createBranch('asked', 'main');
      store.createBranch('elsewhere', 'main');
      store.createBranch('later', 'main');
      const native = store.switchBranch.bind(store);
      const currentBranch = store.currentBranch.bind(store);
      let reads = -1;
      store.switchBranch = (name: string) => {
        if (name !== 'asked') return native(name);
        native('elsewhere');
        reads = 0;
        throw new Error('zz the switch went elsewhere');
      };
      store.currentBranch = () => {
        if (reads >= 0 && ++reads === 2) native('later');
        return currentBranch();
      };
      try {
        await assert.rejects(manager.switchBranch('asked'), /^Error: Branch selection asked failed, and the store is on later: the manager is uninitialized;/);
      } finally {
        store.switchBranch = native;
        store.currentBranch = currentBranch;
      }
    } finally {
      manager.close();
    }
  });

  it('keeps the loaded branch usable where the native switch fails and the store stays where it was', async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      const id = manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      const store = manager.getStore();
      store.createBranch('asked', 'main');
      const switchBranch = store.switchBranch.bind(store);
      store.switchBranch = () => {
        throw new Error('zz no switch');
      };
      try {
        await assert.rejects(manager.switchBranch('asked'), /^Error: zz no switch$/);
      } finally {
        store.switchBranch = switchBranch;
      }
      assert.equal(store.currentBranch().name, 'main');
      manager.editMessage(id, [{ type: 'text', text: 'an edit' }]);
    } finally {
      manager.close();
    }
  });

  it('names the branch that fork(), branchAt() and derive() made where saving it failed and the store keeps it', async () => {
    const kept: string[] = [];
    for (const [operation, name] of [['fork', 'forked-here'], ['branchAt', 'cut-here'], ['derive', 'derived-here']] as const) {
      const path = join(dir, `store-${stores++}`);
      const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
      try {
        const id = manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
        const store = manager.getStore();
        const createBranchAt = store.createBranchAt.bind(store);
        const createBranchWithStates = store.createBranchWithStates.bind(store);
        store.createBranchAt = (...args: Parameters<typeof createBranchAt>) => withBranchFileBlocked(path, () => createBranchAt(...args));
        store.createBranchWithStates = (...args: Parameters<typeof createBranchWithStates>) => withBranchFileBlocked(path, () => createBranchWithStates(...args));
        let error: unknown;
        try {
          error = await (operation === 'fork' ? manager.fork(name)
            : operation === 'branchAt' ? (async () => manager.branchAt(id, name))()
              : manager.derive({ branch: name, strategy: new PassthroughStrategy() })).then(() => undefined, (e: unknown) => e);
        } finally {
          store.createBranchAt = createBranchAt;
          store.createBranchWithStates = createBranchWithStates;
        }
        assert.ok(error instanceof Error, `${operation} rejects`);
        if (store.listBranches().some((branch) => branch.name === name)) {
          kept.push(name);
          assert.match(error.message, new RegExp(`^ContextManager\\.${operation}: branch ${name} was created, and then saving it failed, so the store holds it unsaved: once the store can write, sync\\(\\) saves it or the store's deleteBranch\\(\\) removes it`), operation);
          assert.ok(error.cause instanceof Error && !/was created/.test(error.cause.message), `${operation}: the native error is the cause`);
        } else {
          assert.doesNotMatch(error.message, /was created, and then saving it failed/, `${operation}: the store holds no such branch`);
        }
        assert.equal(store.currentBranch().name, 'main', `${operation}: the store stays on its branch`);
        manager.editMessage(id, [{ type: 'text', text: 'an edit' }]);
      } finally {
        manager.close();
      }
    }
    if (KEEPS_UNSAVED) assert.deepEqual(kept, ['forked-here', 'cut-here', 'derived-here'], 'this chronicle keeps each branch');
  });

  it('reports a newer initialization that the store\'s failed switch started, and leaves it standing', async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      const id = manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      const store = manager.getStore();
      store.createBranch('elsewhere', 'main');
      const native = store.switchBranch.bind(store);
      let newer: Promise<void> | undefined;
      store.switchBranch = (name: string) => {
        const branch = native(name);
        if (name !== 'elsewhere') return branch;
        newer = manager.setStrategy(manager.getStrategy());
        throw new Error('zz the save failed');
      };
      try {
        await assert.rejects(manager.switchBranch('elsewhere'), (error: unknown) => error instanceof InitializationSupersededError && (error.cause as Error).message === 'zz the save failed' && !/uninitialized/.test(error.message));
      } finally {
        store.switchBranch = native;
      }
      await newer;
      assert.equal(manager.currentBranch().name, 'elsewhere');
      assert.doesNotThrow(() => manager.editMessage(id, [{ type: 'text', text: 'an edit' }]), 'the newer initialization stands');
    } finally {
      manager.close();
    }
  });

  it('fences a newer initialization that finished before the failed switch moved the store', async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      const id = manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      const store = manager.getStore();
      store.createBranch('elsewhere', 'main');
      const native = store.switchBranch.bind(store);
      let newer: Promise<void> | undefined;
      store.switchBranch = (name: string) => {
        if (name !== 'elsewhere') return native(name);
        newer = manager.setStrategy(manager.getStrategy());
        native(name);
        throw new Error('zz the save failed');
      };
      try {
        await assert.rejects(
          manager.switchBranch('elsewhere'),
          (error: unknown) =>
            error instanceof InitializationSupersededError &&
            /^ContextManager\.switchBranch to branch "elsewhere" threw, and a newer initialization superseded it, but that initialization ran on a branch other than the one that the store reads as on, or the store can't say which branch it is on, so the manager is uninitialized, and setStrategy\(getStrategy\(\)\) initializes it where the store is: zz the save failed$/.test(error.message),
        );
      } finally {
        store.switchBranch = native;
      }
      await newer;
      assert.equal(store.currentBranch().name, 'elsewhere', 'setup: the store moved after the newer initialization');
      assert.throws(() => manager.editMessage(id, [{ type: 'text', text: 'an edit' }]), /requires successful strategy initialization/, 'the manager refuses work on the branch that nothing initialized it on');
      await manager.setStrategy(manager.getStrategy());
      manager.editMessage(id, [{ type: 'text', text: 'an edit' }]);
    } finally {
      manager.close();
    }
  });

  it('fences a newer initialization where the store can\'t say which branch it is on after the failed switch, and says so', async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      const id = manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      const store = manager.getStore();
      store.createBranch('elsewhere', 'main');
      const native = store.switchBranch.bind(store);
      const currentBranch = store.currentBranch.bind(store);
      let unreadable = false;
      let newer: Promise<void> | undefined;
      store.switchBranch = (name: string) => {
        if (name !== 'elsewhere') return native(name);
        native(name);
        newer = manager.setStrategy(manager.getStrategy());
        unreadable = true;
        throw new Error('zz the save failed');
      };
      store.currentBranch = () => {
        if (unreadable) {
          unreadable = false;
          throw new Error('zz the branch is unreadable');
        }
        return currentBranch();
      };
      try {
        await assert.rejects(
          manager.switchBranch('elsewhere'),
          (error: unknown) =>
            error instanceof InitializationSupersededError &&
            /^ContextManager\.switchBranch to branch "elsewhere" threw, and a newer initialization superseded it, but that initialization ran on a branch other than the one that the store reads as on, or the store can't say which branch it is on, so the manager is uninitialized, and setStrategy\(getStrategy\(\)\) initializes it where the store is: zz the save failed$/.test(error.message),
        );
      } finally {
        store.switchBranch = native;
        store.currentBranch = currentBranch;
      }
      assert.ok(newer !== undefined, 'setup: the failed switch started a newer initialization');
      await newer;
      assert.equal(store.currentBranch().name, 'elsewhere', 'setup: the newer initialization ran where the store is');
      assert.throws(() => manager.editMessage(id, [{ type: 'text', text: 'an edit' }]), /requires successful strategy initialization/, 'the manager refuses work until it is initialized again');
      await manager.setStrategy(manager.getStrategy());
      manager.editMessage(id, [{ type: 'text', text: 'an edit' }]);
    } finally {
      manager.close();
    }
  });

  it('gives the store\'s own error where fork() names a branch that exists', async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      manager.getStore().createBranch('taken', 'main');
      for (const name of ['taken', 'main']) {
        await assert.rejects(manager.fork(name), (error: unknown) => error instanceof Error && !/was created/.test(error.message), name);
      }
    } finally {
      manager.close();
    }
  });

  it('refuses a write that a read after a failed switch starts, while the manager isn\'t initialized', async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      const store = manager.getStore();
      store.createBranch('elsewhere', 'main');
      const native = store.switchBranch.bind(store);
      const currentBranch = store.currentBranch.bind(store);
      let armed = false;
      let tried: unknown = 'not tried';
      store.switchBranch = (name: string) => {
        const branch = native(name);
        if (name !== 'elsewhere') return branch;
        armed = true;
        throw new Error('zz the save failed');
      };
      store.currentBranch = () => {
        if (armed) {
          armed = false;
          try {
            manager.addMessage('User', [{ type: 'text', text: 'a write during the read' }]);
            tried = 'accepted';
          } catch (error) {
            tried = error;
          }
        }
        return currentBranch();
      };
      try {
        await assert.rejects(manager.switchBranch('elsewhere'), /took effect, and then the switch failed/);
      } finally {
        store.switchBranch = native;
        store.currentBranch = currentBranch;
      }
      assert.ok(tried instanceof Error && /requires successful strategy initialization/.test(tried.message), `the write is refused: ${String(tried)}`);
    } finally {
      manager.close();
    }
  });

  it('says that a kept switch may not be saved where moving the branch generation fails after it', async () => {
    const path = join(dir, `store-${stores++}`);
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new PassthroughStrategy() });
    try {
      manager.addMessage('User', [{ type: 'text', text: 'a row' }]);
      const store = manager.getStore();
      store.createBranch('elsewhere', 'main');
      const native = store.switchBranch.bind(store);
      const currentBranch = store.currentBranch.bind(store);
      let reads = -1;
      store.switchBranch = (name: string) => {
        const branch = native(name);
        if (name !== 'elsewhere') return branch;
        reads = 0;
        throw new Error('zz the save failed');
      };
      store.currentBranch = () => {
        if (reads >= 0 && ++reads >= 2) throw new Error('zz no read');
        return currentBranch();
      };
      try {
        await assert.rejects(manager.switchBranch('elsewhere'), /uncertain: .*; the native switch had failed with the store on elsewhere, so the selection may not be saved, and sync\(\) saves it once the store can write; on chronicle 0\.6 and 0\.7, a store that lost durability saves nothing until it is opened again, and the store opened again is on the branch that it last saved: zz the save failed$/);
      } finally {
        store.switchBranch = native;
        store.currentBranch = currentBranch;
      }
    } finally {
      manager.close();
    }
  });
});
