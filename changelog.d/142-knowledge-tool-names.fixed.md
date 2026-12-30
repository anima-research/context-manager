- `KnowledgeStrategy` recognizes tools by the names agent-framework gives them
  (#142). The defaults had only the older colon names, so research, subagent
  and lesson calls counted as dialogue. The defaults now hold both forms:
  `researchToolPrefixes` `mcpl--`, `zulip--`, `mcpl:`, `zulip:`;
  `subagentToolPrefixes` `subagent--`, `subagent:`; `lessonToolNames`
  `lessons--create`, `lessons--update`, `lessons:create`, `lessons:update`.
  Lists a host sets itself still replace them.
  - Existing summaries keep their text, their phase and the chunks they were
    cut to. Messages not yet summarized are chunked by the new names, which can
    take several times as many compression requests where phases alternate.
  - Back up a store before upgrading: once chunks cut by the new names are
    merged, an older version will usually refuse to open it
    (`StoreTopologyError`).
- `KnowledgeStrategy` no longer ends a phase between a call and its result, or
  after a run of text shorter than `minChunkCharsForLLM`. The summarizer lost
  the call and result there, and the text was written off as a quiet stretch.
