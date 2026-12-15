- Whole-slot reads of the message slot and the summary list parse the slot's
  raw bytes with `JSON.parse` instead of `getStateJson`: on a 276k-message
  slot, about a quarter less time under Bun and 40% less under Node.
