- kv-unified: latent demand no longer simulates merges of summaries that are
  merged already. Where a select leaves out a merged summary over a window
  edge, that summary's sources looked unmerged to the solver, and a compile
  within its budget solved the whole forest again for a merge the queue would
  never build, on every turn.
