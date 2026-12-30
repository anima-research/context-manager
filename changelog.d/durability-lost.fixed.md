- When `acceptRound` meets chronicle's lost durability (an fsync of its log
  failed), it now throws the new exported `DurabilityLostError`, with chronicle's
  error as its `cause`, that error's message, and the code `DurabilityLost`
  (#384). One `[fold-journal]` line on stderr says that durable writes have
  stopped and how they resume; it comes again only for a loss after a successful
  sync by the journal. Managers using the same store handle, and the views
  context-manager makes of it, share the line; handles supplied separately may
  each log their own. Reopening the store stays with the host.
