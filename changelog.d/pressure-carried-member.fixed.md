- Pressure relief no longer drops a merge group that includes a summary
  carried up a level by `carryStrandedSummaries`. kv-unified now prices such
  a member over the summary it carries, at the carry's level, and requests
  the merge under the group's own ids. `latentDemand.standsFor` is the new
  option the host uses to supply that mapping. A group whose member the
  planner can't find is still dropped.
