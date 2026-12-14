- Whole-slot reads of the message slot (getAll's materialization at open and
  on a cache miss) and of the summary list read the slot's raw bytes and
  `JSON.parse` them (`readWholeStateJson`), instead of `getStateJson`'s
  native Value tree and per-field napi conversion: about 30% faster and
  0.8 GB less held on a 276k-message slot.
