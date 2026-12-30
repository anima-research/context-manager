/**
 * Measures the messages of a store that isn't in use, so that the first start on it doesn't have to:
 *   bun scripts/measure-messages.ts <store>
 * Writes only what can be derived again, no records. Nothing to do where the store keeps no places.
 */
import { JsStore } from '@animalabs/chronicle';
import { MessageStore } from '../src/message-store.js';

const store = JsStore.open({ path: process.argv[2]! });
const before = store.stats().recordCount;
for (const { id } of store.listStates()) {
  if (id !== 'messages' && !id.endsWith('/messages')) continue;
  const messages = new MessageStore(store, { plansFromFacts: true, ...(id === 'messages' ? {} : { namespace: id.slice(0, -'/messages'.length) }) });
  const t = performance.now();
  const n = messages.getAll().length;
  console.log(`${id}: ${n} messages in ${((performance.now() - t) / 1000).toFixed(1)} s`);
}
if (store.stats().recordCount !== before) throw new Error('measuring wrote a record');
store.close();
