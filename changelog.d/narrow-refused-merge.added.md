- **`compressionMergeSplitFallback`** (off by default) narrows a merge the
  summarizer refuses for its content to the summaries it refuses, so the
  others merge (#487). Without it, one refused summary keeps its whole group
  unmerged. With it, a group is tried as two halves, and so on down to two
  summaries, once the last of its `mergeAttemptLimit` attempts is refused and
  `compressionFallbackModel`, where set, hasn't written the merge either, or
  once that model refuses it after a last attempt that ended otherwise. A
  group not yet refused alone (as with a limit of 1, a first refusal on the
  last attempt, or an attempt alone that was cut off) is asked for alone
  first. What the model accepts merges. The rest stays quarantined: a summary
  whose neighbours merged without it, or two or three that were refused every
  way they can merge. A group whose last attempt ended otherwise (an error, an
  answer cut off or empty) and that the fallback model didn't refuse then, or
  that a policy block of either model ended, is quarantined whole, as without
  the option. A safety error on the last attempt counts as a refusal only if
  the fallback model then had its turn; one on a try ends that try, and it is
  narrowed no further.
  - The price is refused content sent again: for a group of six, up to 6 more
    refused calls after its attempts, or 7 where it had still to be asked
    alone.
  - What is left of the group is tried again later as any group refused alone,
    whole and without a new split. A single summary left has no merge to try,
    so only a clear frees it.
  - A host that builds the strategy's options from a list of known keys has to
    pass this one on. connectome-host doesn't yet.
  - The group's merge-quarantine record (`getMergeQuarantineStatus()`) is
    there while its parts are tried, one for each half once it is halved, and
    lists the whole group or half, also after some of it has merged. Clearing
    it while parts wait drops them and has the whole group tried again, with
    all its attempts, if it can still merge as it stands. Clearing the record
    of a single summary left queues no merge: it puts the summary back among
    the merge candidates and into later requests.
  - The debt report (`getCompressionDebt()`) counts such a record as a merge
    quarantine, but while parts of its group wait it doesn't make the report
    `critical` beside an old uncompressed chunk.
  - With `adaptiveResolution`, a part lets one waiting chunk go first, then
    runs, however little it would free. At the speculative cap it doesn't wait
    for one.
  - A group quarantined before the option is set is narrowed only once
    `clearMergeQuarantine` queues it again.
  - A version without `refusedAlone` that opens the store finds the parts'
    group quarantined and tries none of them. It drops the record of a group that partly merged,
    so a summary left alone is back in its merges and requests. A version with
    `refusedAlone` but without this option still sends the parts that wait. One
    that is refused is sent `mergeAttemptLimit` times, then once to
    `compressionFallbackModel`, where set, and is then quarantined in a record
    of its own beside the group's.
  - The compression log has a `merge:narrowed` entry for each step, and the
    drain and external-memory scripts read the option from their recipes.
