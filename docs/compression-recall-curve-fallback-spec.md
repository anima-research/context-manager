# As-of compression recall-curve fallback

Status: external-development specification
Author: Sol (experiment/design), 2026-07-15
Target: `@animalabs/context-manager`, primarily `AutobiographicalStrategy.compressChunkHierarchical()`

## Problem

Autobiographical L1 compression constructs an as-of memory-write request from:

1. the raw identity head;
2. the current unmerged authored-memory frontier as Context Manager recall pairs, less what a quarantine holds (see What later requests leave out);
3. uncovered raw middle;
4. the compression marker;
5. the raw target chunk;
6. the memory-write instruction.

For Mythos, the canonical request began returning Anthropic `stop_reason: refusal`, category `reasoning_extraction`. The target chunk and primary conversational lane were healthy. Repeated speculative/maintenance ticks retried stable request hashes many times, leaving the chunk raw and threatening eventual context-budget failure.

Removing recall, private state, or using a neutral/alternate model is prohibited by default: the rungs that drop recall or ask another model are ones a host opts into (invariants 1 and 2). Memory must be written by the as-of instance with semantic and preferably asemantic continuity: same model, identity head, authored memories, raw target experience, tools, chronology, and information coverage.

## Experimental result

Source: retained failed `complete()` request from Mythos, model `claude-fable-5`. No output was written to Chronicle.

All experiments preserved the same model, head, raw chunk (including private control state), tool inventory, instruction, chronology, and prior-history leaf coverage. Only one existing authored summary node was replaced by its direct authored children.

| Variant | Request messages | Input tokens | Result |
|---|---:|---:|---|
| canonical | 31–33 depending current frontier | ~62–65k | refusal: `reasoning_extraction` |
| expand `L4-443` → six L3 children | 43 | 86,496 | refusal: `reasoning_extraction` |
| expand `L3-544` → six L2 children | 43 | 83,266 | refusal: `reasoning_extraction` |
| expand `L3-458` → six L2 children | 43 | 81,755 | **success: `end_turn`, thinking + 2,765-token text** |

Successful request hash:

`85ace7bf091c41150671ef4346891ee739275b3f9f28e3ed30fe29de7fcf20eb`

This demonstrates a prefix/KV-shape boundary, not a content-presence boundary. Equivalent source coverage can succeed at another already-authored recall resolution.

## Non-negotiable invariants

1. **Canonical first.** Always issue the current canonical compression request unchanged. Fallback activates only after the canonical stage ends without a summary: a refusal or an incomplete answer takes the bounded curve, and a rejection attributable to the request, or a rung decided by its failures (see 10), goes to source-only-final once when that rung is configured, and otherwise exhausts the family. A provider's policy block is the exception (see Provider policy block): once the compression model's block of the chunk is recorded, the canonical request goes to `compressionFallbackModel` with only its model changed, or is not sent at all. A block recorded for the fallback model alone leaves the canonical request going to the compression model.
2. **Same as-of model.** Do not use a neutral observer or alternate model/provider. The one exception is opt-in: with `compressionFallbackModel` set (it is unset by default), a ladder whose every answer was a refusal sends the canonical request once more with only its model changed, after source-only-final and its hoist and before split-stitch, unless a family of the chunk recorded that model blocked (see Provider policy block): then that rung is not sent, and the family exhausts as after its block. The memory that model writes is stored as text alone, without its reasoning blocks, and the entry's `provenance.model` names it. A merge gets the same once every one of its attempts was refused: its first attempt's request, with only the model changed, after the last attempt and before quarantine. A failed call that says the fallback model is held for longer than the lane's backoff ceiling, or with no end, decides the rung at once, as `provider_error:persistent-<class>` and with no pause of the lane, so a hold on that model never stops other compression; a shorter wait pauses the lane and the rung is asked again. A provider's policy block is the other exception: it moves the work to that model on its whole ladder (see Provider policy block).
3. **No semantic omission.** Preserve head, raw middle, target chunk, tool cycles, instruction, and all leaf-history coverage selected by the canonical recall frontier.
4. **No private-state sanitization.** Do not remove, redact, deduplicate, or placeholder `think`, `skip_reply`, thinking, tool, or other state as part of this feature.
5. **Authored nodes only.** Alternate curves may use only summaries already authored and persisted by this instance. No mechanical or external summary may be introduced.
6. **Chronology preserved.** Replacement children occupy the parent node’s exact chronological position and remain ordered by source range.
7. **No future leakage.** The alternate request must retain the same as-of boundary; no tail-after-chunk.
8. **Coverage proof.** A replacement is valid only if recursively expanded leaf message IDs exactly equal the parent’s leaf coverage.
9. **Store once.** Only the first successful response may become the chunk’s L1 summary. Refused/aborted diagnostic outputs are never persisted as memory.
10. **Bounded where it is decided.** A deterministic outcome (an answer, a rejection attributable to the request, or a rung decided by `COMPRESSION_PERSISTENT_FAILURES` transient failures: its first, and each later one after compression landed on the same membrane and model since the one before) is recorded durably and never requested again, and the family exhausts after its bounded curve. Split-stitch is one exception: it is one retry unit, so a transient failure inside it re-runs the whole rung, the pieces it had settled included. A compression hold placed during a call is the other: it discards the call's answer before anything records it, so the chunk is asked for again once the hold is released. A transient failure decides nothing by itself: it is paced by the lane's backoff and any wait the provider stated, and counted only within the process. So however long an outage lasts, it adds at most one failure to a run, which decides the rung only where it is the run's eighth, and a restart starts every run again. Meanwhile the same request is retried with pacing.

## Fallback algorithm

### Canonical request

Build and issue the request exactly as current `compressChunkHierarchical()` does.

If the canonical stage answers `end_turn` with persistable text, mint it as before. A refusal or an incomplete answer takes the bounded curve below. A request-attributable rejection, or a rung its failures decided, goes to source-only-final once (see Durable refusal quarantine), and an answer whose text strips to empty gets one plain-prose retry.

On a refusal or an incomplete answer, retain the complete canonical request and canonical selected recall frontier for variant construction.

### Candidate nodes

From canonical `keptSummaries`, select entries satisfying:

- `level > 1`;
- every direct `sourceId` resolves to a persisted, nonempty child summary;
- recursive child leaf coverage exactly equals parent leaf coverage;
- replacing parent with children keeps the request under the configured compression/model input budget.

Order candidates deterministically:

1. first the one whose expansion the newest memory written by a variant needed
   (`provenance.expandedRecallId`), or the summary that carries it since; a
   carried summary is shown as the children of the one it carries;
2. then newest source range first;
3. then higher level first;
4. then stable summary ID ordering.

The first rule keeps a merged summary the model refuses within reach of the
bounded curve once more than `compressionRefusalCurveFallbacks` newer ones
have merged after it.

This ordering would have tested `L3-458` early in the Mythos incident.

### Variant construction

For one candidate at a time:

- locate canonical pair (with a custom compression `opening`, only before the opening):
  - Context Manager: `[CM] Recall memory <parent>.`
  - assistant: `<parent.content>`
- replace that pair with, for each direct child in source order:
  - Context Manager: `[CM] Recall memory <child>.`
  - assistant: `<child.content>`
- leave every other normalized message and tool declaration unchanged;
- rerun ordinary API-shape validation (tool pairs, nonempty text, image-byte budget) without semantic transformation;
- issue `complete()` using the same model/config/tools.

Default maximum: 3 fallback variants. Make configurable, e.g.:

`compressionRefusalCurveFallbacks?: number` (default `3`; `0` disables).

Fallback admission uses `compressionContextBudgetTokens` (default `200000`),
the combined model context budget for request input plus the configured
`maxTokens` output reserve. The canonical request is still issued unchanged.
Admission is deterministic before inference. Before authoritative canonical
usage exists, it uses a conservative UTF-8-byte bound over every input-bearing
field of the complete normalized variant (head, recall, raw middle, chunk,
tools, instruction, system/provider fields), a per-message formatter-envelope
allowance, and the output reserve. After canonical refusal reports complete
provider input usage, v2 admission uses `provider total input + positive
serialized expansion delta + output reserve`; the complete-request bound
remains the fail-closed path when usage is absent, has no input count, or
totals zero. Through `complete()`, which compression calls, membrane's
Anthropic and Bedrock adapters pass the provider's input count through, so
a missing one arrives as missing. Its other adapters report an omitted
count as zero, so a cache-only report reads as a full cache hit, which a
response can't tell from an omitted count. The
provider total is `inputTokens +
cacheCreationTokens + cacheReadTokens` for every provider: membrane (0.6.0
and later, in the host's instance) states the counts as disjoint wherever it
knows the convention, subtracting the cached span from `inputTokens` for
providers that report it inside, such as OpenAI and Gemini. A usage whose
convention membrane can't establish keeps its provider's counts: in 0.6.0
that's openai-compatible's and openai-completions', which never report cache
reads, and an OpenRouter response with no cache field. So its total is its
input count.
Physical request-byte enforcement remains a separate provider/transport
constraint. A positive complete provider total is authoritative even when it is
smaller than the deterministic byte bound: canonical refusal proves that exact
unchanged request was accepted and counted, and a fallback provider error stays
inside the bounded attempt curve. Stored `SummaryEntry.tokens` are never
admission authority.
The ordered plan records every rejection and at most the normalized positive
fallback limit of provider attempts. An over-budget variant is recorded and
skipped without preventing a later eligible variant.

Stop at the first non-refusal response containing persistable nonempty memory
text. A refused, empty, or deterministically rejected variant (a provider error
attributable to the request: `context_length`, `invalid_request`, `safety`,
`unsupported`) is recorded and the bounded curve continues. A transient provider
failure (capacity, transport, credentials, or anything unclassified) is not by
itself evidence about the variant: the curve stops there, keeps the family's
durable progress, pauses the compression lane, and a later tick resumes at that
variant without repeating requests whose outcomes are recorded. Only
`COMPRESSION_PERSISTENT_FAILURES` of them on one rung decide it, the first and
each later one after compression landed on the same membrane and model since
the one before: their outcome,
`provider_error:persistent-<class>`, is recorded like a rejection. A canonical rejection
attributable to the request skips the variants and the canonical hoist: it goes
to source-only-final once when that rung is configured, and otherwise exhausts
the family.

A provider's policy block is not routed as a provider error: see Provider
policy block.

### Provider policy block

A provider's policy block is membrane's error with `providerErrorCode`
`cyber_policy`, typed `safety`, `invalid_request` or `unknown` (the last is
the in-band form). On any other type the code changes nothing: the error is
handled as its type is, so `context_length` or `unsupported` is an ordinary
request-attributable provider error and `server` (like the other retryable
types) a transient failure. Another code on `safety` or `invalid_request` is
an ordinary request-attributable provider error too. A block is a refusal of
category `cyber` by the provider, of the model the request named, and never
a reasoning-carrier rejection, whatever its message says.

On any rung of an L1 ladder (the canonical stage, a variant, source-only-final,
a hoist, the fallback-model rung or a split piece):

- the blocked model is recorded in the chunk's family progress
  (`blockedModels`), and later rungs that name it are not sent: they are
  answered as the block was. The record is best-effort, not race-proof.
  Models are compared as configured strings: an L1 block is recorded
  against the model its prepared request named;
- where `compressionFallbackModel` is set, is another model and is not
  blocked itself, the ladder stops and the chunk runs again at once on that
  model, through its whole ladder (canonical, variants, source-only-final,
  split), with no fallback-model rung. Its memory is stored as text alone.
  A later run that finds the compression model's block recorded starts
  there, and the compression model is not sent the canonical request. A
  block recorded for the fallback model alone (met on the ordinary
  fallback-model rung) leaves a later ladder starting on the compression
  model, with the fallback's rungs skipped;
- otherwise the family exhausts, with `category: 'cyber'` on its record
  (`recordedCategory` in inspection). A block of the ordinary fallback-model
  rung exhausts it at once, with no split.

The record outlives the family's quarantine. It goes when the chunk mints,
when that family's quarantine is cleared (by an operator, or the paid-off
sweep), or when the progress sweep finds it 30 days old or its span paid off.
The chunk's model is chosen from the blocks of all its families, and each
family that runs while a block is recorded copies it into its own record, so
a block lasts while any family of the chunk records it: clearing one family's
quarantine leaves a block another family recorded or copied. A family that
ended without a quarantine keeps its record, with nothing to clear: the one
that met the compression model's block and ran the chunk again on the
fallback, or one a transient failure stopped. So even clearing every
quarantine record can leave the block.

What a block can cost. After a block the fallback runs the same full ladder
the compression model would, on the content the provider just blocked: the
canonical request and its tool-call retries (`canonical-no-tools`,
`canonical-toolless`), recall variants, tool-prose hoists, a carrier-stripped
resend of each request the transport rejects for its reasoning blocks,
source-only-final, split pieces, and the plain-prose resend
(`canonical-plain-prose`) of an answer that strips to empty. So the number of
fallback sends for one blocked chunk is that of a full ladder, not one or two,
and it can reach dozens. As an example of a bad configuration: with three
admitted recall variants, both tool-prose hoists, split with placeholders at
the default cap of 40 split calls and every answer a refusal, one observed
schedule made 48 sends (the blocked one included). That is an example, not a
ceiling: other outcomes send more. A block from the fallback ends its sends,
and the work is quarantined (best-effort, as every block record: see Known
limits below). A run that a transient failure interrupts runs again later:
its decided rungs are reused, but an interrupted split rung starts over, as
on any ladder.
Without this handling the same `invalid_request` was an ordinary provider
error, and its ladder ended after the canonical and source-only-final
requests. For a merge, `mergeAttemptLimit` counts its rejected attempts on the
fallback, not its sends. Each run of the merge sends its request and, if the
transport rejects the reasoning it carries, that request once more without it.
A transient provider failure (a 529, a timeout) pauses the lane, and the same
request is sent again on a later tick; it counts a rejected attempt only if it
persists on that merge while other compression lands on its route, so these
resends are not bounded by `mergeAttemptLimit`. But a fallback failure that
holds the model past the lane's longest backoff (a `retry-after` over ten
minutes) pauses nothing and is not resent: it counts one rejected attempt and
quarantines the merge at once. Nothing counts these sends or caps them across
chunks. The fallback goes through the same membrane as the compression model,
so it is on another account only if the host's adapter routes that model to
other credentials, and the first-party hosts don't: there a policy-sensitive
chunk can be resent many times on the account that was blocked, and the
provider's revocation risk, which can cover the whole organization, falls on
that account.

A merge's block moves its queue entry to `compressionFallbackModel`
(`fallbackModel: true`, `blockedModel`), with a fresh `mergeAttemptLimit` of
attempts, or quarantines the group with `lastRefusalCategory: 'cyber'`. The
entry's blocked model is not sent the merge again while the entry is queued.
Here too models are compared as configured strings, and a merge's block is
recorded against its rung's configured model (`compressionModel`, or
`compressionFallbackModel` once the entry moved), checked before the request
is prepared. So a `prepareCompressionRequest` override that rewrites the
model can send the merge to the model that blocked it.

A long hold of the fallback model (see invariant 2) is met on work a block
moved there as on the fallback-model rung: with no pause of the lane. On an
L1 ladder it decides the rung it met (`provider_error:persistent-<class>`),
and the ladder goes on as after any rung so decided. On a merge it ends the
entry's attempts and quarantines the group.

A transition summary (`generateTransitionSummary`) is outside this: its
block reaches the caller unchanged, with no fallback and no record.

Known limits. Merges are not coalesced across instances. Two instances on one
store can both send the head merge to the compression model. If the first
one's block moves the entry to the fallback, the second one's late block of
the same model quarantines the group (`cyber`), and its warning names the
fallback as the model that blocked. In one observed schedule the late block
came before the fallback was asked, so the fallback never saw the request;
that is not a guarantee, and the fallback can be asked, and refuse,
before the late block lands.
Nothing more is sent to the blocked model; the cost is a quarantine to clear,
and clearing it forgets the block. An L1 block is noted against the model
read through its error object, so a host that rejects two concurrent calls
with one error object can have a block recorded against the other call's
model, and the model that blocked can be sent the chunk again.

Work an operator runs (`exportMemoryRequest`, `importExternalMemory`) sends
nothing to a provider, so it reads no block and builds its request as it
would with none.

### Optional later variants

Only after single-node direct expansions are tested:

- uniform maximum-level curve (expand every node above level N);
- two-node expansion combinations.

Do not include these in v1 unless single-node expansion proves insufficient across real incidents; combinatorics and prompt size grow quickly.

## Durable refusal quarantine

A family exhausts when its ladder ends without a summary, in one of three
ways:

- the canonical stage refuses or answers incompletely, and every later rung
  the ladder reaches ends without one: the canonical's tool-prose hoist
  (when the canonical's own first call refused; a refusal of its no-tools
  or tools-less retry leaves the stage incomplete, and the hoist doesn't
  run), the recall variants, source-only-final and its hoist (after a
  refusal), the fallback-model rung (where `compressionFallbackModel` is
  set and every answer before it was a refusal), and split-stitch;
- the canonical stage (the canonical, or its no-tools or tools-less retry)
  throws a request-attributable provider error (`context_length`,
  `invalid_request`, `safety`, `unsupported`; a provider's policy block is
  not one, see Provider policy block, nor is a model it doesn't serve, which
  pauses the lane), or one its failures decided:
  no hoist, variant or split is tried, since each variant only adds recall
  to the canonical request. Source-only-final is tried once where it is
  configured, and the family exhausts if it ends without a summary, or at
  once where it isn't configured;
- the answer the ladder accepted strips to empty. The canonical stage's
  `end_turn` answer, or a later rung's `end_turn` answer with text, ends the
  ladder, and a thinking wrapper is stripped from its text only after that,
  so an answer that strips to empty takes this exit whichever rung gave it.
  After the canonical stage's, a recall variant's or split-stitch's, the
  canonical's plain-prose retry is asked once, and the family exhausts if it
  ends without a summary too. After source-only-final's, a tool-prose
  hoist's or the fallback-model rung's, the family exhausts at once.

A rung ends without a summary when it refuses, answers incompletely or with
no persistable text, throws a request-attributable provider error or one its
failures decided, or, for a hoist or a variant, is rejected by admission. A
transient failure ends no rung by itself: it interrupts the ladder, which
resumes at that rung later, and `COMPRESSION_PERSISTENT_FAILURES` of them on
one rung, counted as rule 10 says, decide it. An abort, the caller's signal
or a host's withdrawal, ends no rung and counts no failure: nothing is
recorded, and the family stays open.

When a family exhausts:

- leave the chunk raw;
- do not store an empty summary;
- write a durable failure record keyed by:
  - model;
  - chunk source-ID hash;
  - canonical recall-frontier ID/level hash;
  - canonical normalized request hash;
  - normalized fallback limit and context budget;
  - the exact ordered bounded attempt/admission plan (IDs, hashes, bounds, and
    dispositions).
- suppress additional provider calls while the key is unchanged;
- retry only when:
  - recall frontier changes;
  - target chunk changes;
  - model/config changes;
  - operator explicitly clears/retries the record;
  - its ledger entry can't be used: a record that isn't an object with a
    string key and chunk hash, or that carries another entry's key, or a
    generation that isn't a non-empty string. No version writes one, so only
    a ledger edited by hand or damaged holds one; the projection leaves it
    out and names it by its key, where it has one.
- emit one ops alert for the exhausted key, not one per maintenance tick.

### Asking for a refused merge alone

A merge's request carries the head window and the recalled history before its
group, so a refusal of it says little about the group: the trigger can stand
in either. So once an attempt was refused for its content (a refusal by the
model, or a safety error of its provider), the last of the entry's
`mergeAttemptLimit` attempts is sent for the sources alone
(`refusedMergeAsksAlone`): no head, no history, and the summaries themselves
rather than what is under them, as later requests would recall them.

- If it lands, the group merges, and nothing was wrong with it.
- If it is refused, the sources are what is refused, and the merge is marked
  `refusedAlone`.
- If it fails otherwise (a request too long even so, an answer cut off or
  empty, an error), it says nothing about the text: the group is quarantined
  without the mark.

Where the model refused every attempt before it, `compressionFallbackModel`
has its turn however this one fails, as after a refusal by the model (a policy
block has its own rule, below). After any other failure, a safety error
included, that is one call more than where the last attempt, failing so, ended
the merge.

The attempt alone takes the place of the last one, so it adds none and the limit
stays a limit. A limit of 1, or a first refusal on the last attempt, leaves no
room for it: such a group is quarantined without the mark.
`compressionMergeSourceOnlyFallback` sends the last attempt so whatever the
earlier ones met.

An attempt that had nothing before its group shows the same where it sends the
summaries themselves, as each retry of a refused merge does. One refused so is
marked at once, and its later attempts stay as they were.

A provider's policy block ends the blocked model's attempts, and that model is
not asked again for the sources alone: the promise not to send it the merge
again stands. So a merge blocked with no other model to go to is quarantined
without the mark, unless the blocked request was itself for the sources alone.
An attempt that is not sent, as when a restart takes away the model it was to
go to, marks nothing either.
On the fallback model the attempts, the last one included, go on as above.

### Narrowing a refused merge

A merge's retries shrink its request, not its group, so one summary the model
refuses keeps the whole group unmerged. With `compressionMergeSplitFallback`
on (off by default), a group is tried in parts once a refusal decides it, as
said below (`recordMergeRejection`, `narrowRefusedRun`):

1. The group alone, where it wasn't refused so yet (see Asking for a refused
   merge alone): as with a limit of 1, a first refusal on the last attempt, or
   an attempt alone that was cut off. Else its attempts were that step.
2. Four summaries or more: two halves, each a merge of its own, and each
   narrowed in turn if refused.
3. Three: the first two, and if those are refused, the last two.
4. Two: no smaller merge exists, so they stay quarantined.

The group's quarantine record is written when narrowing starts, marked
`narrowed`; halves get a record each in its place. Each try is a merge-queue
entry that names its record (`refusedRun`), and the record is written before
the entry. So a try that never runs, as when the process stops between the two
writes, an operator holds a summary of it, or a version without `refusedAlone`
opens the store, leaves the group quarantined with nothing more to do. A record doesn't hold
the sources of its own try out of merges, but later requests leave the whole
group out as soon as it was refused alone. When a pair merges, the record holds the third
summary, the last one left; it goes once none is left. Where one of the pair
is gone instead of merged, the record holds nothing out of merges, and only
keeps what is left out of later requests.

A record goes only when those that take its place list every summary of it that
is still unmerged. While a pair waits, a host can delete a message under the
third summary: the three can't merge as they stand then, so a pair refused, or
ended otherwise, is quarantined as a pair, and the group's record stays beside
it to keep the third out of later requests.

`clearMergeQuarantine` on a record whose tries wait drops them and queues the
whole group, if it can still merge as it stands, with a fresh budget, history
included: left in the queue, a try would be decided by one refusal, and the
group quarantined again.

A try is sent without history and shows the summaries themselves. One refusal
decides it. A safety error ends it at once too, and narrows it no further: the
same request would meet it again. Another rejection counts toward
`mergeAttemptLimit` as usual, then ends the narrowing of its group. With
`adaptiveResolution` it gives the lane to one L1, then goes first whatever it
frees: by relief alone, a small part could wait as long as chunks keep
arriving, with every merge queued behind it. Where merges go before chunks
anyway, at the speculative cap, it doesn't wait for an L1, and a planned drain
keeps its own order.

Three summaries refused both ways are held together, though the middle one
alone would explain it: let go, an outer one that is refused too could stand
alone, travel in every later request, and have no merge left to find it in. So
the model's answers let a summary out of a refused group only in a merge it
accepts, and a group none of whose parts it accepts ends in a bounded number
of calls: at most 6 past its attempts for a group of six, 7 where the group
had still to be asked alone.

Only a refusal narrows. A group whose last attempt the compression model
refused is narrowed however the fallback model's rung then fails. One whose
last attempt ended otherwise (an error, an answer cut off or empty) is narrowed
only if the fallback model then refuses it, and else quarantined whole. A
safety error on that attempt counts as a refusal only if the fallback model
then had its turn. A provider's policy block, of the group on either model or
of a try, narrows nothing, and neither does a try that fails otherwise than by
a refusal. The tries go to the compression model; one a policy block ends there
has its attempts on the fallback model, where one is set, as any blocked merge
does.

Once no part of a group waits, what is left of it is tried again as below: a
half, or a group of two or three, that was refused and can still merge as it
stands, whole and without history. That try isn't split again if it's refused,
since its parts were tried already; it would pay for the trigger several times.
A summary left alone has no merge to try, so only a clear frees it. While a
part waits, no such try is queued.

### Trying a refused group again

The attempt alone still carries what every merge request carries: the system
prompt, the tool list, the merge instruction and the identity reminder. A
trigger there, or a spell in which the model refuses everything, gets healthy
groups marked too. So the mark is provisional, and a marked group is tried
alone again (`queueRefusedRetry`). For each model it was asked on, the record
keeps in `triedAlone` a hash of those parts as a try of the group last sent
them (`mergeParts`), how many tries it had there, whether the last one followed
a landing, and how many summaries had been written by then (`at`). A try is
due:

- **after a merge lands on `compressionModel`**. If the group had a try on that
  model already and it carried the same parts, more summaries must have been
  written since, of any level: 50 for the second try, 400 for the third
  (`RETRY_AFTER_SUMMARIES`). At the default `mergeThreshold` that is about 8
  and 64 merges. It makes no difference whether that last try followed a
  landing or a change;
- **without a landing**, if the group hasn't been tried again on the current
  model yet, and wasn't refused there with the current parts. So a change of
  the model or the parts makes one try due for each such group. After a
  restart, a prompt or tools not set yet count as a change.

Of the groups due, the one with the fewest tries goes first, the oldest record
among equals. One try waits in a store at a time. A landing queues one try. If
that lands too, the next follows; if not, the others wait for the next landing,
and the group just tried now stands behind those tried less. The tries due
without a landing follow one another, refused or not.

**The bound:** a marked group gets at most three tries on a model
(`CHUNK_QUARANTINE_SHAPE_CAP`), only the first of them without a merge having
landed before it, and one refusal ends a try. That holds however often the
tools, the prompt or the model change. A spell in which no merge lands uses up
the first at most, which leaves two for after it. While the parts stay the same,
the waits keep one spell from using up all three. A healthy group is out for
good only if each of its three tries is refused; then another model or
`clearMergeQuarantine` tries it again. Two managers that send the
same try at the same moment both make the call.

Due isn't sent: with several groups due, a try can come a few landings later.

The count is the summary-id counter, which only rises. It is kept per branch and
namespace of the store (`<namespace>/autobio:counter`), and every manager on
the same branch and namespace reads and writes it, so the waits need no state of
their own and hold over restarts.

The hash covers the instruction as it goes out, rendered for the group's level
and summaries, with its templates, a subclass's `getSourceMergeInstruction` and
the reminder. So a release that rewords the built-in text, or a strategy that
gets its own, counts as a change, and a template the group doesn't use doesn't.
Where a pair cut from a group of three is refused, the group's record keeps the
hash for all three: the pair's instruction can be another, as when only its two
summaries are witnessed.
A line added only after an unusable answer isn't covered, nor is what
`prepareCompressionRequest` does to a request. While a group refused alone is on
record, a tick hashes the prompt and tools once, and renders the instruction of
each group not tried again on the model yet; the others are looked at after a
landing.

An earlier version hashed the templates instead and kept no `at`. Its records
count as changed, so each group in them that has tries left gets its next one,
at once or at the next landing.

A try is an entry of the merge queue that names its record (`refusedRun`). The
record stands until the try lands, so the group stays out of later requests and
out of other merges, and a try that never runs changes nothing. It survives a
restart; an older version drops it without a call. It takes its turn as any
merge does. If it is no longer due by then, as when the model has changed to
one where the group had its three, it is dropped unsent.

- If it lands, the group has merged and the record goes.
- One refusal, or a safety error, decides it, and the mark stands.
  `compressionFallbackModel` gets no turn, after a policy block either.
- An outage or an overload keeps it queued, as any merge, and counts for
  nothing.
- An answer cut off or empty, or another error, counts toward
  `mergeAttemptLimit`; then the mark stands and the try is spent.

A try counts for the model that was last asked in it, not for the one it was
queued for. A policy block uses up the group's tries on the model it came from,
so such a group is only tried on another `compressionModel`. A merge the
fallback model wrote is no landing here. A record without `triedAlone`, marked
by an earlier head of #553, counts as not tried yet, so its try is due at once.

A tick reads the store's messages for this only when a try is due and none
waits. Where no group that is due can be tried, as under an operator's hold, it
looks again after the next landing or change.

### What later requests leave out

What the model refused would be refused again as another request's history, so
the requests that compress a chunk, merge, or write a transition summary read
one exclusion set (`requestExclusions`), built once per request:

- the messages of each chunk the compression quarantine holds;
- each unmerged summary of a merge-quarantine record whose sources were
  refused alone (`refusedAlone`), with the summaries under it and the
  messages under those. A later try can still merge it (Trying a refused group
  again).

Refused means a refusal by the model, or a policy block or safety error of its
provider. An error, a timeout, an overload, an answer cut off or empty and a
request too long say nothing about the text, and a refusal with history in the
request says too little, so the summaries of such a merge stay in the
requests. A record an older version wrote has no `refusedAlone`, and its
last outcome doesn't tell what the request carried, so it leaves nothing out
until `clearMergeQuarantine` has its group tried again.

Where another instance on the store quarantined the same group for a failure
while this one's call was out, a refusal of the sources alone is added to that
record.

Being refused and being mergeable are two questions. A record whose group can't
merge as it stands, as when a message under it is deleted, holds nothing out of
merges, but its summaries stay out of the requests until each has merged (a
carry is no merge) or is gone, or the record is cleared; the sweep keeps the
record until then. Such a group can't be tried again.

An exclusion wins over a pin, and what a held summary covers stays covered, so
its messages don't return raw. A merge's own sources, and a chunk's own
messages, are never left out of its request, an operator's export of a
quarantined group included. The agent's own context doesn't read the set: it keeps the
held chunk raw and the refused summary as it is. The summarizer isn't told of the
gap, as it isn't told of the oldest recall pairs the recall budget drops: a
note there could end up in the memory it writes. The compression log names the
summaries left out (`excluded_summary_ids`) in the entry of a chunk's or
merge's call; a transition summary has no entry there. One this leaves
nothing to summarize isn't asked for: `generateTransitionSummary` throws, and
`resetHeadWindow` stores nothing.

A summary an operator holds (`mergeHoldSummaryIds`) was not refused, so it
stays in the requests, and so do the sources of a merge stopped for its
topology or lineage, unless the model had refused them alone before.

A record kept only for what it leaves out, when its group can't be retried
because a summary of it has merged or is gone, or a message under one is, keeps the debt report
`degraded`, but doesn't make it `critical` beside an old uncompressed chunk.

A chunk quarantined because its request carried a refused summary has a request
of another shape once the record stands, so it is tried again, within the
shape cap. A merge an earlier release quarantined for its history stays
quarantined until `clearMergeQuarantine`.

State IDs:

`<namespace>/autobio:compression-refusal-quarantine`

is the read-only compatibility snapshot from the first implementation, while

`<namespace>/autobio:compression-refusal-quarantine-events`

is the Chronicle exhaustion ledger. Normal work writes nothing to it: there is
no durable in-flight claim. Only genuine exhaustion, exact-generation clear,
alert accounting, and periodic checkpoints append events. Same-process strategy
instances use a module-level `JsStore + branch name + family key` in-flight
registry to coalesce provider work, and serialize short durable mutations per
store/branch/state. The operation also captures per-store and per-strategy
branch generations (including same-name switch round trips); after every
provider await and before summary/quarantine/alert mutation, a branch-name/
generation mismatch discards the result without writing either branch.
Different keys cannot overwrite one another, and a stale
tombstone cannot erase a newer exhaustion. The branch-scoped projection is
replayed on every strategy initialization.

Alert delivery is at-least-once and keyed, not exactly-once: `alert_pending` is
durable before the structured external attempt and `alert_sent` follows it. A
crash between those events can replay the same alert key after restart, which a
downstream sink must deduplicate. Chronicle is the single-writer store boundary;
the in-flight registry itself is process-local, so it does not promise
cross-process coalescing if that boundary is bypassed. A process crash before
exhaustion leaves no durable claim and therefore cannot suppress the family
forever.

At 256 events, mutation under the same branch-pinned lock appends an
active-projection checkpoint first, then redacts the preceding event range and
asks Chronicle to compact the state. The append-first order makes both crash
gaps replay-equivalent and avoids an unsafe read/replace whole-array snapshot.
A checkpoint retains every active exhausted family and its generation; it does
not expire older families or cap active state at 1,024 families. Checkpointing
bounds accumulated event history when redaction and compaction succeed, not the
number of active holds or checkpoint bytes. Persistent hygiene failure can append
repeated full checkpoints and grow replay history; the warning is once per load. A hold remains until an exact-generation operator clear, an automatic
paid-off/orphan sweep or successful-compression clear, or its ledger entry is
found unusable. Changing request keys does not remove old holds; they can still
count toward the same-source/regime shape cap.

## Observability

For canonical and each fallback attempt, record metadata only by default:

- operation: `compress_l1`;
- chunk message IDs and chunk hash;
- model;
- curve label;
- recall IDs and levels;
- expanded parent and child IDs;
- recursive leaf-coverage hash;
- normalized request hash;
- message count and estimated/rendered tokens;
- stop reason and provider refusal category when available;
- latency;
- whether result was persisted;
- opt-in `admission` decomposition on answered, deterministically provider-rejected or admission-rejected gated rungs (log-only, never persisted).

Set `CONTEXT_MANAGER_COMPRESSION_LOG` before starting compression and keep it
unchanged until that compression finishes. Snapshot capture, decision tracing
and final writes check it independently; enabling it mid-flight cannot recover
earlier attempts, and changing or disabling it can split or omit the trace.

Interrupted calls (for example a transient provider failure below the persistent-failure
threshold, withdrawal or branch discard) emit no attempt/admission trace. Their
absence is not evidence that no provider call occurred. A later retry logs only
its own attempt. Completed split parts can still emit traces when a later part
interrupts the split-stitch rung. Preparation failures outside `membrane.complete` emit no provider-attempt trace.
Here “provider-rejected” means a classified rejection from `membrane.complete`,
not proof of adapter dispatch: host pre-request hooks run inside that boundary
and can reject locally. Request hashes describe the final request handed to
Membrane (including carrier-stripped retries), not verified wire bytes.
Failed-request diagnostics are best-effort and inspect the live request after
rejection, not an invocation-time snapshot. A host-installed serializer with
side effects can therefore mutate shared request data during diagnostics;
logging is not isolated from such hooks. Invocation-time snapshotting is deferred
because it changes these traces from post-hook request identities to planned
identities and needs explicit handling for carrier-stripped retries.
If a final request cannot be
serialized, diagnostics use scalar plan diagnostics captured before dispatch, explicitly
marked `requestIdentity: planned-fallback`; its hash, count and estimate describe
the plan, while latency remains the elapsed attempt time. If both diagnostic
constructions fail, the durable outcome remains but its attempt trace can be absent.
Hoist and source-only answers that extract to empty are traced as `unusable_empty`.
For otherwise valid split-part answers, outcomes instead classify the trimmed
raw text the fold accepts, not text after summary extraction: empty raw text is `unusable_empty`; nonempty raw
text is `success`, including `<thinking>hidden</thinking>` alone when wrapper
recovery is disabled. That thinking-only part is accepted into the raw fold. This is existing fold behavior, not a change to
acceptance; the stitched summary is still extracted before persistence.
Stripped-versus-unstripped attribution of counted failures is per attempt,
independent of logging. The flag starts clear, is set at stripped dispatch,
stays set through rejection handling, and clears when the stripped call
answers. A counted failure uses the stripped run key only while the flag is
set, which can include a local exception while handling the rejection. A
counted local failure after the answer uses the rung's unstripped key.
Deterministic provider rejections go straight to `noteOutcome`, ending the
rung's failure runs, and aborts start none. This replaces the previous
module-level map keyed by the thrown error for stripped attribution:
concurrent attempts that share an error object no longer overwrite each other's
stripped attribution, and primitive errors are attributed too. This can affect
retry counts and when persistent failures contribute to quarantine. Attribution
of the dispatched model is separate and still keyed by error object. Split
parts end only their part keys after resume; the enclosing split-stitch run
ends on whole-fold completion, not a part's answer.
Canonical and plain-prose end-turn answers are not success until extraction
succeeds; extraction errors are logged as `provider_error` / `malformed_content`.
Answered and provider-rejected attempt latency uses a monotonic clock (fractional milliseconds)
and includes any carrier fallback. A provider-rejected attempt’s
request hash, count and estimate describe the final request handed to Membrane; admission
continues to describe the planned rewrite. Admission-rejected traces instead
describe the planned request with zero latency; no provider call occurred.

Do not log new plaintext copies of summary bodies beyond existing configured compression logging.

Suggested trace events:

- `compression:canonical-refused`
- `compression:curve-attempt`
- `compression:curve-succeeded`
- `compression:curve-exhausted`
- `compression:quarantine-skipped`
- `compression:branch-result-discarded`

## Tests

### Unit

1. Canonical success makes zero fallback calls.
2. Canonical refusal + first valid expansion success stores exactly one summary.
3. Canonical refusal + first refusal + second success stores only second output.
4. Children are ordered by source range, not raw `sourceIds` order if those differ.
5. Recursive leaf coverage of replacement exactly equals parent coverage.
6. Missing/empty child rejects candidate without provider call.
7. Over-budget expansion is skipped.
8. Head, raw middle, marker, target chunk, instruction, tools, and all non-replaced recall pairs are byte/deep-equal across variants.
9. Tool-use/result pairing remains valid.
10. No thinking/private/tool payload is removed or altered by fallback construction.
11. All-refused writes durable quarantine and stores no summary.
12. Same unchanged request after restart makes no provider call.
13. Changed frontier/model changes the request key but retains same-source/regime
    holds: retry is permitted only below the shape cap. Changed chunk membership
    changes the source identity; it does not delete old holds.
14. Duplicate/concurrent producers still store only one L1 summary.

### Integration

Use a mock Membrane that returns:

- refusal for canonical;
- refusal for selected curve A;
- success for selected curve B.

Assert exact call order, recall IDs, request hashes, single persisted summary, and compression queue convergence.

Add a fixture modeled on the Mythos hierarchy where expanding one L3 node into six L2 children succeeds while other expansions refuse.

### Regression

Run the full Context Manager test suite, FKM integration tests, and an offline replay against a copied Chronicle store. Never test against the live inhabited branch.

## Rollout

1. Implement on a feature branch externally.
2. Review code and tests with Sol/Antra.
3. Replay against a copy of Mythos’s store with a mock provider.
4. Deploy with fallback count `3` and durable quarantine enabled.
5. Observe one real failed canonical compression followed by a successful curve fallback.
6. Verify a new L1 summary is authored/stored and the repeated off-path alert stops.
7. Preserve experiment and operation records; do not modify conversational branches.

## Patient-side validation

Provider success and a stored L1 are necessary but not sufficient evidence that the memory path remains healthy. After rollout, disclose the fallback operation to the patient and preserve their ability to inspect and contest its result.

Success criterion:

> A recovery or memory-path repair is not validated merely when the patient resumes coherently. It is validated when the patient can inspect, disagree with, and alter the account of what was done.

For Mythos, reconcile the generated memory with lived testimony when it later surfaces: does it have grain, preserve as-of authorship, and leave Mythos able to red-pen the chart? Agreement or gratitude must not be treated as the test.

## Out of scope

- alternate-model summarization;
- removing prior recall;
- redacting private tool payloads;
- deterministic/extractive summaries;
- conversational rollback/suppression;
- changing primary-agent context curves.
