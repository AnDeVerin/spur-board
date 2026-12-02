# Reviews flow

## Reviews tasks

A pull request found for review (`projects[].flows.reviews`) becomes a reviews task in Review
(`agent-review`), with no ticket. Its columns are `agent-review`, `yours`, `author`, `approved`
and `done`; `board columns describe` lists them under `flows`. `board order` refuses a reviews
task (`order_not_allowed`), and `task add` refuses its key. Once `flows.reviews` is removed, the
task stays as it is: a later read of its PR, `--refresh` included, changes nothing.

## Round rules

Ours means `reviewerLogin` (default: the operator's GitHub login) or a team in `teams`. The
rules place the task on each read of its PR:

- a pending request to us with no review of ours since goes to `agent-review` (`review_due`);
- our changes requested go to `author`, our approval to `approved` (`verdict`);
- a new head after our approval is due again unless `roundOnNewHeadAfterApprove` is false;
- our approval dismissed on the head goes to `author` (`approval_dismissed`) until a new verdict
  of ours, a new request or, unless `roundOnNewHeadAfterApprove` is false, a new head;
- a draft gets no round;
- a merge ends the task in `done` as `merged`, or `merged_before_review` with no review of
  ours; a close as `closed`; a request withdrawn with no approval or changes requested of ours
  since as `request_withdrawn`: a comment of ours does not keep it.

Otherwise the task stays where it is. A read without request events and reviews of ours (facts
stored before the flow) applies only the merge and close rules.

## Modes

In `shadow` mode the column stays and the shadow column follows the rules (`task_shadow_moved`):
no turn, ring, block or item. In `on` mode the column moves (`task_moved`, a new visit whose
turns close `moved`). A switch of `flows.reviews.mode` to `on` copies each shadow column into the
column (`mode_changed`); a switch back to `shadow` closes the flow's turns (`mode_changed`) and
is the emergency stop. Neither switch touches dev tasks, and a dev mode switch leaves reviews
tasks alone. A blind GitHub source freezes the flow: nothing moves and no turn opens until it
reads again. The first complete poll after a restart in `on` opens a turn for every due task.

## Done is not final

`board status` rows and `board task <task>` carry `flow: reviews` on a reviews task, and
`doneReason` while it is in `done` (its shadow column in `shadow` mode) or archived by the Board.
The shown reason comes from the current facts: the rules' reason when they still give `done`,
else the last move into `done`, else the PR state. So it can differ from the last history line:
a reopen with the request withdrawn shows `request_withdrawn` and stays in `done`, while history
ends with `closed`. In either mode, entering `done` or a read of its PR ended closes the task's
open blocks with outcome `archived`, as an archive does.

A task in `done` is placed anew whenever the rules give another column. A new request returns
it to `agent-review` (`review_due`); a reopen places it by the rules: `author` or `approved`
after our verdict, `author` after our approval dismissed on the head, `agent-review` when a
round is due, and `agent-review` with reason `no_verdict` (no turn) when the only review of ours
is a comment. It stays in `done` only when the rules give `done`, as after a request withdrawn
since only a comment of ours. `board task <task> --why` reads `nothing: <repo>#<n> ended (<reason>)`,
with `; a reopen returns it` after `closed` or `; a new review request returns it` after
`request_withdrawn`.

The weekly archive slot archives a task in `done`, after complete polls of its repos. A read of
its open PR that the rules place outside `done` brings it back to the column its `task_added`
names; history reads `Back in author: PR o/r#12 reopened (verdict)` or `Back in agent-review:
PR o/r#12 requested for review again (review_due)`. An unchanged read whose rules give `done`
leaves it archived. A task you archived stays archived on a reopen or a request. A task archived
at its PR's end before this version counts as in `done` for the return.

## Orchestrator and turns

`projects[].flows.reviews.orchestrator` names the project's Spur project with role
`orchestrator` that runs `agent-review`; a curator is refused. A board-wide `spurProjects[]`
orchestrator with `agent-review` in its `columns` fills it when unset. `board columns describe`
names it as the `agent-review` executor, and doctor's `orchestrator.sessions` lists
`agent-review` for it; `board config get` does not list it yet. Without one, tasks move in `on`
mode but no turn opens.

In `on` mode a due round in `agent-review` opens one turn for the orchestrator
(`orchestrator:agent-review`), reason `review due on <head7>`, on the current head. A second
request during the round opens none, whether or not the turn is taken. The orchestrator takes
it with keyed `board inbox ack <entries>` and closes it with keyed `board submit <turn> <sha>`
naming the current head; a reviews submit is never pending. A taken turn holds the task in
`agent-review` until its submit, or until a merge or a close moves it and closes the turn
`moved`; an untaken one closes `moved` when the facts move the task or no longer give a round
due, as when the PR goes back to draft. A push before the take closes the untaken turn `moved`
and opens the next turn of the visit on the new head; a push after the take leaves it running.

After a submit, the next turn waits for the facts: a review of ours posted since the turn
opened, or a new request after it closed. Our changes requested or approval move the task to
`author` or `approved` with no turn; a comment round followed by a new request opens the next
turn (seq 2) in the same visit. A submit with no review of ours posted leaves the task in
`agent-review` with no turn until a new request; `--why` reads `a review of ours on
<repo>#<n>, or a new review request: the round on <head7> ended without one`.

## Addressees

A reviews task has no curator and no worker. A question asked while it is in `agent-review` goes
to the `agent-review` orchestrator (`orchestrator:agent-review`), in any other column to the
operator. Its other blocks and its comments go to that orchestrator in any column: its inbox
lists a comment without a block, a session linked to the task as a worker never does.
Either goes to the operator when the flow has no orchestrator or the orchestrator itself is the
author; escalation skips the curator. The dev Done orchestrator never gets a reviews task in `done`.
An answer rings its asker only as that orchestrator, in any column; a worker, curator or other
agent that asked gets no answer ring.
The board's own questions on a reviews task go to the operator, never to a curator or a worker. With
no live orchestrator session for `noRecipientAfterMs`, a `no-session:<project>:agent-review` item
asks you to start a session in its Spur project. When the holder of a taken turn ends, its
`worker_ended` item asks for the same: the new session takes the turn and finishes the round.

The operator cannot take a reviews turn over: `board inbox ack <entries>` on its `T<n>` fails
with `takeover_required` and changes nothing; the web [Turn](web-ui-task-turn.md) section has
no take. Leave it to the orchestrator.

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
