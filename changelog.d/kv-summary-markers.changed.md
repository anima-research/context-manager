- `kv-unified` now marks the latest recall answer and the answer one merge
  group before it. On a pure append it also marks the previous endpoint
  when that boundary survives. Histories with at most one merge group
  retain the previous placement. The four-marker limit is unchanged.
