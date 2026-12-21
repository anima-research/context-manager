- The kv-unified receipt (format 3) no longer rewrites the whole leaf table on
  every accepted call: the table moves to `<ns>/kvunified:presentation-leaf-base`,
  written at compaction and when a chain has no base there yet. Formats 1 and 2
  still load. If another instance on the namespace has replaced a receipt's
  base, the store reopens with a fresh chain and logs an error. To go
  back to a release without this, stop the host and set
  `<ns>/kvunified:presentation-receipt` to null in every namespace on every
  branch. Otherwise releases from 0.14.0 refuse the receipt at load, and earlier
  ones load it as an empty leaf table. Clearing does not reach history: a
  rollback or a child agent that starts from an earlier point meets the format-3
  receipt again, with the same result.
