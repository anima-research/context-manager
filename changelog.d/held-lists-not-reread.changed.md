- Marking the sources of a merge no longer reads the whole stored summary list
  once per source, and a compression whose first answer ends normally no longer
  reads it, while the strategy's own list is still the store's. After any other
  first answer it is read at most once, to check the recall variants. The reads
  that are left, such as a merge's checks, share one copy while nothing writes
  the list.
