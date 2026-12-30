- `WindowedPassthroughStrategy` always sends the newest conversation message
  (#427). Where no conversation message is at the anchor or after it, because
  `setAnchor` put it past the last one or the ones after it were removed, the
  window holds the newest one from before the anchor, back to the calls its
  tool results answer. It held no conversation message there before. The
  anchor doesn't move: once a conversation message is at it or after, the
  window starts at the anchor again, or at an earlier call a result in it
  answers. If that takes the message sent meanwhile out, it misses the
  provider's cache and, on a model that binds thinking to the request that
  minted it, leaves out the thinking of a reply made meanwhile.
  Where that newest message doesn't fit the budget, the compile refuses with
  `OverBudgetError`, except a dry one, as for any newest message. Of a
  message stored in shards, only the last shard is sure to be sent.
  `renderAsNewest` follows the same rule, where it gave null.
