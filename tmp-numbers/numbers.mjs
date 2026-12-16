// Temporary: before/after numbers for two PRs on the same synthetic stores.
// node --expose-gc numbers.mjs <phase> <build dir> <store> [n]
import { cpSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [phase, build, storePath, arg, mode] = process.argv.slice(2);
const { JsStore } = createRequire(resolve(build, 'package.json'))('@animalabs/chronicle');
const { AutobiographicalStrategy, PassthroughStrategy, ContextManager } = await import(pathToFileURL(resolve(build, 'dist/src/index.js')).href);
const SUMMARIES = 'agent/autobio:summaries';
const FOLDING = { compressionModel: 'mock', targetChunkTokens: 200, recentWindowTokens: 300, headWindowTokens: 0, mergeThreshold: 3 };
const text = (t) => ({ type: 'text', text: t });
const membrane = { complete: async () => ({ stopReason: 'end_turn', content: [text('[summary] ' + 'mem '.repeat(400))], usage: { input_tokens: 10, output_tokens: 10 } }) };
console.error = console.warn = () => {};
const folding = (at) => ContextManager.open({ ...at, namespace: 'agent', strategy: new AutobiographicalStrategy(FOLDING), membrane });
const now = () => performance.now();
const round = (x, d = 1) => Number(x.toFixed(d));
const mb = (bytes) => round(bytes / 1e6, 2);
const out = (row) => console.log(JSON.stringify({ phase, build: build.split('/').pop(), ...row }));
const memory = () => { for (let i = 0; i < 4; i++) globalThis.gc(); const m = process.memoryUsage(); return { heapMB: mb(m.heapUsed), externalMB: mb(m.external), rssMB: mb(m.rss) }; };

if (phase === 'make-folded') {
  const count = Number(arg);
  const cm = await folding({ path: storePath });
  cm.presentRows([]);
  for (let i = 0; i < count; i++) {
    cm.presentRows([cm.addMessage(i % 2 ? 'Claude' : 'User', [text(`TAG${i} ` + 'word '.repeat(60))])]);
    if (i % 200 === 199) for (let k = 0; k < 5000 && !cm.isReady(); k++) await cm.tick();
  }
  for (let k = 0; k < 20000 && !cm.isReady(); k++) await cm.tick();
  out({ ready: cm.isReady(), messages: count, summaries: cm.getStore().getStateLen(SUMMARIES), summariesMB: mb(JSON.stringify(cm.getStore().getStateJson(SUMMARIES)).length) });
  cm.close();
} else if (phase === 'letgo') {
  const copy = `${storePath}-${process.pid}`;
  cpSync(storePath, copy, { recursive: true });
  const cm = await folding({ path: copy });
  const store = cm.getStore();
  const log = () => { store.sync(); return statSync(join(copy, 'records.log')).size; };
  const rows = cm.getPresentedMessages().map((m) => m.id);
  const removals = Number(arg);
  const step = Math.floor((rows.length * 0.9) / removals);
  const before = log();
  const start = now();
  if (mode === 'onecall') cm.retractRows(rows.slice(300, 300 + removals));
  else for (let i = 0; i < removals; i++) cm.retractRows([rows[i * step]]);
  const ms = now() - start;
  const grew = log() - before;
  const summariesMB = mb(JSON.stringify(store.getStateJson(SUMMARIES)).length);
  cm.close();
  // A cold read of what the removals left, then a whole open.
  let t = now();
  const cold = JsStore.openOrCreate({ path: copy });
  const openStoreMs = now() - t;
  t = now();
  cold.getStateJson(SUMMARIES);
  const firstReadMs = now() - t;
  cold.close();
  t = now();
  const again = await folding({ path: copy });
  const openManagerMs = now() - t;
  again.close();
  rmSync(copy, { recursive: true, force: true });
  out({ mode: mode ?? 'one by one', removals, totalMs: round(ms), logMB: mb(grew), logKBPerRemoval: round(grew / removals / 1e3), msPerRemoval: round(ms / removals), summariesMB, openStoreMs: round(openStoreMs), firstReadMs: round(firstReadMs), openManagerMs: round(openManagerMs) });
} else if (phase === 'held') {
  // Is what ten whole writes leave in memory given back once the event loop turns?
  const copy = `${storePath}-${process.pid}`;
  cpSync(storePath, copy, { recursive: true });
  const status = (field) => round(Number(new RegExp(`${field}:\\s+(\\d+)`).exec(readFileSync('/proc/self/status', 'utf8'))[1]) / 1e3, 0);
  const collect = () => { for (let i = 0; i < 4; i++) globalThis.Bun ? Bun.gc(true) : globalThis.gc(); };
  const turn = () => new Promise((done) => setTimeout(done, 20));
  const cm = await folding({ path: copy });
  const rows = cm.getPresentedMessages().map((m) => m.id);
  await turn(); collect();
  const row = { runtime: globalThis.Bun ? 'bun' : 'node', mode: arg, before: status('VmRSS') };
  for (let i = 0; i < 10; i++) { cm.retractRows([rows[100 + i * 40]]); if (arg === 'turns') await turn(); }
  row.after = status('VmRSS'); row.peak = status('VmHWM');
  collect(); row.afterGc = status('VmRSS');
  for (let i = 0; i < 5; i++) { await turn(); collect(); }
  row.afterTurnsAndGc = status('VmRSS');
  cm.close();
  rmSync(copy, { recursive: true, force: true });
  out(row);
} else if (phase === 'inflate') {
  // Pads every summary's text so that the stored list is `arg` MB, as a long-lived agent's is.
  const store = JsStore.openOrCreate({ path: storePath });
  const list = store.getStateJson(SUMMARIES);
  const each = Math.floor((Number(arg) * 1e6) / list.length);
  let seed = 1;
  const word = () => ((seed = (seed * 48271) % 2147483647)).toString(36);
  for (const s of list) { const words = []; for (let n = 0; n < each;) { const w = word(); words.push(w); n += w.length + 1; } s.content = words.join(' '); }
  store.setStateJson(SUMMARIES, list);
  out({ summaries: list.length, summariesMB: mb(JSON.stringify(list).length) });
  store.close();
} else if (phase === 'peak') {
  // The most memory the process ever held: by the open, by one removal, by ten.
  const copy = `${storePath}-${process.pid}`;
  cpSync(storePath, copy, { recursive: true });
  const peak = () => round(process.resourceUsage().maxRSS / 1e3, 0);
  const cm = await folding({ path: copy });
  const store = cm.getStore();
  const log = () => { store.sync(); return statSync(join(copy, 'records.log')).size; };
  const rows = cm.getPresentedMessages().map((m) => m.id);
  const openPeakMB = peak();
  if (arg === 'compress') {
    // What a running agent does: a few new messages, then the compressions they make due.
    let wholeReads = 0;
    const read = store.getStateJson;
    store.getStateJson = function (id) { if (id === SUMMARIES) wholeReads++; return read.call(this, id); };
    const started = now();
    for (let i = 0; i < 12; i++) cm.presentRows([cm.addMessage(i % 2 ? 'Claude' : 'User', [text(`NEW${i} ` + 'word '.repeat(60))])]);
    let ticks = 0;
    for (; ticks < 500 && !cm.isReady(); ticks++) await cm.tick();
    const row = { mode: 'compress', openPeakMB, compressPeakMB: peak(), wholeReads, ticks, ready: cm.isReady(), ms: round(now() - started, 0) };
    cm.close();
    rmSync(copy, { recursive: true, force: true });
    out(row);
    process.exit(0);
  }
  let wholeReads = 0;
  const whole = store.getStateJson;
  store.getStateJson = function (id) { if (id === SUMMARIES) wholeReads++; return whole.call(this, id); };
  const before = log();
  const t = now();
  cm.retractRows([rows[100]]);
  const oneMs = now() - t;
  const onePeakMB = peak();
  for (let i = 1; i < 10; i++) cm.retractRows([rows[100 + i * 40]]);
  const tenPeakMB = peak();
  const logMB = mb(log() - before);
  const settled = memory();
  for (let i = 0; i < 5; i++) await new Promise((done) => setImmediate(done));
  const turned = memory();
  cm.close();
  rmSync(copy, { recursive: true, force: true });
  out({ openPeakMB, onePeakMB, tenPeakMB, wholeReads, afterGc: settled, afterTurnsAndGc: turned, oneRemovalMs: round(oneMs), logMBForTen: logMB });
} else if (phase === 'make-history') {
  const cm = await ContextManager.open({ path: storePath, strategy: new PassthroughStrategy() });
  for (let i = 0; i < Number(arg); i++) cm.addMessage(i % 2 ? 'Claude' : 'User', [text(`TAG${i} ` + `word${i % 97} `.repeat(220))]);
  out({ messages: cm.getMessageCount(), slotMB: mb(JSON.stringify(cm.getStore().getStateJson('messages')).length) });
  cm.close();
} else if (phase === 'history') {
  const managers = Number(arg);
  const store = JsStore.openOrCreate({ path: storePath });
  const base = memory();
  const cms = [];
  let t = now();
  for (let i = 0; i < managers; i++) cms.push(await ContextManager.open({ store, strategy: new PassthroughStrategy() }));
  for (const cm of cms) cm.getAllMessages();
  const readMs = now() - t;
  const read = memory();
  const old = cms[0].getAllMessages()[10].id;
  for (const cm of cms) cm.getMessage(old);
  const looked = memory();
  // An append through the first manager, then every manager reads its history: a turn's shape.
  t = now();
  for (let i = 0; i < 100; i++) {
    cms[0].addMessage('User', [text(`turn ${i}`)]);
    for (const cm of cms) cm.getAllMessages();
  }
  const turnMs = (now() - t) / 100;
  t = now();
  const edited = cms[0].getAllMessages()[20].id;
  for (let i = 0; i < 10; i++) {
    cms[0].editMessage(edited, [text(`edit ${i}`)]);
    for (const cm of cms) cm.getAllMessages();
  }
  const editMs = (now() - t) / 10;
  const end = memory();
  const over = (m) => ({ heapMB: round(m.heapMB - base.heapMB), rssMB: round(m.rssMB - base.rssMB) });
  out({ managers, readMs: round(readMs), read: over(read), afterOldLookup: over(looked), end: over(end), appendAndReadMs: round(turnMs, 2), editAndReadMs: round(editMs, 2) });
  store.close();
}
