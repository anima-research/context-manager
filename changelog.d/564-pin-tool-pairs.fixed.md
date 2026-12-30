- With `AutobiographicalStrategy`, a new raw pin or document mark that covers only
  one half of a tool call and its result is widened when it is made, like a
  single range pin over both (#564). Before, a pinned result could be left out
  of requests once its call was folded, and a pinned call could be sent with a
  stub.
  - **Pins made before this change stay as they are: remove them and pin the
    message again.**
  - The range includes the messages between the two and follows the other pairs
    it meets, up to 7 messages per pair and 7 extra messages at each end.
    `listPins` shows it, and a document mark can now span several messages. A
    wider pin costs more budget, so a compile whose budget was only just enough
    can now be refused with `OverBudgetError` or `UncoveredDropError`.
  - Pin once both messages are visible to the strategy (after `presentRows`,
    when used). A half that is further away, not visible yet, or behind a
    message locked with `lockChunk` isn't covered, and the pin logs a warning.
    Pinning each half separately can work for two that are further apart.
  - A lock stored under adaptive resolution isn't seen by a pin made without
    it. Under `kv-unified`, a lock that is incompatible with a pin over it in
    the folded middle can refuse compiles.
  - If either end of the range leaves the view, the range stops applying.
    Presenting an end again (`presentRows`) can stretch it.
  - A pin with a `level` or `maxLevel` above 0 is stored as named under every
    solver, as before, and so is any pin of `KnowledgeStrategy`, until #566 is
    fixed.
