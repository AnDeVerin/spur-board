# Late reports and own reviews

Part of [Review rounds](how-board-works-rounds.md).

## Late reports

Any other valid report (not [accepted](how-board-works-rounds.md#the-round-report)) is stored as late (`late: true`), so a posted review is never lost. It moves
nothing itself; on a task the operator reviews the next pass may move it (below). The result gives
`closed` and the Board's `head`:

- `closed: false`: the turn is still yours. Review `head` and report it on the same turn. If the
  Board's `head` was behind the reported `sha`, send the same report again with a new key: the
  same key replays the late result. Once accepted it is stored again; the late one stays.
- `closed: true`: nothing to do, except confirm a cancelled turn, whose late report has `text` in
  `rounds`: `posted before the stop reached the reviewer`. Act on the turns in `board inbox`.

The same content under a new key adds nothing otherwise. A turn has one accepted report; other
content after it is late.

On a task the agent reviews, a late report changes no placement: its review on GitHub places the
task as any review of ours. On a task the operator reviews, a review that only late reports name
does not count. The request it answered is pending again, and the task stays in `yours` or returns
there on the next pass, unless:

- another review of ours, a comment included, came after that request;
- the request was withdrawn;
- no event of that request is stored.

Then the other facts place the task. Where none does, it leaves `author` or `approved` for `yours`
(`no_verdict`) with no verdict of ours left, else stays. A task in `done` stays there while a dev
task holds the PR. A review an accepted report also names still counts.

## Skipped

A skipped task is in `done` with `doneReason: skipped`, shown as `skipped: trivial change`. Unless
a dev task [holds the PR](how-board-works-reviews.md#one-pull-request-one-task), a new head or a
new request to us, also from the Board's archive, or, unless archived, your `review.round` brings it
back to `agent-review` with a turn; a comment of ours does not. A verdict of ours after the skip
places the task instead.

## Your own review

The agent and you may share one GitHub account; the round reports tell the reviews apart:

- a review any report names, a late one included, is the agent's;
- a review no report names, submitted at or after the first take of the running round's turn, awaits
  its report: until the round ends it moves nothing and is at most the round's `unreported`. A
  round runs from that take until the turn closes, whichever session holds it;
- any other is yours and listed, one before the take included, and its verdict places the task.

An unreported agent review reads as yours once no round runs, as after a `board submit` or a
cancelled round.

## Rounds in the task

`board task <task>` of a reviews task lists `rounds`, oldest first: `number`, `turn`, `head`,
`startedBy` (`request`, `re_request`, `new_commit`, `operator`; null for an older round),
`startedAt`, `endedAt`, `outcome` and `report`: the accepted one, else the newest late one, with
`url`, `boardOnly` (not on GitHub) and `postedAt` (when posted there).

Your own reviews are in `ownReviews`, oldest first: `state` (`approved`, `changes_requested` or
`dismissed`), `head`, `at` and `url` (null when not read). It holds no agent review or comment.
