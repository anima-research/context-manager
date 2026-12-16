// Memory of the steps of a start and of one compression, on a synthetic store.
//   bun peak.mjs make | gc | nogc    (SRC = the context-manager checkout, STORE = the store)
import { readFileSync, writeFileSync } from 'node:fs';
import { heapStats } from 'bun:jsc';
const { ContextManager, AutobiographicalStrategy, PassthroughStrategy } = await import(`${process.env.SRC}/src/index.ts`);
const mode = process.argv[2], path = process.env.STORE, N = Number(process.env.N ?? 20_000);
const out = console.log.bind(console); for (const k of ['log', 'warn', 'error']) console[k] = () => {};
const kb = (k) => Number(readFileSync('/proc/self/status', 'utf8').match(new RegExp(`${k}:\\s+(\\d+)`))[1]) / 1024;
const heap = () => heapStats().heapSize / 1e6;
let seed = 7; const rand = (n) => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) % n;
const WORDS = 'the agent context cache prefix token compress memory chunk summary message query response result tool alpha beta gamma'.split(' ');
const text = (chars) => { let s = rand(3) ? '' : 'a — b '; while (s.length < chars) s += WORDS[rand(WORDS.length)] + ' '; return s; };
let made = 0;
const membrane = { complete: async () => ({ content: [{ type: 'text', text: `I remember span ${++made}: — ${text(4000)}` }], stopReason: 'end_turn', usage: { inputTokens: 200_000, outputTokens: 1000 } }) };
const strategy = () => new AutobiographicalStrategy({
  adaptiveResolution: true, hierarchical: true, autoTickOnNewMessage: false, enforceBudget: true, compressionModel: 'mock', summaryParticipant: 'Agent',
  headWindowTokens: 4_000, recentWindowTokens: 113_446, maxMessageTokens: 10_000, foldingStrategy: 'kv-unified', compressionContextBudgetTokens: 300_000,
  kvUnified: {
    policy: {
      alpha: 0.7, budgetLowRatio: 0.6, budgetHighRatio: 0.85, budgetUnderLambda: 1_000, budgetOverLambda: 4_000,
      cacheLambda: 1, cacheScale: 100_000, cacheReadPrice: 0.1, cacheWritePrice: 2,
      continuityLambda: 1, continuityScale: 100_000, continuityRecencyHalfLifeTokens: 100_000, continuityRecencyFloor: 0.2,
      continuityStableHalfLife: 16, continuityStableFloor: 0.25,
    },
    tokenBucketSize: 50_000, continuityBucketSize: 50_000, fidelityBucketSize: 100_000, labelCeiling: 100_000,
    adoptEpsilon: 3_000, treeifyNonContiguousSummaries: false, preserveGapBearingSummaries: false, hysteresisCertificate: true,
  },
});
const add = (cm, i) => cm.addMessage(i % 2 ? 'Agent' : 'user', [{ type: 'text', text: `m${i} ${text(200 + rand(3000))}` }]);
if (mode === 'make') {
  const plain = await ContextManager.open({ path, strategy: new PassthroughStrategy() });
  for (let i = 0; i < N; i++) add(plain, i);
  plain.close();
  const cm = await ContextManager.open({ path, strategy: strategy(), membrane }); const t = Date.now();
  for (let quiet = 0; quiet < 3 && Date.now() - t < 25 * 60e3;) { const b = made; await cm.tick(); quiet = made === b ? quiet + 1 : 0; }
  out(`MADE ${N} messages, ${made} model calls in ${((Date.now() - t) / 1000).toFixed(0)} s`); cm.close(); process.exit(0);
}
seed = 99;
const live = strategy(), marks = [];
const step = async (name, run) => {
  if (mode === 'gc') { Bun.gc(true); await Bun.sleep(1200); writeFileSync('/proc/self/clear_refs', '5'); }
  const r = kb('VmRSS'), h = heap(), t = performance.now(); await run(); const ms = performance.now() - t;
  out(`${mode.toUpperCase().padEnd(5)} ${name.padEnd(34)} ${ms.toFixed(0).padStart(6)} ms  rss ${r.toFixed(0)} -> peak ${kb('VmHWM').toFixed(0)}, end ${kb('VmRSS').toFixed(0)} MB  heap ${h.toFixed(0)} -> ${heap().toFixed(0)} MB`);
};
let cm;
await step('open', async () => { cm = await ContextManager.open({ path, strategy: live, membrane }); });
out(`SHAPE summaries ${live.summaries.length}, ${(JSON.stringify(live.summaries).length / 1e6).toFixed(1)} MB as JSON, records ${live.chunkRecords.length}`);
await step('compile', () => cm.compile({ maxTokens: 300_000, reserveForResponse: 16_384 }));
let at = N, arrive = false, reads = 0, readMs = 0, again = 0, againMs = 0, againMb = 0, ticks = 0;
{ const real = membrane.complete; membrane.complete = async (...a) => { if (arrive) { arrive = false; add(cm, at++); } return real(...a); }; }
const store = cm.getStore(), get = store.getStateJson.bind(store);
store.getStateJson = (id) => { const t = performance.now(); const v = get(id); if (id.endsWith('autobio:summaries')) { reads++; readMs += performance.now() - t; } return v; };
const take = live.takeUpSpanLetGoElsewhere;
live.takeUpSpanLetGoElsewhere = function (...a) { const r = kb('VmRSS'), t = performance.now(); const took = take.apply(this, a); if (took) { again++; againMs += performance.now() - t; againMb += kb('VmRSS') - r; } return took; };
const idle = async () => { for (let k = 0; k < 200 && (live.compressionQueue.length || live.mergeQueue.length); k++) { await cm.tick(); ticks++; } };
await step('ticks until idle', idle);
const zero = made; reads = readMs = again = againMs = againMb = ticks = 0;
await step('5 chunks, a message during each', async () => { for (let round = 0; round < 5; round++) { for (let k = 0; k < 400 && !live.compressionQueue.length; k++) add(cm, at++); arrive = true; await idle(); } });
out(`   model calls ${made - zero}, ticks ${ticks}, whole reads of the summaries ${reads} (${readMs.toFixed(0)} ms)`);
out(`   taken up again ${again} times: ${againMs.toFixed(0)} ms, ${againMb.toFixed(0)} MB`);
const shape = live.summaries.map((s) => [s.id, s.level, s.sourceIds, s.mergedInto, s.content]);
out(`   summaries now ${shape.length}, hash ${Bun.hash(JSON.stringify(shape)).toString(16)}, unfinished records ${live.chunkRecords.filter((r) => !r.compressed).length}`);
process.exit(0);
