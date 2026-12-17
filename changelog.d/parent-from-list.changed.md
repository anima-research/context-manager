- A merge stores its new summary and nothing else. It used to store each of its
  sources again, text and all, to put the parent's name on it, and read the
  whole list of summaries once for each. A summary stored without a parent has
  the one a level up that lists it, which is how a load has repaired a missing
  pointer since 0.15.0. Where the list alone doesn't give the parent, as when
  two summaries list the source or the source is stored twice, it is stored on
  the source as before. Summaries in memory have `mergedInto` as before, and
  stores written before read as before. A program that reads
  `<namespace>/autobio:summaries` itself gets the parents from `withParents`.
