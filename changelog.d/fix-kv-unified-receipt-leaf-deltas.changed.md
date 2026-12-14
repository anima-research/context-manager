- The kv-unified presentation receipt no longer rewrites the whole leaf table
  on every accepted call. The table moves to a second snapshot slot,
  `<ns>/kvunified:presentation-leaf-base`, written only at compaction; the
  receipt slot (format 3) carries the head, cache reference and the change
  lists accepted since that base. On one long-lived resident's log the
  receipt was 52% of new bytes after #148 (a 519 KB table in each 560 KB
  write, 56% of writes leaving it unchanged); replaying its last 1,879
  receipts under format 3 writes 89% fewer bytes. Formats 1 and 2 still load
  and are upgraded at the next accepted call.
  - A receipt whose base slot another instance presenting for the same
    namespace has since rewritten restores as a fresh chain (one turn without
    continuity preference) and logs an error naming both receipts, rather
    than leaving the store unable to open.
  - **Rollback:** releases from 0.14.0 refuse a format-3 receipt at load
    (`unknown persisted shape (format 3)`); earlier releases load it as an
    empty leaf table under a live head. Before running either, set the
    receipt slot `<ns>/kvunified:presentation-receipt` to null; the next
    solve then starts a fresh chain.
