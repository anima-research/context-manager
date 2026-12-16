- **`KnowledgeStrategy` no longer summarizes its newest run of messages while that run can still grow (#303).** Each message
  that left the recent window could start another summary, so a long task ended up with many summaries of a call or two
  each. The run now goes out raw until it fills a chunk or the phase changes, as under `AutobiographicalStrategy`.
