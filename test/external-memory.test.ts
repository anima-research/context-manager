/**
 * external-memory: installing or editing a memory whose text was written
 * outside the strategy's own compression calls.
 *
 * The tree's shape stays the strategy's. An import is accepted only for work
 * the strategy would do itself now, and its text enters where a provider's
 * answer would, so the summary is written as a native one is. An edit keeps
 * lineage, and leaves the summaries merged over the old text alone. Neither
 * adds anything a compile renders besides the text.
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format } from 'node:util';
import { JsStore } from '@animalabs/chronicle';

import { ContextManager, AutobiographicalStrategy } from '../src/index.js';
import type { MemoryWorkItem, SummaryEntry } from '../src/types/index.js';
import { planSummaryEdit } from '../src/summary-edit.js';
import { main } from '../scripts/external-memory-main.js';
import { residentStrategyOptions } from '../scripts/resident-settings.js';

const dir = mkdtempSync(join(tmpdir(), 'external-memory-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const NS = 'agents/Ada';
const MODEL = 'same-model';
const RECIPE = join(dir, 'recipe.json');
// The resident's settings, which the store doesn't hold: the tool reads them from its recipe.
const RECIPE_STRATEGY = {
  mergeThreshold: 3, headWindowTokens: 0, recentWindowTokens: 0, compressionRefusalCurveFallbacks: 0, l1HoldbackChunks: 0,
};
writeFileSync(RECIPE, JSON.stringify({ agent: { strategy: RECIPE_STRATEGY } }));
const SETTINGS = ['--model', MODEL, '--participant', 'Ada', '--recipe', RECIPE];

/** The resident: the options its recipe gives, and small chunks, each compressed as it closes. */
const RESIDENT = {
  ...residentStrategyOptions(RECIPE_STRATEGY, MODEL, 'Ada'),
  targetChunkTokens: 100, quarantineAlarmIntervalMs: 0, mergeAttemptLimit: 1,
};

type Answer = (request: { messages: Array<{ content: Array<{ type: string; text?: string }> }> }) => unknown;
const said = (request: Parameters<Answer>[0]): string =>
  request.messages.flatMap((m) => m.content).map((b) => b.text ?? '').join('\n');
let minted = 0;
/** An L1 or merge answer that carries reasoning, so its summary stores verbatim response blocks. */
const answers: Answer = () => ({
  stopReason: 'end_turn',
  content: [
    { type: 'thinking', thinking: 'thinking it over', signature: 'sig' },
    { type: 'text', text: `native memory ${minted++}` },
  ],
  usage: { inputTokens: 100, outputTokens: 30 },
});
const refuses: Answer = () => ({ stopReason: 'refusal', content: [], usage: { inputTokens: 100, outputTokens: 0 } });
const membraneOf = (answer: Answer) => ({ complete: async (request: never) => answer(request) }) as never;

let stores = 0;
/** A resident's store: `messages` rows chunked and compressed, each chunk answered by `answer`, with no merge yet. */
async function residentStore(answer: Answer = answers, messages = 40): Promise<string> {
  const path = join(dir, `store-${stores++}`);
  const strategy = new AutobiographicalStrategy({ ...RESIDENT, mergeThreshold: 99 } as never);
  const manager = await ContextManager.open({ path, namespace: NS, strategy, membrane: membraneOf(answer) });
  for (let i = 0; i < messages; i++) {
    manager.addMessage(i % 2 ? 'Ada' : 'User', [{ type: 'text', text: `raw-${i} ${i === 0 ? 'POISON ' : ''}${'substantive '.repeat(12)}` }]);
  }
  await manager.compile();
  for (let i = 0; i < 12; i++) await manager.tick();
  manager.close();
  return path;
}

/** The resident, run on the store. */
async function asResident<T>(path: string, answer: Answer, body: (manager: ContextManager, strategy: AutobiographicalStrategy) => Promise<T>): Promise<T> {
  const strategy = new AutobiographicalStrategy(RESIDENT as never);
  const manager = await ContextManager.open({ path, namespace: NS, strategy, membrane: membraneOf(answer) });
  try {
    return await body(manager, strategy);
  } finally {
    manager.close();
  }
}

const STATES = ['summaries', 'chunks', 'mergeQueue', 'merge-quarantine'] as const;
function read<T>(path: string, body: (store: JsStore) => T): T {
  const store = JsStore.open({ path });
  try { return body(store); } finally { store.close(); }
}
const summariesOf = (path: string): SummaryEntry[] => read(path, (store) => store.getStateJson(`${NS}/autobio:summaries`) as SummaryEntry[]);
/**
 * The memory the store holds: its summaries, chunk records, merge queue and merge quarantine, the item count of every
 * strategy state, and the store's sequence, which any write to any state moves.
 */
const memory = (path: string): string => read(path, (store) => JSON.stringify([
  ...STATES.map((state) => store.getStateJson(`${NS}/autobio:${state}`)),
  store.listStates().filter((s) => s.id.startsWith(`${NS}/autobio:`)).map((s) => [s.id, s.itemCount ?? null]).sort(),
  store.currentSequence(),
]));

async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const saved = { log: console.log, info: console.info, error: console.error, warn: console.warn };
  console.log = console.info = (...parts: unknown[]) => { stdout += `${format(...parts)}\n`; };
  console.error = console.warn = (...parts: unknown[]) => { stderr += `${format(...parts)}\n`; };
  try {
    return { code: await main(args), stdout, stderr };
  } finally {
    Object.assign(console, saved);
  }
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
let files = 0;
function bodyFile(text: string): string {
  const path = join(dir, `body-${files++}.md`);
  writeFileSync(path, `${text}\n`);
  return path;
}
async function exported(path: string, target: string[]): Promise<{ file: string; item: MemoryWorkItem; request: Parameters<Answer>[0] }> {
  const file = join(dir, `export-${files++}.json`);
  const result = await run(['export-request', path, '--namespace', NS, ...target, '--out', file, ...SETTINGS]);
  assert.equal(result.code, 0, result.stderr);
  const written = JSON.parse(readFileSync(file, 'utf8'));
  return { file, item: written.workItem, request: written.request };
}

const BODY = 'A consolidation written elsewhere: what the three stretches held.';

describe('external-memory', () => {
  it('exports the merge the strategy would do, and installs its text as that merge', async () => {
    const path = await residentStore();
    const l1s = summariesOf(path);
    assert.ok(l1s.length >= 4 && l1s.every((s) => s.level === 1), `setup: at least four L1s and no merge, got ${l1s.length}`);

    // What the resident itself merges first, on a twin of the store.
    const twin = join(dir, `twin-${stores++}`);
    cpSync(path, twin, { recursive: true });
    await asResident(twin, answers, (manager) => manager.tick());
    const own = summariesOf(twin).find((s) => s.level === 2)!;
    assert.ok(own, 'setup: the resident merges on its own');

    const before = memory(path);
    const { file, item, request } = await exported(path, ['--level', '2']);
    assert.equal(memory(path), before, 'an export writes nothing to the memory');
    assert.deepEqual(
      item,
      { level: 2, sourceLevel: 1, sourceIds: own.sourceIds, sourceRange: own.sourceRange, requestHash: sha256(JSON.stringify(request)) },
      'the work is the merge the strategy does itself, with the hash of its request',
    );
    assert.match(said(request), /raw-0 POISON/, 'the request holds the history under the sources');
    assert.equal((request as { config?: { model?: string } }).config?.model, MODEL, 'as the strategy hands it to membrane');

    const text = bodyFile(BODY);
    const importArgs = ['import', path, '--namespace', NS, '--descriptor', file, '--body-file', text, '--by', 'operator', '--note', 'refused five times'];
    const dry = await run(importArgs);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /DRY RUN/);
    assert.equal(memory(path), before, 'a dry run writes nothing to the memory');

    const applied = await run([...importArgs, '--apply']);
    assert.equal(applied.code, 0, applied.stderr);
    const after = summariesOf(path);
    const parent = after.find((s) => s.level === 2)!;
    assert.match(applied.stdout, new RegExp(`APPLIED: stored as ${parent.id}, `));
    assert.equal(parent.content, BODY);
    assert.deepEqual(parent.sourceIds, item.sourceIds);
    assert.equal(parent.sourceLevel, 1);
    assert.deepEqual(parent.sourceRange, item.sourceRange);
    assert.equal(parent.tokens, Math.ceil(BODY.length / 3), 'tokens stamped from the text');
    assert.equal(parent.responseContent, undefined, 'no reasoning carrier');
    assert.equal(parent.external?.by, 'operator');
    assert.equal(parent.external?.note, 'refused five times');
    assert.equal(typeof parent.external?.at, 'number');
    assert.equal(parent.provenance, undefined, 'no model call is named as its author');
    assert.equal(parent.external?.requestHash, item.requestHash, 'and it names the request it answers');
    for (const s of after.filter((s) => s.level === 1)) {
      assert.equal(s.mergedInto, item.sourceIds.includes(s.id) ? parent.id : undefined, `${s.id}'s parent`);
      assert.equal(s.external, undefined, 'the other entries are as they were');
    }
    assert.equal(after.filter((s) => s.level === 2).length, 1);

    // The resident compiles the new memory, with nothing added to it, and its merge check doesn't redo the merge.
    await asResident(path, answers, async (manager) => {
      // A budget loose enough for the L1s keeps them; tighten it until the picker folds to the merge.
      let rendered: string[] = [];
      let whole = '';
      for (let maxTokens = 1_000; maxTokens >= 650 && !rendered.includes(BODY); maxTokens -= 50) {
        const compiled = await manager.compile({ maxTokens, reserveForResponse: 50 });
        rendered = compiled.messages.flatMap((m) => m.content).map((b) => (b as { text?: string }).text ?? '');
        whole = JSON.stringify(compiled.messages);
      }
      assert.ok(rendered.includes(BODY), 'the memory renders as its text alone');
      assert.doesNotMatch(whole, /operator|refused five times|external/i, 'nothing else of the import reaches the context');
      // Its own merges go on from the next group.
      await manager.tick();
      await manager.tick();
    });
    const over = summariesOf(path).filter((s) => s.level === 2 && s.sourceIds.some((id) => item.sourceIds.includes(id)));
    assert.deepEqual(over.map((s) => [s.id, s.content]), [[parent.id, BODY]], 'the merge is not done again');
    assert.ok(summariesOf(path).filter((s) => s.level === 2).length > 1, 'setup: the resident merged what came after');
    const next = await exported(path, ['--level', '2']).then((e) => e.item.sourceIds, () => []);
    assert.ok(!next.some((id) => item.sourceIds.includes(id)), 'and the next export is of other work');
  });

  it('refuses a descriptor that is no longer the work the strategy would do', async () => {
    const path = await residentStore();
    const { file, item } = await exported(path, ['--level', '2']);
    const text = bodyFile(BODY);
    const importArgs = (descriptor: string) => ['import', path, '--namespace', NS, '--descriptor', descriptor, '--body-file', text, '--by', 'operator', '--apply'];

    // Another grouping than the strategy's.
    const regrouped = join(dir, 'regrouped.json');
    writeFileSync(regrouped, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), workItem: { ...item, sourceIds: item.sourceIds.slice(0, 2) } }));
    const before = memory(path);
    const other = await run(importArgs(regrouped));
    assert.equal(other.code, 1);
    assert.match(other.stderr, /not what the strategy would do now/);
    assert.equal(memory(path), before);

    // The sources merged meanwhile: the resident did the merge itself.
    await asResident(path, answers, (manager) => manager.tick());
    const merged = memory(path);
    assert.equal(summariesOf(path).filter((s) => s.level === 2).length, 1, 'setup: the resident merged');
    const stale = await run(importArgs(file));
    assert.equal(stale.code, 1);
    assert.match(stale.stderr, /would merge nothing into L2 now|not what the strategy would do now/);
    assert.equal(memory(path), merged, 'nothing is written');
  });

  it('refuses a text written for a request the strategy no longer builds for the same work', async () => {
    const path = await residentStore();
    // The resident's first merge stands, and the next merge's request recalls it.
    await asResident(path, answers, (manager) => manager.tick());
    const first = summariesOf(path).find((s) => s.level === 2)!;
    assert.ok(first, 'setup: the resident merged once');
    const { file, item, request } = await exported(path, ['--level', '2']);
    assert.ok(!item.sourceIds.some((id) => first.sourceIds.includes(id)), 'setup: the work is the next merge');
    assert.ok(said(request).includes(first.content), 'setup: its request recalls the first merge');

    // The recalled memory's text changes: the work is the same, and its request isn't.
    const edited = await run(['edit', path, '--namespace', NS, '--id', first.id, '--body-file', bodyFile('The first stretch, rewritten.'), '--by', 'operator', '--drop-response-content', '--apply']);
    assert.equal(edited.code, 0, edited.stderr);
    const before = memory(path);
    const importArgs = ['import', path, '--namespace', NS, '--descriptor', file, '--body-file', bodyFile(BODY), '--by', 'operator'];
    for (const args of [importArgs, [...importArgs, '--apply']]) {
      const stale = await run(args);
      assert.equal(stale.code, 1, `${args.includes('--apply') ? 'applied' : 'dry run'}: ${stale.stdout}`);
      assert.match(stale.stderr, /is not the one exported/);
      assert.equal(memory(path), before, 'nothing is written');
    }

    // Exported again it is the same work with another request, which the text can answer.
    const again = await exported(path, ['--level', '2']);
    assert.deepEqual(again.item.sourceIds, item.sourceIds);
    assert.notEqual(again.item.requestHash, item.requestHash);
    const applied = await run(['import', path, '--namespace', NS, '--descriptor', again.file, '--body-file', bodyFile(BODY), '--by', 'operator', '--apply']);
    assert.equal(applied.code, 0, applied.stderr);
    assert.equal(summariesOf(path).find((s) => s.content === BODY)?.level, 2);
  });

  it('installs the text of a quarantined merge, and its quarantine is paid off', async () => {
    const path = await residentStore();
    await asResident(path, refuses, async (manager, strategy) => {
      await manager.tick();
      assert.equal(strategy.getMergeQuarantineStatus().count, 1, 'setup: the merge is quarantined');
    });
    const held = read(path, (store) => store.getStateJson(`${NS}/autobio:merge-quarantine`) as Array<{ level: number; sourceIds: string[]; lastRequestHash: string }>)[0]!;

    const before = memory(path);
    const { file, item, request } = await exported(path, ['--level', String(held.level)]);
    assert.equal(memory(path), before, 'the export leaves the quarantine as it is');
    assert.deepEqual(item.sourceIds, held.sourceIds, 'the work is the quarantined group');
    assert.equal(sha256(JSON.stringify(request)), held.lastRequestHash, 'and the request is the one the resident was refused on');
    const applied = await run(['import', path, '--namespace', NS, '--descriptor', file, '--body-file', bodyFile(BODY), '--by', 'operator', '--apply']);
    assert.equal(applied.code, 0, applied.stderr);
    const parent = summariesOf(path).find((s) => s.level === held.level)!;
    assert.equal(parent.content, BODY);
    assert.deepEqual(parent.sourceIds, held.sourceIds);
    assert.deepEqual(read(path, (store) => store.getStateJson(`${NS}/autobio:merge-quarantine`)), [], 'the record is gone');
  });

  it('refuses to read a request where the strategy would change its own state first, and changes nothing', async () => {
    const path = await residentStore();
    await asResident(path, refuses, async (manager, strategy) => {
      await manager.tick();
      assert.equal(strategy.getMergeQuarantineStatus().count, 1, 'setup: the merge is quarantined');
    });
    const held = read(path, (store) => store.getStateJson(`${NS}/autobio:merge-quarantine`) as Array<{ level: number; sourceIds: string[] }>)[0]!;
    // An operator hold on one of its sources: the strategy would skip the group, and queue the merge beside it instead.
    const holding = join(dir, 'holding-recipe.json');
    writeFileSync(holding, JSON.stringify({ agent: { strategy: { ...RECIPE_STRATEGY, mergeHoldSummaryIds: [held.sourceIds[1]] } } }));
    const out = join(dir, `export-${files++}.json`);
    const before = memory(path);
    const refused = await run([
      'export-request', path, '--namespace', NS, '--level', String(held.level), '--out', out,
      '--model', MODEL, '--participant', 'Ada', '--recipe', holding,
    ]);
    assert.equal(refused.code, 1);
    assert.equal(memory(path), before, 'nothing in the store changed: the merge queue is as it was');
    assert.match(refused.stderr, /would change its own state first \(checkMergeThreshold\)/);
    assert.equal(existsSync(out), false, 'and no request is written');
  });

  it('installs the L1 of a quarantined chunk, which clears its quarantine', async () => {
    // The first chunk is refused; the others compress.
    const path = await residentStore((request) => (said(request).includes('POISON') ? refuses(request) : answers(request)));
    const quarantine = () => asResident(path, answers, async (_manager, strategy) => strategy.getCompressionQuarantineStatus().count);
    assert.equal(await quarantine(), 1, 'setup: one chunk is quarantined');
    const record = read(path, (store) => store.getStateJson(`${NS}/autobio:chunks`) as Array<{ id: string; sourceIds: string[]; compressed: boolean; summaryId?: string }>)
      .find((r) => !r.compressed)!;
    assert.ok(record, 'setup: its record is uncompressed');

    const before = memory(path);
    const { file, item, request } = await exported(path, ['--chunk', record.id]);
    assert.equal(memory(path), before);
    assert.deepEqual(item, {
      level: 1, sourceLevel: 0, sourceIds: record.sourceIds,
      sourceRange: { first: record.sourceIds[0], last: record.sourceIds[record.sourceIds.length - 1] }, chunkRecordId: record.id,
      requestHash: sha256(JSON.stringify(request)),
    });
    assert.match(said(request), /POISON/, 'the request is the chunk\'s compression');
    const refused = read(path, (store) => store.getStateJson(`${NS}/autobio:compression-refusal-quarantine-events`) as Array<{ kind: string; record?: { canonicalRequestHash: string } }>)
      .find((event) => event.kind === 'exhausted')!.record!.canonicalRequestHash;
    assert.equal(sha256(JSON.stringify(request)), refused, 'the one the resident was refused on');

    const applied = await run(['import', path, '--namespace', NS, '--descriptor', file, '--body-file', bodyFile(BODY), '--by', 'operator', '--apply']);
    assert.equal(applied.code, 0, applied.stderr);
    const l1 = summariesOf(path).find((s) => s.content === BODY)!;
    assert.equal(l1.level, 1);
    assert.deepEqual(l1.sourceIds, record.sourceIds);
    assert.equal(l1.external?.by, 'operator');
    assert.equal(l1.responseContent, undefined);
    const marked = read(path, (store) => store.getStateJson(`${NS}/autobio:chunks`) as Array<{ id: string; compressed: boolean; summaryId?: string }>)
      .find((r) => r.id === record.id)!;
    assert.deepEqual([marked.compressed, marked.summaryId], [true, l1.id], 'the chunk record names its L1');
    assert.equal(await quarantine(), 0, 'the quarantine is cleared');

    const again = await run(['import', path, '--namespace', NS, '--descriptor', file, '--body-file', bodyFile(BODY), '--by', 'operator', '--apply']);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /compressed already/);
  });

  it('stores the text as the file holds it: nothing is read out of it as out of a model\'s answer', async () => {
    const path = await residentStore((request) => (said(request).includes('POISON') ? refuses(request) : answers(request)));
    const record = read(path, (store) => store.getStateJson(`${NS}/autobio:chunks`) as Array<{ id: string; compressed: boolean }>)
      .find((r) => !r.compressed)!;
    assert.ok(record, 'setup: the refused chunk is uncompressed');
    const { file } = await exported(path, ['--chunk', record.id]);
    // A model's answer of this shape strips to nothing, which the chunk's ladder records as an unusable answer.
    const text = '  <thinking>What the first stretch held, as worked out elsewhere.</thinking>';
    const applied = await run(['import', path, '--namespace', NS, '--descriptor', file, '--body-file', bodyFile(text), '--by', 'operator', '--apply']);
    assert.equal(applied.code, 0, applied.stderr);
    assert.ok(applied.stdout.includes(`text: ${text.length} chars, sha256 ${sha256(text)}`), 'the line printed is of the text stored');
    const l1 = summariesOf(path).find((s) => s.external)!;
    assert.equal(l1.content, text, 'wrapper and leading whitespace as given, the file\'s last newline dropped');
    assert.equal(l1.level, 1);
  });

  it('edits one summary\'s text: lineage kept, response blocks dropped on request, parents reported and left alone', async () => {
    const path = await residentStore();
    await asResident(path, answers, (manager) => manager.tick());
    const all = summariesOf(path);
    const parent = all.find((s) => s.level === 2)!;
    const target = all.find((s) => s.id === parent.sourceIds[1])!;
    assert.ok(target.responseContent && target.responseContent.length === 2, 'setup: the L1 carries its response blocks');
    assert.equal(target.provenance?.model, MODEL, 'setup: and the provenance of the call that wrote it');

    const text = bodyFile('The second stretch, rewritten by hand.');
    const args = ['edit', path, '--namespace', NS, '--id', target.id, '--body-file', text, '--by', 'operator', '--drop-response-content'];
    const before = memory(path);
    const dry = await run(args);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, new RegExp(`DRY RUN: nothing written; run the same command again with --apply, and with --expected-prior-sha256 ${sha256(target.content)} in place of any given before,`));
    assert.equal(memory(path), before, 'a dry run writes nothing to the memory');

    const other = await run([...args, '--apply', '--expected-prior-sha256', sha256('another text')]);
    assert.equal(other.code, 1, 'an apply bound to another text is refused');
    assert.match(other.stderr, /is refused, and nothing was written/);
    assert.equal(memory(path), before, 'and writes nothing');

    const applied = await run([...args, '--apply', '--expected-prior-sha256', sha256(target.content)]);
    assert.equal(applied.code, 0, applied.stderr);
    assert.match(applied.stdout, new RegExp(`old text: ${target.content.length} chars, ${target.tokens} tokens, sha256 ${sha256(target.content)}`));
    assert.match(applied.stdout, /verbatim response blocks dropped \(the most on one entry\): 2/);
    assert.match(applied.stdout, new RegExp(`merged over the old text, left as they are: ${parent.id} \\(L2\\)`));

    const after = summariesOf(path);
    const edited = after.find((s) => s.id === target.id)!;
    assert.equal(edited.content, 'The second stretch, rewritten by hand.');
    assert.equal(edited.tokens, Math.ceil(edited.content.length / 3));
    assert.equal(edited.responseContent, undefined);
    assert.equal(edited.provenance, undefined, 'the call that wrote the old text is not named as the author of the new');
    assert.deepEqual(Object.keys(edited.external ?? {}), ['by', 'at']);
    assert.equal(edited.external?.by, 'operator');
    const lineage = (s: SummaryEntry) => [s.id, s.level, s.sourceLevel, s.sourceIds, s.sourceRange, s.mergedInto, s.parentId, s.created];
    assert.deepEqual(lineage(edited), lineage(target));
    assert.deepEqual(after.filter((s) => s.id !== target.id), all.filter((s) => s.id !== target.id), 'every other summary, its parent included, is as it was');

    // The store's history holds the old text, at the sequence the tool prints.
    const sequence = Number(/getStateJsonAt\('agents\/Ada\/autobio:summaries', (\d+)\)/.exec(applied.stdout)![1]);
    const old = read(path, (store) => store.getStateJsonAt(`${NS}/autobio:summaries`, sequence) as SummaryEntry[]).find((s) => s.id === target.id)!;
    assert.deepEqual(old, target);

    const missing = await run(['edit', path, '--namespace', NS, '--id', 'L1-9999', '--body-file', text, '--by', 'operator', '--apply']);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /no summary L1-9999/);
  });

  it('refuses to edit a summary whose verbatim response blocks would render in place of the new text, unless they are dropped', async () => {
    const path = await residentStore();
    const target = summariesOf(path).find((s) => (s.responseContent?.length ?? 0) > 0)!;
    assert.ok(target, 'setup: a summary that renders its response blocks');
    const before = memory(path);
    for (const apply of [[], ['--apply']]) {
      const refused = await run(['edit', path, '--namespace', NS, '--id', target.id, '--body-file', bodyFile('By hand.'), '--by', 'operator', ...apply]);
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, new RegExp(`summary ${target.id}, or an entry that carries it, holds 2 verbatim response block\\(s\\) of the old text; dropResponseContent \\(or the CLI's --drop-response-content\\) deletes them`));
    }
    assert.equal(memory(path), before, 'nothing is written');
  });

  it('refuses an edit whose expected text is not the summary\'s, and makes the one whose text is', async () => {
    const path = await residentStore();
    const target = summariesOf(path)[0]!;
    await asResident(path, answers, async (manager) => {
      const options = { apply: true, dropResponseContent: true };
      assert.throws(
        () => manager.editSummaryText(target.id, 'By hand.', { by: 'operator' }, { ...options, expectedPriorSha256: sha256('another text') }),
        new RegExp(`summary ${target.id}'s text has sha256 ${sha256(target.content)}, not the ${sha256('another text')} given`),
      );
      assert.equal(manager.getSummary(target.id)?.content, target.content, 'the refused edit wrote nothing');
      const edit = manager.editSummaryText(target.id, 'By hand.', { by: 'operator' }, { ...options, expectedPriorSha256: sha256(target.content) });
      assert.equal(edit.applied, true);
    });
    assert.equal(summariesOf(path).find((s) => s.id === target.id)?.content, 'By hand.');
  });

  it('refuses to edit an entry that carries a summary up a level, naming that summary, and reports the carrier when the summary is edited', async () => {
    const { path, under, carrier } = await carriedStore();
    await asResident(path, answers, async (manager) => {
      assert.equal(manager.getSummary(carrier.id)?.carriedFrom, under.id, 'setup: the resident keeps the carried entry');
      const stored = () => JSON.stringify(manager.getStore().getStateJson(`${NS}/autobio:summaries`));
      const before = stored();
      for (const apply of [false, true]) {
        assert.throws(
          () => manager.editSummaryText(carrier.id, 'By hand.', { by: 'operator' }, { dropResponseContent: true, apply }),
          new RegExp(`summary ${carrier.id} carries ${under.id} up a level, .*: edit ${under.id}`),
          `apply: ${apply}`,
        );
      }
      assert.equal(stored(), before, 'the refused edits wrote nothing');
      assert.equal(manager.getSummary(carrier.id)?.content, carrier.content, 'and changed nothing in memory');
      const edit = manager.editSummaryText(under.id, 'By hand.', { by: 'operator' }, { dropResponseContent: true, apply: true });
      assert.deepEqual(edit.carriedBy, [{ id: carrier.id, level: 2 }]);
      assert.deepEqual(edit.parents, [], 'a carrier is not merged over the text: it reads it as it stands');
    });
    const after = summariesOf(path);
    const edited = after.find((s) => s.id === under.id)!;
    const carried = after.find((s) => s.id === carrier.id)!;
    assert.deepEqual(
      [carried.content, carried.tokens, carried.external, carried.responseContent, carried.provenance],
      [edited.content, edited.tokens, edited.external, undefined, undefined],
      'the carrier is written as the edited summary\'s copy again',
    );
    assert.equal(carried.carriedFrom, under.id);
  });

  /** A resident's store whose second summary an L2 entry carries up a level, copying its text and response blocks. */
  async function carriedStore(): Promise<{ path: string; under: SummaryEntry; carrier: SummaryEntry }> {
    const path = await residentStore();
    const under = summariesOf(path)[1]!;
    const carrier: SummaryEntry = {
      id: 'L2-carry', level: 2, sourceLevel: 1, sourceIds: [under.id], carriedFrom: under.id, sourceRange: under.sourceRange,
      content: under.content, tokens: under.tokens, created: under.created,
      ...(under.responseContent ? { responseContent: under.responseContent } : {}),
      ...(under.provenance ? { provenance: under.provenance } : {}),
      ...(under.stitched ? { stitched: under.stitched } : {}),
    };
    assert.ok(carrier.responseContent?.length, 'setup: the carrier holds a copy of the response blocks');
    assert.ok(carrier.provenance, 'setup: and of the provenance, as a carry copies it');
    read(path, (store) => {
      const all = store.getStateJson(`${NS}/autobio:summaries`) as SummaryEntry[];
      store.setStateJson(`${NS}/autobio:summaries`, [...all.map((s) => (s.id === under.id ? { ...s, mergedInto: carrier.id } : s)), carrier]);
      store.sync();
    });
    return { path, under, carrier };
  }

  it('writes a summary and its carriers in one write, so an edit whose write fails before it lands leaves them as they were and can be asked for again', async () => {
    const { path, under, carrier } = await carriedStore();
    const summariesId = `${NS}/autobio:summaries`;
    await asResident(path, answers, async (manager) => {
      const store = manager.getStore();
      const set = store.setStateJson.bind(store);
      const ask = () => manager.editSummaryText(under.id, 'Carried, by hand.', { by: 'operator' }, { apply: true, dropResponseContent: true, expectedPriorSha256: sha256(under.content) });
      store.setStateJson = (id: string, value: unknown) => {
        if (id === summariesId) throw new Error('the disk is full');
        return set(id, value);
      };
      try {
        assert.throws(ask, /threw, and it didn't land: the store and the strategy hold the old text, and the edit can be asked for again \(the disk is full\)/);
      } finally {
        store.setStateJson = set;
      }
      assert.deepEqual([manager.getSummary(under.id)?.content, manager.getSummary(carrier.id)?.content], [under.content, carrier.content], 'neither changed in memory');
      const stored = () => (store.getStateJson(summariesId) as SummaryEntry[]).filter((s) => s.id === under.id || s.id === carrier.id).map((s) => s.content);
      assert.deepEqual(stored(), [under.content, carrier.content], 'nor in the store');
      let writes = 0;
      store.setStateJson = (id: string, value: unknown) => {
        if (id === summariesId) writes++;
        return set(id, value);
      };
      try {
        ask();
      } finally {
        store.setStateJson = set;
      }
      assert.equal(writes, 1, 'asked again, the summary and its carrier go in one write');
      assert.deepEqual([manager.getSummary(under.id)?.content, manager.getSummary(carrier.id)?.content], ['Carried, by hand.', 'Carried, by hand.']);
      assert.deepEqual(stored(), ['Carried, by hand.', 'Carried, by hand.']);
    });
  });

  it('refuses a summary edit where the stored summaries aren\'t as the strategy holds them, dry run too, and writes nothing', async () => {
    const { path, under, carrier } = await carriedStore();
    const summariesId = `${NS}/autobio:summaries`;
    await asResident(path, answers, async (manager) => {
      const store = manager.getStore();
      const held = store.getStateJson(summariesId) as SummaryEntry[];
      const ask = (apply: boolean) => () => manager.editSummaryText(under.id, 'Edited by hand.', { by: 'operator' }, { apply, dropResponseContent: true, expectedPriorSha256: sha256(under.content) });
      for (const [what, stored] of [
        ['the summary is gone', held.filter((s) => s.id !== under.id)],
        ['a carrier is gone', held.filter((s) => s.id !== carrier.id)],
        ['another handle wrote a newer text', held.map((s) => (s.id === under.id ? { ...s, content: 'a newer text' } : s))],
      ] as const) {
        store.setStateJson(summariesId, stored);
        for (const apply of [false, true]) {
          assert.throws(ask(apply), /is refused, and nothing was written: the stored summaries or chunk records can't be shown to be as this strategy holds them/, `${what}, ${apply ? 'applied' : 'a dry run'}`);
        }
        assert.deepEqual(store.getStateJson(summariesId), stored, `${what}: nothing written`);
        assert.equal(manager.getSummary(under.id)?.content, under.content, `${what}: nothing changed in memory`);
      }
    });
  });

  it('refuses a summary edit where reading the stored summaries to compare them fails, and writes nothing', async () => {
    const path = await residentStore();
    const summariesId = `${NS}/autobio:summaries`;
    await asResident(path, answers, async (manager) => {
      const store = manager.getStore();
      const held = store.getStateJson(summariesId) as SummaryEntry[];
      const target = held[0]!;
      const other = held[1]!;
      const newer = held.map((s) => (s.id === other.id ? { ...s, content: 'a newer text of another summary' } : s));
      store.setStateJson(summariesId, newer);
      const get = store.getStateJson.bind(store);
      let failures = 0;
      store.getStateJson = (id: string) => {
        if (id === summariesId && failures++ === 0) throw new Error('the read failed');
        return get(id);
      };
      try {
        assert.throws(
          () => manager.editSummaryText(target.id, 'Edited by hand.', { by: 'operator' }, { apply: true, dropResponseContent: true, expectedPriorSha256: sha256(target.content) }),
          /is refused, and nothing was written: the stored summaries or chunk records can't be shown to be as this strategy holds them/,
        );
      } finally {
        store.getStateJson = get;
      }
      assert.equal(failures, 1, 'setup: the compare read failed');
      assert.deepEqual(store.getStateJson(summariesId), newer, 'nothing written');
      assert.equal(manager.getSummary(target.id)?.content, target.content, 'nothing changed in memory');
    });
  });

  it('keeps an edit of a merge\'s source made while the merge\'s call is out, and the merge lands over the edited sources', async () => {
    const path = await residentStore();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const out = new Promise<void>((resolve) => { entered = resolve; });
    let heldAnswer: string | undefined;
    const membrane = {
      complete: async (request: never) => {
        const answer = answers(request) as { content: Array<{ type: string; text?: string }> };
        if (heldAnswer === undefined) {
          heldAnswer = answer.content.find((block) => block.type === 'text')!.text;
          entered();
          await gate;
        }
        return answer;
      },
    } as never;
    const strategy = new AutobiographicalStrategy({ ...RESIDENT, autoTickOnNewMessage: false } as never);
    const manager = await ContextManager.open({ path, namespace: NS, strategy, membrane });
    try {
      const held = () => (strategy as unknown as { summaries: SummaryEntry[] }).summaries;
      const ticking = (async () => {
        for (let i = 0; i < 4; i++) await manager.tick();
      })();
      await out;
      const edited = held().filter((s) => s.level === 1 && !s.mergedInto && !s.parentId).map((s) => s.id);
      assert.ok(edited.length >= 3, `setup: L1s a merge can take (${edited.join(', ')})`);
      for (const id of edited) manager.editSummaryText(id, `EDITED ${id}`, { by: 'tester' }, { apply: true, dropResponseContent: true });
      release();
      await ticking;
      const stored = new Map((manager.getStore().getStateJson(`${NS}/autobio:summaries`) as SummaryEntry[]).map((s) => [s.id, s.content]));
      for (const id of edited) {
        assert.equal(held().find((s) => s.id === id)?.content, `EDITED ${id}`, `${id} keeps its edit in memory`);
        assert.equal(stored.get(id), `EDITED ${id}`, `${id} keeps its edit in the store`);
      }
      const landed = held().find((s) => s.content === heldAnswer);
      assert.ok(landed && landed.level === 2, 'the held merge lands: an L2 is written from the raw rows, which the edit left as they were');
      for (const id of landed.sourceIds) {
        assert.equal(held().find((s) => s.id === id)?.mergedInto, landed.id, `${id} as held is merged into ${landed.id}`);
        assert.equal(held().find((s) => s.id === id)?.content, `EDITED ${id}`, `${id} keeps its edit under the merge`);
      }
    } finally {
      manager.close();
    }
  });

  it('marks the summaries it holds as merged, where their objects were replaced with the same text while the call was out', async () => {
    const path = await residentStore();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const out = new Promise<void>((resolve) => { entered = resolve; });
    let first = true;
    const membrane = {
      complete: async (request: never) => {
        if (first) {
          first = false;
          entered();
          await gate;
        }
        return answers(request);
      },
    } as never;
    const strategy = new AutobiographicalStrategy({ ...RESIDENT, autoTickOnNewMessage: false } as never);
    const manager = await ContextManager.open({ path, namespace: NS, strategy, membrane });
    try {
      const held = strategy as unknown as { summaries: SummaryEntry[] };
      const merging = manager.tick();
      await out;
      held.summaries = held.summaries.map((s) => ({ ...s }));
      release();
      await merging;
      const merged = held.summaries.filter((s) => s.level === 2);
      assert.ok(merged.length > 0, 'setup: the merge landed');
      for (const parent of merged) {
        for (const id of parent.sourceIds) assert.equal(held.summaries.find((s) => s.id === id)?.mergedInto, parent.id, `${id} as held is merged into ${parent.id}`);
      }
    } finally {
      manager.close();
    }
  });

  it('holds an edit a summary write made before it threw, so asking again finds the new text', async () => {
    const path = await residentStore();
    const summariesId = `${NS}/autobio:summaries`;
    await asResident(path, answers, async (manager) => {
      const store = manager.getStore();
      const target = (store.getStateJson(summariesId) as SummaryEntry[])[0]!;
      const set = store.setStateJson.bind(store);
      store.setStateJson = (id: string, value: unknown) => {
        const written = set(id, value);
        if (id === summariesId) throw new Error('the write landed, and then failed');
        return written;
      };
      const ask = () => manager.editSummaryText(target.id, 'Edited by hand.', { by: 'operator' }, { apply: true, dropResponseContent: true, expectedPriorSha256: sha256(target.content) });
      try {
        assert.throws(ask, /threw, and it landed: the strategy holds the new text \(the write landed, and then failed\)/);
      } finally {
        store.setStateJson = set;
      }
      assert.equal(manager.getSummary(target.id)?.content, 'Edited by hand.', 'memory holds what the store holds');
      assert.equal((store.getStateJson(summariesId) as SummaryEntry[]).find((s) => s.id === target.id)?.content, 'Edited by hand.');
      assert.throws(ask, /not the [0-9a-f]{64} given: read it again/, 'asking again finds the new text');
    });
  });

  it('prices a summary edited again by its new text, where the new text is as long as the old', async () => {
    class Priced extends AutobiographicalStrategy {
      price(id: string): number {
        return this.recallAnswerCost(this.summaries.find((s) => s.id === id)!).estimate;
      }

      freshPrice(id: string): number {
        return this.estimateTokens(this.liveWindowAnswerContent(this.summaries.find((s) => s.id === id)!));
      }
    }
    const path = await residentStore();
    const target = summariesOf(path)[0]!;
    const strategy = new Priced({ ...RESIDENT, autoTickOnNewMessage: false } as never);
    const manager = await ContextManager.open({ path, namespace: NS, strategy, membrane: membraneOf(answers) });
    try {
      const plain = 'plain words in a quiet row, said slowly';
      const dense = '{}[],:"'.repeat(10).slice(0, plain.length);
      manager.editSummaryText(target.id, plain, { by: 'operator' }, { apply: true, dropResponseContent: true });
      const before = strategy.price(target.id);
      manager.editSummaryText(target.id, dense, { by: 'operator' }, { apply: true });
      assert.notEqual(strategy.freshPrice(target.id), before, 'setup: the same length and editor, and another price');
      assert.equal(strategy.price(target.id), strategy.freshPrice(target.id));
    } finally {
      manager.close();
    }
  });

  it('refuses an edit that leaves a carrier\'s own response blocks, and rewrites carriers two levels up', async () => {
    const { path, under, carrier } = await carriedStore();
    const top: SummaryEntry = { ...carrier, id: 'L3-carry', level: 3, sourceLevel: 2, sourceIds: [carrier.id], carriedFrom: carrier.id };
    const summariesId = `${NS}/autobio:summaries`;
    read(path, (store) => {
      const all = store.getStateJson(summariesId) as SummaryEntry[];
      const { responseContent: _blocks, ...bare } = all.find((s) => s.id === under.id)!;
      store.setStateJson(summariesId, [...all.map((s) => (s.id === under.id ? bare : s.id === carrier.id ? { ...s, mergedInto: top.id } : s)), top]);
      store.sync();
    });
    await asResident(path, answers, async (manager) => {
      assert.equal(manager.getSummary(under.id)?.responseContent, undefined, 'setup: the summary holds no response blocks');
      assert.ok(manager.getSummary(carrier.id)?.responseContent?.length, 'setup: its carrier still does');
      const stored = () => JSON.stringify(manager.getStore().getStateJson(summariesId));
      const before = stored();
      assert.throws(
        () => manager.editSummaryText(under.id, 'By hand.', { by: 'operator' }, { apply: true }),
        new RegExp(`summary ${under.id}, or an entry that carries it, holds ${carrier.responseContent!.length} verbatim response block`),
      );
      assert.equal(stored(), before, 'the refused edit wrote nothing');
      const edit = manager.editSummaryText(under.id, 'By hand.', { by: 'operator' }, { apply: true, dropResponseContent: true });
      assert.deepEqual(edit.carriedBy, [{ id: carrier.id, level: 2 }, { id: top.id, level: 3 }]);
    });
    for (const id of [under.id, carrier.id, top.id]) {
      const stored = summariesOf(path).find((s) => s.id === id)!;
      assert.deepEqual([stored.content, stored.responseContent], ['By hand.', undefined], id);
    }
  });

  for (const lands of [false, true]) it(`refuses work after a write that threw${lands ? ' once it landed' : ''} where reading the store back fails, until the strategy is initialized again`, async () => {
    const path = await residentStore();
    const summariesId = `${NS}/autobio:summaries`;
    const target = summariesOf(path)[0]!;
    await asResident(path, answers, async (manager) => {
      const store = manager.getStore();
      const set = store.setStateJson.bind(store);
      const get = store.getStateJson.bind(store);
      let failed = false;
      store.setStateJson = (id: string, value: unknown) => {
        if (id === summariesId) {
          failed = true;
          if (lands) set(id, value);
          throw new Error('the disk is full');
        }
        return set(id, value);
      };
      store.getStateJson = (id: string) => {
        if (failed && id === summariesId) throw new Error('the read failed');
        return get(id);
      };
      const ask = () => manager.editSummaryText(target.id, 'Edited by hand.', { by: 'operator' }, { apply: true, dropResponseContent: true });
      try {
        assert.throws(ask, /threw, and it may have landed: the store reads back as neither the old summaries nor the new, or reading it failed, so the strategy refuses work until it is initialized again/);
      } finally {
        store.setStateJson = set;
        store.getStateJson = get;
      }
      assert.throws(ask, /requires reinitialization/, 'the strategy refuses work');
      await manager.setStrategy(manager.getStrategy());
      assert.equal(manager.getSummary(target.id)?.content, lands ? 'Edited by hand.' : target.content, 'initialized again, it holds what the store holds');
      if (!lands) assert.equal(ask().applied, true);
    });
    assert.equal(summariesOf(path).find((s) => s.id === target.id)?.content, 'Edited by hand.');
  });

  it('refuses work after a write that threw where the store reads back as neither the old summaries nor the new', async () => {
    const path = await residentStore();
    const summariesId = `${NS}/autobio:summaries`;
    const target = summariesOf(path)[0]!;
    await asResident(path, answers, async (manager) => {
      const store = manager.getStore();
      const set = store.setStateJson.bind(store);
      store.setStateJson = (id: string, value: unknown) => {
        if (id !== summariesId) return set(id, value);
        set(id, (value as SummaryEntry[]).map((s) => (s.id === target.id ? { ...s, content: 'part of a write' } : s)));
        throw new Error('the write tore');
      };
      try {
        assert.throws(() => manager.editSummaryText(target.id, 'Edited by hand.', { by: 'operator' }, { apply: true, dropResponseContent: true }), /threw, and it may have landed: the store reads back as neither the old summaries nor the new/);
      } finally {
        store.setStateJson = set;
      }
      assert.throws(() => manager.editSummaryText(target.id, 'Edited by hand.', { by: 'operator' }, { apply: true, dropResponseContent: true }), /requires reinitialization/, 'the strategy refuses work');
    });
  });

  it('prices a summary by its text again once it takes up the summaries another handle wrote', async () => {
    class Priced extends AutobiographicalStrategy {
      price(id: string): number {
        return this.recallAnswerCost(this.summaries.find((s) => s.id === id)!).estimate;
      }

      freshPrice(id: string): number {
        return this.estimateTokens(this.liveWindowAnswerContent(this.summaries.find((s) => s.id === id)!));
      }
    }
    const path = await residentStore();
    const target = summariesOf(path)[0]!;
    const strategy = new Priced({ ...RESIDENT, autoTickOnNewMessage: false } as never);
    const manager = await ContextManager.open({ path, namespace: NS, strategy, membrane: membraneOf(answers) });
    try {
      const prose = 'a plain memory in words '.repeat(4);
      const dense = '.,;:!?'.repeat(prose.length / 6);
      manager.editSummaryText(target.id, prose, { by: 'operator' }, { apply: true, dropResponseContent: true });
      const proseCost = strategy.price(target.id);
      manager.presentRows([]);
      const late = manager.addMessage('User', [{ type: 'text', text: 'a row to let go of' }]);
      manager.presentRows([late]);
      const store = manager.getStore();
      const summariesId = `${NS}/autobio:summaries`;
      store.setStateJson(summariesId, (store.getStateJson(summariesId) as SummaryEntry[]).map((s) => (s.id === target.id ? { ...s, content: dense } : s)));
      manager.retractRows([late]);
      for (let i = 0; i < 50 && manager.getSummary(target.id)?.content !== dense; i++) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(manager.getSummary(target.id)?.content, dense, 'setup: the let-go took up the stored summaries');
      assert.notEqual(strategy.freshPrice(target.id), proseCost, 'setup: the two texts price apart');
      assert.equal(strategy.price(target.id), strategy.freshPrice(target.id));
    } finally {
      manager.close();
    }
  });

  it('checks the invocation whole before anything is opened', async () => {
    const nowhere = join(dir, 'no-such-store');
    for (const [args, message] of [
      [['install', nowhere], /the subcommand comes first/],
      [['edit', nowhere, '--namespace', NS, '--id', 'L1-0', '--body-file', 'x', '--by', 'me', '--force'], /unknown option --force for edit/],
      [['edit', nowhere, '--namespace', NS, '--id', 'L1-0', '--body-file', 'x'], /edit needs --by/],
      [['import', nowhere, '--namespace', NS, '--descriptor', 'd', '--body-file', 'x', '--by', 'a', '--by', 'b'], /option given twice: --by/],
      [['export-request', nowhere, '--namespace', NS, '--out', 'o', '--model', 'm', '--participant', 'p'], /one of --level and --chunk/],
      [['export-request', nowhere, '--namespace', NS, '--level', '1', '--out', 'o', '--model', 'm', '--participant', 'p'], /2 or above/],
      [['export-request', nowhere, '--namespace', NS, '--level', '2', '--out', 'o', '--model', 'm', '--participant', 'p', '--apply'], /unknown option --apply/],
    ] as Array<[string[], RegExp]>) {
      const result = await run(args);
      assert.equal(result.code, 1, args.join(' '));
      assert.match(result.stderr, message);
      assert.doesNotMatch(result.stderr, /Store not found/);
    }
    assert.equal(existsSync(nowhere), false);
  });
});

describe('planSummaryEdit', () => {
  function summary(id: string, level: number, sourceIds: string[], carriedFrom?: string): SummaryEntry {
    return {
      id, level, content: `the text of ${id}`, tokens: 5, sourceLevel: level - 1, sourceIds,
      sourceRange: { first: sourceIds[0]!, last: sourceIds[sourceIds.length - 1]! }, created: 0,
      ...(carriedFrom !== undefined ? { carriedFrom } : {}),
    };
  }

  it('lets a carrier whose carried summary is gone be edited, since a compile reads its own text', () => {
    const carrier = summary('L2-1', 2, ['L1-gone'], 'L1-gone');
    const plan = planSummaryEdit([carrier], carrier.id, 'By hand.');
    assert.ok(plan, 'the carrier is planned');
    assert.deepEqual(plan.refusals, []);
  });

  it('names the lowest summary still held where a chain of carriers has lost its bottom', () => {
    const middle = summary('L2-1', 2, ['L1-gone'], 'L1-gone');
    const upper = summary('L3-1', 3, [middle.id], middle.id);
    assert.deepEqual(planSummaryEdit([middle, upper], upper.id, 'By hand.')?.refusals, [{ code: 'CARRIED_SUMMARY_TARGET', authoritativeSummaryId: middle.id }]);
    assert.deepEqual(planSummaryEdit([middle, upper], middle.id, 'By hand.')?.refusals, [], 'the middle carrier renders its own text');
  });
});
