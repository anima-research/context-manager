import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { placeItems, unplaceItems } from './_harness/placed-store.js';

// Read once, when the store's module loads: every message but the newest two is light, however few there are.
process.env.CONTEXT_MANAGER_LIGHT_FROM = '0';
process.env.CONTEXT_MANAGER_WHOLE_TAIL = '2';
const { generateStore, MODES, runStore } = await import('./_harness/sweep.js');
const { AutobiographicalStrategy, ContextManager, PassthroughStrategy } = await import('../src/index.js');
const { factsOf } = await import('../src/message-facts.js');

const PATH = './test-light-messages-store';
const clean = (): void => { if (existsSync(PATH)) rmSync(PATH, { recursive: true, force: true }); };

describe('messages whose content stays in the store', () => {
  after(() => { unplaceItems(); clean(); });

  for (const mode of MODES.keys()) {
    it(`${mode}: every request is the one sent with whole messages`, async () => {
      let light = 0;
      for (const seed of [10, 13, 17, 32]) {
        const run = async (): Promise<unknown> => {
          const { found, turns } = await runStore(generateStore(seed, mode));
          return { found, requests: turns.map((turn) => [turn.rawRequest, turn.compressionsThisTurn, turn.compileError]) };
        };
        unplaceItems();
        const whole = await run();
        const seen = placeItems();
        const kept = await run();
        light += [...seen.derived.keys()].length;
        assert.deepEqual(kept, whole, `seed ${seed}`);
      }
      assert.ok(light > 0, 'premise: facts were kept');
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

  const open = () => ContextManager.open({ path: PATH, strategy: new PassthroughStrategy() });
  const all = (manager: Awaited<ReturnType<typeof open>>) => (manager as unknown as { messageStore: { getAll(): Array<{ id: string; content: unknown; metadata?: unknown }> } }).messageStore.getAll();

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
});
