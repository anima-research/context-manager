- The autobiographical strategies take a compile's token total from the
  entries they send, after the pairing repair, the image strip and the message
  cap (#459, #283). Before, a tool result the repair left out was still
  counted, a stub it added wasn't, and the hierarchical selection counted a
  stripped image, a cut summary and a combined recall pair at other prices
  than they go out at. `RenderStats.total`, its parts and
  `planVsActual.actual` have the new count, and the parts still add up to the
  total.
  - `request.stubTokens` is now part of `total`. A host that adds the two has
    to use `total` alone.
  - The request limit still counts the window as selected, plus the stubs, and
    refuses the requests it did before. That count is now in the stats, as
    `request.selectedTokens`. When a request goes out though its new total is
    past the limit, the manager logs a warning, at most once an hour.
  - Calibration still compares a provider count with the window as selected.
