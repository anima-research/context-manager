/**
 * Two seams a host storing dreams uses (connectome-host's dreams module):
 *
 *  1. `ContextStrategy.viewFilter` — a filter the STRATEGY declares, composed
 *     with the manager's `viewFilter` at the strategy-view choke point. A host
 *     builds the strategy but not the manager (agent-framework opens it with
 *     its own resident filter), so this is where it can keep a kind of row
 *     (dreams) out of the conversation: rejected rows never reach the
 *     summarizer or the compiled context, coverage holds, the store keeps them.
 *
 *  2. `dreamRecallRule` — appended to every L1 and merge instruction, so a
 *     memory says "I dreamt…" of whatever the material marks as a dream.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import { rmSync, existsSync } from 'node:fs';
import {
  ContextManager,
  AutobiographicalStrategy,
  PassthroughStrategy,
  DEFAULT_DREAM_RECALL_RULE,
  STRATEGY_VIEW_FILTER,
  dreamRecallRuleText,
} from '../src/index.js';
import type { ContentBlock } from '@animalabs/membrane';
import type { StoredMessage, ContextStrategy } from '../src/types/index.js';

/** Sets a strategy's own filter as a host does: through the ContextStrategy interface. */
function filtered<S extends ContextStrategy>(s: S, keep: (m: StoredMessage) => boolean): S {
  (s as ContextStrategy).viewFilter = keep;
  return s;
}

const BASE = './test-dream-memory';
let storeSeq = 0;
const freshPath = () => `${BASE}-${storeSeq++}`;
after(() => {
  for (let i = 0; i <= storeSeq; i++) {
    const p = `${BASE}-${i}`;
    if (existsSync(p)) rmSync(p, { recursive: true, force: true });
  }
});

const t = (s: string): ContentBlock => ({ type: 'text', text: s });
const DREAM = 'DREAM-SCENE';
const TUNED = 'TUNED-OUT';
const isDream = (m: StoredMessage) => m.metadata?.kind === 'dream';

interface ApiMessage { participant: string; content: ContentBlock[] }
const textOf = (messages: ApiMessage[]) =>
  messages.flatMap((m) => m.content).map((b) => (b as { text?: string }).text ?? '').join('\n');

function mockMembrane() {
  const calls: Array<{ messages: ApiMessage[] }> = [];
  return {
    calls,
    membrane: {
      complete: async (request: { messages: ApiMessage[] }) => {
        calls.push({ messages: request.messages });
        const inChars = textOf(request.messages).length;
        return {
          stopReason: 'end_turn',
          content: [{ type: 'text', text: `[mock memory ${inChars}] ` + 'x '.repeat(40) }],
          usage: { input_tokens: Math.ceil(inChars / 4), output_tokens: 25 },
        };
      },
    } as never,
  };
}

async function drain(manager: ContextManager): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (manager.isReady()) return;
    await manager.tick();
  }
  throw new Error('strategy never became ready');
}

function strategy(extra: Record<string, unknown> = {}) {
  return new AutobiographicalStrategy({
    compressionModel: 'test-compression-model',
    targetChunkTokens: 300,
    headWindowTokens: 0,
    recentWindowTokens: 0,
    hierarchical: true,
    mergeThreshold: 2,
    ...extra,
  });
}

const filler = (i: number) => `message ${i} ` + 'word '.repeat(8);

describe('ContextStrategy.viewFilter', () => {
  it('is announced by the STRATEGY_VIEW_FILTER export', () => {
    assert.equal(STRATEGY_VIEW_FILTER, true);
  });

  it('keeps rejected rows from the summarizer and the compiled context; the store keeps them', async () => {
    const path = freshPath();
    const { membrane, calls } = mockMembrane();
    const s = filtered(strategy(), (m) => !isDream(m));
    const manager = await ContextManager.open({ path, strategy: s, membrane });
    for (let i = 0; i < 120; i++) {
      if (i % 4 === 0) manager.addMessage('Dream', [t(`<dream source="seed">${DREAM} ${filler(i)}</dream>`)], { kind: 'dream', dream: { source: 'seed' } });
      else manager.addMessage(i % 2 ? 'agent' : 'user', [t(filler(i))]);
    }
    await drain(manager); // throws if coverage invariants trip
    assert.ok(calls.length > 0, 'compression ran');
    for (const call of calls) assert.ok(!textOf(call.messages).includes(DREAM), 'no summarizer payload carried a dream');
    const result = await manager.compile();
    assert.ok(!textOf(result.messages as ApiMessage[]).includes(DREAM), 'compiled context carries no dream');
    assert.equal(manager.getAllMessages().length, 120, 'the store keeps every row');
    assert.equal(manager.getAllMessages().filter(isDream).length, 30);
    manager.close();
  });

  it('composes with the manager viewFilter (both apply)', async () => {
    const path = freshPath();
    const s = filtered(new PassthroughStrategy(), (m) => !isDream(m));
    const manager = await ContextManager.open({ path, strategy: s, viewFilter: (m) => !m.metadata?.tuneOut });
    manager.addMessage('user', [t('hello')]);
    manager.addMessage('Dream', [t(DREAM)], { kind: 'dream' });
    manager.addMessage('bob', [t(TUNED)], { tuneOut: { epochId: 'e' } });
    manager.addMessage('agent', [t('hi')]);
    const text = textOf((await manager.compile()).messages as ApiMessage[]);
    assert.ok(text.includes('hello') && text.includes('hi'));
    assert.ok(!text.includes(DREAM), 'the strategy filter applies');
    assert.ok(!text.includes(TUNED), 'the manager filter still applies');
    manager.close();
  });

  it('is read live: set after open, it applies at the next compile', async () => {
    const path = freshPath();
    const s = new PassthroughStrategy();
    const manager = await ContextManager.open({ path, strategy: s });
    manager.addMessage('user', [t('hello')]);
    manager.addMessage('Dream', [t(DREAM)], { kind: 'dream' });
    assert.ok(textOf((await manager.compile()).messages as ApiMessage[]).includes(DREAM), 'no filter: the dream is sent');
    filtered(s, (m) => !isDream(m));
    assert.ok(!textOf((await manager.compile()).messages as ApiMessage[]).includes(DREAM), 'filter set: it is not');
    manager.close();
  });
});

describe('dreamRecallRule', () => {
  const instructionsOf = (calls: Array<{ messages: ApiMessage[] }>) =>
    calls.map((c) => {
      const last = c.messages[c.messages.length - 1]!;
      return last.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    });

  async function runWith(extra: Record<string, unknown>) {
    const path = freshPath();
    const { membrane, calls } = mockMembrane();
    const manager = await ContextManager.open({ path, strategy: strategy(extra), membrane });
    for (let i = 0; i < 160; i++) manager.addMessage(i % 2 ? 'agent' : 'user', [t(filler(i))]);
    await drain(manager);
    manager.close();
    return instructionsOf(calls);
  }

  it('resolves its text: true → built-in, string → trimmed, otherwise none', () => {
    assert.equal(dreamRecallRuleText(true), DEFAULT_DREAM_RECALL_RULE);
    assert.equal(dreamRecallRuleText('  custom  '), 'custom');
    assert.equal(dreamRecallRuleText('   '), undefined);
    assert.equal(dreamRecallRuleText(false), undefined);
    assert.equal(dreamRecallRuleText(undefined), undefined);
    assert.match(DEFAULT_DREAM_RECALL_RULE, /I dreamt that/);
    // English by default: another language is the host's own text.
    assert.ok(!/[\u0400-\u04FF]/.test(DEFAULT_DREAM_RECALL_RULE), 'no Cyrillic in the built-in rule');
    // A dream kept in the conversation starts with a label: the rule names it.
    assert.ok(DEFAULT_DREAM_RECALL_RULE.includes('"[dream]"'));
    assert.ok(DEFAULT_DREAM_RECALL_RULE.includes('"[dream · DD.MM]"'));
    // A dream told through a tool's arguments has no <dream> tag around it
    // (connectome-host's dreams--record): the rule names those tools' text too.
    assert.match(DEFAULT_DREAM_RECALL_RULE, /dreams--record/);
    assert.match(DEFAULT_DREAM_RECALL_RULE, /dreams--dream/);
    assert.match(DEFAULT_DREAM_RECALL_RULE, /even with no label or tag/);
    // "I dreamt that…" is for the agent's own; another's is retold as theirs.
    assert.match(DEFAULT_DREAM_RECALL_RULE, /Your own dreams are/);
    assert.match(DEFAULT_DREAM_RECALL_RULE, /another participant tells is their account.*third person.*said they dreamt that/);
  });

  it('unset: no request carries it (unchanged behavior)', async () => {
    const instructions = await runWith({});
    assert.ok(instructions.length > 0);
    for (const text of instructions) assert.ok(!text.includes('Dreams:'), 'no dream rule');
  });

  it('true: every L1 and merge instruction ends with the built-in rule, after the identity reminder', async () => {
    const instructions = await runWith({ dreamRecallRule: true, identityReminder: 'IDENTITY-REMINDER' });
    assert.ok(instructions.some((text) => text.includes('memories above') || text.includes('slices of recent experience')), 'a merge ran');
    for (const text of instructions) {
      assert.ok(text.endsWith(`IDENTITY-REMINDER\n\n${DEFAULT_DREAM_RECALL_RULE}`), 'rule follows the reminder at the end');
    }
  });

  it('a mixed chunk (events and labelled dreams) goes to the summariser with the rule after it', async () => {
    // Dreams kept in the conversation, as a host's history placement keeps
    // them: rows of their own, labelled at the start of their text.
    const path = freshPath();
    const { membrane, calls } = mockMembrane();
    const manager = await ContextManager.open({ path, strategy: strategy({ dreamRecallRule: true }), membrane });
    for (let i = 0; i < 120; i++) {
      if (i === 3) manager.addMessage('system_context:dreams', [t('[dream] I dream the release slips a third time. ' + filler(i))]);
      else if (i === 7) manager.addMessage('system_context:dreams', [t('[dream · 08.12] I dream the stage is frozen again. ' + filler(i))]);
      else manager.addMessage(i % 2 ? 'agent' : 'user', [t(filler(i))]);
    }
    await drain(manager);
    manager.close();
    const mixed = calls.find((c) => {
      const text = textOf(c.messages);
      return text.includes('[dream] I dream the release') && text.includes('message 4 ');
    });
    assert.ok(mixed, 'a request summarised the chunk with the dreams and the events around them');
    const instruction = instructionsOf([mixed])[0]!;
    assert.ok(instruction.endsWith(DEFAULT_DREAM_RECALL_RULE), 'its instruction ends with the dream rule');
    const material = textOf(mixed.messages.slice(0, -1));
    assert.ok(material.includes('[dream · 08.12] I dream the stage'), 'the dated label reaches the summariser with the dream');
  });

  it('a string: that text is appended instead', async () => {
    const instructions = await runWith({ dreamRecallRule: 'Retell each dream as «I dreamt…».' });
    for (const text of instructions) assert.ok(text.endsWith('\n\nRetell each dream as «I dreamt…».'));
  });
});
