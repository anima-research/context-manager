#!/usr/bin/env node
import { parseArgs } from 'node:util';

import { MODES, runStore, sweepSeed } from '../test/_harness/sweep.js';

const { values } = parseArgs({ options: {
  seeds: { type: 'string', default: '100' },
  from: { type: 'string', default: '1' },
  mode: { type: 'string', default: '' },
  store: { type: 'string' },
} });

if (values.store !== undefined) {
  const { found } = await runStore(JSON.parse(values.store));
  for (const { tracker, kind, step, detail } of found) console.log(`${tracker}: ${kind}\n  step ${step}, ${detail}`);
  process.exit(found.length > 0 ? 1 : 0);
}

const [first, seeds] = [Number(values.from), Number(values.seeds)];
const modes = [...MODES.keys()].filter((mode) => mode.includes(values.mode));
if (!Number.isInteger(first) || !(seeds > 0) || modes.length === 0) {
  console.error(`usage: sweep-invariants [--seeds 100] [--from 1] [--mode <part of a name>] [--store '<json>']\nmodes: ${[...MODES.keys()].join(', ')}`);
  process.exit(2);
}

const started = Date.now();
const alarms = { lines: 0, runs: 0 };
const known = new Map<string, number>();
const failures = new Set<string>();
for (let seed = first; seed < first + seeds; seed++) {
  for (const mode of modes) {
    const report = await sweepSeed(seed, mode);
    for (const kind of report.known) known.set(kind, (known.get(kind) ?? 0) + 1);
    alarms.lines += report.alarmLines;
    if (report.alarmLines > 0) alarms.runs++;
    if (report.failure === undefined) continue;
    failures.add(`${seed} ${mode}`);
    console.log(`${report.failure}\n`);
  }
}
console.log(`${seeds * modes.length} runs in ${Math.round((Date.now() - started) / 1000)} s, ${failures.size} with a new failure`);
for (const [kind, runs] of [...known].sort((a, b) => b[1] - a[1])) console.log(`  known, in ${runs} runs: ${kind}`);
console.log(`  alarms the strategies logged: ${alarms.lines}, in ${alarms.runs} runs`);
process.exitCode = failures.size > 0 ? 1 : 0;
