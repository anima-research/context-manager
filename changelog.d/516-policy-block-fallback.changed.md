- A provider's policy block of a compression request (membrane's error with
  `providerErrorCode` `cyber_policy`, typed `safety`, `invalid_request` or
  `unknown`) is now a refusal of category `cyber`, not a provider error or a
  transient failure (#516). The blocked model is not sent that chunk or merge
  again (best-effort, kept with the chunk's ladder progress, through its
  quarantine until an operator clears it, or on the merge's queue entry),
  and the work goes to `compressionFallbackModel` on its normal
  ladder. With no fallback, a fallback equal to the blocked model, or a
  fallback that blocks too, the work is quarantined: an L1 record's
  `recordedCategory` and a merge record's `lastRefusalCategory` read `cyber`.
  A model's own refusal is handled as before.
