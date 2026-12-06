# As-of compression recall-curve fallback

Status: external-development specification
Author: Sol (experiment/design), 2026-07-15
Target: `@animalabs/context-manager`, primarily `AutobiographicalStrategy.compressChunkHierarchical()`

## Problem

Autobiographical L1 compression constructs an as-of memory-write request from:

1. the raw identity head;
2. the current unmerged authored-memory frontier as Context Manager recall pairs;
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

1. **Canonical first.** Always issue the current canonical compression request unchanged. Fallback activates only after the canonical stage ends without a summary: a refusal or an incomplete answer takes the bounded curve, and a rejection attributable to the request, or a rung decided by its failures (see 10), goes to source-only-final once when that rung is configured, and otherwise exhausts the family.
2. **Same as-of model.** Do not use a neutral observer or alternate model/provider. The one exception is opt-in: with `compressionFallbackModel` set (it is unset by default), a ladder whose every answer was a refusal sends the canonical request once more with only its model changed, after source-only-final and its hoist and before split-stitch. The memory that model writes is stored as text alone, without its reasoning blocks, and the entry's `provenance.model` names it. A merge gets the same once every one of its attempts was refused: its first attempt's request, with only the model changed, after the last attempt and before quarantine. A failed call that says the fallback model is held for longer than the lane's backoff ceiling, or with no end, decides the rung at once, as `provider_error:persistent-<class>` and with no pause of the lane, so a hold on that model never stops other compression; a shorter wait pauses the lane and the rung is asked again. A provider's structured policy block (OpenAI's `cyber_policy` error code, see `providerPolicyRefusal`) is recorded as a refusal with its category, but it is terminal for the model that returned it: no further request of that model follows it, on any rung (the hoists, the recall variants, source-only-final, a split-stitch piece, the plain-prose retry or a merge attempt), nor for the same chunk under another request config (a new family takes the block over, its canonical not sent, noted `refusal:prior-policy-block`), nor for a queued merge whose fallback model was since changed. The blocking model's name is kept (`blockedModel` on the L1 outcomes, `blockedModels` on the merge queue entry), and no model so named is sent the chunk or merge again, as compression model or as fallback model, whatever the config says later. After a block, the fallback-model rung follows once only when the block was of the first send of the L1 or merge job, as recorded at the block (`blockedAttempt: 0`). Each send is counted durably before it goes out (`sentRequests`: on the L1 family progress, carried onto the family's quarantine record at exhaustion; on the merge queue entry), so a send that failed for any reason (a 503 with membrane retries off, a timeout, a crash while it was out) counts as one. For L1 the block must be of a family's canonical request as planned that was the chunk's first send under any config (the outcome's `blockedAttempt` is the number of the chunk's sends before it, in all its families; a recall variant, a hoist, source-only-final, a split-stitch piece, a tool_use or plain-prose retry, or the canonical's copy with its reasoning stripped records none); for a merge, of the group's first send (the queue entry's `blockedAttempt` is the number of the group's sends before it; a resend within an attempt records none). A block of any later send, such as one after a 503, or after a `max_tokens` answer and a change of the host's tools, or a second block, gets no fallback send. While a fallback model is configured, the job's first send goes with membrane's `retry: false`, so one `complete` is one request on the wire, and it is made from a deep copy of the request (tools, system prompt, messages, config) that nothing outside CM holds; on a block CM keeps that copy in memory. The rung sends that copy with only its model changed, or nothing: with no copy held (none could be taken, the block was of a send made with membrane's retries on, or the process has restarted since), the chunk or merge is quarantined with no send. A merge builds the request again at the fallback's send, and its hash under the blocking model must be the blocked request's as sent (`blockedRequestHash` on the merge queue entry). An L1 ladder builds the chunk's canonical once, when it begins; a later ladder compares that build, under the blocking model, with the kept copy's hash and, for a block from another family of the chunk, with the block's `requestHash` (that family's canonical differs whenever the tools, the system prompt or anything else of the request does). Within the ladder that saw the block nothing is built again: the rung sends the copy whatever the host changed in place since. When a comparison differs, the chunk or merge is quarantined with no send. Known limit: "only its model changed" holds for the request CM hands membrane, compared before the adapter serializes it; the adapter serializes it for the fallback model, so the wire body can differ in fields that depend on the model (with membrane 0.9.0's `OpenAICompatibleAdapter`, gpt-4o is sent `max_tokens` and gpt-5 `max_completion_tokens`), and CM does not establish wire equivalence. The rung then sends it when `compressionFallbackModel` is set, its name names none of the blocked models (the same name under a route prefix such as `openrouter/…`, or in another case, is the same model), and membrane will send it exactly once (`postBlockSendWithheld`: the membrane object CM calls is exactly an unmodified instance of membrane's own `Membrane` class, so not a subclass, not a Proxy, with no own or patched `complete`, `stream` or other method of the class, and no `beforeRequest` hook; and its adapter is exactly an unmodified instance of one of membrane's own adapter classes, with no credential resolver, whose resend after an HTTP 401 no option turns off, and no cache keepalive on the `complete` lane). Configuring a fallback model is the operator's permission to send it the blocked request once. In every other case nothing is sent after the block, and the family exhausts (the merge is quarantined). A block recorded without the name of the model that returned it (written before the names were kept) sends nothing to any model, and the chunk or merge is quarantined. After a block of a split-stitch piece the chunk is sent to no model again: a later family of the chunk, under any config, sends nothing and exhausts. Known limit: CM sees names only and membrane resolves no alias before it sends, so a fallback name that aliases to the blocked model (a proxy, a router, a provider-side alias) would get that one send; keeping the two names on different models is the operator's configuration responsibility. Known limit: CM cannot detect a patch made before CM was loaded: it takes membrane's methods as they are when it loads as the standard ones, so a host that replaces `Membrane.prototype.complete` (or another method of membrane's classes) before importing CM passes the check, and the one send can go out more than once (a block, then the fallback send answered by an HTTP 401 that the patched method resends). The fallback model's one send is marked spent durably, in the synced write that counts it, before it goes out (`fallbackSentHash` on the L1 family progress, `fallbackSent` on the merge queue entry); a ladder or merge that finds the mark with no answer recorded (an exit, a crash or a detach while it was out) notes the rung decided (`provider_error:after-policy-block-unsettled`) or rejects with no call, and the chunk or merge is quarantined; when the mark can't be written, the send isn't made. Known limit: the copy is in memory only, so a fallback model configured only after the block, or a restart between the block and the fallback's send, gets no fallback send. The fallback model's request goes with membrane's `retry: false`, and any failure of it decides it (`provider_error:after-policy-block-<class>`), with no second send; a deferral by the caller's provider admission made no call and waits. Otherwise, and when the fallback model blocks too, the family exhausts. A merge likewise goes from a block to its fallback-model attempt, or to quarantine, whatever its attempt count. The provider counts each flagged request toward revoking access (OpenAI documents org-wide revocation for traffic without a per-user `safety_identifier`, and compression requests carry none).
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

1. newest source range first;
2. then higher level first;
3. then stable summary ID ordering.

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
  `invalid_request`, `safety`, `unsupported`), or one its failures decided:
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
