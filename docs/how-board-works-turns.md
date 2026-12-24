# Turns and delivery

Doorbells, quiet turns and course checks: [Doorbells and course checks](how-board-works-doorbells.md).

## Turns and delivery

A turn `T<number>`: keyed `board inbox ack <entries>`.
Only the acknowledging session may submit or return: keyed
`board submit <turn> <sha>` accepts the head; keyed
`board return <turn> <reason>` sends findings to Dev; a review orchestrator adds
`--findings <n>` and `board status` shows the count in the row's `returned`. In
shadow mode, use keyed `board submit <task> <sha>`.
Outside Dev, a task with no linked PR closes the turn with keyed
`board submit <turn> --reason <text>`, no SHA.
Unseen heads, and outside Done a head GitHub still shows from before your push,
answer `pending`: that submit is final; do not resubmit or raise a block.
Old head past `projects[].dispatcher.submitConfirmMs`: `head_mismatch`.
A submit reads the PR, its review threads included, from GitHub itself. When GitHub does not
answer in time and the Board's last poll confirms the head, the submit counts with that poll's
threads: one more Dev turn can hand a review whose threads you already resolved; submit the
same head to close it.

QA on the same head holds a taken turn through upstream failures until submit or
return. Leaving QA closes its turn; a late submit with a new key gets `turn_closed`.
An unseen-head QA submit closes the turn while pending and gives no gate credit
until confirmed. Confirmation survives upstream revalidation: completing Dev and
reviews on that head needs no second QA submit. Confirmed QA survives same-head
returns and corrections to Dev. Correction into QA clears even pending QA evidence:
with upstream gates passing, a QA orchestrator or operator gets a fresh turn.
Retained QA cannot satisfy Dev: a return to Dev needs the current Dev visit's submit.

Submissions declare provenance with `--basis tested|carried|skipped`; omitted means
`tested`. This records the submitter's declaration, not a claim that checks passed.
`carried` requires `--from <full lowercase SHA>` and `--reason <text>`: the source
must be a tested submission on this task or a carried submission with a tested
origin. Carry chains retain the supplied source and pin the original tested row;
no git ancestry is checked. `skipped` requires a reason. `tested` permits a reason;
only `carried` permits `from`. Supplied reasons are nonblank literal text of
at most 2,000 UTF-16 units. Workers and column orchestrators keep their
submit permissions for every basis. All bases close turns and follow the same
head confirmation and gates; only returns increment course and cycle counts.

`board task`, `board status` and task history show provenance. The latest
submission includes its pending and voided state: historical tested submissions
remain carryable even when pending or voided, independently of gate validity.
Legacy rows with nullable provenance read as tested; stored command results and
omitted-input fingerprints remain compatible.
After a catalog upgrade, restart the daemon and MCP clients together.

A new head closes taken turns outside Dev and Done; taken Dev turns and Done
wrap-up turns survive pushes, and a wrap-up turn closes when its holder ends or,
untaken, no recipient is left.
Right of Dev, red CI, a draft, a conflict, an external comment or an unresolved
thread where required returns the task to Dev at once, unless a turn is taken; then after its submit or return.
The Dev turn hands the comments, beside a return's `code` block.
Each handed entry has its `url`, `editedAt` once edited, and a review's inline
`comments` with `url` and `threadId`. Turns of a Dev visit opened by a return
show `returned`: who, from, the turn, the `code` block and the verbatim reason.
A worker taking that turn reads its block; the block closes `done` with the SHA once
the Board confirms the turn's submit, an operator's included.

Closed turns receive no further Board sends, except a cancelled reviews turn's
stop ring; Obsolete queued rings are dropped;
a message already accepted by Spur cannot be retracted. Check `board inbox` and
act only on a current turn; reread after `turn_closed`.
[History](how-board-works-history.md) lists journal events `turn_opened`,
`turn_taken` and `turn_closed`.

An operator finds turns addressed to it in `board inbox operator`, not `board inbox`.
An operator takes a turn addressed to it, or takes over an open orchestrator
turn, taken or not, but no reviews one (`takeover_required`), with keyed
`board inbox ack <entries>`, then submits or returns it, or in the web
[Turn](web-ui-task-turn.md) section. The earlier holder gets `not_turn_taker`,
then `turn_closed`; the orchestrator can retake it.

Open-turn executors in `needs_input`, `error`, `rate_limited` or `stopped` raise
one question after `health.turnStallAfterMs` (default 600000): curator unless self, else
operator. Time starts at the later turn/state start; taking never resets it.
One frozen explanation/dismissal per turn/session/state episode. Recovery,
replacement, removal, archive or turn closure withdraws it. Blind Spur opens none,
holds existing; gaps restart timing for new questions. While a
[hold](how-board-works-holds.md) on the turn's role is open, the turn raises and keeps none
for a recipient in `needs_input`; one in `error`, `rate_limited` or `stopped` still gets it.

An accepted ended session holding the current non-Done turn raises one
`worker_ended` attention item at once, with no stall block. Any end reason
counts; an open PR or another linked live session leaves it held. Start a
replacement worker, retake an operator turn (`board inbox ack`), or archive the
task; for a reviews turn, start a session in its Spur project. It clears on turn
closure, holder replacement, archive or leaving the column visit. Older
ended-holder stall blocks withdraw with a recorded reason,
even while Spur is blind. Removing a link alone leaves a taken turn unresolved.
Stopped sessions with no end time keep stall timing;
untaken Done wrap-ups close only when no live worker or Done orchestrator is left.

## Turn reason

A Dev turn's reason is fixed when it opens: `dev: <reason>, <reason>`.
A gate that fails later is not added; `board task <task> --refresh --why` shows the current
gates. A reroute keeps the reason of the operator turn it replaces.

A Dev turn's reasons, in this order: `no_pr`, `pr_closed`, `pr_draft`, `checks_red`,
`checks_pending`, `conflict`, `mergeable_unknown`, `external_comments`,
`comment_history_incomplete`, `unresolved_threads`, `no_submit_on_head`; `checks_pending` only
with `projects[].checksGate` at `dev`, and no check reason in a repo with `ignoreChecks: true`.
`no_pr` and `pr_closed` come alone. `unresolved_threads` also comes beside another reason when
any column requires resolved threads (`requireResolvedThreads`, by default Ready to Merge only,
or External Review under `github-rules` when GitHub blocks on threads). Treat a reason you do not
know as one more failing gate.

A failed pending submit handed back adds ` (submit of <sha7>: <failure>)`, the failure
`head moved to <sha7>`, `PR <repo>#<n> closed`, `no PR found` or `no PR found for <branch>`.
A turn opened while a merged PR's ticket is still open adds
` (PR <repo>#<n> merged, ticket still open)` before it. To read a Dev turn's reasons, drop
everything from the first ` (`, then split the text after `: ` at `, `.

A same-head Dev submit clears `no_submit_on_head`, and `external_comments` of a review whose
threads you answered and resolved before it ([columns](how-board-works-columns.md)). Once the
submit is confirmed, with `pr_draft`, `checks_red`, `conflict`, other unhandled
`external_comments` or, with `requireResolvedThreads` on Dev, `unresolved_threads` left, a new
Dev turn opens at once; a pending submit opens nothing until a poll confirms it. With only
`checks_pending` (`checksGate` at `dev`), `mergeable_unknown` or `comment_history_incomplete`
left, the task waits in Dev with no turn.

Rerun of a red check on a Dev turn:
[A red check and its rerun](how-board-works-waits.md#a-red-check-and-its-rerun).

`returned` stays on every turn of its Dev visit, also after its block closed `done`.
