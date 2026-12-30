- For histories with more than `mergeThreshold` recall answers,
  `kv-unified` now marks the latest answer and the prefix before a pending
  merge. Long appends can reuse the last accepted endpoint, even after a
  restart. Short histories keep their previous placement and the limit
  remains four markers. Moving a marker can change XML text block splits
  and the cache costs used to choose a later layout.
