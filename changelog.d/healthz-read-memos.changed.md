- `getCompressionDebt` (asked on every `/healthz`) no longer rescans every
  chunk for the held-back edge while the chunk list and store order are
  unchanged, and one compression shares a single read of the persisted
  summary list per slot head (`findExactL1`,
  `persistedCanonicalSummariesById`) instead of re-reading it whole.
