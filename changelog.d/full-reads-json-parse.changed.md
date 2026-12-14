- Whole-slot reads of the message slot and the summary list parse the slot's
  raw bytes with `JSON.parse` instead of `getStateJson`: about 30% faster and
  0.8 GB less held on a 276k-message slot.
