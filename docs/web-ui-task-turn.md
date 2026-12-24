# Web UI: task turn

The **Turn** section of the [task view](web-ui-task-view.md) shows the task's open orchestrator
or operator turn and lets the operator close it: submit the work or return it to Dev. Use it when
the orchestrator is down, the verdict comes from elsewhere, or no agent takes the turn. Worker
and curator turns get none; it sits after **Why it is here** or Rounds.

Refusals, closes elsewhere or by you, unavailable tasks and folding: [turn refusals and closes](web-ui-task-turn-closes.md).

## What it shows

- A line per turn: a status light, the turn id, its column, the column executor from
  configuration (`operator` for an operator turn), then `taken by <name> · <age>` or
  `not taken · <age>`. Agents read as their Spur project display name, as in
  Blocks; the operator as `you`.
- While the operator holds an orchestrator turn: `You hold T<n>; the orchestrator cannot submit or return it
until you finish or it takes the turn back.`
- A waiting holder: `waiting: <reason>, wakes <hh:mm>` (UTC).
- A note that you can close the turn yourself, then **Submit…**, and **Return to dev…** for a
  column that can return (`review`, `product-review`, `external-review`, `qa`,
  `ready-to-merge`).
- On an operator turn the note reads `No agent takes this turn, so it is yours to close.` until
  the operator token holds it; then only `You hold T<n>.` shows. A Dev operator turn has no
  Return.
- A reviews turn (`agent-review`) has no buttons, only `Start a session in the review
orchestrator's Spur project; an operator cannot take a reviews turn.` (`takeover_required`).

## Submit

**Submit…** opens a form, focused on **Commit**. Commit starts as the head SHA of the task's only
open pull request in the chosen project's Board. Without one, a task with a pull request link
starts as the head the turn opened on, which may be stale; the field stays editable and the Board
refuses a head that is not the pull request's (`head_mismatch`). While GitHub still shows the head
the Board last saw on an open pull request, as right after a push, another head is accepted pending
instead, except the head the turn opened on and in a Done wrap-up turn. If the pull request still
shows that old head past `submitConfirmMs`, the turn comes back with the `head_mismatch` hint; a
pull request at any other head hands it back at once (`head moved to <sha7>`). Enter a full
lowercase SHA, 40 to 64 characters: surrounding spaces are trimmed, upper case is refused.

**Basis** is a tab row: **Tested**, **Carried** or **Skipped**.

- Tested needs nothing more.
- Carried needs **Carried from**, the commit of this task whose tested submit the work comes
  from, and a **Reason**.
- Skipped needs a **Reason**.

A reason needs non-space text, at most 2000 characters; only carried sends `from`, and only
carried and skipped send `reason`.

With no pull request link, Commit starts empty; on Dev it stays required. Outside Dev it is
hinted `This task has no pull request. Leave empty to close the turn without a commit.` While it
is empty, **Basis** hides, a **Reason** is required (`Required. Shown in the history.`), only
`reason` is sent, and the line above the button reads `This closes T<n> in your name without a
commit. It cannot be undone.` A typed commit restores Basis and the full request.

The button reads **Submit**; there is no confirm dialog. The line above it says
`This closes T<n> in your name and hands the task to the board's gates for <column>.`, then
`Next column: <next>.` when the column has an enabled column after it, and ends
`It cannot be undone.`

## Return

**Return to dev…** opens a form, focused on **Reason**: required, at most 20000 characters; the
worker gets it as a `code` block. The line above **Return to dev** says `This closes T<n> in your
name and returns the task to dev. It cannot be undone, and it counts toward the cycle limit.`
**Cancel** closes either form, sends nothing and returns focus to the button that opened it.

## Take, then close

The button first checks the fields: an invalid field shows its error and nothing is sent. Then
the section takes the turn with `inbox.ack` and
closes it with `task.submit` or `task.return`. Each request carries its own idempotency key; the
web listener refuses these three writes without one (`usage`). When the task read already shows
the operator holding the turn, the ack is skipped.

While a request runs, the button reads `Taking the turn`, then `Closing the turn`, and a status
line says the same. Fields, tabs, Cancel and the turn's buttons wait until it ends.
