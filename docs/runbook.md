# Runbook

What to do when the Board misbehaves in production. Each section names the symptom, the
commands that confirm it, and the fix. The service is the systemd user unit
`spur-board.service`; [TROUBLESHOOTING.md](../TROUBLESHOOTING.md) covers individual doctor
checks and exit codes, and [cli.md](cli.md) lists every command.

## 1. Daemon hung

**Symptom.** CLI calls connect but get no answer: they wait 30 seconds and exit 5 (outcome
unknown). Slack `/board` gets no reply and the feed goes quiet. The daemon sends a watchdog
ping to systemd after each successful tick of its once-a-minute loop. After 3 minutes without
a ping, systemd stops the daemon with SIGABRT and starts it again 5 seconds later, so a hang
normally clears on its own.

**Check.**

```sh
journalctl --user -u spur-board.service -g 'Watchdog timeout'
systemctl --user show spur-board.service -p NRestarts -p WatchdogUSec
journalctl --user -u spur-board.service -g 'board tick failed' --since -1h
```

A `Watchdog timeout` line marks each watchdog kill, and `NRestarts` counts automatic restarts.
`Result` returns to `success` once the restarted daemon is up, so it does not show past kills.
`WatchdogUSec=infinity` means the unit was installed before the watchdog existed and nothing
restarts a hung daemon. Repeated matches from the last command mean ticks are failing: about
three failed ticks in a row also stop the pings and trigger a restart.

**Fix.**

- One restart: nothing to do.
- `WatchdogUSec=infinity`: run `board service install` to rewrite the unit.
- Repeated restarts: read the journal lines just before each timeout, run `board doctor`, and
  fix the cause it reports. If nothing explains the hang, report the log lines.
- Agents that got exit 5 repeat the same command with the same key; the product skill tells
  them how.

## 2. Daemon crashed or stopped

**Symptom.** Agent commands exit 3: `daemon_unavailable` while the daemon is down or still
starting, or `stopping` while it shuts down. Agents then ask in their own session and repeat `board ask`
later with the same text and key. `board doctor` fails `daemon.available`.

**Check.**

```sh
board service status
systemctl --user status spur-board.service
journalctl --user -u spur-board.service -n 100
board doctor --offline
board doctor
```

In the journal, look for `start failed` (with the `module` that failed), `EADDRINUSE`,
`invalid config in`, `fatal`, `Slack Socket Mode start failed` and `systemd notify failed`. The
offline doctor validates `config.yaml` without the daemon. The doctor without `--offline` also
runs `http.port`, which names the process holding the daemon's port.

**Fix.**

- Bad config or secrets: correct `config.yaml` or `secrets.env`, then run
  `board service restart`.
- The unit is missing: run `board service install`.
- Port held (`start failed` with `module` `http` and `EADDRINUSE`): stop the process that
  `board doctor` names under `http.port`, or set `http.port` in `config.yaml` to a free port,
  then run `board service restart`. The EADDRINUSE section of
  [TROUBLESHOOTING](../TROUBLESHOOTING.md) lists the ports to avoid.
- The service stops when you log out: `board service status` reports lingering as off. With
  the operator's consent, run `loginctl enable-linger "$USER"`.

`Restart=on-failure` restarts the daemon 5 seconds after a crash, but not after a clean stop.
With Socket Mode configured, a Slack that cannot be reached at start makes the daemon exit,
so it restarts every 5 seconds until Slack is reachable again.

## 3. Slack transport down

**Symptom.** Feed lines, questions and answers stop arriving in Slack, and `/board` gets no
reply, while the daemon itself is running.

**Signals.** The Board reports the outage on its own surfaces, because Slack cannot carry
it:

- `board status` (also `--json` and the MCP `status_get` tool) lists each gateway under
  `transport`, with `state` (`up` or `down`), `since`, `reason` and the suspended `spaces`.
  `reason` is `down` when the Socket Mode connection has been lost for more than 5 minutes,
  or the permanent failure Slack returned, such as `token_revoked`.
- While a gateway is down, the operator's `board status` lists one item,
  `transport:<gateway>`, for example "slack delivery down since <time> (token_revoked)". It
  names a permanent failure ahead of a lost connection, and it is never posted to Slack.

Both clear on their own: a lost connection clears when the socket reconnects, and a
permanent failure clears when a probe send succeeds. While a space is held, its messages wait
without using up their 30-minute retry window.

The `slack` row under `services` shows `lastGoodAt`, which the web UI shows as **Last seen
connected** in the Services panel. It advances with status reads while the socket is connected.
During a disconnect it shows the recorded drop time, so a panel refresh can show that time
while the Slack service still reads **UP**.

A lost socket connection puts `transport` in the `down` state and raises the outage item after
5 minutes. Without `SLACK_APP_TOKEN` there is no socket, so only permanent failures show.

After the socket drops, the daemon reconnects on its own until it stops: the first attempt
waits about a second, and each failed attempt doubles the wait up to a minute. Slack also asks
for a new connection now and then (`refresh_requested` or `warning`): the daemon opens the new
connection at once and keeps serving on the old one until the new one is up, so a refresh is
not a drop. If the new connection fails, the old one keeps serving until it drops. The log
lines under `module: gateway-slack`:

- `slack socket down` (warn): the connection dropped, with `disconnectReason` when Slack sent
  one, `closeCode` (1006 when the connection was cut without a close frame) and `socketError`
  when the socket reported one.
- `slack socket reconnecting` (info): an attempt is due, with its `attempt` number and
  `delayMs`.
- `slack socket attempt failed` (warn, error for a token Slack refuses): an attempt did not
  connect, with `failure` (`connections_open`, `closed_before_hello` or `hello_timeout`) and
  `err`.
- `slack socket up` (info): connected, with the `attempt` that did it (0 at start).
- `slack socket refreshing` (info): Slack asked for a new connection, with its
  `disconnectReason`; the new connection is opening while the old one serves.
- `slack socket refreshed` (info): the new connection is up and the old one closes, with the
  same `disconnectReason`.

**Check.**

```sh
board status
board doctor
journalctl --user -u spur-board.service --since -1h | grep 'slack socket'
```

Read `transport` and the reason first, then the `slack.auth`, `slack.orchestrators_member`
and `slack.feed_member` checks, and `slack.reviews_member` when `slack.channels.reviews` is set.

**Fix.**

- Token revoked or a scope missing: put a new token in `secrets.env`, then run
  `board service restart`.
- Bot removed from a channel, or the channel archived: invite the bot again, or point
  `slack.channels.*` in `config.yaml` at a live channel.
- Network or Slack outage (`reason` is `down`): wait. The item and the hold clear when the
  connection returns, and the waiting messages go out.

When a permanent failure holds a space, the Board probes it once a minute. After a fix, run
`board item retry <item> --key <key>` on the transport item to probe now instead. The retry
does not clear the item; the first successful send does. A message that failed while no hold
stood is marked `post_failed` after 30 minutes and is retried at the next start.

## 4. Answer never reached the agent (`answer_undelivered`)

**Symptom.** `board status` lists "Answer to block B<n> on <KEY> was not read". The worker's
doorbell rang three times, with pauses of 2, 5 and 15 minutes, and the worker never
acknowledged the answer. This item does not appear in the feed.

**Symptom: Spur refused the doorbell.** The item reads "Answer to block B<n> on <KEY> was not
delivered: <reason>" (for a worker block, "worker <session> did not get block B<n> on <KEY>:
<reason>"). The reason names the HTTP status and Spur's error, for example
`Spur send failed with HTTP 404: Session not found`, or reads
"no answer from Spur for 30 min" when every send failed for 30 minutes. The Board stops ringing
at once instead of retrying. An answer posted in a Slack thread follows the same path. If no live
session can read it when it is posted, the Board also raises "Answer author unavailable" and keeps
the answer waiting for the next session; pass the answer on yourself if none is coming, then close
that item. That includes an author, or the replacement worker the Board picks for an ended author,
that Spur stopped for silence: the Board raises the item and still rings that session, and Spur
relaunches it on the send. A reply to a project-level question from a worker is not kept waiting:
when no session can read it, the answer ends and is not rung to a later worker, so pass it on
yourself.

**Check.**

```sh
board status
board task history <KEY>
```

The task history shows a "Doorbell delivery exhausted" entry. The task view and the inbox
listing (see [cli.md](cli.md)) show the open block and whether the answer is still unread.

**Fix.**

- The worker session is alive: in that session, read the inbox and run
  `board inbox ack <entries> --key <key>` for the answer. The ack clears the item.
- The session has ended: for an answer on a task, leave the item open. Once the session that
  takes over the task is linked to it and not busy, the Board rings that session from ring 1
  and clears the item. No session takes over: pass the answer on yourself, then close the
  item. For an answer on a project-level block, pass the answer on yourself, then close the
  item.
- Closing the item ends the answer for good: no later session is rung with it. Close it only
  when the answer is obsolete.
- The answer is no longer needed: run `board item close <item> --key <key>`.
- Spur refused the doorbell: run `board doctor` and fix what `spur.send` reports, for example
  a Spur too old for the send route. Spur was down for over 30 minutes: wait until it answers
  again. Then retry the item as below.
- To ring again, for either cause: run `board item retry <item> --key <key>`. It clears the item
  and restarts the doorbell series: the Board rings the current session again, with three new
  rings. A doorbell that was read or is still ringing answers `retry_not_applicable`; close the
  item instead.

## 5. Stopping the Board for a while

**How.** Run `systemctl --user stop spur-board.service`. Add
`systemctl --user disable spur-board.service` to keep it off across logins. Resume with
`systemctl --user enable --now spur-board.service` or `board service restart`.
`board service uninstall` removes the unit and is not a pause.

**While stopped.** Agent commands exit 3; agents ask in their own session and keep their keys
for the retry. Doorbells do not ring, outgoing messages wait in the database, and trackers are
not polled. Ask anyone who sent `/board` during the pause to send it again.

**On start.** Sends that were in flight are checked before any resend, and `post_failed`
messages are retried. Inbound recovery scans the open conversations. `board status` reports
warming up until the first complete poll.

**Check.**

```sh
board service status
board status
```

**Fix.** `board update` needs a running daemon: it refuses while the service is stopped, so
start it before the update. The update leaves the service enabled and running. To keep the
pause, run `systemctl --user stop spur-board.service` again after the update, and `disable`
again if you had disabled it.

## 6. Optional web listener

The optional web listener is off by default. Set `web.port` and `web.publicOrigin` together
in config.yaml, for example:

```yaml
web:
  port: 7777
  publicOrigin: https://{port}.local.example
```

The daemon binds this separate listener to `127.0.0.1`; `{port}` resolves to the actual port.
The web UI has no login of its own. Anyone who reaches it can use the web-bound reads and
`comment.add` / `block.answer` / `block.followup` / `item.close` / `task.move` / `task.order` /
`inbox.ack` / `task.submit` / `task.return` / `task.wait` / `review.take` /
`review.round` as operator without a token. Another machine reaches it only through an
authenticating reverse proxy or an SSH tunnel; see
[Remote access through Caddy with basic auth](../SETUP.md#remote-access-through-caddy-with-basic-auth).
The proxy must pass the `Host` and `Origin` headers unchanged. The daemon answers 403 when
`Host` differs from the resolved public origin's host, or when `Origin` differs on a write (any
method other than GET or HEAD) or on the event stream when the browser sends one. Host/Origin guards protect against foreign browser pages, not network members or local users.
See [Security](../SECURITY.md).

The shell gets live updates from `GET /v1/events` on the same listener. Turn response buffering
off for that path in the proxy: the stream sends `X-Accel-Buffering: no`, which nginx honours,
and other proxies need buffering disabled in their own config. Keep the proxy read timeout above
15 seconds, the stream's heartbeat interval.

A busy web port leaves the agent API running; `board doctor --json` reports `web.listening`
as a nonblocking warning. Free the port or change the settings, then restart the daemon. An unset
or unreachable `web.spurUiOrigin` also only warns and never blocks setup or update; see the
[UI diagnostics and private CA recipe](../TROUBLESHOOTING.md#webspuruiorigin).
Missing UI assets return
503 with the hint ``UI is not built: run `pnpm --filter @spur-board/web build` ``; health and
operations still work.
