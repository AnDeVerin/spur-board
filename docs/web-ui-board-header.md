# Web UI: Board header

Part of [Web UI: board](web-ui-board.md).

## What it shows

Header, left to right; narrow screens put the tabs and filter on a second row:

- The logo.
- The project switcher lists `<id> · <flows>`, checking the current project. Escape or an outside
  click closes it. The browser keeps the choice, else the first project. Long ids end in `…`.
- `Dev`/[`Reviews`](web-ui-reviews.md) tabs for a two-flow project; `?flow=reviews` keeps Reviews for Back until a
  project without it.
- The filter, centered on wide screens, matches full/short keys (`#12`), session or
  block ids, ignoring case. Misses dim, stay visible and accept Tab; Clear resets the filter.
- The live indicator: `connecting` until the stream answers, then `live`, `reconnecting` or
  `offline`.
- The inbox button highlights nonzero active counts; `–` means no successful read yet. It opens the
  right panel at `?open=inbox`. All/configured project/system filters apply to
  active and handled entries; counts include only active ones. Failures precede attention, newest
  first within severity. Handled entries keep query order, marked handled with their answer channel
  if supplied. Supplied actions show apart; an exact trailing `: <action>` leaves the description. A
  column orchestrator with no live session reads `No session to ring for <column>`, its Spur project
  when known, the turns waiting, the oldest one's `T<n>` and age, and its minutes without one, then
  its action and `It clears itself when a session appears.` It closes the inbox and opens that
  column's help on **Who** (choosing its project, its head in view), which links the oldest turn's
  task; a spine or `agent-review` opens the task. Cleared, it moves to handled as
  `Had no session to ring for <column>`, with the oldest `T<n>` and no action, and
  opens that task. A re-raise for the same column replaces it. An entry without `noSession` keeps
  the plain row and action. Before a first success, the panel says inbox data is
  unavailable; later failures keep data. Task rows open the task view and task-less block rows the
  block panel over the retained panel, choosing their project when config arrives. Closing either
  focuses its row or panel Close if removed; inbox close focuses the inbox button. Back/Forward
  follow these layers. Other task-less rows with a known HTTP(S) destination open it in a new tab on
  click or Enter, keeping the inbox. Task navigation wins over a URL; rows without a safe
  destination stay focusable. Each active item entry (`I<n>`) has a quiet `Close I<n>` below its row
  that sends one `item.close`, as Slack's Close does: a ledger item's block closes with it and a
  failed post stays unsent. Blocks, turns and handled entries have none. It reads `Closing I<n>`
  while sent, then `Closed I<n>, waiting for the board.` until the re-read moves the entry to
  handled; focus then goes to the next row, else the previous, else panel Close. A failure keeps
  the entry with `Could not close I<n>: <message>`: the daemon's problem message,
  `the request failed.` otherwise, or `the board is unavailable.` while the daemon or
  live updates are unavailable.
