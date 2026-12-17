- A row leaving the window (`retractRows`, `removeMessage`) now writes only the
  summaries and chunk records it changes, one edit per changed entry and one
  redaction per run of dropped ones, instead of the whole list of either. A
  list is still written whole where another writer moved it or the load left a
  stored record out, and the merge queue always is. On a long-lived agent whose
  summaries take 286 MB, 119 such removals had written 34 GB to the store's log.
