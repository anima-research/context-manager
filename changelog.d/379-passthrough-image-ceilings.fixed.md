- `PassthroughStrategy`, the default, applies the other strategies' default
  image ceilings to compiled history: 500 images and 24 MiB of inline payload,
  newest message first (#379). It applied a token budget but no image ceilings,
  so a compile could exceed the provider's limit of 600 images and documents,
  or membrane's default 28 MiB message cap. The payload is counted in base64
  characters, or the payload characters of a data URL, not final request bytes.
  Images nested in tool results count, and each one that won't fit is sent as
  `[image not shown: this context keeps only some images]`, priced as text; the
  store keeps the originals. The strategy has no smaller image limit of its
  own, and the ceilings can't be set on it; `imageCeilings()` reports them.
  Replacing an image an earlier compile sent can invalidate the prompt cache
  from that point, and with thinking binding enabled, a changed prefix can also
  remove thinking from later replies.
- Where an image limit replaces some of the images of a tool result that
  membrane's XML tool loop split around its images (`rawXmlImagesAt`), the
  others are still sent. The strategies with a live-image window dropped the
  result's raw text, and membrane then described the images left instead of
  sending them. The placeholder is now written into that text.
