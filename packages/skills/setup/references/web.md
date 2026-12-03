# Optional browser access

Web is off by default. The web UI has no login of its own: anyone reaching the port can run
web-bound reads and the twelve writes, `comment.add`, `block.answer`, `block.followup`,
`item.close`, `task.move`, `task.order`, `inbox.ack`, `task.submit`, `task.return`, `task.wait`,
`review.take` and `review.round`, as operator without a token. Browser Host/Origin checks do not
authenticate network members or local OS users. The daemon binds it to `127.0.0.1`; another machine
reaches it only through an authenticating reverse proxy or an SSH tunnel, as
[Remote access through Caddy with basic auth](https://github.com/AnDeVerin/spur-board/blob/main/SETUP.md#remote-access-through-caddy-with-basic-auth)
shows.

Set `web.port` and `web.publicOrigin` together in config.yaml:

```yaml
web:
  port: 7777
  publicOrigin: https://{port}.local.example
```

The listener binds `127.0.0.1`. Configure a reverse proxy to preserve the original Host and
use the exact resolved public origin. Every `{port}` is replaced with the actual listener port.
The browser gets live updates from `GET /v1/events`: turn proxy response buffering off for that
path (the stream sends `X-Accel-Buffering: no`, which nginx honours; other proxies need it
disabled) and keep the proxy read timeout above 15 seconds, the heartbeat interval.
After restarting the daemon, run `board doctor --json`: `web` checks the configuration and
`web.listening` checks whether the listener bound. A busy port leaves the agent API running;
the listener check warns without blocking setup or updates. Free it or choose another web port
and restart. An unset or unreachable `web.spurUiOrigin` also only warns. HTTP UI origins work
on any host without voice; `web.publicOrigin` still requires HTTPS outside loopback. For private
CA trust, use a separate systemd service drop-in with `NODE_EXTRA_CA_CERTS`; see
[Troubleshooting](../../../../TROUBLESHOOTING.md#webspuruiorigin).

The listener serves the packaged browser UI and its assets. A missing UI build returns 503 with
``UI is not built: run `pnpm --filter @spur-board/web build` ``.
Run that build, then restart the daemon: it loads the assets at startup. Health and catalog
operations remain usable. Request logs record the web channel and untrusted
forwarded client metadata and user agent. Journal events and history retain `via: web` beside
the operator actor.

To install the Board on a phone as a standalone app, open the HTTPS `web.publicOrigin` with a
certificate the phone trusts: Chrome on Android, menu, then Install app; Safari on iOS, Share,
then Add to Home Screen. Plain HTTP offers no install.
