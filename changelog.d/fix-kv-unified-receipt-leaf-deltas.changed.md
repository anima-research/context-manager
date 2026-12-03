- The kv-unified presentation receipt no longer rewrites the whole leaf table
  on every accepted call. The table moves to a second snapshot slot,
  `<ns>/kvunified:presentation-leaf-base`, written only at compaction; the
  receipt slot (format 3) carries the head, cache reference and the change
  lists accepted since that base. On one long-lived resident's log the
  receipt was 52% of new bytes after #148 (a 519 KB table in each 560 KB
  write, 56% of writes leaving it unchanged); replaying its last 1,879
  receipts under format 3 writes 89% fewer bytes. Formats 1 and 2 still load
  and are upgraded at the next accepted call; a rollback to a release before
  this one refuses a format-3 receipt at load (`unknown persisted shape
  (format 3)`) rather than restoring an empty baseline.
