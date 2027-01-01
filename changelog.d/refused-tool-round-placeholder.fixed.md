- With `compressionSplitFallback` and `compressionSplitPlaceholder` on, a tool
  round the summarizer refuses on its own (a message with calls and the result
  messages right after it) no longer keeps its whole chunk raw (#447). One
  placeholder stands for all the round's messages, naming the tools and the
  first and last message id, and the rest of the chunk is summarized. Before,
  only a single message could get one.
  - The split itself runs only with `compressionSourceOnlyFallback` on and
    `compressionSourceOnly` off, as before.
  - Only a refusal does this. A network or provider error, or an answer cut
    off or empty, on the round's request ends as before.
  - A chunk that holds nothing but the refused round still stays raw.
  - The placeholder's record in the summary's `stitched` metadata has the ids
    of all the round's messages as `messageIds`; `messageId` is the first.
  - Upgrading alone doesn't release a chunk already quarantined. Once
    `clearCompressionRefusalQuarantine` has cleared it, it can be queued again
    when a message is added or the store is next opened, and a later
    compression tick tries it.
