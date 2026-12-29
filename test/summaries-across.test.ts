import { describe, it } from 'node:test';
import assert from 'node:assert';
import { AutobiographicalStrategy } from '../src/index.js';
import type { ContentBlock } from '@animalabs/membrane';

interface Row { id: string; content: ContentBlock[] }
interface Summary { id: string; level: number; sourceLevel: number; sourceIds: string[]; [key: string]: unknown }

/** The select's question put to a list of summaries as they are, with no store. */
class Across extends AutobiographicalStrategy {
  expanded = 0;
  constructor(rows: readonly Summary[]) {
    super();
    this.summaries = rows as never;
    (this as unknown as { acrossMode: string }).acrossMode = 'leave';
  }
  protected override expandSummaryToLeafMessageIds(...args: Parameters<AutobiographicalStrategy['expandSummaryToLeafMessageIds']>): void {
    this.expanded++;
    super.expandSummaryToLeafMessageIds(...args);
  }
  ask(messages: readonly Row[], sent: (i: number) => boolean, kept: (i: number) => boolean): string[] {
    return [...this.summariesAcross(messages as never, sent, kept)].sort();
  }
}

/** What the rule says, worked out from every summary's own messages. */
function byDefinition(
  rows: readonly Summary[], messages: readonly Row[], partners: ReadonlyMap<number, readonly number[]>,
  sent: (i: number) => boolean, kept: (i: number) => boolean,
): string[] {
  const byId = new Map(rows.map((s) => [s.id, s]));
  const at = new Map(messages.map((m, i) => [m.id, i]));
  const leaves = (s: Summary): number[] => s.sourceLevel === 0
    ? s.sourceIds.flatMap((id) => at.get(id) ?? [])
    : s.sourceIds.flatMap((id) => { const child = byId.get(id); return child ? leaves(child) : []; });
  const over = new Map(rows.map((s) => [s.id, new Set(leaves(s))]));
  const out = new Set(rows.filter((s) => [...over.get(s.id)!].some(sent)).map((s) => s.id));
  for (let grew = true; grew;) {
    grew = false;
    for (const id of [...out]) {
      if (byId.get(id)!.level !== 1) continue;
      for (const p of over.get(id)!) {
        for (const q of sent(p) ? [] : partners.get(p) ?? []) {
          if (sent(q) || kept(q)) continue;
          for (const s of rows) if (!out.has(s.id) && over.get(s.id)!.has(q)) { out.add(s.id); grew = true; }
        }
      }
    }
  }
  return [...out].sort();
}

function random(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >>> 8) % n;
  };
}

/** A history with one or two calls a message, answered up to 40 messages later in one message or two, L1s over most of it (some twice, some naming a message that is gone), and merges above. */
function history(seed: number, count: number) {
  const pick = random(seed);
  const messages: Row[] = Array.from({ length: count }, (_, i) => ({ id: `m${i}`, content: [{ type: 'text', text: `line ${i}` }] }));
  const partners = new Map<number, number[]>();
  const link = (a: number, b: number): void => { partners.set(a, [...partners.get(a) ?? [], b]); };
  for (let n = 0; n < count / 10; n++) {
    const call = pick(count - 41);
    const results = Array.from({ length: 1 + pick(2) }, () => call + 1 + pick(40));
    if (new Set(results).size < results.length || [call, ...results].some((i) => partners.has(i))) continue;
    messages[call]!.content = results.map((_, k) => ({ type: 'tool_use', id: `t${n}.${k}`, name: 'look', input: {} })) as ContentBlock[];
    results.forEach((result, k) => {
      messages[result]!.content = [{ type: 'tool_result', toolUseId: `t${n}.${k}`, content: 'seen' }] as ContentBlock[];
      link(call, result);
      link(result, call);
    });
  }
  const rows: Summary[] = [];
  let level: Summary[] = [];
  const add = (to: Summary[], at: number, sourceIds: string[]): void => {
    const s: Summary = {
      id: `L${at}-${rows.length}`, level: at, sourceLevel: at - 1, sourceIds, content: 'recalled', tokens: 5, created: 0,
      sourceRange: { first: sourceIds[0], last: sourceIds[sourceIds.length - 1] },
    };
    rows.push(s);
    to.push(s);
  };
  for (let i = 0; i < count;) {
    const size = 2 + pick(7);
    const ids = messages.slice(i, i + size).map((m) => m.id);
    if (pick(12) === 0) ids.push(`gone${i}`);
    if (pick(8) !== 0) add(level, 1, ids);
    if (pick(15) === 0) add(level, 1, ids.slice(0, 2));
    i += size;
  }
  for (let at = 2; level.length > 3; at++) {
    const next: Summary[] = [];
    for (let i = 0; i < level.length;) {
      const size = 2 + pick(4);
      if (pick(6) !== 0) add(next, at, level.slice(i, i + size).map((s) => s.id));
      i += size;
    }
    level = next;
  }
  return { messages, partners, rows, pick };
}

describe('the summaries that cross into a window', () => {
  it('are those whose messages say so, in 300 random histories', () => {
    let crossed = 0;
    let byPartner = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const { messages, partners, rows, pick } = history(seed, 120 + seed);
      const head = pick(20);
      const tail = messages.length - pick(30);
      const sent = (i: number): boolean => i < head || i >= tail;
      const pins = new Set(Array.from({ length: pick(10) }, () => pick(messages.length)));
      const kept = (i: number): boolean => pins.has(i);
      const expected = byDefinition(rows, messages, partners, sent, kept);
      assert.deepStrictEqual(new Across(rows).ask(messages, sent, kept), expected, `seed ${seed}`);
      if (expected.length > 0) crossed++;
      if (expected.length > byDefinition(rows, messages, new Map(), sent, kept).length) byPartner++;
    }
    assert.ok(crossed > 200, `only ${crossed} histories had a summary across a window`);
    assert.ok(byPartner > 50, `only ${byPartner} left one out for a call's or result's partner`);
  });

  it('are found without expanding the rest of the history', () => {
    const { messages, rows } = history(7, 5000);
    const strategy = new Across(rows);
    const across = strategy.ask(messages, (i) => i < 12, () => false);
    const l1s = across.filter((id) => id.startsWith('L1-')).length;
    assert.ok(l1s > 0 && rows.length > 500);
    assert.ok(strategy.expanded <= l1s, `expanded ${strategy.expanded} summaries to find ${across.length} of ${rows.length}`);
  });

  it('are found in a few passes over the summaries when each one leads to the next', () => {
    const count = 400;
    const messages: Row[] = [];
    const rows: Summary[] = [];
    let reads = 0;
    // Each L1 holds the result of a call the one before it made.
    for (let n = 0; n < count; n++) {
      const at = messages.length;
      messages.push(
        { id: `m${at}`, content: [{ type: 'tool_result', toolUseId: `t${n - 1}`, content: 'seen' }] as ContentBlock[] },
        { id: `m${at + 1}`, content: [{ type: 'tool_use', id: `t${n}`, name: 'look', input: {} }] as ContentBlock[] },
      );
      const ids = [`m${at}`, `m${at + 1}`];
      rows.push({
        id: `L1-${n}`, level: 1, sourceLevel: 0, content: 'recalled', tokens: 5, created: 0, sourceRange: { first: ids[0], last: ids[1] },
        get sourceIds() { reads++; return ids; },
      });
    }
    const strategy = new Across(rows);
    reads = 0;
    assert.strictEqual(strategy.ask(messages, (i) => i === 0, () => false).length, count, 'premise: the first leads to all the others');
    assert.ok(reads <= 5 * count, `read the sources of ${count} summaries ${reads} times`);
  });

  it('goes by the place of the last message with an id, as the rest of the select does', () => {
    const messages: Row[] = [
      { id: 'h', content: [{ type: 'text', text: 'first' }] },
      { id: 'x', content: [{ type: 'tool_use', id: 't', name: 'look', input: {} }] as ContentBlock[] },
      { id: 'r', content: [{ type: 'tool_result', toolUseId: 't', content: 'seen' }] as ContentBlock[] },
      { id: 'x', content: [{ type: 'text', text: 'the id again' }] },
    ];
    const l1 = (id: string, sourceIds: string[]): Summary => ({ id, level: 1, sourceLevel: 0, sourceIds, content: 'recalled', tokens: 5, created: 0, sourceRange: { first: sourceIds[0], last: sourceIds.at(-1) } });
    assert.deepStrictEqual(new Across([l1('A', ['h', 'r']), l1('B', ['x'])]).ask(messages, (i) => i === 0, () => false), ['A']);
  });
});
