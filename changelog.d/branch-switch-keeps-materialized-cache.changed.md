- A branch switch to a branch whose messages slot sits at the same chain
  head as the materialized cache (a branch cut at the newest message, as a
  suppress or fork cuts one) keeps the cache instead of re-reading the whole
  slot: 1.3-1.9 s of blocked event loop per switch on a 275k-message store.
