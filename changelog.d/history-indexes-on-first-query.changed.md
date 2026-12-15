- The message slot's three history indexes (time, and the two channel fields)
  are built at the first history query on a branch, no longer whenever a
  message store is opened. Each index costs memory and disk per branch and per
  subagent, and most are never queried. The first query on a long branch now
  reads the slot once for each field that it needs.
