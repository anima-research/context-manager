- `WindowedPassthroughStrategy` always sends the newest conversation message
  (#427). Where no conversation message is at the anchor or after it, because
  `setAnchor` put it past the last one or the ones after it were removed, the
  window holds the newest one from before the anchor, back to the calls its
  tool results answer. It held no conversation message there before. The
  anchor doesn't move: once a conversation message is at it or after, the
  window starts at the anchor again, which misses the provider's cache once
  and, on a model that binds thinking to the request that minted it, leaves
  out the thinking of a reply made meanwhile.
  Where that newest message doesn't fit the budget, the compile refuses with
  `OverBudgetError`, as it does for any newest message. `renderAsNewest`
  renders the message too, where it gave null.
