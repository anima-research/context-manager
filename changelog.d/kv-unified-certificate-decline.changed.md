- The kv-unified hysteresis certificate gives up at the first pass that finds a
  cut better than the carried one by more than `adoptEpsilon`, instead of
  always running 32 passes over the history. What it certifies is unchanged.
