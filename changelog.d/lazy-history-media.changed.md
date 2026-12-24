- A message read from the store (`getAllMessages`, `getMessage`, a message
  window, a strategy's `getAll()`) no longer holds its media's base64: an
  image's, document's, audio's or video's `source.data` and `source.mediaType`
  are read when they are read, through the resolve cache, instead of when the
  message is materialized. Before, the materialized history, which the store
  keeps for its life, held every image in it, so an agent's memory grew with
  every image its history had ever carried, however few a compile sent (on a
  production store of 10,793 messages with 627 images, 740 MiB of JS heap,
  1.9 GB RSS, for 10 live images). The image strip's estimates now weigh
  (`inlineImageBytes`) and key (`imagePayload`) such an image by its blob,
  without reading its data: an image read from the store is keyed by its
  blob's hash, and a copy of its source (a spread of `source`, as against a
  spread of the block) is keyed by its data, as before. What a read gives is
  unchanged: the same keys in the same order, equal under deep equality, a
  spread, `JSON.stringify` and `structuredClone`; assigning `data` or
  `mediaType` replaces the accessor with the value. Two things move from the
  read of a message to the read of its media: a blob the store doesn't have
  throws `Blob not found` then, and media read after the store is closed,
  unless the resolve cache still holds it, throws chronicle's `Store has been
  closed`, where a message read before the close used to keep its media;
  copy what you keep past a close (a `structuredClone` or `JSON` round trip)
  while the store is open.
- `CONTEXT_MANAGER_BLOB_CACHE_BYTES` defaults to 256 MiB (was 3 GiB): the
  resolve cache no longer has to hold every image in history to keep the
  materialized copies sharing one string, only those a compile or a
  compression reads.
