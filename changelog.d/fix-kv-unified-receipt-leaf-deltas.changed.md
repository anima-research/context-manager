- The kv-unified receipt (format 3) no longer rewrites the whole leaf table on
  every accepted call: the table moves to `<ns>/kvunified:presentation-leaf-base`,
  written at compaction and when a chain has no base there yet. Formats 1 and 2
  still load. If another instance on the namespace has replaced a receipt's
  base, the store reopens with a fresh chain and logs an error. To roll back,
  set `<ns>/kvunified:presentation-receipt` to null first: otherwise releases
  from 0.14.0 refuse the receipt at load, and earlier ones load it as an empty
  leaf table.
