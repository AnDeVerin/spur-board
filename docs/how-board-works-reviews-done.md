# Reviews flow: done is not final

Part of [Reviews flow](how-board-works-reviews.md).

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

Unless a dev task holds the PR ([One pull request, one task](how-board-works-reviews.md#one-pull-request-one-task)), a task in `done` is placed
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
