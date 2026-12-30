- A group of summaries that later compression requests leave out because the
  model refused it alone (#456) is tried alone again, up to three times on a
  model, so a passing spell of refusals needn't keep a healthy group out (#557).
  - The first try is due with the next merge that lands on `compressionModel`,
    or without one when that model, the system prompt, the tools or the merge
    instruction change.
  - After a try that is refused, the next is due with the first merge that
    lands once more summaries have been written, of any level: 50 before the
    second try, 400 before the third. That is about 8 and 64 merges at the
    default `mergeThreshold`. A change of the prompt, the tools or the
    instruction makes it due sooner, with the next merge that lands. Another
    model has three tries of its own.
  - One try waits at a time, and the group tried least goes first, so where
    several groups are due, a try can come later than that.
  - A group the model refuses every time costs three refused calls on that
    model, spread over that time. A provider's policy block uses up all the
    tries on the model it came from.
  - The merge instruction counts as changed when the text that is sent changes:
    by a template or reminder the group uses, by a release that rewords the
    built-in text, or by a strategy's own `getSourceMergeInstruction`.
