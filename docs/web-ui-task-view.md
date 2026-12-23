# Web UI: task view

The task view of the [web UI](web-ui.md) shows one task in a dialog over the columns; on a
narrow screen it fills the screen. It reads `task.get` with `why` and `detail`.

Why it is here, latest submission, remembered sections, states and closing: [task view details](web-ui-task-view-details.md).

## Opening it

A click or Enter on a card opens it and sets the address to `?open=<task key>`. Opening that
address opens it too, with the full key (`?open=ex%2Frepo%237`) or a short one
(`?open=repo%237`). `?open=inbox`, `?open=services` and `?open=block:B<n>` open no task view.

A task entry in the inbox opens above the retained panel, even without configuration. Its project
is selected once configuration arrives. Back and Forward restore both layers.

## What it shows

- The header reads `#7 · DEV · 2h 9m`: short key (hover for full key), uppercase column with
  the active Now tab's weight and colour, then lowercase time since the task entered its
  column, from its card's status row: shadow moves and shadow corrections do not count, and a
  task that never moved counts from when it was added. Like the card, it counts to the last good
  status read. A task with no card in the chosen project, or a card
  in another column, omits the time; no task data shows only the key.
  Now/History tabs and Close sit at its right.
- `Now` starts with the ticket title from the task's card: a placeholder until the status read
  answers, none without a card in the chosen project.
- Below the title come chips for the task's links: tickets, then pull requests, then sessions.
  They reuse the card's bordered PR status cells with ticket, PR and terminal icons. Soft fills
  and icon colours follow link kind: violet for tickets, green for PRs and blue for sessions,
  with neutral text and borders, including links without a destination. A PR link stays green whatever
  its checks or status. The current
  ticket uses its held card's Jira browse URL or safe observed URL, even without a browse base
  or task link; unsafe/missing destinations stay plain, outside Tab order.
  Long labels truncate with full accessible text and hover titles. Links use
  the focus ring; text brightens on hover, focus within and touch.
  Pull requests written `<owner>/<repo>#<n>` open GitHub. Spur sessions open
  `<web.spurUiOrigin>/sessions/<session id>`; without that origin they stay plain, as a session
  provider's sessions always do.
  Extra tickets, and the current one without a matching held card, use these ref rules:
  `<owner>/<repo>#<n>` opens GitHub; a Jira key such as `PROJ-12` uses the project's
  `ticketBrowseBase` only when its prefix before `-<number>` matches the task's, ignoring case.
  Other ticket refs, Jira keys from another project, or Jira keys without a browse base stay plain.
  All links open new tabs.
- A Backlog task, unless archived, shows `Move to` [part buttons](web-ui-board-move.md).
- A taken open turn's active wait, unless it is an operator turn you hold, adds an amber strip
  under the chips: `waiting: <reason> · wakes <hh:mm>` (UTC), then `(in 20m)`/`(now)`. Unlike
  the card, it shows during a stall too. Long reasons wrap; hidden while the Turn section re-reads.
  On an agent's turn, `End wait` ends it at once ([waits](how-board-works-waits.md)).
- `History` lists the task's journal events, newest first by event time; events at the same
  time keep the reverse of their journal order. Each row shows the time (UTC, `hh:mm dd/mm/yy`),
  the summary of what changed with who did it, and the raw event kind, such as `turn_taken`. An agent reads as its session;
  a write adds its channel: `operator (web)`, `operator (slack)`, `operator (cli)`,
  `operator (mcp)`; `cli` and `mcp` are what the client reported. An event kind
  this version does not know still shows, with its raw kind. A facts event that changed only
  an update or activity time, or only what another row already says, is not shown; a long summary wraps.
  Adjacent events with the same raw kind, actor, channel and summary fold when there are three
  or more: the newest row shows `+N` hidden rows and `since` the oldest event's UTC time, adding
  the date across UTC days. Select `+N` to show every row with a shared rail and faint fill;
  `N rows` folds the run again. Pairs stay separate. An expanded run stays open when a newer
  matching event arrives, and a focused run control keeps focus. The controls only change the view.
  On a narrow screen the kind is hidden. A task with no events reads
  `No journal events for this task.`
