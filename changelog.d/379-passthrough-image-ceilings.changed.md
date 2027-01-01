- `PassthroughStrategy`, the default, keeps the history it compiles within the
  other strategies' default image ceilings: 500 images and 24 MiB of inline
  payload (#379). It applied a token budget but no image ceilings, so a compile
  could exceed the provider's limit of 600 images and documents, or membrane's
  default 28 MiB message cap. A history under both ceilings compiles as before.
  - **What counts:** every image in the agent's window, nested in a tool result
    or not, generated ones too, also in messages the token budget then leaves
    out. Payload is counted in base64 characters, or the payload characters of
    a data URL, not final request bytes.
  - **Past a ceiling:** the oldest images are sent as `[image not shown: this
    context keeps only some images]`, priced as text, until the rest fit 80% of
    both ceilings. The message that passed the ceiling loses images only as far
    as the ceiling itself asks. An image larger than the whole byte ceiling is
    always replaced, and costs the others nothing. The store keeps the
    originals.
  - **Cost at a ceiling:** between two trims the history only grows at its end.
    With one image a turn, that is about 100 turns at the image ceiling, and
    five at the byte ceiling with images of 1.5 MiB. Each trim rewrites the
    prompt cache from the first image it replaces, and with thinking binding
    enabled, the replies after that image lose their thinking for good. The cut
    is worked out from the stored messages alone, so a restart gives the same
    one, and a replaced image doesn't come back as the history grows. Editing
    or removing a message can move the cut either way.
  - **Settings:** the constructor takes `imageCeiling` and `imageByteCeiling`
    (`PassthroughOptions`), as the other strategies do. 0 is no ceiling, so
    `new PassthroughStrategy({ imageCeiling: 0, imageByteCeiling: 0 })` sends
    every image, as before. `imageCeilings()` reports them.
