- The kv-unified subtree search scores its finished plans from the sums it
  carried along instead of walking each plan again. It chooses the same plans.
  Where the short proof that nothing has to change fails, planning a request
  on made-up stores takes 1.6 s instead of 1.9 s at 270,000 messages and 2.4 s
  instead of 2.75 s at 350,000. Where the proof holds, it hardly helps.
