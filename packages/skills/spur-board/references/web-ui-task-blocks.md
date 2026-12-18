# Web UI: task blocks and comments

The **Blocks** and **Comments** sections of the [task view](web-ui-task-view.md) and its three
writes: answer, follow up and comment, and the inbox's block panel.

**Blocks** shows the total and the number open, with open blocks first, each
group newest first by opening time. Each item names its
author, addressee, age and reason, its resolution and question-answer channel when known, and
its replies, oldest first. Completed code blocks retain their completion reference.
Agent names use configured Spur project display names, with project and
session identifiers as fallbacks; the operator reads as `you`, but `operator` as a hold's addressee. Empty blocks read
`No blocks on this task.`

Each block is its own box with a header band: id, author and age, addressee, then status. An
open block is always shown whole. A closed block starts folded to three lines of its reason,
with `… Show all · 2 replies · outcome` naming what is hidden. A click on the folded text,
**Show all** or the band unfolds it; a click while text is selected does not. The band or
`Collapse B<n>` folds it again. A short closed block with no replies and no outcome has no fold
control. A draft or an open follow-up keeps its block unfolded. The fold state lasts while the
view is open, across History and refreshes.

Only an open question (`needs_input`) addressed to the operator has an answer form. **Send answer** calls
`block.answer`. An answered question shows **Follow up**. It opens the same field,
`Follow-up on B<n>`, with **Send follow-up**, which calls `block.followup`, and an icon
**Cancel** that closes it and sends nothing. A sent follow-up closes the field and shows as the
block's next reply. Cancel after a failed send keeps the text and its key. **Comments** has
the composer on top, then task comments newest first, with their authors, ids and
ages, excluding block replies. Empty comments read `No comments on this task.` Empty Blocks, Comments and History lines
use the same inner padding as Why rows. **Add comment** calls `comment.add` for the task.
When scrolled, new items do not move the field in use, else the first item shown. A sent comment comes into view if Comments shows and its form kept focus. Answering agent
blocks, and editing or deleting comments remain outside this view.

The forms retain exact text on failure and announce the error. Blank or whitespace-only text
and text longer than 20,000 characters are rejected locally. Sending guards against duplicate
clicks. Retrying unchanged text after an uncertain failure reuses its intent key; editing it
creates a new intent. Drafts remain while the daemon or live updates are unavailable; fields
and send actions are disabled with a reason until recovery. A short reconnect keeps them usable.

After success the view rereads authoritative task data. While that read runs it says
`Answer sent. Refreshing task…`, `Follow-up sent. Refreshing task…` or
`Comment added. Refreshing task…`. If the read fails, the
success remains confirmed and **Refresh task** retries only the read. It cannot resend that
successful intent. Text edited during a send survives completion of the earlier revision.
Closing the dialog does not persist drafts. Unsent text survives the reload after a board
update: before the automatic reload the page waits up to 15 seconds for a send in progress, and
text whose send failed comes back as unsent text, so sending it again makes a new request. A
send still in progress after 15 seconds stops the wait: the update banner offers **Reload**
instead, and the page does not reload itself. **Retry now** and **Reload** reload at once,
unless session storage cannot keep unsent text: then they first warn that it is lost, and the
next **Reload** goes on. A send in progress is cut off and its text comes back as unsent, so
sending it again can repeat a write that already went through.

If a question closes, is withdrawn or is reassigned while you type, a newer unsent revision
stays visible as selectable **Unsent answer draft** text. It is read-only: it offers no send. An unchanged confirmed submission clears after canonical
reconciliation. Pending and uncertain intent state survives eligibility changes and History
navigation; only the submitted revision may be cleared by its completion.
Pending or uncertain submitted text is labelled **Answer draft (unconfirmed)**, so it can be
copied without implying that the write failed or offering another send on a closed block.

Archived tasks show `This task is archived. Answers and comments cannot be sent.` The fields
and send actions are disabled, preserving pending, failed and newer drafts. Reactivating the
task enables still-eligible forms again. History and read-only **Refresh task** recovery for an already
confirmed write remain available while archived.

## Block panel

A task-less block row of the inbox, active or handled, opens the block panel over the retained
inbox at `?open=block:B<n>` (links write `block%3A`); opening that address opens it alone. Its
title is `Block B<n>` and its detail the block's project. A box above the block names who raised
it (Raised by), who it is addressed to (To), when (Since, `hh:mm dd/mm/yy` UTC) and, on a task
block, its Task. The panel reads `block.get`, then again on its project's changes, on every full
re-read and on **Retry**; a block not found re-reads only on a full re-read, and a non-block id
is never read.

The block shows unfolded in the same box as in the task view, with its replies and the same
rules: an open question to you has an answer form and an answered one **Follow up**. After a send
the panel says `Refreshing block…`, and **Refresh block** retries a failed read. Any other block
is read-only with one line saying why: a task block (`On task #7. Answer and follow up in its
task view.`), one addressed to an agent (`Addressed to curator. Only blocks addressed to you take
an answer or follow-up here.`), a closed one (`Closed as withdrawn. A closed block takes no
answer.`) or an open block that is not a question. An unknown id reads `Block not found.`; a
failed read shows `Could not load the block.` with **Retry** and keeps the shown data.

Close or Escape returns to `?open=inbox` with focus on the row, or on the inbox Close when the
row is gone; a panel opened from its address closes to the board. Focus stays in the panel while
it is open, also when its row moves to handled. Back and Forward restore both layers, and a row's
project is selected once configuration arrives.
