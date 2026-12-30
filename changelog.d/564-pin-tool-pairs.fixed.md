- With `AutobiographicalStrategy`, a new pin or document mark on only one half
  of a tool call and its result now covers both (#564). Before, a pinned result
  was left out of requests once its call was folded, and a pinned call was sent
  with a stub.
  - **Pins made before this change stay as they are: remove them and pin the
    message again.**
  - The pin is stored as a wider range, over the messages between the two as
    well, and `listPins` shows it. A document mark can now span several
    messages. A wider pin costs more budget, so a compile whose budget was only
    just enough can now be refused with `OverBudgetError` or
    `UncoveredDropError`.
  - A half more than 7 messages away, not stored yet (a call pinned before its
    result arrives), or behind a message locked with `lockChunk` isn't covered,
    and the pin logs a warning.
  - `KnowledgeStrategy` still stores pins as named, until #566 is fixed.
  - `PinnableStrategy`'s `pinRange` and `markDocument` get the manager's view
    of the messages as an optional last argument. A subclass that overrides
    them passes it on to get the wider pin.
