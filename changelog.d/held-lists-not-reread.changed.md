- Marking the sources of a merge no longer reads the whole stored summary list
  once per source, and a compression whose first answer ends normally no longer
  reads it, while the strategy's own list is still the store's. After a refused
  or incomplete first answer it is read once to check the recall variants, if
  one may be sent (a fallback limit of 0 allows none) and no write of the list
  has landed, or failed in this strategy, since they were built. The reads that
  are left, such as a merge's checks, share one copy, which is let
  go soon after by a `setImmediate`, or when the strategy writes the list.
  This replaces the one shared read per compression of 0.30.2. On a
  chronicle that says where it keeps each item of a list, these checks fetch
  only the entries none of them has fetched before, and one again when a text
  comparison needs it because the text in memory has changed. The chunk
  records are still read whole for each L1, and a removal still writes the
  lists whole.
