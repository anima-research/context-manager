- `PassthroughStrategy` keeps the images it sends within the image ceilings the
  other strategies use, 500 images and 24 MiB of their inline base64 (#379). It
  sent every image, so a long history could compile to a request the provider,
  or membrane's byte cap, refuses. Images are counted from the newest message
  back, those nested in tool results included, and each one past a ceiling is
  sent as `[image not shown: this context keeps only some images]`; the store
  keeps it. The budget prices the placeholder, not the image. The strategy has
  no smaller image limit of its own, and the ceilings can't be set on it;
  `imageCeilings()` reports them. A history within both ceilings compiles as
  before. For one past them, a new image can turn an older one into the
  placeholder, which misses the provider's prompt cache from that place in the
  request, and on a model that binds thinking to the request that minted it, the
  replies after it go without their thinking.
