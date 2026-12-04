# Blocks and escalation

## Blocks and escalation

A question (`needs_input`): column orchestrator, else curator, else
operator. Routing avoids asking yourself; curators ask the operator.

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
project's own operator, else the board-wide one), which reads `board inbox operator`; with Slack
the block's thread or the turn's feed line carries it.
On an unblocked block, the operator's keyed `board followup <block> <text>`
rings the author like an answer and posts to the block's thread; the block
stays closed, and the column and turn do not change.
A task's blocks (`task.get`) carry `answeredVia`: `web`, `slack`, `cli` or `mcp`
for an answer from there, else null.
Its `comments` leave out a block's opening comment that repeats its reason.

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

The operator cannot take a reviews turn over: `board inbox ack <entries>` on its `T<n>` fails
with `takeover_required` and changes nothing; the web [Turn](web-ui-task-turn.md) section has
no take. To review the pull request yourself, take the task over with keyed
`board review take <task> --reason <reason>`
([Take over and new round](how-board-works-rounds.md#take-over-and-new-round)).

## Operator inbox

`board inbox operator` needs the operator grant: the token, the web screen or
an operator Spur session. It lists open operator items, blocks to `operator`
and operator turns of the caller's operator projects; `_board` entries only
for the token, the board-wide operator, or the operator of a one-project
Board without a board-wide operator.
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

[Operator inbox items](how-board-works-inbox.md) lists each item kind, its action, severity, when it clears and its URL.

A `review-…:` item is about a [stalled review](#stalled-reviews) and carries `stalledReview`:
`wait`, `unreported`, `missing` or `cancel`. An entry on a reviews task carries `flow: reviews`.

## Red default branch

`default-branch:` reads the newest of the head and seven first parents with a status or push suite.
A failed status, or a latest push check that ended outside success, neutral or skipped, is red;
branch protection is ignored. The item shows the first red SHA, its check and run. Settled reads
advance `sources[].defaultBranch.confirmedAt` in `status.get`. Without a verdict the item and the
fact stay.

## Turns without a session

`no-session:` counts `noRecipientAfterMs` from the later of the ring and the last eligible
recipient's loss. Recipients are the sessions of the column's Spur project and linked orchestrators.
There is one item per project and column, on the oldest waiting turn's task, with the count and the
minutes with no live session. Doctor's `orchestrator.sessions` warns `no live session`. A later full
gap raises it again. Closing it holds while the same oldest turn waits.

## Review rule items

`review-rule:` comes once per task, PR and head stretch. Undecided means an unknown or behind merge
state or an unreadable rule. It names the cause and the raw `mergeStateStatus`, `mergeable` and
`reviewDecision`: those of the first raise per cause when undecided, the current ones when blocked.
Undecided time elsewhere counts. A closed item stays closed in its stretch until its text, not the
raw values, changes. Drafts, conflicts, changes requested (GitHub's too) and unmet required checks
have their own reasons. `awaiting_required_reviewers` waits (set `quietAfterMs`).

## Stalled reviews

Four items watch the reviews tasks of a project with `flows.reviews.mode: on`; `shadow` raises none.

- `review-wait:` - a round is due in `agent-review` for `waitAfterMs` (default 15 min) and nobody
  took its turn, or no turn opened: no orchestrator is bound, or the last round was submitted with
  no review. A push keeps the clock. A `no-session:` item beside it says no session can be rung.
- `review-unreported:` - a verdict of ours, posted in a running round, has no report for
  `waitAfterMs`; `waitAfterMs: 0` turns both off. One per round. A verdict is approved, changes
  requested or dismissed: a comment-only review, thread replies included, never raises it. The
  quiet-turn reminder and `stuck-turn:` cover a holder that stalls.
- `review-missing:` - a report, late ones too, names a review GitHub does not show on the pull
  request (looked up by its id, on any commit) after a complete poll that started at or after the
  report. `board task` names its rounds in
  `missingRounds`.
- `review-cancel:` - a cancelled turn is not confirmed for `cancelAfterMs` (default 5 min). It ends
  with the task's archive too.

While GitHub is blind or stale, or its facts lack what an item needs, none is raised and open items
stay, unless the Board itself records the end: a take, a report (a late one only when the facts show
our reviews), a confirmation or the round's end. `review-missing:` waits for GitHub. `review-wait:`
and `review-cancel:` need Spur too. After a blind spell or a daemon restart the waits start again. A
closed item stays closed for its episode: the same wait, round, reported review or cancellation.
