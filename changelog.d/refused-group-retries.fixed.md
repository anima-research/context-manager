- A group of summaries refused alone gets its second and third try also where
  the model, the system prompt, the tools and the merge instruction stay the
  same (#557). Before, once a try that followed a landed merge was refused, no
  later landing brought another, so two refusals in a passing spell could keep a
  healthy group out of later compression requests until its record was cleared.
  - The second try now comes with the first merge that lands after the store
    has written 50 more summaries, the third with the first after 400 more:
    about 8 and 64 merges at the default `mergeThreshold`. A change of those
    parts still brings it sooner, at the next landing.
  - The limit stays three tries on a model. So a group the model refuses every
    time costs two refused calls more than before, spread over that time.
  - The merge instruction counts as changed when the text that is sent changes:
    also where a release rewords the built-in one, or a strategy's own
    `getSourceMergeInstruction` does. Before, only the configured templates and
    reminders counted, also ones the group doesn't use.
  - Records already in a store count as changed once: a group in them gets its
    next try, if it has one left, at the next landing, or at once if it wasn't
    tried again yet.
