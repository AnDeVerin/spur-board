# Doorbells and course checks

Part of [Turns and delivery](how-board-works-turns.md).

## Doorbells

A turn opened for you by your own confirmed submit or return is first rung only after `doorbells.firstRetryMs`; a turn opened for you any other way rings at once.

A doorbell expects action: read `board inbox` for the turn, addressed
block, answer or follow-up. Ordinary task comments do not ring; nor does a block
tracked by its author role ring itself, nor a [hold](how-board-works-holds.md).

Repeat up to three delivered rings;
acknowledgement stops them. Removal notices and quiet-turn reminders ring once.
Busy recipients defer delivery; pending delivery or earlier rings in the Spur
queue defer repeats. Queues can exhaust their waiting window.

Most notices await recipients; taskless worker, orchestrator and operator-agent
answers end without a live asking session. Curator and course-check orchestrator
questions fall back to operator. Operator conversations await their project.
Exhaustion alerts the operator, except removals, quiet-turn reminders and operator rings;
curator questions move to operator.

A taken turn is reminded, then flagged stuck, after `health.idleInDevAfterMs` of quiet;
a named column orchestrator's turn uses the column's
`quietTurnAfterMs`. When the column's untaken turns have no live session to ring for
its `noRecipientAfterMs` (default 10 minutes, from the later of the ring's creation and the
loss of the last eligible recipient: its first end, absence or finished state), the operator gets one `no-session:` inbox item per column.
An open hold addressed to the turn's role stops the reminder and the stuck flag.

A holder can [wait on its turn](how-board-works-waits.md).

## Course checks and cycle limits

`projects[].columns[].courseCheck` defaults to 3 returns to Dev;
`courseCheck: 0` disables it. `projects[].columns[].cycleLimit` defaults to 10 and
takes priority. Executor returns and external comments (a changes-requested
review is one) count, as do thread returns; CI failures, conflicts and drafts alone do not count, nor
reopened tickets or mode switches. With External Review enabled, returns for external comments
count toward its `courseCheck` instead, as does each external change request on a new PR head
while the task is in Dev, once per head; `cycleLimit` stays per column.

Repeated mechanism: fix its class once, one table test. Code a finding only if it breaks the task's goal in its target setup or regresses the release, whatever its severity; else PR Risk with a thread reply, no code. Unclear scope: `board ask` first.
`projects[].columns[].courseCheckTo`: `operator`, curator or column orchestrator.
Default: curator (`projects[].spurProjects[].role`), else operator. An answer
resets the course count and reaches the worker as a task comment. Only the
operator can resolve the separate cycle limit and reset its count. With no live
session it falls back to the operator; a live conductor that does not
answer keeps the question.
