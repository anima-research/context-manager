- A request under adaptive resolution no longer builds four structures over the
  whole history that it can do without. Whether a summary crosses into the head
  or tail window is first answered from the L1 index, so in the usual case no
  summary is expanded; the messages' positions come from the shared store order
  instead of a map per call; and the kv-unified cache check and the prices kept
  for the next chunks are held by position instead of by message id. The
  requests are the same.
