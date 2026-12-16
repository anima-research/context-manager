- `kv-unified`: a compile whose subtree search meets many exact ties no longer
  builds a text and a map over the whole history for each tied label, which
  could take tens of seconds and gigabytes on a long history (#541). The cuts
  chosen are the same.
