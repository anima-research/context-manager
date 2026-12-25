- `AutobiographicalStrategy`, and `KnowledgeStrategy`, which extends it, no
  longer send the summaries of a quarantined merge that was refused for its
  content in the requests that compress a later chunk, merge later summaries,
  or write a transition summary (`generateTransitionSummary()`). Each of
  those requests still recalled them and could be refused in turn, so one
  refused merge could quarantine every merge after it. They now leave out
  those summaries, with the summaries and messages under them, also where a
  pin would show one of those raw, as they already leave out a chunk the
  compression quarantine holds. The agent's own context doesn't change. The
  request says nothing of the gap; the compression log's entry for a chunk's
  or merge's call names the summaries (`excluded_summary_ids`).
  - Refused means a refusal by the model, or a policy block or safety error
    of its provider, on any attempt; the merge-quarantine record keeps that
    as `contentRefused`. The summaries of a merge that only failed otherwise
    (an error, a timeout, an answer cut off or empty, a request too long)
    stay in the requests, and so does one held with `mergeHoldSummaryIds`.
  - A summary is left out until it merges, is gone, or the record is cleared,
    also where its group can no longer merge as it stands, as after a host
    deletes a message under it. So such a record now stays until none of its
    summaries is left unmerged; before, it went once one of them had merged
    or was gone.
  - `generateTransitionSummary()` returns an empty string, and makes no call,
    where leaving such summaries out leaves it nothing to summarize.
- This begins once a merge over the refused summary is quarantined. Until
  then later chunks still recall it. Without `compressionSourceOnlyFallback`
  or `compressionSourceOnly`, they can all be refused and quarantined before
  such a merge is tried, as before this change.
- **Upgrading:** a record an earlier release wrote tells only how its last
  attempt ended. Where that was a refusal, a policy block or a safety error,
  later requests leave its summaries out from the first open; where it was
  anything else they stay in, though an earlier attempt may have been
  refused. `clearMergeQuarantine()` without a key has every quarantined group
  tried again: one that is refused again is held again, and the merges tried
  after it leave it out. A chunk quarantined because its request recalled
  such a summary now has a request of another shape, so it is tried again
  without a clear, up to `AutobiographicalStrategy.CHUNK_QUARANTINE_SHAPE_CAP`
  quarantined shapes in its request regime.
