- A compile that leaves out a summary crossing into the head or tail window
  plans once. It used to plan as a dry run and, when that fit, plan the same
  again; it now keeps the first plan and commits it. A plan that doesn't fit
  still commits nothing. The requests are the same, and such a compile no
  longer logs a second `[plan-vs-actual]` line marked `dryRun=true`.
