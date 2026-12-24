# Turn waits

How a wait ends, its limits and Spur blind: [How a turn wait ends](how-board-works-wait-ends.md).

## Start a wait

Wait only on what the Board cannot see: a busy test stand, no free slot, high machine load,
someone else's deploy, an outside service you call. Not on your own work (review fixes, tests,
checks, rebasing): work holding the turn, so a stall reaches the operator; a wait hides it.
Not on what the Board watches (CI runs in any state, reviews, approvals, mergeability, merges):
submit the head and stop; red checks or other needs bring a new Dev turn.
If your next step needs it (you merge, or shadow mode), wait for it.
A person's answer to a question you asked in the task's pull request is not that: ask there,
then hold with `--watch pr-comment` (below).

A submit needs no green checks. Running checks hold the task at the `checksGate` column's exit
(Dev by default); red checks, a cancelled run included, return it to Dev with a new turn. With
`checksGate` right of Dev, a cancelled run counts as running for about two GitHub poll intervals
first. Only the latest run of each check counts, so a rerun on the same head replaces a
cancelled run. A skipped, cancelled, failed or timed-out required check, and a failed or timed-out
check that is not required, follows the newest run of its workflow for the same event on the PR head. If that run has the check, its result counts. If the check
has yet to appear, it counts as running until that run finishes. If the run finishes without
the check, the prior result counts again; a skipped required check instead takes the result of the
newest later run that has the check, if that result is failed or still running. A skipped required check passes, but it never hides
the same check failing or still running in the newest run with another trigger that has it. When the PR has required checks, only those count, and the Board does not watch the
others. While GitHub computes mergeability, the task waits where it is (at Dev's exit while in Dev); a conflict returns it to
Dev with a new turn. In a repo with `ignoreChecks: true`, checks never hold the task or return it to Dev, except that External Review under `approvalRule: github-rules` still waits for GitHub's required checks.

To wait on a taken, open turn you hold, instead of sitting quiet:
`board wait <turn> --for <minutes> --reason <text> --key <key>` (MCP `task_wait`).

- `--for` is whole minutes, 1 to 120. `--reason` is up to 200 characters and not blank.
- Only the session that took the turn may wait on it, the operator after a takeover included.
  An untaken turn or one another session holds answers `not_turn_taker`; a closed turn or one of
  an earlier column visit `turn_closed`; an archived task `task_archived`.
- The answer is `{turn, wait: {reason, since, wakesAt}, waits}`; `waits` counts this turn's waits.
- A new wait on a waiting turn replaces it: the old one ends `closed` and its time counts.
- Starting a wait drops the turn's unsent quiet-turn reminder.

Hold instead when the answer comes from outside the Board (a person in the ticket) and can take
longer than the wait limits: keyed `board hold <task> --reason <text>`
([Holds](how-board-works-holds.md)). The operator is reminded of an open hold once a
`thresholds.holdReminderMs`, a day by default. When the answer comes in the task's ticket, ask
there and add `--watch comment`: a new comment ends the hold and rings you. When it is due from a
person in the task's pull request, ask there and add `--watch pr-comment`: their comment or
review, or a close, ends the hold and rings you
([Watch the ticket or the pull request](how-board-works-hold-watch.md)).

## A red check and its rerun

On a Dev turn whose reason names `checks_red`, under any `projects[].checksGate`, when you rerun
the red check on the same head instead of pushing: the failed result counts until the Board reads
the rerun's new run on the head (its next poll, a submit's own read or `--refresh`). Then a failed
or timed-out check of a workflow run, or a cancelled required one, follows that run: running until
its job reports, then the job's result. Read the red check in
`board task <task> --refresh --why`: the `dev` entry of `why.gates` has a condition whose
`conditions[].reason` is `checks_red` (its `condition` is `checks_green` when CI gates Dev,
`checks_not_red` when CI gates a later column); the open turn's own reason keeps `checks_red`
until the turn closes. Once the run has finished and that reason is still there, check the
rerun's job result on GitHub before changing code; if the job failed again or the run had no such
check, the failure stands: fix it and push. If the rerun's run has finished and the Dev gate still
has `checks_red` but GitHub shows no failed, cancelled or missing counted check, stop refreshing
and ask with keyed `board ask <task> <text>`, naming the check. Other red results, such as a
commit status, stay red
until the rerun's own result shows. A submit while it still reads red is accepted and, once
confirmed, opens a new Dev turn at once. So keep the turn, without `board wait`: work on what the
pull request has (new reviews, unresolved threads) and submit once that reason is gone. A pushed
fix still
follows "submit the head and stop" in [Start a wait](#start-a-wait). A wait ends on its time or
the operator's end, both of which ring you, or without a ring on a submit, a close, a take, a new
wait or the end of your session ([wait ends](how-board-works-wait-ends.md)); a finished check or
a review posted while you hold the turn neither ends it nor rings you.

## While it waits

Until the wait ends the Board raises no quiet-turn reminder, no `stuck-turn:` item and no
`worker_idle` health item for the turn. A `stuck-turn:` item raised before the wait clears on the
next reconcile. `stuck_worker`, `needs_input`, turn-stall and ended-holder items still fire.

`worker_idle` also stays off for `health.idleInDevAfterMs` after the wait runs out (`woken` or
`limit`) or the operator ends it (`ended`), while you still hold the open turn. A take, a submit or a close grants no grace.

`board status`, `board task <task> --why`, `board inbox` and `task.get` show the active wait on
the turn as `wait: {reason, since, wakesAt}`; it is absent with no active wait.

## The wake

The first tick at or after `wakesAt` (ticks run every minute) ends the wait `woken` and rings you
once (an operator holder, or a worker whose task link the operator removed, is not rung; the
wait just ends):

`<KEY> turn T<n> wait ended: <reason>; check board inbox (N<id>-<ring>)`

The reason is the one you gave, on one line. The wake ring follows the normal doorbell rules: it
waits while you are busy or Spur is blind, ends silently with no live holder session and is
dropped when the turn closes or is taken. The quiet clock restarts at the wake, so the normal
reminder and then `stuck-turn:` follow if you stay quiet. If this take's reminder was already
delivered, no second reminder comes before the `stuck-turn:` item (one reminder per take).

## End a wait early

The operator can end the active wait on an open turn at once: `board wait <turn> --end --key <key>`
(MCP `task_wait` with `end: true`), or `End wait` on the task panel's wait strip.

- Pass `--end` alone: with `--for` or `--reason` the call answers `usage`, as does a call with
  none of the three.
- The holder or another session with a grant gets `not_operator`; a caller with no grant
  `forbidden`. A turn with no active wait answers `no_active_wait`, a closed turn or one of an
  earlier column visit `turn_closed`, an archived task `task_archived`. A refusal writes nothing.
- The answer is `{turn, waits}`. The wait ends `ended`, and the time it ran counts toward the
  turn's limits.

An agent holder is rung once, by the wake ring's rules:

`<KEY> turn T<n> wait ended by the operator: <reason>; check board inbox (N<id>-<ring>)`

No ring goes to the operator token, to an operator session that ends its own wait, to a worker
whose task link the operator removed or to a holder whose session ended. The quiet clock
restarts at the end, as after a wake.
