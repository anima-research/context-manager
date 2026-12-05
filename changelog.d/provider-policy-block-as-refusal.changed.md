- A provider's structured cybersecurity policy block of an L1 or merge
  compression request (OpenAI Responses' `cyber_policy` error code, typed by
  membrane as a `safety`, `invalid_request` or `unknown` error carrying that
  exact code) is now handled as a model
  refusal with the category `cyber`, as an Anthropic `cyber` refusal already
  is: the same rungs, attempt limits, `compressionFallbackModel` rung and
  quarantine, with no extra attempts. It was a provider error before. Other
  `safety` and `invalid_request` errors are unchanged, and the message text is
  never read. A merge's `merge:disposition-rejected` log event now names a
  refusal's category (`refusal_category`). With membrane 0.9.0, a block
  returned as an HTTP 400 arrives as `invalid_request` with the code, and a
  block reported in-band (an HTTP 200 body or a stream error frame) arrives
  as `unknown` with the code; both are handled this way. The exact code is
  the only trigger: an `unknown` error without it stays a transient failure.
- A refusal's category is now kept in the durable quarantine records: each
  L1 quarantine outcome that is a refusal records it (`refusalCategory`), and
  the keyed quarantine inspection reports it per outcome and as
  `recordedCategory` (it was always `null`; it is set only when every
  refusal outcome in the record recorded the same category, so a refusal
  with none makes it `null`); the per-outcome `refusalCategory` is optional
  in the type, so producers written before it still conform; a merge quarantine record keeps
  the last refusal's (`lastRefusalCategory`), which its `merge:quarantined`
  log event and warning carry. This applies to model refusals generally, not
  only to policy blocks. Records written before keep no category.
