# Reviews flow

## Reviews tasks

A pull request found for review (`projects[].flows.reviews`) becomes a reviews task in Review
(`agent-review`), with no ticket, unless a dev task holds it
([below](#one-pull-request-one-task)). Its columns are `agent-review`, `yours`, `author`,
`approved` and `done`; `board columns describe` lists them under `flows`. `board order` refuses a
reviews task (`order_not_allowed`), and `task add` refuses its key. Once `flows.reviews` is
removed, the task stays as it is: a later read of its PR, `--refresh` included, changes nothing.
Who runs its turns, and the round report, are in [Review rounds](how-board-works-rounds.md).

## Round rules

Ours means `reviewerLogin` (default: the operator's GitHub login) or a team in `teams`. The
rules place the task on each read of its PR:

- a pending request to us with no review of ours since goes to `agent-review` (`review_due`);
- our changes requested go to `author`, our approval to `approved` (`verdict`);
- a new head after our approval is due again unless `roundOnNewHeadAfterApprove` is false;
- our approval dismissed on the head goes to `author` (`approval_dismissed`) until a new verdict
  of ours, a new request or, unless `roundOnNewHeadAfterApprove` is false, a new head;
- a draft gets no round;
- a round reported `skipped` on the head goes to `done` (`skipped`) until a new head, a new request,
  a verdict of ours or a later take-over by the operator;
- a merge ends the task in `done` as `merged`, or `merged_before_review` with no review of
  ours and no skip on the head; a close as `closed`; a request withdrawn with no approval or
  changes requested of ours since as `request_withdrawn`: a comment of ours does not keep it, a later
  take-over by the operator does.

A task the operator reviews goes to `yours` instead of `agent-review`, in the returns from `done`
below too, and gets no turn. Every task starts with the agent; `review.take` sets the operator and
`review.round` the agent again ([Take over](how-board-works-rounds.md#take-over-and-new-round)). A
review of yours on GitHub counts on either task:
[Your own review](how-board-works-rounds.md#your-own-review).

When no rule matches, the task stays where it is, but one the operator reviews leaves `agent-review`
for `yours` (`no_verdict`), and `author` or `approved` too with no verdict of ours in the facts. A
read without request events and reviews of ours (facts stored before the flow) applies only the
merge and close rules. An accepted [round report](how-board-works-rounds.md#the-round-report) counts
as its review, shown on GitHub or not.

## Modes

In `shadow` mode the column stays and the shadow column follows the rules (`task_shadow_moved`):
no turn, ring, block, item or feed line. In `on` mode the column moves (`task_moved`, a new visit whose
turns close `moved`). A switch of `flows.reviews.mode` to `on` copies each shadow column into the
column (`mode_changed`); a switch back to `shadow` closes the flow's turns (`mode_changed`) and
is the emergency stop. Neither switch touches dev tasks, and a dev mode switch leaves reviews
tasks alone. A blind GitHub source freezes the flow: nothing moves and no turn opens until it
reads again. The first complete poll after a restart in `on` opens a turn for every due task.

## Done is not final

`board status` rows and `board task <task>` carry `flow: reviews` on a reviews task, and
`doneReason` while it is in `done` (its shadow column in `shadow` mode) or archived by the Board,
and `reviewPr`, the PR it is worked on, when its key names another.
`board status --detail` adds `review` to a reviews row: owner, last taken round, due round and,
once it waited `waitAfterMs`, since when, our newest verdict, whether the head moved since, the first
request to us (`requestedAt`), our login (`reviewer`) and every reason `review.round` would be
refused now (`roundRefusals`, empty when none).
The reason comes from current facts: the rules' reason when they still give `done`,
else the last move into `done`, else the PR state. So it can differ from the last history line:
a reopen with the request withdrawn shows `request_withdrawn` and stays in `done`, while history
ends with `closed`. In either mode, entering `done` or a read of its PR ended closes the task's
open blocks with outcome `archived`; the PR's end stops its rings.

Unless a dev task holds the PR ([below](#one-pull-request-one-task)), a task in `done` is placed
anew whenever the rules give another column. A new request returns it to `agent-review`
(`review_due`), and so does `review.round` while the PR is open; `review.take` takes it to
`yours`, unless a verdict of ours places it; a reopen places it by the rules:
`author` or `approved` after our verdict, `author` after our approval dismissed on the head,
`agent-review` when a round is due, and `agent-review` with reason `no_verdict` (no turn) when the
only review of ours is a comment. Without such a dev task it stays in `done` only when the rules
give `done`, as after a request withdrawn since only a comment of ours. `board task <task> --why`
reads `nothing: <repo>#<n> ended (<reason>)`, with `; a reopen returns it` after `closed`,
`; a new review request returns it` after `request_withdrawn` or, for `skipped: trivial change`,
`; a new head or a new review request returns it`.

The weekly archive slot archives a task in `done`, after complete polls of its repos. With the same
exception, a read of its open PR that the rules place outside `done` brings it back to the column
its `task_added` names; history reads `Back in author: PR o/r#12 reopened (verdict)` or
`Back in agent-review: PR o/r#12 requested for review again (review_due)`, with `has a new commit`
after a new head. An unchanged read whose rules give `done` leaves it archived. A task you archived
stays archived on a reopen or a request. A task archived at its PR's end before this version counts
as in `done` for the return.

## One pull request, one task

While `flows.reviews` is set, a live reviews task (not archived or in `done`) keeps its own open
PR: a new link to another task, keyed `board link <task> --pr <pr> --reason <reason>`, fails with
`link_conflict`, naming it. The link works once that task ends, or after the operator archives it
with keyed `board task archive <task>`. A take-over does not unblock it: a task in `yours` is live.

While an unarchived dev task holds the PR, no reviews task is created and an ended one stays
ended on a reopen, a new request or a new head; `--why` then drops its `; ... returns it` tail.
Once the last one lets the PR go, the rules place it again (a board-archived one on the PR's next
read). A pending request to us adds one History line to the dev task, once per PR
(`review_requested`).

Unlinking a reviews task's own PR fails with `link_conflict`, in `done` too: to take the task off
the board, use keyed `board task archive <task>`.

No link archives or moves a task. A PR that was already on both stays on both, and `--why` on
each names the other (`why.alsoOn`). Your own PRs are unaffected.

Who gets its questions and comments: [addressees](how-board-works-blocks.md#addressees).

## Rollback

Before a rollback to a version without reviews turns, in this order:

1. Set `flows.reviews.mode` to `shadow` and restart: the flow's turns close.
2. Remove `flows.reviews` from every project and `agent-review` from the `columns` of every
   board-wide `spurProjects[]` orchestrator, drop each such entry that no longer fills a column
   in some project, an empty `columns` included, and restart. The older config refuses the
   orchestrator and such entries, and with `flows.reviews` an older version that finds PRs for
   review can bring back a task the weekly slot archived, then fail `board status` on its
   `agent-review` submit.
3. Archive each reviews task (`flow: reviews` in `board status`): an older version cannot read
   the reviews moves, turns, reasons and the `orchestrator:agent-review` addressee.

Then roll back (older versions: `flows` in `docs/configuration.md`).
