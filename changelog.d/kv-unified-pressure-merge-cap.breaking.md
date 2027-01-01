- **Hosts that set `kvUnified.pressureMergeMaxCandidates`:** the key takes an
  integer of 0 or more, and any other value (`Infinity`, NaN, a negative or
  fractional number, a string, `null`) is refused at construction and at the
  compile, naming the value it got (#514). In 0.30.0 a negative, NaN or
  `Infinity` turned pressure merges off without a word, a fraction was
  floored, and `"16"` or `null` was read as 16. **Migration:** write the
  integer you meant: 0 for off, or the floored value 0.30.0 was using.
  **Unchanged:** an integer of 0 or more, and leaving the key out (16).
  connectome-host recipes are refused at load for the same values from
  connectome-host 0.31.0.
