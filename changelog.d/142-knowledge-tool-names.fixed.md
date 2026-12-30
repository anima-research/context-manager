- `KnowledgeStrategy` recognizes tools by the names agent-framework gives them
  (#142). The defaults had only the older colon names, so research, subagent
  and lesson calls counted as dialogue, with its summary prompt, chunk size and
  share of the L1 budget. The defaults now hold both forms:
  `researchToolPrefixes` `mcpl--`, `zulip--`, `mcpl:`, `zulip:`;
  `subagentToolPrefixes` `subagent--`, `subagent:`; `lessonToolNames`
  `lessons--create`, `lessons--update`, `lessons:create`, `lessons:update`.
  Lists a host sets itself still replace them.
  - In an existing store, summaries stay as they are, and messages not yet
    summarized are chunked by the new names.
- `KnowledgeStrategy` no longer cuts a chunk inside a span a summary already
  covers when the tool names or chunk size limits have changed since. Such a
  cut could make the open fail with `StoreTopologyError`, or send the span raw
  beside its summary until `tick` caught up, which could end the first compile
  in `OverBudgetError`.
