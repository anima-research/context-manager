- A strategy can declare its own exclusion filter, `ContextStrategy.viewFilter`,
  composed (AND) with the manager's `viewFilter` at the same choke point, for a
  host that builds the strategy but not the manager (agent-framework opens the
  resident's). `STRATEGY_VIEW_FILTER` is exported so a host can check for it.
  A strategy without one compiles exactly as before.
- `AutobiographicalConfig.dreamRecallRule` (`true` or a string) appends a rule
  to every L1, split-piece and merge instruction so that a memory keeps a
  dream a dream. `DEFAULT_DREAM_RECALL_RULE` is the built-in English text: it
  names as the agent's own dream text inside `<dream>` tags, text that starts
  with a dream label (`[dream]`, `[dream · DD.MM]`), and the text given to or
  returned by a tool that records or generates a dream (`dreams--record`,
  `dreams--dream`), retold as "I dreamt that...". A dream another participant
  tells is retold as their account in the third person ("Ada said they dreamt
  that..."), never as a fact. A host gives another language or label as its
  own string. Unset, requests are unchanged.
