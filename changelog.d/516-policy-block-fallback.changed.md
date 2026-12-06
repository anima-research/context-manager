- A provider's policy block of an L1 or merge compression request
  (membrane's error with `providerErrorCode` `cyber_policy`, typed `safety`,
  `invalid_request` or `unknown`) is now a refusal of category `cyber`, not a provider error or a
  transient failure (#516). The blocked model is not sent that chunk or merge
  again, best-effort, while the block is recorded, and the work goes to
  `compressionFallbackModel` on its normal ladder. With no fallback, a
  fallback equal to the blocked model, or a fallback that blocks too, the
  work is quarantined: an L1 record's `recordedCategory` and a merge record's
  `lastRefusalCategory` read `cyber`. A model's own refusal is handled as
  before, and so is a transition summary (`generateTransitionSummary`, as
  `resetHeadWindow` asks for one): its block reaches the caller unchanged,
  with no fallback, and the next one goes to the compression model again.
  - **How long the block is recorded.** For an L1, with the chunk's ladder
    progress, through its quarantine. It ends when the chunk mints, when that
    family's quarantine is cleared (by an operator or by the paid-off sweep),
    or when the progress sweep finds the record 30 days old or its span paid
    off. For a merge, on its queue entry, until the entry leaves the queue.
    Clearing a merge's quarantine forgets the block, and the group is sent
    to the configured models again.
  - **What a host sees.** The in-band block (typed `unknown`) no longer
    pauses the compression lane: the work moves to the fallback or is
    quarantined. A merge moved by a block gets `mergeAttemptLimit` attempts
    on the fallback, not the single fallback attempt given after refusals.
    A long hold of the fallback model on work a block moved there pauses no
    lane, as on the fallback-model rung: it decides the L1 rung it met, and
    quarantines the merge at once.
    An L1 or merge the fallback writes stores no reasoning blocks
    (`responseContent`), since the fallback signed them.
  - **Persisted state.** New optional fields: `blockedModels` in L1 family
    progress, `blockedModel` on merge queue entries, `category` on L1
    quarantine records and `lastRefusalCategory` on merge quarantine
    records. Older versions ignore them, so an L1 can be sent to the blocked
    model again at once, and they may drop the fields on a rewrite. An older
    version reads a merge a block moved (`fallbackModel` with its attempts
    reset) as on its one fallback attempt, and sends that request to the
    fallback up to `mergeAttemptLimit` times before the quarantine.
