- Marking the sources of a merge no longer reads the whole stored summary list
  once per source, and a compression no longer reads it, while the strategy's
  own list is still the store's.
