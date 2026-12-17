- A message read from the store (`getAllMessages`, `getMessage`, a message
  window, a strategy's `getAll()`) no longer holds the base64 of its top-level
  media blocks: an image's, document's, audio's or video's `source.data` and
  `source.mediaType` are read when they are read, through the resolve cache,
  instead of when the message is materialized. Media nested in a
  `tool_result` is stored inline, and still held.

  Before, the materialized history, which the store keeps for its life, held
  every image in it, so an agent's memory grew with every image its history
  had ever carried, however few a compile sent (on a production store of
  10,793 messages with 627 images, 740 MiB of JS heap, 1.9 GB RSS, for 10 live
  images). The image strip's estimates now weigh (`inlineImageBytes`) and key
  (`imagePayload`) such an image by its blob, without encoding its data: an
  image read from the store is keyed by its blob's hash, and a copy of its
  source (a spread of `source`, as against a spread of the block) is keyed by
  its data, as before. What a read gives is unchanged: the same keys in the
  same order, equal under deep equality, a spread, `JSON.stringify` and
  `structuredClone`; assigning `data` or `mediaType` replaces the accessor
  with the value. A blob the store doesn't have throws `Blob not found` when
  its data is read or the strip weighs it, not when its message is
  materialized, so a compile that weighs it still fails. To weigh the images,
  their bytes are still read once after an open, and up to `blobCacheSize` of
  them stay in chronicle's blob cache; with a chronicle that has `getBlobLen`
  none is read.
- `CONTEXT_MANAGER_BLOB_CACHE_BYTES` defaults to 256 MiB (was 3 GiB): the
  resolve cache no longer has to hold every image in history to keep the
  materialized copies sharing one string, only those a compile or a
  compression reads.
