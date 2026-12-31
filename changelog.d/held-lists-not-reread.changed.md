- Marking the sources of a merge no longer reads the whole stored summary list
  once per source, and a compression whose first answer ends normally no longer
  reads it, while the strategy's own list is still the store's. After a refused
  or incomplete first answer it is read to check the recall variants, if there
  are any. The reads that are left, such as a merge's checks, share one copy,
  which is let go soon after by a `setImmediate`, or when the strategy writes
  the list. This replaces the one shared read per compression of 0.30.2. On a
  chronicle that says where it keeps each item of a list, a merge's checks
  still keep what they know about each entry, and fetch single entries again
  when they need their texts. The chunk records are still read whole for each
  L1, and a removal still writes the lists whole.
- Recall variants are checked against the store after the first answer, no
  longer only before the call. If another manager on the same branch and
  namespace changes a summary that a variant shows while the call runs, that
  variant isn't sent: a warning names it, and the next one gets its turn.
  Before, it was sent with the old text.
