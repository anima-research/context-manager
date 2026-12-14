- The kv-unified receipt (format 3) no longer rewrites the whole leaf table on
  every accepted call: the table moves to `<ns>/kvunified:presentation-leaf-base`,
  written only at compaction. Formats 1 and 2 still load. To roll back to an
  earlier release, set `<ns>/kvunified:presentation-receipt` to null first.
