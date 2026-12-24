- Restrict npm package `files` to `dist/src` and `src` so compiled test suites
  and scripts under `dist/test` and `dist/scripts` are excluded from published
  tarballs (#489).
- Detach `presentedUnheard` and mark `drainingPresented` before reading the
  window in `deliverPresentedUnheard()` so rows queued by a re-entrant window
  read are preserved and delivered on the next drain iteration (#498).
- Classify unresolved merge-source range endpoints (`source position
  unresolved`) as `lineage_unverifiable` instead of `topology_violation` so
  deleting the first or last message under a queued L1 refuses the merge safely
  without pinning compression health at `critical` (#510).
