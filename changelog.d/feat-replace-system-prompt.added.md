- `ContextManager.replaceSystemPrompt(text)` replaces the system prompt that
  memory-writing requests are served, and clears it on an empty or undefined
  value. `setSystemPrompt` ignores an empty value, so a host whose agent stopped
  having a system prompt had no way to stop serving the old one to later mints.
  `setSystemPrompt` is unchanged.
