- `ContextManager.replaceSystemPrompt(text)` replaces the system prompt that
  memory-writing requests are served, and clears it on an empty or undefined
  value (`setSystemPrompt` ignores an empty value). A memory being written
  keeps the prompt it started with, in its split-stitch pieces too.
