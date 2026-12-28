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
  - Records already in a store count from 0: where the store holds enough
    summaries, the next merge that lands brings the group its next try.
