- When no current cut fits the nominal budget, kv-unified can request legal
  merges estimated to lower the token floor, including under grace and in a
  production-budget shadow pick. Set `kvUnified.pressureMergeMaxCandidates`
  to cap the evaluations per pick (default 16) or to 0 to turn pressure
  merges off. Feasible-cut welfare, the selected cut and the rejection
  bound are unchanged. Queued work is not a guarantee of eventual fit.
