- **Host strategy authors:** `CompressionQuarantineRecordView.recordedCategory`
  (exported from the package root) widens from the literal type `null` to
  `string | null`: it now carries a refusal category when every refusal
  outcome in the record agrees on one. Code that typed or narrowed it as
  `null` stops compiling. Migration: type it `string | null`. Unchanged:
  records with no refusal outcome, or written before categories were kept,
  still report `null`, and the new per-outcome `refusalCategory` is
  optional, so a producer of the view written before it still conforms.
