- When an image limit replaces pictures in a result split by membrane's XML
  loop, the XML replay now sends the remaining supported pictures and adds a
  placeholder for each replacement (#379). A picture already described as
  unsupported can get both notices. This fixes the strategies with a live-image
  window too, whose XML replay sent none of the remaining pictures. There, a
  split result that had already lost pictures reads as changed after the
  upgrade, even where its native-format tool result is the same: with thinking
  binding enabled, later replies can lose their thinking, in that request and
  the ones after it, and `kv-unified` can stop crediting cache markers from that
  result on until a new render is accepted. Where the results that share the
  text aren't whole rounds, the text is released, as before. The store keeps
  the originals. Compression requests are unchanged.
