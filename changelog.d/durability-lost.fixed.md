- When chronicle can't make a round's record durable (an fsync of its log
  failed), `acceptRound` now throws the new exported `DurabilityLostError`, with
  chronicle's error as its `cause`, that error's message, and the code
  `DurabilityLost`. One `[fold-journal]` line on stderr says that durable writes
  have stopped and how they resume; it comes again only for a loss after a record
  has been made durable (#384). Before, `acceptRound` threw chronicle's own error
  and nothing said how to recover. Reopening the store stays with the host.
