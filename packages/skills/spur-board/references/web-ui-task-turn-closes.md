# Web UI: turn refusals and closes

Part of [Web UI: task turn](web-ui-task-turn.md).

## Refusals

A refused write shows the Board's message in an error banner between the fields and the line
above the button; the fields keep their text. The banner stays while you edit and clears on the
next send and on Cancel. An unchanged resend uses the same keys, so a write that landed is never
applied twice; an edited one is a new write with a new key. After `not_turn_taker` the next send
takes the turn again with a new key. A refusal after the ack leaves the operator holding the turn,
and the read that follows shows it in the hold line and the header. A take, submit or return
with no answer in 15 seconds may have landed. A submit or return without an answer keeps its form
as sent, read-only, with
`The earlier send may still land; send it again to settle it, or Cancel.`: sending resends it
until answered; Cancel drops it. Until the read after a take, submit or
return answers, the section names no holder (**Why it is here** reads `holder unknown` too), and
**Submit…**, **Return to dev…** and the form's send stay locked; it shows, under a turn that
write closed too, `Refreshing the turn…` while that read runs and
`Could not refresh the turn. Reload to see who holds it.` when it fails or has not answered in 15
seconds. Cancel on an open turn focuses that line; when the line goes, focus moves to the first
enabled button. After a failure, press **Retry** when the task's error banner offers it: it reads the
task again and keeps an open form. Otherwise reload the page. The line after your own close
keeps the column from the write's answer then.

## Closed elsewhere

A form stays bound to the turn it opened on. When that
turn closes elsewhere while the form is open, or a write answers `turn_closed`, or the ack answers
`not_found`, the section re-reads the task and shows a notice. For a submit or a return it reads
`T<n> was closed by <name>`, the taker, and how long ago. Other closes name no closer, only the outcome:
`T<n> was closed: the task was moved`, `the column was corrected`, `the turn went to another
executor`, `the dispatcher mode changed` or `the task was archived`.

The bound turn's buttons and the send button are disabled; **Cancel** still closes the form and
the notice stays until the view closes or you open a form on a newer turn. When the same read
shows a new orchestrator or operator turn, it appears below with its own buttons, usable once no form of the
closed turn is open. Cancel there moves focus to the new turn's first button, or without one to
the notice.

## Your own close

After a close the section keeps a focused status line, `T<n> submitted.` or
`T<n> returned to dev.`, then `The task is in <column>.`: the column of the latest task read once
that read shows the turn closed, else the column in the write's answer. It stays even with no open turn
left. A turn the same write opened shows below.

Keys are reused only within the open form. A reload closes the form and
drops its text, and does not wait for a Turn send; one that lands after the ack leaves the operator
holding the turn.

## Unavailable and archived

While the daemon or live updates are unavailable, the buttons are disabled and the section says
`The turn cannot be closed while the board is unavailable.` An archived task reads `This task is
archived. The turn cannot be closed.` Focus on a control that becomes disabled moves to Cancel,
or to the busy button while a request runs.

## Folded

The section folds like the others ([task view](web-ui-task-view-details.md#remembered-sections)), keeping the form, its text
and its keys. The header sums
up the turn: `T<n> · not taken`, `T<n> · taken by <name>` or `T<n> · you hold it`; `Closing
T<n>…` while a request runs; `T<n> · refused, you hold it` after a refusal once the turn is held,
else `T<n> · refused`; `T<n> submitted` or `T<n> returned` after your close; `T<n> closed by
<name>` or `T<n> closed: <outcome>` after a close elsewhere. In the header, `taken by` and `closed by` name the
session alone, cut to 16 characters; the turn line and the notice show the full name. A newer open turn is added after a `;`. A close while the section is folded does not move focus.
