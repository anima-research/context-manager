- **Under `adaptiveResolution`, opening a store whose saved token multiplier is below 1 no longer chunks messages inside
  its recent window (#484).** The open priced messages at 1 until the first compile, so a restart could move up to two
  fifths of that window, counted in tokens, into chunks for good, and the window stayed short until new messages filled
  it. A switch to a branch with a lower multiplier did the same. Chunks closed there earlier stay.
