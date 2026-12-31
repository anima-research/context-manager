- Marking the sources of a merge no longer reads the whole stored summary list
  once per source, and a compression whose first answer ends normally no longer
  reads it, while the strategy's own list is still the store's. After any other
  first answer it is read at most once, to check the recall variants. The reads
  that are left, such as a merge's checks, share one copy while nothing writes
  the list. This replaces the one shared read per compression of 0.30.2. On a
  chronicle that says where it keeps each item of a list, a merge's checks still
  keep what they know about each entry, and fetch single entries again when they
  need their texts.
