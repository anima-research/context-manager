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
  - The request limit refuses the requests it did before. It still counts the
    window as selected, which the stats now give as `request.selectedTokens`,
    and adds the stubs, `request.stubTokens`. That doesn't guarantee that the
    finished request fits. For that, add the overhead, the message injections
    and the reply's reserve to `total.tokens`. When a live request is past the
    limit by that sum, the manager logs a warning, at most once an hour.
  - A host that compares `total` with a cap of its own may decide differently
    than before.
  - Calibration still compares a provider count with the window as selected.
