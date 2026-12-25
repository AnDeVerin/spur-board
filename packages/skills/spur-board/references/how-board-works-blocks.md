# Blocks and escalation

Red default branch, turns without a session, review rule items and stalled reviews: [Board observation rules](how-board-works-observation-rules.md).

## Blocks and escalation

A question (`needs_input`): column orchestrator, else curator, else
operator. Routing avoids asking yourself; curators ask the operator.

Task keys: `board ask`, `board comment`, `board block` and `board task archive` take only the
full key (`owner/repo#12`, `PROJ-12`), else `not_found`;
`board task`, `board task history`, `board hold`, `board move`, `board order`, `board link`,
`board unlink`, `board task add`, `board review take`, `board review round` and a shadow
`board submit <task>` also take `repo#12`, a GitHub Issues tracker's repo without its owner. A
reviews task's short key reaches its pull request only when no tracker takes that repo name: give
a reviews task its full key. `board link` and `board task add` take a tracker task only, never a
reviews task, whatever the key form. `board task add` stores a new GitHub key in the
`tracker.repo` spelling. A full `owner/repo#N` key that names a Board task in another letter case
of owner or repo returns that task with `otherSpelling: true`; only then does terminal output
lead with a line that says the task is already on the Board and names its stored key. Every
other command finds a full `owner/repo#N` key in any letter case of owner and repo: the exact
spelling first, then the one task whose key differs only in case; output shows the stored key.
Two tasks whose keys differ only in case are found only by their exact keys. A Jira key matches
exactly.

A `code` block goes to the worker; `dependency` or `external` block stays with
its author's role. Escalation: column orchestrator to curator to
operator; other blocks escalate straight to the operator. Keyed
`board escalate <block>` if its addressee cannot resolve it. A reviews task has no curator and
no worker: see its [addressees](#addressees).

Taskless: all roles, operator only:
`board project ask <project> <text> --to operator --key <key>`.
Project `needs_input` blocks get Slack threads except operator-agent asks;
operator: `board inbox`, keyed `board answer`. Answers reach a current curator session; other roles use the asking session.
Without Slack, a block or turn to `operator` rings the operator Spur project's live session (the
project's own operator, else the board-wide one unless listed in another role), which reads
`board inbox operator`; with Slack the block's thread or the turn's feed line carries it.
On an unblocked block, the operator's keyed `board followup <block> <text>`
rings the author like an answer and posts to the block's thread; the block
stays closed, and the column and turn do not change.
A task's blocks (`task.get`) carry `answeredVia`: `web`, `slack`, `cli` or `mcp`
for an answer from there, else null.
Its `comments` leave out a block's opening comment that repeats its reason.
A `hold` marks a task that waits for an answer from outside the Board: see [Holds](how-board-works-holds.md).
With `--watch comment`, a new comment in the task's ticket ends the hold and rings the holder; with `--watch pr-comment`, a person's reply in, or a close of, the task's pull request does: see [Watch the ticket or the pull request](how-board-works-hold-watch.md).

`projects[].columns[].orchestrator`, `projects[].spurProjects[].role`,
`operator.slack`.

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

A task comment without a block is read by the linked worker sessions of a dev task, its author
excepted; on an active reviews task by the orchestrator or the operator, as above. An ended session
reads nothing, so its unread comments lose their mark; the mark returns when a new session links as
a worker, which through `board link` needs the dead worker's link removed first. `unreadBy` in
`task.get` names who a comment waits for; `[]` is read, absent is nobody. The first ack makes it
read for all, an edit new again. Any project agent
may ack it, even its author; but while a course note's ring is unread, only the session that ring
is addressed to. The operator token acks only comments addressed to the operator; the operator's
`board inbox` lists them. A [column notice](how-board-works-columns.md#column-notices) comment is
read only by the session its ring goes to, never by a linked worker: `unreadBy` names that session
once it is rung, and only a session of that Spur project acks it while the ring is unread.

The operator cannot take a reviews turn over: `board inbox ack <entries>` on its `T<n>` fails
with `takeover_required` and changes nothing; the web [Turn](web-ui-task-turn.md) section has
no take. To review the pull request yourself, take the task over with keyed
`board review take <task> --reason <reason>`
([Take over and new round](how-board-works-rounds.md#take-over-and-new-round)).

## Operator inbox

`board inbox operator` needs the operator grant: the token, the web screen or
an operator Spur session. It lists open operator items, blocks to `operator`
(never a [hold](how-board-works-holds.md))
and operator turns of the caller's operator projects; `_board` entries only
for the token, the board-wide operator, else an operator every project
lists.
A project's own operator acts only in the project that lists it. A block or
turn is listed once, not
with its items. Each entry is `attention` or `failure`. Every item entry
(`I…`) carries `action`, what you do about it, and its text ends with it;
block and turn entries have none. `handled` keeps the last 24 h, at most 20,
newest first, with the same actions; handled blocks carry `answeredVia`.
Archived tasks are left out.
A `no-session:` item carries `noSession`: `project`, `column`, `oldestTask`,
`since`, and the `spurProject` and `oldestTurn` it recorded (else the current
binding and, while open, the task's waiting turn) when known; open entries add
`waiting` and, while that turn still waits, `oldestAt`. It is absent when its
column, task or start time cannot be read.

The actions use `board answer <block> <text>`,
`board unblock <block> --reason <reason>`,
`board item retry <item>`,
`board item close <item>`,
`board task archive <task>` and
`board unlink <task> --pr <pr> --reason <reason>`.

A stored target is a known structured HTTP(S) destination, never a generic placeholder or a
URL extracted from text. Unknown or invalid targets are omitted. Active and handled entries
carry the same optional `url`; blocks and turns have no synthetic target.

[Operator inbox items](how-board-works-inbox.md) and [Board observation items](how-board-works-observations.md) list each item kind, its action, severity, when it clears and its URL.

A `review-…:` item is about a [stalled review](how-board-works-observation-rules.md#stalled-reviews) and carries `stalledReview`:
`wait`, `unreported`, `missing` or `cancel`. An entry on a reviews task carries `flow: reviews`.
