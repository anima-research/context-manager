// Checks that a strategy which uses the summary list it holds, instead of
// reading the stored one each time, does what it did before (#595), over
// generated histories with a scripted model: nothing is sent anywhere.
//
//   npm run build
//   node bench/held-lists/held-lists-bench.mjs trees <other built tree> [--seeds 200] [--from 1]
//   node bench/held-lists/held-lists-bench.mjs managers [--seeds 400] [--from 1]
//
// `trees` runs each history on this checkout and on another one, such as a
// built `git worktree` of the merge base, each in its own process. It compares
// every model request, every compiled context, the message of every error, and
// after every step the bytes of every stored state on the current branch. It
// also counts the whole reads of the summary list. `compiles` are the attempts,
// `compiled` those that returned a context.
//
// `managers` runs two managers on one store and branch, on this checkout, in
// turn and during each other's model calls, with edits, removals, forks,
// reloads, foreign writes, refused writes, writes that land and then throw,
// and failed reads. Each time a strategy takes its own list for the store's
// (heldList), the two are compared. While a summary is being written, memory
// has the change and the store not yet, so of that one only the id is compared.
// `compares` includes one for each manager after each step.
//
// In `trees` a seed gives the same history each time. In `managers` about one in
// twenty varies a little, since calls overlap. The exit code is 1 on a difference.
// Not covered: a real model or store, and a chronicle that reports item places.
// `trees` leaves out texts with half a surrogate pair, where #595 differs on
// purpose, and a reload or another manager's write during a model call.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const SELF = fileURLToPath(import.meta.url);
const HERE = resolve(SELF, '../../..');
const SUMMARIES = 'default/autobio:summaries';
const MODES = [{}, { adaptiveResolution: true, foldingStrategy: 'oldest-first' }, { adaptiveResolution: true, foldingStrategy: 'kv-stable' }];

const { values, positionals: [what, other] } = parseArgs({ allowPositionals: true, options: { seeds: { type: 'string' }, from: { type: 'string', default: '1' } } });
const seeds = Number(values.seeds ?? (what === 'managers' ? 400 : 200));
const from = Number(values.from);
if (!['trees', 'managers', 'run'].includes(what) || (what !== 'managers' && !other) || ![seeds, from, from + seeds].every(Number.isSafeInteger) || seeds < 1) {
  console.error('usage: held-lists-bench.mjs trees <other built tree> | managers  [--seeds n] [--from n]');
  process.exit(2);
}

const say = console.log.bind(console);
const sha = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);

/** Leaves out what differs between two runs on one tree: a compile's duration and id, and when its branch was made. */
const sameEachRun = (key, value) => (['compileMs', 'compileId'].includes(key) ? undefined : key === 'branch' ? { id: value?.id, name: value?.name } : value);

function random(seed) { // mulberry32
  let a = seed * 0x9e3779b9 | 0;
  const next = () => {
    a = a + 0x6d2b79f5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
  return { below: (n) => Math.floor(next() * n), often: (p) => next() < p, pick: (list) => list[Math.floor(next() * list.length)] };
}

/** The answer depends on the request alone, so both trees get the same one: a summary, a refusal, a cut-off answer or an error. */
function scripted(events, counts, halves) {
  return { complete: async (request) => {
    const asked = sha(JSON.stringify(request));
    const roll = parseInt(asked.slice(0, 6), 16) % 100;
    events.push(['request', asked]);
    counts.calls++;
    await new Promise(setImmediate);
    if (roll < 4) throw new Error('scripted provider error');
    if (roll < 30) { counts.refused++; return { content: [], stopReason: 'refusal', usage: { inputTokens: 80, outputTokens: 0 } }; }
    const text = `Summary ${asked}: ${'something was decided. '.repeat(3)}${halves && roll < 45 ? '\ud83d' : ''}`;
    return { content: [{ type: 'text', text }], stopReason: roll < 34 ? 'max_tokens' : 'end_turn', usage: { inputTokens: 80, outputTokens: 20 } };
  } };
}

async function history(cm, seed, dir, managersOnOneStore) {
  const r = random(seed);
  const events = [];
  const counts = { calls: 0, refused: 0, removals: 0, edits: 0, compiles: 0, compiled: 0, wholeReads: 0, compares: 0, faults: 0, foreign: 0, threw: 0 };
  const config = {
    compressionModel: 'scripted', hierarchical: true, mergeThreshold: 2 + r.below(2), targetChunkTokens: 100, compressionRefusalCurveFallbacks: 1 + r.below(3),
    headWindowTokens: 0, recentWindowTokens: r.pick([0, 150]), l1HoldbackChunks: 0, minChunkCharsForLLM: 0, autoTickOnNewMessage: false, ...MODES[seed % MODES.length],
  };
  let step = 0;
  const membrane = scripted(events, counts, managersOnOneStore);
  const strategies = [];
  const make = (slot) => {
    const strategy = new cm.AutobiographicalStrategy(config);
    if (managersOnOneStore) watch(strategy);
    return strategies[slot] = strategy;
  };
  let store;
  let readState; // the store's own calls, neither counted nor made to fail
  const watch = (strategy) => {
    let writing;
    const { heldList, writeStoredSummary } = strategy;
    strategy.writeStoredSummary = function (entry, ...rest) {
      writing = entry;
      try { return writeStoredSummary.call(this, entry, ...rest); } finally { writing = undefined; }
    };
    strategy.heldList = function (stateId, mirror) {
      const held = heldList.call(this, stateId, mirror);
      if (!held || stateId !== SUMMARIES) return held;
      counts.compares++;
      const stored = JSON.parse(readState(SUMMARIES)?.toString('utf8') ?? '[]');
      const mine = JSON.parse(JSON.stringify(mirror));
      const at = writing ? mirror.indexOf(writing) : -1;
      if (at >= 0 && stored[at]?.id === mine[at].id) stored[at] = mine[at];
      if (!isDeepStrictEqual(mine, stored)) events.push(['difference', `seed ${seed}, step ${step}: memory is taken for the stored list, and differs from it`]);
      return held;
    };
  };

  const managers = [await cm.ContextManager.open({ path: join(dir, `store-${seed}`), strategy: make(0), membrane })];
  store = managers[0].getStore();
  readState = store.getState.bind(store);
  const readJson = store.getStateJson.bind(store);
  store.getStateJson = (id) => { if (id === SUMMARIES) counts.wholeReads++; return readJson(id); };
  if (managersOnOneStore) managers.push(await cm.ContextManager.open({ store, strategy: make(1), membrane }));
  const root = store.currentBranch().name;

  /** The next call of one of the store's methods on the summary list throws, before or after it did its work. */
  const fault = () => {
    const name = r.pick(['appendToStateJson', 'editStateItem', 'setStateJson', 'redactStateItems', 'getStateJson', 'getStateLen', 'getStateItemJson']);
    const landed = r.often(0.5);
    const real = store[name];
    store[name] = (id, ...rest) => {
      if (id !== SUMMARIES) return real.call(store, id, ...rest);
      store[name] = real;
      counts.faults++;
      if (landed) real.call(store, id, ...rest);
      throw new Error('scripted store error');
    };
    return () => { store[name] = real; };
  };
  const foreign = () => {
    const rows = readJson(SUMMARIES);
    if (!Array.isArray(rows) || rows.length === 0) return;
    counts.foreign++;
    const at = r.below(rows.length);
    if (r.often(0.5)) rows[at] = { ...rows[at], content: `written elsewhere at step ${step}` };
    else rows.splice(at, 0, { ...rows[at], id: `L9-${900 + step}`, level: 9, sourceLevel: 8, sourceIds: ['gone'], content: 'x' });
    store.setStateJson(SUMMARIES, rows);
  };

  const act = async (slot) => {
    const manager = managers[slot];
    const messages = manager.getPresentedMessages();
    const at = r.below(100);
    if (at < 35 || messages.length < 8) {
      for (let i = 2 + r.below(8); i > 0; i--) manager.addMessage(i % 2 ? 'Claude' : 'User', [{ type: 'text', text: `step ${step}, message ${i}: ${'a considered sentence. '.repeat(3 + r.below(14))}` }]);
    }
    else if (at < 47) { counts.compiles++; events.push(['compile', sha(JSON.stringify(await manager.compile({ maxTokens: r.pick([1_500, 20_000]), reserveForResponse: 200 }), sameEachRun))]); counts.compiled++; }
    else if (at < 62) {
      counts.removals++;
      const row = r.below(messages.length);
      if (r.often(0.5)) manager.removeMessages(messages[row].id, messages[Math.min(messages.length - 1, row + r.below(3))].id);
      else manager.retractRows(messages.slice(row, row + 1 + r.below(3)).map(({ id }) => id), { undone: true });
    }
    else if (at < 72) {
      const summary = r.pick(strategies[slot].summaries);
      if (summary) { counts.edits++; manager.editSummaryText(summary.id, `edited at step ${step} ${managersOnOneStore && r.often(0.3) ? '\udc00' : ''}`, { by: 'bench' }, { apply: true }); }
    }
    else if (at < 77) await manager.setStrategy(make(slot));
    else if (at < 81) await manager.fork(`side-${step}`);
    else if (at < 84) await manager.switchBranch(root);
    for (let i = r.pick([0, 2, 12, 40]); i > 0 && !manager.isReady(); i--) await manager.tick();
  };
  const tried = (run) => run.catch((error) => { counts.threw++; events.push(['threw', String(error?.message)]); return error; });
  /** A step of one of the two managers. One left behind by the other's fork refuses everything until it loads again. */
  const either = async () => {
    const slot = r.below(2);
    const error = await tried(act(slot));
    if (/initialization/.test(error?.message)) await tried(managers[slot].setStrategy(make(slot)));
  };

  for (; step < 40; step++) {
    clock += 60_000;
    if (!managersOnOneStore) await tried(act(0));
    else {
      const restore = r.often(0.3) ? fault() : undefined;
      if (r.often(0.05)) try { foreign(); } catch { /* the scripted store error */ }
      const first = either();
      if (r.often(0.3)) { await new Promise(setImmediate); await either(); }
      await first;
      restore?.();
      for (const strategy of strategies) strategy.heldList(SUMMARIES, strategy.summaries);
    }
    if (!managersOnOneStore) for (const id of store.listStates().map((state) => state.id).sort()) events.push([`stored ${id}`, sha(readState(id) ?? 'none')]);
  }
  for (const manager of managers.reverse()) manager.close();
  return { seed, counts, events };
}

let clock = Date.UTC(2026, 0, 1);
async function runHere(tree, managersOnOneStore, each) {
  const cm = await import(pathToFileURL(join(tree, 'dist/src/index.js')).href);
  Date.now = () => clock; // so that both trees stamp the same times
  for (const method of ['log', 'warn', 'error']) console[method] = () => {};
  const dir = mkdtempSync(join(tmpdir(), 'cm-held-lists-'));
  try {
    for (let seed = from; seed < from + seeds; seed++) {
      clock = Date.UTC(2026, 0, 1);
      each(await history(cm, seed, dir, managersOnOneStore));
      rmSync(join(dir, `store-${seed}`), { recursive: true, force: true });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Each history of `tree`, run in a process of its own. */
async function* historiesOf(tree) {
  const child = spawn(process.execPath, [SELF, 'run', resolve(tree), '--seeds', String(seeds), '--from', String(from)], { stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = new Promise((done) => child.on('close', done));
  let text = '';
  for await (const part of child.stdout.setEncoding('utf8')) {
    const lines = (text += part).split('\n');
    text = lines.pop();
    for (const line of lines) yield JSON.parse(line);
  }
  if (await ended !== 0) throw new Error(`the run on ${tree} failed`);
}

const add = (total, counts) => { for (const [name, n] of Object.entries(counts)) total[name] = (total[name] ?? 0) + n; return total; };

if (what === 'run') await runHere(other, false, (done) => say(JSON.stringify(done)));
else if (what === 'managers') {
  const total = {};
  let differences = 0;
  await runHere(HERE, true, ({ counts, events }) => {
    add(total, counts);
    const found = events.filter(([kind]) => kind === 'difference');
    if (found.length > 0 && differences < 10) say(found[0][1]);
    differences += found.length;
  });
  say(`${seeds} histories, two managers on one store: ${differences} differences in ${total.compares} compares`);
  say(JSON.stringify(total));
  process.exitCode = differences > 0 ? 1 : 0;
} else {
  const totals = [{}, {}];
  let differ = 0;
  let compared = 0;
  const theirs = historiesOf(other);
  for await (const mine of historiesOf(HERE)) {
    const { value } = await theirs.next();
    add(totals[0], mine.counts);
    add(totals[1], value.counts);
    const at = mine.events.findIndex((event, i) => !isDeepStrictEqual(event, value.events[i]));
    compared += mine.events.length;
    if (at < 0 && mine.events.length === value.events.length) continue;
    if (differ++ < 10) say(`seed ${mine.seed} differs at event ${at < 0 ? mine.events.length : at}: ${mine.events[at]} here, ${value.events[at]} there`);
  }
  await theirs.next();
  say(`${seeds} histories on both trees: ${differ} differ, in ${compared} requests, compiled contexts, stored states and errors compared`);
  say(`here:  ${JSON.stringify(totals[0])}\nthere: ${JSON.stringify(totals[1])}`);
  process.exitCode = differ > 0 ? 1 : 0;
}
