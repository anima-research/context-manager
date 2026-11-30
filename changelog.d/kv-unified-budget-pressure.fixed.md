- When no current cut fits the nominal budget, kv-unified can request legal
  higher-summary merges estimated to lower the token floor, even if the
  current compile is admitted under grace. The current cut and rejection
  bound are unchanged; queued work does not guarantee a future fit.
  An over-budget error can report `clearedBy: ['compression']` when
  exact work estimated to relieve pressure is queued; it does not authorize
  the rejected plan.
