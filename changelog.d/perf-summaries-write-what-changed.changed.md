- A row leaving the window (`retractRows`, `removeMessage`) now writes only the
  summaries and chunk records it changes, one edit per changed entry and one
  redaction per run of dropped ones, instead of the whole list of either. A
  list is still written whole where another writer moved it or the load left a
  stored record out, and the merge queue always is. On a long-running agent,
  such removals had written most of the store's log.
