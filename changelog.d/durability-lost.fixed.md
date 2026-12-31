- When chronicle's lost durability (an fsync of its log failed) escapes a write a
  host makes in a round (`addMessage`, `editMessage`, the removals, `presentRows`,
  the retractions, `acceptRound`) or `sync()`, it is now the new exported
  `DurabilityLostError`, with chronicle's error as its `cause`, that error's
  message, and the code `DurabilityLost` (#384). `WriteLandedError`,
  `WriteOutcomeUnknownError` and `WindowWriteOutcomeUnknownError` are thrown as
  before, with it as their `cause`. A `[context-manager]` line on stderr, at most
  one in five minutes for a store and the views context-manager makes of it, says
  that durable writes have stopped, in which namespace and, when known, which
  store, and how they resume. Other calls have no new check of their own, and
  existing best-effort handling stays in place. Reopening the store stays with
  the host.
