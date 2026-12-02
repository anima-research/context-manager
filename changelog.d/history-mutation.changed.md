- **Hosts with `recallEnvelope: 'xml'` and imported or edited memories:**
  the recall envelope of a summary gains `writtenBy` when the summary's
  text came from outside the strategy, and names who wrote it
  (`external.by` isn't empty). Its carriers gain it too. The value escapes
  `&`, `<`, `>`, `"` and line breaks as character references. A summary
  that `importExternalMemory` or `editSummaryText` stored before this
  release gains it as well, so the first compile after the upgrade that
  renders such a summary sends different bytes once, and so does a
  compression or merge request whose prompt holds it. That request can
  miss its cached prefix once, and a quarantine entry keyed by its hash no
  longer matches it.
