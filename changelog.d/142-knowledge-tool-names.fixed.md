- `KnowledgeStrategy` knows the names agent-framework gives tools today
  (`mcpl--`, `zulip--`, `subagent--`, `lessons--create`, `lessons--update`)
  when it summarizes a chunk (#142). A new chunk whose tool work is all
  research, all subagent or all lesson calls gets that kind's prompt and
  `phaseType`. Before, it was summarized as discussion, and still is if it
  holds messages without tool calls or results, or text beside a result. Text
  ahead of a call in the same message goes with the call.
  - Chunk boundaries and sizes don't change, and neither do existing summaries.
    A tool list the host sets works as before.
  - The new `phaseType` also counts in the merge prompt and in the L1 budget
    split, which with `positionedRecallPairs: false` also orders the memories.
    A chunk the compression model had refused can be tried again, since its
    prompt changed.
