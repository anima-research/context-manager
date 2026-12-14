/**
 * A store folded under the strategy's own view filter records that
 * (`{ns}/autobio:view-filter-fold`). An open whose strategy has no filter,
 * or another `viewFilterId`, is refused before it demotes anything: the
 * summaries written under the filter skip the rows it hid, and read without
 * it they look non-contiguous (review R1-1 on #521).
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, existsSync } from 'node:fs';
import type { ContentBlock } from '@animalabs/membrane';
import {
  AutobiographicalStrategy,
  ContextManager,
  ViewFilterFoldError,
} from '../src/index.js';
import type { ContextStrategy, StoredMessage } from '../src/types/index.js';

const BASE = './test-view-filter-fold-marker';
let storeSeq = 0;
const freshPath = () => `${BASE}-${storeSeq++}`;
after(() => {
  for (let i = 0; i <= storeSeq; i++) {
    const p = `${BASE}-${i}`;
    if (existsSync(p)) rmSync(p, { recursive: true, force: true });
  }
});

const t = (s: string): ContentBlock => ({ type: 'text', text: s });
const hidden = (m: StoredMessage) => m.metadata?.hide === true;
const keep = (m: StoredMessage) => !hidden(m);
const MARKER = 'default/autobio:view-filter-fold';

const membrane = {
  complete: async (request: { messages: Array<{ content: ContentBlock[] }> }) => {
    const len = request.messages.flatMap((m) => m.content).map((b) => (b as { text?: string }).text ?? '').join('').length;
    return {
      stopReason: 'end_turn',
      content: [{ type: 'text', text: `[mock memory inChars=${len}] ` + 'x '.repeat(40) }],
      usage: { input_tokens: Math.ceil(len / 4), output_tokens: 25 },
    };
  },
} as never;

function strategy(filter?: { id?: string }) {
  const s = new AutobiographicalStrategy({
    compressionModel: 'test-compression-model',
    foldingStrategy: 'flat-profile',
    targetChunkTokens: 300,
    headWindowTokens: 0,
    recentWindowTokens: 0,
    hierarchical: true,
  });
  if (filter) {
    (s as ContextStrategy).viewFilter = keep;
    if (filter.id) (s as ContextStrategy).viewFilterId = filter.id;
  }
  return s;
}

async function drain(manager: ContextManager): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (manager.isReady()) return;
    await manager.tick();
  }
  throw new Error('never became ready');
}

/** Summary counts by level, read from the store as it stands. */
function counts(manager: ContextManager): Record<number, number> {
  const raw = manager.getStore().getStateJson('default/autobio:summaries') as Array<{ level: number }> | null;
  const out: Record<number, number> = {};
  for (const s of raw ?? []) out[s.level] = (out[s.level] ?? 0) + 1;
  return out;
}

async function foldedStore(path: string, id?: string): Promise<Record<number, number>> {
  const manager = await ContextManager.open({ path, strategy: strategy({ id }), membrane });
  const ids: string[] = [];
  for (let i = 0; i < 120; i++) {
    const row = manager.addMessage(i % 2 ? 'agent' : 'user', [t(`message ${i} ` + 'word '.repeat(8))], i === 40 ? { hide: true } : undefined);
    ids.push(row);
  }
  manager.presentRows(ids);
  await drain(manager);
  const result = counts(manager);
  await manager.close();
  return result;
}

describe('the strategy view filter the store was folded under', () => {
  it('reopened without the filter: throws the named error, nothing demoted; reopened with it, counts are unchanged', async () => {
    const path = freshPath();
    const folded = await foldedStore(path, 'dreams:v1');
    assert.ok((folded[1] ?? 0) > 2, 'precondition: the store folded');

    await assert.rejects(
      ContextManager.open({ path, strategy: strategy(), membrane }),
      (err: unknown) => err instanceof ViewFilterFoldError && err.recordedId === 'dreams:v1' && /dreams:v1/.test(err.message) && /Reopen/.test(err.message),
    );

    const again = await ContextManager.open({ path, strategy: strategy({ id: 'dreams:v1' }), membrane });
    assert.deepEqual(counts(again), folded, 'the refused open demoted and wrote nothing');
    await again.close();
  });

  it('reopened under a different id: throws', async () => {
    const path = freshPath();
    await foldedStore(path, 'dreams:v1');
    await assert.rejects(
      ContextManager.open({ path, strategy: strategy({ id: 'dreams:v2' }), membrane }),
      (err: unknown) => err instanceof ViewFilterFoldError && err.recordedId === 'dreams:v1',
    );
  });

  it('a filter without an id is recorded as "unnamed", and an open with it passes', async () => {
    const path = freshPath();
    const folded = await foldedStore(path);
    const again = await ContextManager.open({ path, strategy: strategy({}), membrane });
    assert.deepEqual(counts(again), folded);
    assert.deepEqual(again.getStore().getStateJson(MARKER), { filterId: 'unnamed' });
    await again.close();
  });

  it('a store folded under a filter before the marker existed gets it on first boot', async () => {
    const path = freshPath();
    await foldedStore(path, 'dreams:v1');
    const old = await ContextManager.open({ path, strategy: strategy({ id: 'dreams:v1' }), membrane });
    old.getStore().setStateJson(MARKER, null);
    await old.close();

    const reopened = await ContextManager.open({ path, strategy: strategy({ id: 'dreams:v1' }), membrane });
    assert.deepEqual(reopened.getStore().getStateJson(MARKER), { filterId: 'dreams:v1' });
    await reopened.close();
    await assert.rejects(ContextManager.open({ path, strategy: strategy(), membrane }), ViewFilterFoldError);
  });

  it('a store never folded under a filter writes no marker and opens without one', async () => {
    const path = freshPath();
    const plain = await ContextManager.open({ path, strategy: strategy(), membrane });
    plain.addMessage('user', [t('hello')]);
    assert.equal(plain.getStore().getStateJson(MARKER), null);
    await plain.close();
    const again = await ContextManager.open({ path, strategy: strategy(), membrane });
    await again.close();
  });
});
