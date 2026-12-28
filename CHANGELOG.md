# Changelog

Notable changes to `@animalabs/context-manager`, loosely following
[Keep a Changelog](https://keepachangelog.com/). Entries land with the change
that causes them, as fragment files in [`changelog.d/`](changelog.d/) that are
folded into a version section at release time — see
[CONTRIBUTING.md](CONTRIBUTING.md#changelog).

Releases up to and including 0.6.2 predate this file; for their contents see
`git log` and the
[releases page](https://github.com/anima-research/context-manager/releases).

## Unreleased

## 0.30.2 — 2026-12-21

### Changed

- **Hosts:** context-manager accepts `@animalabs/chronicle`
  `^0.6.0 || ^0.7.0 || ^0.8.0 || ^0.9.0` (was `^0.6.0 || ^0.7.0 || ^0.8.0`),
  so a host whose own chronicle is 0.9.0 shares it with context-manager, where
  before context-manager installed its own 0.8 beside it. A lockfile's 0.6,
  0.7 or 0.8 is still admitted. A host with no chronicle of its own now gets
  0.9.0 on a fresh install, where it got 0.8. chronicle 0.9.0's store opens
  both ways with older releases. Its breaking changes reach the history
  queries (`queryStateIndexRange`, `queryStateIndexEq`,
  `getStateIndexValueCounts`): they now throw where the log can't be read,
  and a range query with a NaN bound is an error. context-manager's handling
  of a `null` answer (register the field again, ask once more) is unchanged.
  The full notes are in
  [chronicle 0.9.0's release](https://github.com/anima-research/chronicle/releases/tag/v0.9.0).

- The kv-unified receipt (format 3) no longer rewrites the whole leaf table on
  every accepted call: the table moves to `<ns>/kvunified:presentation-leaf-base`,
  written at compaction and when a chain has no base there yet. Formats 1 and 2
  still load. If another instance on the namespace has replaced a receipt's
  base, the store reopens with a fresh chain and logs an error. To go
  back to a release without this, stop the host and set
  `<ns>/kvunified:presentation-receipt` to null in every namespace on every
  branch. Otherwise releases from 0.14.0 refuse the receipt at load, and earlier
  ones load it as an empty leaf table. Clearing does not reach history: a
  rollback or a child agent that starts from an earlier point meets the format-3
  receipt again, with the same result.

- `getCompressionDebt` (asked on every `/healthz`) no longer rescans every
  chunk for the held-back edge while the chunk list and store order are
  unchanged, and one compression shares a single read of the persisted
  summary list per slot head (`findExactL1`,
  `persistedCanonicalSummariesById`) instead of re-reading it whole.

### Fixed

- **Under `foldingStrategy: 'kv-stable'`, the shape prior now measures age in lengths of the attended tail alone, as `docs/kv-stable-context-control.md` describes it.** It used to count the head and every chunk pinned raw as well. So a store with a head window outside the tail, or with pins kept raw outside it, gave some of its other chunks shallower soft fold-depth caps than the same store with those chunks locked raw instead. Such stores can now plan differently wherever the shape prior binds.

- `kv-unified`: a compile whose subtree search meets many exact ties no longer
  builds a text and a map over the whole history for each tied label, which
  could take tens of seconds and gigabytes on a long history (#541). The cuts
  chosen are the same.

- Pressure relief no longer drops a merge group that includes a summary
  carried up a level by `carryStrandedSummaries`. kv-unified now prices such
  a member over the summary it carries, at the carry's level, and requests
  the merge under the group's own ids. `latentDemand.standsFor` is the new
  option the host uses to supply that mapping. A group whose member the
  planner can't find is still dropped.

## 0.30.1 — 2026-12-14

### Changed

- A branch switch to a branch whose messages slot sits at the same chain
  head as the materialized cache (a branch cut at the newest message, as a
  suppress or fork cuts one) keeps the cache instead of re-reading the whole
  slot: 1.3-1.9 s of blocked event loop per switch on a 275k-message store.

## 0.30.0 — 2026-12-10

### Breaking

- **Host strategy authors:** `CompressionQuarantineRecordView.recordedCategory`
  widens from `null` to `string | null`. It reads `cyber` on a record a
  provider's policy block ended, and `null` otherwise. **Migration:** code
  that assigned the field's type to a `null`-only slot, or narrowed on it,
  needs updating. **Unchanged:** the view's other fields, including
  `recordedProvider`, which stays `null`; records written before this
  version, which read `null`; and records of a model's own refusal.

### Changed

- A provider's policy block of an L1 or merge compression request (membrane's
  error with `providerErrorCode` `cyber_policy`, typed `safety`,
  `invalid_request` or `unknown`) is now a refusal of category `cyber`, not a
  provider error or a transient failure (#516). The blocked model is not sent
  that chunk or merge again, best-effort, while the block is recorded, and the
  work goes to `compressionFallbackModel` on its normal ladder. Models are
  compared as configured strings, and a merge's block is recorded against
  its rung's configured model, so a `prepareCompressionRequest` override that
  rewrites the model can send the merge to the model that blocked it. With no
  fallback, a fallback equal to the blocked model, or a fallback that blocks
  too, the work is quarantined: an L1 record's `recordedCategory` and a merge
  record's `lastRefusalCategory` read `cyber`. A model's own refusal is
  handled as before, and so is a transition summary
  (`generateTransitionSummary`, as `resetHeadWindow` asks for one): its block
  reaches the caller unchanged, with no fallback, and the next one goes to the
  compression model again.
  - **What a block can cost.** After a block, the fallback runs the same full
    ladder the compression model would, on the content the provider just
    blocked: the canonical request and its tool-call retries, recall variants,
    tool-prose hoists, a carrier-stripped resend of each request the transport
    rejects for its reasoning blocks, source-only-final, split pieces and the
    plain-prose resend of an answer that strips to empty. So the fallback's
    sends for one blocked chunk are those of a full ladder, not one or two,
    and can reach dozens. As an example of a bad configuration, one observed
    schedule made 48 sends (the blocked one included) with three admitted
    recall variants, both tool-prose hoists, split with placeholders at the
    default cap of 40 split calls, and every answer a refusal; other outcomes
    can send more. A block from the fallback ends its sends, best-effort (see
    the known limits below), and the work is quarantined. Before this change
    the same `invalid_request` was an ordinary provider error, and its ladder
    ended after the canonical and source-only-final requests. For a merge,
    `mergeAttemptLimit` counts its rejected attempts on the fallback, not its
    sends. Each run of the merge sends its request and,
    if the transport rejects the reasoning it carries, that request once more
    without it. A transient provider failure (a 529, a timeout) pauses the
    lane, and the same request is sent again on a later tick; it counts a
    rejected attempt only if it persists on that merge while other compression
    lands on its route, so these resends are not bounded by
    `mergeAttemptLimit`. But a fallback failure that holds the model past the
    lane's longest backoff (a `retry-after` over ten minutes) pauses nothing
    and is not resent: it counts one rejected attempt and quarantines the
    merge at once. Nothing counts these sends or caps them across chunks.
    The fallback goes through the same membrane as the compression model, so
    it is on another account only if the host's adapter routes that model to
    other credentials, and the first-party hosts don't: there, a
    policy-sensitive chunk can be resent many times on the account that was
    blocked, and the provider's revocation risk falls on that account.
  - **How long the block is recorded.** For an L1, with the chunk's ladder
    progress, through its quarantine. The chunk's model is chosen from the
    blocks of all its families, and each family that runs while a block is
    recorded copies it, so the block lasts while any family of the chunk
    records it. A family's record goes when the chunk mints, when the
    progress sweep finds it 30 days old or its span paid off, or when that
    family's quarantine is cleared (by an operator or by the paid-off sweep).
    Clearing one family's quarantine leaves a block another family recorded.
    Clearing every quarantine record can leave it too: the family that met
    the compression model's block and handed the chunk to the fallback, or
    one a transient failure stopped, has no quarantine to clear and keeps its
    record. For a merge, on its queue entry, until the entry leaves the queue.
    Clearing a merge's quarantine forgets the block, and the group is sent to
    the configured models again.
  - **Known limits.** Merges are not coalesced across instances. With two
    instances on one store, both can send the head merge to the compression
    model; when the first one's block moves the entry to the fallback, the
    second one's late block of the same model quarantines the group, and its
    warning names the fallback as the model that blocked. In one observed
    schedule the late block came before the fallback was asked, so the
    fallback never saw the request; that is not a guarantee, and the fallback
    can be asked, and refuse, before the late block lands. Nothing more goes to
    the blocked model; the cost is a quarantine to clear, and clearing it
    forgets the block. An L1 block is noted against the model read through
    its error object, so a host that rejects two concurrent calls with one
    error object can have a block recorded against the other call's model,
    and the model that blocked can be sent the chunk again.
  - **What a host sees.** The in-band block (typed `unknown`) no longer
    pauses the compression lane: the work moves to the fallback or is
    quarantined. A merge moved by a block gets `mergeAttemptLimit` attempts
    on the fallback, not the single fallback attempt given after refusals.
    A long hold of the fallback model on work a block moved there pauses no
    lane, as on the fallback-model rung: it decides the L1 rung it met, and
    quarantines the merge at once.
    An L1 or merge the fallback writes stores no reasoning blocks
    (`responseContent`), since the fallback signed them. The L1 quarantine
    alarm's text changed: it now says that clearing a record a policy block
    ended forgets that family's block, on every host, block or not.
  - **Persisted state.** New optional fields: `blockedModels` in L1 family
    progress, `blockedModel` on merge queue entries, `category` on L1
    quarantine records and `lastRefusalCategory` on merge quarantine
    records. Older versions ignore them, so an L1 can be sent to the blocked
    model again at once, and they may drop the fields on a rewrite. An older
    version reads a merge a block moved (`fallbackModel` with its attempts
    reset) as on its one fallback attempt, and sends that request to the
    fallback up to `mergeAttemptLimit` times before the quarantine.

- When no current cut fits the nominal budget, kv-unified can request legal
  merges estimated to lower the token floor, including under grace and in a
  production-budget shadow pick. Set `kvUnified.pressureMergeMaxCandidates`
  to cap the evaluations per pick (default 16) or to 0 to turn pressure
  merges off. Feasible-cut welfare, the selected cut and the rejection
  bound are unchanged. Queued work is not a guarantee of eventual fit.

- **Host operators:** Hierarchical merges now recheck live leaf ownership,
  durable lineage and holds before sending, retrying or landing a merge.
  Sources whose ownership cannot be proved are logged and skipped; healthy
  adjacent runs can still merge. Historical child order is accepted if
  surviving ownership proves it. A refused queued merge may appear in
  `getMergeQuarantineStatus()` as `lineage_unverifiable` (degraded debt, not
  a crossed-node refusal); a geometry violation can still report
  `critical`. Inspect the source IDs and restore a verifiable view or
  repair the source data if needed. Use `clearMergeQuarantine` to dismiss
  a reviewed record; clearing it does not bypass authorization. A refusal
  does not alter rendering, stored summaries or their lineage.
- Unprovable roots also stay out of carries, stray lists and repair projections.
  Merge selection excludes conflicting roots by name and can regroup their
  neighbours; superseded L1s cannot authorize coverage. Standing merge
  refusals trigger archive sweeps on the alarm interval, not on every tick.
- Knowledge merge discovery reads the current message order. It checks L1
  generations in the summary archive, so a change in semantic chunk
  boundaries alone does not disqualify an otherwise valid L1.

## 0.29.0 — 2026-11-28

### Breaking

- **Hosts matching adaptive plan-check refusal text or relying on dry compile
  outcomes:** replace matches on “Adaptive picker exhausted” or “still exceed”
  for this refusal with the prefix `Adaptive plan check (` (#496). Prefer `instanceof OverBudgetError`
  with `diagnostics.solver !== undefined` for plan checks, and the class alone
  for budget refusals generally. Other refusals keep their text and diagnostics;
  keep any existing non-plan matches. The error class, `budget`, `actual`,
  and clearance advice are unchanged.
  - The message starts with the solver and the plan's token count and hard
    budget so they survive excerpting. The plan-only `pickerExhausted`
    (printed as `exhausted=`) preserves a supplied solver flag; otherwise
    it means no production was requested and the applied tokens are above
    the soft target. It is not proof that nothing remains to fold.
  - Only kv-unified reports `labelCeilingFallback` (#252), and the message
    prints it only when true. It identifies a minimum-token cut taken after
    hitting the search ceiling, not the reason for refusal. For example,
    with zero grace and no request limit, a 100.25-token cut can fit a
    100.5-token solve budget but exceed the floored rejection bound of 100,
    yielding a true fallback flag with false exhaustion.
  - Dry compiles used to bypass the adaptive plan check. With an over-budget
    plan, a dry compile could succeed if the emitted context fit, refuse at
    emission with an estimator-drift label (#300), or refuse at a different
    gate, such as tool-pairing repair. A dry compile can now refuse at the
    plan check with the plan's token figures and solver diagnostics instead.
    Catch `OverBudgetError` from dry compiles even if those calls previously
    succeeded, or use `previewContext` and inspect `fits`. If matching refusal
    text, handle the plan-check prefix as well as any still-applicable non-plan
    matches. On a final budget refusal, `previewContext` reports `fits: false`
    without `entries` or `stats`, even with `render: true`.
  - A dry plan-check refusal can now trigger a provisional-calibration retry
    at multiplier 1. If the retry passes the remaining gates, the dry compile
    returns normally; otherwise the final refusal stands. Without an
    eligible retry, the first refusal stands. If a stub-room retry's plan
    exceeds its reduced budget, dry compilation throws the original stub
    refusal, as live compilation does. A preview reports that original
    refusal and its fitting plan's exhaustion flag.
  - If a live compile's dry leave probe fails the plan check, the fallback
    warning now includes the bounded plan-check error instead of the fixed
    “its plan is over the budget” explanation.

- **Strategy subclass authors:** `AutobiographicalStrategy` reserves two new
  protected hook names, `getCompressionOpening` and
  `getSourceMergeInstruction`; rename any member of your own with one of
  these names before upgrading. Overrides now receive optional arguments the
  base class always passes on their paths: `getMergeInstruction` and
  `getReadingMergeInstruction` the shown source level as a final argument,
  and, when building the canonical L1 request, `separateRecallAnswers` a
  second `recallHeadersEnd` and `applyMintCacheSeams` a fourth
  `recallPairsEnd`. An override of either of the last two that calls `super`
  without the bound reads recall pairs through the whole request, as before.

### Added

- Opt-in compression attempt logs add an `admission` breakdown for gated
  recall expansions and both tool-prose hoists that answer, are deterministically
  rejected by the provider, or are rejected by the admission gate. The breakdown
  includes the base rung, provider input tokens (or unknown), accounting source,
  added sent-form tokens, bounded input, output reserve, admitted total and budget.
  Source-only-final accounting is distinguished from canonical accounting.
- Provider-rejected hoists and rejected canonical-stage, source-only-final and
  split-part requests now emit attempt traces. Provider-rejection traces describe
  the request handed to Membrane, including a carrier-stripped retry when used;
  if it cannot be serialized, the trace can instead report the planned request
  as `planned-fallback`. Admission rejections report the planned request with
  zero call latency. Interrupted calls do not emit an attempt or admission trace.
- **Compression log consumers:** `compression:canonical-rejected` now carries the
  rejected stage's attempt trace when available and the durable outcome otherwise.
  Use `curveLabel` to identify the stage; the trace's request hash can differ
  from the planned-rung hash in the durable outcome.
- Set `CONTEXT_MANAGER_COMPRESSION_LOG` before compression starts and keep it
  fixed until compression finishes. Changing it mid-run can omit parts of the
  trace.

- Add a JSON-compatible `compressionInstructions` option to
  `AutobiographicalStrategy`: per-phase templates (`opening`, `chunk`,
  `witnessedChunk`, `readingChunk`, `merge`, `witnessedMerge`, `readingMerge`,
  `transition`) with a fixed set of placeholders, validated at construction.
  Omitting the option, `{}`, or `preset: 'default'` keeps today's requests
  byte-for-byte. See `docs/compression-instructions.md`.
  - Export `validateCompressionInstructions` and the `CompressionInstructions`,
    `CompressionInstructionTemplates` and `CompressionInstructionValues` types.
    Validation errors are `TypeError`s that name only an allowlisted path and
    reason, never a supplied value, key or placeholder name. Combining a
    nonempty `witnessedInstruction` with `templates.witnessedChunk` throws
    `Conflicting witnessed instruction configuration` at construction; an
    empty `witnessedInstruction` is ignored.
  - New protected hooks for subclass authors: `getCompressionOpening`, and
    `getSourceMergeInstruction` for the source-level merge retry (its base
    implementation uses `merge`/`witnessedMerge`, ignoring reading mode).
  - With a custom `opening` (any configured `templates.opening`, even one
    equal to the built-in text, or a `getCompressionOpening` override
    returning other text), L1 requests read a recall pair only when its
    header and answer both lie before the opening, for the resume separator,
    the cache seams and the refusal-curve retry. The zero-recall surgery
    script refuses a `strategyConfig` that sets `templates.opening`. The
    autobiographical drain and external-memory scripts forward
    `compressionInstructions` from their recipes; hosts must forward and
    validate the option themselves.

- **A memory whose text was written outside the strategy's own compression
  calls can be installed or edited**, for work the provider refuses on every
  attempt. `scripts/external-memory.ts` does it on a stopped resident's
  store, a dry run unless `--apply` is given:
  - `export-request` writes the request the strategy would send now for one
    piece of work, the next merge into a level or the L1 of a chunk record
    (quarantined or not), with a descriptor of the work. Nothing is sent or
    written to the memory: work the strategy would only reach by changing
    its own state first (say a group with a held source, which it would
    skip, queuing the merge beside it) is refused, and the change isn't
    made.
  - `import` installs a text as the summary of that work, and only while the
    strategy would still do the same work and builds the same request for
    it (the descriptor carries the request's sha256): the tree's shape stays
    the strategy's, and a text written for a request whose history or
    recalled memories have changed since is refused. A dry run builds the
    request and makes the same checks. The text takes the place of the
    provider's answer, so the summary is written as a native one is
    (lineage, its sources' parent, the chunk record, tokens stamped from the
    text, the quarantine of its chunk or merge paid off). It is stored as
    the file holds it, less the whitespace that ends it: no thinking wrapper
    is read out of it as out of a model's answer. It carries no reasoning.
  - `edit` replaces the text of one summary by id, with the file's text
    stored the same way: lineage untouched, tokens stamped from the new
    text, and what described the call that wrote the old text dropped (its
    verbatim response blocks, its `provenance`, its split-stitch record).
    The summaries merged over the old text are reported and left as they
    are.

  `SummaryEntry.external` (`{ by, at, note?, requestHash? }`, optional)
  records who supplied such a text, and for an installed one the sha256 of
  the request it answers. An entry that has it has no `provenance`, which
  stays what it was: the record of a model's accepted answer. Entries
  without `external` are unchanged, nothing renders it and no selection
  reads it. The operations are also methods:
  `ContextManager.exportMemoryRequest`, `importExternalMemory` and
  `editSummaryText`, over the strategy's methods of the same names
  (`isExternalMemoryStrategy`), with the types `MemoryWorkItem`,
  `MemoryWorkTarget`, `ExternalMemoryProvenance` and `SummaryTextEdit`. They
  are for a resident that isn't running, called with no tick or other
  compression in progress on the manager: none waits for compression in
  flight, or is kept apart from it.

- Add optional metadata-only inspection and generation/load-bound single-key L1
  compression-quarantine waiver APIs on the loaded autobiographical strategy,
  through `inspectCompressionRefusalQuarantine` and
  `releaseCompressionRefusalQuarantine`, with explicit stale/unreadable/legacy
  outcomes. Export `isKeyedCompressionQuarantineStrategy` for feature detection
  and the `KeyedCompressionQuarantineStrategy`, `CompressionQuarantineBinding`,
  `CompressionQuarantineRecordView`, `CompressionQuarantineInspection`,
  `CompressionQuarantineReleaseSelection` and `CompressionQuarantineReleaseResult`
  types. The capability guard accepts ordinary or callable objects that have
  both methods, and narrows only to those two methods.
  - Inspection validates native digest metadata, reports coarse unreadable
    reasons without store error text, and includes per-record current-config
    shape-cap participation and same-regime counts. Historical source-only cap
    accounting is not a prediction of today's prepared request hash.
    Unexpected projection errors propagate.
  - Inspection and release ignore history superseded by a checkpoint, even
    before redaction, while resolving earlier legacy claims referenced by later
    exhaustion events. Both report `branchUnavailable` when the branch lookup
    fails, and both report a load lost during their projection reads rather
    than returning results from it.
  - A selected waiver requires a valid native family digest, compares and
    clears under one native lock, and runs lossless checkpoint hygiene before
    acknowledging. The branch/load binding is rechecked before progress
    mutation and after reentrant reads, hygiene, sync and the post-read, and
    `released` is returned only when the post-read no longer shows the
    selected generation; a failure after mutation is reported as uncertain.
    Raw store-handle switches the manager does not track (for example inside
    a store adapter's own branch read) are outside this guard: writes and the
    post-read can land on another branch, so no result says other branches
    are untouched, and with such an adapter `released` does not prove the
    bound branch was cleared. A waiver is not coverage or a promise of a
    provider attempt. Short damaged ledgers have no immediate
    repair through inspection or release. The existing optional-key
    `clearCompressionRefusalQuarantine` remains available.

### Changed

- **Hosts:** context-manager accepts `@animalabs/chronicle`
  `^0.6.0 || ^0.7.0 || ^0.8.0` (was `^0.6.0 || ^0.7.0`), so a host whose own
  chronicle is 0.8.0 shares it with context-manager, where before
  context-manager installed its own 0.7 beside it. A manager that opens a
  store by its path then opens it with 0.8.0. A lockfile's 0.6 or 0.7 is still
  admitted. A host with no chronicle of its own now gets 0.8.0 on a fresh
  install, where it got 0.7, and opens its existing store with it: 0.8.0 opens
  and reads a store that 0.6 or 0.7 wrote. 0.8.0 adds saved length checks to
  `state.bin`, which 0.6 and 0.7 don't read, so a store that context-manager
  writes on 0.8.0 still opens on them, and opens again on 0.8.0 after it took
  writes there. chronicle 0.8.0's breaking changes reach a host through
  context-manager: an open fsyncs the log before it returns, and refuses a
  used store that has lost its log; a write first retries a failed fsync of
  the log; and a branch call whose checkpoint fails undoes its change. Their
  full notes are in
  [chronicle 0.8.0's release](https://github.com/anima-research/chronicle/releases/tag/v0.8.0).
  context-manager's code checks for none of the errors that these changes add
  or change, so none of its own handling depends on them.
- **Branch calls on chronicle 0.8.0:** when the store's switch throws in
  `switchBranch` or `fork`, the store stays on the branch that it was on
  before the call. When the store's branch creation throws in `derive`, `fork`
  or `branchAt`, no new branch is left behind. A `fork` whose switch throws
  keeps the branch that it created. With chronicle 0.6 or 0.7, the store can
  still hold the switch or the new branch after such a throw.

- **Existing compression-quarantine callers:** shared native hygiene checkpoints
  the gate's tolerant projection at 256 events even after damaged history, and
  retains all active holds above 1,024 rather than silently truncating them.
  Hygiene failures, and losses of branch currency it notices mid-pass, are
  logged at most once per load, and an earlier load's stale work can use up
  the current load's warning. Work already stale on entry is skipped
  silently, as is a loss during the ledger-length read when no checkpoint is
  due; store/mutation failures still propagate. Ignored damage can be discarded by checkpoint redaction.
- Compression-quarantine episode-end logs replace `✅ ALL CLEAR — quarantine
  empty, debt paid` with `quarantine empty; coverage and debt payment not
  established; alarm stands down` (or `quarantine empty after operator waiver
  request; coverage and debt payment not established; alarm stands down`).
  Callbacks add optional `clearReason: 'quarantine-empty' |
  'operator-waiver-requested'` only at episode end; existing fields remain
  compatible. Empty quarantine is not evidence of coverage or paid debt.
- Native paid-off and success-clear loops retain the load that decided coverage
  and each observed exhaustion generation across earlier asynchronous clears,
  leaving replacement holds for a fresh decision. Success-clear logs branch-read
  failures as maintenance failures rather than rejecting on them.
  These automatic clears now use a private generation-bound
  helper rather than the public `clearCompressionRefusalQuarantine` method;
  overrides/wrappers of that public method no longer intercept automatic clears.
  Checkpoints supersede legacy snapshots even when the
  obsolete snapshot is damaged; retained checkpoint entries still validate.
- Quarantine status and automatic-clear failure diagnostics no longer include
  thrown error payloads (which can contain private paths or content), and no
  longer assert that an incomplete clear left holds intact. Status alarms log
  a fixed failure message at most once per interval, where 0.17.0 logged the
  read's error. Maintenance warnings describe an unspecified failure, not
  necessarily a store failure, and the former `paid-off sweep failed` and
  `success-clear failed` lines now report incomplete maintenance whose clear
  may have landed; inspect before retrying.
- Alarm text formerly saying `their spans stay raw and WILL eventually exhaust
  the context budget` now says unresolved raw spans may exhaust the budget and
  stale holds may remain after coverage: retained quarantine records are not
  proof of raw debt. The quarantine span and alarm-interval type docs say the
  same (`closedAgeMs` is time since the chunk closed, and holds from earlier
  request regimes stay active), clarifying the 0.17.0 description.

- **Strategies with only `onNewMessage`:** when the `onNewMessage` delivery
  adapter can't read the store's branch or the window mode to deliver a stored
  row's notification, `addMessage` (and the other notifying calls) no longer
  throw after storing. The add listener's own window-mode read runs before
  that adapter and is not guarded: if it throws, `addMessage` still throws
  after storing (`WriteLandedError`, or `WriteOutcomeUnknownError` when the
  row can't be read back) and the row is not queued. Queued rows wait in
  memory, on this manager, until a later notification finds the scope
  readable; the retry then delivers, once each and in window order, the
  queued rows still in the window, and a row that left the window meanwhile
  gets no call. Close discards the rows waiting when it runs. Each
  notification makes one attempt, and the failure is logged once per failure
  episode, including window reads in the presentation
  retry drain, with one recovery line on a successful adapter observation. A
  strategy member lookup (`onPresented`, `onNewMessage`, `onRetracted`) that
  throws is logged as a hook failure rather than failing the stored operation;
  a retraction whose `onRetracted` lookup throws is consumed, not queued for a
  later notification as it was when the throw propagated.
  `stats()` adds `pendingStrategyNotifications: { presented, retracted,
  presentationScopeFailing }` so a host can see an adapter that is stuck. A
  custom strategy that compresses from `onNewMessage` makes no progress while
  the lookup keeps failing. `AutobiographicalStrategy` and
  `KnowledgeStrategy` implement `onPresented` and don't take this path;
  `PassthroughStrategy` and `WindowedPassthroughStrategy` deliberately
  implement only `onNewMessage` (a no-op), so their rows can wait too.

### Fixed

- Attribute counted compression failures to the stripped or unstripped run per
  attempt, rather than by thrown error identity. The flag is set at stripped
  dispatch, stays set through rejection handling (including local errors there),
  and clears on answer. A counted failure uses the stripped key only while the
  flag is set; local failures after an answer use the unstripped key.
  Deterministic provider rejections end the rung's runs instead of counting
  toward them, and aborts start none. Shared error objects no longer cause
  cross-attempt misattribution, and primitive errors are handled. This can
  change retry counts and when persistent failures contribute to quarantine.
- Keep each answered canonical-stage attempt's own logged outcome when a later
  retry succeeds, fails or is interrupted. Final attempt traces report recall
  expansion, hoist and source-only answers that extract to empty as
  `unusable_empty`. The early recall `compression:curve-attempt` classifies
  the assessment snapshot, so it can report success even if final extraction
  is empty. Split-part traces classify the trimmed raw text accepted by the fold.
  Canonical extraction errors now report `provider_error` with
  `malformed_content`. These trace corrections do not change which answers
  are accepted.
- Build L1 ladder attempt and final log receipts only when logging is enabled
  and on a best-effort basis, so a receipt construction failure does not replace
  the ladder's result.

- Label adaptive floor warnings as dry or live and deduplicate the two lanes
  independently, including when a warning handler calls `renderAsNewest`
  or `previewContext`.
  Each lane retains up to 64 fixed-size keys in FIFO order and clears only
  its own keys on recovery. An evicted cause can warn again. Normalization
  (including of changing UUIDs) affects only the keys, not the logged cause.
- Shadow production warnings report the selected plan's token count, that
  no production was requested, and whether the plan exceeds the shadow
  rejection bound. They identify the provisional multiplier used for that
  attempt, without predicting a live refusal stage or claiming no other
  cut can fit. Selection behavior is unchanged.

- Compression-quarantine appends, family-progress writes and checkpoint
  hygiene stay bound to the branch the caller checked, across reentrant store
  reads and branch changes the manager tracks or its branch reads observe, so
  stale work can no longer write an old branch's holds or progress into a
  branch that is initializing. A store adapter that hides raw handle switches
  can still redirect those writes and the release's post-write reread.
  Progress sync stays on the store that received the write, and branch guards
  recheck the strategy generation after reentrant branch lookups. No new locks or cross-process guarantees.
- Topology repair no longer reads or warns about a legacy quarantine snapshot
  that a checkpoint superseded, or one beside a ledger that holds no list.
- `switchBranch()` and `fork()` invalidate the loaded strategy as soon as the
  store has switched, before the bookkeeping that can fail or reenter. A
  selection that a reentrant switch superseded is rejected, as is one whose
  branch reconciliation finds another name; an uncertain one says so and
  names the recovery (`switchBranch()` or `setStrategy()`). Initialization no
  longer reports success when its final branch reads close the manager or
  start a newer initialization. Branch observation reconciles a switch made
  inside the store's own branch read, and refuses one that never stabilizes
  instead of looping.
- A notification whose hook context can't be built because the manager closed
  is no longer queued after close, and its log line says the manager is closed
  rather than promising a later delivery. A retraction retry that encounters
  close also discards undelivered work instead of requeuing it. A strategy-detach diagnostic whose
  strategy name or log sink throws no longer escapes as an unhandled
  rejection.

- If a reentrant switch starts a newer initialization while `switchBranch()` or `fork()` reconciles its branch, the call rejects with `InitializationSupersededError` naming the requested branch and creation flag, instead of the generic "Branch changed during strategy initialization" error. This holds when reconciliation's branch observation stabilizes; if it never stabilizes, the call rejects with the uncertain-selection error even when a newer initialization started.

## 0.28.0 — 2026-11-19

### Added

- **`carryStrandedSummaries` lets a summary no merge can take fold deeper**
  (off unless set; a strategy that doesn't set it merges as before). Merges
  take only neighbours of one level, so a summary left between higher
  summaries never merged again and parted the runs on its two sides, and so
  did one left out of merges as too wide for its level
  (`mergeMaxSourceSpanMessages`). With the option set, the merge check gives
  each such summary a parent one level up that is the same memory: its text,
  verbatim response blocks, token count, range, date and authoring request,
  with that summary as its one source and `carriedFrom` naming it
  (`SummaryEntry.carriedFrom`). No model is called. At the new level the
  entry joins a run and merges as any summary does, with an ordinary
  summarizer call over the run, or it is carried again; it stops at the
  level of the highest summary beside it.
  - A summary is carried only where an unparented summary of a higher level
    stands strictly beside it, nothing that held-up work could still fill
    stands beside it (a quarantined chunk, a quarantined merge, a hold: the
    `beside` of a stranded summary), and it is the one form of every message
    in its span. So a summary with another's messages inside its span, which
    the span limit exists to keep out of merges, is never carried to a level
    where that limit would pass it, nor is a superseded L1 generation.
  - A resident's own merge check reads each level's last run as the newest,
    which waits to grow, so a summary alone in it is not carried there.
    `drain-autobiographical` reads a run with a higher summary after it as
    one that can't grow, and carries it, when its recipe sets the option.
  - A compile never renders a carried entry. The selects read the summaries
    without them, the summary carried standing in the entry's place, so the
    window is what it was before the carry until a merge over the entry
    lands, and that merge's summary is then the next level those messages
    fold to. `searchSummaries` and `listSummariesInRange` read them the same
    way, so no memory is listed twice. A summarizer request names a carried
    entry by its own id, as it names any summary of that level, and answers
    with the text of the summary it carries as that summary stands. The
    entry's own copy of the text is not kept in step with it, so a repair
    that rewrites a carried summary in place edits that summary, and not the
    entries that carry it. The request for a transition summary leaves
    carried entries out, since they repeat a summary's text.
  - What reads the stored entries as they are: `getSummary` returns a
    carried entry for its id, names it as the parent of the summary it
    carries, and lists it among the sources of the merge that took it, where
    the two lists above name the summary carried in its place (so there a
    source can sit more than one level below its parent). The counts by
    level (`getStats`, `getProgressSnapshot`, the debt report's
    `unmergedFrontier`, `audit-topology`) count a carried entry at its level
    and the summary it carries as merged, as the merge check reads them, so
    a carry moves one from a level's count to the next with no change in
    what a compile sends. A carried L1 no longer counts toward
    `maxSpeculativeL1s`, as one a merge took doesn't.
  - A store that holds carried entries needs a context-manager that knows
    them. An earlier release reads each as an ordinary summary of its level,
    a deeper fold of those messages: it lists the entry, and can render it
    under its own id and level, where the summary it carries stood, and
    kv-stable re-plans around the new level. So going back to one can change
    what a compile sends. Turning the option off does not: the entries stay,
    and are read as above.
  - `getStrandedSummaries()` no longer lists a summary the next merge check
    carries when the option is set. It reads the store as it stands, in one
    pass: a summary that check reaches only after carrying another beside it
    stays listed until the check has run, and `previewCarries()` follows
    every step.
  - `previewCarries()` lists what the rule would do to a store as it stands,
    writing nothing: each carry and each merge that would then land, in
    order, with the merge's sources and their tokens. The `--carry-preview`
    flag of `audit-topology` prints it, as the resident's own merge check
    reads the store, and `--carry-preview=drain` as a drain does. A drain
    compresses the chunks that wait before it carries or merges, and the
    preview doesn't project the L1s they land: read as a drain it counts
    those chunks (`chunksWaiting`, and a `provisional` line in the text
    output), and its steps are provisional until they have landed. Preview
    again then.
  - `repair-topology`, `audit-topology` and the planner
    (`RepairRunsConfig.carryStrandedSummaries`) take the setting as
    `--carry-stranded-summaries`. A rebuild planned with it projects the
    carries the drain makes, so it dissolves no tower to partner a summary
    the drain will carry. With or without it, a repair no longer dissolves a
    parent that carries its one source as it dissolves a merge left with
    one. A carried entry a repair gives a second source (an adoption, a
    re-homed fragment) keeps `carriedFrom` and is read from then as a
    summary of its level over both, by the selects and the lists too.
    `inspect-store` marks carried entries in its summary tree, and
    `export-picker-inputs` exports the summaries as a select reads them.

- **`compressionFallbackModel`** (unset by default; a deployment that leaves
  it unset compresses as before) names a model to ask once the compression
  model has refused on every rung that keeps it writing the memory in full.
  For an L1 the rung comes after the canonical request, the tool-prose hoist,
  the recall variants and source-only-final with its hoist, and before the
  split rung and quarantine; for a merge it comes after the last of
  `mergeAttemptLimit` attempts, in place of quarantine, as one more attempt.
  It sends the canonical request (a merge's first attempt) with only the
  model changed, so the fallback model takes the same `max_tokens`, tools and
  reasoning carriers, and nothing is added to what either model reads.
  - Only refusals lead to it: where any rung or merge attempt ended in a
    provider error or a truncated or empty generation, the ladder runs as
    before, and an overload interrupts it as before. A recall variant that admission kept from
    being sent doesn't stand in the way.
  - An overload of the fallback model, or any other failure of its call that
    says nothing about the request, pauses the compression lane as the
    compression model's does, and the rung is asked again once the pause
    ends, where the wait is short: none stated, or one that ends within the
    lane's backoff ceiling of 10 minutes. Where a provider's stated wait or
    the caller's provider admission holds the fallback model for longer, or
    with no end, the rung gives up for that request instead: nothing is
    paused, the outcome is recorded as `provider_error:persistent-<class>`,
    and the request goes on as after the fallback model's refusal, so a hold
    on the fallback model never stops other compression.
  - Its memory is stored as text alone: the reasoning blocks of its answer
    aren't kept (the entry has no `responseContent`), since a memory's
    reasoning is replayed to the agent's model and to the compression model,
    and neither can be given reasoning another model signed. The entry's
    existing `provenance.model` names the fallback model. If it refuses too,
    the split rung (where on) and quarantine follow as before.
  - Setting or changing it is a new request regime for L1 compression, so a
    chunk already in the compression quarantine gets a fresh bounded attempt,
    which runs the compression model's rungs again first. A merge in the
    merge quarantine is not retried by it: `clearMergeQuarantine` is.
  - It logs `compression:fallback-model` with the outcome for an L1, and
    `merge:fallback-model` when a merge's rung runs; each attempt's receipt
    names the model it was sent to, and the receipt that carries the
    summary's id names the model that wrote it.
  - The memory is then written in the agent's voice by another model, which
    this library never does unless told to: set it knowing that.

- **kv-unified can price what a change of layout costs** (all off unless
  set; a deployment that sets none solves as before):
  - `kvUnified.policy.rewriteLambda` prices cache churn linearly, per
    `cacheScale`, in place of the quadratic `cacheLambda` term, which at the
    scales in use is nearly flat where layouts differ by a few hundred
    thousand tokens of rewrite. With it the layout last accepted is cheaper
    than any change by that change's whole rewrite, and a change that keeps
    the earlier cache breakpoints is cheaper by what stands before them, so
    a transition folds new history without also re-leveling old summaries
    or folding a stray old message, unless that is worth its rewrite (old
    history still returns to a shallower level where it is). On a copy of
    one resident's store, with a transition forced by a steeper over-budget
    penalty than deployments run, the first changed token moved from 3k to
    232k (a rewrite of 262k tokens instead of 505k), and the layout held
    four turns longer, moving at 590k instead of 564k. The same copy kept its first
    change at the new fold with `cacheScale` lowered to 10,000 or 20,000
    and no code change, so the quadratic's scale is the other remedy; it
    was not measured what that does to which merges are demanded.
  - `kvUnified.thinkingLambda` (with `thinkingHalfLifeTokens`, 50,000
    unless set) prices the thinking a change would drop, on a compile for a
    model that binds thinking (`SelectOptions.thinkingBinding.binds`). Any
    change of layout drops all of the thinking still in play, wherever the
    change begins, so the cost is the same for every change and is added
    to `adoptEpsilon` for that compile: it decides whether to change, never
    which change. It is counted from what the branch's binding record still
    vouches for, weighted by how far back each reply is, so it is zero
    once the thinking is gone anyway (another system text or tool list),
    and a transition that was waiting comes then. A reply stored past the
    record's end doesn't count: until a host notes it as a row its stream
    sent (`noteRequestSent`), the next compile sends it without its
    thinking whatever it selects. `[plan-vs-actual]` shows the cost as
    `changePenalty=`, and `RenderStats.planVsActual.changePenalty` carries
    it. It is an upper bound: a change that begins after some raw replies
    keeps their thinking, and they are priced all the same. A
    `thinkingLambda` that isn't a finite number of 0 or more is refused at
    the compile, not read as off, and so is a half-life that isn't above 0
    while thinking is priced.
  - The context manager gives the select of a binding compile what the
    record says of its replies' thinking before anything is selected
    (`SelectOptions.thinkingStanding`, a new `ThinkingStanding`), as it
    gives `messageInjections`: a caller's value is dropped. It does so
    only for a strategy that says it reads it
    (`ContextStrategy.readsThinkingStanding`, which the memory strategy
    answers true to while `thinkingLambda` is set), and a binding preview
    always gets it, priced under the record's own head, since its overrides
    may be what prices thinking. It changes nothing about what a compile
    leaves out.
  - The binding record says how far it reaches: `through`, the sequence of
    the newest stored body its compile sent, and `continuedThrough`, the
    newest row a note vouches for after that, counted only while each row
    the note names is the window's next one (a message another writer
    stored mid-stream ends it). Both are new and optional,
    are written for every binding compile whether or not thinking is
    priced, and an earlier release reads a record that has them.
  - Latent demand is decided without either price, so the same merges are
    demanded as without them. A change's fixed cost alone costs demand no
    solve: the ranking reads the live solve's pool, which that cost
    doesn't alter. With `rewriteLambda`, where the live solve was not
    certified and a merge can be produced, demand solves the base once
    more without the rewrite's price.
  - The hysteresis certificate counts the least rewrite a change pays
    (`certificate.rewriteFloor`), which is the rewrite of the recent
    window, so it decides more of the compiles in which a priced layout
    holds. A compile it can't decide runs the full solve, as before, and
    its bound is well under what a change really costs: on the copy above
    the full solve ran, at about half a second more per compile, on each
    turn between where the unpriced policy would have moved and where the
    priced one did.
  - Not changed: where a transition lands (`budgetHighRatio`), the hard
    wall, and which summaries may be taken (a summary over messages a
    window sends raw has been left out since 0.24.1).

### Changed

- **Hosts:** context-manager accepts `@animalabs/chronicle`
  `^0.6.0 || ^0.7.0` (was `^0.6.0`), so a host whose own chronicle is 0.7.0
  shares it with context-manager, where before context-manager installed its
  own 0.6.0 beside it. A lockfile's 0.6.0 is still admitted. A host with no
  chronicle of its own now gets 0.7.0 on a fresh install, where it got
  0.6.0, and opens its existing store with it: 0.7.0 opens and reads a store
  0.6.0 wrote, and context-manager stores no chunked blob, so a store it
  writes on 0.7.0 still opens on 0.6.0. chronicle 0.7.0's notes say what its
  breaking changes ask of a host. context-manager's own code checks no
  chronicle error's `code`, and matches none of the messages those changes
  rename.

- **The `beforeUser` position of `ContextInjection` is deprecated**
  (anima-research/agent-framework#171). `compile()` places a `beforeUser`
  injection again before the last user message at every compile, so it moves
  as newer user messages arrive: the request misses the prompt cache from its
  old place on, a model that binds a reply's thinking to everything before it
  drops the thinking of every reply after that place, and since a tool's
  result is carried in a user message, after a tool call it lands between the
  call and its result. Store such content as an ordinary message
  (`addMessage`) instead. Behavior is unchanged: `beforeUser` injections are
  still accepted and placed as before. `system` and `afterUser` injections
  remain supported, and `ContextInjection.position` now says what each costs:
  a `system` injection's changed text misses the cache from the system prompt
  on and, on a model that binds thinking, drops the thinking of every earlier
  reply, and an `afterUser` one moves as `beforeUser` does, which suits text
  that must stay near the end, such as instructions.

- **No live image is stripped by default.** `maxLiveImages` (was 6),
  `imageStripDepthTokens` (was 30000) and `maxLiveImageBytes` (was 20 MiB)
  now default to 0 in the memory strategy and in windowed passthrough, so an
  image stays in the window until its message is folded or leaves the
  window. Replacing an already-sent image with the placeholder edits the
  prompt mid-history: the request misses the prompt cache from that message
  on, and a model that binds a reply's thinking to everything before it
  drops the thinking of every later reply, at each new image once a limit
  binds. The ceilings are unchanged (`imageCeiling` 500 images,
  `imageByteCeiling` 24 MiB) and still strip when a window reaches them. An
  image costs about 1,600 tokens of the budget while it is live. A host that
  wants the old behavior sets the three options to their old values;
  `imageStripHysteresisRatio` still spaces the strips of any limit that is
  set.

### Fixed

- **A recalibration no longer moves a window's edge over messages a chunk
  owns.** The head window's end and the recent window's start are counted in
  tokens at the live calibration multiplier, so a fall of a few percent let
  either count reach one more message, one a chunk already owned. Sent raw
  from the window, that message left out every summary over it (the rule of
  0.24.1): the rest of its chunk went out raw, and each summary above gave way
  to the ones it had merged. At the head's end that changed the request from
  the head on, so it missed the prompt cache there, and a model that binds a
  reply's thinking to everything before it dropped the thinking of every
  reply. Chunks are only cut outside both windows, so chunk records say
  where each edge was when they were cut, and both edges now hold there: the
  head ends at the first message a chunk owns (it already extended to that
  message when a rise left it short, #122), and the recent window starts
  after the last. Each hold is bounded by a factor of two of the window's
  setting, so a window that was really widened takes what its count says: a
  `headWindowTokens` or `recentWindowTokens` raised to more than twice what
  the chunks left applies at once. A smaller raise of `recentWindowTokens`
  now fills from new messages, and a smaller change of `headWindowTokens`
  moves nothing. Neither hold parts a tool call from its result, and the
  head's doesn't apply where it would move a message no chunk owns out of
  the head, to be chunked late. A subclass turns the holds off by
  overriding `windowsHoldAtCoverage`.

## 0.27.0 — 2026-11-09

### Changed

- System changes: a `system_change` block carrying only `effort` (`SystemChangeContent.effort`, added in membrane 0.10.0) changes, from its place on, the effort the model answers with. membrane 0.10.0 sends one only through its native formatter and Anthropic adapter, at its place, or right after the turn its place falls inside where membrane merges turns. On any other formatter or adapter it refuses the whole request, and it refuses an effort change that would end a request after an assistant turn. Every strategy keeps it as it keeps any system change: compiled unaltered, in its place among the raw messages, never dropped, and left out of what compression reads. A write refuses a change carrying `effort` beside a change of tools or system text (a non-empty `removeTools`, `defineTools` or `addSystem`), or beside another block in its message, and one whose `effort` isn't `low`, `medium`, `high`, `xhigh` or `max`, each by name; a read leaves such a change out. An effort-only change between a tool call and its result is refused like any other change: kept raw, it would part the call from its result in the same way. The refusal now gives membrane's placement as its reason for a change of tools or system text only: membrane sends one of those after the call's result anyway.

- **Hosts:** context-manager accepts `@animalabs/membrane`
  `^0.8.0 || ^0.9.0 || ^0.10.0` (was `^0.8.0 || ^0.9.0`), so a host whose
  own membrane is 0.10.0 shares it with context-manager, where before
  context-manager installed its own 0.9.0 beside it. A lockfile's 0.8.0 or
  0.9.0 is still admitted. membrane 0.10.0 is the release whose system
  changes carry `effort`, which an effort-only system change needs to reach
  the model; membrane 0.9.0 leaves such a block out as empty. membrane's
  changelog for 0.10.0 lists its other changes.

## 0.26.0 — 2026-11-09

### Added

- `compile`'s `requestLimitTokens` option keeps the whole request within a provider's limit: the context, with any tool-result stubs the autobiographical strategy's pairing repair adds, the message-position injections, `requestOverhead` and the budget's `reserveForResponse`, in the context's units, the strategy's over-budget grace included. While the autobiographical strategy's multiplier is provisional, it prices the request at the calibration's ceiling by scaling its price at the provisional multiplier. The store rounds each block's price at that multiplier, by up to half a token, so for any true rate up to the ceiling a request while the multiplier is provisional can pass the limit by up to half a token a block, scaled by the ceiling over the provisional multiplier. That request's sample, where the calibration's band accepts it, then replaces the provisional multiplier, or confirms it where the two are within 2%. `RequestOverhead` gains `messages`, the content of each message a request sends besides the context and its message-position injections, such as a tool result a caller adds after the compile. It's priced as the context prices the same blocks sent whole, and counted wherever the overhead is: against the limit, in `RenderStats.request.overheadTokens`, and in a calibration sample given it. The strategy's target and hard bound are each lowered only where the limit is below them, which `RenderStats.request` reports as `limitTokens` and `allowanceTokens`, with the stubs' price as `stubTokens`. Where the stubs take the window past the limit, the strategy selects once more with their price reserved, and refuses for the stubs only if that select can't make room. A limit that leaves the context no room, or a request a strategy compiles past it, is refused with an `OverBudgetError`. Passthrough and windowed-passthrough keep within it as a cap on their room, as the store's estimator prices the request, since they don't calibrate. A limit needs `requestOverhead`: one without it, or one that isn't a positive finite number, is refused with a `TypeError` before anything is selected. The autobiographical strategy's over-budget refusals under a limit, the no-room one included, name it in their diagnostics as `requestLimitTokens`, and, where the limit lowered the target or the bound, what it left the context as `requestAllowanceTokens`; so does the compile's own refusal of a request past the limit, and a preview that reports a refusal carrying them copies them. A refusal the limit made, by its bound, by leaving no room or by the stubs past what it left, keeps a provisional multiplier, since a lower one can't make the context fit there. Without `requestLimitTokens`, every select is as it was.

- `ContextEntry.relocatedBlocks` holds the result blocks pairing repair placed
  for an entry's `relocatedResults`, one for each move. Where it's set, compile
  provenance credits a moved result only through one of those blocks still in
  the request, unaltered, or through a result with its id still in the entry
  that isn't among the blocks repair recorded as placed for any entry.
  `AutobiographicalStrategy` and `KnowledgeStrategy` set it.

### Changed

- Where a later tool call reuses an earlier call's id,
  `AutobiographicalStrategy` and `KnowledgeStrategy` pair each tool result with
  the nearest call before it with that id, as with distinct ids, in pairing
  repair (`enforceToolPairing`) and in `toolResultMaxLastN`'s count, and so does
  `stripUnpairedToolBlocks`, which every summariser request that carries tool blocks goes through. Where
  each of two responses streams one tool call without an id, membrane's
  OpenAI-compatible adapter gives both the id `call_1`. Where the earlier call
  had no result and the later call's result lay within the repair's look-ahead,
  the repair moved that result up to answer the earlier call and sent the later
  call, which made it, with a stub; now the earlier call goes with the stub.
  `toolResultMaxLastN`'s doc said a result answers the earliest call with its id
  before it that no result has answered.
- Where one message holds several calls with one id and no result with the id
  between them, pairing repair keeps only the last, with every result with the
  id after them, up to the next call with the id and within the repair's
  look-ahead. So `NativeFormatter`, which refused such a request, sends it, with
  the further results as `[duplicate tool_result for …]` text. Compile
  provenance reports such a message's body as not complete
  (`missing: ['content']`).
- Where a host stores a call's result after a later call has reused the call's
  id, that result now goes with the later call, beside the later call's own,
  and the earlier call goes with a stub. Where the earlier call's result was
  stored first, the later call now goes out with it first, where each call went
  with its own before; where the later call's was stored first, the two no
  longer go crossed.
- A store in which a later call reuses a call's id can compile a different
  request where a compile sends the earlier call without its own result, and
  where it does, the prompt cache can't serve that request from the first
  message that differs. A store with several calls with one id in one message
  now compiles requests membrane sends. Every other store compiles what it
  compiled. A summariser request changes only where the strip now drops a call
  or result it kept.

### Fixed

- `compile()` no longer passes a caller's own `SelectOptions.messageInjections` to the select. The field holds the compile's own injections, as its doc says.

- Compile provenance attributes a moved result of an entry that sets
  `relocatedResults` and no `relocatedBlocks` by tool_use id, as the field's
  doc says, against every result with that id in the request. It checked only
  the first, so where a later call reused the id, a moved result that sat
  unaltered in the request could read as missing.

## 0.25.1 — 2026-11-08

### Added

- `ContextManager.noteThinkingDropped(messageIds, compileId)` (new): a host calls it with the stored replies whose thinking the provider set aside under the drop control (`ThinkingBinding.dropBlock`), in a request of a stream built from the branch's last committing compile with `binds`, naming that compile's `provenance.compileId`. Each id is a body's head as the compile's provenance names it (`RawBodySource.messageId`), the id `addMessage` returned. The record then holds them as set aside, so from the next compile on each goes without it, and the replies after it keep theirs, unless it has changed since it was sent or compiles into one message with a body the note didn't name: that message and the replies after it then go without theirs. A noted reply isn't reported in a later `thinkingStrip`, unless a committing compile came between that didn't leave its thinking out. A repeated note writes nothing. It returns false, writing nothing, when `compileId` isn't the compile that wrote the branch's record, and on a branch with no record or one it can't read, or when the store can't write it, as `noteRequestSent` does.

### Changed

- **Under the drop control, a reply whose thinking the provider set aside goes without it from the compile after a host notes so** with `noteThinkingDropped`. Before, nothing told the record of a block the provider set aside: a reply stored before its branch's record began, which the drop control leaves for the provider to judge, was sent with its thinking at every request and set aside every time. A host that doesn't call `noteThinkingDropped` sees no change.
  - **The replies after a noted one keep their thinking.** A noted reply that hasn't changed since it was sent, sent without its thinking, still matches the record's form of it as it was sent, so the replies after it keep their thinking, for the provider to judge. A message that differs from the record still takes the thinking of every reply after it, and so does a compiled message holding a body the note didn't name, which is then reported in `thinkingStrip`.
  - **`thinkingStrip` doesn't report a noted reply,** unless a committing compile came between that didn't leave its thinking out. Its `newly` leaves out the replies a host noted, though the compile that wrote the branch's record sent them with their thinking, and a compile that newly leaves out only noted replies sets no `thinkingStrip`.
  - **Prompt cache:** a request's bytes change where a noted reply's thinking leaves it, so the cache may be written once from the earliest such reply.

### Fixed

- `AutobiographicalStrategy.reportRealInputTokens` now spends the compile's
  one calibration sample on a report whose total is 0, negative, NaN or
  infinite, and learns nothing from it. Before, such a report left the
  sample to the next report. When that report came from a later call built
  on the same compile, whose request the turn's tool rounds and
  continuations had grown since, the sample compared the grown request with
  the compile's estimate, the comparison one sample per compile exists to
  prevent. The next compile still takes its own sample.

## 0.25.0 — 2026-11-07

### Breaking

- **Hosts and packages that install context-manager:** it now depends on `@animalabs/chronicle` `^0.6.0` (was `^0.5.1`). The window index writes a write-down, the rows of one `presentRows` call and the tombstones of one call as one record, through chronicle's identity-stamped batched append, `appendManyToStateJsonWithIdentity` (see the window index and window batches entries), and the published chronicle releases through 0.5.1 have none of the batched calls (`appendManyToStateJson`, `appendManyToStateJsonWithIdentity`, `getStateItemsJson`, `getRecords`): chronicle releases them as 0.6.0. The window index has no one-record-per-row path. So a manager made over a store handle without the batched append is refused: `ContextManager.open({ store })`, `derive()` and `reopenDerived()` throw `ContextManager: the store handle has no appendManyToStateJsonWithIdentity, …` before any record changes, in legacy mode too. Asked at a write instead, a removal of two or more presented rows would have changed the record before its tombstones' batched write could throw, leaving their ordinals issued with only a log line to say so.
  **Who needs to act:** a host or package that depends on chronicle itself, such as agent-framework and connectome-host, which takes `^0.6.0` alongside this release so that npm installs one chronicle for both; and a host that opens its own `JsStore` and passes it as `store`, whose handle must come from chronicle 0.6.0 or later, whether or not it presents.
  **Migration:** install `@animalabs/chronicle` 0.6.0 with this release.
  **Unchanged:** a manager on a branch whose window was never written down (no host presented there; legacy mode) writes nothing to the window index, though it too needs a handle with the batched append to open. The store views `derive()` reads came with chronicle 0.5.0, in 0.24.0.

- **Code that turns a fold receipt's run into rows by its sequences:** once a host presents rows on a branch (`presentRows`), a receipt's run (`FoldChange`, a baseline's `FoldLayoutRun`) is consecutive in the window's order, not the record's (agent-framework #291, see the fold receipts entry). `first` and `last` name its first and last messages, and the run can hold a message stored before `first` or after `last` that was presented between them, so `first.sequence` can exceed `last.sequence`. Receipts keep `v: 1`, and nothing in one says which order its run follows, so a reader that expands `first.sequence..last.sequence` over the record gets the wrong rows without an error.
  **Who needs to act:** code that reads receipts (`listFoldReceipts`, `onFoldReceipt`) and finds a run's messages as the record's rows from `first.sequence` to `last.sequence`, such as a viewer or an export of what a fold covered.
  **Migration:** read the run's messages from the window it was accepted over, from `first` to `last` in that window's order, as the compile the round carried listed them (`getPresentedMessages()` lists the window as it stands now, which rows taken out since have left), and count them with `messages`. A message only one of the two layouts held (new to the window, or gone from it) can stand between `first` and `last` without being in the run: the run is the messages between them that the previous accepted layout also held, which `messages` counts. A receipt carries neither layout (a change receipt lists only its runs, and an acceptance that changes no form writes none), so a reader with receipts alone can count such a run but not always name it: where the messages between `first` and `last` outnumber `messages`, some of them aren't in it. A host that keeps each accepted compile's provenance (its layout's `memberIds`) can name them. While the window is the record, that is the record's rows from `first.sequence` to `last.sequence`, as before, so one reading serves both modes.
  **Unchanged:** in legacy mode, where no host presents, a run is the record's rows from `first.sequence` to `last.sequence` that both layouts held, as before, and the receipt format and its `v` don't change.

- **Strategy authors who subclass `AutobiographicalStrategy` or `KnowledgeStrategy`, and hosts that match their failure log line:** `AutobiographicalStrategy` now defines `onPresented` (agent-framework #291), and the manager calls only `onPresented` on a strategy that has it, in legacy mode too. A subclass of `AutobiographicalStrategy` or of `KnowledgeStrategy` that overrides `onNewMessage` to hear each row is no longer called there, and nothing says so. A failed hook of a strategy with `onPresented` is logged as `Strategy onPresented failed for …`, not `Strategy onNewMessage failed for …`.
  **Who needs to act:** a subclass of either strategy that overrides `onNewMessage`, and a host that matches the `Strategy onNewMessage failed for …` line for an autobiographical or knowledge strategy.
  **Migration:** override `onPresented` instead, which is given the rows that entered the window, and call `super.onPresented` so the chunks are rebuilt and compression starts; match `Strategy onPresented failed for …` for those strategies.
  **Unchanged:** `onNewMessage` on the class stays, for a caller that drives the strategy itself. A strategy with only `onNewMessage`, such as a `PassthroughStrategy` subclass, is called through it as before, but for a sharded body (it hears each shard in turn once the last is stored, where before it heard each shard from inside that shard's append; see the sharded `addMessage` entry under Fixed), and keeps the old log prefix.

- **TypeScript code that builds or types a `RenderedLayout` by hand, such as a test double of a compile's provenance:** `RenderedLayout`, exported from the root, is now `v: 3` with two required fields (agent-framework #291, see the fold receipts entry): `keyedBy`, what `members` count (`'sequence'` while the window is the record, `'ordinal'` once rows are presented), and `memberSequences`, each member's store sequence, parallel to `members`. Every compile's `provenance.layout` has them, in legacy mode too, so a `v: 2` layout literal no longer type-checks, whether or not the host presents rows.
  **Who needs to act:** code that builds a layout or a provenance by hand, or names a layout's type as `v: 2`, such as a test double that stands in for a compile or a fixture passed to `acceptRound`.
  **Migration:** set `v: 3`, `keyedBy: 'sequence'` and `memberSequences` equal to `members`, for a layout of a window that is the record (legacy mode): its members are store sequences, as a `v: 2` layout's were. A layout of a presented window counts window-index ordinals (`keyedBy: 'ordinal'`, `members` as `ordinalOf` gives them) and names each member's store sequence in `memberSequences`.
  **Unchanged:** `acceptRound` still takes, at run time, a `v: 2` layout, which has no `keyedBy`, such as a provenance an earlier release's compile returned and a host carried across the upgrade: it reads its members as store sequences, as they were, and records it in format 3. A `keyedBy` it doesn't know is refused, and so is a layout of any other version without `keyedBy`, whose members may be ordinals, writing nothing. The messages a compile returns are the same, and so is the receipt format.

- **Authors of a custom `ContextStrategy` whose host presents rows (`presentRows`):** once a host presents rows on a branch, the view the strategy reads (`ctx.messageStore`) is the agent's window, in the order the rows were presented, not the record in store order (agent-framework #291, see the window index entry). A row stored and not presented isn't in it, a row presented after a newer one comes after it in `getAll()`, and when a row is taken out the rows after it move up one place. Code that assumes `getAll()` ascends by `sequence`, such as a binary search by sequence over it, or that keeps a row's position in it across calls, reads the wrong rows there, and nothing says so.
  **Who needs to act:** the author of a strategy that reads its view by sequence or keeps positions in it, when the strategy runs under a host that presents rows, such as agent-framework's presentation index.
  **Migration:** find a row in the view by its id, with `positionOf(id)` where the view gives it (the manager's unfiltered view does; a filtered one's positions are its own), not by its sequence; take a place in the window from `ctx.window` (`ordinals()`, `ordinalFrom(sequence)`, `sequenceFrom(ordinal)`), which never moves; and read a position again after the window changes rather than keep it.
  **Unchanged:** in legacy mode, until a host's first `presentRows` (`presentRows([])` included) or a `retractRows` that names a row, the view is the merged record in store order, as before, so a strategy under a host that never presents reads what it read.

- **Host operators (stores a host that presents writes):** the window index writes a write-down, the rows of one `presentRows` call and the tombstones of one call as one batched record, through chronicle's identity-stamped batched append, `appendManyToStateJsonWithIdentity` (see the window index entry and the chronicle entry), and the first such record moves the store's chronicle `MANIFEST` from format version 1 to version 2. Chronicle releases from before batched appends, 0.5.1 and earlier, refuse a version 2 store at open, with "Unsupported store version: 2". So once a write to the window holds two or more items (a write-down of a window with a row in it; a `presentRows`, `retractRows`, `retractRemoved` or `retractAbsentRows` call of two or more rows, a body's shards each counting; or a removal through the manager of two or more rows the window holds), the store no longer opens on an older chronicle, nor under a context-manager or host whose chronicle range resolves one, such as context-manager 0.24.1 (`^0.5.1`).
  **Who needs to act:** a host that calls `presentRows` or `retractRows` (agent-framework's presentation index, #291), or that opens a store such a host wrote, and may roll back its chronicle or context-manager afterwards.
  **Migration:** none going forward. Going back, there is none for a store that holds a batch: keep a copy of each store from before its first presenting boot on these versions if a rollback must stay possible.
  **Unchanged:** a manager on a branch whose window was never written down (no host presented there) is in legacy mode and writes nothing to the window index, so a store no host has presented on keeps version 1. A host that doesn't present but opens a branch another host presented on is in presented mode there: its removal of two or more rows the window holds writes one batch. A window all of whose writes are single items (an empty record's write-down, which is its header alone, then one row per call, presented or taken out) is written one record each, and keeps version 1 too. Such a store opens under a release before this one. That release doesn't read the window index, so its compiles take the record in record order, rows taken out (an undone turn's among them) and rows never presented included, as legacy mode does; this release reads the window again at its next open. A window index a pre-release build wrote one record per row reads as one written in batches.

- **Hosts that catch an `addMessage` error and check its class:** where an add fails with some of the message stored, or where the store can't be read to tell whether some of it is, `addMessage` throws `WriteLandedError` or `WriteOutcomeUnknownError` (agent-framework #844, see the write outcome entries) where it threw the write's own error, and `resetHeadWindow` rejects with them when its transition's add fails so. A check such as `err instanceof` the store's or a listener's error class no longer matches there: that error is the new error's `cause`.
  **Who needs to act:** a host that catches what `addMessage` or `resetHeadWindow` throws and tells failures apart by the error's class or its own fields, or by its whole message or the message's start (a check that the message contains or ends with the write's own error's message still matches).
  **Migration:** check for `WriteLandedError` and `WriteOutcomeUnknownError` first, both exported from the root, and inspect the write's own error as their `cause`; `landed` (and, on `WriteOutcomeUnknownError`, `unknown` and `unnamed`) says what of the message the store holds. Inspect any other error as before.
  **Unchanged:** what the store holds after each failure, apart from the sharded-add changes in the fixed entry for them (a host's listener that moves the store's branch between a sharded add's shards, or adds a message through the same manager while they are stored, now stops or is refused (one through another manager sharing the slot isn't refused: `onMessage`'s contract rules it out), and a chunking whose body group id is empty or not a string is refused before any shard is stored): a failed write leaves the rows it left before, and only the error thrown changes. Their messages end with the write's own error's message, so a check that the message contains or ends with it still matches; one that compares the whole message, or is anchored at its start, doesn't. Every other failure of `addMessage` throws what it threw before, such as a write that fails before a row lands, or a sharded write that fails partway and removes the shards it stored.

### Added

- `ContextStrategy.onPresented(rows, ctx)`: the strategy hears rows as they enter the agent's window (agent-framework #291), with the rows that entered, in window order, every shard of a body, and a context whose view holds them, unless the manager's view filter leaves them out (such a row is given all the same, and the view neither lists it nor gives it a position). In legacy mode the window is the record, so the manager calls it from inside each add, as it called onNewMessage: after a holdCompression hold is placed and before `addMessage` returns. Once a host presents rows on a branch, a stored row isn't heard at its add; `presentRows` calls the hook once per call, after the rows are in the window and before it returns. Fire and forget as before (#288): a throw or a rejection is logged, naming the rows, and the rows stay presented. A `presentRows` call is one record (see the window index entry), so a call the store refuses presents nothing and calls nothing; one that completes a body partly in the window (in an index a pre-release build wrote one record per row) calls it with only the shards that enter then. The first `presentRows`, which writes the legacy window down, enters no new row and calls nothing; a row presented again after `retractRows` is heard again; an auxiliary slot's row is heard when a host presents it. Rows presented while the strategy is initializing are heard once it has initialized, those still in the window; they wait for the manager's strategy, whether or not the one initializing has a row hook, so one set with `setStrategy()` meanwhile hears them after its own initialize. In legacy mode a sharded add is heard once, after every shard is stored, with every shard (a sharded add that fails tells the strategy only of the shards it leaves stored); a strategy with only `onNewMessage` hears each shard in turn at that point, and when an earlier shard's hook started an initialization its later shards wait the same way, and are heard once it has, those the record still holds.
  - What waits for the strategy's initialization (rows presented meanwhile, and `onRetracted` calls, see that entry) stays small and isn't lost. A row presented again and again while initialization stays failed waits once to be heard, and a waiting `onRetracted` call keeps each row's id, its ordinal and the identity of the record that presented it there, and the row itself only for a row a removal took; the rest are read from the record when the call is made. A delivery of the waiting calls whose read of the window throws keeps the calls it didn't make, logged, and the strategy's next notification makes them before its own, which waits behind them, so the strategy hears its own call after them, in the order the delivery makes them: the waiting `onRetracted` calls first, then the rows presented meanwhile. Nothing in a delivery fails the initialization that ran it, a throw from its read of the window's mode included.
  - A strategy without `onPresented` hears each row through `onNewMessage` at the same points: at its add in legacy mode, and once per presented row, in window order, from `presentRows` once a host presents. A row's hook that closes the manager, sets a strategy or starts an initialization stops the calls for the rows after it, even an initialization that finishes before the hook returns (a strategy with no `initialize`): the strategy it let go hears no more, the rows wait for the initialization and so reach a replacement after its initialize, those the window of the branch it initialized on holds, and after `close()` nothing hears them. A strategy with `onPresented` isn't called through `onNewMessage`. `PassthroughStrategy` and `WindowedPassthroughStrategy` do nothing in either hook and define no `onPresented`, so a subclass that overrides their `onNewMessage` still hears every row.
  - A row's `onNewMessage` hook that moves the store's branch itself, or, once a host presents, takes a later row of the call out of the window, stops the calls for the rows after it too: they are heard where the window of the branch the strategy is on holds them, so a row out of it isn't heard entering.
  - A notification whose retry of calls that waited for the strategy (the delivery's read had failed) runs a hook that sets a strategy or starts an initialization waits for that initialization, as a call made then does; rows a hook presents while the rows that waited are heard are heard after them, in window order. Where such a hook moves the store's branch itself (`store.switchBranch`, or another manager on the store), which starts no initialization, or the store can't say its branch before the retry, so a move can't be seen, the notification's own call is made for the rows the window of the branch the store is on then holds (`onPresented`), or left (`onRetracted`); so too, once a host presents, where such a hook takes a row of the notification's out of the window again, moving nothing else, so a row out of it isn't heard entering.
  - What a `presentRows` that threw `WindowWriteOutcomeUnknownError` did is heard at the next write on that branch with the rows as that call found them, read from its own record: a row removed meanwhile is heard entering as it was stored, then leaving (`onRetracted`, with `removed`), and a hook's failure is logged naming it. Where the store couldn't say which branch the write was made on, before it or after it, nothing waits: the error's message and a warning say so, and the strategy reads the window at its next select.
  - A window write that threw `WindowWriteOutcomeUnknownError` (`presentRows`, `retractRows`, `retractRemoved`, `retractAbsentRows`) keeps, while its telling waits for the next write on its branch, only the rows it named: not the record its call read, nor the write's error, whose stack held the call's frames.
  - Where the manager's own work around a `presentRows` or `retractRows` hook call fails (the context it builds for the strategy), the call logs it and returns, since its write has landed and a retry would be refused, and the rows wait to be heard at the strategy's next notification; an add still fails as before.
  - `getSummariesInRange` (`AutobiographicalStrategy.listSummariesInRange`) gives a summary's span from the first and last messages it covers in the record (by sequence), its times and ids and sequences: a chunk folded once a host presented rows out of record order is in the window's order, and its `sourceRange` ends needn't be its earliest and latest messages. In legacy mode these are the `sourceRange` ends, as before.
  - `AutobiographicalStrategy` rebuilds its chunks and starts background compression (`autoTickOnNewMessage`, which keeps its name) from `onPresented`. In legacy mode that is the same work at the same point as before, but for a sharded body: it is done once every shard is stored, where before it was done from inside each shard's append (see the sharded `addMessage` entry under Fixed). Once a host presents rows, a row stored and not presented is never chunked or folded, and presenting rows starts the drain. Its `onNewMessage` stays, for a caller that drives the strategy directly, and does the same work.
  - A sharded `addMessage` in legacy mode whose call telling the strategy of the stored body fails in the manager's own work (the context it builds), and whose removal of the shards then fails, tells the strategy of the shards that stayed, as a sharded write that fails partway does.
  - A `presentRows` that puts a body back whole calls `onRetracted` for the shards that move, then `onPresented` for the body; where that `onRetracted` hook takes the body out of the window again (`retractRows`), moving nothing else, the `onPresented` call waits and is made for the rows the window holds when it is delivered, at once where the strategy is initialized, so a row out of it isn't heard entering.

- `ContextStrategy.onRetracted(rows, ctx, { undone, removed, ids })`: the strategy hears rows as they leave the agent's window (agent-framework #291), with the rows that left, in the order the window held them, every shard of a body, and a context whose view no longer holds them (except where a `presentRows` moves a body whole, below: the move is one write, so the view holds the shards that moved at their new places). `ids` names every row that left in the call, in the same order, and `rows` gives the ones the manager can give: a row the store holds, or one a removal through this manager read before it went. A row removed through another manager, which this one doesn't hear, has no row to give: it comes by its id alone, with `removed: true`, and `rows` can be empty, so a strategy that keeps rows by id lets go of it all the same.
  - `retractRows` calls it once per call, after the rows are out and before it returns, with `undone` as given and `removed: false`; the rows the store no longer holds, which it takes out by their ids, are told in a second call of their own, by `ids` alone, with `removed: true`. `retractRemoved` and `retractAbsentRows` call it by `ids` alone, with `removed: true`. Where the manager's own work around such a call fails (the context it builds for the strategy), that is logged, and the call waits for the strategy's next notification instead of being made before the method returns; so does a removal's call, below. Once a host presents rows on a branch, a removal through the manager (`removeMessage`, `removeMessages`) of rows the window held calls it with the rows as they were before they went, `removed: true`, whether or not the window's tombstone could be written, since the removal stands; a row whose tombstone failed is told again, by its id, when `retractAbsentRows` takes it out. The exception is a removal whose release of holds runs the strategy's `onCompressionHoldsReleased` hook, where the hook moves the store's branch: the removal then takes nothing out of the window of the branch the store is on and tells no strategy (a warning says so), and on the branch it was made on the rows keep their ordinals until `retractAbsentRows` takes them out there and tells the strategy. Where the rows of a range can't be read before `removeMessages` takes it (the failed read is logged), the rows of it the window held keep their ordinals, untold, until `retractAbsentRows` takes them out and tells the strategy. Where the window index can't be read to tell which rows it held, or whether it is in legacy mode, a removal through the manager calls it with every row removed, in the order given and as they were before they went, with `removed: true`, and the rows keep their ordinals until `retractAbsentRows` takes them out, which tells the strategy again. A sharded `addMessage` that fails partway takes a shard a host's `onMessage` listener presented out of the window as it removes the shards it stored, and calls it, with `removed: true`, as `removeMessages` does. A `presentRows` that puts a body back whole, its first shard out and later ones in, calls it for those later shards before `onPresented` hears the body; where that call's hook moves the store's branch, sets a strategy, starts an initialization or closes the manager, the body waits, as rows a hook stopped do, and is heard once the strategy is initialized, where the window of the branch it initialized on holds it. `retractRows`' second call, for rows the store no longer holds, waits the same way after such a hook of its first. In legacy mode a removal calls nothing: the window is the record, and a strategy that folded the row keeps what it folded, as before.
  - Fire and forget, as `onPresented` (#288): a throw or a rejection is logged as `Strategy onRetracted failed for …`, naming the rows, and the rows stay out. A call's tombstones are one record (see the window index entry), so a write the store refuses takes nothing out and tells the strategy nothing. While the strategy initializes, the calls wait and are made in order once it has, before the rows presented meanwhile are heard; they wait for the manager's strategy, whether or not the one initializing has the hook, so one set with `setStrategy()` meanwhile is told; a row presented again since is still given, and a row the initialized branch holds at the ordinal it left, in its window and its record (a branch made before it left), or any row while that branch is in legacy mode, is left out.
  - `AutobiographicalStrategy` (and `KnowledgeStrategy`) let go of what covers a row that left, every row `ids` names: each L1 with the row among its sources is dropped, with every summary above it, and a summary the drop leaves without its parent renders and merges again; each chunk record holding the row gives it up and is compressed again over the rows it keeps (one left with none is removed). The summaries, chunk records and merge queue are written one after another, the summaries first, with one `[autobiographical] … row(s) left the window` warning naming what changed. Each write is of the whole state, so where another strategy instance sharing the store has written the summaries or chunk records since this one read them (its own let-go of a row, which this one doesn't hear), the strategy first takes the store's up and lets go, beside the rows it is told of, of each row out of the window that they still fold, with an `[autobiographical] the store's summaries or chunk records aren't as this instance holds them …` warning: it writes back nothing the other instance dropped. It reads a state for this only where the state's revision on the branch (`stateHeadOffset`) has moved since the strategy last held it as the store did (its load, its own writes, or such a read that found the two alike), so a retraction reads neither state while nothing else has written them; on a chronicle without `stateHeadOffset` it reads both at each retraction. A stored chunk record the load leaves out (with no id, or no rows) doesn't count as such a write. Nor does the strategy wait for a let-go of its own to take another manager's up: before each compile that isn't a dry run, and as rows enter its window, where the window's length has changed since it last looked, it lets go of each row out of the window that it still folds, taking the store's state up first, with one `[autobiographical] row(s) … are out of the window and still folded by this instance …` warning, so it doesn't render the summary over a row another manager took out. An audit-only strategy doesn't (its open leaves such rows folded for inspection, below), and a failure is logged and the compile goes ahead. Should the process stop between those writes, the next open repairs what is left: a chunk record whose L1 is gone is compressed again, a queued merge of a dropped summary goes, and, once a host presents, under `topologyPolicy` `'reject'`, a record whose rows the window holds apart is trimmed to its longest run, its other rows chunked again where the window holds them, with one `[autobiographical] the window holds the rows of … uncompressed chunk record(s) apart` warning, so it is not compressed across the window. A compression or merge in flight over the row writes nothing when it lands, also in another strategy instance sharing the store, which doesn't hear the row go: a merge reads the store's summaries before its call and again before it writes, and one with a source the store no longer holds writes nothing (found before the call, it makes none); an L1 reads its chunk record before it writes, and writes nothing unless the store still holds the record uncompressed, over the rows it held when the compression began. Either then takes up the store's state, with an `executeMerge: … source(s) dropped …` (found before the call, `… source(s) missing from the store (dropped by another instance sharing it, or a write of this one's that failed) …`) or `discarding L1: its chunk record … changed in the store mid-request` warning. So an undone turn's rows don't render folded after the undo, and a redo, which presents them again at the end of the window, renders each once, raw there until it is folded again. A removal through one manager unfolds the row on every reader the host repairs with `retractRemoved` or `retractAbsentRows`, not only on the manager that removed it. The cost is the fold work over those rows, on each reader: the summaries above them are written again. Under `autoTickOnNewMessage` it starts background compression from `onRetracted` too, as from `onPresented`, so a retraction, or a removal once a host presents, can start model calls. In legacy mode nothing changes. `PassthroughStrategy` and `WindowedPassthroughStrategy` define no `onRetracted`.
  - A row that left and was presented again before the strategy heard it go (both while it initialized) is in the window again when it is told: what covered it at its old place goes all the same, and a chunk record made over it at its new place keeps it. Should the strategy never hear it go (the process stopped between the window's tombstone and the strategy's own writes), its next open, once a host presents, demotes the summary the row's new place leaves non-contiguous instead of refusing the store with `StoreTopologyError`: the summary is dropped with every summary above it, an L1's chunk record is compressed again over its longest run of rows the window holds together, and its other rows are chunked again where the window holds them, with one `[autobiographical] the window holds the leaves of … apart` warning. The demote takes every summary the open's topology audit names once a host presents, whatever made it non-contiguous, and the open throws `StoreTopologyError` only for what the audit still names after it: a store whose crossed ownership predates presentation (#122's cross-era merges, hand surgery) is demoted at its first open after a host presents, not refused, so an operator who wants it kept for a repair opens a copy with `topologyPolicy: 'report'` and `auditOnly: true` (a `'report'` open alone still lets go of what covers a row out of the window, below). The audit runs in the order of the strategy's view: record order in legacy mode, window order once a host presents. This applies under `topologyPolicy` `'reject'`, the default; `'report'` and an audit-only open record the summary and leave it as they find it, and a store in legacy mode is refused as before. `StoreTopologyError`'s message advises an open with `topologyPolicy: 'report'` and `auditOnly: true` to inspect a store it refuses, and says that such an open still writes the load-time repairs of what readers can't use (as every open does) and that a `'report'` open without `auditOnly` also lets go of what covers a row out of the window (only `'reject'` demotes), so a store is inspected as it is only through a copy.
  - A row that left and stays out, which the strategy never heard go (the process stopped between the window's tombstone and the strategy's own writes, or a manager whose strategy has no `onRetracted`, such as `PassthroughStrategy`, took it out), is let go of at the strategy's next open once a host presents, as `onRetracted` lets go of it, with one `[autobiographical] … row(s) out of the window are still folded` warning naming the rows and what changed: it no longer renders inside its summary. The rows are those the window index took out and hasn't presented again (the new optional `WindowIndexView.left()`); a row removed before the window was written down was never in it, and what folded it stays, as in legacy mode. This applies under any `topologyPolicy`; an audit-only open changes nothing.
  - Another strategy instance sharing the store also reads the window before it writes over a row: an L1 or a merge whose span holds a row out of the window (`WindowIndexView.left()`) writes nothing, also where the store's chunk record and summaries don't say so (a `KnowledgeStrategy`, which keeps no chunk records, or an instance whose own writes after the window's tombstone failed), and the instance lets go of the row as its `onRetracted` would have, with a `discarding L1: row(s) … left the window mid-request through another instance sharing the store` or `executeMerge: row(s) … under its sources left the window …` warning; found before a merge's call, it makes none. A chunk's compression makes the same reads, of its record and the window, before it begins: an adoption of an L1 the instance holds over the chunk's rows, a drop of a chunk that L1s already cover and a thin chunk's stub, which make no call, write nothing over a row another instance let go of, and no model call is made for such a chunk, with a `not compressing chunk …: … before its compression began …` warning; the instance takes the change up as after a call. After the call the same reads come before the adoption of an L1 the store holds over the chunk's rows, and a compression that waited on another instance's call over the same chunk asks the window before it adopts that call's L1: where a row of the span left the window, or left and was presented again, through a manager whose strategy didn't let go of that L1, nothing is adopted and the rows are let go of, with a `discarding L1: …` or `not adopting the L1 of the compression it waited on: …` warning. A merge whose call the provider rejects for the request (`context_length`, `invalid_request`, `safety`, `unsupported`), which counts an attempt against its queue entry and writes the queue, or quarantines the group at `mergeAttemptLimit`, first makes the checks it makes after an answer: where a source was parented or dropped while the call was out, or a row under one left the window, the rejection counts nothing and nothing is written, with an `executeMerge: … its rejection is not counted, and nothing is written` warning, so the queue entry another instance's let-go removed isn't written back and the obsolete group isn't quarantined.
  - A compression that ends with no summary asks the same before it quarantines its span: where another instance sharing the store gave a row of the span up from its chunk record, or the row is out of the window, it writes no `exhausted` record and sends no alert, with an `[autobiographical] the ladder ended with no summary and quarantines nothing: …` warning, and takes the change up as an L1 does.
  - The open's demote also takes an L1, or an uncompressed chunk record, whose rows the window holds together but in another order, as a row presented again right after the rest of them leaves them when the strategy never heard it go: the L1 is dropped, with every summary above it, and its record compressed again over the rows in window order, and such a record holds them in window order, with the `the window holds the leaves of … apart or out of order […]` (or `… uncompressed chunk record(s) apart or out of order`) warning. So does a summary above L1 whose leaves, read through its L1s in the order it holds them, the window holds in another order, though each L1 is in order and the leaves stand together (one L1's row presented again after a later L1's rows): it is dropped, with every summary above it, and its L1s and their records stay, with the same warning. The audit places only rows a chunk or an L1 owns, so the demote also parts an L1's rows, or a record's, at a row no chunk owns (one in the recent window, or kept raw by a pin) that the window holds between two of them and the record doesn't, as where a row was presented again after it: such an L1 is dropped and its record trimmed to its longest run, and such a record is trimmed, as for a hole. A row the record holds between them too is one a summary may have been minted across, which the audit leaves, and the demote does too.
  - `StoreTopologyError`'s message also says that the open that threw it has already written its load-time repairs and, unless it is audit-only, once a host presents, what it demoted and let go of, so an operator who reads it knows the store was changed before the advice to inspect a copy.
  - A removal of a range through the manager (`removeMessages`, or a sharded `addMessage` that fails partway removing what it stored) takes the window's rows out and tells the strategy even where pruning the `holdCompression` holds it ended throws, as `removeMessage` does where the context log's work throws.
  - A sharded `addMessage` that fails partway, whose read of the shards it removes throws, still takes a shard a host's listener presented out of the window, and tells the strategy by the shard's id alone, with `removed: true`, as `removeMessage` tells a row it couldn't read.
  - A call that waited for the strategy's initialization tells a row only where the window of the branch the strategy initialized on held it: where that branch's index took it out, holds it at another ordinal and its own index once gave it the call's, in the record that gave it there where the call left it (presented again since), or holds it where the record no longer does. A branch made before the row was presented never held it, or presented it on its own, in records of its own, at whatever ordinal, and isn't told.
  - A row of a call that waited, which another manager removed before the call was made, is told by its id alone, with `removed: true`, in a call of its own after the rows of that call the store holds, as `retractRows` tells such a row.
  - `scripts/repair-topology.ts` plans over the namespace's window once a host presents rows to it: the rows presented, in the order they were, as the strategy reads them (the `--messages-state` slot only: rows a manager merges from auxiliary slots aren't in the plan, as before). Over the record, a summary the window holds apart read as clean. The verification after `--apply` is a default open: it reads the shared `messages` slot whatever `--messages-state` names, so after a repair of another slot (an isolated manager's, `<namespace>/messages`) it doesn't audit the slot repaired, as before.
  - The read of the window by which another strategy instance sharing the store finds a row of an L1's or a merge's span out of it (above) also finds one that left and was presented again through the other instance, which `WindowIndexView.left()` no longer names: an L1, and a merge after its call, compare the span's ordinals with those the window gave its rows when the work began, and each check, a merge's at its start too, finds a row the window holds past every later row of the span, where a presentation puts a row presented again. Either writes nothing, and the instance lets go of the row as its `onRetracted` would have, so its chunks are made again where the window now holds the row, with a `discarding L1: row(s) … left the window and were presented again elsewhere in it mid-request …` or `executeMerge: row(s) … (and […] were presented again elsewhere in it) …` warning. A span the window holds out of order with nothing moved, as the leaves of two summaries whose rows cross are, isn't read as moved, also where a row of one is a row the window doesn't hold (removed before the window was written down): a merge of such sources (kept under `topologyPolicy` `'report'`) is refused by its topology check, and nothing is unfolded. A summary over a row that stands past a run the next summary holds can't be told from a row presented again, and is read as one. A merge's check at its start, which has no reading from before to compare with, doesn't find a row presented again that is the last row under its sources, or that stands before a row under them the window doesn't hold; the check after its call does.
  - A chunk record that keeps a row presented again, beside a row of its own that didn't leave, holds its rows in window order, a row the view filter hides (`viewFilter`) at its own place in the window, which the window's ordinals give before the filter; so the record's chunk stands in window order, and an L1 over it is written once. The open's demote keeps such a hidden row in the record it trims to its longest run: the view never lists the row, so released it would never be chunked again.
  - A state write that throws while the strategy lets go of a row (the summaries', the chunk records' or the merge queue's) is read back, since a write can land and then throw: `AutobiographicalStrategy` holds what the write put where the store holds it (as the store keeps it: a lone surrogate half in a summary's text reads back as U+FFFD), and what it held before where the store doesn't. Where the store can't be read to tell, it holds what the write put, so it writes nothing back that it let go of; the next open repairs what the store may still hold. Its chunks are rebuilt over the window all the same: the failure is logged as `Strategy onRetracted failed for …`, the writes after it aren't made, and the next open, once a host presents, repairs what they would have done, as after a process stop between them.

- Taking rows removed from the record out of a window that didn't hear them go (agent-framework #291). A removal through one manager takes the row out of that manager's window, but another manager whose window holds it (on the same slot, or merging it as an auxiliary one) isn't told: the row leaves its listing and its compile, while `ordinalOf` still gives its ordinal.
  - `retractRemoved(ids)` takes out each named row the window holds and no merged slot holds any more on the store's branch, a tombstone at its ordinal, so no other row's ordinal moves, and returns the ids taken out, in window order. Every other id is passed over: one the window doesn't hold, and one the record still holds, such as a row a branch made before the removal keeps. A removed body is named by each of its shards.
  - `retractAbsentRows()` takes out every row the window holds that no merged slot holds any more, for a host's boot pass over removals no live manager heard, and for a removal whose own tombstone couldn't be written.
  - The strategy is told the rows that left (`onRetracted`), by their ids alone (`info.ids`, with `rows` empty) and `removed: true`, since the store holds no row of them to give, so a folding reader lets go of what it folded of them as the manager that removed them did: in presented mode a removal through one manager unfolds the summaries of every reader the host repairs this way. A reader not told would keep its summaries of the removed rows, and a large removal would leave most of its chunk records naming no row, which halts its compression (`FAIL-CLOSED`). The cost is a refold, on each such reader, of the rows its dropped summaries kept.
  - Neither writes anything in legacy mode: they never write the window down, nor finish a write-down cut short, and they write nothing to an index in another version's format. A row of an auxiliary slot the manager no longer merges reads as removed, so open the manager with every slot its window was presented from before calling either.
  - Where the manager's own work around the strategy's call fails (the context it builds), `retractRemoved` and `retractAbsentRows` log it and return the ids taken out, since the tombstones have landed and a later call passes over those rows, and the call waits, to be made at the strategy's next notification, as `retractRows`' does.

- Each manager has a window: the stored rows its agent was shown, in the order it was shown them (agent-framework #291). Every strategy read and every compile follows the window, while the store's record keeps the order rows arrived in, so agents that share a slot, or one that merges another's with `auxiliaryMessageViews`, can each be sent what their own requests carried. Until a host's first `presentRows` (or a `retractRows` that names a row) writes the window down on a branch, the manager is in legacy mode: its window is the merged record itself, read live, compiles send byte for byte the messages they sent, and nothing new is written to the store. A compile's provenance does change: its rendered layout is `v: 3` (see the fold-journal entry).
  - `presentRows(ids)` presents rows: they enter the window after the rows already there, in the order given, and it returns each one's index ordinal. A body stored as shards goes whole, named by the id `addMessage` returned for it. It refuses, presenting nothing, an id no merged slot holds, a row already in the window, a row named twice and a later shard named without its first. An index that pre-release builds wrote one record per row, before batched writes (below), can hold a body's first shards in the window and the rest out, left by a call cut short partway through the body or by a branch or `derive()` cut between its shards' presentations; naming the body again, by its first shard's id or by the first shard the window lacks (which `getUnpresentedMessages()` lists with the rest), presents only the shards it lacks, at the end of the window, and the shards in it keep their ordinals. A row presented in between stays between the two runs, and compile provenance then reports neither complete. A body such an index holds the other way round, its first shard out and later ones in (a `retractRows` cut short after the first shard's tombstone), is put back whole: naming it by its first shard's id takes its later shards out and presents the body at the end, in body order, in the call's one write, and the strategy hears those shards leave (`onRetracted`), then the body enter. The first call on a branch writes the window down as it stands (every row of the record, in record order, then a header), in one record, and finishes a write-down such an index holds interrupted; from then on the window grows only by presentation. A host that presents starts each agent's window at boot, with `presentRows([])`. The header is written last and is what switches the mode, so a write-down such an index holds cut short, by a failed append or a crash, leaves the manager in legacy mode, its window still the whole record, and the next `presentRows`, or a `retractRows` that names a row, writes only the rows still missing, then the header (a call that writes nothing in legacy mode, such as `retractRows([])`, leaves it as it is).
  - `retractRows(ids, { undone? })` takes rows out. Each leaves a hole at its ordinal, so no other row's ordinal moves, and a row presented again takes a new ordinal at the end. With `undone`, they are an undone turn's rows, which `getUnpresentedMessages()` leaves out until a later `presentRows` names them. `retractRows([])` writes nothing, in either mode. Any other call in legacy mode is a mode switch: it writes the window down first, as `presentRows` does, so rows stored after it enter the window only when presented.
  - Reads: `windowMode()` (`'legacy'` or `'presented'`), `ordinalOf(id)`, `indexLength()`, `presentedLength()`, `getPresentedMessages()` (the window before the view filter, the same array while it is unchanged), `getUnpresentedMessages()` (rows that arrived and weren't presented, in record order, with the shards lacking from a body whose first shards are in the window, even an undone turn's) and `newestWindowSequence()` (the newest store sequence among the rows in the window: a row's own, not the write that presented it, so not where the window reached; for that, compare ordinals). New exports: `windowIndexStateId(namespace)` and the `WindowMode` type. The mode, the newest row and the state are named by the window, apart from `acceptRound`'s `presentation`, which says how a provider round carried a compile and has nothing to do with `presentRows`.
  - Once a host presents, the view filter applies to the window, `renderAsNewest` renders a row the window doesn't hold yet as null, and `noteRequestSent` vouches only for rows in the window: present the rows a request carried before noting them.
  - The window is a Chronicle append-log state, `<namespace>/window`, registered at the first presentation, so it is per branch and survives a restart. An index in a format this version doesn't read (a header naming another format, or items it can't read and no header) reads as the record, with a warning, and `presentRows` and `retractRows` refuse to write to it. So does a window state that holds no list of items, such as an object another writer set there, and one whose value the store can't give as JSON: the window is the record (legacy mode), one warning says what the state holds (`holds an object ({"someone":"else"}), not a list of index items`, `holds a value that isn't JSON (…)` or `holds records the store can't read back as one value (…)`), and `presentRows` and `retractRows` refuse to write to it with an error that says the same. A read of the state that fails any other way is thrown, and the next read tries again.
  - Each write to the window is one record, at one sequence, through chronicle's `appendManyToStateJsonWithIdentity` (the identity-stamped batched append of chronicle 0.6.0, which this release requires: a manager over a store handle without it is refused at open, `derive()` and `reopenDerived()` with `ContextManager: the store handle has no appendManyToStateJsonWithIdentity, …`, before any record changes; see the chronicle entry): the write-down, the rows of one `presentRows` call, and the tombstones of one `retractRows`, `retractRemoved` or `retractAbsentRows` call or of one removal. The store keeps or loses such a record whole, and a write it refuses has written nothing: a refused write-down leaves the manager in legacy mode, a refused `presentRows` enters no row and tells the strategy nothing, and a refused `retractRows` takes nothing out. After any throw the window index is read again from the store. A write of one row is one record, through the single form. A manager reads what another handle on the same namespace wrote to the window since its last reading, not the whole index again, where that reading is still a prefix of the index (the chain holds the record that wrote its last item, which also holds across a branch switch to a branch made after that item); otherwise, and on a store without chronicle's `getStateSlice`, it reads the index whole. `bench/window/reload-bench.mjs` measures the read that follows another handle's write, and checks both readers end with the writer's window: in one run on one machine (Node 26.5.0, a linked chronicle tree that reports 0.5.1), reading the index whole took 2.8 ms at 1,000 items and 57 ms at 50,000, against under 50 µs at either size reading what was appended since. These are one synthetic store's numbers, to be measured again against chronicle 0.6.0 as published. Pre-release builds, before batched writes, wrote every row presented, and every row of the write-down, as a record of its own; an index they wrote reads as one written in batches, and context-manager writes none. The first batched record moves the store to chronicle's `MANIFEST` version 2 (see Breaking). A batch is one presentation point: a cut at any row it presented keeps the whole batch (see the `branchAt` entry). `bench/window/write-down-bench.mjs` measures the write-down in one record and in one record per row, as those builds wrote it, and checks the two leave the same window; in one run on one synthetic store of 50,000 rows on one machine (an Apple M5, under other load), the write-down took 69 ms in one record against 4.2 s in 50,001, the log grew by 1.9 MB against 15.3 MB, and a reopen that reads the window took 0.05 s longer than one before the write-down against 0.6 s longer. These are one store's numbers, not a guarantee for a resident store. That run used a pre-release chronicle (a linked tree of chronicle#62, before 0.6.0 was published) whose commit wasn't recorded, and its Node version wasn't recorded either, so the figures are to be measured again against chronicle 0.6.0 as published; the harness now prints the Node version and the chronicle it loaded with its results.
  - `presentRows`, `retractRows`, `retractRemoved` and `retractAbsentRows` throw `WindowWriteOutcomeUnknownError`, a new export from the root, when the store throws on the window index's write and the index then can't be read again to tell whether the write landed. Where it reads again, the write's own error is thrown, whether the store kept the write or refused it: `ordinalOf` or `windowStatusOf` tells which, the strategy has heard what a kept write did (where the manager's own work around the strategy's call fails, such as the context it builds, that is logged and the rows wait for the strategy's next notification), and a retry of one is refused (in the window already, or not in it). The error carries the write's own error as its `cause`, the failed read's as `readError`, the call as `operation`, and the rows the write would have put in and taken out as `entering` and `leaving`; its message ends with the cause's message. The write is one record, so the store holds all of it or none of it, and `windowStatusOf` tells which once the index reads: a row that entered is refused by `presentRows` as in the window already, and a row that left by `retractRows` as not in it. For `retractRemoved` and `retractAbsentRows`, whose rows the store no longer holds, `windowStatusOf` reads `'absent'` either way: `ordinalOf` tells (undefined once a row is taken out), and calling either again takes out only what is still there. So it does for a row a `retractRows` takes out by its id once another manager removed it, and the error's message says so. The strategy hears what the write did (`onPresented`, `onRetracted`) at the next write to the window on the branch it was made on, `presentRows([])` among them, before that call's own work, and hears nothing of a write the store didn't keep; where the store can't say which branch that was, nothing waits (below), and the error's message says so.
  - A branch starts with the window as it stood at its branch point: `fork()` and `branchAt()` carry it, and `derive()` lists it among the states the manager owns, whatever the strategy's derivation manifest names. A manager derived at the head starts with its parent's window and its arrived-and-not-presented rows, from the parent's reading of the window rather than a new read of the store. One derived from `atSequence` starts with the window as it stood then, which names only rows stored by then. `reopenDerived()` finds the window on the derived branch. A parent that hadn't written its window down by the branch point (its first `presentRows`, `presentRows([])` among them, or a `retractRows` that names a row) has no window written there, and the branch is in legacy mode, its window the record up to the cut: a cut at the sequence of a row stored before the write-down holds that row in the child's window.
  - A row removed with `removeMessage` or `removeMessages` leaves the window as `retractRows` takes a row out: a tombstone at its ordinal, so no other row's ordinal moves. In legacy mode nothing is written. A removal through another manager on the same slot isn't heard: a host takes that row out of each other window that holds it with `retractRemoved(ids)`, naming the rows the removal took, or with `retractAbsentRows()`, which finds every such row, at boot say (see the entry for them); each tells that manager's strategy, which lets go of what it folded of the row. `retractRows` takes a row the store no longer holds out by its id too, and also takes out a row the record still holds, which those two pass over. A tombstone that can't be written is logged, and the removal stands; so is a range whose rows can't be read before it is removed (its event names only its ends), and the strategy then isn't told of them either, until `retractAbsentRows` takes them out and tells it. Until one of those calls takes such a row out, it keeps its ordinal: the window's listing and the compile leave it out, but `ordinalOf` still gives its ordinal and a strategy's `StrategyContext.window.ordinals()` still maps it, so a host that keeps watermarks by ordinal takes it out of each window that holds it.
- `MessageStoreView.positionOf(id)`, optional: a message's position in `getAll()`. Compile provenance finds a raw body by its position instead of its sequence, since a window needn't be in sequence order; a run of raw entries still costs one lookup and reads no stored message (#273).
- A write to the window that first settles an earlier write whose outcome was unknown (`WindowWriteOutcomeUnknownError`) throws, writing nothing, when a strategy hook that hears what the earlier write did moves the store's branch: the call was given the record of the branch it was made on, and would have written that record down into the other branch's window, or taken out of that window every row the record lacks. Its error names both branches. The earlier write stays settled; one waiting behind it on the same branch isn't heard on the branch the store moved to, and waits for the next write on its own. A call made again works on the branch the store is on.
- A window write whose outcome is unknown waits to be settled on the branch the store was on before the write, read then, so a store that can't say its branch once the write has thrown still settles it at the next write on that branch. Where the store can't say its branch before the write either, nothing waits: a warning says so, and so does the `WindowWriteOutcomeUnknownError`'s message, which says the strategy reads the window at its next select instead of that it hears at the next write. A later window write made while the store can't say its branch, where such a write waits, throws, writing nothing and settling nothing, since it can't tell whether the write waits on its branch; the write after it, once the store says its branch, settles it first.
- A write-down (the first `presentRows` or `retractRows` on a branch in legacy mode) that the store throws on, where the window index then can't be read again to tell whether it landed, throws `WindowWriteOutcomeUnknownError` too, with `entering` and `leaving` empty and a message that says whether the window was written down is unknown; `windowMode()` tells which once the index reads. A write-down puts no row in the window and takes none out, so nothing waits to be heard.
- A window state that holds JSON `null` reads as another version's index too, as one that holds an object or a string does (`holds null, not a list of index items`): the window is the record, with one warning, and `presentRows` and `retractRows` refuse to write to it. A state with no record at all is still no index, and the first presentation writes the window down.
- Finishing a write-down that an index of pre-release builds holds cut short, where a slot merged since (`auxiliaryMessageViews`) holds rows stored before the ones it wrote, takes those out and writes every row of the record again, in record order, in the call's one record, so the window is the record as legacy mode read it, not the rows written first and the older ones after them.
- A removal through the manager (`removeMessage`, `removeMessages`) whose telling of the strategy fails in the manager's own work (the context it builds) logs it, and the call waits, to be made at the strategy's next notification, with the rows as they were before they went.
- A removal the strategy's `onCompressionHoldsReleased` hook makes through the manager, while a removal's release of holds runs it, leaves the outer removal's rows to leave the window and be told as that removal read them.
- A `presentRows` whose write lands and whose read of the index after it, for the ordinals it returns, throws goes as a write that threw: the strategy hears the rows that entered before the read's error is thrown, where the index reads again, and otherwise the call throws `WindowWriteOutcomeUnknownError` and the strategy hears them at the next write on that branch.
- Finishing a write-down that an index of pre-release builds holds cut short, where a row it wrote has since been removed in legacy mode, takes that row out without counting it among the rows that left the window (`WindowIndexView.left()`): it was never in a presented window, so a folding strategy keeps what folded it at its next open, as after any removal in legacy mode.
- A removal through the manager whose settling of an earlier window write (one whose outcome was unknown) runs a strategy hook that takes the removed row out itself (`retractRows`) tells the strategy the row left once, by that hook's call.
- A removal through the manager whose strategy's `onCompressionHoldsReleased` hook, which the removal's release of holds runs, moves the store's branch (`switchBranch`), or whose settling of an earlier window write runs a hook that does (the tombstones' write then refuses, writing nothing), takes nothing out of the window of the branch the store is on then, whose record may still hold the rows, and tells no strategy; it warns, and on the branch the removal was made on the rows keep their ordinals until `retractAbsentRows` takes them out there.

- Window reads for a host that presents rows (agent-framework #291).
  - `windowStatusOf(id)` says where a row stands with the manager's window, before the view filter, as the new exported `WindowStatus` type: `'in'` the window, `'out'` of it (stored and not presented, or taken out without `undone`: exactly the rows `getUnpresentedMessages()` lists, so an undone shard is `'out'` while a shard of its body before it is in the window), `'undone'` (an undone turn's row, which that list leaves out until a redo), or `'absent'` (no slot the manager merges holds it). In legacy mode every row the merged slots hold is `'in'`. A row removed through another manager reads `'absent'` while this manager's `ordinalOf` still gives its ordinal, so a host can tell which rows to take out of each other window. It looks the row up by its sequence (`MessageStoreView.sequenceOf`: from the store's listing while that is cached, as during a compile, and from the stored item otherwise) rather than reading it whole, reads the merged record's listing only for an undone turn's row, to find the shards of its body before it, and writes nothing.
  - `branchSequenceOf(messageId)` gives the sequence `branchAt(messageId)` cuts at, without making a branch, for a host that accounts for a cut (the rows a rollback leaves out of the record, and those it keeps there but not in the window). It throws `Message not found` as `branchAt` does.
  - `getUnpresentedMessages({ afterSequence })` lists only the rows stored after the sequence, the same rows the whole listing gives with a greater sequence, found by a binary search over the merged record's listing, so a call walks only the rows stored since in that listing, which is built once per change of the record (with auxiliary slots, merged and sorted), as a compile's reads are. It throws a `TypeError` for an `afterSequence` that isn't a number.
  - `resetHeadWindow(text, { metadata })` stores the `[Topic Transition]` message with the metadata given. Once a host presents rows on the branch, the transition is presented before the head window is reset to start at it, so the head window starts at a row the window holds and the strategy hears it at its presentation. A transition a host's listener of its add (`onMessage`) presented already is left as it stands; one a strategy stores as shards is presented where any shard of it is out of the window, so a listener that presented its first shard before the rest was stored leaves the rest presented after it, and its hook taking a shard out again rejects as taking the transition out does. A presentation that fails rejects naming the stored message, without resetting the head window, with a message that begins `ContextManager.resetHeadWindow's presentation of its transition failed:` and says whether the window holds the transition: stored and presented, where the presentation landed before it threw; stored and out of the window; or stored and maybe presented, where the window can't be read. It rejects too, without resetting the head window, when the strategy's `onPresented` hook for the transition takes the transition out of the window again, since the head window can't start at a row the window lacks. In legacy mode nothing more is written.
  - `resetHeadWindow` rejects in the same way, naming the stored transition as stored and maybe presented, without resetting the head window, where a read of the window before the transition's presentation or after it throws (its message begins `ContextManager.resetHeadWindow couldn't read the window`).
  - Each of these rejections, and the one for a listener of the add that closes the manager, sets a strategy or moves the store's branch, says where the transition stands as the store and then the window tell it when the call rejects: no longer stored where a host's listener of its add or a hook its presentation ran removed it, through this manager or another on the slot (`presentRows` then refuses its id), not that it is stored; presented; presented in part, where a listener of a sharded transition's first shard's add presented the shards stored by then; or stored and out of the window (stored, in legacy mode, where the window is the record). Where they can't tell, because the store is on another branch than the add's, can't say its branch, or can't say whether it still holds the transition, it says what the call last knew of the add's branch, and, once a host presents, that it is what the call last knew (`was stored … as the call last knew`; in legacy mode it says `is stored`, as before). In legacy mode the reset reads no record first, as before.

- `RenderStats.planVsActual` gains `floorTokens`, `hardBudget` and
  `queuedReliefTokens` on adaptive compiles (#415), logged as `floor=`,
  `hardBudget=` and `queuedRelief=` on the `[plan-vs-actual]` line. The
  floor is the cheapest plan the summaries held allow, head and tail
  included, whatever the folding strategy picked; a compile refuses once its
  plan passes `hardBudget`, and every plan does once the floor does, so
  `hardBudget - floorTokens` is how far the store is from the point where
  every compile refuses. `queuedReliefTokens` estimates what the queued L1s
  and merges would take off the floor once they land, each chunk priced as
  the compile would send it, as the floor prices it. Work the gates tick
  reads keep from a summary counts as zero: everything without a compression
  model or a membrane, every chunk while the `maxSpeculativeL1s` cap holds, a
  chunk the compression quarantine holds or deferred for the host's tools,
  every chunk from the first a compression hold reaches, a merge holding a
  source a hold or a merge-quarantine record keeps out or one already
  merged, and every merge from the first a hold blocks. It doesn't replay
  the rest of tick (an exact L1 the store holds, the overlap guard, a merge
  whose covered messages a pin or a lock keeps in the floor), so it is an
  estimate, not a promise. Under `kv-unified` the floor takes that solver's own constraints,
  locks included, and is exact. The other folding strategies give pins
  precedence over locks in ways those constraints don't follow, so there the
  floor counts no lock. Outside `kv-unified` the floor is a lower bound: a
  floor over `hardBudget` means every compile refuses, and one at or under it
  doesn't promise a plan fits. A floor that can't be computed, or that no
  cut can meet, leaves the fields out and is said once per cause, causes
  that differ only in their numbers counting as one, and once more by each
  load that meets it, as `[autobiographical] floor not computed`.
- `OverBudgetDiagnostics` gains `floorTokens` and `queuedReliefTokens` on
  the adaptive refusals that come once the plan is made, when its floor was
  computed, and the refusal's message then names them as `floor=` and
  `queued relief=`. The refusal for a head and tail that alone exceed the
  budget comes before the plan, so it carries neither. Under `kv-unified`,
  a floor at or under the budget means the refusal isn't for want of
  summaries, since a plan that fits exists. Outside `kv-unified` the floor is
  a lower bound: a floor over `hardBudget` means every compile refuses, and
  one at or under it doesn't promise a plan fits. A floor still over
  `hardBudget` once the queued relief is taken off means draining the queue
  alone isn't expected to clear it, the relief being an estimate.

- `ContextManager.generateTransitionSummary()`: the transition summary
  `resetHeadWindow()` would write of the head window as it stands, storing
  nothing (the strategy's `generateTransitionSummary` over the manager's own
  strategy context, which a host reached before only through a cast). It
  refuses as `resetHeadWindow()` does, before the manager is initialized and
  for a strategy that can't reset its head window, and also when the manager
  is initialized again or its branch moves while the summary is written. A
  host that checks its own conditions between this call and
  `resetHeadWindow(summary)` (an idle agent, nothing moved) stores a
  transition only when they hold.

- `WriteLandedError` and `WriteOutcomeUnknownError`, exported from the root:
  what `addMessage` throws when it fails with some of the message stored, or
  can't tell whether some is (agent-framework #844). What a failed
  `addMessage` throws tells a host which of three things happened:
  `WriteLandedError` means the store holds the rows of the message its
  `landed` names, in store order, and no others; `WriteOutcomeUnknownError`
  means the manager can't tell whether the store holds some row of the
  message, because the read of the store that would tell threw, or the write's
  branch moved, so the manager can't read it; any other error means the store
  holds none of the message, so a host that stores the message another way
  when an add throws can do so then, and not store it twice. Both carry the
  write's own error as their `cause`, and their messages end with the cause's
  message.
  - `WriteLandedError` is thrown when a row stays: a message stored as one
    row, whose append failed after the row landed (the manager's own store
    listener failing inside it; a host's `onMessage` listener's throw is
    logged and doesn't fail the write, unless that log throws too: see
    `onMessage`), or the shards of a sharded write that failed partway and whose
    removal of what it stored failed too, a body short of its `shardCount`.
  - `WriteOutcomeUnknownError` names what the manager knows: `landed`, the
    rows it knows are stored, possibly none; `unknown`, rows the write
    stored that a removal that threw may have taken out, where the store
    can't be read to tell which stayed (the removal is one write, so all of
    them stayed or none did); and `unnamed`, 1 where the store can't be read
    to tell whether the row of the append that failed the write landed (an
    append that throws returns no id), else 0. It is thrown for a message
    stored as one row, or a sharded write's first shard, whose append threw
    where the store can't be read to tell whether its row landed (nothing is
    removed, and the failed read is logged), and for a sharded write that
    stored shards before the failing one, where that read failed and the
    removal of what it stored failed too, or the read of what that removal
    left failed. A read of the store, once it reads, tells the rest.
  - A write that fails before a row lands throws its own error, unwrapped: a
    refusal of the message or of a shard as chunked (`MalformedContentError`),
    a chunking the manager refuses, a strategy not initialized, a store that
    refuses the first append. So does a sharded write that fails partway,
    once it has removed the shards it stored: the removal takes the failing
    shard's row out with them where it landed, whether or not the store
    could be read to tell that it did.
  - The add may have gone unheard: a failure in the manager's own listener
    ends the event before a host's `onMessage` listener hears it. A sharded
    write's shards before the failing one were heard as each was stored, so a
    listener that presents rows as they are added may have presented them.
    Once a host presents rows, present the first row of `landed` that
    `windowStatusOf` doesn't read `'in'` on the branch the store was on when
    `addMessage` was called (read `currentBranch()` before the call; where a
    listener's move stopped the write, switch back first, since the shards
    are there, and a `WriteLandedError`'s `cause` names it too), if any,
    which `presentRows` takes as naming the rest of the body: it refuses a
    row already in the window, and a later shard whose earlier shards
    aren't all in it (where a listener took a presented shard out again,
    say). A `holdCompression` hold the add placed
    on them stays until `releaseCompression(landed)`. `resetHeadWindow`
    rejects with either error when its transition's add fails so, without
    resetting the head window.

### Changed

- `branchAt(messageId)` finds a row of an auxiliary slot too, where it threw `Message not found` before (agent-framework #291). Once a host presents rows on the branch (`presentRows`), a row is in the window only from the write that presented it, so for a row the window holds the branch is cut at that write, the one that presented the last of its body's shards, rather than at the row's own sequence, and never before that last shard's own sequence, so the new branch's record holds the whole body. The new branch's window is then the window as that write left it: the row, and every row in the window then (a row taken out before it isn't). One `presentRows` call is one write (see the window index entry), so a row it presented is cut after the whole call, and the new branch's window holds the rows that call presented after the row too; a host that wants a cut at each of an agent's own rows presents each in a call of its own. Rows stored after the row but before that write, and not presented by it, are in the new branch's record, arrived and not presented; rows stored after the write are not. A row the window doesn't hold, and every row in legacy mode, is cut at its own sequence, as before: a row taken out of the window is cut there too, not at the write that presented it. A row the window holds from its write-down (the first `presentRows` on the branch) is cut at its own sequence too, since it was in the window from its own write: the new branch is in legacy mode, and its window is the record up to the row. A body stored as shards that the write-down entered is cut at its last shard, though, where legacy mode, and a branch made before the write-down, cut at the shard named, such as the first: the new branch's record holds the whole body.
- `derive({ atSequence })` cuts at the sequence given. Once a host presents rows, a row stored after the window was written down enters it at a write after its own, so a cut at its own sequence holds the row in the child's record but not in its window: the child lists it among its arrived rows (`getUnpresentedMessages`). A row stored before the write-down was in the window from its own write, so a cut at its sequence comes before the write-down, and the child is in legacy mode, its window the record, which holds the row. A `presentRows` call written as one record is in the child's window whole or not at all. Give `atSequence` as a presentation boundary, such as `currentSequence()` read after a `presentRows`. Hosts that pass a row's own sequence, such as agent-framework's `inspectAgentContext({ atSequence })` and `inherit.atSequence` callers, need to change before they present.

- Fold receipts follow a window a host presents (agent-framework #291). Once rows are presented on a branch (`presentRows`), a compile's rendered layout counts its members by window-index ordinal instead of store sequence, so a compile whose window was presented out of record order is accepted. `RenderedLayout` is now `v: 3`: `keyedBy` says what `members` count (`'sequence'` while the window is the record, `'ordinal'` once rows are presented), and `memberSequences`, parallel to `members`, gives each member's store sequence, which receipts still name a message by (`FoldSpanBound.sequence`). `acceptRound` checks each entry of a layout's `memberSequences`, not just their count: each must be a store sequence (a non-negative safe integer), and in a layout keyed by sequence each must be its member, so a receipt's run is always bounded by a store sequence. A layout that breaks this is refused, writing nothing, with an error that names the first entry that does (`its memberSequences[1] is "zz", not a store sequence …`); a compile's provenance, accepted as compile returned it, always passes. The receipt format doesn't change.
  - `RenderedLayout`'s type changes with it, in legacy mode too: see the rendered layout entry under Breaking.
  - Once rows are presented, a receipt's run (`FoldChange`, a baseline's `FoldLayoutRun`) is consecutive in the window's order, not the record's: `first` and `last` name its first and last messages, and the run can hold a message stored after `last` or before `first`, presented between them, and `first.sequence` can exceed `last.sequence`. A `FoldChange`'s run is consecutive among the messages both layouts hold, as before: a message only one of them holds (new to the window, or gone from it) can stand between `first` and `last` without being in the run, and `messages` counts the run's own. A reader that turns a run into the record's rows by sequence range reads a window's run wrongly: read the run's messages from the window.
  - The fold journal records a layout keyed by ordinal as accepted-layout format 4, and one keyed by sequence as format 3, as before, so a manager on a branch whose window was never written down (no host presented there) writes what it wrote. A layout's members are never compared with those of a record of the other format: an acceptance whose layout's format differs from that of the branch's newest record writes a baseline there, and a warning says so (once per record). That is the first acceptance on a branch of a compile made after its first presentation, and again any acceptance that switches back, such as one of a compile made before the first presentation accepted after one made after it. Receipts are listed across both formats: that baseline links to the branch's receipts before it.
  - A compile is recorded by what its layout counts, not by the window when it is accepted: one made before the first presentation and accepted after it is format 3, compared with the layout before it.
  - Rollback, of a store a release before this one can still open (one at chronicle `MANIFEST` version 1, which holds no batched window write; one at version 2 doesn't open there at all, see the window batches entry): such a release reads a format-4 record as one of another format. While a branch's newest record is format 4, it lists none of that branch's receipts, the format-3 ones before the presentation included. Its first acceptance there writes a baseline that links to no receipt before it, so the branch's receipt history starts again from that baseline: every later release, this one included, lists only receipts from that point on, and the receipts before it stay in the record but aren't listed on that branch again, with no note to say so. Nor may such a release be given a compile's provenance made once rows are presented (`keyedBy: 'ordinal'`): it reads the layout's ordinals as store sequences, into a format-3 record and its receipt's bounds.

- `WindowedPassthroughStrategy`'s anchor follows the agent's window (agent-framework #291). While the window is the record (legacy mode) the anchor is a sequence, and its slot holds `{ anchor }`, as before. Once a host presents rows on a branch (`presentRows`), the anchor is an index ordinal: the window is the row at it and every row presented after it, in window order. An ordinal counts the window before the view filter and never moves, so neither the filter nor a row taken out with `retractRows` shifts the anchor.
  - A sequence anchor, from an earlier release or set before the first presentation, is converted when its branch is first read in presented mode, to the ordinal of the first row in the window stored at that sequence or after. The index is first written down in record order, so the window at the conversion is the one the sequence gave, and the messages compiled stay byte for byte the same, where no row stored before the sequence has been presented after the row it names since the write-down (below). Each branch's slot is converted where it is read, and the conversion is written to it then, as `{ anchor, ordinal, v: 2 }`, by the compile, `renderAsNewest` or `getAnchorOrdinal()` that made it; a preview (`dryRun`) converts for itself and writes nothing, and an anchor of 0, the start, is never written, since it converts to the whole window whenever it is converted. A write of the anchor that fails, the conversion's or a move's, is tried again at each compile or read of the anchor (`renderAsNewest`, `getAnchorOrdinal()`) until one lands; a preview doesn't try it. The conversion's failure is logged once; the failure of a move's write (`setAnchor`, `setAnchorOrdinal`, a re-anchor) reaches its caller, and it is tried again at each compile or read of the anchor until a write lands. Converting the same sequence again later could give another ordinal, and so another window with no move, once a row stored before it has been presented after the row it names (taken out and presented again, as an undo and its redo do), so a reload reads the ordinal the window was sent from. The conversion is exact until such a row is presented: a host that presents at boot converts at its first compile.
  - `setAnchor(sequence)` converts the same way, at the call, or to the index's length when no row in the window is stored at the sequence or after (`WindowIndexView.length()`: every ordinal below it is issued, to rows, tombstones and the write-down's header, and a presentation's rows take theirs from it on, after any tombstones its write puts first). So a tune-out's start given as `currentSequence()` keeps every row presented to the agent from then on: a row stored before the anchor's sequence and presented later is in the window, where a sequence anchor left it out. The sequence the anchor already has changes nothing, so setting a tune-out's start again at a restart keeps the window, but only while the anchor hasn't moved since. Once a re-anchor on overflow or `setAnchorOrdinal` has moved the anchor, `setAnchor(sequence)` converts the sequence again, against the window as it stands, even where the row the anchor moved to was stored at that same sequence (a row taken out and presented again later, say). The slot records such a move as `moved: true` beside `{ anchor, ordinal, v: 2 }`, so a restart converts too; `setAnchor` clears it, and the same sequence set again after that changes nothing. A re-anchor on overflow gives the anchor the sequence of the row it starts the window at, so a tune-out's start set again after one, at a restart or when another tune-out starts, is converted again, against the window as it stands, and once rows have been presented out of record order that can leave out a row the first conversion's window held. A host that sets a place again keeps it by ordinal: record `indexLength()` at the tune-out's start and give it to `setAnchorOrdinal`.
  - New: `setAnchorOrdinal(ordinal)`, which throws in legacy mode and for an ordinal outside the index, and `getAnchorOrdinal()`. `getAnchor()` still gives a sequence: the one `setAnchor` was given, or that of the row a re-anchor started the window at. A persisted ordinal past the branch's index length resets to 0 with a warning, as a sequence past the branch head does.
  - `StrategyContext.window` (optional, type `WindowIndexView`): the manager's window index as a strategy reads it, with `mode()`, `ordinals()`, `length()`, `ordinalFrom(sequence)`, `sequenceFrom(ordinal)` and, optional, `left()` (the rows that left the window and haven't been presented again, which `AutobiographicalStrategy`'s open reads; see the `onRetracted` entry). A context built without one reads as legacy mode.
  - Rollback, of a store a release before this one can still open (one at chronicle `MANIFEST` version 1; one at version 2 doesn't open there at all, see the window batches entry): the slot's `anchor` stays a sequence at or before the branch head, unless `setAnchor` was given one past it (stored as given; a load resets that to 0, as before), so such a release loads it and starts its window there, by sequence.
  - A slot naming a `v` other than 2 is another version's: it loads as no anchor, so the window starts at the branch's start, with a warning, where before it was read by its `anchor` and written over by the next move. One naming a later version than 2 is never written over: the anchor's moves on that branch are kept in memory only, with one warning per branch load, so the version that wrote the slot reads it back as it wrote it. Any other is written over by the next move.
  - A move retried with the place the anchor already has, after its write threw (`setAnchor` of the same sequence, `setAnchorOrdinal` of the same ordinal), writes the anchor again while it is unwritten, and a failure of that write reaches the caller. Before, the retry returned at the equality check, reporting success with the slot still unwritten, so a restart read the old anchor. A move whose lookup in the window throws (the index can't be read), which it makes before it changes anything, keeps nothing of the move, so a retry with the same place makes it and writes it.
  - A slot in format 2 whose `ordinal` is missing or isn't a whole number from 0 is said on load, with a `[windowed-passthrough] persisted anchor ordinal … is not an ordinal, a whole number from 0 (…); its sequence … is converted again` warning, and its sequence is converted again.

- `addMessage` throws `WriteLandedError` where it threw the write's own error
  with some of the message stored: a message stored as one row whose append
  failed after the row landed, and a sharded write whose removal of the
  shards it stored failed. It throws `WriteOutcomeUnknownError` where it
  threw the write's own error and the store couldn't be read to tell whether
  some of the message was stored: the read of whether the failing append's
  row landed threw, for a message stored as one row, a sharded write's first
  shard, or a later shard where removing the shards before it failed too, or
  the read of which shards a failed removal left threw. The
  write's own error is the `cause` of both, and their messages end with that
  error's message, so a check that the message contains or ends with it
  still matches; one that compares the whole message, or is anchored at its
  start, doesn't, and a check of the error's class meets the new classes
  instead. Every other failure of
  `addMessage` throws what it threw before.
- A sharded `addMessage` whose first shard's append threw, where the store
  couldn't be read to tell whether that shard landed, logged that removing
  what it wrote threw, though no removal ran. It logs that the read threw,
  so the shard may be stored.
- One failure point of an add is new: after the row lands, the manager's own
  add listener reads the window index, to tell whether a host presents rows
  on the branch (in legacy mode the strategy hears the row there). Where
  that read throws, an add that succeeded before fails after its row
  landed: `addMessage` throws `WriteLandedError` naming the row
  (`WriteOutcomeUnknownError`, with `unnamed` 1, where the read of whether
  the row landed throws too), the
  strategy isn't told the row entered, and an add listener registered
  after the manager's doesn't hear it.
- A sharded `addMessage` that fails partway where the store then can't say its
  branch removes nothing, as after a branch move, and logs the failed read: it
  throws `WriteLandedError` naming the shards stored, on the branch the write
  started on (`WriteOutcomeUnknownError`, with `unnamed` 1, where a shard's
  append threw). In legacy mode the strategy hears those shards once the store
  reads again. In 0.24.2 the add's removal tried to read the branch, the read
  failed, and it removed nothing; the add logged that removing what it wrote
  threw, then threw the write's own error, which says none of the message was
  stored.
- `unnamed` is 1 only where a shard's append threw: a sharded `addMessage`
  that fails once every shard is stored (in legacy mode, the manager's own
  work telling the strategy of the body) and whose removal of them fails
  names every shard, with `WriteLandedError`.
- A sharded `addMessage` whose removal of the shards it stored fails after the
  strategy's `onCompressionHoldsReleased` hook, which that removal runs for a
  held shard, moved the store's branch throws `WriteOutcomeUnknownError`,
  naming every shard the write stored as `unknown`: which of them stayed is a
  question for the branch the write started on, which the store no longer
  reads. In 0.24.2 the removal took the write's shards out of the branch the
  write started on, before the removal's event ran the hook, and the add threw
  the write's own error.
- An `addMessage` of a message stored as one row whose append throws after
  a listener of its add moved the store's branch, or where the store then
  can't say its branch, throws `WriteOutcomeUnknownError` with `unnamed` 1:
  the row landed on the branch the add started on, if it did, which the
  store no longer reads, or may not. A host listener's throw is caught and
  logged, so this takes a log that throws too. In 0.24.2 a single-row add
  that failed threw the write's own error, whatever the store then held.

### Fixed

- Under adaptive resolution, `AutobiographicalStrategy`'s queued merges no
  longer wait behind every queued L1 (#412, #415). `tick()` runs one
  compression at a time and ran each queued chunk's L1 before any merge, so
  an agent closing chunks as fast as calls completed, such as one reading a
  document a tool result at a time, kept a chunk queued at every tick and no
  merge ran for as long as it read: the pyramid stopped deepening, unmerged
  L1s filled the middle, and compiles refused at their deepest available
  level until the agent went idle. Now the merge at the head of the queue
  goes first when it would take more off the plan's floor than the next
  chunk's L1: its sources' recall pairs less the one its parent renders as,
  against the chunk's messages as the last compile priced them to send
  (pruned, capped and stripped, a message a raw pin keeps raw at nothing)
  less the pair its L1 renders as, each new summary priced at the mean of
  the latest at its level. With the default `summaryTargetTokens` of 2,000
  and 3,000-token chunks, that is nearly always the merge. A merge whose
  last attempt was rejected, cut off or refused, or whose call failed, gives
  the lane to one L1 and then competes again, so a failure costs one L1's
  turn and not the rest of the backlog; `mergeAttemptLimit` still bounds a
  merge that keeps failing. A merge that waits on a hold or on the host's
  tools, or holds a source a hold or a merge-quarantine record keeps out,
  keeps its place behind the L1s, as does every merge under
  `scripts/drain-autobiographical.ts` except while its `maxSpeculativeL1s`
  cap holds. The same code paths run, in a different order, and only while
  both kinds of work are queued; a merge that lands before an L1 changes
  what that L1's request recalls.
- Each merge that lands logs `[autobiographical] L<n> merge landed over <k>
  summaries`, ending `, ahead of queued L1 work (relief | after a failed L1
  | speculative cap)` where it ran before queued L1 work, and a failed merge
  giving the lane to one L1 logs `[autobiographical] L<n> merge gives the
  lane to one L1 after …`, so a journal shows the merges and why each ran
  when it did.

- kv-unified: only the first accepted call of a compile sets its cache
  reference. The native tool loop's later calls in the same turn each report a
  receipt. Under `cacheMarkers: 'cm-owned'`, membrane can float markers of its
  own onto those calls (membrane's `floatingCacheMarker` says when;
  antra-tess/membrane#239 brings it to `cm-owned`), so their marker count can
  differ from the compile's. Every accepted call took the count check before,
  so each such call would clear the reference, with at most one
  marker-mismatch line per strategy, and the next compile would weigh no cache
  costs. Now, once one of a compile's calls is accepted, later calls leave the
  reference and the recorded wire receipt as they stood once that call was
  accepted.
  If the compile's own request is never accepted (superseded or failed), the
  first accepted later call takes the count check in its place: one whose
  count differs from the compile's fails it, so that compile holds no
  reference. The check counts markers, not where they sit. A compile's calls
  are those begun after it and before the next compile; one still in flight
  when the next compile runs stays its own compile's. Calls begun after the
  next compile are that compile's: the first of them accepted before the
  compile's own request begins is its first accepted call, so its count
  check sets the reference or none, its wire receipt is the one recorded,
  and the compile's own request then leaves both. A call whose count
  differs, such as a floated one, then leaves that compile no reference. One
  still in flight when the compile's own request begins is superseded, so
  that request, once accepted, is the first accepted call.
  agent-framework starts a stream only when the agent is idle, so its tool
  loop's calls end before its next stream compiles. Only a draft's first
  submission logs a marker mismatch.

- `AutobiographicalStrategy`, and `KnowledgeStrategy`, which extends it, no
  longer send the messages of a chunk the compression quarantine holds in the
  requests that compress the chunks after it, in merges over them, or in a
  transition summary (`generateTransitionSummary()`). Those requests could
  carry the held chunk, which stays raw: between the head window and the chunk
  or merge range (the raw middle), and in the head window itself where the
  head had grown over the chunk, as reopening a store with a larger
  `headWindowTokens` can make it, and a transition summary quotes that head
  window. Where the summarizer had refused the held chunk for its content, it
  could refuse those requests too, and the recall-curve retries reuse the rest
  of the request, so unless `compressionSourceOnlyFallback` was on, the chunks
  after it could be quarantined in turn and stay raw. Those requests now leave
  the held chunk's messages out, as they already left out what a summary
  covers, including after a host removes one of its messages, apart from the
  case below where the paid-off sweep clears the chunk's record first. A
  pinned message inside a held chunk is left out too, also where a refused
  compile decides whether to name `compression` in its `clearedBy`. A store
  whose quarantine holds no chunk sends the same requests as before. Once the
  quarantine no longer holds the chunk, as after
  `clearCompressionRefusalQuarantine()`, the requests after it no longer leave
  its messages out.
- A quarantine record now keeps its chunk's message ids, so a held chunk's
  messages stay out of those requests wherever they now sit, also where a
  reopen has cut the chunks again, as `KnowledgeStrategy`'s reopen does, since
  it keeps no chunk records. A transition summary leaves out every message a
  record keeps until the record clears, one a later chunk's summary covers
  included; under `KnowledgeStrategy`, once a reopen has cut the chunks again,
  that means until an operator clears it with
  `clearCompressionRefusalQuarantine()`, or until a later reopen cuts that
  chunk as it was and it compresses. A record written before this release
  keeps only the hash of its chunk's ids, and is matched against the chunks as
  they are now, as before, so under `KnowledgeStrategy` it can stop holding
  them once a reopen cuts the chunks again, or once a host removes one of the
  held chunk's messages. Where a reopen puts a held message inside a later
  chunk, that chunk's own request carries it, and the chunk is tried as a new
  chunk.
- A chunk quarantined because its request carried a held chunk now has a
  request of another shape, so its next compression is a fresh attempt,
  unless the quarantine already holds that request or its family, or the
  chunk has reached
  `AutobiographicalStrategy.CHUNK_QUARANTINE_SHAPE_CAP` quarantined shapes in
  its request regime.
- Once the chunks after a held chunk compress, merges can change the held
  chunk's own request, so it is tried again in each new shape, up to
  `CHUNK_QUARANTINE_SHAPE_CAP` (3) shapes in its request regime, after which
  it is held whatever its request. Each new shape the summarizer refuses
  costs its refused call, plus any fallback calls the ladder makes after it.
- Under `AutobiographicalStrategy`, a held chunk a host has removed a
  message from is a new chunk to tick, as it was before this change: its
  refusals are recorded under the messages it has left, which the paid-off
  sweep can clear as orphaned, so its own retries can go past the cap. It
  is tried again each time it is queued again, after each new message and
  at each reopen, as in 0.24.2, and each try the summarizer refuses costs
  its refused call, plus any fallback calls the ladder makes after it.
- Under `AutobiographicalStrategy`, while the compression-quarantine alarm is
  on, as it is by default, the paid-off sweep can clear a held chunk's record
  once the chunk's messages change, as when a host removes one of them, or,
  once a host presents rows (#350), takes one of them out of the window. Where
  the sweep comes before the chunk is tried again in its new shape, the
  chunk's other messages aren't held until that try is refused and recorded,
  so a transition summary asked in between can carry those of them in the head
  window, and the summarizer can refuse it for them.
- A merge an earlier release quarantined because its request carried a held
  chunk stays quarantined after the upgrade: a merge's record holds its group
  while the group stands and can still merge as it is, whatever request the
  merge would now send. `clearMergeQuarantine()` of the group's key lets it be
  tried again, with a request that leaves the held chunk out.

- A sharded `addMessage` keeps a body's shards together, as one body:
  - It refuses a `chunkIngressMessage` decision whose `bodyGroupId` is empty
    or not a string, before any shard is stored. With an empty id, such shards
    didn't read as one body, so a write that failed partway removed only the
    first of them and threw as if none stayed.
  - An `addMessage` on the same manager made while a sharded `addMessage` of
    its stores its shards (from an `onMessage` listener of a shard's add, or
    a strategy hook that listener runs by presenting a shard) is refused (one
    through another manager sharing the slot isn't: `onMessage`'s contract
    rules it out, as the listener's to avoid), with an error that says
    its row would land between the shards and split the body. Before, it
    landed there, and the cleanup of a write that then failed left the
    shards after it stored.
  - In legacy mode the strategy hears a sharded body once every shard is
    stored, in one `onPresented` call with every shard, as `presentRows`
    gives a body (a strategy with only `onNewMessage` hears each shard in
    turn then). It heard each shard from inside that shard's append, so a
    hook of its could add a message or move the store between the shards. A
    sharded write that fails tells it only of the shards it leaves stored
    (`WriteLandedError`), once it has tried to remove them, in one call: on a
    branch the write's listener moved to, once the strategy is initialized
    there, where that branch's window holds them; where the manager's own
    work telling it fails (the context it builds), they wait for its next
    notification. Where the manager can't
    tell which shards stayed (`WriteOutcomeUnknownError`), every shard the
    window took in waits, and the strategy hears, in one call, those the
    window's listing holds when they are delivered: at once where the store
    reads, and at its next notification where it doesn't.
  - A listener that moves the store's branch between shards stops the write
    before the next shard, and `addMessage` throws `WriteLandedError` naming
    the shards stored, which stay on the branch the write started on, with a
    `cause` that says the branch moved (`WriteOutcomeUnknownError`, with
    `unnamed` 1, where a shard's append threw after the move). Before, the
    later shards landed on the other branch, and the cleanup of a write that
    failed looked for the first shard there.
  - A `removeMessage` or `removeMessages` on the same manager made while a
    sharded `addMessage` of its stores its shards (from an `onMessage`
    listener of a shard's add) is refused (one through another manager sharing
    the slot isn't: `onMessage`'s contract rules it out), with an error that
    says a removal then could split the body or move the rows the write
    removes if it fails. Before, a `removeMessages` over the shards stored so
    far was taken: the body's later shards stayed with no first shard, and a
    write that then failed left them stored and threw as if none stayed. A
    `removeMessage` naming a shard was already refused in 0.24.2, with the
    store's error that a shard isn't removed alone.
  - A `branchAt` or `branchSequenceOf` on the same manager made then (from
    such a listener, after it presents a shard) is refused too, with an error
    that says the cut would come before the body's later shards. Before, a
    `branchAt` was taken, at the named message's own sequence, so the new
    branch's record held the body only up to that message. A `fork` and a
    `derive` on the same manager made then are refused too, before either
    makes a branch: each cuts at the head, which holds only the shards stored
    so far. Before, a fork moved the store, so the body's later shards landed
    on the new branch and the branch the write started on kept only the first,
    and a derive's child held part of the body.

## 0.24.2 — 2026-10-30

### Added

- `ContextManager.getWaitingWork()` names background work that waits on the
  host, such as for its tool definitions, with `waitingOn: 'tools'` and a
  description such as "4 chunks wait on the host's tool definitions"; it is
  `null` when nothing waits. `getPendingWork()` is unchanged. The new
  `WaitingWork` type is exported, and `ReadinessState` gains `waitingOn` and
  `waitingDescription`, set whenever anything waits.
- `AutobiographicalProgressSnapshot` gains `l1WaitingOnTools` and
  `mergesWaitingOnTools`, counting the work its queue lengths leave out.

### Changed

- `ReadinessState.ready`, and `ContextManager.isReady()` and
  `checkReadiness()` with it, no longer count background work that waits on
  something only the host can give, such as its tool definitions, so a loop
  that ticks until ready ends on a host that never declares any.
  `ReadinessState.ready` was "Whether the strategy has no background work
  pending." and is now "Whether the strategy has no background work pending,
  other than work that waits on something only the host can give, such as its
  tool definitions: `waitingOn` names that."; `isReady()` was "Whether the
  strategy has no background work pending (its `checkReadiness()`)." and adds
  "other than work that waits on the host, such as for its tool definitions,
  which getWaitingWork() names."; `checkReadiness()` was "Whether the strategy
  has background work pending, with its info if so." and adds "and what waits
  on the host."
- `AutobiographicalProgressSnapshot.l1QueueLength` and `mergeQueueLength`
  leave out work waiting on the host's tool definitions: "Chunks queued for L1
  compression." and "Pending L1→L2 and L2→L3 merges." each add "less those
  waiting on the host's tool definitions." A loop that ticks while they are
  above 0 ends once only waiting work is left.

### Fixed

- `AutobiographicalStrategy`'s lookup of the persisted canonical summaries no
  longer compares each held summary with the whole stored summary list. It
  groups the stored list by id once, and compares each held summary only with
  the stored copies of its own id. On synthetic stores of about 20,000
  summaries, on Linux with Node 24.22.1, one lookup took 4.2 and 5.7 s of CPU
  before this change and 0.26 and 0.32 s after it, in two rounds. It finds the
  same summaries.

- `AutobiographicalStrategy` no longer loses a chunk whose compression it
  defers because the host hasn't declared its tool definitions. The chunk
  stays queued where it was, and ticks after the host declares them compress
  the waiting chunks in order, where before they waited for the next rebuild
  of the chunks (a new message, or a compile). Every later chunk whose request
  replays the deferred one waits the same way.
- On a Fable- or Mythos-family compression model with no tools declared, a
  merge now waits for the host's tools as a chunk already did, rather than
  going out without them. The head merge reads as waiting once a tick has
  asked about it, and the merges behind it, and chunks the speculative cap
  holds behind it, wait with it. A head merge that makes no call (a missing or
  parented source, one a summary hold or quarantine record keeps, a crossed
  merge) is still dropped when a tick asks about it, so a loop that ticks
  until ready drops it too; one whose sources change after a tick found it
  waiting reads as waiting until the next rebuild or the tools.
- `scripts/drain-autobiographical.ts` no longer reports a store drained while
  work waits on tools: it stops with `stopped: "waiting-on-tools"` and says to
  run it again with `--tools-log`. `scripts/migrate-llr.ts` says its
  compression stopped, naming what waits, rather than that it completed.

- On chronicle 0.5.1 or later, which gives a stored object back with its keys
  in the order they were written, a message's content renders that way, at
  every level of a block. A text block written as `{"type":"text","text":"…"}`
  rendered as `{"text":"…","type":"text"}`, its keys sorted, and now renders
  as written, as do a `tool_use` block and an input `toolUseInputMaxTokens`
  leaves whole. An image, document, audio or video block with inline data is
  still rebuilt from its stored blob as `{type, source}`.
- A message stored on an earlier chronicle comes back as that chronicle
  stored it: sorted, for one appended there. One edited there can come back
  as written from the upgrade on. A request holding such a message then
  changes once, and so does its hash, so a compression refusal recorded
  against that request no longer matches it: the chunk can be sent for
  compression once more, unless its cap on quarantined shapes is already
  reached.
- The `_keys` of a `tool_use` input that `toolUseInputMaxTokens` truncates
  name its first five keys in its own key order (in a JavaScript object, its
  own property order), where they were its first five in sorted order. For an
  input stored on an earlier chronicle, that order is still sorted.

- **Hosts on membrane 0.9.0:** context-manager asked for
  `@animalabs/membrane` `^0.8.0` and now accepts `^0.8.0 || ^0.9.0`, so npm
  installs one copy, shared with context-manager, for a host on either
  version. Before, a host on 0.9.0 got a second membrane installed for
  context-manager: TypeScript refused the host's `Membrane` where
  context-manager takes one ("Type 'import("…/membrane").Membrane' is not
  assignable to type 'import("…/membrane").Membrane'", TS2322). A host on
  0.8 changes nothing. For a host with no membrane dependency of its own,
  the range now admits 0.9.0, npm's `latest`, as well as 0.8.
  - **Unchanged:** context-manager's own code, which uses nothing membrane
    0.9.0 adds. For the requests compared, through the Anthropic,
    OpenRouter and an OpenAI-compatible adapter, with a system prompt, an
    image, a tool call and its result and a cache breakpoint, and with
    thinking, by `complete()`, `stream()` and `streamYielding()`, membrane
    0.9.0 sent the same method, path, body and headers as 0.8.0 in all 36
    cases, leaving out `host`, `content-length`, `connection` and the SDK's
    retry-count and timeout headers.
  - The lockfile now installs 0.9.0, so this release's tests run on it; the
    same code ran on 0.8.0 before this change. membrane 0.9.0's own changes
    reach context-manager's calls when the host's `Membrane` is 0.9;
    membrane's changelog for 0.9.0 says what they are.

- `AutobiographicalStrategy` and `KnowledgeStrategy` send a message that holds
  a tool call and, after it in its own content, that call's result, with that
  result, on the hierarchical and adaptive selects alike. Pairing repair
  (`enforceToolPairing`) judged each message whole, so it dropped such a
  result as answering no call before it and sent a stub for the call: a
  message the compile's split (`splitMixedToolMessages`, which `compile()`
  runs on every message) or membrane's normalizer would have sent with its
  results lost them in every compile. The repair now judges such a message in
  parts, each run of results that answers a call earlier in its own content,
  one no result there has answered yet, as one part and what follows it as
  another, and folds the parts back into the one message, so a result answers
  its call in its own message; a call its own results don't answer is answered
  as pairing repair answers any call: by its result moved up where the
  look-ahead finds one, else by a stub. This holds for a user message of that
  shape too, which membrane's normalizer re-roles. A compile holding no such
  message is repaired exactly as before. Compile provenance now reports such a
  message carried whole (`complete: true`) where nothing else alters it; it
  reported it incomplete, missing `content`.
- `toolResultMaxLastN` counts such a result as answering its call: a result
  answers the earliest call with its id before it, in its own message or an
  earlier one, that no result has answered yet. It answered none before, so it
  was never replaced, and in a store holding one, an older result of the same
  tool that was sent whole can now get its marker.
- The calibration's pricing epoch is 6, after the generated images' 5. The
  plan and the render stats priced such a message with its results while the
  request carried stubs, so a store holding one learned a multiplier low
  enough to make up for results it didn't send. In a store holding a message
  with a tool result that answers a tool call before it in its own content, a
  multiplier learned under an earlier pricing epoch, or with no stamp, is
  discarded at load: it restarts from a provisional 1, which the first
  provider sample within the calibration's band replaces. In any other store a
  multiplier is kept or discarded as before, so one stamped with epoch 5 is
  kept and re-stamped.
- A store holding such a message sends different requests after the upgrade,
  so its first request misses the prompt cache, and its window can move again
  when the first accepted sample replaces its provisional multiplier. Every
  other store sends what it sent.

## 0.24.1 — 2026-10-29

### Added

- `getStats()` returned `chunksTotal`, `chunksCompressed`, `compressionCount`, `l1`, `l2`, `l3` and `pendingMerges`, and now also returns `acrossFallbacks`, the number of committing compiles since the strategy loaded its branch whose select with the summaries over a window's raw messages left out failed as a dry run, so the compile selected as before.

### Fixed

- A compile no longer sends a message both raw and inside a summary when the head window or the recent window holds some or all of a summary's messages, as it could once the calibration multiplier fell after the summary was written, unless it falls back as this entry says. Every select, hierarchical and adaptive alike, first leaves out each summary with a message a window sends raw: the messages it covers outside the windows go out in the summaries beneath it, or raw. Where a message that goes raw that way holds a tool call whose results, or a result whose call, another summary would carry, that summary is left out too, unless a pin keeps that other half raw anyway, so no message this leaves raw goes out with its pair's other half only inside a summary. The compile tries that select as a dry run first; when the dry run fails, whether over the budget or otherwise, the compile selects as before rather than refusing, so it can send a message twice, and logs a warning saying so. A message a pin keeps raw still goes out beside the summary over its chunk while no window holds a message of that summary; once one does, the summary is left out, and the pinned message and the summary's other messages go out raw or in the summaries beneath it. A request whose selection this changes misses the prompt cache from the first message that differs.

## 0.24.0 — 2026-10-29

### Breaking

- **Host authors who pass their own `JsStore`:** context-manager now asks `@animalabs/chronicle` `^0.5.0`, the release whose `JsStore` has the members below. A TypeScript host that opens its store with chronicle 0.4 and passes it to `ContextManager.open({ store })` fails to typecheck (TS2739: 0.4's `JsStore` lacks `view`, `pinnedBranch`, `createBranchWithStates`, `createBranchAtWithStates` and `stateHeadOffset`); take chronicle `^0.5.0` alongside. Run as JavaScript, such a store still opens, stores and compiles, `ContextManager.supportsDerivation(store)` returns `false` for it, and `derive(...)` on that `ContextManager` throws `ContextDerivationUnsupportedError`.

### Added

- `ContextManager.derive({ branch, strategy, solve?, atSequence?, inherit?, viewFilter? })` creates a second context manager from this one with shared reads and separate writes (agent-framework #232, "Dendrite"). The derived manager starts from the parent's state at a checkpoint — its messages and everything its strategy persists (summaries with their alternative resolutions, chunks, pins, locks, the carried fold frontier, the kv-unified receipt) and the manager's thinking-binding record — on a Chronicle branch of its own, read through a branch-bound store handle. No log record is copied, the materialized messages are the same objects in memory, and neither manager can alter what the other reads; the parent keeps running and the store's branch cursor is not touched. `getDerivation()` reports the parent branch, own branch, checkpoint and inherited states. Requires a Chronicle build with `JsStore.view` and selective forks (`ContextManager.supportsDerivation(store)`); otherwise `derive` throws `ContextDerivationUnsupportedError`. A derived context persists: `getDerivation()` returns a plain record (branches, checkpoint, inherited states, slot names) and `ContextManager.reopenDerived({ store, derivation, strategy })` reopens the context on its branch after a restart, to resume or to inspect it.
- `solve: 'reuse'` (default) hands the in-memory remainder of the parent strategy's rendering frontier to the child's strategy, so a child that reads through the parent's view makes as its first compile the compile the parent would have made next, cache markers included. Derived at an earlier `atSequence`, the child keeps what was persisted by then, since what the parent holds in memory describes its head. `solve: 'fresh'` discards the inherited frontier on the child's branch and solves from scratch. With a view of its own (`viewFilter`), the frontier is handed over all the same and the child renders what its view holds. Strategies opt in through the new `RenderingFrontierStrategy` capability (`exportRenderingFrontier` / `adoptRenderingFrontier` / `discardRenderingFrontier`, with `isRenderingFrontierStrategy`, and an optional `prepareFromRenderingFrontier` that takes the frontier's tail and recorded runtime pace before the child initializes, since hot settings aren't persisted and initialize chunks by the tail); `AutobiographicalStrategy`, `KnowledgeStrategy` and `WindowedPassthroughStrategy` implement it.
- `derive({ viewFilter })` gives the derived manager a view of its own in place of the parent's, which it replaces rather than adds to; without it the child reads through the parent's view. The inherited memory was built under the parent's view, so a view of its own keeps and leaves out what the parent's does of the history that memory covers, and may differ on rows the parent hasn't folded, such as those stored after the checkpoint. A predicate isn't part of the derivation record, so `reopenDerived` takes the view the child read through again as its own `viewFilter`.
- `MessageStore.deriveOnto(view)` builds a store for the same slot on a branch-bound handle, seeded from the parent's materialized messages instead of re-reading the slot, and sharing the parent's blob resolve cache.
- Strategies can declare which of their persisted states a derived context inherits through the new `DerivationManifestStrategy` capability (`derivationManifest(namespace, options?)`, with `isDerivationManifestStrategy`). Without it, every state under the strategy's namespace prefix is inherited. `AutobiographicalStrategy` (and `KnowledgeStrategy`) inherit summaries, chunk records, the id counter, pins, resolutions, locks, calibration, the kv-unified receipt and the merge quarantine, and leave the merge queue (rebuilt on initialize) and the compression-refusal ledger with the request families' ladder progress empty on the child's branch — unless `derive({ inherit: { refusals: true } })` asks for them; `WindowedPassthroughStrategy` inherits its anchor.

- `previewContext`'s `opts.excludePins`: pin and document-mark ids, as
  `pinRange` and `markDocument` return them, that the preview's dry select
  reads as absent, so a caller can ask whether a compile would fit were they
  unpinned without unpinning them. Nothing is unpinned or written, and the
  option adds no log call; an id no pin has is ignored, and no compile
  takes the option.

- `recallEnvelope: 'bare'` fences each recall answer with `<cm-recall>` and `</cm-recall>` and no attributes, on every path `'xml'` takes, and the recall cap prices the bare pair. `'none'` and `'xml'` render as before.

- `summaryContextLabel` and `recallHeaderTemplate` take a `{tools}` substitution: the names of the tools called in the rounds a summary stands in for, each once in order of first call, the first five and then "and K more", or "no tools" when the sources the store's view holds called none. In the combined pair of `positionedRecallPairs: false`, it lists the tools of every summary the pair holds. The names are read from the summary's source messages as the store's view holds them, the first time the summary is priced or rendered after the strategy loads its branch, and kept until the next load. A label or template without `{tools}` renders as before, and a pair is priced at the question it renders.

- `SelectOptions.requestOverhead` and `RenderStats.request`: a compile given
  its request's overhead, the system prompt and tool definitions it sends (the
  existing `RequestOverhead`), reports what the request carries besides the
  rendered context: `overheadTokens` for the overhead and `injectedTokens` for
  the compile's message-position injections. Both are in the units of `total`
  at the compile's multiplier, priced as a calibration sample prices them. A
  compile given no overhead reports no `request`, and an overhead changes
  nothing the compile selects. An overhead whose tool definitions can't be
  serialised as JSON is refused before anything is selected. The overhead's
  price is the store's estimate of the system prompt and of the tool
  definitions as JSON, not the provider's count. This is the report #323
  asked for in its second fix.
- `RenderStats.calibration.ceiling`: the largest multiplier the strategy
  applies, 1.8, reported with every calibration. It applies none above it,
  as before.

### Changed

- `MessageStore.getAll()` keeps one caller-facing `StoredMessage` per materialized message instead of rebuilding every one after each write: an append converts only the new message, and an edit replaces only the edited one. Callers already had to treat the returned messages as immutable; the same objects are now returned across writes, and are shared with managers derived from this one.
- An edit or removal made through a `MessageStore` whose cache was current no longer forces the next read to re-materialize the whole message slot. The write is applied to the cache and stamped, as appends already were. A write through a sibling instance still invalidates.

### Fixed

- `MessageStore` revalidates its materialized cache on the slot's revision from the store (`JsStore.stateHeadOffset`, chronicle with branch-bound handles) instead of a per-handle write counter plus an item-count check. Two stores over different handles to the same branch — a resident on the root handle and a hospital tool on `root.view('main')` — now see each other's edits: previously a count-preserving edit through the second handle left the first serving the old text until the count or last message changed (reported by Astra, 2026-10-07). On an older chronicle the per-handle counter remains the token.
- A local `append` no longer re-certifies a message store's id index or materialized cache that was already stale before the append (another handle had removed or edited an earlier message); stale state is left stale and rebuilt on the next lookup. Previously a lookup by id after such an append could return the wrong message under the right id (reported by Astra, 2026-10-07).

- A dry compile (`previewContext`, or `compile` with `dryRun`) puts back the
  autobiographical strategy's memo of the messages its chunks and summaries
  own, which the head window's boundary reads. The memo is keyed by counts,
  so one the dry rebuild left behind could be read for the next compile's
  chunks where they match its counts but were cut differently.

- A calibration rise that ends the head window's count on a tool result, whose call is the message before it, no longer moves the call and its result out of the head while the messages from the head's start up to the next chunked message come to no more than twice `headWindowTokens`. The guard against out-of-order chunks counted that result twice, so the pair could leave the head and be chunked after messages that came later. Kept in the head, the pair takes up to twice `headWindowTokens`, so a store whose budget is just above its head and recent windows can be refused where it was sent before, and in a run such a refusal outlasted repeated compiles and the compression they queued, clearing once the store's budget was raised, its recent window lowered or its head reset. A store whose call and result a chunk already owns keeps them there.

- Without adaptive resolution, a positioned recall pair (`positionedRecallPairs`, the default) is priced at the header it sends, `recallHeaderTemplate`, rather than at `summaryContextLabel`, which it doesn't send. The render stats count the header the pair sends, and so does the check that refuses a compile over its budget, so a compile near its budget can now be refused where it was sent before, or sent where it was refused.

## 0.23.1 — 2026-10-27

### Added

- `ContextManager.previewContext`'s `opts` takes, beside `render` and
  `thinkingBinding`, the other select options a compile takes:
  `kvUnifiedImmutablePrefixHash` and `kvUnifiedContinuityRelaxation`. Its dry
  select passes them on, so a kv-unified agent's preview runs with the prefix
  hash and continuity relaxation its compile uses. `dryRun` is always set, and
  `identity` isn't taken, since nothing in a preview reads it.

- `recoverLiteralThinkingWrappedCompression` on `AutobiographicalConfig` (off
  by default): for a model without native reasoning that writes a whole
  compression or merge answer inside one closed literal `<thinking>…</thinking>`
  (or `<think>…</think>`) text wrapper, the strategy keeps the prose inside it
  as the memory, where it stripped the answer to nothing and went on to the
  plain-prose retry. Only that shape is read differently: an answer of text
  blocks alone, one wrapper around all of it, no tag in its body. Every other
  answer is read exactly as with the option off, so the option never drops a
  memory the default reading stores: the one shape it reads differently is
  stored as the prose inside the wrapper (the default strips a `<thinking>`
  wrapper to nothing and keeps a `<think>` one verbatim, tags included). The
  drain script passes the option through from a recipe too. A recovered answer is stored as
  its plain prose, with no replay carrier, as any text-only answer, and logs
  `compression:literal-thinking-wrapper-recovered`, with the summary's id, once
  the summary is stored.

### Changed

- A dry select, a preview's or a `dryRun` compile's, logs no
  `[kv-continuity-relaxation]` line: neither the error-level line for a
  relaxation applied nor the warning for one rejected as invalid or expired,
  since a dry run isn't the live state. The committing compile still logs
  each.

### Fixed

- `reportRealInputTokens(realTotal, overhead?)` takes what the request sent
  besides the window, `{ system, tools }` (`RequestOverhead`), and prices it
  into the estimate the provider's total is compared with (#323). The
  provider counts the system prompt and the tool schemas and the compile
  estimate doesn't, so a tool-heavy agent's multiplier learned its schemas
  as a per-token rate and folded history the budget had room for, or sat at
  1.00 rejecting every sample as out of band. A caller that passes nothing
  gets the old comparison, plus the compile's message-position injections
  (below).
- With the overhead declared, three out-of-band calibration samples in a row
  whose implied multipliers agree within 10% of the first are learned,
  outright, at the clamp edge, instead of being rejected for good. At 1.00
  the ratio and the implied multiplier are the same number, so a store whose
  true ratio was past 1.8, where every pricing-epoch discard restarts, could
  never learn. Undeclared samples are rejected as before, and the rejection
  line says the caller may be leaving out the system prompt and tools it
  sends.
- The sample also counts the compile's message-position injections
  (`beforeUser` and `afterUser`), which the request carries and the window
  estimate doesn't: `ContextManager.compile` passes their content to the
  select as `SelectOptions.messageInjections`, and the select prices it with
  the window. Left out, an agent whose injections are large beside its window
  learned them as a per-token rate, or, with the overhead declared, at the
  clamp.
- **Host operators:** a multiplier learned before the caller declared its
  overhead holds that overhead. Inside the calibration band, the first two
  samples that declare it replace the multiplier with their mean when they
  agree within 10%, and the EMA steps as before when they don't; either way
  the record then carries `declaredOverhead: true`, so later declared
  samples step by the EMA. (Out of the band, the three-sample run above
  applies.) The first of the two is held in memory, so a restart between
  them costs one more sample. An undeclared sample that moves the multiplier
  writes the record without the flag. A store whose multiplier, above 1,
  puts every compile over budget gets no sample to move it, as before: to
  unwedge it, seed the record as provisional on the stopped store, and the
  refused compile drops it to 1: `setStateJson('<ns>/autobio:calibration',
  { multiplier, at, pricing: <current epoch>, provisional: true })`.
  `RequestOverhead` is exported from the package.

- A store with no calibration record, or a record with no finite
  multiplier, starts from a provisional 1, as a discard's restart does
  (#328). Its first sample inside the calibration band sets the multiplier,
  declared or not: one sample, without the two-sample hold. Learned, a 1
  stepped a fifth of the way per undeclared sample (nine applied changes,
  each a reprice of every message and summary, to reach a true 1.4), and
  took two declared samples, the first held. Until that
  sample, render stats report `calibration.provisional: true`. A record
  from a newer pricing epoch, or a read of the record that throws, still
  loads 1 as before, not provisional.

- `renderAsNewest` gives `null` only for a message the next compile doesn't
  send: one the view leaves out, or one before windowed passthrough's
  anchor. Under the memory strategy it gave `null` for any message before
  the recent window or in a head window followed by other messages, though
  the compile sends those raw. So a batch bigger than the recent window
  came back partly `null` while the next compile sent all of it, in order,
  as its last messages (context-manager#275's review, R1-1). Each such
  message now comes back in the form the compile sends it, cut by the
  per-message cap and with the image limits counted over the batch as a
  compile counts them. Two kinds of message still differ, and the doc names
  both: a message a summary covers comes back raw where the compile's plan
  sends the summary, and a sharded body whose shards the compile doesn't
  send together comes back whole, as the windows join it. The adaptive
  middle sends its shards' text alone, uncut, and a body across the middle
  and a window, or across a reset head window's end, goes out in more than
  one entry. After a head-window reset the head is sent before the history
  from before the reset, and so is each system change stored before the
  head, so those messages render in the form the compile sends but aren't
  sent last. A render no longer releases a
  compression hold that has timed out, since where a window starts no
  longer changes what it gives; the next add, compile, tick or hold query
  releases it, as each did before.
- The doc says what else a render can't foresee. A batch's images can strip
  older images a request already carries. Tool blocks come back as the cap
  leaves them, while the memory strategy's hierarchical select leaves out a
  newest message that holds a `tool_use` with no result after it and its
  adaptive select refuses that compile, both drop a `tool_result` whose
  call isn't sent before it, and the manager splits a message other than a
  user's that holds a `tool_result` into several turns.
- The doc says whom the render is for: a caller that appends messages it
  has just stored to a compiled request, and one that renders messages its
  stream has already sent, as `noteRequestSent` does over a whole turn's
  rows.

- `ContextManager.previewContext` returns `null` on the hierarchical path
  (`adaptiveResolution` off) when its select succeeds, as its doc says it
  does when the strategy has no fold plan to preview. It used to let through
  the plain `Error` that `AutobiographicalStrategy.previewContext` throws there
  ("previewContext requires adaptiveResolution; …"). A caller that matched
  that error's text gets `null` instead. Over the budget, the hierarchical
  path still returns an infeasible preview. `AutobiographicalStrategy`'s own
  `previewContext` still throws there, with the same message.

## 0.23.0 — 2026-10-26

### Breaking

- **Callers that construct a `Membrane` and pass it to context-manager:**
  context-manager now depends on `@animalabs/membrane` `^0.8.0` (was
  `^0.7.1`). If your own membrane stays on 0.7, npm installs a second copy
  for context-manager, and TypeScript refuses your `Membrane` where
  context-manager takes one ("Property 'abortOutcome' is missing …",
  TS2741). JavaScript isn't refused, but every call context-manager makes
  then hands context-manager's own membrane 0.8 formatter to your 0.7
  `Membrane`, a mix this release's tests don't cover.
  - **Migration:** take `@animalabs/membrane` `^0.8.0` alongside this
    release, so context-manager shares your copy. agent-framework passes
    its own `Membrane` to context-manager, so a host using agent-framework
    takes this release together with an agent-framework that depends on
    membrane `^0.8.0`.
  - **Unchanged:** context-manager's own code. This change moves only its
    membrane range.

### Added

- `getStrandedSummaries()` lists the summaries no merge can take as the store
  stands: each summary left alone at its level, in a run of one that is
  neither the newest nor waiting, with its level, its tokens and the holes of
  its level or below beside it (a quarantined chunk or merge, by its record's
  key, or an operator hold), and their tokens together. A stray beside a hole
  may merge once the hole fills, with what lands there. It reads the newest
  run as the merge check
  does, so a summary alone in the last run of its level isn't listed until
  something of its level lands past it. Its cost grows with the store, since
  it places every message, so it suits an audit rather than every request,
  and `getCompressionDebt()`, which a host reads on every provider call,
  doesn't call it. When it can't read what it needs, it
  returns no list and says why. `audit-topology` prints each stray with what
  heals it (#334).
- `repair-topology --mode rebuild` gives a partner, where it can free one, to
  each summary the store would leave alone at its level once re-folded: a
  crossed summary's child, the messages it releases from a crossed L1 (which
  the chunker re-chunks where they stand), a summary already stranded, and a
  summary the re-fold would make alone, such as a dissolved tower's top. It
  dissolves the tower over one neighbour of that level, the side whose tower
  holds fewer leaves, passing over a side whose neighbour would still be held,
  too wide or queued, or whose tower holds a stale generation (an L1 no
  chunk record names, over messages another L1's record holds), which stays
  where it is and is named where that side would partner the stray; a
  stray that is itself a stale generation gets no partner. It does this on a store with nothing crossed too, so a
  rebuild heals the strays it can. It projects the re-fold as a drain lands
  it, queued merges first and then the lowest level first, and reads a run
  with a summary of a higher level after it as one that can't grow, since
  what the live end makes forms past that summary. It plans over the summaries as
  the strategy's loader keeps them, and `--apply` writes that store with
  the plan's changes; the open that verifies it fails the script (exit 2)
  if it changes or drops anything written, and counts the chunk records it
  appends. The
  rule reads the resident's settings,
  which the store doesn't hold, so the script takes them as flags
  (`--merge-threshold`, `--merge-max-span` and `--merge-hold`, each also as
  `--flag=value`, and `--no-speculative-production`) and prints the values it
  used; `audit-topology` takes the same flags for its stray list. The plan
  lists each partner as `partner …`, and each summary it can't partner as
  `STILL STRANDED …` with why. With `--rebuild-since`, no tower that starts
  before the cutoff is dissolved to give a summary a partner.
- `drain-autobiographical` lands the store as the rebuild's plan projected
  it. It picks merges bottom up: none while a chunk or a merge is queued,
  then the lowest level's group, so a group beside a released chunk's
  summary or a lower merge's is picked once that summary has landed. And it
  reads runs as the planner does, so a run with a summary of a higher level
  after it merges as one that can't grow. Its start line prints the run
  settings its strategy merges by (`runs`), the holdback among them, and
  each line says whether merge picks wait for queued work
  (`mergesUnpicked`); it finishes only once none do. Its finish line says
  why it stopped (`stopped`: drained, max-steps, tick-error or
  debt-unreadable), and run again with the same flags it goes on from the
  store as it stands; a resident restarted on a store it leaves unfinished
  finishes by its own rules and can leave strays the audit lists;
  its usage names `--recipe`, `--tools-log` and `--clear-merge-quarantine`.
  A strategy subclass can
  merge the same way by overriding the protected `landsAsPlanned()`.

### Fixed

- A run of summaries that can't grow, cut off from the newest end of its
  level by a hole such as a chunk the summarizer refused, a quarantined merge
  or an operator hold, now merges in groups that leave no summary of it alone
  (#334). Seven at the default `mergeThreshold` of 6 merge as four and three.
  The first six used to merge and leave the seventh alone at its level for
  good, which could strand a summary above it too. Such a run also merges at
  two whatever else is unmerged at its level. It used to wait until
  `mergeThreshold` summaries were unmerged anywhere at the level, which above
  L2 could take a long time. As before, a run is cut off when another run of
  its level comes after it, or a held summary of its level ends after it.
- The newest run of a level, and a run waiting for a retried chunk or merge to
  fill the hole after it, now take one fewer than `mergeThreshold` where
  taking `mergeThreshold` would leave a single summary behind (seven at 6
  merge five and leave two to grow), and merge whole where one fewer would be
  a group of one (three at a threshold of 2). So a run read as one that grows
  that then doesn't, such as the newest run of a level with a summary of a
  higher level after it, leaves none or two or more of it, never one alone.
- A picker's request for a merge at L2 and up (`enqueueMergeForRange`, which
  subclasses can call) now queues the largest of the merge check's groups,
  the shorter rest of a run that grows counted as one, that holds a summary
  reaching into the requested range, and the group can reach past the range.
  So a request naming one summary's own range, as `flat-profile` and
  `oldest-first` make, queues the group that holds it (#338). It used to take
  only the summaries reaching into the range, then the first `mergeThreshold`
  of their longest run: one summary's range queued nothing, and a range over
  part of a run could leave a remainder alone.
- The L1 holdback (`l1HoldbackChunks`) now keeps back the chunks whose
  messages come last in the store, not the last chunk records. A chunk cut
  later over messages a rebuild released is a late record among older
  messages: it was held back as the newest, and with no new message, as in a
  drain, it never compressed.
- `getCompressionDebt()`'s `pendingChunks` left out the last chunk record,
  whatever `l1HoldbackChunks` was. With a holdback of 2 or more, each chunk
  kept back beyond the first counted as pending, and aged the report
  towards "degraded" while it waited for a newer chunk to close; at 0, the
  newest closed chunk, queued at close, didn't count while it waited; and a
  kept-back chunk a fold demanded, queued all the same, didn't count. It now
  leaves out the chunks the holdback keeps back, by the same ranking, unless
  a fold demanded one: those residents report fewer pending chunks at a
  holdback of 2 or more and one more at 0, and the report's state follows,
  so at 0 the newest chunk's age counts towards "degraded". A drain for
  such a resident can finish, unless a chunk is kept from compression by a
  held message or an overlap block, which counts as before; and at 0 it
  doesn't finish with that chunk uncompressed. KnowledgeStrategy, whose chunker queues every chunk at
  close, keeps nothing back, so its report counts its newest closed chunk
  while it waits.
- `drain-autobiographical` ended with an uncaught error at a tick that threw,
  such as one whose provider call failed, and printed no finish line. It now
  ends there with a finish line that says what is left and the error
  (`tickError`), and exits 1.
- A store holding a run these rules group differently, such as an interior
  pair that waited for the level-wide count, merges it at its next merge
  check, which rewrites the request once from where the merged summary
  renders, if the plan uses it. A summary already left alone stays alone
  until what stands beside it lets it merge, or a rebuild gives it
  partners. Where the old split left a summary
  beside an operator hold, the held summary could join it once the hold
  lifted; the even split leaves none, so a summary whose hold lifts there
  stays alone at its level, as `mergeHoldSummaryIds` allows. A
  `mergeThreshold` below 2 queues what it did before (#285).
- As before, a live store can still leave a summary alone by timing around a
  hole: a run merges beside a chunk that hasn't compressed yet, after a
  restart or a quarantine's clear, and is then cut off from that chunk's
  summary; or a newest run of one stands before a chunk quarantined later or
  a hold placed later. Such a summary costs its tokens until what stands
  beside it lets it merge, or a rebuild;
  `getStrandedSummaries()` lists it, and `repair-topology --mode rebuild`
  gives it partners.

- `flat-profile` and `oldest-first` no longer solve a second time where the
  second solve can't change the plan. In 0.22.1, when a solve that passes over
  ended over the hard budget, the solver solved again taking only the oldest
  chunk. A solve that passed no chunk over had already made exactly that rule's
  moves, so the second solve repeated it move for move, about doubling the
  planner's work for such compiles, those the plan check lets through within
  `overBudgetGraceRatio` included, and for the shadow pick at
  `productionBudgetTokens` when it hasn't converged. Such a solve's own plan is
  now judged at the line the compile refuses above, and the solver doesn't
  solve again. Where a solve's fewest-token plan is its last, that plan is no
  longer replayed. Plans, token counts and summary requests are unchanged.
- 0.22.1's entry said that fallback returns the plan the store got before. It
  returns the oldest-only rule's plan from the levels the store carries. That
  is the plan the store got before the upgrade only at the first compile after
  it.
- The `productionBudgetTokens` warning calls the target unreachable only when
  the solver's plan is over the line a compile at that budget refuses above
  (`overBudgetGraceRatio`). Within that line, where the plan check lets such a
  compile through, it says the plan is over the soft target but within the
  line. Both forms say the solver can fold no further with the summaries the
  store has now.

## 0.22.1 — 2026-10-26

### Fixed

- Under `foldingStrategy: 'kv-unified'`, a level pin (`pinAtLevel`, or `pinRange` and `markDocument` with `level`) no longer makes every compile fail while no summary supplies its level over a pinned message (#193). Until compression and merging produce that level, the message is held at the deepest level below it that a summary over it does supply, raw when none does, and it moves to the pinned level once that exists. Compiles that refused with `kv-unified constraints are infeasible …` for such a pin now go through, with the range held finer than pinned until its level exists, so it can take more of the budget than the pin asked for. Where the range at the level it's held at takes the compile past its budget and `overBudgetGraceRatio`, the compile is refused as over budget. A pin placed while its range is in the recent window no longer starts refusing once the range leaves it, and a stored pin whose level no summary supplies any more, such as one whose summary the load repair dropped, is held the same way, where releases from 0.15.0 refused it as infeasible whatever the budget. A compile that finds a pin held logs `autobio: kv-unified holds pin …`, naming the pin, its level and the level its messages are held at, and a later compile that finds it no longer held, or gone, logs that too. The log follows the loaded branch, so after an open or a branch switch a pin that is still held is logged again. A message of system changes stays raw under any pin, as before, so it is neither held nor logged. A level pin and a lock at another level on a message in the folded middle are still refused, as before, even while the pinned level doesn't exist.

- Docs: `ContextManager.compile()`'s doc said it may block if the strategy
  has pending work, and the docs of `ContextManager.isReady()`,
  `ReadinessState.ready` and `ContextStrategy.checkReadiness()` described
  readiness as whether `compile()` would block or could proceed. At 0.22.0
  as now, `compile()` awaits nothing: it doesn't wait for the strategy's
  background work, and compiles from what's there. The docs now say so, and
  say that readiness is only whether that work is pending. Nothing a caller
  meets at run time changes.

- `flat-profile`, the default folding solver, and `oldest-first` now raise the
  oldest chunk at a level that can rise, passing over a chunk with no summary
  above it. They tried only the oldest chunk. So a summary no merge could take
  as the store stood, such as an operator-held L1, a quarantined merge's
  sources or a summary stranded beside a hole, stopped every raise at its
  level. Once that held at every level, a compile the younger chunks'
  summaries fit was refused ("Adaptive picker exhausted"). The first compile
  after upgrading can plan differently, which rewrites the request once, from
  the first unit that changes, on a store where the oldest chunk at a level
  the solve tries can't rise while a younger one can, and the plan that passes
  over fits: one holding such a summary, or a chunk not yet summarized behind
  newer summaries. Under `oldest-first` that includes ordinary stores, whose
  oldest chunk reaches the top of its lineage. Other stores that compile today
  are planned as before.
- When a solve that passes over ends over the hard budget, the solver solves
  again taking only the oldest chunk, as before this release, and returns that
  plan wherever the compile accepts it (within the budget and its
  `overBudgetGraceRatio`), which is the plan the store got before. So where
  the plan that passes over doesn't fit, a store that compiled before still
  compiles, with the same plan. Otherwise it returns the plan with the fewest
  tokens that either solve passed through, with that solve's request for a
  missing summary, and the compile refuses it if it is over. A raise folds
  only the group's unprotected leaves, and the summary takes their place, so
  where the rest of the group was pinned, locked or in the head or tail, a
  raise could grow the plan and take a solve over a budget that a plan on its
  way, or its start, had fit.

- kv-stable: the ideal cut no longer flaps a deep group at a band boundary.
  Two changes, measured together on a long-lived resident with `[fold-diff]`
  (2026-10-07..09: the group at the L2↔L3 boundary went L3→L2→L3 seven times
  in three days, each direction re-reading ~300k tokens; a fold confined to
  the seam cost ~97k) and on a carried-growth replay (1,296 base-6 leaves at
  50 raw / 100 recall, one appended leaf per turn, a summary every six, every
  frontier carried; 120 turns at target 1600 / W 2150: no deep group is ever
  raised, total re-read 20,000 against 22,500 on the previous release and
  25,900 with the new walk but seeding off):
  - **Phase C** (spend headroom by un-folding toward the target) walks chunks
    youngest-first by **position**, whatever their level, and restarts from
    the youngest after every accepted un-fold, so the youngest group steps
    down L2→L1→raw before any older group is tried. It used to walk deepest
    level first (`for level = max..1 { youngest-first }`), which raised the
    youngest L3 group — the one right after the deep band — before any L1 at
    the seam.
  - **The ideal cut is seeded from the carried frontier**: phases A/B only
    deepen what is carried (same salience-then-oldest, level-by-level order)
    and only phase C un-folds. The from-scratch cut re-decided every band
    boundary from the current balance of production and growth, so a deep
    group was raised when a new mid-level summary landed and re-deepened when
    growth crossed W — and the dead-band hold could not keep it, because its
    relevance-gap check compared against that moving ideal. An inverted
    carried profile (a chunk deeper than an older unprotected chunk) is still
    lowered to the older level so the quality-gap self-heal keeps working.
    An older chunk is weighed only against younger chunks at or above the
    next level its group can render at, so one already at its group's
    deepest level (lineage top, or a pin-max-level on a group-mate), or
    whose lineage skips past the younger chunk's level, is no evidence of
    inversion — without that, a seeded plan could alternate between two
    frontiers on an imperfect tree, or lower a whole younger band on every
    compile. A chunk whose group has a raw-zone, pinned or locked member of
    its own lineage is part of a boundary-cut fold, which a from-scratch cut
    makes too, and isn't lowered — lowering it moved the plan once on
    unchanged inputs.
    Seeding doesn't apply to bootstrap.
  - **Cost, stated:** keeping monotone over-depth IS the hysteresis, and the
    quality-gap check cannot see it (relevance loss only scores depth past
    the age cap, and the seeded ideal keeps the carried depth). Depth the
    budget once forced persists until the seam runs out of headroom; on the
    replay the seeded plan's loss exceeded the from-scratch ceiling on 217 of
    400 turns. Where the carried frontier is under the expand threshold, as
    after a budget raise, and the seeded plan would pay at least 90% of a
    from-scratch re-cut's re-read anyway, or a re-read where the re-cut pays
    none, the from-scratch cut is taken instead, so a large raise is not
    spent keeping a tight-budget allocation. Past the trust region, a release
    is adopted as any ideal past it is: its newest part that fits within the
    trust region, with the depth further back kept, or the whole cut where the
    infeasible or quality-gap override applies. A shed, a hold in the dead band
    and a fold at the seam keep the seeded plan, and a seeded plan that
    re-reads nothing is kept without building the re-cut.
  Accept rule, group consistency, protections and the phase A/B fold order
  are unchanged. `kv-unified` is untouched.

## 0.22.0 — 2026-10-24

### Breaking

- **Host operators:** a `maxLiveImages` or `maxLiveImageBytes` of 0, documented as no limit, now means up to `imageCeiling` (500 images by default) or `imageByteCeiling` (24 MiB), and a `maxCompressionImageBytes` of 0, which meant no budget, now means up to `imageByteCeiling`. So does any other value of these that isn't a positive finite number: a negative or `Infinity`, which had also meant no limit, or `NaN`, which had meant no limit in the window and had replaced every image in a compression prompt. A value above its ceiling, such as a `maxLiveImageBytes` of 30 MiB, is now held to the ceiling, and the strategy warns about it when it initializes. A host that set one of these to 0 to keep every image, or above a ceiling, now keeps up to the ceiling's worth, and its strategy says once which ceiling it was and what it holds, at the first render a select returns where images are shown as placeholders and that ceiling's limit was over.
  - **Cost at a ceiling:** a window held at a ceiling strips its oldest images as new ones come, as under any limit, but from deep in the request, so the prompt cache is rewritten from there at every new image. At the store's default price of 1,600 tokens an image, a window held at the count ceiling rewrites about 800k tokens of it at each new image. The autobiographical strategy's `imageStripHysteresisRatio` strips in batches instead, so the cache is rewritten once a batch, and its line names that option when it's off.
  - **Migration:** to keep no limit, or a limit above a ceiling, set that ceiling to 0 or raise it. A host that raised membrane's byte cap (`MEMBRANE_MAX_REQUEST_BYTES`) raises `imageByteCeiling` with it, leaving room under the cap for what the ceiling doesn't count.
  - **Siblings:** no sibling's current range admits this release; each takes these changes on when it raises its range.
  - **Unchanged:** for a host that sets none of these, the live window, whose defaults of 6 images and 20 MiB are under the default ceilings. A compression prompt keeps its default 12 MiB budget, though it now carries at most 500 images (under Fixed). A whole-number limit above 0 and under its ceiling works as before; a fractional one is now floored, to at least 1.

### Added

- `compile()` takes `thinkingBinding` and `identity` (`SelectOptions`) for a model that binds each signed thinking block to the request it was minted in (#155). On an account that enforces the binding, such a model refuses a request carrying a block whose request has changed since, with a 400 ("Invalid `signature` in `thinking` block. The block is bound to a different conversation…"), and with the provider's drop control on it sets the block aside instead. With `thinkingBinding.binds`, a compile leaves such blocks out.
  - **What it takes:** `thinkingBinding: { binds, dropBlock, participant }`, with `participant` the name the model's own replies are stored under, and `identity: { system, tools, model, request }`, digests of the request's head. With `binds`, `participant` and `identity` are required, and a compile without them, or with a digest that isn't a string, is refused before anything is selected.
  - **The record:** the manager keeps one per branch, in its namespace, of what the branch last sent: each message its last committing compile with `binds` sent (injections included, cache breakpoints aside), the rows a host noted after them, the stored replies the compile sent without their thinking, the compile's head digests, and the branch's sequence where the record began. It survives a restart, and a branch made from another starts from the parent's as of its branch point.
  - **What a compile keeps:** from the first message that differs from the record, or from the first message when an `identity` digest differs, every message goes without its thinking. Past the record's end nothing keeps its thinking: only the host knows which stored reply answered which request. A reply sent without its thinking stays without it while it renders. Another participant's message, and one with no stored body, such as a summary's recall answer or an injection, never keeps thinking.
  - **Replies from before the record:** without `dropBlock`, a reply stored at or before the sequence where the branch's record began never keeps its thinking. So a branch's first compile without the drop control leaves out every reply's thinking; with the drop control it leaves them for the provider to judge. Either way it starts the record.
  - **A dry compile** reports what it would leave out and writes no record.
  - **Without `binds`,** a compile is as before: it neither reads nor writes the branch's record. A record an earlier binding compile left is compared at the next binding compile like any other, so only a prefix that matches what that compile sent and its stream noted keeps its thinking, and nothing past the record's end does.
  - **A record the store can't read or write** is logged and never fails a compile or a note. One it can't read is read as none, so a committing compile with `binds` writes its own in its place; when it can't write a compile's record, the record before it, if any, stands.
  - **While a request is streaming,** compile for its branch with `binds` only with `dryRun`: a committing compile with `binds` makes that stream's later notes vouch for nothing, so its replies go without their thinking.
  - **A host that passes `thinkingBinding` and notes nothing** loses each reply's thinking at the compile after it's stored, once the branch has a record, and is never refused for it.
- `ContextManager.noteRequestSent(rows, identity, compileId)` (new): a host calls it, with the `provenance.compileId` of the compile its stream was built from, as it sends each later round of that stream, with every row the stream's request carried after the compiled messages so far, and once the stream has ended, with those rows and its last reply. Each row, in order, is the id of a stored message, or `{ unstored: true }` for one the host can't vouch was carried or returned as stored. The record then holds them, so the next compile keeps their thinking while nothing up to them differs. Each stored row is digested as `renderAsNewest` renders it and as the compile sends it, a bundled tool cycle as each of its parts, and an id the store no longer holds vouches for nothing, as the marker does. A request-only row the host puts back in the same place at every later request needs no row. Call it on the branch the stream's compile was on. A note sent with another head than the record's leaves the record vouching for nothing until a compile writes it again; a compile under the new head reports the head change, and one under the record's own head reports `'messages'`. It returns false, writing nothing, when `compileId` isn't the compile that wrote the branch's record, as after another committing compile with `binds` (a compile without it leaves the record, so a later note still writes), and on a branch with no record or one it can't read, or when the store can't write it.
- `CompileResult.thinkingStrip` says what a binding compile newly leaves out of the participant's replies (`newly`, the stored bodies, against the compile that wrote the branch's record, sent or not, so a reply that compile didn't send can be reported again) and why (`cause`: `'head'` with the `changed` digests, `'first'`, or `'messages'`). `CompileResult.thinkingRecordedAfter` gives, on every binding compile, the branch's sequence when its record began. A reply at or below it was stored before the record, so the provider dropping its thinking isn't a strip that missed. A body sent without its thinking reads as incomplete in provenance (`missing: ['content']`), and the rendered layout prices what was sent: thinking only where a stored reply kept it. New exports: `ThinkingBinding`, `RequestIdentity`, `ThinkingStrip`.
- `ContextStrategy.noteThinkingLeftOut(blocks)`: after a committing compile, the manager hands the strategy the stored thinking it left out. `AutobiographicalStrategy` takes their price off its calibration sample's estimate, so the sample compares the provider's count with what was sent.
- On a binding compile, `AutobiographicalStrategy` renders and prices a summary's carriers as under `carrierPolicy: 'live-strip'`, whatever the configured policy: a carrier was minted in its summarizer's request, so such a model never takes it in the live window. A select prices them by its own option, so `previewContext` takes `thinkingBinding` too, and a preview without it prices them as configured. Mint and merge requests are unchanged.

- `imageCeiling` and `imageByteCeiling`, on `AutobiographicalConfig` and `WindowedPassthroughOptions`: the most images, and the most of their inline image bytes, a strategy's live window keeps, whatever `maxLiveImages` and `maxLiveImageBytes` say, and the most images and image bytes a compression prompt carries. They count images as the window's limits do. They don't bound a whole request: an image inside an opaque provider item, and anything a caller injects at compile time or appends to a compiled request, aren't counted. The defaults are 500 images, since the provider refuses a request with more than 600 images and documents together, and 24 MiB of base64, under membrane's 28 MiB request byte cap. They're in `DEFAULT_AUTOBIOGRAPHICAL_CONFIG`, so `config:effective` reports them. 0 means no ceiling, and a value that isn't 0 or a finite number above it takes the default.
- `ContextStrategy.imageCeilings()`, which both strategies implement, reports the two ceilings as the strategy applies them, a malformed one at its default. It reports configuration, not usage: a caller that wants a request within the ceilings counts that request's images itself. `ImageCeilings` is exported.

- System changes: a message holding only membrane's `system_change` blocks
  (`SystemChangeContent`, membrane's release that adds them) changes the tools
  and system text the model is offered from its place on, and every strategy
  compiles it unaltered, in its place among the raw messages. (Under the
  autobiographical strategy's `positionedRecallPairs: false`, the middle's
  summaries go ahead of its raw messages, as they always have.) The
  autobiographical strategy, and with it `KnowledgeStrategy`, keeps it raw as
  a pin keeps a message, so no fold takes it and no chunk holds or spans it;
  after a head-window reset that leaves messages in the head window, the
  changes stored before the new head are part of the head, ahead of the head
  window, in order. `PassthroughStrategy` and
  `WindowedPassthroughStrategy` keep one that falls before their window,
  ahead of the window and priced into it, and the windowed strategy sizes a
  re-anchored window as its fraction of the room the changes leave. None is
  dropped: when the changes alone exceed the budget (beyond the
  autobiographical strategy's grace, and on its hierarchical path only where
  `enforceBudget` is on), every strategy refuses with `OverBudgetError`,
  `clearedBy` empty, until the caller consolidates them into `tools` and
  `system`; a dry compile reports where the strategy's other refusals do,
  which for the passthrough strategies is nowhere. They also refuse when the
  newest conversation message doesn't fit beside the changes, naming
  `newer-message` while they leave room for one.
  Compression never reads one. It's priced from its JSON. A write refuses one
  beside other blocks or inside a tool result, and one whose `removeTools` or
  `addSystem` isn't an array of strings, or whose `defineTools` isn't an array
  of tool definitions, each with a non-empty string `name`, a string
  `description` and an object `inputSchema` whose `type` is `'object'`; a read
  leaves such a change out. A write also refuses a change while one of the
  nearest calls before it has no result between it and the change (counting
  back over other changes and over results, by id, to the nearest message
  holding a call, every shard of it),
  a tool result answering a call that a change already follows, and an edit
  giving a message a `tool_use` that a change follows before its results:
  membrane sends a change there after the result anyway, so write it after
  the result. Ingress sharding never splits a message of them, since it holds
  no text block.
  Only membrane's `NativeFormatter`, on an adapter that sends system changes,
  sends one; elsewhere membrane refuses the request. Rolling back to a
  release without them isn't supported once a store holds one.
- `CompileResult.firstChanged`, optional: on a committing compile, the index
  of the first compiled message, injections included, whose participant or
  content bytes differ from the last committing compile's message at that
  index, or that has none there, so after appends alone it is the first
  appended index; an injection placed beside the newest user message moves
  with each new user message, so after one it's that injection's old index.
  It compares bytes, so it holds across a branch switch or a new strategy,
  and it's `null` only for the manager's first committing compile. A dry
  compile leaves it out and doesn't move it. It's compared when read,
  so a compile whose caller never reads it serializes only its injections.

### Changed

- The live window's image limits stay within the image ceilings, in both strategies' strip, the autobiographical strategy's `imageStripHysteresisRatio` set and its post-strip estimates. They bind the images the window counts, as its limits count them. A limit above its ceiling keeps the ceiling's worth, and a fractional limit is floored, to at least 1. The default window, 6 images and 20 MiB, is under the default ceilings and doesn't change.
- Each strategy warns once, when it initializes, when a limit is above its ceiling (the compression budget included), or when a ceiling isn't 0 or a finite number above it and takes its default. A setting the host didn't give is marked as the default. Under a window limit of 0 or above a ceiling, it also says once which ceiling it was and what it holds, at the first render a select returns where images are shown as placeholders and the limit that ceiling sets was over: at an image the render replaces, or, with `imageStripHysteresisRatio`, where it brought a trim on anywhere in the rule's replay of the history. The depth limit or a limit the host set may be stripping images there too.
- `maxLiveImageBytes`' documentation no longer says the API's request cap is 32 MB. It names membrane's request byte cap, which the image byte ceiling leaves room under.

### Fixed

- A compression prompt carries at most `imageCeiling` images, counted newest message first in the walk that keeps its byte budget, images nested in tool results and generated images included. It had no count limit, so a chunk with more than 600 images made a prompt the provider refuses. Its byte budget, `maxCompressionImageBytes` (default 12 MiB), is kept within `imageByteCeiling`, and the line it logs when it replaces images names the count ceiling and the images kept.

- A summarizer request no longer carries an empty turn, or a `---` separator
  with nothing after it, where a message left empty for it sat, as one of
  thinking alone was: merging consecutive messages passes over an empty one,
  and its neighbours join as they would without it.
- With the head window disabled (`headWindowTokens: 0`), a compile after
  `resetHeadWindow` under `adaptiveResolution` no longer sends history from
  before the reset twice, and under kv-unified no longer throws
  `CanonicalForestError` (`duplicate-chunk-id`) for it: the middle's ranges
  overlapped each other, and the recent window when it starts before the
  reset.
- A `WindowedPassthroughStrategy` compile that refuses no longer moves the
  window's anchor; only a compile that sends does. So a retry with a larger
  budget still sends the older turns that fit.
- A `KnowledgeStrategy` chunk no longer runs into or across an L1 summary's
  span once a removal moves where its walk closes, which left the chunk after
  it uncompressed for good and its messages sent raw beside the summary: a
  chunk now closes where the L1 summary covering its messages changes, except
  between a call and the result right after it.

## 0.21.0 — 2026-10-24

### Added

- **`OverBudgetError` names the pins that keep raw tokens in its middle.** Under adaptive resolution, the refusal of a plan whose middle is over the budget ("Adaptive picker exhausted but …") sets `diagnostics.rawPins` (`{ tokens, pins }`, each pin an `OverBudgetRawPin`: `pinId`, `kind`, `name`, `firstMessageId`, `lastMessageId`, `parts` for a pin read as whole messages, and the raw `tokens` it keeps in that middle, priced as the plan priced them), and the message ends with a sentence naming each pin and the tokens, and saying that whoever manages pins can unpin them, freeing up to those tokens, or whoever sets the hard budget can raise it if the model's window allows. It says who can act rather than telling its reader to, since a host can pass it on to an agent, and it comes last and under 140 characters, so a host that quotes a long message by its head and its last 140 characters, as agent-framework does, keeps it whole. Each pin's tokens are what it keeps raw, a part locked with `lockChunk` included, so they're what unpinning frees at most; a message two pins cover counts toward each, and once in the total. The message still begins as before and still says "exceed hard budget". Every other refusal is unchanged, a refusal with no pin keeping raw tokens in the middle among them.

### Fixed

- **Pins and document marks cover whole messages.** Under `adaptiveResolution`, a pin whose first or last id names one part of a message stored in parts (a long message that ingress splits) now covers that message from its first part to its last, in what the agent is sent, in compression and in the summarizer's prompt alike, as a `pinRange` over all its parts does where no part is locked. Before, it covered only the parts its ids named, so a document mark on a long message, made with the id of its first part as connectome-host's web panel makes it, kept that part raw and let the rest fold. A part locked with `lockChunk` outside the span the pin's ids name keeps its lock, which only the whole reading would have added; one between them is covered, as before. Under `kv-stable`, a pin with `level` (not `maxLevel`) holds whole each summary it reaches, so a locked part that shares a summary with a part the pin covers renders at the level the pin holds that summary at, as one sharing a summary with the part its ids name did before.
  - **The summarizer's input.** The canonical L1 compression prompt shows a marked message raw, as it shows any raw pin, so compression requests after it carry the whole message where they carried its first part. In a test store, that took the summarizer's input after a mark to 2.3 times what it was for a 6,800-word message and 5.2 times for a 20,000-word one.
  - **Marks the summarizer's budget can't hold.** The parts of a marked message that no chunk held when it was marked stay out of compression while the mark keeps them raw. From the head window's end on, the compression requests after them carry them whole and don't price them against `compressionContextBudgetTokens`, as for a `pinRange` over the same parts (#332). A mark made as a long message arrives leaves every part not yet chunked this way. Where such parts together come to more than that budget, a summarizer whose window is smaller would refuse those requests, and unless `compressionSourceOnly` or `compressionSourceOnlyFallback` is set, compression would stop making progress for that store. Unpinning the marks lets later requests leave them out; a chunk already refused in three request shapes can stay quarantined after that, and `clearCompressionRefusalQuarantine` clears it.
  - **Upgrade.** A stored mark on part of a long message reads whole at the first compile after the upgrade. Where the whole message fits, that compile rewrites the request once, from that message on, or from earlier where the select folds older history further to make room for it. Where it doesn't fit, the compile refuses with `OverBudgetError`, as for any pin the budget can't hold; where the plan's middle is what's over, that refusal ("Adaptive picker exhausted but …") names the mark and the tokens it keeps raw, and says whoever manages pins can unpin it, freeing up to those tokens, or whoever sets the hard budget can raise it if the model's window allows.

## 0.20.1 — 2026-10-23

### Added

- `AutobiographicalStrategy.setLoadRepairHandler(fn)` tells a host when a load's repair of the summary state drops summaries holding text, so whoever keeps the agent can learn that its memory changed from more than a log line (#175). A load runs at each initialization (an open, a branch switch, a fork, `setStrategy`) and at each take-up of what another instance on the store wrote. The handler gets one `LoadRepairReport` per such load. The report holds no summary text. For each dropped summary that held text, it gives the id, the level and the stored `tokens` (each null where it isn't a number), why it was dropped (`unreadable`, `names-missing`, `names-not-below` or `names-non-child`), and, where its range can be read, the messages it covered, with each end's stored time where the strategy's message view gives it. It also gives the sum of those tokens, how many empty summaries the same repair dropped, the namespace, and where the old summaries read back from: `getStateJsonAt(stateId, sequenceBefore)`, with `branch`, the Chronicle branch the repair wrote on, current. A repair that drops only empty summaries, or none, makes no report, and the repair's diagnostic line is written as before. A report made while a handler is set goes to it once its load's synchronous run has ended, never during it. Reports made while no handler is set, such as an open's where the host sets the handler after opening, are held in memory and handed to the handler, oldest first, when it's set. Each strategy instance holds its own. A handler that throws, or whose returned promise or thenable rejects, is logged, and stops neither the load nor the next report. `getLatestLoadRepairReport()` gives the newest report the instance has made, whether held or handed on, for a health surface to show. A load that drops text makes no report only where the store's branch or sequence can't be read, which is logged.

- `CompileResult.renderStats`: each compile's result carries the render stats its own select recorded. A dry compile's (`dryRun`) are its own, which `getRenderStats()` never returns, so a host can show the composition of the request a dry compile built, beside the last live compile's, without sending anything. A live compile's are the object `getRenderStats()` then returns. Strategies supply them through an optional `RenderStatsCapableStrategy.getLastSelectStats()`; a strategy without it gives compiles none.

### Changed

- A compression request recalls only the summaries that start before the history it summarizes, the rule a merge's recall already used (#317). A source-only request (`compressionSourceOnly`) recalls none, before or after.
  - **Before:** it recalled every summary on the frontier, as 0.15.0's entry said: "Only pins before the chunk being compressed count, so a summary after it is recalled as before." So a chunk compressed after later history had been summarized was given those later summaries too, ahead of it. That's the old head's chunk, which a head-window reset makes compressible late, or a pinned or quarantined chunk let go late.
  - **Now:** a summary that starts after the history being summarized isn't recalled, and its messages stay out of the request, as before. Pins still count only before the chunk.
  - **What still reaches a request from after it:** a summary that starts before the history being summarized and reaches past it is still recalled, since what it covers before that history has no other form there. So its later part reaches the request, and only where a summary straddles the chunk. When a refused request is retried with a recalled summary above L1 replaced by its children (the recall-curve fallback), a straddling summary's later child is recalled too: the same later part, as a summary of its own. Summaries written before this change are recalled as written, and one written after a reset may already carry the new topic.

### Fixed

- After a head-window reset (`ContextManager.resetHeadWindow()`), a compression or merge request for history from before the reset no longer gets the new topic's opening as its head, ahead of the history it summarizes (#317). A source-only request (`compressionSourceOnly` or `compressionMergeSourceOnly`) carries no head, so this didn't reach it. The other way later history reached a compression request, its recall pairs, is under Changed.
  - **The head it gets now:** the head that history followed, the opening or its own topic's transition and opening, cut at the request's first message. A merge gets the head as of its first message.
  - **Which head:** before the live head's start, the one starting at the latest Context Manager message whose text starts with `[Topic Transition]` at or before the request's first message, or the opening when there is none. That's the store as a restart reads it, so for that history a strategy-level `resetHeadWindow` to a message that isn't a transition doesn't count. It ends by the walk the live head takes, priced with today's `headWindowTokens` and calibration. There, a chunk that starts at a transition gets no head, and so does the opening's own chunk: nothing came before either.
  - **From the live head's start on,** a request still gets the live head, but now cut at its first message. So a queued chunk inside the live head window (one a widened window grew over) no longer gets the head's messages after it, and before the host declares its tools, tick no longer defers it for a tool cycle among them.
  - **Removed messages:** where history starts is its first message still in the store, for a queued chunk, a summary (its first leaf still there) and a merge alike: a host can remove stored messages (agent-framework's Discord module does) while a summary over them or a queued chunk holding them lives on. A summary whose first message was removed is still recalled, in its place, so its other messages keep a form. History with no message left gets no head and recalls nothing: nothing in the store says when it happened. Before, a summary whose first message was removed was left out of a merge's recall while its other messages stayed out too, and a compression request placed it after newer ones.
  - **Unchanged:** what every compile selects and sends, and every summary already written. What an over-budget refusal names as clearing it (`clearedBy`) follows tick's deferral, which reads the request's head.
  - **Prompt cache:** a request for older history after a reset carries on the prefix it had before the reset, where it used to restart with the new topic, and restart again each time the live head grew.

## 0.20.0 — 2026-10-23

### Breaking

- **Hosts and anyone installing context-manager beside its siblings:**
  context-manager now requires `@animalabs/membrane` ^0.7.1 (was ^0.6.1),
  which admits no 0.6.x. A host whose own membrane range is still ^0.6 gets
  two membrane copies, and an error one copy builds isn't an instance of the
  other's `MembraneError`. **Migration:** move the host, agent-framework and
  context-manager to membrane ^0.7.1 together (agent-framework 0.26.0,
  connectome-host 0.13.0). context-manager's compression calls run on the
  `Membrane` the host passes in, so membrane 0.7's retry changes reach them
  through the host's retry config; its compression lane keeps its own
  backoff. **Unchanged:** context-manager's API, and what a compile sends.

## 0.19.0 — 2026-10-22

### Breaking

- **Subclasses of `AutobiographicalStrategy`:** the image watermark's protected members are gone: `imageWatermark()`, `maybeAdvanceImageWatermark()`, `belowImageWatermark()` and `imageWatermarkStateId`. `imageStripReplay(store)` gives `imageStripHysteresisRatio`'s set: for each message with stripped images, how many of its first images are stripped (#171).

- **Hosts and dashboards that read `getRenderStats()`:** it now returns `null` until a live compile has run since the strategy loaded its branch (opening the store, `setStrategy()`, a branch switch), and a dry run or preview still records none. Before, it returned a stand-in built from the head and tail windows and every live summary, with no raw middle, and that described neither the hierarchical cut nor the adaptive one (#304). Under `foldingStrategy: 'kv-stable'` a store whose compile sent 160 messages and 16,690 tokens reported 9 messages and 438 tokens, and connectome-host#425's health readout showed 192 messages beside a 377-message request. `RenderStatsCapableStrategy.getRenderStats()` is now typed `RenderStats | null`, as `ContextManager.getRenderStats()` already was.
  - **Migration:** treat `null` as "no live compile since the store opened, the strategy changed or the branch switched". A caller that needs figures before a resident's first turn can run `previewContext(..., { render: true })`, whose `stats` describe that preview's compile, under adaptive resolution.
  - **Unchanged:** after a live compile, the stats are that compile's as before, and a later dry run or preview leaves them as the live compile left them.

### Changed

- The live window's image limits count every `image` block, whatever its source (base64, a `data:` URL or a remote URL), and every `generated_image`, top-level or nested in a tool result, as the window sends them: the images the compression image cap sees, apart from those in a result `toolResultMaxLastN` replaces, which the window sends as its marker. `maxLiveImages` counted only top-level `image` blocks, and `maxLiveImageBytes` only a base64 source's bytes, so images nested in tool results and generated images weren't limited at all, and a `data:` URL image counted toward the number but not the bytes. Both strategies' strip, the autobiographical strategy's post-strip estimates and its `imageStripHysteresisRatio` set now count them all, so a window holding such images keeps fewer of them live than before, and the rest become the window's placeholder. A stored window where these counts now bind renders differently after the upgrade, so its first request misses the prompt cache. A tool result whose nested image is replaced gives up its replay form (`rawItem`, `rawXml`), and so does every block of its message that shares that form, so the formatter can't send the image from it. An image inside an opaque provider item, such as a Responses `image_generation_call`, which membrane keeps only as its raw form, still isn't counted. `AutobiographicalStrategy.imageBlockBytes`, which subclasses can call, gives the same inline sizes, where it counted base64 sources only.
- A `generated_image` block is priced like an `image` without a `tokenEstimate`: 1,600 tokens, where the store priced it at 0. Membrane sends a generated image to the provider as an image, so a layout holding one ran larger than its estimate. Stores holding generated images now estimate larger and may fold or strip more, and the fold planner weighs a top-level generated image as an image: the estimate now counts what is sent, at the store's flat image price. Since the price changed, the calibration's pricing epoch is 5, after the tool pruning's 4, and a calibration multiplier learned under any earlier pricing epoch, or with no stamp (0.13.0 or earlier), is discarded in a store holding a generated image, top-level or nested: it restarts from 1, which the first provider sample within the calibration's sanity band sets. A provisional 1, the restart of an earlier discard that no sample has confirmed yet, is kept there instead, re-stamped and still provisional, with the reset that records what it replaced. In a store without a generated image, a multiplier is kept or discarded as before, so one stamped with the previous epoch is kept and re-stamped. The protected `formatChunkForCompression`, which no built-in path calls, marks a top-level generated image `[Image]` where it wrote nothing for one, so a subclass that sends its transcript sends new bytes for a chunk holding one. A stored window that any of this re-renders, by a generated image's new price or a discarded multiplier, misses the prompt cache on its first request after the upgrade, as one whose image counts now bind does.
- Where `adaptiveResolution` is on, the autobiographical strategy's strip counts the images of a message no entry sends, such as one a fold left out, as its post-strip estimates, which that selection budgets by, always have, so the two keep and strip the same images: the strip applies the verdict the estimate gave each image, wherever pairing repair moves the tool result that holds it (#294). Such a message's images took live slots in the estimate and none in the strip, so a window kept images that its estimate had priced as the placeholder, and sent more than it planned for. Count and bytes go newest-first, and a folded chunk is older than the recent window, so the images this newly strips sit in raw messages older than a folded one, such as the head window's, whose slot a folded message's image takes. A window with folds can then keep fewer live images than its limits allow, and it no longer sends more image than it planned for. A stored window this re-renders misses the prompt cache on its first request after the upgrade. The hierarchical selection, the default, prices the messages it emits at the store's full estimate, plus what a `maxMessageTokens` cut changes. It prices no image it emits as the placeholder, so its strip still counts only the images it sends, apart from `imageStripHysteresisRatio`, whose set every selection applies as the estimates give it.

- Requires `@animalabs/membrane` ^0.6.1 (was ^0.6.0), whose native tool loops
  and `complete()` run complete tool calls a provider returns under
  `stop_reason: end_turn`, where 0.6.0 ended the turn without running them.

### Fixed

- `imageStripHysteresisRatio` computes its stripped set from the stored messages and the limits, with no stored state (#171). The messages are replayed oldest first, and whenever a limit binds, the oldest live images are stripped one at a time until every limit fits ratio × itself. So a preview or a dry compile no longer changes what the next live compile strips, and a compile, a preview, a reopen and a fork at the same point give the same set. Switching the option on later gives the set it would have had from the start, and a fold moves nothing.
  - **Per image:** a message with more images than the target keeps its newest ones, rather than losing all of them.
  - **The newest image:** it stays while it fits the full limits, so one large image no longer strips every image. So do the other images of its message while only depth is over its target, since stripping them can't lower the depth they're at.
  - **Depth:** a trim happens at the message whose arrival puts the oldest live image past the limit, with depth counted as the limit counts it without the option.
  - **A target that rounds to 0** is 0, not "no limit". `maxLiveImages: 1` gets no headroom.
  - **The price, now in the option's doc:** an edit or a removal of any message, text-only included, replays a different history, so it can strip or bring back images on either side of it. Many of them are newer than the change, where the prompt is rewritten anyway. Depth is counted at the store's calibrated estimates, so a calibration change can move the set, as it moves the limits' own.
  - **A store that had the option on:** its stripped set changes once, from the first image where the new set differs from the old watermark's. The watermark's state slot is no longer registered, written or read, and a store that has one keeps it unread.

- A strategy's `onNewMessage` that throws before returning, or returns no promise, no longer escapes `addMessage` after the message is stored. A throw is logged as a rejection is, and a hook that returns no promise is no failure. Either way the message stays stored: `addMessage` returns its id, a sharded body keeps all its shards, where before the whole body was removed and the add refused, and an `onMessage` listener registered after the manager still hears the add. Before, a throw escaped `addMessage` with the message stored, and a hook returning no promise threw a `TypeError` the same way. The bundled strategies' hooks are `async` and never did either. The hook still runs inside the write, so its synchronous part comes before `addMessage` returns. The failure's log line, a rejection's included, was `Strategy onNewMessage failed:`. It now names the message, and a shard's body group: `Strategy onNewMessage failed for message <id>:`, or `… for message <id> (body group <group>):`. A `%` in a body group a host's strategy chose prints as itself in that line, and now in an `onMessage` listener's line too, where console read it as a format directive (#288).

- Under `positionedRecallPairs: false`, a hierarchical compile whose combined
  recall pair takes it past the grace window now refuses at the pair with
  `OverBudgetError`, as it refuses a positioned pair: stage "Hierarchical
  emission overran the budget", `middleCountUnit` `'selection-items'`.
  Before, the pair went out unguarded, so the compile returned a context over
  the budget, refused at the raw message after the pair, or refused the
  recent window's eviction (`UncoveredDropError`). The pair is priced at what
  goes out: each summary its answer holds is floored at its measured `tokens`
  under `carrierPolicy: 'full'`, as a positioned pair's answer is.
- The hierarchical path prices recall pairs with the store's estimator (its
  `tokenEstimator` and calibration) while it selects, as it prices raw
  messages. Before, it priced them by the fallback rules, so under an
  estimator that differs a pair could go out past the grace window, or be
  refused where it fit. A compression or merge request prices its recall
  pairs as before.
- The hierarchical middle's refusals (a positioned pair, a raw middle
  message, and the combined pair) report what the head took as `headTokens`,
  and the rest, the refused item included, as `middleTokens`. Before, they
  reported `headTokens: 0` and counted the head as middle.
- Those refusals name `'compression'` in `clearedBy` only for work that folds
  a message before the refused item or in it, where a summary the combined
  pair's cap leaves out counts as neither. A compression in flight with
  nothing recorded of what it folds still counts, since nothing says what it
  folds. Before, they named it for work on any message the selection can
  fold, including messages after the refused item, and for a chunk's
  compression that only moves raw messages into the combined pair, neither of
  which can clear the refusal.

- The autobiographical strategy's post-strip estimates count a message's own tokens toward its depth, as the live strip does. The message whose tokens cross `imageStripDepthTokens` had its images stripped while the estimate priced them live.

- A message's edit, a context log entry's edit, a merge recorded on a
  summary, a chunk record's update, the strategy's whole-state writes and
  `scripts/backfill-summary-reasoning.ts`'s summary edits store a lone UTF-16
  surrogate half in a string as U+FFFD, as an append of the same string
  stores it. In an object key the half becomes U+FFFD too, where an append
  drops the key. Before, these writes stored the half as a JSON escape the
  store couldn't parse back, so every later read of that state threw. A
  message's edit itself threw, every message then failed to read, and the
  store couldn't be opened; after a merge's record, the summaries failed to
  read and the store couldn't be opened. A store that already holds such a
  write isn't repaired by this (anima-research/chronicle#52).

- The autobiographical strategy's post-strip estimates take a stripped image's placeholder at the store's price for its text. They took 14 tokens for it, a token per four of its 54 characters, where the store prices that text with its own estimator, 19 tokens by the default one, so each stripped image came off 5 tokens too much, times the calibration, and a window holding many stripped images was priced a little under what it sent. An image priced below the placeholder, such as one stamped with a small `tokenEstimate`, now makes its message cost more when it's stripped, where its saving was clamped at 0. A stored window this re-renders misses the prompt cache on its first request after the upgrade.

- Windowed passthrough prices its window after its live-image policy, as its documentation says. Its fit check and hard-budget check priced every image at full, though the strip then replaced some with the placeholder, so a message whose images the policy strips was refused with `OverBudgetError` where it fits once stripped, and a window holding stripped images moved its anchor before it had to. The policy's verdicts are now decided once per selection, from the newest message down to the anchor, and both the pricing and the strip use them.

## 0.18.0 — 2026-10-21

### Breaking

- **Hosts that use a `ContextManager` after calling its `close()`:** `close()` is now final, whoever owns the store. Every operation that writes messages, branches or receipts, or calls into the strategy, throws `ContextManager.<operation> after close()`. Among them are `compile()`, `tick()`, `addMessage()`, `setStrategy()`, `switchBranch()`, `acceptRound()`, and the strategy's reads and settings, such as `getSummary()` and `updateHotContextSettings()`. A `setStrategy()`, `switchBranch()` or `fork()` still initializing the strategy when `close()` runs rejects. `isClosed()` answers true after `close()`, where with an app-owned store it answered for the store, and a second `close()` does nothing. A `close()` from inside a listener lets the write it interrupted finish and starts nothing new: the write's remaining shards are stored and its receipt committed, nothing after the `close()` reaches the strategy, and a store the manager owns closes once that write returns. A `resetHeadWindow()` whose transition message the listener heard then refuses by name, saying the message is stored, without resetting the strategy's head window. After `close()`, `getStoreId()` never mints an id: it answers one it read before, or, while the store is open, the store's own, and otherwise refuses by name rather than mint one or read a closed store. With an app-owned store, `close()` used to leave the manager working.
  - **Migration:** open a new manager on the store to go on with it, opening a store the manager owned again by its path. The same strategy instance can be given to the new manager once any `setStrategy()`, `switchBranch()` or `fork()` the `close()` interrupted has settled.
  - **Unchanged:** a store the manager owns is closed, and an app-owned store stays open for the app to close. Reads of messages, branches and receipts still answer while the store is open, so after `close()` with an app-owned store and not with one the manager owned. `releaseCompression()` still doesn't throw, and `describeRenderedForms()` and the manager's own setters, such as `setSystemPrompt()`, still answer.

- **Hosts and tools that read `getCompressionDebt()`:** the report no longer
  answers `healthy` when it can't read what it reports. Its new state,
  `unknown`, means it couldn't read what decides its state. `error` then says
  what happened, what it means and what to do, for an operator: a line saying
  what happened, then `Cause:`, `Effect:` and `Fix:` lines. `failure`
  says which read failed, `quarantine-ledger` or `report`, and each count it
  couldn't compute is `null` rather than 0. When only the compression
  quarantine ledger can't be read, only `compressionQuarantineCount` is
  `null`, and the state is still given wherever the rest decides it. The
  strategy's diagnostics log the error, on one line, when the report starts
  failing or its failure changes, and a line when it reads again.
  `scripts/audit-topology.ts` prints the error's lines under its summary.
  - **Who needs to act:** whatever branches on the state or reads the counts.
    Treat `unknown` as needing attention, never show a `null` count as 0,
    and show `error` whole, with its line breaks, beside the state. A TypeScript caller that adds or compares the counts gets a type
    error until it handles `null`. Anyone who runs
    `scripts/drain-autobiographical.ts` on a schedule: on a store whose debt
    it can't read, the drain now stops before a tick and exits 1, so the job
    fails where it succeeded.
  - **Unchanged:** the report never throws, and a report that reads
    everything gives its state and every count as before, except
    `topologyRefusals` and a refused crossed merge's `critical`, as described
    under Fixed. `scripts/audit-topology.ts` keeps its exit codes.
- **Hosts that read a failed compression tick's error:** while the store
  can't read the compression quarantine ledger, an attempt that would call
  the model still stops before the call, but now with a
  `CompressionQuarantineUnreadableError`, whose message is the report's words
  for it and whose `cause` is the store's own error, the one it threw before.
  A host that shows the error shows an operator what it means; one that
  inspects the store's error, such as its code, reads it from `cause`.

- **Strategy authors:** `AutobiographicalStrategy`'s protected
  `pruneToolEntries` is removed. Tool blocks are now pruned as each raw
  message is sent, from a decision taken over the whole conversation.
  Override `toolPruning` to change which results are replaced or the input
  cap, or `prunedForSend` to change how a message is pruned; the plan prices
  what the override sends. A subclass that calls `pruneToolEntries`, or
  overrides it with the `override` keyword, stops compiling. A plain
  override still compiles and is never called, so move what it does.

### Added

- `ContextStrategy.detach?()`, optional: the manager calls it when it is done with a strategy, from `setStrategy()` on the strategy it replaces, from `close()`, and from an `open()` whose initialization of the strategy fails. A strategy that doesn't implement it sees nothing new, and a `detach()` that throws is logged without stopping the replacement or the close. `AutobiographicalStrategy`, and with it `KnowledgeStrategy`, implements it (#209).

- `ContextManager.renderAsNewest(ids)`, with the optional
  `ContextStrategy.renderAsNewest?(store, ids)` behind it, which both
  strategies implement: what the next compile sends for messages just
  stored, among the newest of the window. Each comes back cut by the
  per-message cap, as one message where the compile joins a body's shards
  into one, and with every image decision the strategy makes there: its
  count, depth and byte limits, counted newest-first from the oldest of
  these messages to the newest stored. It's for a caller that appends
  messages it has just stored to a compiled request without recompiling,
  such as a turn's mid-turn injections, so that what it appends is what the
  next compile sends. The manager answers `undefined` when its strategy has
  no such hook, and `null` for a message the next compile doesn't send
  among its newest: one the view leaves out, or one it sends elsewhere,
  such as a body too big for the window's recent part. It refuses an id no
  stored message has, and, like a compile, releases compression holds that
  have timed out before it renders. What the next compile decides from its budget isn't
  foreseen: windowed passthrough's re-anchor, or its refusal of a newest
  message bigger than the budget; the memory strategy's refusal of a recent
  window over budget, or the adaptive select's drop of a provisional
  calibration that puts it over budget. Rendering doesn't change what a
  later compile sends.

### Changed

- `toolResultMaxLastN` counts each tool's answered calls over the whole
  conversation, where it counted only the results a compile rendered raw. So
  a raw result with N newer answered calls of its tool, fewer than N of their
  results sent raw and the rest folded into summaries or not sent at all, is
  now replaced, where it rendered whole until enough of them were sent.
  Folding never brings a replaced result back, so a fold no longer changes
  the request before it.
  - A result answers the earliest call with its id, in an earlier message,
    that no result has answered yet, and a further result for an answered
    call goes with that call. Calls are ordered by the message that made
    them, and calls made in one message by where their results are stored,
    which is the order the render sends them in, except where pairing
    repair moves the batch's results: it sends those first, in call order.
    It moves them when a recall pair or pin comes between the calls and
    their results, and moves the part of a batch stored in a later message.
  - A per-tool limit that isn't a number of 0 or more, such as null, sets no
    limit. `main` read a value that isn't a number by arithmetic: a null
    replaced every result of its tool, a string such as "2" all but two, and
    true all but one. A null for every tool, which threw, sets no limit too.
  - The marker's text is unchanged. In a message the cap
    (`maxMessageTokens`) still cuts after the replacement, the cap can cut
    or omit the marker as it would any result.
  - Where the limit replaces a result or `toolUseInputMaxTokens` truncates an
    input, a compile's window is priced as sent. That's lower, except where a
    marker, or a truncated input's summary of itself, is longer than what it
    replaces. At the upgrade, a store's render can change once (its window
    holds more, and a result whose newer results are folded becomes its
    marker), and its prompt cache is written again from the first change on.

### Fixed

- A strategy that `setStrategy()` replaced, or whose manager closed, no longer goes on compressing (#209). `AutobiographicalStrategy` used to finish a compression in flight and write its summary and chunk record into a store and namespace another strategy now owns, and its background drain went on calling the provider. Now its work in flight writes nothing, and the drain starts no further call.
- `AutobiographicalStrategy`'s background drain now stops quietly when the store's branch moved between two of its ticks, as with a direct Chronicle branch switch. Its timer ran the next tick, which refused with "requires reinitialization for the current branch generation".
- A drain that is running when the manager's own `switchBranch()` re-initializes `AutobiographicalStrategy` stops at its timer, and the next message starts the new branch's drain.
- A merge whose sources were parented before or while its call was out, by another instance sharing the store or in this one, now writes nothing, since a summary has one parent. It checked only its own instance's summaries, and only when it started. An instance whose merge finds another instance's merge of its sources takes that merge up, as it does another instance's L1, rather than choosing the run again.

- A strategy that is let go of or initialized again (by `close()`, by a `setStrategy()` that replaces it or sets it again, by an `open()` whose initialization of it fails, or by the manager's own `switchBranch()`) ends the provider calls its work still has out, with membrane's retries of them and the waits between, instead of letting them run to an answer it throws away. `AutobiographicalStrategy` passes each `complete()` call a signal of its own, and aborts it then. A host's `beforeRequest` hook that is running then, or a wait inside the provider client's own retry, as in `@anthropic-ai/sdk` 0.52, finishes first, and nothing more is sent (#241).
- A provider error that reaches a split's part, a merge or a transition summary after its work lost its strategy generation or its branch is discarded at that call, as the call's result would be and as the compression ladder's rungs already discard one. A split no longer abandons on it with a "split-stitch abandoned … provider-error" line, a merge no longer logs it as "Failed to merge summaries", and a transition summary throws the "crossed a branch generation" error a late result throws, with the provider error as its cause (#241).
- A call a host cancels, by combining a signal of its own with the one the strategy passes, takes a withdrawal's path at every site, as `compressionFailureKind()` already classes it: a compression and a merge log no failure for it, and their receipts in the opt-in compression log say withdrawn rather than carrying an error; a split's part counts it as neither a call nor an error; and the speculative drain stops quietly. As before, no rung, streak or pause counts it, and its work stays queued, as a withdrawal's does. The cancellation comes back to the caller as itself. A cancellation is a membrane error of type `abort` or an error named `AbortError`; a timeout, `TimeoutAbortError` included, still counts as the call's failure (#241).

- A store's load now names what it can't read in the merge quarantine, and
  writes the quarantine back without it. An entry with no string `key`, or
  whose `sourceIds` isn't a list, and a stored merge quarantine that isn't a
  list, were left out with no line and erased at the quarantine's next write.
  A record whose ids weren't strings, or were empty strings, was kept and
  then removed by the sweep, counted among its paid-off/orphaned records
  rather than named as damage. Both kinds are now left out at load and named
  in one warning, giving the branch, the state's id and how many entries it
  left out, or that the stored value isn't a list, which is then replaced
  with an empty list. What the load leaves out holds no group out of merges
  and counts toward neither the merge-quarantine alarm nor
  `getCompressionDebt()`, as before. A record whose `sourceIds` is an empty
  list, which `mergeThreshold: 0` stores (#285), still loads and stands.

- `getCompressionDebt()` reads `critical` for a refused crossed merge while
  the group's merge-quarantine record stands. A restart no longer clears it:
  `clearMergeQuarantine()` of the group's key lifts it, and so does the
  record going any other way. `topologyRefusals` now counts those standing
  groups. It counted refusals since the process started, so `critical`
  stayed after a clear until a restart, and a restart dropped it to
  `degraded` while the record stood. A refusal counts only while every
  source of its group is still present and unparented, so a group paid off
  since counts no refusal, and its refusal no longer makes the report
  `critical`, before a sweep removes its record. Until then the record counts as a merge quarantine,
  as every record does.
  - **On upgrade:** an agent whose store already holds a standing refusal,
    which an older version read as `degraded` after a restart, reads
    `critical` from its first report. `clearMergeQuarantine()` of the
    group's key, or the drain's `--clear-merge-quarantine=<key>`, lifts it.
    The report's `mergeQuarantineKeys` lists each key whole.

- No merge groups summaries across a message no chunk owns: a raw pin, a
  message an unpin freed before the chunker reached it, or a head window that
  `resetHeadWindow` left mid-stream. The merge grammar placed only
  chunk-owned messages, so the summaries on either side of such a message
  read as adjacent and merged into one summary that held history from both
  sides of a message rendered between them. Under kv-unified with neither
  `treeifyNonContiguousSummaries` nor `preserveGapBearingSummaries`, every
  compile then threw `CanonicalForestError` ("owns non-contiguous live
  leaves"): in probes, about 30 turns after a raw pin or a head-window reset,
  and after an unpin that came while a compression call was in flight. Every
  listed message now takes a merge position, so runs merge on each side of
  it. The load-time topology audit judges ownership as before, so a store
  holding a summary already minted across such a message loads as it did,
  and keeps that summary. Under kv-unified with neither option, such a
  store's compiles still throw until it treeifies or preserves gap-bearing
  summaries, as #96's recovery did.

- A tool result `toolResultMaxLastN` replaces, and a `tool_use` input
  `toolUseInputMaxTokens` truncates, are now priced as sent, in both
  selections. Both were priced whole in the plan, its layout and the render
  stats, while the request carried the marker or the truncated input. So a
  compile's window held less than its budget allowed, and the adaptive
  selection's calibration compared provider usage against the over-count.
  Where replaced results were a large share of the window, every sample was
  rejected as out of band and the store never calibrated. Where they were a
  smaller share, the store learned a multiplier low by that share, which
  priced everything else low. A result the limit replaces is now replaced
  before the cap (`maxMessageTokens`) cuts its message, so the cap no longer
  spends its budget on that result's text, and the message is priced as it's
  sent, where it was priced at what the cap left of the result.
  - The estimator's calibration starts pricing epoch 4. A store holding a
    result the limit replaces, an input over the input cap, or a result that a
    per-tool limit in a map that isn't a number replaces when read as `main`
    read it, such as null (which replaced every result of its tool), discards
    a multiplier learned under 3, with an `[estimator-calibration]` warning
    and `calibration.reset` in the render stats, and restarts from a
    provisional 1, which the first provider sample the sanity band accepts
    sets outright. Kept, a multiplier learned low against the over-count would
    price every window low once the over-count was gone, and a compile could
    go out over its hard budget by that margin with no refusal. At 1, a
    compile is off by the store's own multiplier until the first accepted
    sample, normally the first compile's. A store holding none of these keeps
    its multiplier.

## 0.17.1 — 2026-10-19

### Fixed

- A compile's provenance no longer reads a stored message to learn where it
  sits. Attribution looks up the sequence of each raw run's first message,
  and since 0.16.0 that lookup was `get(id)`, which deserializes the whole
  message through chronicle to report one field: on a long-lived store with a
  few hundred raw runs per compile, that was about 100 ms of every compile.
  `MessageStoreView` gains an optional `sequenceOf(id)`, which `MessageStore`
  answers from its id index and the listing the compile has just read, and
  merged views pass through; a view without it is still asked through `get`
  (#273).

## 0.17.0 — 2026-10-19

### Added

- The `[plan-vs-actual]` line, logged by every adaptive compile that returns, dry runs and previews included, now carries `messages=<n>` after `solver=`, the messages in the strategy's view of the branch the compile read (after the view filter, auxiliary slots included), and then `compileMs=<n>`, the time in the base `AutobiographicalStrategy.select()` up to the line in whole milliseconds. Under `foldingStrategy: 'kv-unified'` it also carries `solveMs=<n>`, the forest build, solve and latent-demand ranking of the compile's final pick inside it (not the `productionBudgetTokens` shadow pick). A dry run or preview, which skips work a live compile does, adds ` dryRun=true`, so a journal comparison can leave them out. `compileMs` excludes a subclass's own `select()` override and the `ContextManager` work around the call. It includes a `productionBudgetTokens` shadow pick, whose solve `solveMs` leaves out, and after a provisional-calibration retry the refused first attempt. `RenderStats.planVsActual` carries all four as optional `messages`, `compileMs`, `solveMs` and `dryRun`, so a host can read them without parsing logs. Everything before the new fields is unchanged.

- kv-unified solves every forest with a subtree-memoized engine
  (`engine: 'subtree'`, the `auto` default; `engine: 'dag'` asks for the
  packed DAG engine; `auto` runs a solve the subtree engine cannot fit under
  the label ceiling once more on the packed engine). What a summary subtree contributes to a label is a
  set of deltas pruned on the same grid as before, computed once per
  summary and kept in the solve's reuse holder (by summary id, across full
  forest builds) while nothing under it changed: its leaves' weights,
  constraints, zone and receipt entries, its own and its descendants'
  structure and recall costs, and the solve's policy, grid and wall. With ages read in bands, a compile re-solves only the
  subtrees an append, a band crossing, a new summary or a move touched and
  combines the rest, so the solve's cost follows what changed instead of
  the store's size (#45). Without a grid the composition is exact Pareto
  algebra and matches the object engine's nondominated terminal set; on a
  grid it is the same kind of bucketed approximation with the same error
  bound, placed from each subtree's origin, so the retained candidates can
  differ within that bound. `KvUnifiedTimings.subtree` reports the delta
  sets a solve computed and reused.

- `mergeHoldSummaryIds`: operator merge holds. Listed summaries are never offered as merge sources by any scheduler, so while a summary that hasn't merged is held (e.g. awaiting review), no summary above it forms; like quarantined sources, held summaries split the frontier into runs, so later history still merges around them. They count as unmerged summaries: a held L1 toward `maxSpeculativeL1s`, and every held summary toward its level's `mergeThreshold`. The run of same-level summaries just before a held one can't grow past it, so it merges as a run between two summaries does, which can be at two, below `mergeThreshold`. Lifting a hold doesn't undo the merges formed around the held summary: it can then merge only with an unmerged summary of its level beside it, and one with none beside it stays at its level. Holds are deliberate, so they don't change `getCompressionDebt().state`, but they're listed in `mergeHeldIds`. Hosts must pass the option through (connectome-host companion PR).

- `witnessedIdentityReminder` is a separate identity reminder for wholly
  inherited targets: L1 chunks entirely before `witnessedBeforeSequence`,
  and merges whose every source is witnessed. Every other target keeps
  `identityReminder`, including a chunk that spans the pin, each piece the
  split rung folds such a chunk into, and a merge of inherited and lived
  sources. Such a mixed request shows inherited and lived material
  together under the live instruction and reminder, with no label saying
  which is which, so after a rename the new live reminder reaches the
  inherited material in it. The protection is opt-in. With only
  `identityReminder` set, the library appends it, current name included,
  to wholly inherited targets too, so an inherited-history migration
  should set `witnessedIdentityReminder`. The offline drain script passes
  it from the recipe. Unset, requests are unchanged.

### Changed

- Stderr diagnostics about one namespace now name it, as
  ` ns=<namespace>` at the end of their message's first line, after their
  fields, so the lines of several managers in one process, such as
  agent-framework's agents on one store, can be told apart (#239).
  Arguments after a message, such as an error, print after it as before.
  A grep for a line's prefix still matches. A reader that took a line's
  end as its last field, such as `[kv-overlap]`'s `sample=`, now finds
  ` ns=` there.
  - The strategy's lines, `[plan-vs-actual]`, `[kv-overlap]`,
    `[kv-unified]` and `[kv-escalation]` among them, the manager's, and
    the planner's, picker's, fold journal's, mint preimage's and windowed
    strategy's lines that run for one namespace name the manager's,
    `default` when it has none. A strategy no manager has initialized
    names none.
  - A message slot's lines, its cadence retune at open and `[cm-cache]`
    lines among them, and a context log's name the namespace the slot or
    log belongs to, such as an isolated or an auxiliary slot's. The
    shared message slot's, and those of a context log with no namespace,
    name none, as do lines about the store as a whole, such as the fold
    journal's index warnings.
- The JSON diagnostics `config:effective` and
  `compression:quarantine-alert`, each `[debugLogContext]` entry, and each
  entry of the compression log (`CONTEXT_MANAGER_COMPRESSION_LOG`) gain a
  `namespace` field.
- `persistMintRequestPreimage` takes an optional fourth argument, a
  `Diagnostics`, now exported as a type, which its lines go through.
  `AutobiographicalStrategy` has a new protected `diag`, the strategy's
  diagnostics, which a subclass can log through to name its namespace. A
  subclass's own member named `diag` now conflicts with it.

- Cache-marker placement on the adaptive compile, for every strategy but
  `kv-unified`: the first message-level breakpoint now sits at the end of
  the **deep band**, the leading run of recall pairs after the head
  rendered at the deepest level the compile emitted, instead of at the
  last head message. The level is the deepest over the whole middle, so a
  shallower leading run in front of a deeper summary leaves no band, and
  the head marker stays. Nothing that arrives rewrites the band: a new
  max-level summary lands after it, and a merge one level up is the rare
  exception. A deeper summary landing after it ends the band without
  changing a byte of it, and that turn marks the furthest entry the
  previous request marked that is still unchanged: the old band end, or a
  later mark. The solver can also re-cut the band's youngest group to a
  shallower level. Measured on a long-lived resident (2026-10-06), the
  head marker cached 244 tokens of bootstrap messages while 14 complete L3
  pairs (~73k tokens) sat unmarked behind it, and 24 of 51 large rewrites
  in a week re-read exactly the system+tools prefix. The band comes after
  the head, so the first slot's prefix contains the head and is never
  shorter than before. When the first slot moves, with a band before or
  after, the measured-stable-prefix marker goes to the furthest entry the
  previous request marked that is still in the unchanged prefix, unless
  the first slot already marks it, so the turn still reads what that
  request wrote: for example the head when a fold forms the band right
  after it, the band's old end when the group after the band deepens to
  its level or the band goes, or a later marker of the previous request
  when the change comes after it. Otherwise the measured-stable-prefix and
  end markers are unchanged, and the 3-marker first claim still holds.
  Repair stubs right after a head that ends in an unanswered tool call
  don't cost the band, until the call's genuine result is placed there
  instead. When neither a compile nor the one before it has a band,
  placement is byte-identical to before.
  **Trade on membrane's native formatter:** native marks the system block
  only when zero message markers arrive, so the head marker was the one
  marker covering tools+system+head there, and every turn read at least
  that from cache. With the band marker, a turn whose band changes inside
  it reads from cache on native only what an earlier request marked within
  what survived, usually *nothing* (before, it read tools+system+head). On
  the XML formatter membrane marks the system block itself on these
  requests, so a band change still reads tools+system.
  `kv-unified` keeps its 33/66/100 thirds.

- kv-unified reads ages in geometric bands: a strategy built from a recipe
  prices a leaf's fidelity age, continuity recency and stability at the
  lower edge of the band they fall in, 4 bands per doubling (a band is a
  factor of about 1.19 wide), so a leaf's weight changes only when it
  crosses a band edge instead of on every append. Exact ages moved every
  leaf's weight on every compile, which is what kept a solve from reusing
  any score from the compile before (#45). With banding on, continuity
  recency is at its floor from eight half-lives out, and stability is 1 for
  the first half of a half-life after a move and then read at whole
  doublings, whatever the band count. `policy.ageBandSteps: 0` in the
  recipe's `kvUnified` block restores exact ages; the solver-level policy
  treats an absent value as exact, so direct solver callers are unchanged.

- kv-unified latent demand measures the producible merges jointly by
  default: one what-if solve with every candidate present at its
  conservative recall cost, demanding the merges the pool's best cut in the
  frame it shares with the live solve uses, when that cut beats the live
  one by more than `adoptEpsilon`. A compile with a
  merge backlog paid two full solves per candidate (up to 16 candidates,
  the multi-second compiles of #131); it now pays one extra solve, and the
  gain gating a demand is the set's, measured once, instead of per-candidate
  differences at the approximation's noise floor. `latentDemandMode:
  'individual'` in the recipe's `kvUnified` block restores the per-candidate
  ranking; the solver-level `latentDemand.mode` treats an absent value as
  `individual`. A merge in the strategy's merge quarantine is not a
  candidate in either mode (`latentDemand.blocked`): its request would be
  refused at the queue, and a joint cut that used it would hide the merge
  it would otherwise demand.

- The compression-quarantine alarm and `getCompressionQuarantineStatus()` name each quarantined span once. A span can hold one quarantine record per request shape it exhausted, up to three, so the alarm's count of records overstated how many spans were stuck, and its keys didn't say which messages. The status gains `spans`, the longest waiting first: each span's first and last message ids, `closedAgeMs`, its age since its chunk closed (from its messages' timestamps, not its records, so a chunk re-cut into new records still shows how long its messages have stayed raw), `quarantinedAt`, when its earliest record was made, its records, the requests a provider answered for them (the canonical request, its no-tools and tools-less retries, and each fallback after them; a recall variant planned over the context budget, recorded as `admission_rejected` and never sent, isn't counted, and neither is a rung its failures decided, `provider_error:persistent-<class>`, which no provider gave as an answer), and the newest record's last outcome (such as `refusal`, `provider_error:invalid_request` or `provider_error:persistent-server:503`, null when that record holds none). To count each answer, a family's quarantine record now keeps every outcome the family recorded, its canonical stage's and a carrier rejection's among them, however its ladder ended, where it kept one outcome for the whole canonical stage; a record written before this keeps its one, so its canonical stage counts once. The alarm line starts with the number of spans, gives the number of records beside it, and lists each span with those figures. Its two clocks are labelled: "closed 2.3 h ago" is the time since its chunk closed, which can be longer than the time since it was first quarantined, and "refusing since 2026-10-15T10:21Z" is when its earliest record was made. `count` and `keys` are unchanged.

### Fixed

- A `MessageStore` no longer re-materializes its whole message slot at its
  next read after another `MessageStore` on the same store appends to it
  (#251). A sibling's append moved the write version the instances share,
  and every read took that as a reason to reload the slot. Where only
  appends happened since its cache was built, a read now fetches the
  appended records by point lookup and adds them, and the instance's own
  append after a sibling's keeps its cache for that read instead of
  dropping it. A sibling's edit or removal, or a branch switch, still costs
  a reload. On chronicle 0.4.0, a point lookup of any record but the newest
  after a write rebuilds chronicle's per-item cache, so a read after one
  append costs a point lookup, and a read after several still pays that
  rebuild. Like the cache's revalidation before it, this relies on the slot
  being written only through `MessageStore`: a write outside it, beside a
  sibling's edit or removal, can now leave a reader's listing stale, and an
  edit or removal through that listing can reach another record.

- A kv-unified compile no longer fails when a label search exceeds
  `labelCeiling` (#252): the ceiling bounds a search, not the turn.
  Where the live solve exceeds it, on the engine a recipe names or after
  the subtree engine's retry on the packed one, the compile takes the
  minimum-token cut, which the solve's feasibility check computes before
  any search, and demands no merge. An autobiographical strategy's first
  solve that exceeds it, in any pick, warns, naming the ceiling, the
  labels the search stopped at and the engine. A latent-demand search
  that exceeds it measures nothing, and the demand goes on with what the
  searches that fit showed: a conservative what-if's candidate isn't
  demanded, as one with no feasible cut isn't; a certified what-if whose
  re-solve without the certificate is stopped stands at its certified
  gain; an expected-cost solve that's stopped leaves the conservative
  gain to order its request; and a joint forest that's stopped has its
  candidates ranked one at a time. A stopped what-if or joint search
  isn't run again while the inputs that decide its label count hold.
  Where the base solve without the certificate, which a merge that
  passes the gate against the certified base is decided against, exceeds
  it, no merge is demanded that compile, and the joint ranking no longer
  takes that for its own forest's failure. A compile where the ceiling
  stopped something carries `ceiling=` on `[plan-vs-actual]` and in its
  stats (`live`, `joint`, `gate`, `whatIfs:N`), and
  `KvUnifiedStrategy`'s `lastTimings.ceiling` reports it;
  `onCeilingFallback` tells a host of a live fallback.
  `ParetoKvUnifiedPolicySolver` itself still throws
  `SparseLabelCeilingError`. A compile whose searches stay within the
  ceiling is unchanged.

- kv-unified's forest owns a leaf through a summary only where each summary on the leaf's chain lists the one below it, so it owns a leaf at a level only where the renderer's layout renders it there (#234): a summary whose parent doesn't list it is a root, and a chunk whose L1 doesn't list it is ownerless. Where a parent pointer named a summary written again without that branch, every kv-unified engine planned the branch's leaves at that summary, while the rendered layout showed them raw (#253). Such a branch's leaves are now offered no level above the one their listed chain reaches. A pin or lock at a level above it makes the solve refuse, as it refuses any pin at a level a chunk's chain doesn't supply. A parent that stops listing a child inside its span leaves the parent's leaves non-contiguous, which the forest refuses, unless `treeifyNonContiguousSummaries` or `preserveGapBearingSummaries` is set, as the store's own reopen refuses such a store. With `treeifyNonContiguousSummaries` set, kv-unified now builds the forest in full on every compile whose last forest treeified a summary, instead of deriving it from that forest, since a listing change, an edit in place or a removal around a summary treeification cuts could pass a derive unseen; on a large store that is CPU on each such compile.

- The kv-unified solver's packed and object DAG engines report an
  `approximationScoreErrorBound` that covers the cuts their grid prunes
  (#254). A pruned partial cut's error was charged to the representative
  cheapest to stand in for it, which could have more tokens than the cut and
  be pruned at the wall later, taking that error with it, where the cut's own
  continuation would have fit. The bound could then read 0 beside a cut 37%
  worse than the exact solver's. A cut is now charged only to a
  representative with no more tokens than its own, as the subtree engine
  already does. The cut each engine selects is unchanged.

- A kv-unified solve that scores every terminal label exactly no longer dies
  with `RangeError: Maximum call stack size exceeded` below its label ceiling
  when it leaves more terminal labels than a call takes as spread arguments
  (about 125,000 on Node 22 and 24). Such a solve has
  `terminalEvaluation: 'full'`, `storage: 'objects'` or `engine: 'leaf'`, or is
  `ExactKvUnifiedPolicySolver.solve` with `candidateSource: 'labels'`. A solve
  with `storage: 'objects'` also no longer dies when one prune group keeps more
  labels than that. The exact scorer takes its floors in a loop, and the
  object-storage engine's prune appends each group's labels one by one (#255).
  The strategy built from a `kvUnified` recipe adds none of these, and the
  recipe's type declares none of them.

- kv-unified's infeasibility certificate suggests producing the missing levels
  only where producing them would clear every conflict it lists, and otherwise
  reads "Release or reconcile the listed constraints." A lock against a pin at
  another level, for example, no longer tells the operator to produce levels
  (#256).

- A store with a summary whose child covers more messages than a call takes as
  spread arguments (about 125,000 on Node 22 and 24) now opens: the topology
  audit that runs at load threw `RangeError` on it. `planTopologyRepair()` no
  longer throws on such a store either, and compression's recall curve now
  collects its leaves the same way.
  `getCompressionDebt()` reports a store with more summaries, or more pending
  merge groups, than that limit, where the `RangeError` inside it used to come
  back as its empty report: state `healthy`, with no last mint (#258).

- The compression-quarantine alarm no longer announces "ALL CLEAR — quarantine empty, debt paid", or calls its handler with a count of 0, while the quarantine its alarm last sounded on may still hold debt. It did when the quarantine couldn't be read, and when the strategy had moved to another branch whose quarantine was empty. A status whose read failed now has `unreadable: true`, with `count`, `keys` and `spans` empty, and the alarm logs the read's error at most once an interval and stays as it was until a read succeeds. The alarm now speaks of the quarantine the strategy is reading: an episode follows the namespace and branch its alarm last sounded on, stays up while the strategy reads another one whose quarantine is empty, saying so at the alarm's interval with no handler call, and ends with the all-clear when the strategy reads its own quarantine empty.
- A quarantine ledger entry whose record isn't an object with a string `key` and `chunkSourceHash`, whose record carries another entry's key, or whose generation isn't a non-empty string, is left out of the quarantine, and a warning names its key, where it has one, once per load. It no longer holds its chunk back, so a chunk no other entry holds is tried again, and a refusal records it afresh. A record-less entry made the quarantine check before each L1 summary request throw, and made a clear of every record throw. No clear reaches a left-out entry: it stays in the ledger, read past, until a checkpoint rewrites the ledger, which needs 256 events in it. `count`, `keys` and `getCompressionDebt()`'s `compressionQuarantineCount` no longer include it, and an outcome list is read as the outcomes in it. A ledger or legacy snapshot whose value isn't a list is read as holding nothing, as a ledger that isn't a list already was, and the legacy snapshot isn't read beside a ledger like that; a stored null reads as no value. A checkpoint, whatever its key, replaces the entries before it with its list, and one that holds no list replaces them with nothing. A warning names each value or checkpoint that holds no list once per load. No version writes any of these, so they take a ledger edited by hand or damaged.

- Maintenance ticks skip quarantined chunks to reach eligible compression or merges. Each tick visits its initially queued source identities at most once, using current queue entries after rebuilds. The scan yields between quarantine checks so inbound events can run. Attempted work still consumes the tick. A chunk a tick skipped is ordered behind the chunks and merges that haven't failed, as a failed chunk is, so after the rebuild that every inbound message makes, tick builds their requests before it builds the skipped chunk's again. The strategy warns once per skipped source identity on each branch it loads. Quarantine-family matching is unchanged; the retry policy's changes are in the transient-ladder entry.

- Transient provider failures no longer spend the L1 compression ladder or exhaust a request family by their kind. By its kind alone, a failure is evidence about the request only when it is a deterministic rejection (`context_length`, `invalid_request`, `safety`, `unsupported`); any other failure is evidence only by the company it keeps, below. Capacity, transport, credential and unclassified failures used to be recorded as a rung's `provider_error` while the ladder carried on, so an outage could quarantine a viable family. Now such a failure stops the ladder at that rung and keeps what the ladder had learned, and a later tick resumes there.
  - Durable family progress (branch-scoped state `autobio:compression-family-progress`, separate from the quarantine ledger): every deterministic answer a request has given is written and synced before the next rung's call, so neither a restart nor a resumed tick pays again for the canonical or for a rung whose outcome is known. It is one record shared by every strategy on the store and namespace: each read is fresh and each write is a read-merge-write of its own family, so a sibling strategy sees another's progress and no write drops another's families. It is dropped when the chunk mints or its span is covered otherwise (an existing L1 adopted, a sibling's coalesced result, or the dedup guard finding every message already summarized), when the family exhausts into quarantine, and when an operator clears that quarantine. A sweep from the maintenance tick, every 10 minutes at most and independent of the quarantine alarm, also drops progress whose chunk record is compressed, progress whose chunk record is missing when every message of its span is covered by an L1 or one is gone from the store, and progress nothing has advanced for 30 days (with no chunk records at all, only age decides). A ladder never writes back a family whose progress was dropped while it ran (minted, cleared or swept), nor quarantines it: the opt-in compression log says `compression:family-dropped`, and the next attempt pays afresh. In one process only a family's own ladder writes its progress, and a second ladder on the same family, namespace and branch joins the first. A drop before a ladder first sees its family's progress isn't seen: where sibling strategies with different families share a store, one's mint of a span can leave the other's ladder to write progress, or an exhausted record, for a span that's covered. The record's one-shot alert goes out with it, and the record stands until the quarantine alarm's paid-off sweep finds the span's chunk compressed or gone, or an operator clears it. A family that another process has already quarantined under the same key keeps that record: the ladder writes nothing and forgets its progress. Across processes nothing else coordinates. A recorded deterministic answer belongs to its request (its bytes, the model included) and is reused on any route and in any later process, which is what keeps it paid once. After a known route change, an answer that only the old backend would give (an `unsupported` from a missing feature, a stricter `safety` filter, a proxy's size limit read as `invalid_request`) still stands for its family, and the family can exhaust where the new route would have answered its canonical; `clearCompressionRefusalQuarantine()` asks it again from its canonical, with its recorded answers dropped. A family whose ladder is still in progress keeps its answers, and may mint from a lesser rung than the new route would have answered.
  - The plain-prose retry (after an answer whose whole text was a `<thinking>` wrapper) is a rung of the same ladder: the empty answer is recorded against the rung that gave it (the canonical, or its no-tools or tools-less retry), a rejection of the retry is its outcome, and a transient failure resumes at the retry.
  - The degraded text-only retry after a transport rejects a request's reasoning carriers is entered only for a failure classified as a request-attributable rejection (a transient failure that merely mentions thinking interrupts the ladder instead), and the rejection is recorded under its own identity, so a resumed ladder goes straight to the stripped request instead of sending the rejected one again. Merges apply the same classification before their degraded retry.
  - A request-attributable rejection of the canonical (including its no-tools or tools-less retries) skips the recall variants and the canonical hoist. Each variant reuses the rejected request and only expands recall. The rejection goes to source-only-final once, when configured, and otherwise exhausts the family.
  - A failure that is not a rejection says nothing about the request by its kind, but it is evidence by the company it keeps on its own route. A subject's first failure starts a run, and each later one counts against it (an L1 chunk's rung, or a merge) only when some other compression has landed in the same domain since the subject's last failure there: the membrane instance the call went through and the model it named, as this process knows them. Another model's or another route's landings say nothing about this one. A landing is a compression the provider answered and whose result is written (an L1 pushed and its chunk record marked, or a merged summary written); a thin-chunk stub, an adopted L1, a span found covered and a merge entry skipped with no call are none. Failures of any class count. An L1 run is keyed by the chunk's rung, not by the bytes it sent, because every L1 that lands changes a pending chunk's request (its recall frontier grows), so the run goes on across that. The rung is named by the chunk's sources, their ids and their content, and by its label: a source edited in place starts a new run, and a late failure of the old content leaves the new content's run alone. Each content of a chunk has one run, whichever of its request families the ladder sends, and an answer or a decision ends it. The 8th failure in a run, the first and seven more each after a landing, decides the rung like a rejection: the ladder tries source-only-final once, when configured, and otherwise the family is exhausted and quarantined like any other. It stays quarantined until its chunk compresses, the paid-off sweep clears it, an operator does, or its ledger entry is found unusable. So an outage, in which nothing lands, adds at most one failure to each subject's run however long it lasts, and decides a rung only where that failure is a run's eighth, while a subject that keeps failing as other work lands on its route is decided. If each call failed independently 30% of the time, a given eight attempts would all fail 0.007% of the time (0.3⁸); a decision also needs a landing between each pair, so it is rarer still. For operators: a run is this process's evidence, kept in memory, so a restart starts every count again, and a span still failing after a restart holds no merges around it until it fails again. A process that restarts before it collects eight counts keeps retrying a request that fails on its own while other work lands, paced, with no decision. Routing below membrane (a proxy that picks a backend per call) is invisible here. And strategies that fail one subject through different routes in turn start each other's run again, since a failure in another domain starts a new one, so they don't decide it. Split-stitch is one atomic retry unit: a transient failure inside it re-runs the whole rung later, paying again for the pieces it had settled, within its per-attempt call caps. Its window cap (`compressionSplitMaxCallsPer10Min`) is a local throttle, not an answer: a rung starts only when the window has room for a whole attempt. Otherwise its chunk waits, with nothing recorded and nothing counted, while the tick goes on to the work behind it, and the first tick after the window has room takes it up (the strategy schedules no tick of its own). A piece's call that the caller's provider admission defers takes no place in the window. An attempt that alone needs more calls than the window allows still ends the rung, as the per-attempt cap does.
- Compression is paced across ticks after a transient failure, in L1 or a merge, on the membrane and compression model it failed on. No compression call is made there and no further queue item is consumed until both the provider's stated `retryAfterMs` and a local backoff of 5 s doubling to 10 minutes have passed. A chunk a failing tick was trying goes behind the chunks that haven't failed, so they run once the pause ends, and a failing merge goes behind the other queued merges. The order lives in the process and every rebuild applies it, so an inbound message doesn't put a failed chunk back at the head, and a failed chunk gives its turn to a queued merge that hasn't failed since, so a lone failing chunk doesn't keep merges, and the landings they bring, from running. A chunk is put back by its source identity, only while it is still uncompressed; a rebuild during the call re-decides its eligibility, and work that rebuild withdrew stays withdrawn. After a deferral by the caller's provider admission, an abort or a host's withdrawal (`CompressionWithdrawn`), which say nothing, the chunk keeps its place: at the head, or among the failed if it failed before, and a withdrawal pauses nothing. A merge spanning a chunk that was put back after a failure waits for it: a run of summaries before a hole that a pending retry will fill isn't consolidated early as a stranded interior run (a run whose chunk a rebuild re-cut holds nothing). Past the speculative cap (`maxSpeculativeL1s`) such a run waits as below it, since compressing chunks into L1s waits there only while an L1 merge is queued, so the retry still comes, once the count is back under the cap or no L1 merge is left queued.
  - A subject that fails while nothing else lands in its domain has nothing to compare against, so it is counted no further than its first failure and backs off indefinitely. While the lane is paused, `checkReadiness()` names what failed last and its failure class beside the pause, and `getCompressionDebt()` turns `degraded` once the oldest closed chunk has waited over an hour.
  - A stated wait is a non-negative `retryAfterMs` (NaN, or any value that isn't a non-negative number, states none) and is never shortened. One that cannot be held as an instant (Infinity, or past the last instant a Date can hold) is an explicit hold until a restart, a model change, or a release.
  - Any provider answer to one of the lane's calls resets its route's pause, the pause of the membrane instance and model it went through, a merge's answer included (a refusal is an answer), whatever the branch: the pause is the route's. Another route's answer leaves it.
  - The pause is in process and scoped to the membrane instance and to the model the failed call was dispatched with: another model ignores and clears it. A restart-stable provider deadline belongs to the caller's provider admission. Discarded or stale-branch work installs nothing. `checkReadiness()` names a pause only while it binds the configured model.
  - `releaseCompressionPause(model?)` releases the provider's stated wait (agent-framework calls it when an operator releases a provider wait). The lane's own backoff stays, so the lane resumes once that has passed too, and the failure count stays (a release is not an answer from the provider).
  - A refusal by the caller's provider admission (`providerAdmission: 'deferred'`: agent-framework holding a model, no call made) counts no failure and adds no backoff; any genuine backoff already in force is left as it was. The admission stays the authority: its answer is cached until the deadline it gave or for at most 30 s (`COMPRESSION_ADMISSION_RECHECK_MS`), whichever is sooner, and the lane then asks it again. Asking makes no provider call. The cached answer expires within 30 s, and the next otherwise-eligible tick asks the admission again (a genuine backoff, or the maintenance cadence, can postpone that tick), so a condition that clears with no release reaching this instance (a recovered journal, a release made in another process) is observed without one; `releaseCompressionPause` still resumes at once. A deferral never shortens a wait a provider stated after a real call.
  - A strategy that joined another instance's call for the same request (a coalesced wait), and gets back that call's transient failure, takes the wait the provider stated after that call, so it doesn't send the same request inside that wait. None of its own calls failed, so it counts no failure and adds no backoff, and with no stated wait it pauses nothing. A deferral by the caller's provider admission, which made no call, pauses nothing either: the joining strategy's next attempt asks the admission itself.
  - One warning per pause, a `compression:lane-paused` log event, and `checkReadiness()` names the pause while it lasts. A hold by the caller's provider admission warns, and logs `compression:lane-held-by-admission`, once per hold and again when its deadline changes, though the lane asks the admission again every 30 s at most.
- The merge lane routes only request-attributable rejections through its bounded attempt policy. A non-retryable failure that says nothing about the request (an expired key, a spent quota) now pauses the lane instead of spending attempts toward quarantine. Any other failure counts under the same evidence rule as L1's: the 8th failure in a run (the first, and seven more each after a landing in its domain) is a bounded-policy attempt, which pauses nothing (as in L1, the deciding failure is the request's own), so the policy's smaller retry is asked at the next tick. A rejection is recognized by its type whatever value is thrown, and any answer ends the entry's run. A merge whose answer a compression hold placed during the call keeps out is no failure: it stays queued for the release, pausing nothing and counting nothing. A queued merge that is skipped with no call (a source missing or already parented, or a crossed merge refused) is dropped from the queue as before, but it is neither an answer that ends the pause nor a landing. For subclasses: the protected `executeMerge` now resolves `true` when it wrote the merged parent and `false` when it skipped, and an override must resolve `true` for a merge it wrote. The merge entry's persisted server-error streak is gone, so the merge lane no longer counts 12 consecutive server errors in an outage, and a merge's run, like an L1 chunk's, is kept in memory.
- Compression failure logs (`Failed to compress chunk`, `Failed to merge summaries`, the speculative-drain error) print a bounded string instead of the error object, and the L1 and merge `CONTEXT_MANAGER_COMPRESSION_LOG` records bound their `error` field to 2,000 characters. A provider error's `rawRequest` is the whole request that failed, and printing the object wrote it out in full.

- A store closed under the speculative drain no longer ends the host's process. The drain runs each next tick from a timer that no caller awaits, so when the store closed while that tick waited, as a host's stop() closes one, the tick's `Store has been closed` was an uncaught exception, which exits the process under Bun and Node. A tick that comes due on a closed store now doesn't run, and the drain ends quietly, as on a withdrawal. Whatever else a tick throws there, such as an override of `shouldCompressPreflight()` that throws, is logged as a `speculative-drain error`, as the drain's other errors are.

- A quarantined merge no longer freezes the whole summary pyramid. Merge candidate selection always offered the oldest contiguous run; when that exact group was quarantined, `enqueueMerge` silently declined it on every pass and no later group was ever considered (observed: one refused L2 merge left 322 newer L1s unmerged for 16 days, with zero merge calls). While a quarantined merge's group could still be retried as it stands, its sources are now left out of the merge candidates, so they split the frontier like a hole: the summaries on each side merge as usual, a run that ends at the hole can merge at two, as one between two summaries can, and no summary above crosses it. A record holds nothing once its group can't be retried as it stands (a source gone or parented, or the group no longer a valid merge), nor for a topology refusal, and its sources then merge in valid groups. A topology refusal's own group, offered once it is a valid merge again, queues and its record goes. `clearMergeQuarantine` queues a held group again, unless one of its sources is still held or already queued. A group cleared after merges formed around it merges into one summary, which stays below its neighbours' level when nothing beside it was left unmerged. A store whose merging had stopped this way merges its backlog after the upgrade. The merge-quarantine klaxon's line now counts the records that hold their sources.
- Merge eligibility is enforced in one place for every scheduler: `enqueueMerge` refuses any group containing a held source (previously only an exact quarantined set). The adaptive produce path (`enqueueMergeForRange`, which the greedy solvers and kv-unified's latent demand use) also leaves such sources out and takes the longest run beside them; before this it re-requested the exact quarantined group on every pick, so the freeze above still occurred on stores using it. A queued merge holding such a source, as a queue from an older version can, is skipped when it reaches the head, and its other summaries are offered again.
- Stale merge-quarantine records (sources merged or repaired while the store was closed) are swept at load, not only when the alarm fires.
- `getCompressionDebt()` reports `mergeQuarantineKeys` and `mergeHeldIds`.

- With `foldingStrategy: 'kv-unified'`, `reportKvUnifiedAccepted` or
  `reportKvUnifiedFailed` for a submission that is no longer in flight,
  already settled or superseded by a later one, no longer clears the
  in-flight submission's pending compile. The receipt chain already takes
  such a callback as a duplicate that changes nothing, but the strategy
  cleared its pending state whatever the id, so the in-flight submission's
  acceptance kept no cache reference and the next compile's solver weighed
  no cache costs, with nothing logged. By our reading no current host sends
  such a callback while another submission is in flight: agent-framework
  settles each submission in the order its receipts arrive, and fails a
  previous activation's open ones before the next activation compiles.

- With `foldingStrategy: 'kv-unified'`, each cache marker now goes where a
  message ends a unit of the solved layout, and is recorded at that boundary,
  so the cache reference an accepted presentation keeps says where each
  marker sits. The layout renders the head window as one unit, and two kinds
  of marker didn't fit it:
  - **A marker on a head message other than the head window's last** was
    recorded at the head window's end. Two or more of them were recorded at
    that one boundary, so the request carried more markers than the compile
    recorded, and the accepted presentation kept no cache reference: the next
    compile's solver weighed no cache costs. That could happen on every
    compile while the head window held several messages and nothing was yet
    in the middle. A marker now goes in the head window only on its last
    message.
  - **A body whose shards span the head and the recent window,** with nothing
    between them, goes out as one message, and its marker was recorded at the
    head window's end, short of where it sits by the body's shards in the
    recent window. It's now recorded where its last shard ends.
  - A request whose marker count differs from its compile's, which drops the
    reference, is now logged once per strategy (`[kv-unified] … cache markers
    where its compile marked …`), where before nothing said so. A request
    with no markers, as with prompt caching off, isn't logged.

- With `foldingStrategy: 'kv-unified'`, the solver no longer counts as cached
  a prefix whose bytes changed after the request that cached it while its
  messages kept their place in the solved layout. A message changes in place
  when `ContextManager.editMessage` rewrites it; when its image is stripped,
  once newer images reach `maxLiveImages` or leave it no room in
  `maxLiveImageBytes`, or once the conversation from it on runs past
  `imageStripDepthTokens` (all on by default); when its tool result is
  replaced, once newer results of the same tool reach `toolResultMaxLastN`;
  when a late result moves up over the stub pairing repair had put after its
  call; or when a different `maxMessageTokens` cuts it. A recall pair changes
  in place under a different `maxMessageTokens`, `recallEnvelope`,
  `carrierPolicy`, `summaryContextLabel` or `summaryParticipant`. The provider
  serves nothing past such a change, but every cache marker after it was still
  credited, so the solver priced no churn for a rewrite the provider charges.
  An accepted request's cache reference now records, for each marker, a hash
  of the entries up to it as the strategy emitted them. Before each solve, a
  marker whose prefix no longer renders that way is left out of the reference
  the solver weighs, and so is a marker on the head window's end once the head
  window no longer ends at its message. The check renders the presentation the
  reference kept, so a candidate that renders raw a message the reference had
  folded, holding an image or a tool result newer than an earlier raw one, can
  change that earlier one and still be credited. `beforeUser` and `afterUser`
  injections, which `compile` adds after the strategy's selection, are outside
  the record. A reference written before this release has no record, and its
  markers are credited as before until the next request is accepted. Two new
  warnings, each logged at most once per strategy instance, mean the check
  itself has gone wrong: `[kv-unified] the cache check couldn't render recall
  …`, after which the markers past that recall pair aren't credited, and
  `[kv-unified] the cache check rebuilt the prefix through …`, when a compile
  that kept the accepted presentation sent something other than the check
  rebuilt.

- `mergeMessageStoreViews` builds the merged listing once per combination of
  source listings and serves it from a memo while every source returns the
  same array, instead of concatenating and sorting every slot on each
  `getAll`, `getFrom` and `getTail`. A manager with `auxiliaryMessageViews`
  paid that O(n log n) merge on every read of a compile (two for the
  windowed strategy, ten-odd for the autobiographical one), and the strategy's
  listing-keyed memos (post-strip estimates, the chunk index) never hit over
  a merged view because each read returned a new array (#45).
- An `AutobiographicalStrategy` instance set again while its merge's call was
  still out, as by `setStrategy()` with the same instance or by a new manager
  opened with it after `close()`, no longer writes two summaries over the same
  sources. When the earlier call settled, it cleared the mark of the new
  generation's merge, so the next tick started a second merge of the same
  sources while that one was still out. Both wrote, and `compile()` returned
  both summaries. A tick now clears only its own mark, so nothing starts beside
  the new generation's merge (#138).

## 0.16.0 — 2026-10-19

### Breaking

- **TypeScript callers that write to a compile's provenance:** its `layout`
  (`RenderedLayout`, `LayoutUnit`), its `branch` and every other `BranchRef`,
  its `journalMark`, and its `compileId`, `namespace` and `strategy` are
  read-only. Code that assigns to them, changes their arrays, or passes one of
  their arrays where a mutable array is expected stops compiling. Acceptance
  reads and records what they say, and the mark steers its search for an
  earlier acceptance, so such a write before accepting changed what it
  recorded. Copy before changing. Unchanged: the per-message sources in
  `messages` stay writable, and reading these parts compiles as before.

- **Strategy authors:** `AutobiographicalStrategy`'s protected
  `summaryAnswerContentCapped` and `combinedRecallAnswerContent` are removed.
  Since 0.15.0, compiles render the live window's recall answers through
  `renderSummaryAnswer` and `renderCombinedRecallAnswer`, so neither has
  changed what a compile sends. A subclass that calls either, or overrides
  one with the `override` keyword, stops compiling. A plain override still
  compiles and still does nothing, so remove it. A call becomes
  `renderSummaryAnswer(summary, maxTokens).content` or
  `renderCombinedRecallAnswer(summaries, maxTokens).content`. To change what
  a live-window recall answer says, override `liveWindowAnswerProse`, which
  both render methods and the budget's pricing read; overriding only a
  render method changes what is sent but not what is priced. The render
  methods, which return the layout's references with the content, are where
  to change how the cap cuts an answer. The recall pairs in merge and
  compression requests render through `summaryAnswerContent`, as before.
  Unchanged: what compiles render.

- **Host operators:** take `@animalabs/membrane` 0.6.0 or later in your own range with this release. context-manager now requires `^0.6.0`, where it required `^0.5.69`, and it counts a compression attempt's prompt through `ctx.membrane`, the host's own instance, which that range doesn't bind: npm installs context-manager's own 0.6.0 nested beside a host's older membrane without complaint. 0.6.0 is the first release that states Gemini's cached input apart from its fresh input (antra-tess/membrane#109), and it also adds Gemini's tool-use prompt tokens, which Google's own tools such as code execution add to a prompt, to the input count (antra-tess/membrane#125). A host whose own membrane is older passes Gemini's counts raw, with the cached span inside the input count. Below 0.5.81 it passes OpenAI's raw too, and OpenRouter's on routes that report OpenAI's `cached_tokens`. This release counts that span twice there: a compression fallback that fits can be `admission_rejected`, and its chunk can go to quarantine.
  - **Migration:** raise the host's own `@animalabs/membrane` range to `^0.6.0`.
  - **Unchanged:** context-manager's API, its options and what it stores, and how it counts Anthropic's and Bedrock's input, which it already summed with their cache counts.

- **Hosts that write content they didn't build,** such as a channel's
  messages: `addMessage`, `editMessage`, `MessageStore.append` and `edit`,
  `ContextLog.append`, `edit` and `replaceAll`, and `blockAsStored` for its
  one block, now refuse content that doesn't match `ContentBlock` where its
  readers read it, and store nothing of it. Before, such content was stored,
  and a reader written against `ContentBlock` could throw on it from then
  on, except inline media the store couldn't keep, whose write threw. What's
  refused: content that isn't an array; a block that isn't an object, is an
  array, or has no string `type`; a text or thinking block whose `text` or
  `thinking` isn't a string; a `tool_result` whose content is neither a
  string nor an array of such blocks, at any depth; an image, document,
  audio or video block whose `source` isn't an object, such as MCP's form of
  an image or audio, which carries `data` and `mimeType` on the block (a
  write takes it as `source: { type: 'base64', data, mediaType }`, as
  agent-framework converts it); inline media the store can't keep as a blob,
  where its own write threw an error naming neither the block nor the field:
  a document, audio or video block, or an image other than a URL one, in the
  content itself, not inside a `tool_result`, whose `source.data` the
  store's read of base64 can't take, which only data that isn't a string can
  be, or that has no media type, neither a declared `source.mediaType` nor,
  for an image, a png, jpeg, gif or webp signature in its data (data outside
  membrane's string type, such as a `Buffer`, is read for this as the store
  reads it, a copy the store's write then makes again); a generated image
  whose `data` or `mimeType` isn't a string; a `tool_use` whose `input` is
  given, isn't an object and has no JSON form, such as a `bigint`, unless
  the block already carries a string `unparseableInput`, which is kept; and
  a `blob_ref`, which only the store writes. A host that copies messages
  from one store to another copies them as read with blobs resolved, the
  default: a read with `resolveBlobs: false` gives `blob_ref`s. The refusal
  is a `MalformedContentError`. Its message names each place by its path,
  such as `Message refused: content[1] is a string, not a content block.`,
  and its `places` lists them. `malformedContentPlaces(content)` lists the
  same places without throwing, for content as JSON gives it nested no
  deeper than the call stack allows, so a host can check content before it
  writes or queues it, and drop a write this refuses rather than requeue it.
  `addMessage` refuses such a message before anything else happens: no
  compression hold expires or is placed, and the strategy's ingress chunking
  never reads it. A shard of a strategy's chunking that doesn't match is
  refused before any shard is stored, with an error naming the shard, though
  by then expired holds have been released, as at any add; and
  `ContextLog.replaceAll` refuses an entry holding such content before it
  clears the log.

- **Anyone running context-manager on Node 20 or 21, or on Node 22 before 22.12:** context-manager now declares `engines.node` `>=22.12.0`, where it declared `>=20.0.0`, and CI tests at Node 22.12.0 exactly, at 24 and at the newest Node, where it tested the newest 20.x and 24. Node 20 reached end of life on 2026-04-30. npm warns when it installs context-manager on an older Node, and refuses only with `engine-strict` set. Nothing in context-manager's code changes with this; older Node versions are simply no longer tested.
  - **Migration:** run Node 22.12 or later.
  - **Unchanged:** context-manager's API, what it stores, and what it compiles.

### Added

- `[fold-diff]` observability for adaptive compiles: when a compile that
  changed at least one saved level commits, the strategy logs once which
  chunks moved between which levels, grouped into contiguous source-order
  runs, and where its request's entries first differ from those of the last
  request the strategy returned, with the tokens from there to the end, which
  no cached prefix can cover — e.g.
  `[fold-diff] moves=18 (deepened=18 raised=0) divergence@20k suffix=32k runs=1: L0→L1×18[636..656]`.
  A compile that commits no saved-level change prints nothing, whatever else
  changed in its request, and neither does a dry run or a plan refused before
  the commit. The same record is attached to
  `RenderStats.planVsActual.foldDiff`, with at most eight runs and
  `runsTotal` counting them all, and describes only the compile it is
  attached to.
- The runs compare the carried frontier with the new one, both at the levels
  chunks render at under this compile's pins and summaries: a pinned chunk
  counts as raw whatever it carries, and locked chunks are skipped as the
  commit loop skips them. So the runs describe what the commit changes, and a
  pin added or removed, a summary lost or a lock released since the previous
  request changes the request without a run; the divergence shows where. A
  compile that only saves a lower level for a chunk whose summary is gone
  logs a line with no move. A move can leave the request unchanged, when the
  summary it moves to already renders for its siblings and the one it leaves
  still renders for theirs.
- The divergence is measured: it is where this request's entries first
  differ in their bytes from the previous request's, the comparison that
  places the stable-prefix cache marker, which now also runs under
  kv-unified. A pin, an appended message or a message edited in place since
  the previous request shows where it lands; after a branch switch, the
  previous request is the other branch's. Its offsets count the entries'
  tokens only: the system prompt and tools come before them and are neither
  compared nor counted. Nor are the injections `compile()` adds after the
  comparison: one placed before the last user message moves with it, so
  where nothing earlier differs, the request first differs at the injection,
  a message before the divergence the line reports. The strategy's first
  compile after the process starts has nothing to compare with, and its line
  says so.

- `OverBudgetError.clearedBy` names what clears an over-budget refusal at run time besides a larger budget, which clears any of them: `'compression'` while compression work that would shrink the context is running or queued for the drain to take, which a compression hold or the speculative cap can stop (for the adaptive picker, only while its plan still has summaries to produce), `'newer-message'` when the newest message alone is over (windowed passthrough) and a newer one that fits would move past it, and `'smaller-recent-window'` when the raw recent window is what's over and the head fits beside the newest turn as the compile must keep it raw: the newest message (for one split into shards, its newest shard), or, when the newest message's body holds a `tool_result`, that whole body and the call before it, or everything from a compression hold that starts earlier. It doesn't name compression for a chunk that needs a model call while the compression quarantine holds it (tick skips it, though a request of a new shape gets a fresh attempt), for a chunk tick defers until the host declares its tools, for a queued chunk or merge, or the work in flight, none of whose messages the compile can fold (each lies in the raw head or recent window, or a pin keeps it raw; a merge's messages are the leaves of its sources), whose summary would free no room though tick still takes it, for work in flight that a compression hold placed since reaches, whose landing discards what the call returns, for a chunk in flight whose summary has landed before its call ends, which the compile already folds through, or, without a compression model, for a merge or a chunk only a model call settles. With a model, the count walks the queued merges in `tick`'s order, a merge in flight still among them at the head, past one that folds nothing, which `tick` runs before it takes the next once that call lands or drops it, as far as one a compression hold blocks, where `tick` stops. A call that fails, is refused or is withdrawn leaves its merge at the head, so the count can name work behind it that `tick` reaches only after that. A merge counts even when `tick` will drop it as stale without a model call, because a source isn't loaded or is already merged into another summary, or its sources fail the merge's topology check (`tick` then quarantines it), until `tick` reaches it and drops it, while a source in memory covers a message the compile can fold; one with no source in memory names nothing. When there's no compression model or the quarantine can't be read, it doesn't name compression for anything queued behind a chunk only a model call settles: tick throws at such a chunk, and a host's tick loop ends there. Where tick would instead defer that chunk until the host declares its tools and go on, the count stops there too, since reading tool blocks as stored it can't always tell. It's empty when nothing else is known to clear the refusal. A dry run's `PreviewResult.clearedBy` carries the list for a layout that doesn't fit, the plan's own when the plan is over the budget; it names compression only for work queued when the dry run takes the list, not for what its plan's own ops would queue. A host can now tell whether compression work that can make room is under way without reading the message, though whether that work is enough to fit isn't checked. The list's type is exported as `OverBudgetClearedBy`; the messages are unchanged.

### Changed

- A `tool_use` whose `input` isn't an object, as membrane 0.5.87's adapters
  can give it, is now stored with `input: {}`, and `unparseableInput`, where
  membrane keeps arguments whose JSON didn't parse, keeps the value as JSON.
  One with no `input` at all is stored with `{}` and no marker, and a string
  marker the block already carries is kept. A block that shares a raw replay
  form (`rawXml`, `rawItem`) with a mended one gives the form up, as after
  any edit, so a write stores what a read of the same content gives. Before,
  such a block was stored as given. Reads mend it the same way in a store
  written before. They also mend a signed thinking block whose `thinking`
  isn't a string, which keeps its signature with `thinking: ''`, as membrane
  gives a signature-only block; media in MCP's form, with its `data` and
  `mimeType` on the block and no `source`, which reads with them as its
  base64 source, as agent-framework converts MCP's media; and a
  `tool_result` whose content is a lone block or a number, which reads as an
  array of that block, when the read keeps the block, or as the number's
  text.

- A message cut at `maxMessageTokens` now says that content was left out. The first text block past the cap that holds anything, text or an opaque item such as a Responses carrier, becomes one `[content omitted: this message reached its token limit]` block, in the autobiographical and windowed-passthrough strategies alike, where those blocks used to be dropped without a trace, so a message read as ending at the cut. A text block that holds nothing, empty or only whitespace, is left out across the cap as it already was past it, with no marker, where one crossing the cap used to be cut and given a truncation suffix; the cap ends there, as at a cut. A message whose every block is such a text block now carries the omission block alone when the cap leaves one of them out, where its whitespace was cut and given the suffix. Leaving one out no longer makes the summary it belongs to partial in the combined recall answer's layout, unless it gives up an item that a kept reasoning part pairs with: that part then goes out without its raw form, as after a cut, and the summary is listed partial. A summary the cap took something from that held anything, of which only text blocks that hold nothing reached the answer, is no longer listed in the combined recall answer's layout, with `recallEnvelope: 'xml'` or without, where it was listed partial: it shows the resident none of its history. A tool result whose content is a string already carried its own marker past the cap; an empty one now stays as it is, since it loses nothing. In the legacy combined recall answer (`positionedRecallPairs: false`), the marker goes where the first dropped block that held anything was, as in any message; with `recallEnvelope: 'xml'`, which spends the cap summary by summary, it goes once after the last answer when the cap leaves out a summary that holds anything, unless that answer's own cut already wrote it inside its envelope. That answer ends where the cap ended, even where the blocks the cap left out spent none of it, and a summary isn't admitted where the cap reaches it and leaves nothing of it that holds anything. An answer the cap admits no summary to is the omission block alone. A message the cap cuts nothing from, though its estimate passed the cap, comes back as it was and is no longer treated as cut: the xml combined answer lists such a summary as shown whole, where it listed it as partial. In the windowed-passthrough strategy, a message the cap looks at but cuts nothing from is now priced at its full estimate, as it renders, where it was priced at `min(estimate, cap + 50)`. The two differ only when such a message's estimate passes `cap + 50`, as one with a large tool call can, and the window's total then rises by the difference. The combined recall answer is priced as rendered, so a capped one now costs the marker's tokens more. The first compile after upgrading changes the bytes of these messages, and misses the prompt cache from the first of them on: one the cap drops a block that holds anything from, which gains the marker; one with a text block that holds nothing across the cap, or whose blocks all hold nothing, once the cap leaves one of them out; one with an empty string tool result past the cap; one in which the cap leaves out a part of a Responses item that holds nothing while a part it keeps carries the same item, which now keeps its raw form; and a combined recall answer that admits a summary differently, as above. Any other message from which the cap leaves out only text blocks that hold nothing, past the cap, comes out as it did. In the windowed-passthrough strategy, the new price can also move the window's start, which changes the prompt from there on too.

- The markers context-manager writes into a compiled context now say what happened, and the stub for a missing tool result says what the agent can do. The first compile after upgrading renders the new text wherever a marker appears, so a provider's prompt cache misses from the first such marker on, once. In the adaptive selector, a stripped image is priced at its placeholder's length, 14 tokens where it cost 9, so that compile can also fit slightly different entries. The other markers' lengths enter no budget, so a result left out under `toolResultMaxLastN` still counts at its original size. The exception is a message `maxMessageTokens` cuts, whose cut is priced as it renders, its notices included.
  - An image the context doesn't carry reads "[image not shown: this context keeps only some images]", in both strategies and in the compression prompt's image cap. It names no particular limit, since the count, byte and depth limits, the hysteresis watermark and the compression request's byte cap all write it.
  - A tool call whose result isn't in the rendered context gets "[this call's result isn't shown in this context. If you need its output and the tool only reads, call it again; you'll get what it returns now.]".
  - A result replaced under `toolResultMaxLastN` reads "[result of tool '<name>' left out: this context shows only the tool's last result]" for a limit of 1, "… the tool's last N results" for a larger one, or "… this context shows none of its results" for a limit of 0. It said "Result truncated", though the whole result is replaced, and counted later results that were replaced too.
  - A tool result past a message's `maxMessageTokens` reads "[content omitted: this message reached its token limit before this result]", where it blamed the context budget.

- In 0.15.0, under `foldingStrategy: 'kv-stable'` (connectome-host's default) and `'kv-unified'`, with `adaptiveResolution`, a pin or document whose `level`, or without a `level` whose `maxLevel`, is above 0 stopped keeping its messages out of compression; 0.15.0's notes list it under Fixed. Those messages are compressed, since only a summary can supply that level, and the selector holds them at `level`, or no deeper than `maxLevel`, so `markDocument(id, { maxLevel })` lets a document fold, but no deeper than that level. Under kv-unified, a pinned level on a message between the head window and the recent window that no summary supplies yet fails every compile until one does, as 0.15.0's notes say. The comments of `pinRange`, `markDocument`, `PinnableStrategy` and `ProtectedRange` now say so, and that where pins overlap at a message, the bound `ProtectedRange` names holds it, which can compress a message a raw pin covers.

### Fixed

- `acceptRound` refuses a compile whose branch its store doesn't know, live or
  recorded in the manager's namespace, as it already refused one of another
  namespace. Another store's compile in the same namespace used to land as a
  receipt for a branch that store never had, announced to its listeners. A
  compile of a branch deleted before any of its compiles was accepted is
  refused the same way; a deleted branch with readable records still takes
  one.
- `listFoldReceipts` stops where a receipt's link leaves its namespace or
  branch, and its `note` says so, instead of listing the other branch's
  receipts as this one's. An acceptance no longer announces another branch's
  receipt that such a link names.
- `acceptRound` refuses a layout whose members aren't in ascending order,
  whose units' counts aren't positive whole numbers adding up to its members,
  or that doesn't have one id for each member, as a layout changed after
  `compile()` returned it can be, instead of writing
  a record that later fails to rebuild and starts its branch again from a
  baseline. A change that keeps that shape can't be told from the layout
  `compile()` returned, and is recorded as written.
- The fold journal keeps its own copy of each layout and branch it accepts,
  and a compile's `journalMark` and the branch `listFoldReceipts` returns are
  copies. So changing a compile's provenance after accepting it no longer
  changes the layout the journal diffs the next acceptance against, the
  branch it lists receipts under, or where it looks for an earlier
  acceptance.

- A compression attempt's provider input count adds cache writes and cache reads to `inputTokens` for every provider, not only for Anthropic and Bedrock (#182). membrane states those three counts as disjoint wherever it knows the convention, so on the other providers that report cache reads, OpenAI's adapters, OpenRouter and, from membrane 0.6.0, Gemini, the count left out the cached span. A refused or incomplete compression's fallback plan then took a baseline too small, and could send an expanded fallback that doesn't fit the compression budget instead of recording it as `admission_rejected`. A successful attempt's `renderedTokens` under-reported its prompt by the same span.
  - **Host operators:** on those providers, a fallback that doesn't fit is now `admission_rejected` and not sent, as on Anthropic and Bedrock, so a chunk can go to quarantine where before the fallback was sent. `renderedTokens` includes the cached span. A full cache hit, no fresh input beside a positive cache read, now counts as the provider's count of the prompt there too, where before the complete request bound stood in for it. A provider's omitted prompt total beside cache reads counts the same way, since membrane's adapters other than Anthropic's and Bedrock's report an omitted count as zero.
  - Quarantine records written before this release go on holding their chunks, and the upgrade releases none. On OpenAI's adapters or OpenRouter, or on Gemini through membrane 0.6.0, the old count may have planned a held chunk's fallbacks wrongly, so the chunk may compress now. Clearing each of that chunk's records with `clearCompressionRefusalQuarantine(key)`, by the `quarantine_key` each of its `compression:quarantine-alert` events names beside the chunk's `chunk_hash`, gives it a fresh attempt under the corrected count. Called with no key, it clears every chunk's records.

- A store holding content that doesn't match `ContentBlock` where its
  readers read it no longer wedges its agent. Such content is content that
  isn't an array; a block that isn't an object, is an array, or has no
  string `type`; a text block whose `text`, or a thinking block whose
  `thinking`, isn't a string; a `tool_use` whose `input` isn't an object; a
  `tool_result` whose content is neither a string nor an array of such
  blocks, at any depth; an image, document, audio or video block whose
  `source` isn't an object; a generated image whose `data` or `mimeType`
  isn't a string; or a `blob_ref` whose `ref` has no string `hash`, or whose
  `originalType` isn't image, document, audio or video. Readers written
  against `ContentBlock` throw on it. A store holding a block that isn't an
  object, or a `blob_ref` without its `ref` or with any other
  `originalType`, threw on every compile under the passthrough and windowed
  strategies, after a reopen too. Under the autobiographical strategy,
  opening such a store threw, and so did opening one holding a text or
  thinking block without its `text` or `thinking`. Membrane 0.5.87 throws
  while building a request that carries an image block without a `source` at
  the top level, or inside a `tool_result` in xml tool mode. In native tool
  mode, it replaces such an image inside a `tool_result` with a note that
  its media type "undefined" isn't accepted, so the model loses it. Its
  native formatter throws on audio without a `source` at the top level too.
  Reads (`MessageStore`'s messages and `ContextLog`'s entries) now leave
  such content out, or mend it so that it matches, before anything reads it,
  blob resolution included, and log one line per message or context entry
  naming each place, once per `MessageStore` or `ContextLog`. An entry that
  comes to have another's index gets a line of its own unless the same
  places are wrong in it. A `tool_use` is mended as a write now mends it. A
  `tool_result` keeps its block with the blocks of its content that match,
  or with an empty array in place of content that is neither a string, an
  array, a lone block nor a number, so the pair they make survives. A
  message whose content isn't an array, or all of whose blocks are left out,
  reads with empty content. The store keeps the content as written, and
  `editMessage` can replace it. In the message's content, and in each
  `tool_result`'s content within it, a block that shares a raw replay form
  (`rawXml`, `rawItem`) with a block a read changes or leaves out gives that
  form up, as after any edit.

- kv-stable: a pin-at-level at a level its chunk's lineage skips, where a
  summary's parent is more than one level up, now holds the chunk at the next
  level down where it has a summary. It was kept there and rendered raw, and
  the picker reported its level as one it can't realize. A context that holds
  such a pin compiles differently once after the upgrade, which rewrites its
  prompt cache from where the compiled context first changes (#194).
- flat-profile and oldest-first: a chunk's summary at a level is now one that
  lists it, as for kv-stable. Where a summary's parent pointer named a summary
  written again without its branch, they could choose that summary for the
  chunk, raise the summary's own leaves and leave the chunk where it was, and
  choose it again on every step until the solve threw "greedy fold solver
  exceeded internal bound". Raising a summary now moves the leaves whose own
  summary at its level it is, as kv-stable's folds decide: a leaf it lists
  through another lineage keeps its level, where it used to be raised too,
  even to a level where its own lineage has no summary. On a store whose
  summary tree isn't nested this changes their plans, and oldest-first, which
  chooses a summary only for the oldest chunk, can meet its target less often.
  A chunk carried at a level whose summary doesn't list it now starts at the
  next level down where it has one. And a step raises a chunk past a level
  where it has no summary, one its lineage skips or one whose summary doesn't
  list it, through the next summary up that lists it. Past a level its
  lineage skips, it used to ask for a summary at that level, which the
  strategy can't produce for a chunk whose lineage already links past it, and
  stop there, short of its target, on every compile (#194).

- `moves`, in the `[plan-vs-actual]` line, `planVsActual` and a preview's
  result, now counts the chunks whose saved fold level the compile changes,
  which are the levels it commits (#195). A dry run counts the levels it
  would commit, and a preview counts the levels its layout changes, whether
  or not the layout fits. It was the picker's count, of chunks whose solved
  level differs from the level they were planned from, and the two differ in
  two cases. A classic pin renders a locked chunk at another level while the
  commit keeps the locked one, so that chunk counted as a move on every
  compile for as long as the pin stood. A chunk whose saved level's summary
  is gone is planned from the level its summaries still reach, so the
  compile that saves that level didn't count it. A `moves=` histogram loses
  the first and gains the second. `PickerResult.moves` is unchanged.

- A split-stitch compression's `details.usage.discardedAttempts` now carries the cache counts its discarded calls (refused, incomplete or empty) reported, `cacheCreationTokens` and `cacheReadTokens`, beside their input and output counts (#199). It counted only input and output, so on providers that cache, the discarded spend's cached span was missing. The counts appear once some discarded call has reported cache counts, as the stitched usage's appear once some successful leaf has. The `attempted` totals in the split-stitch log events and in the stitched entry's split metadata gain the same two sums over every completed call, once some call has reported them.

- A `beforeUser` injection passed to `compile()` now reaches the agent when
  no compiled message has the participant `user`, in any letter case, as
  when messages are stored under their authors' names: it goes at the end,
  ahead of any `afterUser` injection, which already fell back to the end
  there. Before, it was dropped without a log line or a trace. Its provenance
  source and its tokens in the rendered layout come with it (#220).

- kv-stable: a compile no longer logs `[kv-overlap]` about the shadow
  production pick's plan, which no compile renders. A compile that isn't a dry
  run makes that pick when `productionBudgetTokens` is set below its budget,
  and the pick planned the same way and logged a warning about its own plan.
  So a compile whose own plan rendered no such summary could warn, and one
  whose plan did could warn twice (#222).

- A message `maxMessageTokens` cuts is now priced, in both strategies, at its
  uncapped price plus the store's estimate of what the cut changed, so the
  cut is priced as it renders (#223). It was priced at no more than the cap
  plus 50 tokens. But the cap cuts only text and string tool results, so a
  capped message's images, tool calls and thinking went out whole beyond that
  price. And the cap keeps four characters a token, which the store prices at
  its own rates: a string tool result cut at a 10,000-token cap estimates at
  about 17,400 tokens, and prose at about 13,800. At small caps the price
  falls instead: a message of text alone cut at a cap of 1 estimates at about
  15 tokens, where it was priced at 51. In the autobiographical strategy, a
  message the cap leaves whole is priced as it is with no cap, where it was
  priced at no more than the cap plus 50. In the adaptive selection's middle,
  a body sharded at ingress is priced uncut where the plan keeps it raw,
  since the middle sends its text uncut, where a cap smaller than a shard had
  the plan count it cut, so emission could overrun the plan by what the cut
  left out and refuse. A compile's render
  stats count each message at its new price. A `maxMessageTokens` that isn't
  a positive number, such as NaN, is no cap in the windowed strategy too,
  which cut away a message's text and left the cap's notices in its place.
  - Where `maxMessageTokens` is set, a compile fits fewer raw messages in its
    budget wherever a capped message sends more than the cap plus 50. A
    prose block cut at connectome-host's cap of 10,000 does at calibration
    multipliers above about 0.73, and a string tool result cut there does at
    any the clamp allows. At any cap a message's images, tool calls or
    thinking can take it past.
    The autobiographical strategy then folds or evicts sooner, and can refuse
    with `OverBudgetError` where it sent a window over its budget. The
    windowed strategy re-anchors sooner, and refuses a newest message that
    renders past the budget, where it sent it. At small caps, a capped
    message that keeps little beside its cut text is priced lower, so a
    compile fits more of them.
  - The estimator's calibration starts pricing epoch 3. A multiplier learned
    where capped messages were under-priced made up for that price, so kept,
    it would run high, and a compile it put over the hard budget would stay
    refused. So the first compile discards the multiplier in a store holding
    a message whose estimate the cut's test puts past the cap, or one the old
    price could have limited, with an `[estimator-calibration]` warning and
    `calibration.reset` in the render stats, and the first provider sample
    sets it again. A store with no cap, or nothing near it, keeps its
    multiplier, where its view reports the multiplier it estimates at, as
    `MessageStore`'s does. One that doesn't is read at 0.6, so its store can
    be counted for a message well under the cap.
  - The hierarchical selection, which runs when `adaptiveResolution` is off
    (the default), prices raw messages before the image strip. So a capped
    message whose image the strip replaces is now priced with that image
    whole, as an uncapped message there already is, where it was priced at
    no more than the cap plus 50. Such a window can be refused where its
    rendered size fits the budget.
  - A window this moves misses the prompt cache on its first request after the
    upgrade, and, in a store whose calibration restarts, can miss it again
    once the first provider sample sets the multiplier.

- Past `maxSpeculativeL1s`, compressing chunks into L1s now waits only while
  an L1 merge is queued to bring the count of unmerged L1s back down (#240).
  With none queued, it goes on. Compression used to stop for good, with
  chunks still queued and nothing able to start it again, wherever no such
  merge could come: with the cap below `mergeThreshold - 1`; with unmerged L1s
  that can't merge filling the cap, as after a merge goes to the merge
  quarantine; or with `hierarchical` false, where no merge runs. A host whose
  compression had stopped this way compresses its queued chunks after the
  upgrade, as it would have when they formed.
- The option's documentation said the cap counted queued chunks too and held
  back only the auto-tick. It counts produced, unmerged L1s, and its hold
  applies in `tick` itself, background or manual.

- `compile()` no longer groups every stored message into bodies to attribute
  its raw entries. Provenance now finds each body a raw entry names, through a
  store lookup when it doesn't follow the last body found, and reads the
  stored messages only around it. The rendered layout still walks the
  strategy's view, since it records every message of the view. Sources, their
  completeness and `rawBodies` are unchanged.

- Reads leave out a stored `blob_ref` of a document, audio or video whose
  reference has no string `mediaType`, and log the line naming it, such as
  `content[2].ref.mediaType is undefined, not a string`, as they do one whose
  `originalType` isn't image, document, audio or video. Before, it read back
  as media without a string media type, which the store's write can't keep,
  so a host copying messages as read with blobs resolved couldn't store that
  message. The store's own writes don't make such a reference: it keeps media
  as a blob only at the top of a message's or context entry's content, where
  every write path refuses media it can't give a type. An image's reference
  still reads back with the type its bytes' signature names, whatever its
  `mediaType` holds, and with that `mediaType` when its bytes carry no png,
  jpeg, gif or webp signature.

- kv-stable: on a store whose summary tree isn't nested (where
  `[kv-overlap]` warns), the next compile no longer un-folds a summary around
  a leaf that the summary lists but whose own lineage doesn't run through it,
  or around a leaf of its own folded above it. The validity projection now
  decides both from the tree, for the carried frontier and each
  suffix-adoption candidate as for the ideal cut: a leaf vetoes a summary
  only when it renders below the summary's level and the summary is its own
  lineage there. Before, a plan that held re-laid the window from that
  summary on, on unchanged inputs, and reported a perturbation of 0; a plan
  that adopted the same frontier again reported a fold and a perturbation it
  hadn't made; and suffix adoption could never take such a summary. On such
  a store a plan can now also keep a summary folded where it used to render
  that summary's leaves raw, since the solve's own exemption covered only
  the leaves its folds had met. LariTesserae's #130 named the re-layout.
- kv-stable: a compile no longer leaves a leaf at a level whose own-lineage
  summary doesn't list it, on any store. A level carried from before a
  summary was written again without one of its sources, a lock or a pin
  could point there, and so could a fresh plan's passes on a store whose tree
  isn't nested. The leaf's recall didn't hold it, and where no other recall
  did, the turn was refused with `UncoveredDropError`. The projection now
  lowers such a leaf, and the base lowers a locked or pinned leaf's level the
  same way, so a lock or a pin can now render below the level it holds when
  the summary there doesn't list the leaf. For a pin-at-level
  (`pinAtLevel`, `ProtectedRange.level`), kv-stable now lowers the level the
  same way before it holds the pin's summary there, so a summary it holds for
  the pin lists the pinned chunk, and the chunk is held with that summary's
  other leaves. It used to hold the leaves of the summary that doesn't list
  the chunk, which nothing pins, and leave the pinned chunk unheld, so it
  rendered raw when there was room.
- kv-stable: where two pins-at-level overlap a chunk, it is now held at the
  finer of the levels the two pins hold it at, whichever pin kv-stable reads
  second; a pin whose chunk has no summary at or below its level holds the
  chunk raw. A pin at a level where the chunk's lineage had no summary used
  to set that level for the chunk, replacing a finer pin's level when
  kv-stable read it second, and the chunk rendered raw, with the picker
  reporting a level it can't realize.
- kv-stable: on a store whose summary tree isn't nested, the solve's
  un-fold pass now moves the leaves a summary renders, decided by each
  leaf's own lineage as the projection decides. It used to leave out any
  leaf that some fold in the same compile had met under another lineage,
  and could then settle on a plan above `foldAt`, the same on every
  compile. A fold decides the same way: a listed leaf of another lineage,
  which the fold doesn't move, no longer vetoes it with its pin-max-level or
  its fold-depth cap.
- kv-stable: the solve's un-fold pass now weighs each leaf it moves where the
  projection will put it: one level down, or deeper, past a level where the
  leaf's lineage has no summary and past a summary that a leaf below it
  vetoes, down to the next level whose summary of the leaf's own lineage lists
  it and isn't vetoed, or to raw. It weighed every leaf one level down. Where
  a summary in the leaf's lineage names a parent more than one level up, so
  its lineage has no summary there, it counted the leaf as raw and could
  decline an un-fold that would have brought the plan closer to its target.
  Where a leaf below vetoed the summary there, the plan it took wasn't the one
  the projection rendered, and a compile could end exhausted where a plan fit.
- kv-stable: `[kv-overlap]` now reads the frontier the plan emits. It warns
  for every compile whose plan renders a summary that lists a leaf of another
  lineage, and only then. It used to report the folds the compile made, so a
  plan that kept the carried folds could render the overlap without a
  warning, and a plan that didn't render it could still warn. A lock or a pin
  can still hold a leaf beside a summary of its own lineage that lists it,
  which renders the leaf in both recalls without a warning.
- kv-stable: a locked chunk with a pin-max-level is lowered to the cap at
  plan start, as the cap promises. It used to keep its carried level above
  the cap. A chunk under another range's pin-at-level keeps that level, as
  before, since kv-stable fixes the pin's whole node there.
- kv-stable: an unlocked chunk's level carried far above the summary tree's
  top is now lowered in one compile to a level its summaries render. A plan
  that held it could emit a level with no summary, which renders raw, and
  the next compile then rendered the summary while reporting a perturbation
  of 0.

- A host can withdraw a compression or merge call it doesn't want made, such as one arriving while it holds the store or stops, by throwing `CompressionWithdrawn`, newly exported, or an error extending it, from the membrane it hands the strategy. Every rung of the L1 compression ladder (the tool-prose hoist, the recall fallbacks, source-only and split-stitch parts) and the merge path rethrow it unchanged and record no outcome, so a withdrawal never counts toward a quarantine. Before, each rung recorded it as a `provider_error`, and a ladder whose remaining rungs failed that way quarantined the chunk. `tick` puts a withdrawn chunk back at the head of its queue, unless a rebuild while the call was out decided the queue afresh, and a withdrawn merge stays at the head of its own. An L1 call whose branch moved while it was out discards the withdrawal, as it discards any error. A withdrawal isn't reported on the console as a failure, the opt-in compression log marks its receipt `withdrawn`, and it stops the speculative drain quietly. The strategy recognises it by a brand that subclasses and other copies of this package carry, not by its name.

- In hierarchical mode, two kept summaries that list one summary no longer both render. Two instances on one store can merge the same run, since compression coalesces across instances and merges don't, and the store then holds two summaries over the same sources: each rendered, covering the same messages twice. Opening a store now drops every summary that lists one it isn't the parent of, with the summaries above it, as it drops a summary that names a missing one. A summary's parent is chosen as before, so of two merges of one run, the one all the run's pointers name is kept, and a source only the other listed merges again. When the run's pointers are split between the two, as a crash partway through the later merge's pointer writes leaves them, both are dropped and the run merges again. A summary that two list while its pointers name neither has no parent, so both are dropped and it merges again. The repair is persisted, so a second open changes nothing, and the open's log line names the summaries it dropped this way under "naming one it isn't the parent of".

- `pushSummary` refuses a summary whose `sourceIds` isn't a non-empty list of ids, or, above L1, whose `sourceRange` isn't two message ids. The error names the summary and the value it holds, and nothing is held or stored. Before, such a summary was stored as written, and only a later open dropped or rebuilt it, with nothing to say where it came from; the summary with null `sourceIds` found in a real store (#130) has no known writer. An L1 whose range doesn't run from its first source to its last is now stored with that range, as the open would rebuild it, with a warning that names the summary and the range it held. This package's compressions and merges write readable sources, and an L1's range from its first source to its last, so only a summary built some other way, such as by a subclass calling `pushSummary`, meets the error or the warning.

- The stable-prefix cache marker is placed against the last request the
  strategy returned: a compile refused after it placed its markers no longer
  becomes the request the next compile compares with.

- The image-strip watermark (`imageStripHysteresisRatio`) registers its state slot when the strategy opens with the option on. Before, the slot was never registered, and its first write created it. A store whose slot was created that way keeps its watermark. A watermark write that fails is now logged once per strategy instance, naming the slot and the error, where before it was swallowed. The watermark still holds in memory until the strategy next loads its state (`initialize`), as a restart, a branch switch or fork, or `setStrategy` does.

- An L1 prompt shows pinned history raw only when the request fits `compressionContextBudgetTokens` with the longer of the lines that the no-tools and plain-prose retries add to its instruction, so either retry of an admitted request fits too. The request used to be priced without that line, so a pinned request admitted within a few dozen tokens of the budget could go over it on a retry. The over-budget warning and the `compression:pinned-raw-over-budget` event's `requestTokens` give the price with the line, and the warning says so: "counting the line a retry adds".

- With `witnessedBeforeSequence` set, a quiet stretch before the pin (a chunk of text only, with too little text to summarize, stored as a mechanical stub without a model call) is now stamped `witnessed`, as an L1 summary of the same chunk is. A merge of inherited summaries that included one used to take the live merge instruction, where `getMergeInstruction`, and the retry after a refusal, give a merge of all-witnessed sources the witnessed one; its result, and every merge above it, went unstamped. Such merges now take the witnessed merge instruction. The stamp is written when a stub is made, so summaries already stored keep what they were written with: a merge made after the upgrade over a quiet stretch stored before it still takes the live instruction. Deployments without `witnessedBeforeSequence` are unchanged.

- An L1 compression prompt or a merge prompt no longer joins the agent's own raw turn to the recall answer just before it. The prompt collapsed the two into one message with a `---` separator, and the formatter merges consecutive messages of one role at the wire in any case, so the summarizer read the raw turn as the end of the memory it had just recalled. That happened wherever the agent's raw turn followed a recall pair, directly or past messages with no content, which a request leaves out: in the L1 prompt, at an opened chunk that starts on the agent's turn and at the raw middle; in a merge prompt, at an L2 target or the raw middle. A Context Manager turn, `[CM] The conversation resumes.`, now comes between them. The answer is the memory alone again, so a summary just before such a chunk keeps its refusal-fallback variant, which matches the answer exactly. The one-shot zero-recall surgery (`scripts/one-shot-zero-recall-surgery.ts`), which takes the recall pairs out of a compression request, is unchanged, but it dropped that raw turn along with the answer it was joined to. Given a request built now, it keeps the turn, and the Context Manager's turn before it. A prompt without that adjacency is unchanged.

- Compression's data-URL matcher bounds what comes before a payload, so a string that almost matches no longer throws. In 0.15.0 the media type and its parameters had no bound, and a text holding `data:` and a run of nine million characters with no slash, or one parameter value that long, overflowed V8's regex stack and threw a `RangeError` from the compression request's preparation. Now the type's two names and each parameter name take at most 127 characters, as RFC 6838 bounds them, and there are at most 16 parameters with values of at most 1,024 characters, bounds of the matcher's own. A data URL past them isn't matched, and its payload stays in the prompt, so any compression request holding one can be refused for context length.
- A replaced payload ends where its encoding does, except after a full-width last line. 0.15.0 took any escape inside a payload as part of it, so the text after a payload could be replaced with it: in the review's cases, a path, a URL or a few words. Now a payload wrapped at 60, 64 or 76 characters with escaped line breaks (`\n` and the like), as Ruby's `Base64.encode64`, PEM and MIME wrap it, is matched across them, and an escaped base64 character such as `\/` counts as one character of its line. Any other escape ends the payload, as do an escaped break after a line of another width and any raw line break, so the text after it stays. A payload whose last line is 60, 64 or 76 characters long can't be told from one that goes on, so it takes the base64 characters after its break with it. A payload wrapped at another width, which 0.15.0 replaced along with the text after it, now ends at its first break: with that first line under the 4096 floor nothing is replaced and the payload stays in the prompt, and otherwise only that line is. The floor counts the characters the payload takes in the text, escapes and breaks included.
- The marker names the media type only when the decoded type reads as one, since a `\u` escape can spell any character into it. Otherwise the payload is still replaced, and the marker leaves the type out.
- The split rung weighs each part's share of the summary target by what the part sends, priced as the store prices it: its text, its tool results and tool calls, and its images, with its thinking left out and its serialized media priced as their markers. So a part holding a data URL no longer takes nearly the whole target from its siblings, and a part holding a long tool result or images no longer falls to the 100-token floor. Each image counts at the store's estimate, though a request's inline image cap can replace some with placeholders, and a tool block whose partner is outside the chunk counts, though the request drops it, so such a part is weighed above what it sends.
- An L1 request with raw pins priced the pinned raw, and the whole request, with their serialized media's payloads, against the recall budget and `compressionContextBudgetTokens`. So a pin whose raw carried a data URL, or one beside a chunk that did, could be dropped for recall even when the request as sent fit. Both are now priced as sent, with the media replaced: the pinned raw without its thinking, which the request strips from raw messages, and the request with the signed reasoning its recall answers carry, which it sends. Images are priced at the store's estimate, above what is sent where the request's inline image cap replaces some, and the pinned raw's charge against the recall budget also counts a tool block whose partner the request drops, so the gate errs toward recall.
- A sharded body's size, which decides whether a chunk of it is compressed as reading and is quoted in the reading instruction, for an L1 and for a merge, is now priced as sent too, with serialized media as its markers and thinking left out. Pricing each shard scans its text, and a body's size is read for every chunk of it, so within one strategy context a shard's price is kept until one of its blocks changes. So is the transition summary's head, which kept 8,000 characters of its messages' text with their payloads in it and now keeps their markers in their place; the payloads its markers replace in the text it carries are logged with the transition request, as a compression request logs its own.
- The tool-prose hoists (`compressionToolProseFallback`) are admitted against `compressionContextBudgetTokens` as a recall-curve variant is, where 0.15.0 sent them unpriced: the provider's count of the request each one rewrites (the canonical, or the source-only fallback for its own hoist), plus what the hoist adds, read from both requests with each block priced as its route sends it, plus the output reserve. The whole bound counts a block's raw replay forms (`rawXml`, `rawItem`) beside its fields, and the hoist's edit releases its call's, so a difference of the two whole bounds credited a released `rawXml`, which no route sends, against what the hoist adds. A recall-curve variant's delta is read the same way. A `redacted_thinking` block carrying a reasoning item is priced as that item alone, as both Responses routes send it (on the API route, membrane sends compression requests through its `openai-responses` formatter whatever formatter they name), and every other block by its fields. Two places where a route sends more than that are known, so what a rung adds there is priced low: such a reasoning block on Anthropic, which sends it whole and would meet one only where a compression model moved there from a Responses route replays its earlier answers (whether Anthropic accepts the block at all is unchecked), and a block whose `rawItem` outweighs its fields on the Responses API route, which sends the item, by the item's own overhead (unmeasured). Where that request has no count, or the provider counted only the copy stripped of reasoning that a transport rejection made it go as, the hoist is admitted on its own bound, and so is a recall-curve variant whose canonical went as that copy. A hoist over the budget is recorded as `admission_rejected` in the attempt's outcomes and traces, with its admitted tokens and the budget, and isn't sent. Each argument a hoist moves adds two messages, which the bound prices at 128 tokens each before their bytes, so near the budget a hoist can be skipped where it would have fit.
- 0.15.0's entry says what preparation replaced in a request is logged when the request is sent. It's logged when the request is first sent: the retries an L1 attempt makes from a sent request (the no-tools, tools-less and carrier-stripped ones) log nothing again, and a merge retried after a `tool_use` rejection is built from its sources again on a later tick, so what preparation replaced in it is logged again.
- **Upgrading a store from before 0.15.0:** a merge that serialized media pushed past the provider's context limit before 0.15.0 stays quarantined, since a merge quarantine record is keyed by the merge's sources alone. Records with `lastErrorType: 'context_length'` made before 0.15.0 may be such merges: `getMergeQuarantineStatus()` lists every quarantine record with its `lastErrorType`, and `clearMergeQuarantine(key)` clears one, after which the merge is retried with its serialized media replaced where the matcher reads it. A merge whose media this release leaves in the prompt, a data URL past the bounds or a payload wrapped at another width, can be refused on context length and quarantined again; another compression request holding such media can be refused the same way. A compression request whose payload this release ends or replaces differently from 0.15.0 changes its bytes, so it misses the prompt cache once after the upgrade. So does an L1 or merge of a sharded body whose size, quoted in its reading instruction, the new pricing changes, a split part, whose target, quoted in its instruction, now follows what the part sends rather than its text's length, a request whose pinned raw the pins gate now admits differently, and a transition summary request whose head held serialized media, which its markers now replace.

- In the adaptive selection's middle, a run of a sharded body's raw shards,
  which goes out joined into one text block, is now counted as the shards it
  joins, each by the store's estimate of it, as the plan already counted them
  and as the head and recent windows already did. It was counted as the
  joined block, which the store's default estimator prices at the rate its
  first 2,000 characters set, so where the shards' densities differed, the
  middle's count left the plan's. A run whose first 2,000 characters were
  denser than the rest of it was counted over the plan, so a compile whose
  plan fit could refuse with `OverBudgetError` ("Emission overran the plan"),
  and refused again on every compile until the budget or the store changed:
  with an 80,000-character body that opens with 12,000 characters of JSON raw
  in the middle, a compile planned at 28,670 tokens was counted at 34,786. A
  run whose first characters were the lighter was counted under the plan: the
  same characters the other way round, planned at 28,670, were counted at
  27,590. A compile that went out before sends the same bytes; one refused
  this way now goes out.
  - The render stats, which the calibration sample compares with provider
    usage, count such a run at its new price. A store whose recent samples
    had such a body raw in the middle learned its multiplier against the old
    count, and over its next samples the multiplier moves to where the plan's
    own prices put it, as it already did whenever such a body left the
    middle. Until then, a multiplier learned against a count over the plan's
    runs low: when one such body is the whole window, the plan prices that
    store's requests up to about a fifth under what they cost, and a compile
    refused at a budget between the plan and the old count can now go out
    costing up to about a quarter more than its budget. One learned against a
    count under the plan's runs high, so the plan folds more than it needs to,
    as it did before. No calibration epoch starts, since no plan price
    changes: the first compile after the upgrade plans as the last one before
    it did.

- With `compressionToolProseFallback` set, the compression quarantine holds a
  quarantined chunk by its family and by the per-chunk shape cap, as it does
  with the rung off. The gate compared a hash of the rung's options in
  each stored record with a hash of the current ones, and the store gives
  those options back with their keys in another order, so no stored record
  was ever in the current request regime, and only an exact key match held
  the chunk. Where the provider had counted the chunk's request, the key
  never matched either, and every pass that reached the chunk called the
  model for it again, without recording a new exhaustion. Each new shape of
  the request, such as one at a moved recall frontier, was attempted with no
  cap. The options are now compared whatever the order of their keys. With
  the rung on, the cap now holds a chunk after three refused shapes until the
  quarantine is cleared, a switch of compression model included, as with the
  rung off.

## 0.15.0 — 2026-10-16

### Added

- `compile()` returns `provenance` beside the messages. It holds a `compileId`, the
  namespace and branch the compile read (`{id, name, created}`), and one entry per
  compiled message naming what it carries: raw stored bodies (each marked
  `complete`, or listing what is `missing`: content or shards), the
  summaries it renders, a context injection, or other derived content. It also
  holds an immutable rendered layout for strategies that report one. Every
  compile builds it, whether or not the host accepts rounds, at a cost that
  grows with the history the compile reads. The sources
  of a split message repeat on every part. A raw body is judged as stored: its
  id is shard 0's (the id `addMessage` returned), and a shard the view filter
  hid from the strategy counts as missing. A composite that merged a body's
  shards is complete when it carries their text in order and their media
  unaltered, and a tool result that pairing repair moved next to its tool_use
  still counts as carried there. A body is one ingestion: the same text
  ingested twice is two bodies, though a group id (a hash of the content)
  names both. `rawBodies` maps each raw body's head to its stored messages as
  the compile read them (head first, then every shard of that ingestion,
  including any the view filter hid), auxiliary-store messages included.
- Strategies can report their rendered layout. A strategy declares `renderedForms`
  and names the summaries behind derived entries in `ContextEntry.summaries`, with
  `describeRenderedSummaries(ids)` giving each summary's level, covered messages and
  method. `takeSelectionCause()` can explain the last committed selection.
  Passthrough, windowed passthrough and autobiographical (with its subclasses)
  report layouts, and autobiographical marks a summary whose rendered text a cap
  cut as `partial`.
- Fold receipts: `acceptRound({ provenance, usage, presentation })` accepts a
  compile whose provider round succeeded. It compares the layout with the last
  layout accepted on the compile's own branch in its namespace, by any manager
  of that namespace on the store, even when another branch has since been
  selected, over messages present in both. When any message changed form
  (raw, partial raw, summary, a different summary, omitted), it appends a
  receipt naming each changed run's boundaries, forms, summaries and estimated
  tokens. It writes a baseline when the branch has no record, or when its
  newest record can't be read (another format, or a chain that doesn't
  rebuild), which is reported once. Arrivals are not folds.
  - Each acceptance, an unchanged layout included, commits the branch's new
    layout and its receipt as one Chronicle typed record, alongside a
    once-minted store-id record. Typed records are enumerable from any branch
    and survive branch deletion, though each takes the next sequence of the
    branch selected when it is written. The store syncs before the record is
    appended, so the state it names is durable first, and again after, so an
    acceptance is durable before `acceptRound` returns or announces it, or a
    query lists it. Each sync fsyncs the log and the store's metadata, even
    with nothing pending, so every accepted round pays two. A compile is
    accepted once: a retry writes nothing and returns what its first
    acceptance returned (its receipt, or null), whether that acceptance
    reported success or an uncertain failure, ran in another manager on the
    store, or ran before a reopen. The one exception is Chronicle's own: if
    the store's last record rots, open drops it, so a retry writes the
    acceptance again, and the lost record's id goes to the next record. A compile is accepted on
    the manager that compiled it: one of another namespace is refused with
    an error.
  - A layout persists as its members (message sequences, gap-coded, about
    1.3 bytes each) and its units (forms with counts), so a message missing
    from either view is never counted inside a range. An acceptance writes a
    delta on the branch's previous record, holding the members that changed
    and the units from the first that changed to the last, or a snapshot of
    the whole layout once the records since the last snapshot would outweigh
    it, each counted whole, receipt included. So snapshots are amortized
    against the deltas between them, and on average the bytes stored per
    acceptance stay bounded while the deltas do, as when messages arrive
    and a fold changes one stretch of the view. Changes far apart re-send the
    units between them, so a change at each end of a long view re-sends all
    of it. Each snapshot holds the whole view's members, and rebuilding a
    layout reads at most about two snapshots' worth.
  - A use reads the records it needs rather than every record. An
    acceptance reads its branch's newest record and the chain that rebuilds
    its layout. A branch is found by reading back from the store's newest
    record, and every branch met on the way is noted, so the records present
    when the store opened are read at most once, by whichever lookups need
    them; a branch with no record yet, or a deleted branch looked up by
    name, may take that whole read. A compile carries where the journal
    stood (`provenance.journalMark`, a record known durable), so finding an
    earlier acceptance of the same compile reads only the records after it.
    Each record names its branch's previous receipt, so a branch's receipts
    are walked back reading only receipts. Every manager on one store
    object shares what has been read; the first use after the store opens
    lists the records' ids and, when there are any, syncs once, making every
    record present durable.
  - Layouts persist base token estimates, taken before the store's
    calibration, so identical content costs the same in every compile. A
    receipt's estimated token counts apply the calibration its compile
    captured to both sides, and count each summary once per side, in the
    first changed run that names it.
  - `presentation` (`verbatim`, `altered` or `unknown`) records how the
    confirming round carried the compile, as its producer reported.
  - Usage is the confirming round's own, with unreported fields `unknown`.
  - Query with `listFoldReceipts({ afterId, since, limit, branch })`:
    newest first, or with `afterId` (a receipt id) oldest first from just
    after it, so a reader pages forward from the last receipt it got, with
    `more` saying whether there is more, and `afterId: '0'` pages a branch's
    whole record from its start; `since` is an ISO 8601 date, or a date
    and time with its offset (a bare number, or a time without an offset,
    is refused rather than guessed at). `branch` is a name, or a branch as
    receipts name it (`{ id, created }`), which reaches a deleted branch
    even when a live one has taken its name. A query returns its manager's
    namespace's receipts. A history that can't be read whole says so in
    `note`. Label receipts with `setReceiptSource`.
  - Subscribe with `onFoldReceipt`. A listener hears each receipt its
    manager's `acceptRound` returns, and, at that manager's next acceptance
    on a branch, the branch's newest receipt if the manager hasn't announced
    it: one whose write reported a failure, one another manager wrote, or one
    from before a reopen. So it can hear a receipt again, and needn't hear
    every receipt: key on the receipt's id and `compileId` (a receipt lost to
    Chronicle's rot exception can have its id go to a later receipt), and
    read `listFoldReceipts` for the whole record.
  - `getStoreId`, `currentBranchRef` and `describeRenderedForms` support hosts
    that export or explain them.

- A sharded `addMessage` records `shardCount`, its group's size, on every
  shard, and writes the shards in index order, so the id it returns is shard
  0's. Compile provenance counts a group that declared its size as complete
  only when every declared shard is stored and carried. A write that fails
  partway removes the shards it wrote from the store, so a retry writes one
  body. A group left short anyway (a crash mid-write, or a failed write whose
  shards couldn't be removed) is missing `shards`, before or after a reopen,
  even though its members can't be edited. For a group written before sizes
  were declared, `complete` keeps a weaker meaning: every member stored for it
  was carried. That does not prove the group was ever written whole. A
  chunking decision whose indices aren't exactly 0..n-1 is refused before
  anything is written.

### Changed

- The kv-unified hysteresis certificate is on by default for a strategy built
  from a recipe: a `kvUnified` block without `hysteresisCertificate` now takes
  the certified exit, and `hysteresisCertificate: false` restores the full
  solver on every compile. The certificate only skips the full solve when it
  proves the carried layout is what the `adoptEpsilon` rule selects, and
  declines to the full solver on a turn it cannot prove (changed ownership,
  pins or locks, cache churn, a forced budget transition, or a cap), so
  eligibility, adoption and fallback are unchanged; a certified result proves
  the hysteresis policy, not identity with the bucketed solver's pick. The
  solver-level `ParetoSolveOptions` flag keeps its absent-means-off reading.

- A listener added with `onMessage` that throws no longer fails the write
  that emitted its event: the error is logged, the write stands, and the
  other listeners are still told. Before, the write threw after it had
  landed, so a caller that retried wrote it twice, and a sharded
  `addMessage` stopped partway through its body. The log line names the
  message the listener missed. Each `onMessage` call now registers its own
  listener and returns its own unsubscribe, so a function registered twice
  hears each event twice; before, the second registration was ignored, and
  either unsubscribe removed both.

- context-manager builds and typechecks with TypeScript 7 (`^7.0.2`, a devDependency). Built from the same source, the published `.js` is byte-identical to TypeScript 5.9's output; a few `.d.ts` files differ only in the quote style of string-literal types, and source maps differ in their `mappings`. A build now needs TypeScript 7's native compiler for the platform: one of its optional `@typescript/typescript-<os>-<cpu>` packages, which npm installs where TypeScript publishes one. So neither a checkout nor a git dependency's `prepare` builds on a platform with none, and a checkout installed without optional dependencies (`npm ci --omit=optional`) fails in its `prepare` build. A git dependency still builds under an outer `--omit=optional`, since npm installs its dependencies with optional ones included before its `prepare` runs. A build also needs Node 20.10 or later on the 20 line, since Node 20.0 to 20.9 refuses 7's launcher (`ERR_UNKNOWN_FILE_EXTENSION`). Installing the published package is unaffected.

### Fixed

- Compression prompts replace serialized `data:<mime>;base64,…` URLs whose payload has at least 4096 characters with a marker naming the media type and the payload's length. Imported tool output can carry a whole image as text, which the image-byte cap can't see and which is priced as prose: a 1 MiB image is about 1.4 million base64 characters. Text blocks, tool results (string or block array) and a tool call's input (its strings, or the text of arguments that didn't parse) are covered. MIME parameters before `;base64`, JSON escapes (escaped slashes however many times the text was serialized, `\u` escapes in the type and in parameter values, and escapes inside the payload such as wrapped lines) and any letter case are matched. Bare base64 isn't, nor is a data URL with a parameter value holding a quote, a backslash other than a `\u` escape, or (unquoted) a colon. Chronicle content is never changed.
- Every compression request is prepared the same way before its admission, hash and dispatch: canonical and source-only L1 requests, recall-curve fallbacks, split parts, the tool-prose rewrite and the no-tools retries, merges and transition summaries. A request gets its own message wrappers and copies of what preparation changes, so preparing one never edits a stored message or another request, and preparing a prepared request changes nothing. Recall-curve fallbacks are built from the unprepared answers and prepared on their own, so a parent answer carrying a data URL keeps its fallback, and the children's answers are prepared too.
- A block that preparation edits gives up its replay form (`rawXml`, `rawItem`), and so do the blocks in its message that share one with it and a reasoning item paired with it, so the old payload can't be replayed in place of the marker. Other blocks keep their identities and replay forms.
- The compression image cap counts every inline image block a prompt can carry: a base64 source, a `data:` URL source, and a `data` field beside `mimeType`, as MCP image blocks in tool results and generated images have. Generated images are now capped too. The live window's image strip is unchanged.
- What preparation replaced in a request is logged when the request is sent, naming it: one line counts the data URLs replaced, and the image cap's line states its inline image budget and what it kept, in MiB.

- The canonical L1 compression prompt shows a message a pin keeps raw as raw, as the live view does, where the pins fit its budgets (next item); it used to recall the summary covering it. A frontier summary that covers such a message is descended rather than recalled: its children take its place, so only the branch holding the pin opens, sibling branches stay recall pairs, and the raw a pin adds is its own L1 chunk. An opened chunk renders raw wherever it lies before the chunk being compressed, including before the head window. The head window always comes first; after it, recall pairs and raw messages go in source order, so the summarizer doesn't read old turns as coming after later memories. Empty-content frontier summaries above L1 are descended the same way, and an empty L1 that holds no pin stays covered, as before. Only opened chunks lose coverage: a merged L1 that its parent doesn't list stays covered, as before, unless a pin opens it. Only pins before the chunk being compressed count, so a summary after it is recalled as before. Merge recall, L3+ merge inputs and transition summaries do not consult pins, and the source-only L1 shows no history for them to change.
- An L1 prompt shows pinned history raw only when it fits. The raw that pins add is spent from `compressionRecallBudgetTokens` first, and recall pairs get the rest, oldest dropped first as before. The request with it must also fit `compressionContextBudgetTokens`, priced as the message store prices the messages it would send, with the system prompt, tools and output reserve. When either fails, that compression lays history out as it would without pins: it recalls the summaries the pins override, and pinned history before the head window that no summary covers is left out, as before. A warning and a `compression:pinned-raw-over-budget` log event name the pins, the sizes and the limit. Waiting instead would stall every later L1, since the pinned history precedes each of them. The live view still shows the pins raw, and a canonical request without pins is still always attempted. A compression's warnings, this one and those for head ownership and the recall cap, are logged once it goes ahead, after the deferral for missing tool definitions, the quarantine skip and in-flight coalescing.
- A pin resolves once, for compression, chunking and every selector (the strategy's `resolvedPinBounds`). Level bounds are read only under `foldingStrategy: 'kv-stable'` and `'kv-unified'` with `adaptiveResolution`, with kv-stable's precedence: where pins overlap at a message, a bound takes a classic pin's place, `level` takes `maxLevel`'s, and the lowest of each kind wins; a level or cap of 0 is raw. Under every other selector a pinned message is raw, as `pinAtLevel` documents, so the flat-profile and oldest-first folders no longer fold a message pinned with a level. Picker chunks carry one reading: a raw pin, a level or cap of 0 included, is `pinned`, so kv-unified no longer asks for an L1 of a chunk pinned at level 0, and `pinLevel` and `pinMaxLevel` are set only above 0. kv-unified's constraint source for such a chunk is now `raw-pin` (it was `classic-pin`). Under kv-unified, a `level` and a `maxLevel` that overlap no longer conflict: the `level` applies, as under kv-stable. Under kv-stable and kv-unified, a message pinned at a level or cap above 0 before it was compressed is now compressed, since only a summary can supply its level; before, the chunker skipped every pinned message, so no summary ever covered it. Under kv-unified, a pinned level on a message between the head window and the recent window that no summary supplies yet is a constraint conflict, and every compile fails until one does, as before. A message pinned that way before this change, whose neighbours have since been compressed and merged, gets an L1 of its own that nothing merges, so kv-stable renders it at L1, while kv-unified's compiles keep failing, as before.

- A store holding a summary whose `sourceIds` is null no longer throws on every compile under adaptive resolution. Opening a store now repairs summaries whose text, sources or range readers can't use: empty text, sources that aren't a list of ids (null, a string, an empty list, or a list holding something other than ids), or a range that isn't two ids. An L1 with unreadable sources takes them from the compressed chunk record that names it, as that record now names them, or else from another copy of itself, and its range is always its sources' ends; a summary above L1 takes sources and range together from another copy. Copies of one id keep the text of a non-empty copy, preferring one whose pointer names a summary above it that lists it. A summary's parent is the first pointer on any of its copies, `parentId` before `mergedInto`, that names a kept summary listing it among its sources; without one, it is the kept summary one level up that lists it, when exactly one does. `mergedInto` is set to that parent, and so is a `parentId` naming anything else. A summary that can't be recovered is dropped, and so is every summary above it that names a summary no longer in the store, including one an earlier version dropped: on upgrade, a store where an earlier version dropped an empty summary loses the summaries above it from its active summaries once, and their surviving sources merge again. A summary that names one at its own level or above is dropped too, since no merge writes one, and two such summaries can cover each other's messages. A parent pointer that names no such parent is cleared, and a null one counts as none. Chunk records whose L1 is gone are reopened, and queued merges naming a missing summary are removed. The repair is persisted, so a second open changes nothing, also when the store is opened with `auditOnly`; its log line names the summaries dropped, for each reason, those rebuilt, those given a parent and those whose parent pointers it cleared. When the live lookup finds an L1 that another instance wrote after this one loaded, this instance reloads the store's summaries, repaired as an open repairs them, so it holds the L1 with the summaries above it. The open's topology audit doesn't run on that reload, as it didn't when the lookup adopted the L1 alone. Adopting the L1 alone left its parent pointer naming a summary this instance didn't hold, which kv-unified's canonical forest refused on every compile (#176). A message whose saved fold level names a summary that is gone is planned from the deepest summary still over it at or below that level, so the solvers fold it to its surviving L1 instead of rendering it raw. The next compile that commits saves the level it presented, except for a locked message, which keeps its saved level. Where the budget can't hold the summaries still over such messages, a compile is refused as over budget, as for any store whose summaries outgrow its budget. Under kv-unified, a range pinned at a level that only a dropped summary supplied is refused as infeasible instead, whatever the budget; releasing the pin, or pinning the range at a level its surviving summaries supply, lets it compile.

## 0.14.1 — 2026-10-15

### Fixed

- A calibration record without a pricing stamp is no longer counted as epoch 1 and re-stamped on load (#179). 0.11.0 to 0.13.0 wrote such records, and so did every release before 0.11.0, whose pricing `CALIBRATION_EPOCH_REPRICES` doesn't model; nothing in the record tells them apart. Five production stores upgraded from pre-0.11 runtimes to 0.14.0 kept the multiplier they had learned under the flat signed-thinking price, four at the 1.8 ceiling and one at 1.45. One refused every compile with `OverBudgetError`, and the others ran folded, the worst to about 45% of the window it could hold. An unstamped multiplier is now **provisional**:
  - It is discarded at load, as before, when the store holds content the epochs since 1 repriced, and now also when it sits at a clamp edge (1.8 or 0.6): a residual pinned there corrected per-class rates that were off by more than the clamp allows, and says nothing about this release's. Otherwise it is kept, with one `console.warn`, and the record is left as it is: the stamp is written by the first sample, not the load.
  - A provisional multiplier above 1 that puts a compile over budget is dropped to 1 and the select runs again, so the first compile resolves instead of wedging, unless it is over budget at 1 as well. The drop is logged, persisted as `calibration.reset`, and shown in render stats. A provisional multiplier at or below 1 is never raised.
  - The first sample the sanity band accepts replaces a provisional multiplier outright (and writes the stamp); the learner's EMA steps only from there. The 1 any discard restarts from is provisional too, so one applied sample sets it rather than about ten, each repricing every message; it is persisted as provisional, so a restart before that sample keeps it a guess.
  - `RenderStats.calibration.provisional` is `true` meanwhile. `CalibrationReset.fromEpoch` is `null` for a record without a stamp (it is now typed `number | null`). A dry select or preview decides and falls back as a real compile would, at the picker's refusal too (which a dry run otherwise only reports as `fits: false`), so a budget preview says what the real compile will do; it writes no record and emits no calibration log.
  - **Operators:** this covers a record that is still unstamped. A store that already opened on 0.14.0 and ran a committing compile had its multiplier re-stamped as epoch 2, which is honoured as learned, as before; such a store keeps the folded window or the wedge and still needs the one-time reset in 0.14.0's notes.

- A dry compile that is the first compile after a message is removed no
  longer leaves later compiles reading message positions from before the
  removal. Those stale positions could make every later compile, dry or
  committing, throw `UncoveredDropError`, as they did with the middle one of
  three messages removed, until something rebuilt the order, such as setting
  the strategy again. The dry run had put the strategy's store order back
  without the listing it was built from. A regression in 0.14.0.

## 0.14.0 — 2026-10-13

### Added

- `blockAsStored(block)` gives a content block as the message store hands it back once stored: what `getMessage`, `getAllMessages` and `getMessageWindow` return for it with blobs resolved, live and after reopening. It needs no store and does no I/O, so a host can hash a body as the store will keep it before writing it, through a canonical serializer: the store's serialization (undefined fields dropped, key order, NaN and Infinity to null, -0 to 0, strings written as UTF-8) is outside it. Inline media comes back as its source alone, its base64 rewritten from the decoded bytes and an image relabeled by its bytes' signature (png, jpeg, gif, webp); a URL image and every other block come back as given. The store's own write and read are built from the same helpers, so the two can't disagree. It throws for a block the store refuses (inline media whose data the store can't read as base64, or without a media type: for an image, none declared and no recognized signature in its bytes) and for a `blob_ref`, which only the store can resolve. It covers one block's round trip: a strategy's ingress chunking can store one delivered message as several, which it doesn't predict. An image's stored form depends on the release's signature set, so a change to that set changes stored forms.
- `BlobManager.hasStorableMedia` and `BlobManager.estimateMediaSize` follow the store's own rule for which blocks become blobs: an image whose source isn't a URL, not only a base64 one.

- `imageStripHysteresisRatio` (opt-in, default off): when a live-image limit binds (`maxLiveImages`, `imageStripDepthTokens`, `maxLiveImageBytes`), trim to ratio × each limit and persist a watermark (a message sequence) below which images stay stripped. The stripped set then changes once per trim instead of once per new image. Each change rewrites the message it touches and invalidates the prompt cache from there on, which on a large window is a full-price rewrite per image. Rendering and budgeting (`postStripEstimates`) both honour the watermark, so they stay consistent; it survives reopen.

### Changed

- `concatBodyGroups` reads its input in store order, where a body's shard indices rise: a shard whose index doesn't rise starts another body. It no longer sorts a run of one group id by `shardIndex`, which is what interleaved two copies of one document. Pass shards in the order the store returns them.
- A host that groups stored messages into bodies by `bodyGroupId` alone should read them through `bodyBounds` or `continuesBody`, so a reposted document is two bodies there too.
- A listener added with `onMessage` must not add a message synchronously: it can run while a sharded add is still storing its remaining shards, and a message added there would split the body.

- Compression requests whose recall ladder is capped by
  `compressionRecallBudgetTokens` now carry one cache marker, at the end of
  the head window, instead of none. Front-eviction shifts the recall pairs on
  every mint, so their seams stay suppressed, but tools, system prompt and
  head window precede the ladder and repeat unchanged, except when image
  shedding replaces a head-window image for one payload and not for another
  (the head marker of uncapped requests has the same exposure). A capped
  request with no head window is unchanged (no marker, no `cacheTtl`). Capped
  requests that gain the marker change their canonical hash.

- **Estimator calibration is applied past a 2% dead band.** The closed-loop
  multiplier (`reportRealInputTokens`) is still an EMA of real/estimated, but
  it is applied to the store, persisted and logged only once the EMA is more
  than 2% from the applied value, so token estimates may lag the EMA by up to
  2%. Every applied change reprices every message and recall pair; a host
  reports once per compile, which moved the multiplier by a fraction of a
  percent each time and made the kv-unified forest, summary tree and
  certificate graph rebuild on every compile (a warm compile on a production
  store: 233 ms instead of 110 ms). A sample inside the band now leaves
  cross-compile reuse intact.

- Large-history compiles do less per-compile work over the whole store: the
  message listing survives receipt and resolution writes (it keyed on the
  store-global sequence), filtered views share one filtered array per
  listing, chunk rebuilds use one id-to-position map (extended in place on
  append) and record which chunk owns each position, pins and the picker
  inputs read those instead of building their own maps, and the L1-by-message
  index is rebuilt only when summaries change. The hysteresis certificate
  prices and scores its carried cut as a levels array instead of 75k id
  tuples and a frontier map; the terminal evaluator takes the forest's chunk
  order instead of re-sorting and factors the per-leaf loss terms out of the
  per-level loop (values are bit-identical). Layouts are unchanged.

- kv-unified reuses what did not change between compiles: the canonical
  forest, the receipt SummaryTree and the certificate's context DAG are
  derived from the previous compile when no summary, recall cost or L1 link
  changed; leaf representation hashes and positions live on the forest leaf;
  the certificate scores through the terminal evaluator with a linear
  compile; message token estimates, salience and the post-strip pass keep
  their caches across appends; receipt submission reuses unchanged leaves.
  Layouts are unchanged; a warm compile on a 75k-message history drops to
  roughly a third of its previous wall time.

- The kv-unified warm compile does less fixed work per turn. The hysteresis
  certificate walks its DAG as flat typed arrays (grown in place when leaves
  are appended), keys fully owned summary contexts by summary id instead of a
  serialized id list, and tests participants by allowed-level bits; the
  terminal evaluator keeps the per-leaf slot facts that depend only on the
  leaf and its receipt entry across compiles and recomputes only the
  age-dependent terms; the certificate and the evaluator share one receipt
  lookup per leaf. The minimum-token floor (every uncertified compile and
  every budget-wall turn of a pinned store) uses the same id keys and bit
  tests. Forest derive compares head/tail zones with one byte per leaf and
  reads unchanged leaves by position; the strategy's compile loops memoize
  L1-to-ancestor walks, read forest leaves by sequence, and check coverage
  by position. All sums run in the original order: layouts, resolutions,
  receipts and emitted entries are unchanged.

- The kv-unified compile keeps its per-compile structures across a
  summary arrival. When a compile adds summaries, re-parents children
  under them or owns more leaves, the forest is extended from the
  previous one: only the leaves whose ownership chain changed and the
  summaries on an old or new chain of such a leaf are rebuilt, every
  other leaf and summary object is shared, and the forest names its
  parent and what changed. The summary tree rebuilds only the nodes of
  new or re-parented summaries. The terminal evaluator translates the
  parent's slots instead of recomputing them, and the certificate DAG
  and the accepted-level cache keep the nodes of leaves and fully
  covered summaries the extension did not touch. A derive compares each
  leaf with its own record of the chunk it was built from, so a chunk
  changed in place (a pin, a lock, a token count) is seen; a kept
  cache-layout translation is reused only where the structure still
  holds the same leaf ids; a tree node built while a source was missing
  is rebuilt when that source arrives. Forests, trees, DAGs, labels,
  layouts, resolutions and receipts are unchanged.

- Avoid a nested action-cache Map for the first level of each immutable action
  array, allocating a fallback Map only when that array is used at more levels.
- Reuse a shared visitor function for internal packed trace references while
  preserving public detached-callable references, traversal order and lazy reads.
  These changes reduce specific lookup/function-allocation work; comparative
  wall-time, total allocation, peak-memory and GC improvements are unproven.

- The kv-unified compile does less fixed work when ownership changes (a
  new summary). The forest full build walks each L1's ownership chain
  once, resolves a chain to its summaries once, keeps leaf lists in
  position order (contiguity is a span check), shares level lists and
  summary hashes per chain, and copies an already ordered chunk list
  instead of sorting it. The summary tree walks each summary's leaves
  once per build and keeps ordered lists unsorted. The certificate DAG
  addresses leaves by forest position and takes a fully covered summary's
  participants from the forest's cached index array. The packed solver
  prices and emits actions through leaf positions its callers already
  hold. The strategy's coverage invariant remembers each emitted
  summary's store positions per store order. Forests, trees, DAGs,
  labels, layouts, resolutions and receipts are unchanged.

- kv-unified latent demand scores every what-if solve in one shared floor
  frame (the lowest cache and continuity floors any pool in the compile
  reached) and compares best-vs-best under adoptEpsilon, instead of
  subtracting selected scores measured against each solve's own floors.
  The expected-cost (p50) solve now runs only for candidates the
  conservative gate emits. Timings and the emitted requests are exposed on
  the strategy for diagnostics.

- kv-unified latent demand: a what-if solve derives its forest from the live
  forest (one parent added over existing summaries) instead of building every
  leaf again, and keeps its own forest and certificate graph in
  `KvUnifiedReuse.whatIf`, keyed by candidate and recall cost, for the next
  compile that scores the same candidate. A compile that ranks latent demand
  drops the holders of candidates it does not score, and a branch reset drops
  all of them; a compile that ranks nothing leaves them in place. Requests, evaluations and the emitted context
  are unchanged; on a 18.6k-message store the what-if time of a compile fell
  by about a third (1422 ms to 909 ms over seven compiles).

### Fixed

- The persisted estimator-calibration multiplier is stamped with the token-pricing epoch it was learned under (`AutobiographicalStrategy.CALIBRATION_PRICING_EPOCH`), so when pricing changes, a multiplier learned under the old pricing is discarded on load (start from 1.0) instead of applied. The multiplier is a residual over the per-class rates, so it means nothing once they change: a store that had pinned 1.8 under the flat-600 signed-thinking price reopened on 0.11.0 estimating ~1.8× its real size. When that plan exceeded the hard budget, the first compile threw `OverBudgetError` before any inference, so no sample could ever decay the multiplier: a permanent startup crash loop. A record written before the stamp doesn't say which pricing it was learned under, so a store still in that loop takes the one-time reset under **Operators** below.
- The discard is persisted (`{multiplier: 1, pricing: <current epoch>}`) for records from an older epoch, so rolling back to a binary that ignores the stamp can't reload the stale multiplier. A record from a newer epoch is left on disk and not used, without a warning, until this binary's first applied sample writes its own record over it, reset included.
- A discard is no longer only one log line. It is a `console.warn` naming the size of the change and how to re-stamp the old value. It is also recorded as `reset: {discardedMultiplier, fromEpoch, at}` in the persisted calibration state, and exposed with the multiplier and epoch as `RenderStats.calibration` (so hosts that surface render stats, such as connectome-host's `/healthz` `contextComposition`, show it). The record survives restarts, later learning and a later epoch's re-stamp. A later discard replaces it, and an operator re-stamp without it clears it.
- An older-epoch multiplier is discarded only if the store holds content that some epoch since then repriced (`AutobiographicalStrategy.CALIBRATION_EPOCH_REPRICES`). Epoch 1 repriced signed `thinking` blocks that carry no stamped `tokenEstimate` (a stamped block is priced by its stamp in every epoch). Epoch 2 repriced membrane's XML-history carriers (`tool_attempt`, `tool_notice`), which had estimated as 0. Otherwise the residual still means what it did, and it is kept and re-stamped with one `console.warn`. An epoch without an entry counts as repricing everything.
- A preview or a dry compile decides the multiplier as a real compile would and prices by it, but writes and logs nothing, and leaves the strategy and the store's multiplier as it found them. The first real compile after it loads again and persists what it decides. A store view that can set its token calibration but not read it (`getTokenCalibration`) can't be put back, so a dry select through one throws before changing it. ContextManager's own views supply both methods, and a view with neither is unaffected.
- **Operators:** a record without a stamp counts as epoch 1, since 0.11.0 to 0.13.0 learned under that pricing and wrote no stamp. Upgrading keeps such a multiplier and re-stamps it, unless the store holds XML-history carriers, in which case it restarts from 1.0. Two kinds of store can then refuse every compile with `OverBudgetError` before inference. One kept a multiplier last learned before its host moved to 0.11.0, which has no stamp either: reset it once, with the host stopped, with `setStateJson('<ns>/autobio:calibration', { multiplier: 1, at: Date.now(), pricing: AutobiographicalStrategy.CALIBRATION_PRICING_EPOCH })`. The other held carriers and a multiplier below 1, which the restart from 1.0 raised: check the old value against provider-billed input tokens, then re-stamp it the same way with that value. If a store holding unstamped signed thinking kept a multiplier last learned before 0.11.0 and still fits, it prices every message by that stale multiplier until the learner corrects it. From the 1.8 ceiling, that takes about ten applied steps, and each one reprices every message. Until then the window stays folded smaller than it needs to be. The same one-time reset avoids this. When bumping `CALIBRATION_PRICING_EPOCH`, add an entry naming what the new epoch reprices.

- Bound aggregate leaf memberships and identifier storage during KV-unified
  certificate context construction before allocating keys and child lists;
  excessive graphs decline conservatively to the existing solver.

- kv-unified no longer persists its presentation receipt as one `[id, leaf]` pair per presented chunk on every accepted call. The leaf table is now stored run-length encoded (consecutive chunks sharing a representative form one run, raw chunks with the same clock form one run with their `raw:<id>` hashes derived on load, ids gap-coded inside a run), and the head receipt's change list the same way, so a write costs bytes proportional to the number of summaries presented rather than the number of messages in the session. On a six-week production store the per-call write went from 1.68 MB to 48 KB; the old shape had put 2.8 GB of a 3.0 GB `records.log` into that one state (#148). Stores written by earlier releases still load; a persisted receipt of any other shape, or one whose runs are malformed, now fails loading loudly instead of silently restoring an empty continuity baseline. The in-memory `KvUnifiedReceiptChain` API is unchanged. Settled submission ids are now bounded in memory (256, as they already were on disk).
- `scripts/records-log-bytes-by-state.py` streams a Chronicle `records.log` and prints bytes per state and operation (and per day), without loading the store; it is how #148 was found.

- kv-unified: a receipt chain written back by a pre-format-2 build after a
  rollback loads again. Until that build advances the presentation (only
  keepalives or an unchanged layout were accepted), it persists the format-2
  head it loaded in the legacy shape, without `changes`, and the next format-2
  build threw in `serializeHead` on its first acceptance (#164). The head is
  decoded from its `changeRuns`; a legacy head with neither shape is refused
  as malformed.

- A compression that waited on another strategy instance's in-flight
  compression of the same family reloaded the strategy's persisted state to
  take up that result, and under `foldingStrategy: 'kv-unified'` that reload
  replaced the receipt chain and dropped the presentation in flight. A
  submission begun before the wait then failed its acceptance ("kv-unified
  callback … does not match the in-flight submission") (#166). The waiter now
  keeps its own kv-unified receipt chain, whose pending submission is never
  persisted, and its draft and pending layout, with the layout's marker indices
  and immutable prefix hash, which live only in memory. It no longer reads the
  store's receipt state there, so between initializations a kv-unified
  instance's chain is its own. Everything else reloads as before.

- Chronicle state registration failures now propagate instead of being treated as an existing state: from autobiographical strategy initialization, from `ContextManager.open` (the message, context-log and auxiliary-view slots), from the windowed-passthrough strategy, and from mint-preimage storage, whose failure `persistMintRequestPreimage` reports as before. Only `State already exists: <id>` for the same slot counts as already registered, and that slot is kept as it is, whatever strategy or cadence it was registered with. Reinitialization still preserves already-registered slots, and a failed open releases a store it opened.
- ContextManager refuses mutations and strategy execution while initialization is pending or failed; inspect the selected branch and recover explicitly with a successful `switchBranch` or `setStrategy`. Failed transitions remain nontransactional. The strategy-state queries refuse too, where they used to answer: `isReady`, `getPendingWork`, `getHotContextSettings`, `previewContext`, `listPins`, `searchSummaries`, `getSummary`, `getSummariesInRange`, `getMaxSummaryLevel` and `getRenderStats`. The refusal reads `ContextManager.<operation> requires successful strategy initialization`, replacing the strategy's `requires reinitialization for the current branch generation`.
- A `switchBranch()` or `fork()` whose strategy initialization a newer one supersedes rejects with the new `InitializationSupersededError`, whose `branch` names the branch the call selected or, for a fork, created.

- `MessageStore.append` no longer re-certifies an id index or materialized cache that was already stale before the append because a sibling `MessageStore` on the same store had removed or edited an earlier message. Stale state is left stale and rebuilt on the next lookup. Previously, after a sibling removed an earlier message and this instance appended, a lookup by id returned the wrong message under the right id while the stored slot was correct (reported by Astra, 2026-10-07; reachable with published chronicle 0.4.0).
- A `MessageStore`'s own edit or removal now stamps its materialized cache as current (when the cache was current before the write), so an edit or removal followed by an append no longer costs a whole-slot reload on the next read.

- Two ingestions of one text are two bodies everywhere a sharded message is
  read as a whole. The chunker names a shard group by a hash of its text, so a
  document posted twice (or a write cut short and then retried) stores two
  runs of shards under one `bodyGroupId`. Readers that took the group id for
  the body ran the copies together:
  - the autobiographical render, and `concatBodyGroups`, sorted both runs by
    shard index and interleaved them;
  - merging adjacent raw shards in the head and recent windows did the same;
  - `removeBodyGroup` removed both copies, and `removeRange` refused a range
    ending between them;
  - `getMessageWindow` with `alignToBodyGroups` widened a window across them;
  - reading mode counted the document twice, and a chunk spanning both
    copies read as part of one document;
  - the compression-hold boundary stepped back over the earlier copy;
  - the newest-turn guard accepted an earlier copy for the newest one.

  In store order a message now continues the body before it only when it
  carries the same group id at a higher shard index (each ingestion writes
  its shards 0..n-1, so the next one starts again at 0). The rule is read
  pairwise, so it also holds where a render region begins inside a body: the
  cut body's remainder is never joined to the next copy. `continuesBody`,
  `bodyStart`, `bodyEnd`, `bodyBounds` and `bodyBoundsIn` give that reading
  to hosts. A stored conversation holding a reposted sharded document renders
  differently after the upgrade, so its first request misses the prompt cache.
- The newest-turn guard no longer refuses a render that kept the newest body
  in the middle region (which happens when its newest shard alone outgrows the
  recent window): it now also reads a composite's `sourceMessageIds`.

- A dry compile (`ContextManager.compile(…, { dryRun: true })`, with `AutobiographicalStrategy`) now leaves what a select leaves behind as the last committing compile left it, on every path out, throws included. Before, only `previewContext` put part of it back. A plain dry compile changed what the next real compile sent: its stable-prefix cache marker was measured against the dry layout, and under kv-unified the next submission carried marker indices from it. A dry select (a preview's too) also recorded chunks and queued their compression: over another writer's messages, or at a preview's overridden chunk size, whose boundaries then stayed for good. And it left readers in between the dry run's `getHotContextSettings()` (`currentFrontierTokens`, `prepared`, `blocked`) and `getRenderStats()`, and replaced calibration's estimate, or armed a second sample, between a real compile and its usage reports.
- Chunk records an earlier dry select wrote stay as they are: they are valid chunks, sized by that preview, and compress like any other.
- The one thing a dry compile can still leave is the release of a compression hold whose deadline has passed: a hold ends at its deadline whoever looks, and the manager releases it at any compile or hold query.
- A dry select now refuses what a real compile refuses, with one exception: a plan over the budget isn't refused at the plan check. The stages after it still refuse what doesn't fit, so a dry compile of an adaptive plan whose middle doesn't fit throws when it emits the middle, and `previewContext` reports that plan as `fits: false`. A kv-unified plan that selects a level with no summary now throws on a dry run too. *(Corrected after release: this entry first said a dry select returns an over-budget plan.)*

- The context manager's edits now reach the wire on formatters that replay a block's raw form. membrane's XML (prefill) formatter replays a tool block's `rawXml`, and its OpenAI Responses formatter emits a block's `rawItem`, instead of rendering the block's fields. An edit made by spreading a block kept that raw form, so the original shipped in place of the edit. Affected: the `toolUseInputMaxTokens` cap, the `toolResultMaxLastN` marker, `maxMessageTokens` truncation in both the autobiographical and windowed strategies, the compression prompt's image cap inside tool results and its tool-prose hoist, the reasoning stripped from compression input, the recall envelope's tags, and pairing repair (orphan drop, result relocation, `stripUnpairedToolBlocks`). A dropped or moved block also kept shipping inside a sibling's shared raw form (one `<function_calls>` holds several invokes; one Responses message item gives each text part its block), and on the Responses path a cut part could ship twice, cut and uncut. Each edit now releases the raw forms it made untrue, from the edited block and from every block sharing them; on the Responses path, a reasoning item and the item it leads to are released together, so neither is replayed with an id whose partner is gone. Both then go out id-less, as membrane sends any history without raw items: reasoning with encrypted content as an id-less reasoning item, and reasoning without it, which has no id-less form, not at all. A raw form no edit touched still replays verbatim, and an opaque Responses item (membrane's zero-width carrier, such as an encrypted compaction item or a hosted tool's call) is never released or rewritten, since its raw item is its whole content. In a pairing it is an item like any other, so where the reasoning before it is stripped and it stays, as in the live-strip recall answer, it still ships whole with its id, as before. Compression requests strip the reasoning too, but drop opaque carriers along with other empty text blocks, as they always did, so there it doesn't ship at all. The one edit with nothing to release is the line appended to the compression instruction, which is context-manager's own block. One drop releases less: an empty text part dropped from a compression request while another part of its Responses item survives leaves that item as it was, since it still ships whole through the surviving part; an item none of whose parts survive releases the reasoning that led to it. Reported by Astra, 2026-10-08; reachable with published membrane 0.5.86 when a host uses the XML prefill formatter or a Responses provider and sets one of those caps, or wraps recalls on a Responses provider, and on every compression request on a Responses provider whose history holds reasoning or whose request hoists tool prose. On those formatters a capped request now differs from before: the caps' markers ship, and the `toolResultMaxLastN` marker names how many newer results follow, which changes as results arrive, so each new one re-sends what follows the oldest marked result, as on native-formatter hosts already.
- Compiling no longer writes the `toolUseInputMaxTokens` input marker or the `toolResultMaxLastN` marker into the message store's cached view. Where no `maxMessageTokens` cut had already copied a message's content, the edit went into the content array that `getAll()` hands every caller, so until the next write `getAllMessages()` returned the marker in place of the original, and the next compile started from the marker: with a cap below the marker's own size, each compile truncated the previous marker again, and its `_originalTokens` and `_keys` came to describe the marker rather than the input (found in review, 2026-10-08; reachable whenever a host sets either cap).

- With the `flat-profile` or `oldest-first` folding strategy, a classic pin (one without a `level` or `maxLevel`) added over a message those solvers had already folded now renders the message raw. It kept rendering its summary, though the plan priced it raw. While the pin stands it outranks an agent's lock on the message, as the plan's pricing already assumed. The fold the pin replaces is dropped from the stored resolutions, as `kv-stable` already does: after the pin is removed, the message stays raw until a fold takes it again, unless it was locked, when it returns to the level it was locked at. On the first compile after upgrading, each message pinned over a fold renders raw, so the prompt is written to the cache again from the first of them, once.

- With `imageStripHysteresisRatio` set, a `previewContext` call, or the select a dry compile runs, advances the image watermark for its own render only. It no longer writes the watermark or leaves it advanced, so a preview with stricter image limits can't change which images the next live compile strips, and a preview that changes only the ratio prices its images for that ratio. `getRenderStats`, when no compile has rendered on the current branch (before the first compile, or after a reopen or a branch switch), also reconstructs its window without changing or persisting the watermark or keeping the estimates priced under that temporary trim. Releasing a compression hold whose deadline has passed, which a dry compile does before its select, still commits as before, including the watermark advance made by the release's rebuild; the following dry select leaves that state unchanged.

- `scripts/inspect-store` is mutation-free strategy inspection. It used to open a live `AutobiographicalStrategy` under a `ContextManager` with a config that was not the resident's, which registers state for whatever namespace it is given and can chunk the frontier with the wrong window and chunk size. It also always ran a 50K-token sample compile, which is where a household's `OverBudgetError` came from. Now it opens the store with `JsStore.open` (it never creates one), reads the strategy's persisted state as stored, and, without `--sample-compile`, constructs no strategy or `ContextManager`, so it creates no strategy, chunk or namespace state. A store whose lock is held, such as a running resident's, is refused with exit 1 and a message saying so.
  - `--namespace <ns>` names the strategy namespace (`--ns` still works). A namespace without strategy state is reported, with the namespaces that have it, and nothing is inspected (exit 2).
  - The invocation is checked whole before anything is opened or written. An unknown or misspelled option, a stray argument, an option given twice (`--ns` counts as `--namespace`) or an option without its value is refused (exit 1), rather than read around or replaced by a default. That includes the old `--all`, `--summaries` and `--messages`, an empty `--namespace`, and a `--sample-compile` value that isn't a plain positive whole number.
  - `--message-slot isolated|shared` says where the resident keeps its messages (the `ContextManager`'s `isolate`), which the store doesn't record. Without it, the sole registered slot is read. When both `{namespace}/messages` and `messages` are registered, nothing is inspected until one is chosen (exit 2), because an isolated slot outlives a switch to shared messages. A chosen slot that isn't registered is refused (exit 2), never created. The overview, `messages.md` and the sample name the slot they read.
  - The sample compile runs only with an explicit `--sample-compile <tokens>`, and compiles the same message slot. That run is a live, audit-only sample using the tool's default strategy configuration, not the resident's own, and it writes: it registers the namespace's states, re-applies the message slot's registration (its snapshot cadence; the shared slot is store-global), may migrate legacy chunk records, and may rewrite the summaries state as the strategy repairs it on load. So use it on a copy; the written sample says so too. It is now `sample-compile-<tokens>.md`, named by the budget given, where it was always `sample-compile-50k.md`. With no message slot it is refused, since there is no history to compile.
  - It is mutation-free logically, not byte-for-byte. Chronicle has no read-only open: opening still takes the store's lock, so run it on a stopped resident's store or a copy. Reading messages re-registers the message slot's history indexes idempotently, rebuilding any that are missing or stale, and every close rewrites `state.bin`, `state-indexes.bin` and `branches.bin`, whose bytes can change even when what they hold doesn't. When the store wasn't closed cleanly, opening may also correct stale branch heads and truncate a torn tail from `records.log`; the tool reports such a truncation on stderr, even when the open then fails, since nothing records it afterwards. So copy a store before inspecting it if you need its files as they were, for forensics.
  - Summaries and resolutions are shown as stored, before the strategy's load-time repair. A summaries state that isn't a list, or a resolutions state that isn't a map of numbers, is reported on stderr and in the overview rather than read as empty.

- Allow the opt-in kv-unified hysteresis certificate to prove carried layouts
  with nested protected internal holes, using today's canonical cut recurrence.
  Preserve existing constraints, receipt scoring, adoption policy and fallback.

- kv-unified review fixes: a certified base solve no longer overstates a
  merge's benefit (the certificate lets the carried layout score up to
  `adoptEpsilon` above the best cut, so a merge that passes the gate
  against it is decided against the unrestricted base solve); the Pareto
  engines and the certificate price a forest not built from the current
  inputs with the current chunks; a kept cache-layout translation with an
  unknown unit is rebuilt once the forest holds that unit; a forest derive
  declines a placed summary deleted from the same input map; a solve's
  per-solve caches are scoped to that solve even when the caller reuses
  the options object; the whole-message token memo checks every block's
  identity; a branch switch drops the cross-compile holders.

- kv-unified latent demand: a certified what-if solve no longer decides the
  order of the merge requests. A certified what-if that passes the
  `adoptEpsilon` gate is solved again without the certificate when another
  passing candidate's gain lies within its certificate slack, and the
  expected-cost solve runs without the certificate for requests whose
  conservative gains tie. Before, the weaker of two merges could be
  summarized first. The requests are ordered by proven gains: when the
  uncertified solve prunes and scores worse than the certified pool, the
  certified pool is kept. That is the order of an exact solve, which a pruned
  uncertified solve does not always give.
- The expected-cost solve of an already decided candidate no longer runs
  again when a certified what-if is decided late (one extra solve per
  emitted candidate per pass). The emitted context is unchanged by both.

- `MessageStore` and `ContextLog` (whose estimate strategies receive as
  `ContextLogView.estimateTokens`) price membrane's XML-history carriers
  instead of counting them as 0. A `tool_attempt` (a tool-call block that
  dispatched nothing, replayed verbatim) is estimated from its `rawXml`. A
  `tool_notice` (the harness's notice about refused or warned invokes) is
  estimated from the `<tool_call_notice>` elements it replays as. Both are
  read structurally, so this works with any membrane version. Other
  unrecognized blocks still count as 0. The shared rule is
  `MessageStore.xmlHistoryCarrierTokens`, for strategies that price content
  themselves. The blocks come from membrane#101, persisted by
  agent-framework.

## 0.13.0 — 2026-10-03

### Added

- Optional compression-hold timeouts: `holdCompression(ids, { timeoutMs })`
  and `addMessage(..., { holdCompression: { timeoutMs } })`. A timed hold is
  released automatically once expired — checked lazily on `tick()`,
  `compile()` and hold queries (no timers) — through the same path as
  `releaseCompression` (strategy notified), with a warning naming the ids
  and how long they were held. Re-holding an id replaces its hold (timeout
  restarts; re-holding without `timeoutMs` makes it indefinite).
  `getCompressionHoldDetails()` reports `heldAt`/`expiresAt` per hold; the
  manager clock is injectable via `ContextManager.open({ now })`. Holds
  without a timeout behave exactly as before.
  Deadlines are per message id; one call or one sharded `addMessage` reads
  the clock once, so its ids share a deadline, and expiry releases only the
  ids past their own deadline (never the rest of a shard group). Expiry is
  also checked on `addMessage`.

### Fixed

- Key MessageStore message-ID indexes and materialized caches by native Chronicle branch ID, so deleting and recreating a branch under the same name cannot return stale content or edit/remove the wrong message.

- Budget refusals report the configured window, response reserve, and input budget alongside the effective hard limit. Diagnostics label adaptive picker-chunk counts, hierarchical selection-item/raw-message counts, and planned versus attempted depth explicitly; preflight refusals report that no fold plan was computed and count pre-head history after a reset. Available summary inventory remains separate, and KV escalation logs include planned and available depths.

- Recognize Bedrock-prefixed Fable/Mythos summarizer model IDs when deferring compression until the host supplies tool definitions.

- Apply tool pairing repair before result pruning in both adaptive and hierarchical rendering. Generated missing-result placeholders no longer consume last-N retention slots, while genuine output with identical text still counts. Displaced or duplicate results are counted only after repair.

- Coverage-repair warnings report the skipped summary counts and possible budget or interrupted-merge causes without diagnosing healthy stores as corrupt. Empty entries left by tool-result relocation now say the result moved during context repair.

## 0.12.0 — 2026-10-03

### Added

- Compression holds: `ContextManager.holdCompression(ids)` /
  `releaseCompression(ids)` / `getCompressionHolds()`, and
  `addMessage(..., { holdCompression: true })` to place the hold before the
  strategy sees the message. Autobiographical (and Knowledge) treat the
  earliest held message as the start of the protected recent window: it,
  everything after it, and the tool_use it answers stay raw and out of every
  chunk; a chunk that closed before a late hold waits for release. Intended
  for provisional content later replaced with `editMessage` (agent-framework's
  tool-result guard stages a placeholder tool_result) — edits never reach
  summaries, so edit while held, then release. Holds are in-memory only; a
  reopened manager starts with none. With no holds, chunking, compression
  requests and compiled context are unchanged.
  Held content is also kept out of compression, merge and transition-summary
  prompts' head context (a reset head window can sit past the hold), and
  hold checks cost nothing when no hold exists (one timeline scan per pass
  otherwise).
  Releasing a hold notifies the strategy (`onCompressionHoldsReleased`), which
  re-queues deferred chunks so `tick()` resumes without a new message. An L1
  or merge whose span gains a hold mid-request is discarded and retried after
  release; queued merges reaching a hold wait. A held tool_result keeps a
  sharded (adaptive-resolution) tool_use message's whole body group with it.
  Range removals drop holds on removed messages.
  Removing a held message also resumes deferred compression, and a release
  during branch (re)initialization never throws into the caller — the
  strategy is notified once initialization completes.

- `compressionToolProseFallback: { intoTool, fromTools, field?, result?, minChars? }`
  — an opt-in L1 compression fallback rung. Long prose kept in an argument of a
  private-reasoning tool (`skip_reply.reason`, `think.content`) makes replayed
  history read as a reasoning trace, and the memory-write is refused
  `reasoning_extraction` regardless of content. On a canonical **refusal** the
  request is retried once with each such argument moved into a call to
  `intoTool` — a note-taking tool the agent really has (agent-framework's
  `journal`) — placed as its own round just before the original call, with a
  short stub left behind; if the source-only final rung is enabled and also
  refuses, it gets the same rewrite once. Nothing the agent wrote is dropped.
  The rung is skipped unless `intoTool` is among the declared tools and at least
  one argument qualifies. Enabling or changing it is a new request regime, so
  already-quarantined chunks earn a fresh bounded attempt without a manual
  clear. Off by default: with the option unset, canonical requests, request
  hashes and quarantine identity are byte-identical.

- Store topology fails loudly. Every load audits the summary archive for
  crossed ownership (a summary whose leaves are not contiguous among
  chunk-owned messages in store order — issue #122's cross-era merges,
  restore/branch interleavings, hand surgery). `topologyPolicy: 'reject'`
  (default) throws `StoreTopologyError` from `initialize`, so
  `ContextManager.open` refuses the store until it is repaired;
  `'report'` logs the violations at error level and reports them through
  `getCompressionDebt().topologyViolations` (state `critical`). A kv-unified
  config that opts into gap handling (`preserveGapBearingSummaries` or
  `treeifyNonContiguousSummaries`) defaults to `'report'`.
  `scripts/audit-topology.ts` runs the same audit read-only on a store path.
- Merge adjacency is judged in store order, not chunk-record order, so a chunk
  minted late over an early message can no longer join the frontier's merge run
  (the second half of #122). Demand-path merges (`enqueueMergeForRange`, #95)
  are split into strictly adjacent runs like the threshold path. `executeMerge`
  refuses any group that is not one level below the target and strictly adjacent
  in store order: no model call, the entry moves into the merge quarantine with
  outcome `topology_violation`, and `getCompressionDebt().topologyRefusals` /
  state `critical` say so. A crossed node is never minted.

- `repair-topology --rebuild-since <messageId|ISO date>`: in rebuild mode,
  only crossed summaries whose span starts at or after that message are
  dissolved for the ladder to re-fold; older ones get the compact treatment,
  so regions that were repaired by hand are never re-summarized. The plan
  reports where the cutoff landed and how the crossed set split.
- compact mode adopts hole owners downward: a root of any lower level that
  owns a hole is taken into the descendant one level above it whose span is
  adjacent, so a small hole deep inside a tall tower closes where it is and
  nothing above unravels.

- `planTopologyRepair` (`src/repair/topology.ts`) and `scripts/repair-topology.ts`:
  a general, regeneration-free repair for crossed summary ownership (the
  stores `topologyPolicy: 'reject'` refuses). A crossed summary keeps the run
  of children carrying the most leaves and detaches the rest as roots; a
  crossed L1 keeps its largest run and releases the stray messages from its
  chunk record; single-source parents dissolve; touched ancestors get their
  `sourceRange` recomputed; kv-stable resolutions are clamped to the leaf's
  remaining chain. `--release-head` removes detached opening L1s (and
  uncompressed prefix records) so the head window takes those messages back
  verbatim. Dry-run by default; `--apply` writes and re-opens the store under
  `'reject'` to verify. `scripts/audit-topology.ts` now prints summary,
  chunk and chunk→L1 link counts and warns when it has nothing to audit.
- `auditOnly` strategy config: `initialize` loads and audits the store but
  never chunks the uncovered frontier, enqueues merges, or rewrites the
  persisted merge queue. The audit and repair scripts open stores this way;
  a plain open under a config that is not the resident's own mints chunk
  records with the wrong head window and chunk size, which the resident then
  compresses at its next boot. `--release-head=all` (with
  `--release-head-limit <n>`) also releases pre-existing prefix L1s.
- `--mode rebuild`: dissolves each crossed summary and its ancestors (plus,
  for a child run left without an unparented same-level neighbour, the
  tower over the smaller adjacent neighbour) back to roots, so the merge
  ladder re-folds the affected regions bottom-up with real summaries —
  faithful and compact, at the price of summarizer calls. Reports
  `dissolvedForRebuild` (≈ merges to regenerate) and `exposedL1Leaves`;
  re-fold offline with `drain-autobiographical` before restarting.

### Changed

- `kvUnified.hysteresisCertificate` is now a strategy config key (passed
  through by the adapter like the other `kvUnified` fields), so the certified
  hysteresis exit can be switched on from a recipe. The certificate also no
  longer declines when an appended leaf has a fold option (a freshly minted
  L1 over new messages): it enumerates every cut that keeps each accepted
  leaf at its accepted level (capped at 256, else it declines as before),
  scores them exactly, and certifies the best one — which is what the full
  solve's hysteresis rule selects. On a copy of Sill's store, 24 of 25
  unchanged turns certified at ~0.4 s instead of a 4–6 s solve.

- Compile overhead on large stores: `mergeAdjacentBodyGroupRaw` no longer
  fetches every raw entry's message from chronicle (with blob resolution) to
  read two shard fields; it indexes the caller's message listing once (~0.7 s
  saved per compile on a 75k-message store).

### Fixed

- `scripts/drain-autobiographical.ts` now passes the four split-fallback keys
  (`compressionSplitFallback`, `compressionSplitPlaceholder`,
  `compressionSplitMaxCallsPerChunk`, `compressionSplitMaxCallsPer10Min`)
  through from the recipe, so an offline drain honours them; previously they
  were silently dropped and a drain ran without the split-stitch rung even when
  the resident had it on. (`compressionToolProseFallback` is passed through too.)

- The head window no longer ratchets down under calibration drift (#122).
  When a calibration rise moved the token-derived head boundary onto
  messages no chunk owned, those messages were minted into small, late L1s
  that merged with the open frontier: summaries mixing the chronicle's
  opening with much later material, rendered at the opening's position. The
  boundary now extends over that uncovered run to the first owned message
  (bounded at 2× `headWindowTokens`). Stores with no coverage after the
  boundary, and heads that grew over owned messages, keep the stock boundary.

- Post-strip token estimates now subtract a stripped image at the store's
  calibrated price. `MessageStore.estimateTokens` prices every block as
  `round(raw × calibration)`, but `postStripEstimates` took the uncalibrated
  `tokenEstimate ?? 1600` (minus the placeholder) back off. With the
  calibration multiplier below ~0.995, an image-only message whose image had
  aged out of the live window came out NEGATIVE (e.g. 0.925: 1480 − 1591 =
  −111), and kv-unified's canonical-forest check rejected every compile with
  `chunk <id> has invalid raw cost -…` — a hard-down that could not heal,
  since calibration only updates after a successful call. Above 1.0 the same
  mismatch over-counted each stripped image (≈ 450 tokens at 1.28). Each
  per-message estimate is also clamped at zero.

- kv-unified latent demand keeps no ranking state between compiles: it is ranked on every compile, so appended messages, policy changes and branch switches always reach it. It has no candidates, and costs nothing, while fewer than `mergeThreshold` same-level summaries line up.

- kv-unified leaf engine: token buckets no longer let it drop a label with a different token count while reporting a zero error bound (#109). Reached only through an explicit `engine: 'leaf'`; the default route is unchanged. Such callers may need a larger `labelCeiling`, since the leaf engine now keeps more labels.
- kv-unified latent demand: `approximate` is now true only when the solve reports a nonzero score error bound, instead of whenever a bucket size is configured.

- kv-unified cache model: the raw tail now renders as one unit per message
  (keyed by chunk id, the same identity a message keeps after it slides into
  the middle) instead of one opaque `tail` unit. With the opaque unit every
  append shifted the tail's position — the messages leaving the tail became
  new raw units in front of it — so the end-of-tail marker fell outside the
  identical prefix and an unchanged layout was priced as the whole tail
  (~100k tokens on Sill) recomputed on every turn, although the wire bytes
  were identical. Selection was unaffected (the false churn was the same for
  every candidate and cancelled in the floor normalization), but reported
  churn and `cacheFloor` were wrong and the opt-in hysteresis certificate's
  zero-churn precondition could never hold in steady state. Applies to
  `renderLayout`, both solver storages and the terminal evaluator; cache
  markers on tail messages now map to that message's unit. Tail tokens not
  attributed to any tail chunk (synthetic inputs only) keep the opaque block,
  so token totals are unchanged. The first solve after upgrading sees the
  persisted opaque-tail layout diverge once; subsequent receipts are per-message.

- The L1 mint builder's compression-image byte cap now applies to the
  post-split wire messages instead of the pre-split `llmMessages` list.
  `splitMixedToolMessages`/collapse rebuild message objects, so the cap was
  logging its strips against copies the request never shipped — a mixed tool
  round carrying an image kept its image on the wire under ANY
  `maxCompressionImageBytes` (field repro 2026-09-21: "replaced 1 older
  image ... kept 0MB" logged while the same mint failed with the provider's
  image-input 400). The merge builder has always capped its post-split list;
  the L1 builder now matches it.

## 0.11.0 — 2026-09-25

### Changed

- Use reusable packed label records and bucket tables in the kv-unified DAG
  solver. Preserve the object implementation as a diagnostic reference.
- Select terminal candidates with conservative rounding bounds and exact cache
  accounting, refining all possible winners, ties, and normalization-floor
  witnesses. Keep the selected result exact and defer remaining diagnostic
  candidate-list evaluations until requested, without changing policy or grids.

### Fixed

- kv-unified: a relevant provider cache no longer multiplies the Pareto label
  set. A label's state key kept the unit at which it diverged from the cached
  layout after the divergence, though nothing prices that value, so labels
  that diverged at different units never competed and every compile from the
  second turn on grew with the forest. The key now carries it only while the
  cache is intact; the warm-prefix length a diverged label keeps, which the
  cache term prices, stays in the key. Bucketed representative ties now break
  on the frontier signature, as terminal selection does, instead of on that
  unit. Exact-mode selected scores are unchanged (an equal-score tie can
  resolve to a different cut, as it already could with no cache); bucketed
  selections stay within the reported bound. On a production store
  (≈270 chunks, 260k tokens) turns 2–4 select bit-identical scores in
  1.7–1.9 s and under 2 GB, down from 20–21 s and 12–23 GB (7.2M → 0.57M
  labels per compile). (#105)

- Reduce kv-unified solve time and memory for existing presentations and forced
  transitions by using linear bucket selection, equivalent broken-cache-prefix
  states, precomputed action costs, and lazy frontier materialization. Preserve
  the configured welfare policy, hard token wall, continuity pricing, and grids;
  no solve deadline is introduced.
- Handle internal protected holes in the automatic DAG solver and preserve
  chronological cache emissions across nested ownership gaps.
- Add an optional certified hysteresis exit for provable unchanged selections
  and phase diagnostics for offline solver profiling.

- Signed `thinking` blocks are priced by signature length (`MessageStore.SIGNATURE_CHARS_PER_TOKEN`, measured on Opus 4.8 via `count_tokens`) or the larger visible text, never by the flat 600-token default. On keep-all models (Opus ≥ 4.5, Sonnet ≥ 4.6, Fable/Mythos) prior thinking is replayed and billed as input at the full hidden chain of thought; the flat default under-priced long agentic histories ~10×, which pinned the calibration multiplier at its ceiling and left the compiled request far over budget. A per-block `tokenEstimate` stamped at creation still wins.
- Estimator calibration also accepts a sample whose implied raw multiplier is inside the clamp range, so a multiplier pinned at 1.8 by a wrong per-class rate can come back down once the rate is fixed (on the ratio alone every honest sample read 0.56 and was rejected forever).

- The autobiographical strategy prices rendered bodies (recall pairs, envelopes, merged entries, `maxMessageTokens` truncation) with the store's calibrated estimator instead of a strategy-local flat chars/4. Under `carrierPolicy: 'live-strip'`, where the exact mint `tokens` no longer floors the recall-pair price, the local rule under-priced dense summary prose by ~28% against `count_tokens` (526k planned vs 728k real on a 500-summary window); with parity the plan prices what it emits (real/est 1.02). The recall-pair price memo is also keyed by the calibration multiplier. `defaultTokenEstimator` / `jsonTokenEstimator` are now exported.

## 0.10.1 — 2026-09-21

### Fixed

- kv-unified: a stale presentation receipt no longer makes the Pareto label
  count superlinear in the DAG engine. Extension tokens (rendered tokens not
  covered by the accepted presentation) are no longer a state-key dimension;
  they are a dominance dimension while a provider cache is relevant (the
  cache term prices them) and a cover-envelope term reported in the
  a-posteriori error bound (`approximationCacheErrorBound`). The leaf engine
  (auto-selected when a pin or lock leaves a protected hole inside a summary)
  is fixed only while no provider cache is relevant; with one it has no
  representative cap and is barely improved (#107). Separately, the first
  successful non-dry-run adaptive presentation by a non-kv-unified folding
  strategy supersedes a persisted `kvunified:presentation-receipt`, so a
  switch back to kv-unified starts from an empty chain instead of measuring
  against a days-old baseline. Loading, a `dryRun` compile and a failed
  compile leave the receipt untouched; a host preview that runs a
  non-dry-run compile counts as a presentation, and
  `adaptiveResolution: false` never supersedes. A kv-stable → kv-unified
  switch on a production store went from "exceeded ceiling 100000 at 125796"
  (and >5 GB at a 1M ceiling) to a 332 ms / 436 MB solve under the same
  ceiling, measured with no relevant provider cache; with one, the same
  solve is dominated by #105, which this change does not address. (#97)

## 0.10.0 — 2026-09-18

### Added

- `ContextManager.getSummariesInRange`/`getMaxSummaryLevel` list existing
  compression summaries whose source span overlaps a time range — a
  read-only "browse my history" primitive, no generation, for a downstream
  agent-facing table-of-contents tool (see agent-framework's `HistoryModule`
  `overview` tool).

- `TimeRangeSummaryEntry` (from `getSummariesInRange`) now also exposes
  `firstMessageId`/`lastMessageId`/`firstSequence`/`lastSequence` — exact,
  tie-free identity/order boundaries for the covered span, alongside the
  existing millisecond `startMs`/`endMs`. Wall-clock timestamps aren't
  unique (two distinct messages can share a millisecond under rapid-fire
  appends); chronicle's per-record `sequence` is strictly monotonic and
  never ties, so a consumer doing fine-grained boundary work (e.g. a
  downstream "overview" tool distinguishing which of several
  same-millisecond messages actually belongs to a given summary) has an
  exact way to do it.

## 0.9.2 — 2026-09-17

### Fixed

- `getChannelCounts()` now reports the true unique message count per
  channel instead of summing the two channel-id metadata schemas'
  native index counts. A message that legitimately carries both
  `metadata.channelId` and `metadata.external.channelId` (a real shape
  produced by agent-framework's MCPL ingestion, which preserves an
  incoming `metadata.external` while also adding its own top-level
  `metadata.channelId`) was being counted twice.

## 0.9.1 — 2026-09-17

### Fixed

- `queryByChannel`/`queryByTimeAndChannel`/`getChannelCounts`/
  `getChannelTokenStats` now index and merge BOTH channel-id metadata
  shapes: `metadata.channelId` (what agent-framework's real MCPL
  ingestion actually writes) and `metadata.external.channelId` (the
  pre-existing convention). 0.9.0 only indexed the latter, so these
  methods silently found nothing for real framework-ingested history.

## 0.9.0 — 2026-09-17

### Added

- `MessageStore`/`ContextManager` gain `queryByTime`/`queryByChannel`/
  `queryByTimeAndChannel`/`getChannelCounts`/`getChannelTokenStats`
  (`queryMessagesBy*`/`getChannelMessageCounts`/`getChannelTokenStats` on
  `ContextManager`), backed by chronicle's new native `/timestamp` and
  `/metadata/external/channelId` secondary field indexes (#99). O(log n + k)
  against the index, not a full-store scan; requires chronicle >= the
  version that ships `registerStateFieldIndex` — degrades to a clear error
  on an older chronicle build rather than a silent full scan.

### Changed

- `compile()` now tags synthesized context messages with participant
  `system_context:{namespace}` instead of `injection:{namespace}`. The old
  name leaked verbatim into the rendered prompt (membrane formats messages
  as `{participant}: {text}`), and a speaker literally named "injection"
  tripped models' prompt-injection wariness on benign ambient context.
  Nothing keys off the prefix programmatically; transcripts and UI filters
  that grep for `injection:` should switch to `system_context:`.

### Fixed

- kv-unified: a new provider submission now supersedes an earlier flight that was never settled (a provider call that died before its usage event, then a retry) instead of throwing `kv-unified submission … is still in flight` and failing the retry as well. The superseded id is logged and later callbacks for it are no-ops.

## 0.8.0 — 2026-09-07

### Added

- **Strategy-view composition** (groundwork for tune-out,
  anima-research/agent-framework#77; all three inert until configured):
  `ContextManagerConfig.viewFilter` — strategy-facing exclusion applied at the
  single view choke point, so chunking, selection, emission, and the coverage
  invariants all see the same excluded-free world while the store and direct
  accessors keep everything (documented as non-retroactive over persisted
  summaries and not a confidentiality boundary — excise by branching);
  `ContextManagerConfig.auxiliaryMessageViews` — additional message slots
  merged read-only into the strategy view, interleaved by branch-global
  chronicle sequence (writes still target only the manager's own slot; an
  entry naming the manager's own slot is refused, repeats merge once);
  standalone compositors `filterMessageStoreView` / `mergeMessageStoreViews`
  (#54).
- **`WindowedPassthroughStrategy`** — passthrough over a sequence-anchored
  window with coarse re-anchoring (jump to ~`reAnchorFraction` of budget on
  overflow, byte-stable prefix + appends between jumps, unlike a naively
  sliding front). The anchor persists in a `{ns}/windowed:anchor` snapshot
  slot, follows branches, and is re-derived whenever the store's branch is
  observed to change (host undo/redo included); `setAnchor()` is the external
  policy hook. Places ≤ 2 message-level cache markers (measured stable prefix
  + end) under the shared ≤ 3 first-claim contract. Applies `maxMessageTokens`
  truncation and the autobiographical live-image policy (`maxLiveImages`,
  `imageStripDepthTokens`, `maxLiveImageBytes`) itself, and refuses with
  `OverBudgetError` when the newest message alone exceeds the usable budget
  (#54).

- `compressionSplitFallback` (default off): a final L1 rung that, after every
  existing rung is refused, folds the chunk in halves at message boundaries
  (tool rounds indivisible) in source-only shape and installs the stitched
  pieces as one L1 over the chunk, with per-piece request/response/content
  hashes, aggregate usage, and per-chunk / sliding-window call caps; provider
  errors abort it. `compressionSplitPlaceholder` (default off) allows an
  operator-authored, structurally marked placeholder for a single message that
  refuses alone. Cap knobs: `compressionSplitMaxCallsPerChunk`,
  `compressionSplitMaxCallsPer10Min`.

- `carrierPolicy: 'full' | 'live-strip'` (default `'full'`) chooses where a
  summary's captured reasoning carriers replay. `'live-strip'` omits the
  signed `thinking` / `redacted_thinking` blocks from the LIVE WINDOW only —
  the surface where an agent reads its own memory back and inhabits the
  archivist's task-cognition at the remembered span's slot. Mint and merge
  recall pairs keep their carriers unconditionally under either value, whole
  and byte-verbatim, because that is where the anti-refusal duty is measured.
  Stripping omits whole blocks and never rewrites one, so signatures still
  verify on the mint side; a carrier-only entry falls back to its `content`
  prose rather than rendering an empty turn; and the fold planner prices a
  recall pair for the render the policy will actually emit.

- Add the fail-closed `kv-unified` context solver with exact feasibility certificates, bounded Pareto welfare selection, accepted-presentation/cache receipts, expiring continuity relaxation, score-ranked latent summary demand, and token-weighted 33/66/100 history markers plus a tail marker.
- Add aggregate-only Fable replay tooling and canonical ownership repair/prevention for stale, crossed, and non-contiguous summary ancestry.

- Mint request preimages can now be persisted, so
  `provenance.requestHash` is readable and not merely verifiable. With the
  option on, every accepted L1 and merge mint stores its authoring request in
  the same Chronicle store as the summary, retrievable by the hash the summary
  already carries. Read it with `getMintRequestByHash(store, hash)` or
  `getMintRequestPreimageBytes(store, hash)`. Refused and quarantined attempts
  are not mints and are not stored.
- New option: `persistMintPreimages`, **opt-in, default `false`**. Absent
  config means off — only an explicit `true` enables it. Preimage text is real
  growth at mint cadence, and this library ships no retention knob for it yet,
  so a fleet that deploys from a checkout would otherwise have every resident
  begin writing preimages on the next pull. Turning it on is a deliberate act,
  taken with an eye on store size.
- Inline media is stored by reference, not re-embedded. Media-bearing
  preimages store the request JSON as an envelope of literal spans and
  content-addressed media blob references. Media already extracted by
  `MessageStore` reuses its existing blob; other inline media is stored once.
  Reads restore the exact original base64 spelling and verify the materialized
  bytes against `requestHash`. Text-only preimages remain plain request blobs,
  and a damaged envelope raises `MintPreimageMaterializationError`.
- Preimages are persisted best-effort: a store failure never blocks the mint
  and leaves no preimage, so a reader gets null — alongside pre-feature mints
  and persistence left off. The hash on the entry stays verifiable either way.

### Fixed

- Compression is now deferred until the host has pushed tool definitions
  when the summarizer is a Fable/Mythos-family model, not only when the
  chunk itself contains tool blocks. On those models a summarizer request
  with the memory marker and directive but no `tools` param is a
  deterministic `reasoning_extraction` input-block regardless of chunk
  content, so a pure-chat seeded agent's first speculative L1 — fired
  before the first `setToolDefinitions` — burned a doomed call and landed
  its opening slice in compression quarantine (Linn, 2026-09-05). Opus-family
  summarizers keep minting tools-less; deferred chunks are re-examined on the
  next ingestion/activation as before.

- Preserve explicitly allowed gap-bearing summary ownership without regenerating
  historical prose, while retaining exact chronological cache accounting.
- Price replayed signed-thinking summaries from their stored provider output
  counts instead of replacing exact measurements with the legacy fallback.

- `provenance.requestHash` now identifies the request the transport actually
  ACCEPTED. In the carrier-transport degraded path both mint sites sent a
  reasoning-stripped copy of the request but hashed and persisted the
  original, so a summary authored by the stripped retry carried the hash of
  bytes the model never read: `sha256(preimage) === requestHash` verified
  green while the stored request was not the authoring one. L1 attempts and
  merges now hash, map and persist the accepted bytes. A split-stitched L1
  (`compressionSplitFallback`) records each fold part's accepted request hash
  and, with `persistMintPreimages: true`, persists every leaf's preimage — its
  own `requestHash` is a composite over the parts, not a request.

## 0.7.0 — 2026-09-01

### Added

- Compression and merge requests now carry prompt-cache breakpoints at their
  stability strata — end of head window, last level≥2 recall pair, last
  recall pair — with a 1h cache TTL (#37). The mint lane previously sent its
  entire recall prefix (~60–93% of input) uncached on every call. Markers are
  suppressed when the recall ladder was budget-capped (front-eviction shifts
  the prefix, making cache writes counterproductive), and stale block-level
  `cache_control` riding replayed imported content is stripped so the seams
  can never push a request past Anthropic's 4-breakpoint limit. New options:
  `compressionCacheMarkers` (default `true`) and `compressionCacheTtl`
  (default `'1h'`).

- **`OverBudgetError`, `UncoveredDropError` (and `OverBudgetDiagnostics`) are
  exported from the package root** (#41). Both errors are cross-package
  behavioral surface — agent-framework gates its OverBudget drain breaker and
  `context_refusal` classification on them (AF PR #58,
  `classifyInferenceError`) but could only match `err.name` across the
  boundary. Consumers now get a real `instanceof`; the constructors' message
  wording stops being implicitly load-bearing. Additive, no behavior change.

- Autobiographical L1 compression can opt into default-off `compressionSourceOnly` mode, which scopes the auxiliary mint request to the compression marker, exact target chunk, and write-memory directive while leaving primary and merge requests unchanged. The residence-scoped mode preserves source and stored memory, keeps tool definitions for tool-bearing history, and fails quiet with one quarantined call on refusal (#75).

- Effective configuration is now readable, with the layer that supplied each
  key: `resolveEffectiveConfig(layers, semantics)` collapses ordered named
  layers into `{ effective, provenance }`, and `strategy.configProvenance`
  exposes that map for an autobiographical or knowledge instance
  (`'library-default'`, `'caller'`, `'knowledge-enforced'`, or whatever a host
  names its own layers). Values previously coalesced through `??`-chains across
  52 default sites, so the effective value of a key was recoverable only by
  reconstructing the chain by hand and the layer that supplied it was not
  recoverable at all. `semantics` is stated per call rather than assumed:
  `'skip-nullish'` reads a layer's `undefined`/`null` as "not supplied" (the
  `??` rule, and what a host stacking env/profile layers wants), while
  `'spread-fidelity'` lets a layer's own keys win exactly as
  `{ ...defaults, ...caller }` assigns them. The strategies resolve with
  spread fidelity, which is what their constructors always did, so no caller's
  effective config changed — including callers passing an explicit `undefined`
  or `null`, where the two readings differ.
- New option `logEffectiveConfig` (default `false`): one structured
  `config:effective` line on stderr carrying every effective key with its
  source, for operators who want the resolved picture in their logs rather than
  through a debugger. It is emitted at strategy initialization rather than at
  construction, so a subclass instance reports the strategy it actually is.
  The line carries a third field, `presentAsUndefined`: keys a caller supplied
  as explicit `undefined` stay present in the effective config but cannot
  survive JSON, so they are named there instead — every provenance key is
  either valued in `effective` or listed in `presentAsUndefined`, never both.

- `ContextManager.setSystemPrompt(text)` threads the host's live system prompt
  into memory-minting LLM requests — both L1 chunk compression and level
  merges — as the request's `system` field, ahead of the identity head, the
  same layout a live activation uses. On hosts whose identity and conduct live
  in system voice, a summarizer that never sees that prompt is a different
  agent from the one whose memory it writes: without it, memories were authored
  by a system-promptless variant of the agent and merges re-summarized those
  summaries upward. Note WHICH prompt a mint is served. The rest of the request
  is built as-of the span being compressed — same head, same recall ladder, no
  tail after the chunk — but the prompt is not: it lives in a single slot with
  no per-message history, so a mint gets the identity policy in force AT MINT
  TIME. That equals what the original instance was served exactly insofar as
  the host keeps the prompt stable across the compressed span; where it has
  changed, the memory is authored under the current policy and the older text
  is not recoverable from here. The hook mirrors `setToolDefinitions`: hosts
  push on every activation, an empty or `undefined` push never downgrades the
  recorded value. Opt-in — with the setter never called, mint requests keep
  their exact previous shape, carrying no `system` key at all, so canonical
  request hashes and compression quarantine identities are unchanged. Hosts
  that do set it also give a marker-less mint (first mint, capped ladder,
  markers off) a cache breakpoint on the system block via membrane's existing
  no-message-breakpoint fallback, which previously had nowhere to land on this
  lane.

- **`recallEnvelope` — opt-in structural delimiting for recall answers.**
  A recall answer has never had an end delimiter: the Q-side label opens the
  memory and the turn boundary is all that closes it, and instances have been
  observed reading past the end of a recalled memory into unrelated content.
  With `recallEnvelope: 'xml'` every recall answer's prose is fenced by
  `<cm-recall id="…" level="…" span="…">` … `</cm-recall>`, on the presented
  window (both select paths) and on the mint/merge recall ladders alike.
  Attributes are sourced from the summary record and omitted when it cannot
  answer for one; content is never entity-escaped (the envelope is a
  collision-tolerant delimiter convention, not parseable XML); reasoning
  carriers are left byte-identical; Q-side labels are unchanged in both modes,
  so zero-recall surgery keys on exactly what it always did. The recall-pair
  budget prices each summary's actual envelope string. Under
  `maxMessageTokens` a capped answer is truncated as prose and enveloped
  afterwards, so opener and closer survive every cap. Default `'none'`
  renders byte-identically to before.

### Changed

- The cache-breakpoint slot contract with membrane is now stated explicitly
  at `placeCacheMarkers` and enforced with a compile-time assertion: this
  strategy holds first claim on up to 3 message-level markers of Anthropic's
  4 `cache_control` slots; membrane is residual claimant on the remainder
  (tools/system fallback when no message markers arrive, and its tool-loop
  floating cache marker). The previous comment justified the 3-cap with a
  membrane behavior — an unconditional system-block marker — that membrane
  dropped some time ago, which left the fourth slot unclaimed and unnoticed
  while tool-loop suffixes went uncached (the qa-ops 2026-08-20 incident).
  No placement behavior changes; a future edit that emits a fourth marker
  now fails loudly at compile time instead of surfacing as a hard 400 or as
  membrane silently losing its float.

- Changelog entries now land as per-change fragment files in `changelog.d/`
  (`<slug>.<breaking|added|changed|fixed>.md`), folded into the version
  section at release time — concurrent PRs no longer conflict in
  `CHANGELOG.md`. Editing `## Unreleased` directly still works and is merged
  at the same point.

- Autobiographical L1 compression can opt into `compressionSourceOnlyFallback`, which preserves the ordinary canonical request and configured recall-curve attempts, then makes exactly one marker+target+directive source-only call only after every earlier bounded attempt fails. The legacy `compressionSourceOnly` first-choice switch remains compatible; source-only no longer has to become permanent default geometry when it is intended as an emergency last rung.
- Merge compression can likewise opt into `compressionMergeSourceOnlyFallback`: ordinary persisted retry shapes run first, and the final permitted merge attempt uses the exact legacy target-only wire shape. Legacy `compressionMergeSourceOnly` first-choice behavior remains compatible.

### Fixed

- Compression-refusal fallback admission now uses provider-aware total input
  usage after the canonical call (including disjoint Anthropic/Bedrock cache
  counters without double-counting subset-style providers), fails closed on
  zero/partial/unknown usage, and versions the durable accounting contract so
  legacy byte-bound quarantines remain evidence without consuming the repaired
  per-chunk shape allowance.
- Append-only autobiographical compiles now preserve the previous request's
  endpoint as an explicit cache breakpoint, avoiding recent-tail cache misses
  when a tool-heavy turn appends more than the provider's 20-block lookback.
- Compression recall pairs now follow canonical message-store order rather
  than lexical source-ID order, preserving chronology and stable prompt-cache
  prefixes when decimal message IDs cross a width boundary (for example,
  `"99"` to `"100"`).

- Rebuild the message ID-to-index lookup after a Chronicle branch switch, so
  message mutations and `branchAt(messageId)` cannot use slot positions cached
  from a differently shaped sibling branch.

- `getCompressionDebt()` accepts `Date` message timestamps (the live
  `StoredMessage` shape) when deriving `oldestPendingAgeMs`; the number-only
  filter had made the degraded(>1h)/critical(>6h) staleness ladder
  unreachable in production (#82).

- Base64 raster images now derive PNG, JPEG, GIF, or WebP MIME from byte magic on ingress and again when resolving legacy blob references. Incorrect transport metadata can no longer persist into provider requests and hard-down a residence with repeatable image-type 400s; blob bytes and unknown media types remain unchanged.

## 0.6.3 — 2026-08-03

### Added

- **`chunkBoundaryHint` — a subclass seam for semantic chunk boundaries.**
  Strategies with domain knowledge about conversation structure (chat-topic
  transitions, episode breaks) can close a chunk early at a semantic boundary
  without forking `rebuildChunks` — hinted closes persist chunk records and
  respect the minimum-size and tool_use-pairing guards exactly like size-based
  closes. Motivation: connectome-host's FrontdeskStrategy forked the whole
  chunker for topic-aware boundaries and silently bypassed chunk-record
  persistence and the fail-closed orphan guard.
- **Budget-saturation liveness gates** (`test/long-context-saturation.test.ts`)
  — the regression net for the 2026-08-03 production outage class (hierarchical
  renderer saturating its fixed budget into a terminal `UncoveredDropError`
  refusal loop): the adaptive path must compile every turn of a workload whose
  raw history is several times the budget, and under pathological pressure may
  refuse only with the recoverable `OverBudgetError` class, never an uncovered
  drop.

### Changed

- The adaptive path's tail-shortfall and newest-turn-retention refusals now
  name their stage (`Tail emission dropped reserved recent-window messages`,
  `Structural repair did not retain the newest turn`) instead of masquerading
  as picker exhaustion with impossible arithmetic ("742 tokens still exceed
  hard budget 11220").
