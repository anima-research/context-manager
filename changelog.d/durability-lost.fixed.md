- When `addMessage`, `editMessage`, a removal, `presentRows`, a retraction,
  `acceptRound` or `sync()` fails with chronicle's lost durability (an fsync of
  its log failed), it now throws the new exported `DurabilityLostError`, with
  chronicle's error as its `cause`, that error's message, and the code
  `DurabilityLost` (#384). `WriteLandedError`, `WriteOutcomeUnknownError` and
  `WindowWriteOutcomeUnknownError` are thrown as before, over chronicle's own
  error. Either way the manager logs a `[context-manager]` line on stderr, at
  most one in five minutes, with chronicle's text, how durable writes resume,
  and the manager's namespace. One of these calls made inside another on the
  same manager, from a listener or a hook, still throws chronicle's own error
  and logs nothing. The call may have made changes, which stand. The manager
  can't tell whose store failed: another store's loss, thrown by host code the
  write runs, is named and logged too, unless another manager already named it.
  Reopening the store stays with the host.
