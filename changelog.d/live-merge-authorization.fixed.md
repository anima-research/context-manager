- Recheck live leaf ownership and durable provider holds before sending,
  retrying, or landing a merge. An empty filtered view no longer inherits
  stale positions, and discarding a stale merge preserves sibling queue work.
  Historical child order and null parent aliases are accepted when ownership
  is provable. Older records with ambiguous parents or unprovable live spans
  may now enter topology quarantine, even if their outer ranges are adjacent.
