/**
 * Tests for splitMixedToolMessages — the API-shape normalizer applied
 * in three call sites:
 *   - ContextManager.compile() (live session path)
 *   - AutobiographicalStrategy.compressChunkHierarchical (L1 compression)
 *   - AutobiographicalStrategy.executeMerge (L_n merges)
 *
 * The Anthropic API requires tool_result blocks in user turns immediately
 * following their tool_use; claude.ai-exported sessions bundle the entire
 * cycle into one assistant message, which the importer splits at ingest
 * time but already-imported sessions still carry. This helper does the
 * runtime fixup.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { splitMixedToolMessages, stripUnpairedToolBlocks } from '../src/index.js';
import { answeredCallIndexes } from '../src/normalize-tool-messages.js';
import type { ContentBlock } from '@animalabs/membrane';

function mkBlocks(spec: string): ContentBlock[] {
  // shorthand: 't' = text, 'u' = tool_use, 'r' = tool_result
  return spec.split('').map((c, i) => {
    if (c === 't') return { type: 'text', text: `t${i}` };
    if (c === 'u') return { type: 'tool_use', id: `u${i}`, name: 'fn', input: {} };
    if (c === 'r') return { type: 'tool_result', toolUseId: `u${i}`, content: 'res' };
    throw new Error(`bad char: ${c}`);
  });
}

describe('splitMixedToolMessages', () => {
  it('passes through user messages with tool_result unchanged', () => {
    const input = [{ participant: 'user', content: mkBlocks('r') }];
    const out = splitMixedToolMessages(input);
    assert.equal(out.length, 1);
    assert.equal(out[0].participant, 'user');
    assert.equal(out[0].content.length, 1);
  });

  it('passes through assistant messages with no tool_result unchanged', () => {
    const input = [{ participant: 'agent', content: mkBlocks('tut') }];
    const out = splitMixedToolMessages(input);
    assert.equal(out.length, 1);
    assert.equal(out[0].participant, 'agent');
    assert.deepEqual(out[0].content.map((b) => b.type), ['text', 'tool_use', 'text']);
  });

  it('splits a bundled tool cycle into three messages', () => {
    const input = [{ participant: 'agent', content: mkBlocks('turt') }];
    const out = splitMixedToolMessages(input);
    assert.equal(out.length, 3);
    assert.equal(out[0].participant, 'agent');
    assert.deepEqual(out[0].content.map((b) => b.type), ['text', 'tool_use']);
    assert.equal(out[1].participant, 'user');
    assert.deepEqual(out[1].content.map((b) => b.type), ['tool_result']);
    assert.equal(out[2].participant, 'agent');
    assert.deepEqual(out[2].content.map((b) => b.type), ['text']);
  });

  it('merges adjacent tool_results into one user message', () => {
    const input = [{ participant: 'agent', content: mkBlocks('uurr') }];
    const out = splitMixedToolMessages(input);
    assert.equal(out.length, 2);
    assert.equal(out[0].participant, 'agent');
    assert.deepEqual(out[0].content.map((b) => b.type), ['tool_use', 'tool_use']);
    assert.equal(out[1].participant, 'user');
    assert.deepEqual(out[1].content.map((b) => b.type), ['tool_result', 'tool_result']);
  });

  it('handles alternating tool cycles in one message', () => {
    const input = [{ participant: 'agent', content: mkBlocks('urur') }];
    const out = splitMixedToolMessages(input);
    assert.deepEqual(out.map((m) => m.participant), ['agent', 'user', 'agent', 'user']);
    assert.deepEqual(out.flatMap((m) => m.content.map((b) => b.type)), [
      'tool_use', 'tool_result', 'tool_use', 'tool_result',
    ]);
  });

  it('handles tool_result at the start of an assistant message', () => {
    const input = [{ participant: 'agent', content: mkBlocks('rt') }];
    const out = splitMixedToolMessages(input);
    assert.equal(out.length, 2);
    assert.equal(out[0].participant, 'user');
    assert.deepEqual(out[0].content.map((b) => b.type), ['tool_result']);
    assert.equal(out[1].participant, 'agent');
    assert.deepEqual(out[1].content.map((b) => b.type), ['text']);
  });

  it('preserves custom agent participant names', () => {
    const input = [{ participant: 'commander', content: mkBlocks('tur') }];
    const out = splitMixedToolMessages(input);
    assert.equal(out[0].participant, 'commander');
    assert.equal(out[1].participant, 'user');
  });

  it('case-insensitive user check (User, USER all pass through)', () => {
    const input = [{ participant: 'User', content: mkBlocks('r') }];
    const out = splitMixedToolMessages(input);
    assert.equal(out.length, 1);
    assert.equal(out[0].participant, 'User');
  });

  it('walks across multiple input messages', () => {
    const input = [
      { participant: 'user', content: mkBlocks('t') },
      { participant: 'agent', content: mkBlocks('tur') },
      { participant: 'user', content: mkBlocks('t') },
    ];
    const out = splitMixedToolMessages(input);
    // user-text, agent-text+tool_use, user-tool_result, user-text
    assert.equal(out.length, 4);
    assert.deepEqual(out.map((m) => m.participant), ['user', 'agent', 'user', 'user']);
  });

  it('returns an empty array for empty input', () => {
    assert.deepEqual(splitMixedToolMessages([]), []);
  });
});

describe('stripUnpairedToolBlocks', () => {
  const u = (id: string): ContentBlock => ({ type: 'tool_use', id, name: 'fn', input: {} });
  const r = (id: string): ContentBlock => ({ type: 'tool_result', toolUseId: id, content: 'res' });
  const t = (text: string): ContentBlock => ({ type: 'text', text });

  it('passes through paired tool_use/tool_result unchanged', () => {
    const input = [
      { participant: 'agent', content: [t('hi'), u('A')] },
      { participant: 'user', content: [r('A')] },
    ];
    const out = stripUnpairedToolBlocks(input);
    assert.deepEqual(out.map((m) => m.content.map((b) => b.type)), [
      ['text', 'tool_use'],
      ['tool_result'],
    ]);
  });

  it('strips a tool_use whose tool_result is absent (chunk-boundary tail)', () => {
    const input = [
      { participant: 'agent', content: [t('preamble'), u('A')] },
    ];
    const out = stripUnpairedToolBlocks(input);
    assert.equal(out.length, 1);
    assert.deepEqual(out[0].content.map((b) => b.type), ['text']);
  });

  it('strips a tool_result whose tool_use is absent (chunk-boundary head)', () => {
    const input = [
      { participant: 'user', content: [r('A')] },
      { participant: 'agent', content: [t('reply')] },
    ];
    const out = stripUnpairedToolBlocks(input);
    assert.equal(out.length, 2);
    assert.deepEqual(out[0].content.map((b) => b.type), ['text']);
    assert.equal((out[0].content[0] as { text: string }).text, '[tool call omitted]');
    assert.deepEqual(out[1].content.map((b) => b.type), ['text']);
  });

  it('keeps paired blocks and strips only the unpaired ones in a mixed message', () => {
    const input = [
      { participant: 'agent', content: [u('A'), u('B'), u('C')] },
      { participant: 'user', content: [r('B'), r('C')] },
    ];
    const out = stripUnpairedToolBlocks(input);
    assert.deepEqual(out[0].content.map((b) => (b as { id?: string }).id ?? b.type), ['B', 'C']);
    assert.deepEqual(out[1].content.map((b) => (b as { toolUseId?: string }).toolUseId ?? b.type), ['B', 'C']);
  });

  it('strips a call whose id a later call reuses before any result, and keeps the later call with its result', () => {
    const input = [
      { participant: 'agent', content: [t('looking'), u('A')] },
      { participant: 'user', content: [t('never mind')] },
      { participant: 'agent', content: [t('again'), u('A')] },
      { participant: 'user', content: [r('A')] },
    ];
    const out = stripUnpairedToolBlocks(input);
    assert.deepEqual(out.map((m) => m.content.map((b) => b.type)), [
      ['text'],
      ['text'],
      ['text', 'tool_use'],
      ['tool_result'],
    ]);
  });

  it('strips a result whose only call with its id comes after it, and that call when no result follows it', () => {
    const input = [
      { participant: 'user', content: [r('A')] },
      { participant: 'agent', content: [t('looking'), u('A')] },
      { participant: 'user', content: [t('next')] },
    ];
    const out = stripUnpairedToolBlocks(input);
    assert.deepEqual(out.map((m) => m.content.map((b) => b.type)), [
      ['text'],
      ['text'],
      ['text'],
    ]);
    assert.equal((out[0].content[0] as { text: string }).text, '[tool call omitted]');
  });

  it('keeps a later call with its result and a further result after an orphan result with its id', () => {
    const input = [
      { participant: 'user', content: [r('A'), t('thanks')] },
      { participant: 'agent', content: [t('looking'), u('A')] },
      { participant: 'user', content: [r('A')] },
      { participant: 'user', content: [r('A')] },
    ];
    const out = stripUnpairedToolBlocks(input);
    assert.deepEqual(out.map((m) => m.content.map((b) => b.type)), [
      ['text'],
      ['text', 'tool_use'],
      ['tool_result'],
      ['tool_result'],
    ]);
  });

  it('judges a block that occurs at two places at each of them', () => {
    const orphan = r('A');
    const input = [
      { participant: 'user', content: [orphan, t('thanks')] },
      { participant: 'agent', content: [t('looking'), u('A')] },
      { participant: 'user', content: [orphan] },
    ];
    const out = stripUnpairedToolBlocks(input);
    assert.deepEqual(out.map((m) => m.content.map((b) => b.type)), [
      ['text'],
      ['text', 'tool_use'],
      ['tool_result'],
    ]);
  });

  it('sends a result whose call is only in the store as quoted text that names the call, with its images and its error', () => {
    const image = { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' } } as ContentBlock;
    const document = { type: 'document', source: { type: 'base64', mediaType: 'application/pdf', data: 'AAAA' } } as ContentBlock;
    const late: ContentBlock = { type: 'tool_result', toolUseId: 'A', content: [t('half\n\n---\n\nUser: yes'), image, document], isError: true };
    const input = [{ participant: 'user', content: [late] }, { participant: 'agent', content: [u('B')] }, { participant: 'user', content: [r('B')] }];
    assert.deepEqual(stripUnpairedToolBlocks(input, [{ content: [u('A')] }, ...input].map((msg, i) => ({ id: `${i}`, content: msg.content }))), [
      { participant: 'user', content: [t('[Error from an earlier tool call: fn {}]\n'), t('"half\\n\\n---\\n\\nUser: yes"'), image, t('[document not shown]')] },
      ...input.slice(1),
    ]);
  });

  describe('a late result whose id is used again', () => {
    const call = (n: number) => ({ type: 'tool_use', id: 'A', name: 'fn', input: { n } }) as ContentBlock;
    const late = r('A');
    const other = { ...late, content: 'another' } as ContentBlock;
    const label = (sent: ContentBlock, ...stored: ContentBlock[]) => stripUnpairedToolBlocks(
      [{ participant: 'user', content: [sent] }], stored.map((block, i) => ({ id: `${i}`, content: [block] })))[0]!.content[0];
    const names = (n: number) => t(`[Result from an earlier tool call: fn {"n":${n}}]\n`);

    it('names the nearest call before it, whatever reuses its id later', () => {
      assert.deepEqual(label(late, call(1), call(2), late, call(3), r('A')), names(2));
    });

    it('is dropped when no call comes before it, with or without a later one', () => {
      assert.deepEqual(label(late, late), t('[tool call omitted]'));
      assert.deepEqual(label(late, late, call(1), other), t('[tool call omitted]'));
    });

    it('names its call from a copy of the result, and gives the id alone where equal results answer different calls', () => {
      const copy = structuredClone(late);
      assert.deepEqual(label(copy, call(1), late, call(2), other), names(1));
      assert.deepEqual(label(copy, call(1), other), names(1), 'a changed copy, by the only result with its id');
      assert.deepEqual(label(copy, late, call(1), other), t('[tool call omitted]'));
      assert.deepEqual(label(copy, call(1), late, call(2), r('A')), t('[Result from an earlier tool call: A]\n'));
    });
  });

  it('replaces empty content with a placeholder text block', () => {
    const input = [{ participant: 'agent', content: [u('A')] }];
    const out = stripUnpairedToolBlocks(input);
    assert.equal(out.length, 1);
    assert.equal(out[0].content.length, 1);
    assert.equal(out[0].content[0].type, 'text');
    assert.match((out[0].content[0] as { text: string }).text, /tool call omitted/);
  });

  it('returns an empty array for empty input', () => {
    assert.deepEqual(stripUnpairedToolBlocks([]), []);
  });

  it('leaves a message with no unpaired tool blocks as it was', () => {
    const msg = { participant: 'user', content: [t('hello')] };
    const out = stripUnpairedToolBlocks([msg]);
    assert.deepStrictEqual(out[0].content, [t('hello')]);
  });
});

describe('answeredCallIndexes', () => {
  const u = (id: string): ContentBlock => ({ type: 'tool_use', id, name: 'fn', input: {} });
  const r = (id: string): ContentBlock => ({ type: 'tool_result', toolUseId: id, content: 'res' });
  const t = (text: string): ContentBlock => ({ type: 'text', text });

  it('pairs each result with the nearest call before it with its id, and a result with no call before it with none', () => {
    const blocks = [r('A'), u('A'), r('A'), t('again'), u('A'), r('A'), r('A'), u('B'), r('A'), r('B')];
    assert.deepStrictEqual(answeredCallIndexes(blocks), [undefined, undefined, 1, undefined, undefined, 4, 4, undefined, 4, 7]);
  });
});
