# Browser access and the web shell

## Browser access

With `web.port` and `web.publicOrigin` configured, a second loopback listener serves browser
assets, health and catalog operations whose `web` binding is enabled. It uses the same registry,
authorization, idempotency and operation hooks as the agent API, with the operator caller.
Effective project configuration is available through `config.get`.
Enabled writes are `comment.add`, `block.answer`, `block.followup`, `item.close` and
`task.move`, plus `inbox.ack`, `task.submit` and `task.return` from the task view's Turn
section, `inbox.ack` also from **Mark as read** in Comments, `task.wait` from its wait strip, and
`review.take` and `review.round` from the view of a review request. The shell moves a task between Backlog parts through `task.move` from the card
menu, a drop on another part or the task view.
The Board reorders a task within its column through `task.order` in Manual order: a drag,
`Alt+Up` or `Alt+Down`, or the card menu.
Token and skill routes stay on the agent API. External services read through a separate listener
with its own read-only tokens (`integrations.port`, `docs/integrations.md`). The web listener is off by default
and a failed bind does not stop the agent API.

A private-network proxy must preserve Host. Exact Origin, Host, JSON and fetch-metadata checks
reject foreign browser pages; anyone with network or local access can still act as operator.
Of cross-site requests the listener accepts only a `GET` or `HEAD` top-level page navigation
(`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`) outside `/v1/`, so a home-screen app or
a link from Slack opens the page while operations, health and the event stream refuse
cross-site requests.
Logs include the web channel and untrusted forwarded client/user-agent metadata. Web writes
persist `via: web` in the journal; history returns `actor: operator` with `via: web`, allowing
clients to show `operator (web)`.
Missing UI assets return a 503 build hint while health and operations remain available.
Every web answer carries `x-board-version` with the daemon's version, and the served page names
the same version in a `board-version` meta tag; the web shell compares the two to notice an
update.

## Web shell

The private web package builds the Board screen for one chosen project; the
[web UI](web-ui.md) guide describes what it shows and its states. It reads `config.get`,
`status.get` with detail for the chosen project, whose sources and services cover every project, whatever project is chosen, `columns.describe` for the chosen project, `inbox.operator` and `task.get` with `why` and
`detail` for the open task, `task.history` while History shows, and `block.get` for the open [block panel](web-ui-block-panel.md). A card click or the address `?open=<task key>` opens the
[task view](web-ui-task-view.md) with its ["Why it is here"](web-ui-task-view-details.md#why-it-is-here), Blocks and Comments sections and History tab.
The task view can answer open operator questions through `block.answer`, follow up on answered
ones through `block.followup`, add task comments
through `comment.add` and mark one addressed to the operator as
[read](web-ui-task-blocks.md#new-and-read-comments) through `inbox.ack`. Its [Turn](web-ui-task-turn.md) section takes an open orchestrator or operator
turn through `inbox.ack` and closes it through `task.submit` or `task.return`; its wait strip
ends an agent's wait through `task.wait`. A review request's
[view](web-ui-reviews.md#request-view) takes it over through `review.take` and asks for a round
through `review.round`. The operator inbox can close an active item through `item.close`, and the Board and task view
move a task between Backlog parts with a reason through `task.move`, and the Board reorders a
column through `task.order`; other actions stay in the CLI, MCP and Slack. Failed sends preserve
drafts, and confirmed writes refresh authoritative task data. While the daemon or live updates
are unavailable, the forms are disabled with a reason and retain their drafts.
Archived tasks also disable the writes while keeping drafts. If a question closes or is
reassigned, newer unsent answer text stays selectable, read-only.
The header holds the project switcher,
the Dev and Reviews flow tabs of a project with both flows (the Reviews tab counts the requests
that wait for us), a key, session and block filter that dims and never hides cards, the live
indicator and the inbox count; columns follow configuration order, empty ones collapse,
adjacent Todo-group columns show under one Backlog band that folds into one column, and
`done` lists every done task. The Reviews tab shows the
[Reviews board](web-ui-reviews.md): its columns from `columns.describe`, its cards from the
`review` facts of the same `status.get` read. The status bar holds one health button per service (daemon,
slack when a Slack gateway is configured, github, spur, and jira when configured), coloured from the `services` rows of
`status.get`, the persistent Light/Dark/Auto theme choice and the daemon version; its services
panel (`?open=services`) shows daemon and host rows, a gateway row when a Slack gateway is configured, and a spur row, then per-source rows grouped by project, from the same read. It uses local JetBrains Mono fonts and the
V1 prototype tokens. Failed reads keep the last good data on screen under an error banner with
its time; stream failures reconnect with capped backoff and show offline after five failed
attempts while continuing recovery. Reconnects retain valid SSE cursors, including ID-only
records, until the server clears them.

The daemon serves the packaged SPA and streams `GET /v1/events` as server-sent events. `hello`
names the journal head and daemon instance. Each committed journal batch sends an `invalidate`
with affected projects and tasks; the screen rereads configuration and status for its chosen
project, and the inbox on every batch. `reset` requests a full reread after a cursor falls behind
or ahead of the journal. The first `hello`, or a changed head or instance, also rereads everything.
Timestamp-only changes to session `lastActivityAt`, PR `updatedAt` or ticket `updatedAt` refresh
the full snapshot without a facts event or task change time. A `status` frame every 30 seconds
carries source and transport health and triggers a full reread, including these quiet refreshes.
A comment every 15 seconds keeps proxies open. The status bar reads `daemon.version` from
`status.get` and stays empty until that first read.
