- The npm package no longer carries the compiled test suite. `files` names
  `dist/src`, `dist/scripts` and `src`, so the library build, the operator
  scripts and the sources Bun resolves ship, and `dist/test` (1,032 files,
  13.9 MB of the 23.8 MB 0.30.0 unpacked) and the build state file don't. CI's
  pack job refuses a tarball that lists compiled tests (#489).
