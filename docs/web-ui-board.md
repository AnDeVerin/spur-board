# Web UI: board

The Board screen of the [web UI](web-ui.md): the header, the inbox, the task columns and the
Backlog group.

The header and the inbox panel: [Board header](web-ui-board-header.md).

## What it shows

Columns follow configuration order:

- Fitting rows centre; wider rows scroll sideways from the left.
- Columns are 320px wide, 248px at 760px or narrower.
- A column header shows name, task count and executor (kind, then name), then a sort letter
  menu: Time, Key or [Manual](web-ui-board-move.md#manual-order); `↑`/`↓` reverses `T`/`K`.
  `T ↑`, the default, puts the longest in the column first; `K ↑` the lowest key, by number.
  Rows without a time go last. The browser keeps it per project and column. Spines have none.
- The executor line is a button with an icon for who moves a task here. It opens column help,
  **Who** first, then **Rules**, read from `columns.describe` on each open: a skeleton while it
  reads, an error in the panel if it fails. Who names each Spur project with its role here
  (`pm · curator`), not the operator's. Escape, Close, an outside or second click, focus leaving
  head and panel, or a sort menu opening close it; opening help closes a sort menu. A column
  whose Spur project has no live session turns the line attention-coloured with
  ` · no live session`. A session of a [session provider](https://github.com/AnDeVerin/spur-board/blob/main/docs/session-providers.md) shows there as
  plain text with a terminal icon, never a Spur UI link. Spines have no help; Backlog parts do.
- An empty column collapses to a spine with its name and `0`.
- Two or three adjacent Todo-group columns sit under one `Backlog` band with their total; `todo`
  alone stays a plain column. Each part's head reads `manual` instead of the executor, or
  `mirror · <Project>` with a mirror icon when a GitHub Project places its tasks; its Who tab
  names the Project, field and last read. A mirror that cannot be read is frozen: ` · frozen` on
  the line, a warning dot on the band and a notice above the part's cards
  ([mirrored part](web-ui-board-move.md#mirrored-part)). The band's caret folds the group to one
  column, a section per part closest to Dev first (`ready-for-dev`, `triage`, `todo`; `empty`
  with no tasks), and unfolds it to columns in configuration order. The browser keeps the fold
  per project.
- A Backlog card moves to another part of its band with a reason
  ([moving between Backlog parts](web-ui-board-move.md)).
- `done` lists every done task, compact and scrolling, with its time in the column. Its rows and
  the rows of tasks in unknown columns show the `on hold` chip too.
- A card opens the task view on click or Enter, a new tab on a modified click. It shows the short
  key (full key on hover) and its time in the column, the ticket title, then:
  - Ticket, first pull request and Spur session links open new tabs; Tab reaches them after the
    card. Sessions need `web.spurUiOrigin`; else a `session <id>` chip, cut at 20 characters.
    A session provider's session is always that chip, titled `Session <id> from <name>`.
    Jira links use `ticketBrowseBase` plus the key; other tickets and PRs use observed URLs.
  - Four cells for the first pull request: checks, merge, resolved threads, reviews on the head.
    Red: failed, conflicting or changes requested. Soft fill and glyph in the status colour with
    neutral text and border: yellow for pending or unresolved, green for passed, no conflicts or
    approved. `–`: nothing reported. `?`: mergeability unknown. All four
    grey: not confirmed, the GitHub source is stale or blind. Four `—`: linked, not observed yet.
    `+N`: other pull requests. An open turn or a pending submit without one shows `no PR yet`.
    In Ready to Merge, with approval facts and no changes requested, reviews counts every
    approval and adds a quiet
    `+N` (commits since the approval) or `?` (not counted or unread), explained by its
    tooltip; an approval before a watched change or a rewritten history turns it yellow.
  - Markers: `B<n> → you` for your block (`+N` for the others), the agents' block count, a warn
    `on hold` chip for an open [hold](how-board-works-holds.md) (it counts in no block marker;
    tooltip: `On hold since <time> by <author>: <reason>`), `returned` with its findings, `draft`, and in shadow mode the dispatcher's column. The agents' block count
    and overflow `+N` have a soft red fill and red block icon with neutral text and border;
    `B<n> → you` keeps its attention styling. In Ready to Merge a warn approval chip comes first
    when the cell turns yellow, also with changes requested or grey cells; in External Review
    `waiting for <login>` names the reviewers the merge waits for.
    Next, when the QA column's latest submission was carried or skipped and not voided,
    `QA carried` (tooltip: source commit and reason) or a warn `QA skipped` (tooltip: reason);
    tested, none or no QA column adds nothing. See [Approvals](web-ui-task-approvals.md).
  - The turn line: turn, executor and age. The left rail takes its colour: blue while an agent works
    on it; yellow for your turn (`open`, or `taken` once you hold it), or not taken (dashed
    rail, hollow dot); red when stalled; none without a turn. An operator session holding your
    turn reads like an agent. Ages stop while the data is stale. A `board wait` adds amber line
    2: clock `wakes <hh:mm> · <reason>` (UTC), reason cut when narrow, full on hover; stall wins.
  - The submit line: with no open turn, a pending submit of the task's current column takes the
    turn line's place: `submit <sha7>` and `confirming · <age>`, grey hollow dot, dashed grey
    rail. Past the confirmation window it reads `not confirmed · <age>`, yellow, with a hollow
    yellow dot and dashed yellow rail. The tooltip names the full SHA, the submit time and, once
    overdue, the window's end. The line goes once the submit is confirmed, fails or is
    superseded; its age stops while the data is stale. A merged shown PR wins: no line, no rail.
- Unconfigured columns: a trailing count opens a list of task keys, titles and original columns.
  Rows open the task view and keep status order. At zero, both are absent.
