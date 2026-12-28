# Done follows the ticket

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

## Merged PR alerts

When the Board first observes a linked PR as merged on a GitHub Issue task, it waits to raise a
new worker idle alert. The usual idle rules resume once a poll started after that observation
reads the issue or confirms it is missing, or after two GitHub Issues poll intervals have elapsed
since the observation, whichever comes first. An existing idle alert can stay open during the wait.
Entering Done clears any worker idle alert, even while the wrap-up turn is open. PRs already
recorded as merged at upgrade keep their prior idle alert timing.

An agent holding the current open non-Done turn raises an `ended-turn:` item (`worker_ended`) when
it ends, whatever its PRs; it has no `health:` item (see the [inbox](how-board-works-observations.md)).
Without a turn, a worker that completed, was killed or vanished raises its `health:` item
(`anomaly`, `worker_ended` or `board_observation`) while the ticket is not done, no worker is live
and no open or counting merged PR is linked, once a complete Spur poll and complete PR polls follow
its end. A merged PR counts, and so suppresses these items, while the ticket is not done, unless one
of these holds:

- the ticket changed in any way (status, label, comment) at or after the newest eligible merge
  while in the tracker filter or manually included; when no merged PR has a stored merge time, it
  was seen open at or past the judged PR's last update plus the tracker interval;
- a linked PR closed unmerged at or after the newest merge opened its closed-without-merge block,
  once complete PR polls follow the close and the ticket, in the tracker filter or manually
  included, is seen not done one tracker interval after the newest merge. After a merge, that
  block itself waits for the same sighting, so a ticket the merge edits and closes within the
  interval raises nothing.

A merged PR linked as a conflict counts like an active one, for the dispatcher's Done move and
here alike, unless an active link of the task merged too: then the active merges decide which PR
is judged and which merge the ticket change must follow. The newest merge of the closed-without-merge block and its interval is always that of any link
kind, so a conflict merge after an active one supersedes the closes before it. The alert text says
`PR <repo>#<n> merged, ticket reopened` after such a ticket change (not when no merged PR has a
stored merge time), else `no PR`.

## Done wrap-up

Entering Done opens one wrap-up turn (`done: wrap up`): for the Done column's orchestrator
(`projects[].columns[].orchestrator`, set there or filled board-wide) when it has one, and the
worker gets none; else for the live worker; none for an operator Done, or when Done has no
orchestrator and no worker is live. It closes like any turn (submit, the task leaving Done, archive), and
also when its holder session ends: that close shows `turn_closed` outcome `moved`, and the
holder's end raises no stall block on it. An untaken wrap-up turn closes the same way when no
recipient is left: no live worker is linked to the task (its worker ended, stopped without an
end time, or was unlinked) and Done has no orchestrator. A worker Spur stopped for silence
(`stopReason: stale_timeout`, still listed, health not `error`) still counts: the wrap-up stays
open and its ring wakes the worker. That close raises no stall question
and waits for a complete Spur read, not while Spur is blind or stale; a turn already left open
closes on the first such read. A worker Spur still lists as completed or errored without an end
time counts as linked and live here, so its wrap-up stays open until Spur reports the end or the
worker is unlinked. If wrap-up work remains, resume or relink a worker. After an
end, the next pass opens a new one by the same rule: the Done orchestrator, else a live worker
still linked to the task. With `projects[].columns[].notify` on `done`, its Spur project gets a
[column notice](how-board-works-columns.md#column-notices), not a turn, once no live worker is
linked and the worker's wrap-up turn, if any, is closed. The notice reflects what the Board read when
it was created: before reusing the worker's slot, the recipient checks the provider's session list.

On a task with no linked PR, its holder closes the wrap-up turn with keyed
`board submit <turn> --reason <text>`; with a linked PR, submit the PR head the turn
names: its `head` in `board inbox` and `board task <task> --why`.
