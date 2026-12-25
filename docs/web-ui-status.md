# Web UI: status bar and services

The status bar and the services panel of the [web UI](web-ui.md) show service health for
every project, whatever project is chosen in the header.

The services panel and host resources: [services panel](web-ui-status-services.md).

## Status bar

Left to right: **services** toggles its panel; service buttons (daemon, slack when a Slack gateway
is configured, github, spur, one per [session provider](https://github.com/AnDeVerin/spur-board/blob/main/docs/session-providers.md) in config order,
jira when any project uses Jira); Light/Dark/Auto theme menu with the choice's icon; daemon version, empty until
the first status read. Below 760px wide the version is hidden while the bar has a session provider
button, so the bar stays on one line; the daemon box in the services panel still shows it.

Service dots follow `status.get` health: green healthy, amber degraded, red failing. Names read
`<service>: <word>`:

- daemon: `running`, `stalled` after 120 s without a completed tick, `no answer since <time>` when
  the UI cannot read it, or `no answer` if the first read fails. `unreadable since <time>` or
  `unreadable` when the daemon answers but the page cannot read the answer. `updated to <version>`
  when reads fail after an update.
- slack: `up` or `down`. Without a Slack gateway, as when `slack.channels` is not set, there is no
  slack button, and none before the first status read. A Slack outage stored before Slack was
  turned off still shows a slack button and box from its stored health row.
- github, spur and jira: `polling` when healthy. GitHub takes the worst across repository pull
  request and issue sources. Otherwise the first source matching the service's colour supplies
  `blind: <reason>`, `waits for rate budget`, `never completed`, `warming up` or `stale`;
  `waits for rate budget` means the daemon holds back that source's regular poll, because its last
  poll left a GitHub budget under the configured reserve, was throttled, or failed while the last
  budget was under the reserve, unless the source is blind, which outranks the wait; hover for
  the reason. After a daemon restart a button reads `warming up` until every source of its own
  service, in every project, has polled once: an unpolled Jira source does not keep github or spur
  warming up, and a blind source, a source waiting for its rate budget, or a stale one listed
  first, of the same service shows its word instead.
- a session provider: a terminal icon and `<name>: <word>`, with the words of a spur source, in
  config order. It shows from the first status read in every state: `polling` when ok, the
  source's word otherwise, and `<name>: unknown` while the daemon does not answer. Its word never
  reaches the spur button.
- `unknown`, with a hollow dot, for a service with no health row, for all before the first status
  read, and for all but the daemon while the daemon does not answer.

The **services** trigger shows its own dot when a host reading is at 80% used or more: amber, or
red at 90%, for the worst of CPU, RAM and every disk volume. Its name and tooltip then read
`services: <readings>`, each reading at that level joined by `·`, such as
`services: disk / 91% used, 8.7 GiB free`. Below 80%, and while the daemon does not answer, it
has no dot and reads `services`.

The bar follows each `status` stream message, about every 30 s, and reads nothing itself.
