- `compressionSplitToolRoundPlaceholder` (off by default): with
  `compressionSplitFallback`, a piece that is one indivisible tool round of two
  or more messages (a tool call and its results) and is refused is replaced in
  the stitched L1 by an operator-authored placeholder naming the round's tools
  and every message id, so the rest of the chunk can be folded instead of the
  whole chunk going to quarantine. Only a refusal does this: a round answered
  with a tool call, a truncated or an empty answer still sends the chunk to
  quarantine. A cycle bundled into one message is `compressionSplitPlaceholder`'s.
  The originals stay in the record. The stitched metadata lists the placeholder
  with `author: 'operator:compressionSplitToolRoundPlaceholder'` and
  `messageIds`. As with `compressionSplitPlaceholder`, a stitch needs at least
  one folded piece, and turning the option on doesn't reopen a chunk already
  quarantined: clear its quarantine to retry it.
