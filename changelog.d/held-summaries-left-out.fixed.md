- `AutobiographicalStrategy`, and `KnowledgeStrategy`, which extends it, no
  longer let one refused summary quarantine every merge after it (#456).
  - The last of the `mergeAttemptLimit` attempts at a merge the summarizer
    refused now carries the group's summaries alone, without the head window
    or recalled history, as `compressionMergeSourceOnlyFallback` has it for
    any merge. A group refused for something before it merges there. The limit
    doesn't change. Where the model refused every attempt before that one,
    and that one fails otherwise (a safety error of the provider, an answer
    cut off), `compressionFallbackModel`, where set, still has its turn: one
    call more than before. With a limit of 1 there is no such attempt.
  - Where the summaries alone are refused too, the merge-quarantine record
    keeps that as `refusedAlone`, and the requests that compress a later
    chunk, merge later summaries, or write a transition summary leave them
    out, with the summaries and messages under them, also where a pin would
    show one of those raw. The agent's own context doesn't change. The
    request says nothing of the gap; the compression log's entry for a
    chunk's or merge's call names the summaries (`excluded_summary_ids`).
  - The request for the summaries alone still carries the system prompt, the
    tools and the merge instruction, so a trigger there, or a spell of
    refusals, marks healthy groups too. The mark is therefore provisional: a
    group is tried alone again after a later merge lands on
    `compressionModel` or, the first time, when that model or those parts
    change. The group tried least goes first. If its try lands, the group has
    merged and its record goes. If it is refused, the mark stands. A group
    gets at most three such tries on a model, whatever keeps changing, and one
    refusal ends a try. Once a try that followed a landing is refused, later
    landings don't bring another until that model or those parts change; if
    none does, the group stays out until its record is cleared.
    `compressionFallbackModel` isn't asked in these tries.
  - Refused means a refusal by the model, or a policy block or safety error
    of its provider. The summaries of a merge that failed otherwise, or was
    refused only with history in its request, stay in the requests, and so
    does one held with `mergeHoldSummaryIds`. A model that a policy block
    came from isn't sent the merge again, so a merge blocked with no
    `compressionFallbackModel` to go to stays in them too.
  - A summary is left out until it merges, is gone, or the record is cleared,
    also where its group can no longer merge as it stands, as after a host
    deletes a message under it. So such a record now stays until none of its
    summaries is left unmerged; before, it went once one of them had merged
    or was gone. A record that stays only for this keeps the debt report
    `degraded`, not `critical`.
  - Where this leaves a transition summary nothing to summarize,
    `generateTransitionSummary()` makes no call and throws, so
    `resetHeadWindow()` without a text stores nothing.
- A chunk refused with its history first retries with the merged summary
  shown as its children that got an earlier chunk past a refusal
  (`provenance.expandedRecallId`), and then with the newest ones, as before.
  Otherwise such a summary was out of reach once three newer ones had merged.
  A summary carried up a level (`carryStrandedSummaries`) is shown as the
  children of the one it carries, no longer as that one, whose text is the same.
- The summaries are left out once their own merge is quarantined. Until
  then later chunks still recall them. Without `compressionSourceOnlyFallback`
  or `compressionSourceOnly`, those chunks can all be refused and quarantined before
  such a merge is tried, as before this change.
- **Upgrading:** a record an earlier release wrote doesn't tell what its
  request carried, so its summaries stay in the requests, as before. On a
  store where refusals have spread, clear the merge quarantine once: groups
  that were refused only for their history then merge, and the refused one is
  found and left out. `clearMergeQuarantine()` is a method of the strategy
  (`manager.getStrategy()`); connectome-host has no command for it. For a
  copied store there is `scripts/drain-autobiographical.ts` with
  `--clear-merge-quarantine=<key>`. The method clears every record, or the
  one whose key it's given; a group that still stands as it was is queued again, and the
  others return to normal merge formation. It can be called at any time.
