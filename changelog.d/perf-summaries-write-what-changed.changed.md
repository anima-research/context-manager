- A row leaving the window (`retractRows`, `removeMessage`) now writes only the
  summaries and chunk records it changes, one edit or redaction each, instead
  of the whole list of either. On a long-lived agent whose summaries take
  286 MB, 119 such removals had written 34 GB to the store's log.
