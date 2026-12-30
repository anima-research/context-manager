- **Hosts:** context-manager accepts `@animalabs/membrane`
  `^0.8.0 || ^0.9.0 || ^0.10.0 || ^0.11.0` (was
  `^0.8.0 || ^0.9.0 || ^0.10.0`), so a host whose own membrane is 0.11.0
  shares it with context-manager, where before context-manager installed its
  own 0.10 beside it. A lockfile's 0.8, 0.9 or 0.10 is still admitted. A host
  with no membrane of its own now gets 0.11.0 on a fresh install, where it got
  0.10. What membrane 0.11.0 breaks asks nothing of context-manager: a caller
  with its own `ModelRegistry` rows for OpenAI models has to add a rate to
  them, and context-manager has none. On 0.11.0 a `kv-unified` request's cache
  marks also reach the OpenAI Responses API, on GPT-5.6 and later, where the
  formatter used to drop them. The full notes are in
  [membrane 0.11.0's release](https://github.com/antra-tess/membrane/releases/tag/v0.11.0).
