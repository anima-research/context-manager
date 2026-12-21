- **Hosts:** context-manager accepts `@animalabs/chronicle`
  `^0.6.0 || ^0.7.0 || ^0.8.0 || ^0.9.0` (was `^0.6.0 || ^0.7.0 || ^0.8.0`),
  so a host whose own chronicle is 0.9.0 shares it with context-manager, where
  before context-manager installed its own 0.8 beside it. A lockfile's 0.6,
  0.7 or 0.8 is still admitted. A host with no chronicle of its own now gets
  0.9.0 on a fresh install, where it got 0.8. chronicle 0.9.0's store opens
  both ways with older releases. Its breaking changes reach the history
  queries (`queryStateIndexRange`, `queryStateIndexEq`,
  `getStateIndexValueCounts`): they now throw where the log can't be read,
  and a range query with a NaN bound is an error. context-manager's handling
  of a `null` answer (register the field again, ask once more) is unchanged.
  The full notes are in
  [chronicle 0.9.0's release](https://github.com/anima-research/chronicle/releases/tag/v0.9.0).
