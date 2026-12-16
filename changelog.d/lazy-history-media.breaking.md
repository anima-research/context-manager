- **Hosts that keep a message they read, or a compiled request, past the store's
  close:** reading the `source.data` of its top-level image, document, audio or
  video, or an image's `source.mediaType`, now throws chronicle's `Store has been
  closed`, where the message used to hold its media itself. **Migration:** copy
  what you keep (`structuredClone` or a `JSON` round trip) while the store is
  open.
  **Unchanged:** what a read gives while the store is open, also after the
  manager on a store the host owns has closed.
