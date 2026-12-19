# Web UI: task view details

Part of [Web UI: task view](web-ui-task-view.md).

## Why it is here

The section lists the exit conditions of the column the dispatcher works from (the shadow
column in shadow mode): each one met, failed or waiting with its reason, or not checked. A column without exit conditions reads `No exit conditions in <column>`; when the
conditions are unknown (an unconfigured project, or missing pull request facts) the row reads
`Exit conditions unknown`.

Then come each hold, the open turn (its id, who executes it, who took it and how long ago), and
the open blocks. When every exit condition is met, or the column has none, a last row names the
next column: `When dev exit conditions pass → review`.
From a Todo-group column it names the first enabled column right of the group (entered once
work starts).

The section header sums up the failed and waiting conditions and the open blocks, or reads
`all pass` or `unknown`. A request has [its own view](web-ui-reviews.md#request-view).

An open [hold](how-board-works-holds.md) adds an `On hold` row, `<reason> · <author> · <age>`,
in place of its generic hold row; on a reviews task or outside Dev it comes before `Waits for`.
The header then starts with `on hold · `. Open blocks and the header leave the hold out; the
Blocks section lists and counts it, with the chip `on hold`; a closed hold reads `released`, or `archived` after an archive.

An open orchestrator or operator turn has a **Turn** section ([Turn](web-ui-task-turn.md)), then an
open PR with approvals an **Approvals** section ([Approvals](web-ui-task-approvals.md)).

## Latest submission

Before Blocks, the **Latest submission** section shows the latest accepted submission. It starts
closed; its header reads the basis, then ` · pending` and ` · voided` when they hold
(`tested · pending`), or `No submissions yet`. Open, it lists the column, UTC time, full
submitted SHA, declared basis, applicable source and original tested SHA, literal reason, and
pending and voided state. `tested` records provenance and does not mean checks passed; the latest
row includes pending or voided submissions. An older server without this field omits the
section. Long SHAs and reasons wrap in Now and History. Normal submission history also shows
basis, source, tested origin and reason while preserving head-confirmation wording; legacy
submissions read as tested.

## Remembered sections

Each section of Now keeps its open or closed state in this browser, for every task and project
and after a reload. Without browser storage the defaults apply: all open except Latest
submission.

## Blocks and comments

**Blocks**, **Comments** and their writes (answer, follow up, comment, mark as read):
[blocks and comments](web-ui-task-blocks.md).

## States

- A key the daemon does not know, or a value that is not a task key such as `?open=509`, shows
  `Task not found.`
- A failed read shows an error banner, `Could not load the task.`, with **Retry**, above the
  data loaded before. Offline with the task loaded, the dialog shows no banner: the Board's
  offline banner says so, and the rows may be out of date.
- History reads `task.history` only while its tab shows. A failed read shows
  `Could not load the history.` with **Retry** above the rows loaded before, with the same
  offline rule. A task the daemon no longer knows shows `Task not found.`
- It rereads the task when the stream names it and whenever the UI rereads everything: a
  `reset`, the 30-second status frame, a changed journal head or daemon instance, and
  **Retry now**. A shown History rereads at the same moments.

## Closing it

Escape, a click outside the dialog or Close closes the task view. For a task opened from a card
or directly from its address, closing removes `open`, keeping the other parameters. Focus
returns to the card that opened it; after opening from the address, to the card of that task
when the columns show it.

For a task opened from the inbox, closing returns to `?open=inbox` and keeps the panel and its
filter open. Focus returns to the inbox row that opened the task, or, if that row is gone, to
the panel's Close button. A second Escape closes the inbox and focuses its header
button. Closing adds a history entry, so Back opens the task again.
