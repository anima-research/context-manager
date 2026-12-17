import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { ContextManager, AutobiographicalStrategy } from '../src/index.js';

const STORE = './test-sent-prices-store';
after(() => rmSync(STORE, { recursive: true, force: true }));

// The prices are held by position beside the order they were taken in. The
// shared store order moves on with the next message after a removal, and a
// chunk priced through it would be charged its neighbours' prices.
test('a chunk keeps the prices of the last compile when an earlier message is removed', async () => {
  const strategy = new AutobiographicalStrategy({
    adaptiveResolution: true, foldingStrategy: 'flat-profile', hierarchical: true, autoTickOnNewMessage: false,
    headWindowTokens: 0, recentWindowTokens: 100, targetChunkTokens: 300,
  });
  const inside = strategy as unknown as {
    chunks: Array<{ messages: Array<{ id: string }>; tokens: number }>;
    chunkSentTokens(chunk: object): number;
    _storeOrder: ReadonlyMap<string, number>;
  };
  const manager = await ContextManager.open({ path: STORE, strategy });
  const ids: string[] = [];
  for (let k = 0; k < 40; k++) {
    ids.push(manager.addMessage(k % 2 ? 'Agent' : 'user', [{ type: 'text', text: 'word '.repeat(20 + 7 * k) }]));
  }
  await manager.compile({ maxTokens: 100_000, reserveForResponse: 0 });
  const chunk = inside.chunks.find((c) => c.messages.length > 1 && ids.indexOf(c.messages[0]!.id) > 5)!;
  const first = chunk.messages[0]!.id;
  const position = inside._storeOrder.get(first)!;
  const price = inside.chunkSentTokens(chunk);
  // The stored estimate stands in for a message without a price, so a chunk
  // that says it back whatever happens would prove nothing.
  chunk.tokens = -1;
  assert.equal(inside.chunkSentTokens(chunk), price, 'premise: every message of the chunk has a price');

  // The strategy isn't told of the removal: the next message makes it look.
  manager.removeMessage(ids[0]!);
  manager.addMessage('user', [{ type: 'text', text: 'the next message' }]);
  assert.equal(inside._storeOrder.get(first), position - 1, 'premise: the shared order moved on');
  assert.equal(inside.chunkSentTokens(chunk), price);
  manager.close();
});
