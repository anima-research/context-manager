/**
 * overBudgetElideOldest: a plan still over the hard budget with nothing left
 * to fold leaves out the oldest middle messages until it fits, keeping the
 * head and the recent window, instead of refusing the compile.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager, OverBudgetError } from '../src/index.js';

const BUDGET = { maxTokens: 3_000, reserveForResponse: 0 };
const textOf = (m: { content: ContentBlock[] }): string => m.content.map((b) => (b as { text?: string }).text ?? '').join('');

async function compile(overBudgetElideOldest: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'cm-elide-'));
  // No summaries exist, so nothing folds: the middle is all raw.
  const strategy = new AutobiographicalStrategy({
    adaptiveResolution: true, overBudgetGraceRatio: 0, headWindowTokens: 300, recentWindowTokens: 600, overBudgetElideOldest,
  });
  const manager = await ContextManager.open({ path: join(dir, 'store'), strategy });
  try {
    for (let n = 0; n < 40; n++) {
      manager.addMessage(n % 2 ? 'a' : 'u', [{ type: 'text', text: `m${n} ` + 'word '.repeat(150) }]);
    }
    return (await manager.compile(BUDGET)).messages.map(textOf);
  } finally {
    manager.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('overBudgetElideOldest', () => {
  it('is off by default: the plan over the budget refuses the compile', async () => {
    await assert.rejects(compile(false), (err: unknown) => err instanceof OverBudgetError && /Adaptive plan check/.test(err.message));
  });

  it('leaves out the oldest middle messages until the plan fits, keeping the head and the newest', async () => {
    const texts = await compile(true);
    const ids = texts.map((t) => Number(/^m(\d+) /.exec(t)?.[1]));
    assert.equal(ids[0], 0, 'the head stays');
    assert.equal(ids.at(-1), 39, 'the newest stays');
    const gaps = ids.slice(1).filter((id, k) => id !== ids[k] + 1);
    assert.equal(gaps.length, 1, `one run is left out, the oldest after the head: ${ids.join(',')}`);
  });
});
