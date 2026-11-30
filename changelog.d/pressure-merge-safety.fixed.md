- Revalidate pending summary merges before a carrier retry and before landing.
  A newly visible gap prevents stale parenting, and a newly held source waits
  without another send. Budget pressure can reoffer a resolved topology-only
  quarantine, and failed queue writes no longer leave memory-only intent.
  A pressure enqueue write error can reject a compile even when its current
  cut would otherwise be admitted under grace.
