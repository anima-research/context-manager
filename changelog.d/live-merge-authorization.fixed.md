- Recheck live leaf ownership and durable provider holds before sending,
  retrying, or landing a merge. An empty filtered view no longer inherits
  stale positions, and discarding a stale merge preserves sibling queue work.
