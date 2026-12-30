- **Hosts:** context-manager accepts `@animalabs/membrane`
  `^0.8.0 || ^0.9.0 || ^0.10.0 || ^0.11.0` (was
  `^0.8.0 || ^0.9.0 || ^0.10.0`), so a host whose own membrane is 0.11.0 can
  share it with context-manager, where before context-manager installed its
  own 0.10 beside it. A lockfile's 0.8, 0.9 or 0.10 is still admitted. A host
  with no membrane of its own now gets 0.11.0 on a fresh install, where it got
  0.10. membrane 0.11.0 asks two things of a host: if you supply
  `ModelRegistry` rows for OpenAI models, add cache-write rates to them. If
  your own adapter sends `OpenAIResponsesFormatter`'s items as they are, take
  the new `cache_control` off each item first; the built-in adapter does. See
  [membrane 0.11.0's release](https://github.com/antra-tess/membrane/releases/tag/v0.11.0).
- **Hosts on the OpenAI Responses API, with membrane 0.11.0:** caching and
  folding can differ. With an API key and GPT-5.6 or later, any strategy's
  cache marks can now go out as explicit breakpoints, where they used to be
  dropped. A mark can move back to an earlier item, merge with another or be
  left out. On a ChatGPT subscription, and for earlier models, none are sent.
  membrane's cache receipts count the marks either way, so `kv-unified` can
  fold history differently on all of these (antra-tess/membrane#315).
