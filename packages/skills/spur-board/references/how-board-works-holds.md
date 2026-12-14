# Holds

Part of [Blocks and escalation](how-board-works-blocks.md).

## Put a task on hold

Hold a task when it waits for an answer from outside the Board (a person in the ticket, another
team) that can take longer than a [turn wait](how-board-works-waits.md) allows:
keyed `board hold <task> --reason <text>` (MCP `block_hold`). The reason says whom the task waits
for and for what.

- The task's worker, the orchestrator of its column, its curator and the operator may hold it;
  another agent gets `forbidden`, an archived task `task_archived`. A reviews task has no
  curator, and its worker cannot hold it either.
- The hold is a block of type `hold`, written by the caller. Its addressee is the role of the
  task's open turn; with no open turn, the caller's role (on a reviews task, as for its other
  blocks).
- A new hold closes the task's open hold, only the newer of two a merge left, with outcome
  `reason`, `replaced by B<n>`.
- Opening or replacing a hold rings no one. The hold gets no Slack thread or feed line of its own
  and raises no `operator-block:` or `block:` item, however long it stays open; only its
  [reminder to the operator](#reminder-to-the-operator) does.
- `board escalate <block>` on a hold answers `wrong_block_type`.

## What it silences

A hold silences a turn only while that turn is open and its role equals the hold's addressee.
While it does, the turn gets:

- no quiet-turn reminder, and a queued one waits;
- no `stuck-turn:` item;
- no `turn-stall:` question of a recipient in `needs_input`, taken or not;
- no `worker_idle` health item of the turn's recipient, taken or not: the session that took it
  (of a worker turn, while still linked as worker, else the session a ring reaches now), else the
  session its last delivered ring reached while that one is live and still in the role,
  else the session a ring reaches now; another session of the task keeps its own;
- no `needs_input` health item of that recipient, since it waits for the outside answer;
- no `turn-wait:` item.

A hold opened with no open turn silences nothing until a turn of its addressee role opens. A
worker's hold opened after its submit does not silence the Review orchestrator's turn, so review
goes on; it does silence a later worker turn of the task, such as a `dev: checks_red` return,
until that turn closes.

Everything else works as without a hold: dispatcher moves and returns, red-check and conflict
turns, answers and course notes, the turn's own rings until acked, `worker_ended`, the
`turn-stall:` question of a recipient session in `error`, `stopped` or `rate_limited`, linked to
the task or not, and a `board wait` the holder starts, its wake ring included. A hold is not a
wait: it adds nothing to the turn's wait count or wait time.

## How it ends

- Keyed `board unblock <block> --reason <text>`, by its author, the curator, the operator or its
  addressee. A close by anyone but the addressee rings once the held turn's recipient, as above,
  else the addressee role:
  `<KEY> block B<n> was removed by <actor>; see board task <KEY> (N<id>-<ring>)`. An operator
  addressee is not rung.
- Any close of a turn of the task: a submit, a return, a reroute, a mode change or a correction.
  The hold closes with outcome `reason`, `turn T<n> closed: <reason>`, by `system`, with no ring.
  A reroute ends the hold even when the same work goes on in the new turn: run `board hold`
  again on the new turn.
- Archiving the task closes it `archived`.
- With `--watch comment`, a new comment in the task's tracker ticket also ends it and rings the
  held turn's recipient: see [Watch the ticket](how-board-works-hold-watch.md). A watched GitHub
  issue closed after the hold opened keeps the hold open; the Board stops reading its comments,
  since it reads no closed issue, until the issue reopens.

## Where it shows

- `board task <task> --why`: `holds` lists `on_hold`, which never holds the dispatcher, and
  `hold` is `{block, reason, author, addressee, since}`. While the hold silences the open turn,
  `waitsFor` is kind `answer`, actor `human`:
  `answer from outside the Board: <reason>, on hold since <time>`.
- `board status`: the task row carries the same `hold`; its `blocks` and `openBlocks` leave it
  out.
- The addressee's `board inbox` lists the hold like any block addressed to it; it needs no ack.
- `board inbox operator` and the web Inbox never list the hold block, nor count it; they list its
  reminder item.
- The web card shows an `on hold` chip, and the task page an `On hold` row
  ([board](web-ui-board.md), [task view details](web-ui-task-view-details.md)).

## Reminder to the operator

Once a hold has been open for `thresholds.holdReminderMs` (default 24 hours), the operator gets
one `board_observation` item `hold:<n>`, `<n>` the hold's block number, in `board inbox operator`,
the web Inbox, `board status` items and, with Slack on, the feed:
`<KEY>: on hold since <time> by <author>: <reason>`, linked to the ticket. Every open hold is
reminded, whoever wrote it and whether or not it silences a turn.

- Close, its only action, mutes it until the next whole period since the hold opened; then it is
  raised again as a new item and feed line. An item still open at that mark is replaced so too.
- Close leaves the hold open. When the hold ends (release, turn close, new hold, archive) the
  next reconcile, within a minute, clears it; a new hold is reminded one period after it opens.
- A merge moves the item to the surviving task with its hold; each open hold a merge leaves on a
  task gets its own item.
- `0` turns the reminder off and clears any open reminder.

## Notes on a held task

A comment with `--block` naming the hold rings the hold's author like an answer. Leave notes on a
held task as plain task comments, which ring no one.

## Rollback

The release that added holds adds a migration that changes no table, because the
release before it cannot read a block of type `hold`. A rollback restores the database backup
taken before the update only when the version it leaves has another migration count than the
version it returns to. So a rollback from this release, and the automatic rollback of a failed
update that installed it, restore the backup. The Board changes and journal events recorded after the update started
are then not in the restored database: before it restores, the rollback keeps the database it
replaces as a recovery copy, which the Board does not merge back. The troubleshooting guide says
where the copy is and how long it stays. A failed update that leaves the old package in place,
such as a failed npm install that changed nothing, keeps the database. The update command
refuses a direct update from a release older than 1.34.0 (`update_source_too_old`): update to
1.34.0 first, naming that version to the update command, then to this release, so a failed
update keeps a recovery copy.
