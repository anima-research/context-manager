- A merge whose strategy reloaded its summaries during the model call now marks
  its sources in memory too, not only in the store. Before, only the
  store had the marks, and a source could be merged a second time.
- A summary or an edited text that holds half of a surrogate pair (a model
  can cut an emoji in two) is now held in memory as the store keeps it, with
  U+FFFD for the half, from the moment it is written. Before, memory had the
  half until the next load.
