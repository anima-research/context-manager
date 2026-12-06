- **Host strategy authors:** `CompressionQuarantineRecordView.recordedCategory`
  widens from `null` to `string | null`. It reads `cyber` on a record a
  provider's policy block ended, and `null` otherwise. Code that assigned the
  field's type to a `null`-only slot, or narrowed on it, needs updating.
