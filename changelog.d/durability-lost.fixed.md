- When `addMessage`, `editMessage`, a removal, `presentRows`, a retraction,
  `acceptRound` or `sync()` fails with chronicle's lost durability (an fsync of
  its log failed), it now throws the new exported `DurabilityLostError`, with
  chronicle's error as its `cause`, that error's message, and the code
  `DurabilityLost` (#384). `WriteLandedError`, `WriteOutcomeUnknownError` and
  `WindowWriteOutcomeUnknownError` are thrown as before, over chronicle's own
  error. Either way the manager logs a `[context-manager]` line on stderr, at
  most one in five minutes, with chronicle's text and how durable writes
  resume. The call may have made earlier writes, which stand. The manager can't
  tell whose store failed: another store's loss, thrown by host code the write
  runs, is named and logged too. Reopening the store stays with the host.
