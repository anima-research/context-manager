- A merge whose strategy reloaded its summaries during the model call now marks
  its sources in memory too, not only in the store. Before, only the
  store had the marks, and a source could be merged a second time.
