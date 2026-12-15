- A compile builds its rendered layout (`provenance.layout`) only when it is
  read, as `acceptRound` does, so a compile whose round is never accepted no
  longer walks the whole history for it. The layout is still the compile's
  own, whatever changed since.
