- `KnowledgeStrategy` recognizes tools by the names agent-framework gives them
  (#142). The defaults had only the older colon names, so research, subagent
  and lesson calls counted as dialogue. The defaults now hold both forms:
  `researchToolPrefixes` `mcpl--`, `zulip--`, `mcpl:`, `zulip:`;
  `subagentToolPrefixes` `subagent--`, `subagent:`; `lessonToolNames`
  `lessons--create`, `lessons--update`, `lessons:create`, `lessons:update`.
  Lists a host sets itself still replace them.
  - Messages under an existing summary are chunked as before; only messages not
    yet summarized are chunked by the new names. Where phases alternate, that
    can take several times as many compression requests. New L1s carry
    `chunkRules`, the version of the rules they were chunked by.
  - Back up a store before upgrading: once chunks cut by the new names are
    merged, an older version will usually refuse to open it
    (`StoreTopologyError`).
- In `KnowledgeStrategy` a phase change no longer closes a chunk between a call
  and its result, which kept both from the summarizer, or after a run of text
  shorter than `minChunkCharsForLLM`, which was written off as a quiet stretch.
