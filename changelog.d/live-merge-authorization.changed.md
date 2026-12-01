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
