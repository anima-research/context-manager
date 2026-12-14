- `AutobiographicalStrategy.inheritCalibration(multiplier)` (and so
  `KnowledgeStrategy`'s): a context built from a copy of another agent's
  messages, such as a fork, starts its token estimates at that agent's
  calibration multiplier instead of 1. Under adaptive resolution it is
  provisional, the first sample replaces it, and a calibration record in the
  strategy's own store wins over it; the hierarchical path, which learns no
  multiplier, prices every select by it. Before, a fork of a resident whose
  multiplier was 0.63 priced its copy of the resident's context at 1, and
  the copy could come out over the fork's budget and be recompressed before
  its first turn.
