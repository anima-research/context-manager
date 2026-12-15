- A compile no longer builds its rendered layout (`provenance.layout`) unless the
  manager is opened with the new `foldReceipts: true`. The layout names every
  message of the strategy's view, and only `acceptRound` reads it. Without the
  option `provenance.layout` is null and `acceptRound` throws: a host that
  accepts rounds has to set it. The per-message sources, `rawBodies` and
  `compileId` are as before.
