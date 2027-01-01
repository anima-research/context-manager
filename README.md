# context-manager

`@animalabs/context-manager` keeps an LLM agent's conversation history and compiles it into the messages for each model call, within a token budget. Every message is stored in a [Chronicle](https://github.com/anima-research/chronicle) store, and a strategy decides what each compile sends. The autobiographical strategy folds older history into summaries in the agent's own words, written by the model you name, so a long-running agent's messages stay in the store while each compile fits its budget.

It's part of the Connectome ecosystem, with [chronicle](https://github.com/anima-research/chronicle), [membrane](https://github.com/antra-tess/membrane), [agent-framework](https://github.com/anima-research/agent-framework) and [connectome-host](https://github.com/anima-research/connectome-host). agent-framework opens one `ContextManager` for each agent on its shared Chronicle store, under the namespace `agents/<name>`. It compiles each request from that manager and calls `tick()` to run compression. Compiled messages are membrane's `NormalizedMessage`s, and the strategy writes summaries through membrane.

## Install

```bash
npm install @animalabs/context-manager
```

It needs Node 22.12 or later, as its `package.json` declares, and depends on `@animalabs/chronicle` and `@animalabs/membrane`. To compress with the autobiographical strategy you'll construct a `Membrane` yourself, so install `@animalabs/membrane` alongside it.

## Quick start

```ts
import { ContextManager, PassthroughStrategy } from '@animalabs/context-manager';

// Opens the Chronicle store at this path, creating it if it doesn't exist.
const manager = await ContextManager.open({
  path: './agent-store',
  strategy: new PassthroughStrategy(),
});

manager.addMessage('User', [{ type: 'text', text: 'Hello!' }]);
manager.addMessage('Claude', [{ type: 'text', text: 'Hi. What are we working on?' }]);

const { messages, systemInjections } = await manager.compile({
  maxTokens: 100_000, // the whole window, the response included
  reserveForResponse: 4_000,
});
// `messages` go into a membrane request. Injections you pass to compile() as
// its second argument with position 'system' come back in `systemInjections`,
// as content blocks for your system prompt.

manager.close();
```

To use a store your application already holds, pass it as `store` (a Chronicle `JsStore`) instead of `path`. Your application then closes it. Several managers can share one store. `namespace` gives each its own context log and strategy state, summaries included, and `isolate: true` with a `namespace` gives it its own messages too.

## Strategies

| Strategy | What a compile sends |
|---|---|
| `PassthroughStrategy` (the default) | Every message in the agent's window: every message as stored, until a host presents rows (below). When they don't all fit, the most recent ones that do, starting where every tool result they hold has its call. Where the newest message answers a tool call in an earlier message, it counts with every message back to that call, or to an earlier one where pairs overlap, and when those don't fit together, the compile refuses with `OverBudgetError`, except a dry one. Any other newest message that doesn't fit leaves a request with no message, unless the agent's window holds system changes: then that refuses too. A tool result whose call isn't before it in the window is left out, and a message that held nothing else sends `[tool call omitted]`. |
| `WindowedPassthroughStrategy` | Every message since an anchor, without compression, and back to the calls the tool results in it answer. A tool result whose call isn't before it in the window is left out, and a message that held nothing else sends `[tool call omitted]`. The anchor moves forward in coarse jumps when the window outgrows the budget, or wherever `setAnchor` puts it. Between moves the window only grows at its end, which keeps the compiled prefix stable for the provider's prompt cache, apart from images it strips past its live-image limits, rows taken out of the window (`retractRows`, a removal), which change the prefix from that row on, a message edited (`editMessage`), which changes the bytes at its place, and a tool result stored for a call before the window's start, which moves the start back to that call or earlier. Once a host presents rows (below), the anchor is a place in the agent's window rather than a sequence, so a row presented after it is in the window wherever the record has it. |
| `AutobiographicalStrategy` | Recent messages as they are, and older history as summaries the agent's model writes, merged into higher levels as they accumulate. |
| `KnowledgeStrategy` | An `AutobiographicalStrategy` for knowledge-extraction work. It chunks at phase transitions, compresses each phase with its own prompts, and keeps unresolved leads across levels. |

## The autobiographical strategy

```ts
import { Membrane, AnthropicAdapter } from '@animalabs/membrane';
import { ContextManager, AutobiographicalStrategy } from '@animalabs/context-manager';

const manager = await ContextManager.open({
  path: './agent-store',
  // The strategy writes summaries through this membrane. The adapter reads
  // ANTHROPIC_API_KEY unless you pass { apiKey }.
  membrane: new Membrane(new AnthropicAdapter()),
  strategy: new AutobiographicalStrategy({
    // Required: the model whose voice the summaries are in.
    compressionModel: 'claude-sonnet-4-5',
  }),
});

manager.addMessage('User', [{ type: 'text', text: 'Hello!' }]);
// ...more messages as the conversation goes...

await manager.tick(); // compresses the next waiting chunk or merge, if any
const { messages } = await manager.compile({ maxTokens: 200_000, reserveForResponse: 8_000 });

manager.close();
```

How it works, with each option's default in parentheses:
- The newest `recentWindowTokens` (30,000) stay raw. Older messages are cut into chunks of about `targetChunkTokens` (3,000), at message boundaries. Give compile a budget with room for the raw window and the summaries. A compile that can't fit is refused with `OverBudgetError`.
- Each `tick()` does at most one piece of compression work: it compresses the next waiting chunk, or else runs the next waiting merge. With adaptive resolution, a waiting merge goes first when it would free more of the context than the next chunk's summary, as the chunk would be sent; a merge whose last attempt failed lets one chunk go first, then competes again, and one that waits on a hold keeps its place. So call it regularly, for instance after each turn. For a chunk, the strategy asks `compressionModel`, through membrane, what it recalls from that part of the conversation. The answer is a level-1 summary, which takes the chunk's place in compiled context. Set `autoTickOnNewMessage: true` (false) to start a tick in the background each time rows enter or leave the agent's window instead of calling `tick()` yourself: at each new message while the window is the record, and, once a host presents, at each `presentRows` and each call that takes rows out (`retractRows`, a removal, `retractRemoved`, `retractAbsentRows`; see [One record, a window per agent](#one-record-a-window-per-agent)).
- `compressionModel` has no default. Without it, the strategy refuses to write summaries, because a substitute model writing in the agent's voice would corrupt the record. Without a membrane, `tick()` only logs a warning.
- A summary renders where its messages were, as a short exchange: a `Context Manager` turn with a header such as `[Recall L1-3]`, answered with the summary in a turn from `summaryParticipant` (`Claude`). With adaptive resolution (below), the `Context Manager` turn holds `summaryContextLabel` ("What do you remember from earlier?") instead. Either can name the tools called in the rounds the summary stands in for, with `{tools}` (see `summaryContextLabel`).
- Summaries merge into one a level up once `mergeThreshold` (6) of them sit unmerged together at the newest end of a level, taking one fewer where that would leave a single summary behind (the whole run, where one fewer would be a group of one, as at a threshold of 2). An older run that can't grow, cut off by a hole such as a chunk the summarizer refused, merges once it holds two, in even groups that leave none of it alone. A group whose merge still fails after `mergeAttemptLimit` (5) attempts (refused, cut off, empty, an error) is quarantined, and sooner where a provider's policy block ends its attempts: its summaries stay unmerged in the agent's context, and merges form around them. The last of those attempts at a refused group carries its summaries alone, so a group refused for the history before it merges there. If the summaries alone are refused too, later compression requests leave them out, as they leave out a quarantined chunk, and the group gets up to three more tries alone on each model. The first is due when the next merge lands on `compressionModel`, or at once when the model, the system prompt, the tools or the merge instruction change. After a refused try, the next is due when a merge lands after 50 more summaries for the second try, or 400 for the third; a change of the prompt, the tools or the instruction makes it due at the next landing instead. A policy block uses up the tries on that model. After the third, the group stays out until the model changes or the records are cleared. With `compressionMergeSplitFallback: true` (false), a group refused alone is also tried in smaller parts, so the summaries the summarizer accepts merge and only the rest stay quarantined. The strategy's `clearMergeQuarantine` clears the records: a group that still stands as it was is queued again, and the others return to normal merge formation. With `hierarchical` (true) set to false, they stay at one level.
- `headWindowTokens` (0) keeps the start of the conversation raw as well, for instructions that should stay verbatim.
- Both windows are counted in tokens at the live calibration multiplier, and chunks are only cut outside them, so chunk records say where each window's edge was when they were cut. The edges hold there through a recalibration: the head ends at the first message a chunk owns while that keeps it between half and twice its setting, and the recent window starts after the last while that leaves it at least half its setting. Past that the token count decides, so a `recentWindowTokens` or `headWindowTokens` raised to more than twice what the chunks left takes effect at once and sends the newly covered messages raw; a smaller raise of `recentWindowTokens` fills from new messages, and a smaller change of `headWindowTokens` moves nothing.
- With `adaptiveResolution: true` (false), each compile chooses how deeply to fold each part of history to fit the budget. `foldingStrategy` names the solver: `flat-profile` (the default), `oldest-first`, `kv-stable` or `kv-unified`. `kv-unified` needs an explicit `kvUnified` policy.

With a strategy that supports them, as this one does, the manager also offers:
- `pinRange` and `markDocument` keep messages at their place in the conversation, raw by default. A pin that sets `level` or `maxLevel` holds its messages at that level, or no deeper than it, only with `adaptiveResolution` and the `kv-stable` or `kv-unified` solver. A level is reached only once compression and merging produce it: until then, `kv-unified` holds a message at the deepest level below the pinned one that a summary over it supplies, raw when none does, and logs that it does, unless another constraint on the message, such as a lock at another level, rules that out. A message of system changes stays raw whatever the pins. Under the other solvers, and without adaptive resolution, the pin keeps them raw. Under adaptive resolution, a pin or mark on any part of a long message stored in parts covers the whole message, in what the agent is sent, in compression and in the summarizer's prompt alike, less a part locked with `lockChunk` outside the span its ids name. As with any pin, a chunk recorded before it keeps its messages, so compression can still summarize those parts while the agent is sent them raw. Under `kv-stable`, a pin with `level` (not `maxLevel`) holds whole each summary it reaches, so a locked part that shares a summary with a part the pin covers renders at the level the pin holds that summary at. A compile whose budget can't hold the raw pins beside the rest refuses with `OverBudgetError`; where the adaptive plan's middle is over the budget, its message and `diagnostics.rawPins` name each pin keeping raw tokens in that middle. A new raw pin or mark that covers only one half of a tool call and its result is widened when it is made, like a single range pin over both: it includes the messages between them and follows the other pairs it meets, up to 7 messages per pair and 7 extra messages at each end. `listPins` shows the stored range, and one `unpin` removes it. A positive effective bound (a valid `level`, otherwise a valid `maxLevel`) keeps the named ids under every solver, since a later solver may honor that bound in place of an overlapping raw pin. A bound of 0, or none, allows widening. A document mark uses the same range rules as a pin. Pin after the calls and results are visible to the strategy (after `presentRows`, when used). If a message a raw pin names isn't visible, the pin keeps the named ids and logs a warning. Otherwise it widens for the pairs it finds, and still warns about a call or result whose other half is out of reach, not visible or behind a message locked with `lockChunk`. Later arrivals don't extend it: remove it and pin again. Pinning each half separately can work for two that are far apart. A lock stored under adaptive resolution isn't seen by a pin made without it. If either end of a range leaves the view, the range stops applying, though `listPins` still lists it, and presenting an end again can stretch it. Pins stored by earlier versions stay as they are. `KnowledgeStrategy` doesn't widen new pins, but still reads ranges already stored in the same namespace, including widened ones. `listPins` and `unpin` manage the pins.
- `holdCompression` keeps messages out of compression until `releaseCompression`, or until an optional `timeoutMs` passes, for content you'll still edit. Holds live in memory, so a reopened manager starts with none, and a hold that's never released stalls compression of everything after it.
- `searchSummaries`, `getSummary` and `getSummariesInRange` read the summaries, for memory tools an agent can call.
- `setToolDefinitions` and `setSystemPrompt` give the summarizer's calls the agent's own tools and system prompt. A chunk whose messages hold tool calls or results waits to be compressed until tool definitions are set.
- `getRenderStats` reports how much of the last compile was raw and how much was summaries, with counts for levels 1 to 3. It's `null` until a live compile has run since the strategy loaded its branch, which opening the store, `setStrategy()` and a branch switch each do; a dry compile or preview leaves it as it was. Each compile's result carries its own as `renderStats`, so a dry compile (`dryRun`) shows the composition of the request it built without sending it. Given the request's overhead as compile's `requestOverhead` option (`{ system, tools, messages }`, where `messages` holds the content of each message the request sends besides the context and its injections, such as a tool result added after the compile, priced as the context prices the same blocks sent whole), the render stats also report what the request carries besides the context, as `request`: the overhead's price and the message-position injections', in the units of `total`. The overhead's system prompt is the one the request sends, with the system-position injections passed to the same compile appended: the compile hands those back unchanged and prices none of them. The compile selects the same with or without it, unless it's also given `requestLimitTokens`, and refuses an overhead whose tool definitions can't be serialised as JSON before selecting anything.

Given `requestLimitTokens`, the most the provider takes in one request, a successful compile keeps the estimated request total within it: the context, the message injections, the overhead and the budget's `reserveForResponse`, in the units of `total`, with the strategy's over-budget grace counted, and, while the autobiographical strategy's multiplier is provisional, priced at the calibration's `ceiling`. The stock strategies use the limit to constrain selection. The autobiographical strategy reports the limit as `request.limitTokens`. It reports the remaining context allowance as `request.allowanceTokens` only when that allowance lowers the selection target or hard rejection bound; otherwise the field is omitted. It refuses with an `OverBudgetError` where the limit leaves the context no room, or where its estimated request would still pass it. The passthrough strategies use the store's estimator because they don't calibrate. A limit needs `requestOverhead`, and one without it, or one that isn't a positive finite number, is refused before selecting anything. Every calibration in the render stats also reports `ceiling`, the largest multiplier the strategy applies. After selection, the manager also checks the estimated request total and throws `OverBudgetError` if it exceeds the limit, even if a dry passthrough select returned over-limit entries.

For a model that binds each signed thinking block to the request it was minted in, pass `{ thinkingBinding: { binds: true, dropBlock, participant }, identity }` as compile's third argument, with `participant` the name the model's own replies are stored under and `identity` digests of the request's system text, tools, model and the rest of its head. The compile then leaves out the thinking such a model can no longer take, against a per-branch record of the last request the branch sent, and says what it newly left out in `thinkingStrip`. Once the branch has a record, a reply keeps its thinking at the compile after it's stored only if the host has noted it with `noteRequestSent(rows, identity, compileId)`, naming the `provenance.compileId` of the compile its stream was built from: as it sends each later round of a stream, the ids of the stored messages the request carried after the compiled ones, every round's so far, in order, and once the stream has ended, those and its last reply's, with `{ unstored: true }` for a row it can't vouch was carried or returned as stored. A host that doesn't call it loses each reply's thinking at the compile after it's stored, and is never refused for it. Under the drop control, a host that notes the stored replies whose thinking the provider set aside, with `noteThinkingDropped(messageIds, compileId)` under the same compile id, has them left out from the next compile on, so a block the provider can't take goes out only in the requests of the stream it was set aside in, not in every later compile's, and `thinkingStrip` doesn't report them, unless a committing compile came between that didn't leave their thinking out. While one of a branch's requests is still streaming, compile for that branch with `binds` only with `dryRun`: a committing compile with `binds` makes that stream's later notes vouch for nothing (see `SelectOptions.thinkingBinding` in `src/types/strategy.ts`).

Every option is documented on `AutobiographicalConfig` in `src/types/strategy.ts`.

### Compression instruction templates

See [compression instruction templates](docs/compression-instructions.md) for
JSON-compatible per-phase customization, defaults, hook precedence, and host
recipe wiring requirements.

## One record, a window per agent

Several managers can read one record: agents that share the un-namespaced message slot, or one that merges another's slot with `auxiliaryMessageViews`. The record keeps every row in the order it arrived. Each manager also has a window, the rows its agent was shown in the order it was shown them, and its strategy and compiles read that. Until a host's first `presentRows` (`presentRows([])` included) or a `retractRows` that names a row, a manager's window is the record itself, as it always was. Once a host calls `presentRows(ids)`, the window grows only by presentation: a host presents an agent's own rows as it writes them and another writer's at the agent's turn start or tool boundary, so each compile sends the order the agent's requests carried. The first call writes the window down as it stands; a host starts each agent's window at boot with `presentRows([])`. The write-down is one record, and so are the rows of each `presentRows` call and the tombstones of each `retractRows` call (in legacy mode a `retractRows` writes the window down first, as a record of its own). A write of several items goes in through chronicle's identity-stamped batched append (`appendManyToStateJsonWithIdentity`, chronicle 0.6.0 on, which context-manager requires: a manager over a store handle without it is refused at open, before any record changes), and a write of one item through the single form. The store keeps or loses such a record whole, so `branchAt` of a row a `presentRows` call after the write-down presented cuts after the whole call (a row the write-down entered is cut at its own sequence, a body stored as shards at its last shard's, and one the window doesn't hold at its own sequence: see Branches); the first batched record moves the store to chronicle's MANIFEST version 2, which older chronicle releases refuse to open (see the changelog). `retractRows` takes rows out (in legacy mode it writes the window down first, unless it names none), `getUnpresentedMessages` lists the rows that arrived and weren't presented (with `{ afterSequence }`, only those stored after a sequence), `ordinalOf` gives a row's place in the window, which never moves, and `windowStatusOf` says where a row stands: `'in'` the window, `'out'` of it, `'undone'`, or `'absent'` from the record. A removal through another manager isn't heard: `retractRemoved(ids)` takes the rows it removed out of this window, and `retractAbsentRows()` takes out every row the window holds that the record no longer does, for a host's boot pass; each tells this manager's strategy, so a folding reader unfolds the removed rows as the remover's strategy did. A strategy hears rows as they enter the window through `onPresented`: at each add while the window is the record, at `presentRows` once a host presents, so the autobiographical strategy chunks and compresses only what its agent was shown. It hears rows leave through `onRetracted`: at `retractRows`, at a removal once a host presents, and at `retractRemoved` and `retractAbsentRows`, where a row the store no longer holds comes by its id alone (`info.ids`), so the autobiographical strategy drops the summaries over an undone turn's rows and over removed rows and folds again what they kept, and a redo renders each row once. Should the strategy never hear a row go (the process stopped between the window's tombstone and the strategy's own writes, or a manager whose strategy has no `onRetracted` took the row out), its next open, once a host presents, repairs what it kept (not in an `auditOnly` open; the demote only under `topologyPolicy: 'reject'`, the default): it lets go of what covers a row still out of the window, and demotes a summary that the new place of a row presented again leaves non-contiguous, rather than refusing the store. See `src/window-index.ts`.

## Branches

Chronicle keeps the store's history, so a conversation can branch. `branchAt(messageId)` creates a branch as of a message, and `switchBranch(name)` moves to it. `fork()` creates a branch at the current head and switches to it. The strategy's state, summaries included, follows the branch, and so does each window: a branch starts with the window as it stood at its branch point. Once a host presents rows, `branchAt` cuts a row the window holds at the write that presented it, and never before its body's last shard's own sequence, so the new branch's window holds the row and its record the whole body; `branchSequenceOf(messageId)` gives the sequence it cuts at without making the branch. A row the window doesn't hold, a retracted one included, is cut at its own sequence, not at a write that presented it before, as every row is in legacy mode. A row the window holds from its write-down was in the window from its own write, so it is cut at its own sequence too, and the new branch is in legacy mode, its window the record up to the row. A body stored as shards that the write-down entered is cut at its last shard, though, where legacy mode cuts at the shard named, such as the first. `derive()` carries the window too, whatever the strategy's derivation manifest names. Its `atSequence` is cut as given, so once a host presents, give it a presentation boundary, such as `currentSequence()` read after a `presentRows`: a cut at the own sequence of a row stored after the window was written down leaves that row out of the child's window. A row stored before the write-down was in the window from its own write, so a cut at its sequence leaves the child in legacy mode, its window the record, which holds the row.

## Inspecting and repairing stores

Among other tools, `scripts/` holds ones for inspecting and repairing stores. For example, `inspect-store.ts` writes out a store's messages, summary tree and resolutions, `audit-topology.ts` checks that each summary covers a contiguous run of messages, and `repair-topology.ts` plans a repair for one that doesn't, which it applies with `--apply`. Opening a store takes its lock and can write to it, so run them on a stopped agent's store or on a copy. `scripts/README.md` shows how to compile a script and describes several of them.

## Design notes

`docs/` holds the design behind the strategies. These are good places to start:
- [`adaptive-resolution-design.md`](docs/adaptive-resolution-design.md): adaptive resolution and its solvers.
- [`kv-stable-context-control.md`](docs/kv-stable-context-control.md): the `kv-stable` solver.
- [`unified-solve-design.md`](docs/unified-solve-design.md): the `kv-unified` solver.
- [`compression-recall-curve-fallback-spec.md`](docs/compression-recall-curve-fallback-spec.md): what compression does when the model refuses a request.
- [`memory-tools-design.md`](docs/memory-tools-design.md): memory tools for agents.

## Development

```bash
npm ci
npm test           # builds, then runs the compiled tests in dist/
npm run typecheck
```

[CONTRIBUTING.md](CONTRIBUTING.md) covers how changes land, what a pull request should contain, changelog fragments and releases. [CHANGELOG.md](CHANGELOG.md) lists what each release changed.

## License

MIT, as `package.json` declares.

See [selected L1 quarantine waiver](docs/keyed-compression-quarantine.md) for the optional
metadata-only inspection and generation-fenced library capability.
