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
  - Pin after the calls and results are visible to the strategy (after
    `presentRows`, when used). If a message a new raw pin or mark names isn't
    visible, the pin keeps the named ids and logs a warning. Otherwise it widens
    for the pairs it finds, and still warns about a call or result whose other
    half is further away, not visible, or behind a message locked with
    `lockChunk`. Later arrivals don't extend it: remove it and pin again.
    Pinning each half separately can work for two that are further apart.
  - A lock stored under adaptive resolution isn't seen by a pin made without
    it. Under `kv-unified`, a lock that is incompatible with a pin over it in
    the folded middle can refuse compiles.
  - If either end of the range leaves the view, the range stops applying.
    Presenting an end again (`presentRows`) can stretch it.
  - A positive effective bound (a valid `level`, otherwise a valid `maxLevel`)
    keeps the named ids under every solver, as before. A bound of 0, or none,
    allows widening. A document mark uses the same range rules as a pin.
  - `KnowledgeStrategy` doesn't widen new pins until #566 is fixed. It still
    reads ranges already stored in the same namespace, including widened ones.
