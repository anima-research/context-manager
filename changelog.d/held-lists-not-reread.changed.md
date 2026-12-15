- A compression or merge no longer reads the whole stored summary list or
  chunk-record list to find one index or one id while the strategy's own
  lists are still the store's. A merge read the summary list about once per
  source, and each read parsed the whole slot.
