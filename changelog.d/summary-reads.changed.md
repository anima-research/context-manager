- Compression reads only the summaries written since the last one, where the
  store says where it keeps each item (see the entry on `getStateItemPlaces`).
  Checking that the summaries in memory are the stored ones read the whole
  list each time it had changed.
