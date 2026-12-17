- **Hosts that keep a message they read, or a compiled request, after its store
  is closed (a manager opened by `path` closes it in `close()`):** reading the
  `source.data` of its top-level image, document, audio or video, or an image's
  `source.mediaType`, now throws chronicle's `Store has been closed`, where the
  message used to hold its media itself. Sending it or `JSON.stringify` reads
  them too. **Migration:** copy what you keep (`structuredClone` or a `JSON`
  round trip) before the close. **Unchanged:** what a read gives while the
  store is open, also after `close()` of a manager on a store the host owns.
