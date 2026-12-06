- **Host strategy authors:** `CompressionQuarantineRecordView.recordedCategory`
  widens from `null` to `string | null`. It reads `cyber` on a record a
  provider's policy block ended, and `null` otherwise. **Migration:** code
  that assigned the field's type to a `null`-only slot, or narrowed on it,
  needs updating. **Unchanged:** the view's other fields, including
  `recordedProvider`, which stays `null`; records written before this
  version, which read `null`; and records of a model's own refusal.
