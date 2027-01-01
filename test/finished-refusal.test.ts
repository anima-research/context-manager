import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import type { AutobiographicalOptions } from '../src/types/index.js';
import { FOLDING_MODES } from './_harness/folding-modes.js';

const root = mkdtempSync(join(tmpdir(), 'finished-refusal-'));
after(() => rmSync(root, { recursive: true, force: true }));
let stores = 0;

type Message = [participant: string, content: ContentBlock[]];
const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const call = (id: string): ContentBlock => ({ type: 'tool_use', id, name: 'look', input: { at: id } });

const BUDGET = { maxTokens: 100_000, reserveForResponse: 0 };
async function open(options: AutobiographicalOptions, messages: Message[]) {
  const strategy = new AutobiographicalStrategy({ headWindowTokens: 0, compressionModel: 'mock', ...options });
  const manager = await ContextManager.open({ path: join(root, `store-${stores++}`), strategy });
  for (const [participant, content] of messages) manager.addMessage(participant, content);
  return { strategy, manager };
}

describe('a refused compile leaves the presentation a submission binds to', () => {
  it('kv-unified: a submission begun after a refusal for the stub of an unanswered call is the last request sent', async () => {
    const [, options] = FOLDING_MODES.find(([mode]) => mode === 'kv-unified')!;
    const { manager, strategy } = await open(options, [['User', [text('hi')]]]);
    await manager.compile(BUDGET);
    manager.addMessage('Claude', [call('a')]);
    manager.addMessage('User', [text('go')]);
    let refused = '';
    for (let requestLimitTokens = 20; !/^The tool-result stubs/.test(refused) && requestLimitTokens < 200; requestLimitTokens++) {
      await manager.compile(BUDGET, undefined, { requestOverhead: {}, requestLimitTokens }).catch((error: Error) => { refused = error.message; });
    }
    assert.match(refused, /^The tool-result stubs/);
    strategy.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire', layoutHash: 'layout' });
    strategy.reportKvUnifiedAccepted({ submissionId: 's1' });
    const { kvUnifiedReceipts } = strategy as unknown as { kvUnifiedReceipts: { leaves: ReadonlyMap<string, unknown> } };
    assert.equal(kvUnifiedReceipts.leaves.size, 1, 'the one message that was sent');
    manager.close();
  });
});
