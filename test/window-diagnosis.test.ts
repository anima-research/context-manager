/** With KVU_SUBTREE_DIAG set, a line per request says whether the recent window begins inside a text stored in parts, and whether that place has moved. */
import { it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';

const STORE = './test-window-diagnosis';
const cleanup = () => { if (existsSync(STORE)) rmSync(STORE, { recursive: true, force: true }); };
before(() => { cleanup(); process.env.KVU_SUBTREE_DIAG = '1'; });
after(() => { cleanup(); delete process.env.KVU_SUBTREE_DIAG; });

it('a long text leaves the recent window part by part, and each step is told once', async (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  const strategy = new AutobiographicalStrategy({ adaptiveResolution: true, targetChunkTokens: 100, headWindowTokens: 0, recentWindowTokens: 600 });
  const manager = await ContextManager.open({ path: STORE, strategy });
  const add = (participant: string, text: string) => manager.addMessage(participant, [{ type: 'text', text }]);
  add('user', 'before');
  add('user', Array.from({ length: 16 }, (_, i) => `${`Paragraph ${i} `.padEnd(98, 'of a long text ')}\n\n`).join(''));
  const parts = manager.getAllMessages().filter((m) => m.bodyGroupId).length;
  assert.ok(parts >= 3, `premise: the text is stored in parts (${parts})`);

  const letters: Record<string, string> = {
    'no, moved: first request': 'f', 'no, moved: no': '.', 'yes, moved: yes': 'P', 'yes, moved: no': 'p', 'no, moved: yes': 'E',
  };
  let told = '';
  for (let k = 0; k < 40; k++) {
    add(k % 2 ? 'user' : 'assistant', `Message ${k} `.padEnd(120, 'of a few words '));
    lines.length = 0;
    await manager.compile({ maxTokens: 100_000, reserveForResponse: 0 });
    const live = lines.filter((l) => l.startsWith('[kvu-window]') && l.includes(' live '));
    assert.equal(live.length, 1, 'one line a request');
    told += letters[live[0]!.split('text in parts: ')[1]!] ?? `<${live[0]}>`;
  }
  manager.close();
  t.diagnostic(`told: ${told}`);
  // Whole in the window; then a part leaves and the place stays for a while, for every part but the last; then the last one leaves.
  assert.match(told, new RegExp(`^f\\.+(Pp+){${parts - 1}}E\\.+$`));
});
