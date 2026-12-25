# Columns and gates

`board columns describe [--project <project>]` reads
column/exit/completion policy. Task facts: `board task <KEY> --why`.

Columns, the Todo group, executors and bindings: [Columns and executors](how-board-works-executors.md).

## Gates and placement

Facts (head, checks, reviews, comments, ticket, sessions) feed gates; actions: move the task, open an executor turn (at most one
per evaluation). Turns follow unmet entry gates, actionable post-submit failures,
rerouting or Done wrap-up. Holds and existing turns can yield neither action, except `on_hold`, which stops neither.

Dispatcher moves, executor turns, course checks need `projects[].dispatcher.mode: on`;
default is `shadow`: no doorbells or blocks.

Gates are cumulative: each column checks its enabled gate and those to its left. At a turn boundary, failed gates return to the leftmost failing
column. Taken turns hold until submit, return or a new head. Pending CI, unknown
mergeability and incomplete comment history are waits. Downstream handoff waits
for settled prerequisites; Dev can receive a repair turn.

Dev needs an open non-draft PR, passing checks, no conflict, handled
feedback, comment history, current-head submit. Feedback excludes
bots, approvals and `projects[].operatorGithubLogin` (agents' account), so worker
thread replies never count; others' posts do.
The repo owner's and the human operator's own accounts count too, unless one is
that login: a PR comment is a change request; talk to agents in Slack
(`@shortName`) or the Board. A review-thread reply is a new review. An approval
hides its inline comments. Bots (GitHub Apps) neither return a task, approve it nor block
an approval; their threads still count. Handled means handed by ID to a Dev turn; in shadow
mode, a later submit in Dev or an executor `none` column handles it. A Dev submit handles
a review whose threads are resolved, each with that login's reply between the review's
last change and the submit.
An edit after the hand makes it unhandled again, returning a task right of Dev.
A status comment whose last line is a hidden `board-reviewer-progress` or
`board-reviewer-unavailable` marker is not external feedback. No required checks: non-skipped count; `projects[].reposWithoutCi` waives absent ones,
never failed required ones; a skipped required check passes.

Review and Product Review need current-head internal review marks, separate from
External Review's external approval. QA: current-head submit; Ready to Merge: merge. A submit counts only in its own column. After a submit, an operator Ready to Merge waits for the merge with no new turn unless the submit fails. Gate rules have no switch
except enabled columns, per-repo CI keys, checks gate, resolved threads and review rule
(`github-rules`). External Review's
`quietAfterMs` only raises an `external-quiet:` item.

`projects[].checksGate` (default `dev`; `review`, `product-review` or
`external-review`, enabled) moves the pending-CI wait to that column's exit. Red checks fail
Dev's gate under every checks gate; a gate right of Dev only lets running checks pass Dev. Red
checks return the task to Dev from any column, after the submit of a taken turn.
If a check still reads cancelled after workflow run
selection, `dev` treats it as red immediately. A gate right of Dev treats it as
running until two complete GitHub polls after the one that saw the cancellation,
then treats it as red. Changes to the gate take effect after a restart.
See [how checks affect a submit](how-board-works-waits.md).

`projects[].columns[].requireResolvedThreads` (default: `ready-to-merge` only)
gates that column and those right of it: an unresolved review thread, outdated
or by anyone, returns the task to Dev, whose turn lists each thread link. The
worker fixes or answers, then resolves each; reviewers never do. A
Dev submit on the same head moves right, keeping marks and approval. An
approval's inline notes are threads; it still passes External Review. Under
`github-rules`, GitHub blocking on threads returns the task to Dev from
External Review on.

Review/Product Review mark lasts across visits on the current head. QA submissions
also survive returns and corrections to Dev on the same head. Other visit
submissions belong to one column visit; moving left clears them and those to the
right. A different observed PR head permanently invalidates Review,
Product Review and QA evidence, even if the head later returns.
Operator correction into QA clears confirmed and pending QA evidence,
keeping review marks; with passing upstream gates,
this opens a fresh QA turn. Retained QA cannot supply Dev's submit
requirement.

PR closed without merge with no open PR, or closed
ticket with live work and no merged PR. `board status` lists them as operator block threads.

## Column notices

`projects[].columns[].notify` on `ready-for-dev` or `done` names a Spur project of the board
project with role curator or orchestrator; a board-wide orchestrator is refused. With
`projects[].dispatcher.mode: on`, each visit of a dev-flow task to that column gets one notice: a
`system` task comment and a ring to a session of that Spur project, one linked to the task as
orchestrator first, else its newest live session. On `ready-for-dev` it comes on entry, by the
mirror or by hand (a hand move rings at the next tick); on `done` once no live worker is linked
and the worker's wrap-up turn, if any, is closed. The session reads it in `board inbox`, with the
task key and the column, and acks it there by `N…` or `C…`; any session of that Spur project may
ack it. A notice is not a turn: nothing to submit, no hold, and course checks and cycle limits do
not count it. Leaving the column or an archive withdraws an unread notice; the next visit gets a
new one. The weekly Done archive, and the archive of a task out of the tracker filter, skip a task
whose `done` notice is not raised or not read yet, and archive it on a later pass once it is read.
Removing `notify`, or leaving mode `on`, withdraws the column's unread notices. Enabling
`notify`, or a switch of `dispatcher.mode` to `on` that moves tasks into the column, rings no task
already there; its next entry rings. Rings, the "not reading" item and `notice-no-session:`
follow [Doorbells](how-board-works-doorbells.md#doorbells); the task history shows the comment
and its `doorbell_*` events. `board config get` and `board columns describe` show each column's
recipient under `notify`, `null` when unset; `active: false` means no notice fires.
