- A compression call that fails because the provider doesn't serve the model (the code
  `model_not_found`, or Anthropic's `not_found_error` for a model) now pauses the compression lane and is tried again, as in any
  outage. It was taken as a rejection of the chunk or merge, which quarantined each one the
  lane reached, and most stayed quarantined after the model was back. A fallback model that
  isn't served still ends its own rung and pauses nothing.
