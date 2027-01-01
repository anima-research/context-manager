- `KnowledgeStrategy` knows the names agent-framework gives tools today
  (`mcpl--`, `zulip--`, `subagent--`, `lessons--create`, `lessons--update`)
  when it summarizes a chunk (#142). A new chunk it would have summarized as
  discussion gets the research, subagent or lesson prompt and `phaseType` if
  all its calls are of that kind.
  - It is still summarized as discussion if it holds a message without tool
    calls or results, nonblank text that no call in its message follows, or a
    result whose call isn't ahead of it in the chunk. For research, any nonblank
    text beside a call or result keeps it so too.
  - Chunk boundaries and sizes don't change, and neither do existing summaries.
    A tool list the host sets works as before. The upgrade alone doesn't ask
    again for a chunk held because the compression model refused it.
  - The new `phaseType` also counts in the L2 merge prompt and, without adaptive
    resolution, in the L1 budget split, which with `positionedRecallPairs: false`
    also orders the memories.
