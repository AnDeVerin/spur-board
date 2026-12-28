# Doorbells and course checks

Part of [Turns and delivery](how-board-works-turns.md).

## Doorbells

A turn opened for you by your own confirmed submit or return is first rung only after `doorbells.firstRetryMs`; a turn opened for you any other way rings at once.

A doorbell expects action: read `board inbox` for the turn, addressed
block, answer or follow-up. Ordinary task comments do not ring; nor does a block
tracked by its author role ring itself, nor a [hold](how-board-works-holds.md).
A hold watched with `--watch comment` that a new ticket comment ends rings once, with the link,
the hold reason marked as its author's data, and the comment's author and excerpt marked
untrusted. A hold watched with `--watch pr-comment` that a person's reply in, or a close of, the
task's pull request ends rings once, with the link, the hold reason and, for a reply, its
author's login, never its text. With no live addressee it moves to the curator, then to an
operator item ([Watch the ticket or the pull request](how-board-works-hold-watch.md)).

Repeat up to three delivered rings;
acknowledgement stops them. Removal notices and quiet-turn reminders ring once.
Busy recipients defer delivery; pending delivery or earlier rings in the Spur
queue defer repeats. Queues can exhaust their waiting window.

A return to Dev rings its worker through the Dev turn it opens. While that ring waits
for a session, the return's `code` block does not ring that session. `board inbox` lists both,
and taking the turn reads the block. If the turn closes untaken, goes to another session or
its ring could not be delivered while the block is unread, the block rings then. The block
also waits while only a blind session source of the worker check keeps the turn from opening
for its worker. Once anything else keeps it closed, the block rings, and the turn rings too if
it opens later. If the task leaves Dev first, the block's ring ends unrung and the block stays
open.

Most notices await recipients; taskless worker, orchestrator and operator-agent
answers end without a live asking session. Curator and course-check orchestrator
questions fall back to operator. Operator conversations await their project.
Exhaustion alerts the operator, except removals, quiet-turn reminders and operator rings;
curator questions move to operator. A worker's turn, block or task answer whose rings ran out
rings again from ring 1 once another session becomes its recipient and is not busy; its item
clears with that ring. A turn or block does so even if its item was closed; a closed answer item ends the answer, with
no new ring. The same session rings again only on Retry.

A linked worker or orchestrator, the asking worker or operator-agent session, or the turn
holder due a wait-wake ring, that Spur stopped for silence (`stopReason: stale_timeout`, still
listed, health not `error`) is rung when no live session is: Spur relaunches it on the send. A
quiet-turn reminder queued before its holder parked can still be sent while the holder's last
reported health is `waiting` (health changes reach the Board only after health smoothing, so
this can be some time after Spur parks it), and Spur relaunches the holder; once the reported
health is no longer `waiting`, the reminder waits until the holder is back. A
session stopped any other way, completed or killed is not rung. Spur refusing the send
(a missing workspace too) is retried for 30 minutes, then the ring ends and the operator is
alerted; a quiet-turn reminder or wait-wake ring ends with only a `doorbell_undelivered` event.
A 4xx other than 408, 409, 425 or 429 ends the ring at once. A 401 or 403 from a session
provider with `auth: token` (a refused or missing token) is retried without the 30-minute limit
until the token works; the ring and the next ring of its series wait. With `auth: none` it ends
the ring like any other 4xx.

A taken turn is reminded, then flagged stuck, after `health.idleInDevAfterMs` of quiet;
a named column orchestrator's turn uses the column's
`quietTurnAfterMs`. When the column's untaken turns have no session to ring (a linked
orchestrator Spur parked for silence still counts) for
its `noRecipientAfterMs` (default 10 minutes, from the later of the ring's creation and the
loss of the last eligible recipient: its first end, absence or finished state), the operator gets one `no-session:` inbox item per column.
A [column notice](how-board-works-columns.md#column-notices) rings like other doorbells, up to
three delivered rings, then raises a "not reading" item; with no session of its `notify` Spur
project for the column's `noRecipientAfterMs`, the operator gets one `notice-no-session:` item per
column.
An open hold addressed to the turn's role stops the reminder and the stuck flag.
So does an open block other than a hold that the holder opened on the task (its question, or a
`code`, `dependency` or `external` block); its close restarts the quiet time. That block stops
neither the `worker_idle` item of an idle holder, which a wait, Done or a hold stops, nor a
`needs_input` holder's `turn-stall:` question, which a hold stops; a hold never stops that
question for a holder in `error`, `stopped` or `rate_limited`.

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
