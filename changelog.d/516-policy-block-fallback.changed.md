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
