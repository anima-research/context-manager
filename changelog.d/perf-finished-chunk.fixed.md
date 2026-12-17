- A chunk whose compression finished after a message arrived is no longer
  taken up a second time, also where the strategy waited on another one's
  call for it. The next tick found its record already compressed,
  logged "changed in the store ... another instance", and loaded every summary
  and rebuilt every chunk again.
