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
without a merged PR. Every configured GitHub repository and Spur must have a complete, unblind
view; every repository and Spur must confirm the absence of in-flight work with a complete poll
started strictly after the Board accepts the task's latest work change. A delayed change
invalidates earlier confirmations even when its source poll began earlier. Unchanged complete
polls can supply renewed confirmation; a disappearing worker is a new change that needs it.
After ticket closure, the first fresh confirmation from every required source
finishes the task; this can take two ordinary full polling rounds, rather than one global
round. A pending submit still holds the task. Open conflict PR links count as work
in flight. The move reason is `ticket_done_no_pr`; an effective merged PR, conflict-linked included, keeps
reason `merged`.
Reopening a ticket finished without a PR returns the task to To Do.

## Reviews tasks

A pull request found for review (`projects[].flows.reviews`) is a reviews task in Review
(`agent-review`), with no ticket. It never enters Done: it leaves the Board when its PR merges or
closes, and comes back when the PR reopens, unless you archived it. Once `flows.reviews` is
removed, the task stays as it is: a later read of its PR, `--refresh` included, changes nothing.

In `shadow` mode its column stays `agent-review` and the shadow column (`task_shadow_moved`)
follows the round rules: a pending request with no review of ours since goes to `agent-review`
(`review_due`); our changes requested to `author`, our approval to `approved` (`verdict`); a new
head after our approval is due again unless `roundOnNewHeadAfterApprove` is false; our approval
dismissed on the head goes to `author` (`approval_dismissed`) until a new verdict of ours, a new
request or, unless `roundOnNewHeadAfterApprove` is false, a new head; a draft gets no round; a
request withdrawn with no approval or changes requested of ours since goes to `done`
(`request_withdrawn`): a comment of ours does not keep it. Ours means `reviewerLogin` or a team
in `teams`. `board order` refuses a reviews task (`order_not_allowed`).
`board columns describe` lists the reviews columns under `flows`.

## Merged PR alerts

When the Board first observes a linked PR as merged on a GitHub Issue task, it waits to raise a
new worker idle alert. The usual idle rules resume once a poll started after that observation
reads the issue or confirms it is missing, or after two GitHub Issues poll intervals have elapsed
since the observation, whichever comes first. An existing idle alert can stay open during the wait.
Entering Done clears any worker idle alert, even while the wrap-up turn is open. PRs already
recorded as merged at upgrade keep their prior idle alert timing.

An agent holding the current open non-Done turn raises an `ended-turn:` item (`worker_ended`) when
it ends, whatever its PRs; it has no `health:` item (see the [inbox](how-board-works-inbox.md)).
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

Entering Done opens one wrap-up turn (`done: wrap up`) for the live worker, or for the Done
column's orchestrator (`projects[].columns[].orchestrator`); none for an operator Done or when
neither a live worker nor a Done orchestrator is available. It closes like any turn (submit, the task leaving Done, archive), and
also when its holder session ends: that close shows `turn_closed` outcome `moved`, and the
holder's end raises no stall block on it. An untaken wrap-up turn closes the same way when no
recipient is left: no live worker is linked to the task (its worker ended, stopped without an
end time, or was unlinked) and Done has no orchestrator. That close raises no stall question
and waits for a complete Spur read, not while Spur is blind or stale; a turn already left open
closes on the first such read. A worker Spur still lists as completed or errored without an end
time counts as linked and live here, so its wrap-up stays open until Spur reports the end or the
worker is unlinked. If wrap-up work remains, resume or relink a worker. After an
end, a live worker
still linked to the task, or the Done orchestrator, gets a new one.

On a task with no linked PR, its holder closes the wrap-up turn with keyed
`board submit <turn> --reason <text>`; with a linked PR, submit the PR head the turn
names: its `head` in `board inbox` and `board task <task> --why`.
