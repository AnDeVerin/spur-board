# Done follows the ticket

Merged PR alerts and the wrap-up turn: [Merged PR alerts and Done wrap-up](how-board-works-done-wrap-up.md).

## Done follows the ticket

One linked PR merging does not by itself finish the task. Done: `projects[].tracker.doneStatuses` for Jira; for GitHub, the Issue must be
closed. A merged PR holds the task until the ticket is done; to continue the work, change the
ticket, in the tracker filter or manually included, at or after the newest eligible merge (for
example, move it back to in progress), then link another PR. When no merged PR of the task has a
stored merge time (facts from before the dispatcher), work instead resumes once the ticket, in the
tracker filter or manually included, is seen open at or past the judged PR's last update plus the
tracker interval.

A done ticket also finishes a task with no open linked PR and no live linked worker, even
without a merged PR. Every configured GitHub repository and every source of the task's workers
(Spur or a worker project's session provider, plus those of the task's linked sessions) must have a
complete, unblind view and confirm the absence of in-flight work with a complete poll started
strictly after the Board accepts the task's latest work change. A delayed change
invalidates earlier confirmations even when its source poll began earlier. Unchanged complete
polls can supply renewed confirmation; a disappearing worker is a new change that needs it.
After ticket closure, the first fresh confirmation from every required source
finishes the task; this can take two ordinary full polling rounds, rather than one global
round. A pending submit still holds the task. Open conflict PR links count as work
in flight. The move reason is `ticket_done_no_pr`; an effective merged PR, conflict-linked included, keeps
reason `merged`.
Reopening a ticket finished without a PR returns the task to To Do.

## A task without code

A Dev worker whose task needs no code cannot submit its Dev turn without a commit
(`submit_sha_required`): it posts the result with keyed `board comment <task> <text>`, then
ends its session. Its end raises the operator's `ended-turn:` item (`worker_ended`); once the
ticket is done, the polls above move the task to Done (`ticket_done_no_pr`), which closes the
Dev turn.

A ticket done while a linked session is live or a linked PR is open, with no PR merged, raises
an `anomaly` item (`ticket-closed:`) with an operator block once a complete GitHub poll follows
the close; it clears once that no longer holds: the work ends, a PR merges or the ticket reopens.

No ring tells the worker any of this. Only the Done gate's `waitsFor` in
`board task <task> --why` says what Done waits for, by its first unmet condition, for example
`GitHub to be readable`, `ticket to close, with no open PR and no live worker`,
`the worker session to end, with no open PR`,
`fresh polls of Spur and every GitHub repository since the last change` or
`the next dispatcher pass to move it to done`. When the task's workers come from a session
provider, the Done gate's fresh-polls text names each source not yet fresh, GitHub included, for
example `fresh polls of session provider codex since the last change`. For a finished ticket with
no open turn and no hold higher in the order, the lead `why.waitsFor` names each worker source
that is blind or has no complete poll since the last change, a readable one with an older poll
included, for example `Spur and session provider codex to be readable`; with an open turn, look
in the Done gate line.

## Reviews tasks

This page covers the dev flow, where Done is final. A reviews task's `done` is not final: see
[Reviews flow](how-board-works-reviews-done.md).
