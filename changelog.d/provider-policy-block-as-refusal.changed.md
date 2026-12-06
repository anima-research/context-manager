- A provider's structured cybersecurity policy block of an L1 or merge
  compression request (OpenAI Responses' `cyber_policy` error code, typed
  by membrane as a `safety`, `invalid_request` or `unknown` error carrying
  that exact code) is now recorded as a refusal with the category `cyber`,
  and it is terminal for the model that returned it: nothing more is sent
  to the blocked model after the block. (The block can follow earlier sends
  of the same job to that model, such as a 503 and CM's own resend; those
  are not limited by this change.) No hoist, recall variant, source-only-final,
  split-stitch piece, plain-prose retry or further merge attempt follows
  it. The name of every model that has blocked the chunk or merge is kept
  (`blockedModel` on the L1 quarantine and progress outcomes,
  `blockedModels` on the merge queue entry), and no model so named is sent
  it again, as compression model or as fallback model: not on a later run,
  tick or reopen, and not after a config change, swapping the two models
  included (which mints a new L1 request family, or leaves a queued merge
  with another fallback model). After a block, the fallback model is sent
  a request once only when the block was of the first send of the L1 or
  merge job, as recorded at the block (`blockedAttempt` 0). CM counts
  each send durably before it goes out (`sentRequests` on the L1 family
  progress and quarantine record, and on the merge queue entry), so a send
  that failed for any reason, such as a 503 with membrane retries off, a
  timeout or a crash while it was out, counts like an answered one.
  `blockedAttempt` is the number of the job's sends before the blocked
  one: for L1, the chunk's, under any config; for a merge, the group's.
  For L1 the blocked send must also be a canonical request as planned.
  When a fallback model is configured, the job's first send goes out with
  membrane's own retries off (`retry: false`), so one `complete` is one
  request on the wire; a 503 then reaches CM, whose own resend is counted
  as a later send. That first send is also made from a deep copy of the
  request (its tools, system prompt, messages and config), which nothing
  outside CM holds. On a block CM keeps that copy in memory, and the
  fallback model is sent that copy with only its model changed in CM's
  request, or nothing: a host's in-place change of its tool definitions or
  messages while the send was out doesn't reach it. A merge builds the
  request again at the fallback's send and compares its hash, under the
  blocking model, with the blocked request's as sent (`blockedRequestHash`
  on the merge queue entry), so a tool changed in place and not put back
  quarantines it. An L1 ladder builds the chunk's canonical once, when it
  begins: within the ladder that saw the block the fallback is sent the
  copy with no new build, whatever the host changed in place since, and a
  later ladder compares its build with the kept copy and, for a block from
  another request family of the chunk, with the block's `requestHash`. If
  anything differs, such as
  tools set with `setToolDefinitions` since the block, the system prompt
  or the recalled memories, or CM holds no copy (none could be taken, the
  block was of a send made with membrane's retries on because no fallback
  model was configured then, or the process has restarted since), the
  chunk or merge is quarantined and the fallback model is sent nothing.
  The fallback's one send is marked spent durably, in the same synced
  write that counts it, before it goes out (`fallbackSentHash` on the L1
  family progress, `fallbackSent` on the merge queue entry). A ladder or
  merge that finds the mark with no answer recorded (the process exited,
  crashed or was detached while the send was out) quarantines the chunk or
  merge and never sends it again; when the mark can't be written, the send
  isn't made. It is sent the request when
  `compressionFallbackModel` is
  configured, its name names none of the blocked models (ignoring case and
  a route prefix such as `openrouter/`), and membrane will send it exactly
  once; configuring it is the operator's permission for that one send. A
  block of any later send quarantines the chunk or merge with no
  fallback send: after an earlier send that failed or was answered (a
  `max_tokens` answer included, under the same or another config, such as
  after the host's tools changed), of a recall-curve variant, a hoist,
  source-only-final, a split-stitch piece, a tool_use or plain-prose
  retry, or of the request's copy with its reasoning stripped. That one request is sent with
  membrane's `retry: false`, and any failure of it, a 503 included,
  quarantines the chunk or merge without sending it again. Membrane
  0.8.0, 0.9.0 and 0.10.4 have one resend that no option turns off: an adapter with a
  credential resolver sends a request again with a refreshed credential
  after an HTTP 401 (`fetchWithCredentials`, membrane 0.9.0
  `dist/providers/credentials.js:5-27`). And CM can vouch for a single send
  only for membrane's own code. So the fallback model is sent the request
  only when the membrane object CM calls is exactly an unmodified instance
  of membrane's `Membrane` class (not a subclass, not a Proxy, no own or
  patched `complete`, `stream` or other method, no `beforeRequest` hook),
  and its adapter is exactly an unmodified instance of one of membrane's
  own adapter classes, holds no credential resolver, and has no cache
  keepalive on the `complete` lane; otherwise it is sent nothing and the
  chunk or merge is quarantined. A block recorded without the name of the
  model that returned it (written before the names were kept), or without
  which attempt it blocked, quarantines the chunk or merge with no fallback send,
  and an unnamed one with no send to any model. After a block of a
  split-stitch piece the chunk is sent to no model again, under any
  config: a later request family of the chunk, the two models swapped
  included, sends nothing and is quarantined. Otherwise, or when the
  fallback model blocks too, the chunk or merge is quarantined.
  So from a block on, at most one more request is sent: the fallback
  model's. An operator's clear of the
  chunk's or merge's quarantine records lifts this. The provider
  counts each flagged request toward revoking access. A model's
  own refusal, Anthropic's `cyber` refusal included, still takes the full
  ladder. The block was a provider error (HTTP 400) or a transient failure
  (in-band) before. As a provider error, an L1 block went on to
  source-only-final and a merge was retried up to `mergeAttemptLimit`. As a
  transient failure, the same request was re-sent with pacing. Other
  `safety` and `invalid_request` errors are unchanged, and the message text
  is never read. With membrane 0.9.0, a block returned as an HTTP 400
  arrives as `invalid_request` with the code, and a block reported in-band
  (an HTTP 200 body or a stream error frame) arrives as `unknown` with the
  code; both are handled this way. The exact code is the only trigger: an
  `unknown` error without it stays a transient failure. A merge's
  `merge:disposition-rejected` log event now names a refusal's category
  (`refusal_category`). Compression requests carry no `safety_identifier`
  or other provider request parameters (this change does not add one), so
  OpenAI attributes a flagged compression request to the whole
  organization. Known limits: "only its model changed" holds for the
  request CM hands membrane, compared before the adapter serializes it.
  The adapter serializes it for the fallback model, so the wire body can
  differ from the blocked one in fields that depend on the model (with
  membrane 0.9.0's `OpenAICompatibleAdapter`, gpt-4o is sent `max_tokens`
  and gpt-5 `max_completion_tokens`); CM does not establish wire
  equivalence. CM checks the classes and their methods, not
  the values an adapter holds (an SDK client or a header callback a host
  set). CM cannot detect a patch made before CM was loaded: it takes
  membrane's methods as they are when it loads as the standard ones, so
  if a host replaces `Membrane.prototype.complete` (or another method of
  membrane's classes) before it imports CM, the replacement passes as
  standard, and the one send can go out more than once (a block, then the
  fallback send answered by an HTTP 401 that the patched method resends).
  Sends counted before this version are not known: a merge queue entry or
  L1 progress written by an earlier version counts only the attempts and
  answers it recorded. CM sees model names only, and membrane
  resolves no alias before it sends, so a `compressionFallbackModel` name
  that aliases to the compression model (a proxy, a router, a
  provider-side alias) gets that one send; avoiding such a configuration is
  the operator's responsibility. The copy of the blocked request is held
  in memory only, so a fallback model configured only after the block, or
  a restart between the block and the fallback's send, gets no fallback
  send: the chunk or merge is quarantined. A request CM can't deep copy
  (one holding a function or a Proxy) gets no fallback send either.
- A refusal's category is now kept in the durable quarantine records. Each
  L1 quarantine outcome that is a refusal records it (`refusalCategory`),
  and the keyed quarantine inspection reports it per outcome and as
  `recordedCategory`, which is set only when every refusal outcome in the
  record recorded the same category (see the breaking entry for its type).
  A merge quarantine record keeps the category of the last refusal among
  the merge's attempts (`lastRefusalCategory`), carried on the queue entry
  between attempts, so a later rejection of another kind (such as
  `max_tokens`) doesn't drop it; its `merge:quarantined` log event and
  warning carry it. This applies to model refusals generally, not only to
  policy blocks. Records written before keep no category.
