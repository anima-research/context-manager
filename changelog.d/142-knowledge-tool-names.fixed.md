- `KnowledgeStrategy` knows the names agent-framework gives tools today
  (`mcpl--`, `zulip--`, `subagent--`, `lessons--create`, `lessons--update`)
  when it summarizes a chunk (#142). A new chunk whose tool work is all
  research, all subagent or all lesson calls gets that kind's prompt and
  `phaseType`, unless it also holds discussion, which those prompts could
  drop. Before, it was summarized as discussion.
  - Chunk boundaries and sizes don't change, and neither do existing summaries.
    A tool list the host sets works as before.
  - The new `phaseType` also counts in the merge prompt and in the L1 budget
    split. A chunk the compression model had refused can be sent once more,
    since its prompt changed.
