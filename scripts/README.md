# Adaptive-resolution migration scripts

## migrate-llr.ts

Migrate an llr-format JSON transcript (`{ model, messages: [...] }`) into a
fresh chronicle using the adaptive-resolution strategy. Compiles probes at
several budgets to demonstrate picker behavior.

```bash
# Mock LLM (fast, no API calls)
node dist/scripts/migrate-llr.js <input.json> <store-path>

# Real LLM (requires ANTHROPIC_API_KEY)
node dist/scripts/migrate-llr.js <input.json> <store-path> --real
```

## reopen-test.ts

Open an existing chronicle twice and verify adaptive state persists
identically across the close/reopen.

```bash
node dist/scripts/reopen-test.js <store-path>
```

`npm run build` compiles both, with the other TypeScript scripts in
`scripts/`, into `dist/scripts/`, using the project's own `tsconfig.json`:

```bash
npm run build
```

## records-log-bytes-by-state.py

Stream a Chronicle `records.log` and print bytes per state, per (state,
operation) and per UTC day, without opening the store. Use it when a store is
larger than its content explains (#148).

```bash
python3 scripts/records-log-bytes-by-state.py <store-dir-or-records.log> [--top 25]
```

## sweep-invariants.ts

Run generated stores through every strategy and folding mode, with a scripted
summarizer, and check three invariants at every step: every later chunk
compresses (#456), every request keeps a call and its results together (#457),
and every request, a summarizer's too, goes out as it was handed over, and a
compiled one costs what the strategy priced it at, within a few tokens a block
and 1% (#459). What main breaks today is listed by cause in
`test/_harness/sweep-known-failures.ts`. A failure with any other cause, or a
crash, prints its seed, the shortest steps found and the command that runs them.
The default, 100 seeds in 12 modes, takes about four minutes. The summary ends
with the alarms the strategies logged, such as the overlap guard's; each is
judged like any other failure.

```bash
node dist/scripts/sweep-invariants.js --seeds 200
node dist/scripts/sweep-invariants.js --from 7 --seeds 1 --mode kv-stable
node dist/scripts/sweep-invariants.js --store '<json>'
```
