- When chronicle can't make the store's records durable (an fsync of its log
  failed), `acceptRound` now throws the new exported `DurabilityLostError`, and
  one `[fold-journal]` line on stderr says that durable writes have stopped and
  how they resume, once until one of the fold journal's syncs succeeds (#384).
  Before, each round threw chronicle's own error and context-manager logged
  nothing. The new error has chronicle's message, the code `DurabilityLost`
  that chronicle gives from 0.7, and chronicle's error as its `cause`. `listFoldReceipts`, `getStoreId` and `storeIdentity` throw it
  too. Reopening the store stays with the host.
