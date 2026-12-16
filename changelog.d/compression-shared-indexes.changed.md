- One L1 compression or merge reads the message positions, L1 coverage and
  summaries by id that the strategy already keeps, instead of building each
  from the whole history for every call. Requests and stored state are
  unchanged.
