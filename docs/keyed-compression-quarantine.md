# Selected L1 compression-quarantine waiver

This optional **library capability** inspects an already loaded strategy and
waives one observed L1 refusal hold. It is not an operator transport, an
authorization boundary, a scheduling command, or a coverage receipt.

```ts
import { isKeyedCompressionQuarantineStrategy } from '@animalabs/context-manager';

const strategy = manager.getStrategy(); // the existing loaded instance
if (!isKeyedCompressionQuarantineStrategy(strategy)) {
  throw new Error('Keyed L1 quarantine capability unsupported');
}
const view = strategy.inspectCompressionRefusalQuarantine({ key: operatorSelectedKey });
if (view.status !== 'ok') {
  throw new Error(`Quarantine unavailable: ${view.status}`);
}
// Use the full key obtained from explicit operator selection.
const selected = view.records.find((record) => record.key === operatorSelectedKey);
if (!selected || !selected.selectable || selected.generation === null) {
  throw new Error('Selected record is unavailable or unsupported');
}
const intent = {
  key: selected.key,
  expectedGeneration: selected.generation,
  expectedBinding: view.binding,
};
// Retain this intent, never automatically choose the first record.
```

After separate operator confirmation, on that same loaded instance:

```ts
const result = await strategy.releaseCompressionRefusalQuarantine({
  ...intent, // revalidate confirmation and instance before submitting this retained intent
});
```

The host must validate confirmation, instance identity and operation intent;
these library tokens are neither credentials nor proof of human consent.
Never fall back to `clearCompressionRefusalQuarantine()` on an unsupported
strategy: that legacy library method accepts an omitted key meaning all.

## Inspection

`inspectCompressionRefusalQuarantine({ key?, limit? })` is synchronous and
metadata-only. It uses the existing native projection without a maintenance
tick, paid-off sweep, repair, provider request, or journal write. Calling it
before initialization, after detach, or after an uninitialized branch change
returns `branchUnavailable`. A failed/malformed read returns `unreadable`,
not an empty list, with coarse `reason: 'store-read'` (the store threw) or
`'ledger-entry'` (stored data failed validation). Store error text is never
returned; unexpected projection/programmer errors propagate. Inspection
refuses events since the latest checkpoint whose replay-relevant fields are
damaged (a non-string key, an unusable target generation, an unusable claim or
exhaustion record) and never rewrites them. It does not validate every field:
a clear or alert event whose key matches no active hold is skipped, so a clear
whose key was damaged to another string is ignored, and an `alert_pending`
without an event id is ignored. `ok` is not an integrity certificate for the
ledger.
A later native hygiene pass can checkpoint the tolerant projection that the
gate enforces, removing ignored damage; damage in a retained hold may still
fail strict inspection afterwards. A checkpoint supersedes preceding active state and the legacy snapshot;
that snapshot is no longer read or validated, but is not rewritten or deleted.
Later legacy exhaustion events can still reference pre-checkpoint claims, whose
records are resolved and strictly validated; damage there can make inspection
and release unreadable.
Below 256 ledger events, ignored damage can leave inspection and keyed release
unreadable indefinitely. Neither restart nor legacy clear-all guarantees repair; initialization alert
delivery or a clear can trigger hygiene if its appended events reach the threshold.
There is no immediate repair operation in this API. Do not use legacy clear-all
as a repair fallback: it can waive holds while leaving inspection unreadable.

- The default list limit is 50, valid range 1–100. Records sort by full key.
  `complete: false` means the selection was truncated; `totalRecords` is the
  entire projected active record count, **not distinct chunks/spans**. This
  first version has no page cursor; an exact full-key query can inspect a
  known key outside the bounded list. Do not claim exhaustive enumeration
  when `complete` is false. Projection still reads the native ledger in full;
  this bounds output entries, not ledger I/O or total string bytes.
- With `key`, `complete` refers only to that exact-key selection, not to the
  full quarantine. An absent key returns an empty selection with the actual
  `totalRecords`. Invalid keys/limits return `invalidSelection`.
- `generation` is the actual active exhaustion event id, or the actual claim
  id in the older claim/exhaustion format. Checkpoints preserve that identity.
  Legacy snapshot-only lineage has `generation: null`, `selectable: false`.
  Invalid key/source digests make strict inspection unreadable. Missing or
  malformed family identity is `null` and unselectable; native release refuses
  it as `unreadable` before any write. There is no synthetic generation upgrade,
  family inference or schema repair. Legacy lineage remains `unsupported`.
- `binding.loadId` is opaque and local to a committed strategy load. It binds
  the store, namespace and branch lifecycle, not the conversation head. A
  normal append leaves it valid; reinitialize, detach, manager branch switch
  (including away-and-back) or strategy replacement invalidates it. As with
  native branch fencing, an unobserved direct store switch away-and-back
  outside ContextManager is not detected; use the manager lifecycle.
- **Raw store-handle switches are outside the guard.** The binding checks see
  switches the manager makes (`switchBranch`, `fork`, `setStrategy`, `close`)
  and a branch change their own branch reads observe. A switch of the raw
  store handle that the manager does not track is not covered: for example a
  store adapter whose `currentBranch()` moves the handle to another branch and
  returns the branch it read before moving, then moves back. A progress write
  or tombstone can then land on the other branch while every check passes,
  and the post-write reread can be redirected the same way: it reads whatever
  branch the handle is on, not necessarily the bound branch. With such an
  adapter `released` says only that the reread it was given no longer showed
  the selected generation; it does not prove the bound branch was cleared, and
  neither `released` nor an uncertain failure says that no other branch was
  written. Hosts that switch the raw handle themselves must do it through the
  manager, or not while a quarantine call is running.
- Source ids are recorded membership if present, otherwise an exact hash
  match to a loaded chunk, otherwise `null`/`membership: 'unknown'`.
  `loadedChunkMatch` separately says whether an exact chunk is loaded now;
  false does not prove the source is gone or ineligible. Malformed recorded
  membership or a source-hash mismatch is unreadable, not an empty span.
- Family key, canonical request hash, frontier hash, recorded model, creation
  time and the small numeric/boolean profile are included only as recorded.
  Known native digest fields (key, source, family, canonical/frontier and
  outcome request hashes, including sibling keys) use lowercase 64-hex SHA-256.
  Invalid optional digest metadata becomes `null`; invalid key/source digests
  make inspection unreadable. Missing profile booleans are `null`, not
  retroactively defaulted. Request config, tool arguments, instructions, raw
  response/error bodies, thinking and signatures are not projected as fields.
  **Trust boundary:** free-form configured/recorded models, source message IDs
  and opaque native event/claim IDs are trusted metadata, not digest fields.
  This allowlist is not a sanitizer for an arbitrarily edited/corrupted ledger
  and cannot guarantee redaction of unknown credentials placed in metadata
  (even a valid-looking digest can contain sensitive data). An untrusted export
  boundary must omit free-form fields rather than rely on this inspection.
- Only bounded normalized outcome/stop-reason labels and recorded request
  hashes are returned. Unrecognized labels become `unknown`/`null`, not copied
  arbitrary text. There is no inference from the latest aggregate or topics.
  Outcomes/source ids/sibling keys are capped at 32/100/100 respectively,
  with independent completeness flags. `sameSourceRecords` includes this
  record and all currently observed same-hash siblings, regardless of limit.
- `countsTowardShapeCap` uses the native gate's shared predicate: current
  accounting version and current source-only/tool-prose fallback configuration,
  within this record's source-only request-hash regime. `sameRegimeRecords`
  counts all same-source records in that regime, including this one, regardless
  of output limit; it is zero when this record does not count. Different stored
  source-only request hashes are separate regimes, just as at the gate. No
  request is reconstructed to predict a future request hash. These fields describe historical regimes, not the current prepared request.
  With source-only fallback enabled, changes to prompts, tools, model or other
  request inputs can make today's hash differ: multiple historical regimes can
  report true even though the gate would count only today's matching regime.
  One exception: where `KnowledgeStrategy` gives a chunk another prompt because
  it knows a tool's current name, the gate checks the request with the former
  prompt too. A hold on either stops the attempt, and the records of both
  regimes count together toward the cap, each once, so no single
  `sameRegimeRecords` shows how near the cap such a chunk is.
  Do not present true as proof that a waiver changes today's cap. Neither field
  establishes future eligibility (exact-key/family holds can also apply).

`configuredModel` is this strategy's current configured compression model;
`recordedModel` belongs to the historical record. Neither establishes an
actually used upstream model. `recordedProvider`,
`configuredProvider` and `configuredCredentialAlias` are explicitly `null`:
this strategy has no authoritative stored correspondence for them.
`recordedCategory` is `cyber` on a record that a provider's policy block
ended (membrane's error with `providerErrorCode` `cyber_policy`, typed
`safety`, `invalid_request` or `unknown`), and `null` otherwise: no other
provider refusal category is retained in these native quarantine outcomes.
Surface `cyber` as the reason the family ended. Clearing such a record ends
that family's record of the block, and no more. The chunk's model is chosen
from the blocks of all its families, quarantined or not, and each family that
runs while a block is recorded copies it into its own record. So the chunk
goes to the blocked model again only once no family of it records the block.
Clearing one family's record leaves the block while another family records
it. Clearing every quarantine record of the chunk, or all records, need not
end it either: a family that ended without a quarantine keeps its record, and
has nothing to clear. That is the family that met the compression model's
block and handed the chunk to `compressionFallbackModel`, or one that copied a
block and then stopped on a transient failure. Its record lasts until the
chunk mints or the progress sweep drops it (30 days after its last write, or
once its span is paid off). For example, where the compression model and the
fallback both block, only the fallback's family is quarantined; after
clearing all, inspection shows no record, but the next run goes to the
fallback, not the compression model. A host with a separate compression route
must supply its own nonsecret configuration and actual-request observations
later, without pretending configuration is actual use or correlating an
unrelated call.

## Compare-and-release decision table (host contract)

| Result | Meaning / host action |
| --- | --- |
| `released` | Exact key/generation was cleared under the native lock, and the strict reread no longer shows that generation (the reread reads the branch the store handle is on; an adapter that hides raw handle switches can redirect it, see above); includes key, generation, and observed `remainingRecords`. Record the acknowledgement; no inference of coverage or provider work. |
| `stale` | Branch/namespace/load binding or active generation differs. No mutation. Reinspect and obtain new intent, never auto-reselect. |
| `not-held` | No active record for this full key under the matched binding. No mutation. This is **not** acknowledgement of an earlier uncertain operation. |
| `unsupported` | Selected lineage has no trustworthy native generation. No mutation, no fallback writer or legacy clear. Capability absent is also unsupported at the host boundary. |
| `unreadable` | Authoritative projection could not be read/validated before writes. Coarse `reason` distinguishes `store-read` from `ledger-entry`, without store error text. No mutation. Surface failure, not an empty quarantine. `ledger-entry` can persist below 256 events; restart and clear-all are not repair operations. |
| `branchUnavailable` | Strategy has no current committed load, or branch currency cannot be established. No mutation. Resolve lifecycle rather than retrying against another instance. |
| `invalidSelection` | Missing/empty/partial/wildcard/all key, absent generation/binding, or invalid inspect bounds. No clear-all interpretation. |
| Rejected promise / exception | Unexpected projection or mutation-path failure, potentially before any write or after a landed write. Preserve intent as **uncertain**. Do not fabricate `released` from a missing key or automatically resend. |

Comparison and mutation run together inside the existing in-process
`withCompressionStateLock`, keyed by JsStore, branch and native quarantine
state id. They do not perform a host precheck followed by the old method.
The invocation snapshots caller input before waiting. Like existing native
writers, this is **not** a new cross-process/multi-store transaction or
exactly-once receipt protocol; independent writers outside that lock are not
newly serialized. Hosts must retain the native single-writer ownership model.

On a match the operation first forgets **all progress for that family**,
then appends one native targeted `clear` event with additive
`reason: 'operator-waiver'`, runs native checkpoint hygiene under the same lock,
syncs and strictly rereads before acknowledging. If that reread still shows
the selected generation active, the call throws (uncertain) rather than
returning `released`. Old event
readers ignore the extra reason and use the unchanged target identity. There
is no registration/strategy/schema or dependency change. Normal future native
checkpoints can discard tombstones: this is not a permanent operation ledger.
Shared native checkpoint hygiene runs at 256 ledger events for existing
exhaustion, legacy clear and sweep callers as well as selected waivers. On
strict validation failure it checkpoints the tolerant projection enforced by
the gate; ignored entries are discarded, not archived as forensic evidence.
The tolerant ledger reader logs dropped-key prefixes (12 characters), once per
key per load; unusable legacy snapshot records can be silently skipped. Checkpoints
preserve every enforced hold, including more than 1,024 records, without
slicing or a new byte bound. Store/mutation failures still throw; hygiene failures or
mid-pass loss of currency are logged once per load; work already stale on entry
is skipped silently. Inspection output bounds do not bound
ledger I/O or checkpoint bytes. Native generations survive checkpoints,
including interruption between redaction and compaction.
A failure during progress, append, checkpoint, sync or postread throws. A progress-only
partial write can leave the hold standing but remove its old ladder answers.

Only this active shape leaves the shape-cap count. Retained exhaustion history
does not count. Other keys, including same-source and same-family siblings,
remain held; **family** progress can be shared with those siblings and is
forgotten nonetheless, exactly as in the native legacy clear. No promise is
made that a particular chunk becomes eligible, that one provider POST follows,
or that a whole fallback ladder, provider retries or other work is isolated.
Changing the global model affects other normal compression too.

The next ordinary alarm check on the same live, already-open episode retains
siblings with matching persisted raw chunk records and eventually reports the
observed record count on its existing interval. The existing sweep treats a
missing chunk record as orphanhood and may clear a sibling even if its source
span remains raw; the raw-span alarm is not guaranteed in that case. When a
waiver-request episode reads empty it ends once,
without saying coverage/debt was paid. The optional status/callback field is
`clearReason?: 'quarantine-empty' | 'operator-waiver-requested'`, set only on
the episode-end callback. The latter means this live instance knows a waiver
was requested, even if its write was uncertain; it is not a release receipt.
Generic empty, legacy clears, other-instance clears and absent/unknown reasons
are always neutral: zero means no held records, not debt paid. The native
sweep also removes orphan holds, so even sweep-driven empty is not a coverage
receipt. Existing count/keys/spans callbacks remain compatible. Release does not drive a background tick
or call the alarm handler. Episode state is not persisted; reopen-before-first-
alarm and the native paid-off sweep's other limitations are unchanged.

## Boundaries and related work

Waiver acknowledgement, native attempt, provider refusal/admission failure,
L1 commit/coverage and debt/fit are separate observations. Native scheduling,
admission, fallbacks, containment and automatic coverage clears remain
responsible for what happens next. This API neither repairs liveness nor
asserts semantic fidelity. There is no merge-hold release, model override,
message deletion, summary import, topology repair, new account or grant.

Context, not endorsements or fixes in this change:
[CM #373](https://github.com/anima-research/context-manager/issues/373)
(shape cap), [#390](https://github.com/anima-research/context-manager/issues/390)
(paid-off sweep), [#377](https://github.com/anima-research/context-manager/issues/377)
(alarm episodes), [#415](https://github.com/anima-research/context-manager/issues/415)
(liveness), [#456](https://github.com/anima-research/context-manager/issues/456)
and [#447](https://github.com/anima-research/context-manager/issues/447)
(history/split-stitch), [#369](https://github.com/anima-research/context-manager/issues/369),
[#474](https://github.com/anima-research/context-manager/issues/474) and
[#461](https://github.com/anima-research/context-manager/issues/461)
(removal/debt/trackers), [#463](https://github.com/anima-research/context-manager/pull/463)
and [host #617](https://github.com/anima-research/connectome-host/pull/617)
(compression-route observability); [host #604](https://github.com/anima-research/connectome-host/issues/604)
is field context only, and [host #277](https://github.com/anima-research/connectome-host/issues/277)
reminds consumers not to label record counts as chunks.

A future host companion must resolve the actual AF-owned loaded strategy,
feature-detect this capability, fence instance + intent + uncertain ACKs and
use its existing local authorization policy. AF alignment must be proposed
separately if its public API/dependency profile cannot expose that instance;
no dependency floor or release version is invented here. There is no new
shared HTTP/WebUI/MCP/model-tool mutation surface in this library change.
