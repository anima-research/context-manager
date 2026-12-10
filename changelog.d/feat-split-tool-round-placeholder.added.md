- `compressionSplitToolRoundPlaceholder` (off by default): with
  `compressionSplitFallback`, a piece that is one indivisible tool round (a tool
  call and its results) and still refuses is replaced in the stitched L1 by an
  operator-authored placeholder naming every message id of the round, so the
  rest of the chunk can be folded instead of the whole chunk going to
  quarantine. The originals stay in the record. The stitched metadata lists
  the placeholder with `author: 'operator:compressionSplitToolRoundPlaceholder'`
  and `messageIds`. As with `compressionSplitPlaceholder`, a stitch needs at
  least one folded piece, and turning the option on doesn't reopen a chunk
  already quarantined: clear its quarantine to retry it.
