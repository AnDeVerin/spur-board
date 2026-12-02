# Review rounds

Who runs the review rounds of a reviews task, how you take over or start one, and how it is
reported. The rules that place the task: [Reviews flow](how-board-works-reviews.md).

## Orchestrator and turns

`projects[].flows.reviews.orchestrator` names the project's Spur project with role `orchestrator`
that runs `agent-review`; a curator is refused. A board-wide `spurProjects[]` orchestrator with
`agent-review` in its `columns` fills it when unset. `board columns describe` names it, and doctor's
`orchestrator.sessions` lists `agent-review` for it; `board config get` does not yet. Without one,
tasks move in `on` mode but no turn opens.

In `on` mode a due round in `agent-review`, or one [you ask for](#take-over-and-new-round), opens
one turn for the orchestrator (`orchestrator:agent-review`) on the current head. A second request
during the round opens none, whether or not the turn is taken. The orchestrator takes it with keyed
`board inbox ack <entries>` and ends the round with keyed `board report <turn> <sha>`. Keyed
`board submit <turn> <sha>` naming the current head also closes the turn, with no verdict; a reviews
submit is never pending. A taken turn holds the task in `agent-review` until its report or submit,
or until a merge or a close moves it and closes the turn `moved`; a take-over closes it `cancelled`
and holds the task until `review.cancelled`. An untaken one closes `moved` on a take-over, or when
the facts move the task or give no round due (one you asked for needs none), as when the PR goes
back to draft. A push before the take closes the untaken turn `moved` and opens the next turn of the
visit on the new head; a push after the take leaves it running.

After a submit, the next turn, unless you ask for it, waits for the facts: a review of ours posted
since the turn opened, or a new request after it closed. Our changes requested or approval move the
task to `author` or `approved` with no turn; a comment round followed by a new request opens the
next turn (seq 2) in the same visit. A submit with no review of ours posted leaves the task in
`agent-review` with no turn until a new request or your `review.round`; `--why` reads
`a review of ours on <repo>#<n>, or a new review request: the round on <head7> ended without one`.

## Take over and new round

Keyed `board review take <task> --reason <reason>` makes you the reviewer (`reviewOwner`): the task
leaves `agent-review` for `yours`, unless a verdict of ours places it, and gets no turn. During a
taken turn it stays there with `cancelling: T<n>`; the holder is rung once. The orchestrator stops
its reviewer, reports a review already posted, then confirms with keyed
`board review cancelled <turn>`; reading the ring confirms nothing. Until then `cancellations` in
`board inbox` lists the turn to each session of its Spur project, and both your commands are
refused. The rules then place the task, still yours: a posted review nobody reported reads as your
own and puts it in `author` or `approved`.

Keyed `board review round <task>` opens a turn on the head the Board knows and hands your task
back. An untaken turn already is the round; behind a taken one at most one more waits.
`review_not_allowed` names what refuses it, such as a draft, `shadow` or a blind source.

## The round report

The session that took the turn posts its review on GitHub, then reports it:

`board report <turn> <sha> --verdict approve --review-id <id> --p1 0 --p2 0 --p3 1 --key <key>`

- `sha` is the commit it reviewed, `--review-id` the node id or the number of the review.
- `--verdict` is `approve` (P1 and P2 are 0), `request_changes` (P1 or P2 above 0) or `skipped`,
  a trivial change with no review: every count 0, no review id needed. A report that breaks these
  rules, or names a turn of another column, is refused with `report_invalid`.
- `--p1`, `--p2` and `--p3` count the findings by priority; `--note` is one line, up to 200
  characters.

Only the session that took the turn reports it (`not_turn_taker` otherwise), also after the turn
closed. The Board writes nothing to GitHub.

The report is accepted while the turn is open, the flow is `on`, the task is not archived and
`sha` is the head the Board knows; it reads the PR first, and a failed read leaves the stored head
to decide. The turn closes `submitted` and the task moves at once, without waiting for a poll to
show the review: `request_changes` to `author`, `approve` to `approved`, `skipped` to `done`. A
queued round keeps it in `agent-review`, or returns it after a draft, with the next turn. While
the GitHub source is blind the turn closes and the task moves on recovery. The report stands for
its own review only: the newest verdict of ours places the task, so a newer one on GitHub wins, a
dismissal on GitHub still applies, and a request made after the review starts a new round.

## Late reports

Any other valid report is stored as late (`late: true`), so a review already posted is never lost.
It moves nothing itself; on a task the operator reviews the next pass may move the task (below).
The result gives `closed` and the Board's `head`:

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
- no event of that request is stored;
- the task is in `done` and a dev task
  [holds the PR](how-board-works-reviews.md#one-pull-request-one-task).

Then the other facts place the task, or it stays where it is. A review an accepted report also
names still counts.

## Skipped

A skipped task is in `done` with `doneReason: skipped`, shown as `skipped: trivial change`. Unless
a dev task [holds the PR](how-board-works-reviews.md#one-pull-request-one-task), a new head or a
new request to us, also from the Board's archive, or, unless archived, your `review.round` brings it
back to `agent-review` with a turn; a comment of ours does not. A verdict of ours after the skip
places the task instead. A withdrawn request turns the reason into `request_withdrawn`, a merge into
`merged`.

## Your own review

The agent and you may post reviews from one GitHub account; the round reports tell them apart:

- a review any report names, a late one included, is the agent's;
- a review no report names, submitted at or after the first take of the running round's turn,
  awaits its report: until the round ends it moves nothing and is not listed. A round runs from
  that take until the turn closes; another session taking the turn over changes nothing;
- any other is yours and listed, one from before the take included, and its verdict places the
  task as the rules say.

An agent review never reported reads as yours once no round runs, as after a `board submit` or a
cancelled round.

## Rounds in the task

`board task <task>` of a reviews task lists `rounds`, oldest first: `number`, `turn`, `head`,
`startedBy` (`request`, `re_request`, `new_commit`, `operator`; null for a round older than this
field), `startedAt`, `endedAt`, `outcome` and `report`: the accepted one, else the newest late one,
with the review `url` when known.

Your own reviews are in `ownReviews`, oldest first: `state` (`approved`, `changes_requested` or
`dismissed`), `head`, `at` and `url` (null when not read). It holds neither the agent's reviews nor
a comment.
