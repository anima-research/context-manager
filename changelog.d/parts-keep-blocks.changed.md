- With `adaptiveResolution`, a message stored in parts keeps its other blocks
  in the adaptive middle. A run of a body's raw parts there used to go out as
  their text alone, so a long reply lost its thinking and its tool call, the
  call's result was then dropped by pairing repair, and a long user message
  lost its images. The middle, kv-unified's cache check, and the head and
  recent windows now join every run of a body's raw parts, a lone part
  included, with `joinBodyParts`, newly exported: their non-text blocks in
  stored order, then their text, left out where the joined text is empty. A
  lone part used to go out as stored, text first. `concatBodyGroups` keeps
  non-text blocks in place of writing placeholders, and leaves out the text
  block where the joined text is empty.
- Where the recent window starts inside a long reply that made a tool call, the
  reply goes out in two entries with the call's result between them: its
  thinking, its call and the text of its middle parts, then the result, then
  the rest of its text, then `[tool result moved during context repair]` where
  the result was stored, if that message held nothing else. It used to go out as text alone, without the call or
  its result. Where the reply's first part is folded into a summary, its call
  is folded with it, and a result still raw is left out, as before.
- The middle now sends and prices each raw part cut at `maxMessageTokens`, as
  the head and recent windows do. Where the cap is under a part's size, the
  middle's document text is cut where it used to go out whole, and a compile
  its uncut price refused can now fit.
- Each image is kept or stripped by the verdict of the part it's stored on.
- **Without `adaptiveResolution` too**, an image in a tool result that pairing
  repair moved up beside its call is now kept or stripped by the place of the
  message it's stored on. It used to count as older than every other image, or
  as part of a later message whose results it joined: `imageStripDepthTokens`
  could strip it however recent it was, and `maxLiveImages` or
  `maxLiveImageBytes` could strip it and keep an older one. Under
  `imageStripHysteresisRatio` it was already judged by its own message. The
  first compile after the upgrade can send a different image there, which
  costs one cache miss and, with thinking binding, the thinking after it.
- **Hosts on the OpenAI Responses API:** a long reply stored in parts now goes
  out of the middle as the head and recent windows already sent it: its
  reasoning and function call items as they were minted, then its text as a
  message without its item id or `phase`, then the call's output. The middle
  used to send its text alone. This order hasn't been tried against the API.
- **Hosts upgrading a store where a split message holds a block other than
  text, or a part the cap cuts:** the first compile after the upgrade can send
  that message differently. The provider's cached prefix then misses once,
  from the first message that changed; with thinking binding, thinking from
  that message on is left out, as after any change to history already sent;
  and kv-unified credits no cache marker past it. A calibration multiplier
  learned before the upgrade is set aside and learned again from the next
  sample.
