- `kvUnified.pressureMergeMaxCandidates` takes an integer of 0 or more; any
  other value (`Infinity`, NaN, a fraction, a string, `null`) is refused at
  construction and at the compile, naming the value it got (#514).
