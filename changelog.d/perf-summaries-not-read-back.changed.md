- Compression and merges read the strategy's own summaries and chunk records
  while nothing else has written them, instead of parsing the whole stored
  list again for each check and for each source a merge marks. On a long-lived
  agent that list takes 286 MB.
