- `KnowledgeStrategy`: a refused chunk that grows no longer starts over at
  every size. Its refusals count toward the cap of three attempts any chunk
  has, a change of compression model or fallback releases it as it does any
  chunk, and the quarantine's status and cleanup follow the grown chunk.
