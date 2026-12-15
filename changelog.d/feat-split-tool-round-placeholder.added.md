- `compressionSplitToolRoundPlaceholder` (off by default): with
  `compressionSplitFallback`, a refused piece that is one indivisible tool
  round of two or more messages is replaced in the stitched L1 by an
  operator-authored placeholder naming its tools and message ids, instead of
  sending the whole chunk to quarantine. A cycle bundled into one message needs
  `compressionSplitPlaceholder`. Turning the option on doesn't reopen a chunk
  already quarantined; clear the quarantine to retry it.
