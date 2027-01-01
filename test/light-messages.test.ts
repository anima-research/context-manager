import { JsStore } from '@animalabs/chronicle';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import type { StoredMessage } from '../src/index.js';
import { placeItems, unplaceItems } from './_harness/placed-store.js';

// Read once, when the store's module loads: every message but the newest two is light, however few there are.
process.env.CONTEXT_MANAGER_LIGHT_FROM = '0';
process.env.CONTEXT_MANAGER_WHOLE_TAIL = '2';
const { generateStore, MODES, runStore } = await import('./_harness/sweep.js');
const { AutobiographicalStrategy, ContextManager, mergeMessageStoreViews, PassthroughStrategy } = await import('../src/index.js');
const { factsOf } = await import('../src/message-facts.js');

const PATH = './test-light-messages-store';
const clean = (): void => { if (existsSync(PATH)) rmSync(PATH, { recursive: true, force: true }); };

describe('messages whose content stays in the store', () => {
  after(() => { unplaceItems(); clean(); });

  for (const mode of MODES.keys()) {
    it(`${mode}: every request is the one sent with whole messages`, async () => {
      for (const seed of [10, 13, 17, 32]) {
        const run = async (): Promise<unknown> => {
          const { found, turns } = await runStore(generateStore(seed, mode));
          return { found, requests: turns.map((turn) => [turn.rawRequest, turn.compressionsThisTurn, turn.compileError]) };
        };
        unplaceItems();
        const whole = await run();
        const seen = placeItems();
        const kept = await run();
        assert.equal(seen.derived.size > 0, mode.startsWith('autobiographical'), `seed ${seed}: only a strategy that plans from facts gets light messages`);
        assert.equal(JSON.stringify(kept), JSON.stringify(whole), `seed ${seed}`);
      }
    });
  }

  it('images are stripped and priced as they are with whole messages', async () => {
    const png = (n: number): string => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(300 * (1 + n % 7), n)]).toString('base64');
    const image = (n: number) => ({ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: png(n) } });
    const run = async (limits: object): Promise<unknown[]> => {
      clean();
      const make = () => ContextManager.open({ path: PATH, strategy: new AutobiographicalStrategy({ hierarchical: true, adaptiveResolution: true, headWindowTokens: 2000, recentWindowTokens: 30_000, maxMessageTokens: 300, ...limits } as never) });
      let manager = await make();
      const sent: unknown[] = [];
      for (let i = 0; i < 60; i++) {
        const text = { type: 'text', text: `line ${i} ${'and more of it '.repeat(i % 11 === 0 ? 200 : i % 7 === 1 ? 110 : i % 5)}` };
        if (i % 6 === 2) manager.addMessage('agent', [text, { type: 'tool_use', id: `t${i}`, name: 'look', input: { at: i } }] as never);
        else if (i % 6 === 3) manager.addMessage('user', [{ type: 'tool_result', toolUseId: `t${i - 1}`, content: [{ type: 'text', text: 'seen' }, image(i), image(i + 1)] }] as never);
        else manager.addMessage(i % 2 ? 'agent' : 'user', (i % 4 === 0 ? [text, image(i), image(i + 90)] : [text]) as never);
        if (i % 12 !== 11) continue;
        await manager.close();
        manager = await make();
        const { messages, renderStats } = await manager.compile({ maxTokens: 120_000, reserveForResponse: 1000 });
        const timeless = JSON.parse(JSON.stringify(renderStats, (key, value) => (key.endsWith('Ms') ? undefined : value)));
        sent.push({ messages, renderStats: timeless, estimate: (manager as unknown as { strategy: { _lastCompileEstimate: unknown } }).strategy._lastCompileEstimate });
      }
      await manager.close();
      return sent;
    };
    for (const limits of [{}, { maxLiveImages: 5 }, { maxLiveImageBytes: 6000 }, { imageStripDepthTokens: 4000 }, { maxLiveImages: 9, imageStripDepthTokens: 9000 }]) {
      unplaceItems();
      const whole = await run(limits);
      const seen = placeItems();
      const kept = await run(limits);
      assert.ok(seen.derived.size > 0, 'premise: facts were kept');
      assert.deepEqual(kept, whole, JSON.stringify(limits));
    }
  });

  const open = (config = {}) => ContextManager.open({ path: PATH, strategy: new AutobiographicalStrategy({ hierarchical: true, adaptiveResolution: true, ...config } as never) });
  type Manager = Awaited<ReturnType<typeof open>>;
  type Inner = { getAll(): StoredMessage[]; estimateTokens(message: StoredMessage): number };
  const inner = (manager: Manager) => (manager as unknown as { messageStore: Inner }).messageStore;
  const all = (manager: Manager) => inner(manager).getAll();
  const text = (t: string) => [{ type: 'text' as const, text: t }];
  /** A store of `n` messages, opened again, so that they are light. */
  const filled = async (n: number, content = (i: number) => text(`line ${i}`), metadata?: (i: number) => object): Promise<Manager> => {
    clean();
    const manager = await open();
    for (let i = 0; i < n; i++) manager.addMessage(i % 2 ? 'agent' : 'user', content(i) as never, metadata?.(i) as never);
    await manager.close();
    return open();
  };

  it('a store opened again measures only what was written since, and reads content where it is asked for', async () => {
    clean();
    const seen = placeItems();
    let manager = await open();
    for (let i = 0; i < 40; i++) manager.addMessage('user', [{ type: 'text', text: `line ${i}` }], { channelId: 'c', note: 'n'.repeat(i * 10) });
    await manager.close();
    manager = await open();
    all(manager);
    await manager.close();
    seen.read.length = 0;
    manager = await open();
    const messages = all(manager);
    assert.ok(seen.read.length <= 2, `the facts of all but the newest were kept (${seen.read.length} read)`);
    assert.ok(factsOf(messages[5] as never), 'premise: an old message is light');
    assert.deepEqual(messages[5]!.content, [{ type: 'text', text: 'line 5' }]);
    assert.deepEqual(messages[39]!.metadata, { channelId: 'c', note: 'n'.repeat(390) });
    assert.ok(seen.read.length <= 4, `one message's content was read (${seen.read.length} read)`);
    await manager.close();
  });

  it('an edited message is measured again, and facts of another version are not used', async () => {
    clean();
    const seen = placeItems();
    let manager = await open();
    const ids = Array.from({ length: 10 }, (_, i) => manager.addMessage('user', [{ type: 'text', text: `line ${i}` }]));
    await manager.close();
    manager = await open();
    const before = Number(factsOf(all(manager)[3] as never)!.tokens);
    manager.editMessage(ids[3]!, [{ type: 'text', text: 'much longer than it was. '.repeat(40) }]);
    await manager.close();
    for (const stale of [false, true]) {
      if (stale) for (const parts of seen.derived.values()) parts.splice(0, parts.length, ...parts.map((part) => Buffer.from(part.toString().replace(/"version":\d+/, '"version":0').replace(/"tokens":\[[^\]]*\]/, (t) => t.replace(/\d+/g, '1')))));
      manager = await open();
      const facts = factsOf(all(manager)[3] as never)!;
      assert.ok(Number(facts.tokens) > before * 10, `${stale ? 'facts of another version' : 'the edit'}: ${facts.tokens} after ${before}`);
      await manager.close();
    }
  });

  it('facts are what the content gives', async () => {
    placeItems();
    class Open extends AutobiographicalStrategy {
      of(message: StoredMessage): number[] { return [this.estimateTextOnlyTokens(message), Open.staticSalience(message)]; }
    }
    const strategy = new Open();
    const manager = await filled(12, (i) => [
      { type: 'text', text: `line ${i} ${'word '.repeat(i * 7)}${i % 3 ? '' : '\n```\ncode\n```\nhttps://example.org/x'}` },
      ...(i % 4 === 1 ? [{ type: 'tool_use', id: `t${i}`, name: 'look', input: { at: 35 / 37, deep: [i, null] } }] : []),
      ...(i % 4 === 2 ? [{ type: 'tool_result', toolUseId: `t${i - 1}`, content: 'seen '.repeat(i) }] : []),
    ] as never);
    for (const message of all(manager)) {
      assert.ok(factsOf(message), 'premise: light');
      assert.deepEqual(strategy.of(message), strategy.of({ ...message }));
      assert.equal(inner(manager).estimateTokens(message), inner(manager).estimateTokens({ ...message }));
    }
    await manager.close();
  });

  it('a message looked up is its own: changing it changes no other and nothing sent', async () => {
    placeItems();
    const manager = await filled(12, undefined, () => ({ tags: ['same'] }));
    const [first, second] = all(manager);
    assert.ok(factsOf(first!), 'premise: light');
    const mine = manager.getMessage(first!.id)!;
    mine.content[0] = text('another text')[0]!;
    (mine.metadata!.tags as string[]).push('mine');
    mine.content = [];
    assert.deepEqual([first!.content, first!.metadata, second!.metadata], [text('line 0'), { tags: ['same'] }, { tags: ['same'] }]);
    (first!.metadata!.tags as string[]).push('shared');
    assert.deepEqual(second!.metadata, { tags: ['same'] }, 'no two messages share a value');
    // Every way a message's text is read.
    const store = manager.getStore() as unknown as Record<string, (...a: unknown[]) => unknown>;
    let reads = 0;
    for (const name of ['getStateItemJson', 'getItemsAtPlaces', 'getStateSlice', 'getStateJson']) {
      const real = store[name]!;
      store[name] = function (this: unknown, ...a: unknown[]) { reads++; return real.apply(this, a); };
    }
    const id = all(manager)[2]!.id;
    assert.deepEqual([manager.hasMessage(id), manager.hasMessage('none'), reads], [true, false, 0]);
    assert.ok(manager.getMessage(id));
    assert.ok(reads > 0, 'premise: a lookup reads');
    manager.removeMessage(id);
    assert.equal(manager.hasMessage(id), false);
    await manager.close();
  });

  it('a copy of a message holds nothing of the store, and compares as a whole one', async () => {
    placeItems();
    const manager = await filled(12);
    const message = all(manager)[2]!;
    const copy = { ...message };
    assert.ok(factsOf(message));
    assert.equal(factsOf(copy), undefined);
    assert.deepEqual(Object.getOwnPropertySymbols(message), []);
    assert.deepEqual(message, { id: message.id, sequence: message.sequence, participant: 'user', content: text('line 2'), metadata: undefined, timestamp: message.timestamp, causedBy: undefined });
    await manager.close();
  });

  it('a manager derived from another reads on when the other is closed first', async () => {
    placeItems();
    clean();
    const root = JsStore.openOrCreate({ path: PATH });
    const strategy = () => new AutobiographicalStrategy({ hierarchical: true, adaptiveResolution: true } as never);
    const first = await ContextManager.open({ store: root, strategy: strategy() });
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(400, 7)]).toString('base64');
    const other = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(400, 9)]).toString('base64');
    for (let i = 0; i < 12; i++) first.addMessage('user', [...text(`line ${i}`), { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: i % 2 ? png : other } }] as never);
    await first.close();
    const view = root.view('main');
    const parent = await ContextManager.open({ store: view, strategy: strategy() });
    all(parent);
    const child = await parent.derive({ branch: 'child', strategy: strategy() });
    assert.ok(factsOf(all(child)[1]!), 'premise: the child has light messages');
    await parent.close();
    view.close();
    const image = (message: StoredMessage) => (message.content[1] as { source: { data: string } }).source.data;
    assert.equal(image(child.getMessage(all(child)[1]!.id)!), png, 'a lookup reads an image nothing had read');
    assert.equal(image(child.getMessageWindow(0, 1).messages[0]!), other);
    assert.equal(image(all(child)[1]!), png);
    assert.ok((await child.compile({ maxTokens: 100_000, reserveForResponse: 1000 })).messages.length > 0);
    await child.close();
    root.close();
  });

  it('a manager reads on when a manager derived from it is closed and its branch deleted', async () => {
    placeItems();
    const parent = await filled(12);
    all(parent);
    const child = await parent.derive({ branch: 'child', strategy: new AutobiographicalStrategy({ hierarchical: true, adaptiveResolution: true } as never) });
    all(child);
    await child.close();
    parent.getStore().deleteBranch('child');
    assert.deepEqual(all(parent)[3]!.content, text('line 3'));
    assert.ok((await parent.compile({ maxTokens: 100_000, reserveForResponse: 1000 })).messages.length > 0);
    await parent.close();
  });

  it('messages are light for the strategy that plans from them now', async () => {
    placeItems();
    const manager = await filled(12);
    const light = (m: Manager) => all(m).some((message) => factsOf(message) !== undefined);
    assert.ok(light(manager), 'premise');
    const plain = await manager.derive({ branch: 'plain', strategy: new PassthroughStrategy() });
    assert.equal(light(plain), false);
    await plain.close();
    await manager.setStrategy(new PassthroughStrategy());
    assert.equal(light(manager), false);
    await manager.setStrategy(new AutobiographicalStrategy({ hierarchical: true, adaptiveResolution: true } as never));
    for (let i = 0; i < 6; i++) { manager.addMessage('user', text(`more ${i}`)); all(manager); }
    assert.ok(light(manager));
    await manager.close();
  });

  it('another strategy on a published chronicle rereads nothing', async () => {
    unplaceItems();
    const manager = await filled(12);
    const before = all(manager);
    await manager.setStrategy(new PassthroughStrategy());
    assert.equal(all(manager)[3], before[3]);
    await manager.close();
  });

  it('a whole number too long for JSON.parse reads as the store reads it', async () => {
    placeItems();
    const manager = await filled(8, undefined, (i) => ({ externalId: i === 2 ? 1e16 : i, note: 'id:1234567890123456789' }));
    const id = all(manager)[2]!.id;
    manager.editMessage(id, text('edited'));
    await manager.close();
    const again = await open();
    assert.deepEqual(all(again)[2]!.metadata, again.getMessage(id)!.metadata);
    assert.ok(factsOf(all(again)[3]!), 'the others are light');
    // In what a message's estimate doesn't look at, and going light in use.
    const late = again.addMessage('user', text('late'));
    again.editMessage(late, [{ type: 'text', text: 'late', rawItem: { id: 1e16 } }] as never);
    for (let i = 0; i < 6; i++) { again.addMessage('user', text(`more ${i}`)); all(again); }
    const listed = all(again).find((message) => message.id === late)!;
    assert.deepEqual(listed.content, again.getMessage(late)!.content);
    await again.close();
  });

  it('a store that grew in use gets light too, and its newest messages stay whole', async () => {
    placeItems();
    clean();
    const manager = await open();
    for (let i = 0; i < 30; i++) { manager.addMessage('user', text(`line ${i}`)); all(manager); }
    const light = all(manager).map((message) => factsOf(message) !== undefined);
    assert.ok(light.slice(0, 26).every(Boolean), 'older ones are light');
    assert.deepEqual(light.slice(-2), [false, false]);
    await manager.close();
  });

  it('going back to a branch measures nothing again', async () => {
    const seen = placeItems();
    const manager = await filled(20);
    await manager.fork('side').then((side) => manager.switchBranch(side));
    for (let i = 0; i < 9; i++) manager.addMessage('user', text(`side ${i}`));
    await manager.switchBranch('main');
    for (let i = 0; i < 9; i++) manager.addMessage('user', text(`main ${i}`));
    for (const branch of ['side', 'main']) { await manager.switchBranch(branch); all(manager); }
    seen.read.length = 0;
    for (const branch of ['side', 'main', 'side', 'main']) { await manager.switchBranch(branch); all(manager); }
    assert.deepEqual(seen.read, []);
    await manager.close();
  });

  it('a metadata field may have any name', async () => {
    placeItems();
    const manager = await filled(8, undefined, () => ({ getters: true, show: { getters: { a: 1 } } }));
    all(manager);
    await manager.close();
    const again = await open();
    assert.deepEqual(all(again)[1]!.metadata, { getters: true, show: { getters: { a: 1 } } });
    await again.close();
  });

  it('a missing image stops an open just where it does with whole messages', async () => {
    const outcome = async (): Promise<string> => {
      const manager = await filled(8);
      const store = manager.getStore();
      store.editStateItem('messages', 2, Buffer.from(JSON.stringify({ ...(store.getStateItemJson('messages', 2) as object), content: [{ type: 'blob_ref', ref: { hash: 'ab'.repeat(32), mediaType: 'image/png', originalType: 'image' } }] })));
      await manager.close();
      const asked = await open().then(async (again) => { await again.close(); return 'opened'; }, (error: Error) => error.message);
      const looked = await ContextManager.open({ path: PATH, strategy: new PassthroughStrategy() });
      const { length } = looked.getMessageWindow(0, 8, { resolveBlobs: false }).messages;
      await looked.close();
      return `${asked}, ${length}`;
    };
    unplaceItems();
    const whole = await outcome();
    placeItems();
    assert.equal(await outcome(), whole);
  });

  it('a view with another estimator prices light messages itself', async () => {
    placeItems();
    const manager = await filled(8, () => text('x'.repeat(350)));
    const { MessageStore } = await import('../src/message-store.js');
    const other = new MessageStore(manager.getStore(), { namespace: 'other', estimator: () => 350 });
    const light = all(manager)[1]!;
    const view = mergeMessageStoreViews(other as never, [inner(manager) as never]);
    assert.equal(view.estimateTokens(light), other.estimateTokens({ ...light }));
    await manager.close();
  });

  it("a subclass that measures text its own way doesn't take prices worked out for the default", async () => {
    placeItems();
    class Uncut extends AutobiographicalStrategy {
      protected override estimateTextOnlyTokens(): number { return 0; }
      price(manager: Manager): number { return this.cappedExtra(inner(manager) as never, all(manager)[1]!, 100); }
    }
    class Default extends AutobiographicalStrategy {
      extra(view: unknown, message: StoredMessage): number { return this.cappedExtra(view as never, message, 100); }
      price(manager: Manager): number { return this.cappedExtra(inner(manager) as never, all(manager)[1]!, 100); }
    }
    // Both estimators price it alike whole, and differently once it is cut.
    const manager = await filled(8, () => text('_'.repeat(220) + 'y'.repeat(1780)));
    assert.ok(new Default().price(manager) < 0, 'premise: the default cuts it');
    assert.equal(new Uncut().price(manager), 0);
    const { MessageStore } = await import('../src/message-store.js');
    const other = new MessageStore(manager.getStore(), { namespace: 'other', estimator: (words: string) => Math.ceil(words.length / 2.9) });
    const priced = (message: StoredMessage) => new Default().extra(mergeMessageStoreViews(other as never, [inner(manager) as never]), message);
    const own = new Default().price(manager);
    assert.equal(priced(all(manager)[1]!), priced({ ...all(manager)[1]! }), 'another estimator has its own');
    assert.equal(new Default().price(manager), own);
    class Twice extends MessageStore { override estimateTokens(message: StoredMessage): number { return 2 * super.estimateTokens(message); } }
    const twice = (message: StoredMessage) => new Default().extra(mergeMessageStoreViews(new Twice(manager.getStore(), { namespace: 'other' }) as never, [inner(manager) as never]), message);
    assert.equal(twice(all(manager)[1]!), twice({ ...all(manager)[1]! }), 'so does a store that prices its own way');
    const copied = { ...inner(manager), ...(manager as unknown as { messageStore: { createView(): object } }).messageStore.createView(), estimateTokens: (message: StoredMessage) => Math.ceil((message.content[0] as { text: string }).text.length / 2.9) };
    assert.equal(new Default().extra(copied, all(manager)[1]!), new Default().extra(copied, { ...all(manager)[1]! }), 'and a copied view with prices of its own');
    assert.equal(new Default().price(manager), own);
    await manager.close();
  });

  it('a compile reads the content of what it sends, not of the history', async () => {
    const seen = placeItems();
    clean();
    const membrane = { complete: async () => ({ stopReason: 'end_turn', content: text('a summary'), usage: { input_tokens: 1, output_tokens: 1 } }) };
    const make = () => ContextManager.open({ path: PATH, membrane: membrane as never, strategy: new AutobiographicalStrategy({
      hierarchical: true, adaptiveResolution: true, compressionModel: 'm', targetChunkTokens: 400, headWindowTokens: 0, recentWindowTokens: 600, maxMessageTokens: 100, mergeThreshold: 1000 } as never) });
    let manager = await make();
    // Every tenth is over the cap.
    for (let i = 0; i < 300; i++) manager.addMessage(i % 2 ? 'agent' : 'user', text(`line ${i} `.repeat(i % 10 ? 5 : 90)));
    for (let i = 0; i < 200 && !manager.isReady(); i++) await manager.tick();
    const budget = { maxTokens: 4000, reserveForResponse: 100 };
    await manager.compile(budget);
    await manager.close();
    manager = await make();
    await manager.compile(budget);
    const old = all(manager).slice(0, 200).map((message) => (factsOf(message) as unknown as { place: number }).place);
    await manager.close();
    manager = await make();
    seen.read.length = 0;
    const { messages } = await manager.compile(budget);
    const again = new Set(seen.read);
    const history = old.filter((place) => again.has(place)).length;
    assert.ok(messages.length < 150, `premise: most of it is summarized (${messages.length} sent)`);
    assert.ok(history <= 40, `${history} of 200 old messages were read`);
    await manager.close();
  });

  it('a pin follows calls to their results without reading the messages it covers', async () => {
    const seen = placeItems();
    const manager = await filled(200, (i) => (i === 9 ? [...text('looking'), { type: 'tool_use', id: 'c', name: 'look', input: {} }]
      : i === 10 ? [{ type: 'tool_result', toolUseId: 'c', content: 'seen' }] : text(`line ${i}`)) as never);
    await manager.close();
    const again = await open();
    const rows = all(again);
    assert.ok(rows.slice(0, 190).every((row) => factsOf(row)), 'premise: the messages are light');
    seen.read.length = 0;
    again.pinRange(rows[10]!.id, rows[180]!.id);
    assert.deepEqual(again.listPins().map((p) => [p.firstMessageId, p.lastMessageId]), [[rows[9]!.id, rows[180]!.id]]);
    assert.equal(seen.read.length, 0, 'messages read');
    await again.close();
  });

  it('on a published chronicle one compression reads the summary list once', async () => {
    unplaceItems();
    clean();
    const membrane = { complete: async () => ({ stopReason: 'end_turn', content: text('a summary'), usage: { input_tokens: 1, output_tokens: 1 } }) };
    const strategy = new AutobiographicalStrategy({ hierarchical: true, compressionModel: 'm', targetChunkTokens: 60, headWindowTokens: 0, recentWindowTokens: 0, mergeThreshold: 1000 } as never);
    const manager = await ContextManager.open({ path: PATH, strategy, membrane: membrane as never });
    for (let i = 0; i < 24; i++) manager.addMessage(i % 2 ? 'agent' : 'user', text(`line ${i} `.repeat(20)));
    const store = manager.getStore();
    const read = store.getStateJson.bind(store);
    const counts: number[] = [];
    let reads = 0;
    store.getStateJson = ((id: string) => { if (id.endsWith(':summaries')) reads++; return read(id); }) as never;
    for (let i = 0; i < 3; i++) { reads = 0; await manager.tick(); counts.push(reads); }
    assert.ok((strategy as unknown as { summaries: unknown[] }).summaries.length > 0, 'premise: it compressed');
    assert.ok(Math.max(...counts) <= 1, `reads per tick: ${counts}`);
    await manager.close();
  });

  it('a compression reads the summaries written since the last one, not the list', async () => {
    const seen = placeItems();
    clean();
    const membrane = { complete: async () => ({ stopReason: 'end_turn', content: text('a summary '.repeat(9)), usage: { input_tokens: 1, output_tokens: 1 } }) };
    const make = async () => {
      const strategy = new AutobiographicalStrategy({ hierarchical: true, compressionModel: 'm', targetChunkTokens: 60, headWindowTokens: 0, recentWindowTokens: 0, mergeThreshold: 1000 } as never);
      return { strategy, manager: await ContextManager.open({ path: PATH, strategy, membrane: membrane as never }) };
    };
    type Inside = { summaries: Array<{ id: string; content: string }>; summariesStateId: string; persistedCanonicalSummariesById(): Map<string, unknown> };
    let { manager, strategy } = await make();
    for (let i = 0; i < 160; i++) manager.addMessage(i % 2 ? 'agent' : 'user', text(`line ${i} `.repeat(20)));
    for (let i = 0; i < 8; i++) await manager.tick();
    await manager.close();
    ({ manager, strategy } = await make());
    const inside = strategy as unknown as Inside;
    assert.ok(inside.summaries.length >= 6, 'premise: it compressed');
    const store = manager.getStore();
    const places = () => new Set(Array.from(new BigUint64Array(new Uint8Array((store as unknown as { getStateItemPlaces(id: string): Buffer }).getStateItemPlaces(inside.summariesStateId)).buffer), Number));
    const before = places();
    await manager.tick();
    const written = places().size;
    assert.ok(written > before.size, 'premise: one more was written');
    const read = store.getStateJson.bind(store);
    // The stand-in reads the list to say where its items are; the new store doesn't.
    let whole = 0, placing = false;
    store.getStateJson = ((id: string) => { if (id === inside.summariesStateId && !placing) whole++; return read(id); }) as never;
    const placed = store as unknown as { getStateItemPlaces(id: string): Buffer };
    const where = placed.getStateItemPlaces.bind(store);
    placed.getStateItemPlaces = (id) => { placing = true; try { return where(id); } finally { placing = false; } };
    seen.read.length = 0;
    await manager.tick();
    assert.ok(places().size > written, 'premise: and another');
    assert.deepEqual([whole, seen.read.filter((place) => before.has(place)).length], [0, 0]);
    // It is still the text that is compared.
    const all = inside.persistedCanonicalSummariesById();
    assert.equal(all.size, inside.summaries.length);
    const one = inside.summaries[0]!;
    const was = one.content;
    one.content += ' and more';
    assert.equal(inside.persistedCanonicalSummariesById().has(one.id), false, 'one that says something else is not the stored one');
    one.content = was;
    assert.equal(inside.persistedCanonicalSummariesById().has(one.id), true);
    // Another manager on the store gives one another text.
    const list = read(inside.summariesStateId) as Array<{ id: string; content: string }>;
    const at = list.findIndex((summary) => summary.id === one.id);
    store.editStateItem(inside.summariesStateId, at, Buffer.from(JSON.stringify({ ...list[at], content: 'something else' })));
    assert.equal(inside.persistedCanonicalSummariesById().has(one.id), false, 'the stored text is what counts');
    seen.read.length = 0;
    assert.equal(inside.persistedCanonicalSummariesById().size, inside.summaries.length - 1);
    assert.deepEqual(seen.read, [], 'one that differs is not read again either');
    // Nothing of a call stays but the entries.
    const { setFlagsFromString } = await import('node:v8');
    const { runInNewContext } = await import('node:vm');
    setFlagsFromString('--expose_gc');
    const collect = runInNewContext('gc') as () => void;
    const maps: Array<WeakRef<object>> = [];
    const RealMap = globalThis.Map;
    globalThis.Map = class<K, V> extends RealMap<K, V> { constructor(entries?: Iterable<readonly [K, V]> | null) { super(entries as never); if (Array.isArray(entries) && entries.length >= inside.summaries.length) maps.push(new WeakRef(this)); } } as never;
    try { for (let i = 0; i < 5; i++) await manager.tick(); } finally { globalThis.Map = RealMap; }
    assert.ok(maps.length >= 5, 'premise: maps of all summaries were made');
    for (let i = 0; i < 5; i++) { await new Promise((resolve) => setImmediate(resolve)); collect(); }
    const left = maps.filter((map) => map.deref()).length;
    assert.ok(left <= 2, `${left} of ${maps.length} maps of all summaries are still held`);
    await manager.close();
  });
});
