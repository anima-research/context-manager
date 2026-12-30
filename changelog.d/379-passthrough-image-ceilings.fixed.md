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
- When an image limit replaces pictures in a result split by membrane's XML
  loop, the XML replay now sends the remaining supported pictures and adds a
  placeholder for each replacement (#379). A picture already described as
  unsupported can get both notices. This also fixes the strategies with a
  live-image window, whose XML replay sent none of the remaining pictures.
  There, a split result that had already lost pictures reads as changed after
  the upgrade, even where its native-format tool result is the same: with
  thinking binding enabled, later replies can lose their thinking, in that
  request and the ones after it, and `kv-unified` can stop crediting cache
  markers from that result on until a new render is accepted. The store keeps
  the originals. Compression requests are unchanged.
