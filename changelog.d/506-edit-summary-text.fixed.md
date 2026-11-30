- `editSummaryText` writes each entry that carries the edited summary up a
  level again, as its copy (text, tokens, `external`, no response blocks),
  in the same write as the summary, so that the two never part. In 0.29.0
  each carrier kept the old text. A store that 0.29.0 edited keeps those
  carriers until the summary is edited again: running the same edit again,
  with `--drop-response-content` where a carrier still holds response
  blocks, rewrites them. Before it writes, the edit checks the stored
  summaries and chunk records against the ones that the strategy holds.
  After another handle's write, or where that read fails, the edit is
  refused, dry or not. A write that throws says whether it landed, as the
  store reads back, and the strategy then holds what the store holds. Where
  the read back fails, or finds neither the old summaries nor the new, the
  strategy refuses work until it is initialized again. An edit made while a
  merge of the same strategy has its model call out keeps its text, as in
  0.29.0: the merge marks the summaries that the strategy holds, not the
  copies that it took at its start. The edit is still for a strategy with no
  compression in progress, as `ExternalMemoryStrategy` says: such a merge is
  written from what its request showed before the edit. An edit clears the
  strategy's memo of recall-answer prices, and so does taking up summaries
  from the store.
