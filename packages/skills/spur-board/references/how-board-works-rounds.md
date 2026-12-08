# Review rounds

How the rounds of a reviews task start, run and are reported. The rules that place it:
[Reviews flow](how-board-works-reviews.md).

Late reports, `skipped`, your own review and `rounds`: [Late reports and own reviews](how-board-works-late-reports.md).

## Orchestrator and turns

`projects[].flows.reviews.orchestrator` names the project's Spur project with role `orchestrator`
that runs `agent-review`; a curator is refused. A board-wide `spurProjects[]` orchestrator with
`agent-review` in its `columns` fills it when unset. `board columns describe` names it, and doctor's
`orchestrator.sessions` lists `agent-review` for it; `board config get` does not yet. Without one,
tasks move in `on` mode but no turn opens.

In `on` mode a due round in `agent-review`, or one [you ask for](#take-over-and-new-round), opens
one turn for the orchestrator (`orchestrator:agent-review`) on the current head. A second request
during the round opens none, the turn taken or not. The orchestrator takes it with keyed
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
next turn in the same visit. A submit with no review of ours posted leaves the task in
`agent-review` with no turn until a new request or your `review.round`.

## Take over and new round

Keyed `board review take <task> --reason <reason>` makes you the reviewer (`reviewOwner`): the task
leaves `agent-review` for `yours`, unless a verdict of ours places it, and gets no turn. During a
taken turn it stays there with `cancelling: T<n>`; the holder is rung once. The orchestrator stops
its reviewer, reports a posted review, then confirms with keyed
`board review cancelled <turn>`; reading the ring confirms nothing. Until then `cancellations` in
`board inbox` lists the turn to each session of its Spur project, and both your commands are
refused. The rules then place the task, still yours: a posted review nobody reported reads as your
own and puts it in `author` or `approved`. A skip or withdrawal before your latest take-over
does not end the task; a later withdrawal does.

The ring waits while the holder session is working. To hear of a take-over at once, an orchestrator
runs the reviewer outside its own session turn; until that turn ends the task stays `cancelling`,
and a report is late.

Keyed `board review round <task>` opens a turn on the head the Board knows and hands your task
back. An untaken turn already is the round; behind a taken one at most one more waits.
`review_not_allowed` names what refuses it, such as a draft, `shadow` or a blind source.

## The round report

The session that took the turn posts its review on GitHub, then reports it:

`board report <turn> <sha> --verdict approve --review-id <id> --p1 0 --p2 0 --p3 1 --key <key>`

- `sha` is the commit it reviewed, `--review-id` the node id or the number of the review.
- `--verdict` is `approve` (P1 and P2 are 0), `request_changes` (P1 or P2 above 0) or `skipped`,
  a trivial change with no review: every count 0, no review id needed. Else `report_invalid`.
- `--p1`, `--p2` and `--p3` count the findings by priority; `--note` is one line up to 200
  characters.

Only the session that took the turn reports it (`not_turn_taker` otherwise), after it closed too.
The Board writes nothing to GitHub.

The report is accepted while the turn is open, the flow is `on`, the task is not archived and `sha`
is the head the Board knows; it reads the PR first; if that fails, the stored head
decides. The turn closes `submitted` and the task moves at once, before a poll shows the review:
`request_changes` to `author`, `approve` to `approved`, `skipped` to `done`. A queued round keeps it
in `agent-review`, or returns it, from `done` too, once a draft ends. The PR's end, the archive or a
dev task taking the PR drops it. While the GitHub source is blind the turn closes and the task moves
on recovery. The report stands for its own review only: the newest verdict of ours places the task,
so a newer one on GitHub wins, a dismissal on GitHub still applies, and a request made after the
review starts a new round.
