# QA stand

A stand is a disposable board for QA: one process that holds the daemon on a temporary home with
dummy secrets, fake Slack, Spur and GitHub APIs, a fake session provider, a network guard and a
control endpoint. It never talks to a real service and is removed by `pnpm stand down`.
`pnpm stand help` lists every command.

Successful startup and reset await the initial adapter attempts, including failed attempts,
then an outbox pulse so the default stand's live announcement and its conversation are ready.
This does not drain all scenario work; scenario settlement still uses its existing waits.

Every stand needs a readable, valid live board `config.yaml`: `pnpm stand` finds it through
`BOARD_HOME`, else `XDG_CONFIG_HOME` (default `~/.config`), checks its ports against it, and
refuses with `live_config` when it is missing, unreadable or invalid.

pnpm prints its `$ node …` script echo on stderr, so a pipe or `> file` gets only the command's
output. Parse JSON from stdout alone, never through `2>&1`; `pnpm --silent stand …` drops the
echo and keeps the command's own stderr and exit code, while `pnpm -s` does not drop it.

Agents read the skills `qa-stand`, `qa-seed` and `qa-report` before a QA round.

## Scenarios

`pnpm stand help` lists every scenario name; each one's seed and summary live in
`packages/stand/src/scenarios/`. `pnpm stand:scenarios <name>...` runs the stand tests of the
named scenarios only.

- `qa-stub-orchestrator` turns on all ten columns, with Review, Product Review and QA run by the
  `stand-qa` role session (`--as orchestrator`), the stub QA orchestrator, and Ready to Merge by
  the operator. Issues 1-3 each wait in QA on an untaken turn rung to that session. Its tests
  drive one QA round per case: tested, skipped and carried submits, a return, a new head, three
  turns held at once, the operator's takeover, and the `no-session:` item while no live
  `stand-qa` session exists.
- `session-provider` adds the fake session provider at `http://provider.stand.invalid` as
  session source `sessions:provider` (id prefix `prov-`) and project `stand-remote` with
  `sessionSource: provider`, on the dispatcher board. Provider session `prov-1` links issue 1
  with `board-worker`: the task waits in Dev on an untaken turn, rung at the provider and never at
  Spur. `pnpm stand fake provider <verb>` takes the `fake spur` verbs; a new provider session
  gets project `stand-remote`. `poll` and `wait sources-polled` include `sessions:provider` only
  while this scenario runs, and the board polls the provider only then.
  The fake provider answers 401 to a request without the stand's dummy token
  (`SESSION_SOURCE_TOKEN_PROVIDER`), listed in `inspect` `rejected`; `fake provider token <value>`
  changes the token it accepts, and `fake provider fail lose --route send` delivers a send and
  then drops its answer. `inspect` `deliveries` holds one entry per `Idempotency-Key`. Each
  `inspect` `requests` entry of the provider holds the `x-board-version` it got as
  `boardVersion`; a Spur request with that header is a `header` violation.
- `remote-agent` turns the remote agents listener on (`remoteAgentsUrl`) with the provider of
  `session-provider`, whose project `stand-remote` is the dispatcher board's only worker. Provider
  session `prov-1` links issue 1 with `board-worker` and, with only its remote agent credential,
  takes the Dev turn, asks a question, opens PR #1 and submits: issue 1 waits in Review, and every
  worker event in its history is by `agent:stand-remote/prov-1`. The stand's dummy agent secret
  is `SESSION_SOURCE_AGENT_SECRET_PROVIDER`.
- `integration-scope` has two approved integration tokens limited to project `stand`: `stand-reader`,
  valid for two hours, and `stand-revoked`, revoked. Issue 1 of `stand` waits in Review with PR #1,
  and ticket STAND-1 of `stand-jira` is outside their scope. `integration-token-approval` stops at a
  pending integration request, with its approval message in the fake Slack.
- `integration-network` binds the integration listener on `127.0.0.2` with 10 requests per token a
  minute. Token `stand-network-reader` reads issue 1 of `stand` in Review, `stand-flooder` gets 429
  `rate_limited` with `Retry-After` once it passes the limit, and the agent API's port on
  `127.0.0.2` refuses the connection. It needs Linux: macOS has no `127.0.0.2` without an alias.
- `showcase` fills all ten columns with invented tasks for a demo and keeps the role sessions
  `working`, so nothing moves on its own; how to run and show it: [Demo board](demo.md).
- `walkthrough` adds issue 440 in Todo to `showcase`; each `pnpm stand demo next` moves it one
  step towards Done: [Demo walkthrough](demo-walkthrough.md).
- `reviews-base-merge` merges the base into approved review requests with
  `fake github pr <n> base-merge <sha>`: a new head whose parents are the old head and a base
  commit, with an unchanged diff. `carried` replays an operator's approval during a round, then
  base merges with `--carry-reviews` (GitHub moves the reviews on the old head to the merge), and
  stays Approved; `kept` does the same without `--carry-reviews` and gets a `new_commit` round;
  `lone-carried` carries a lone reported approval and stays Approved with no new round.

### A base merge by hand

On `pnpm stand up --scenario reviews-board`, take the `running` request's key and number from
`pnpm stand status --json`, its open turn from `pnpm stand board --as orchestrator inbox`, and
its head A from `task.get`:

1. `pnpm stand fake github pr <n> review approved`, the operator's approval on A.
2. `pnpm stand fake github pr <n> base-merge <B> --carry-reviews`, then `pnpm stand poll`.
3. `pnpm stand fake github pr <n> review approved`, then
   `pnpm stand board --as orchestrator report <T> <B> --verdict approve --review-id PRR_<n>_1 --p1 0 --p2 0 --p3 0 --key m1`.
4. `pnpm stand fake github pr <n> base-merge <C> --carry-reviews`, `pnpm stand poll`, then
   `pnpm stand wait sources-polled`.

The Reviews tab shows the card in Approved with the `approved` and `head moved` chips and no
`board only`, and `?open=<key>` shows no `no review found on GitHub`. After `pnpm stand reset`,
the same steps without `--carry-reviews` in step 4 put the card in Review with the
`new commit after approval` chip. `pnpm stand violations` stays empty.

### A no-session item by hand

On `pnpm stand up --scenario qa-stub-orchestrator`, take the orchestrator session id from
`scenario.sessions.orchestrator` in `pnpm stand status --json`:

1. `pnpm stand fake spur session <id> --status killed --state killed`, then `pnpm stand poll`.
2. `pnpm stand clock +11m`, then `pnpm stand poll`. The wait (`noRecipientAfterMs`, 10 minutes
   by default) runs from the session loss, so poll after the kill and before the shift, as the
   stand test does.

`pnpm stand board status --json` (the operator by default) then lists `no-session:stand:qa` in
`items[].key`. `pnpm stand fake spur session stand-qa-2 --project stand-qa`, a live session
(`running` and `working` by default), and `pnpm stand poll` clear it.

### The integration listener by hand

`pnpm stand up` and `pnpm stand status` print `integrationsUrl`, the stand's integration listener.
Its port changes with every `reset` and `seed`, so read it again after one. The `board` client does
not call this listener: use `curl` with that address and the scenario's bearer, which is the token's
name followed by `-dummy-bearer`. On `pnpm stand up --scenario integration-scope`:

```sh
printf 'Authorization: Bearer %s\n' stand-reader-dummy-bearer |
  curl -sS -H @- -H 'Content-Type: application/json' \
    --data '{"input":{"task":"stand-org/board#1"}}' <integrationsUrl>/v1/ops/task.history
```

The answers and errors to expect: [Integration access](../integrations.md).

### The remote agents listener by hand

With a scenario that sets `remoteAgents`, such as `remote-agent`, `pnpm stand up` and
`pnpm stand status` print `remoteAgentsUrl`; its port changes with every `reset` and `seed`. The
credential of provider session `prov-1` is
`sbra_prov-1.gRF1-9vHSGgkl6DA2uyBOFYNtJhR452Q64VV1S0uv1o`. Run the worktree's client with that
credential as `BOARD_TOKEN` and without `SPUR_SESSION`, which would outrank it:

```sh
mac=gRF1-9vHSGgkl6DA2uyBOFYNtJhR452Q64VV1S0uv1o
env -u SPUR_SESSION BOARD_DAEMON_URL=<remoteAgentsUrl> BOARD_TOKEN="sbra_prov-1.$mac" \
  node packages/cli/src/bin.mjs inbox
```

`pnpm stand board` does not reach this listener: it calls the agent API as a stand role. What the
listener serves and refuses: [Agents on another machine](../session-providers.md#agents-on-another-machine).

## Driving pnpm stand mcp from a shell

`pnpm stand mcp --as <role>` serves MCP over stdio: one JSON-RPC message per line in, one reply
line per request out. It exits when stdin closes, so keep stdin open until every reply has
arrived. This example lists the tools and comments on a task as `worker`:

```sh
pnpm stand up --scenario columns-basic
out=$(mktemp)
{
  cat <<'EOF'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"shell","version":"0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"comment_add","arguments":{"task":"stand-org/board#1","text":"Hello from the shell.","idempotencyKey":"shell-comment-1"}}}
EOF
  # Keep stdin open until the three requests with an id have a reply each.
  until [ "$(wc -l < "$out")" -ge 3 ]; do sleep 0.2; done
} | pnpm stand mcp --as worker > "$out"
cat "$out" && rm "$out"
```

- The notification gets no reply. Line 2 of the output lists the tools; line 3 holds the new
  comment, authored by `agent:stand-worker/<session>`.
- `worker`, `orchestrator` and `curator` must send an `idempotencyKey` with every mutation: one
  new key per action, the same key on a retry. `operator` may omit it. Queries take none.
- If the server exits before it answers, the loop waits for ever: interrupt it and read
  `pnpm stand logs`.

## Spur sidecar

A Spur session can run the stand as a sidecar. Add it under the project in the Spur config:

```yaml
projects:
  <project>:
    path: <checkout>
    defaultBranch: main
    sidecars:
      board-stand:
        command: env -u <NAME> -u <OTHER_NAME> pnpm stand up --foreground --port $STAND_PORT --web-port $STAND_WEB_PORT
        autoStart: false
        ports:
          stand:
            env: STAND_PORT
            start: 4780
            end: 4799
          web:
            env: STAND_WEB_PORT
            start: 4780
            end: 4799
```

- `env -u` unsets each variable the `external_secrets` refusal names; list the real credential
  variables of your environment there.
- Both port ranges must equal the live board's `stand.portRange` (4780-4799 when it is omitted):
  the guard reads the live config and refuses a port outside that range with `port_range`. Each
  stand takes two ports, so the default band holds 10 stands.
- Drop `--web-port $STAND_WEB_PORT` and the `web` port when the live `web.publicOrigin` has no
  `{port}`: the guard refuses a web port then (`web_origin`).
- The sidecar process is the stand's parent, so no `--watch-pid` is needed.
- Start it on demand: `spur sidecar start --session <id> --name board-stand`.
- Stop it with `pnpm stand down`, then `spur sidecar stop --session <id> --name board-stand`.
  `down` stops the stand and removes its home; the sidecar reports its port
  `dead not-listening` until it is stopped.
- `spur sidecar stop` alone also ends the stand process but keeps its home,
  `spur-board-stand.*` under `TMPDIR`. Remove it with `pnpm stand down --home <dir>`; the next
  `pnpm stand up` removes it too.
- After the stop the session no longer lists the sidecar; `spur sidecar ports` can still show
  its reserved port as `dead not-listening`.
- The sidecar and the tester must run with the same `TMPDIR`, a private directory of mode 700;
  `pnpm stand` finds stands only under it.
- An errored session leaves its sidecars disabled while the agent keeps working: run
  `pnpm stand status` after a session is restored, and start the sidecar again if no stand
  answers.

## Browser QA

A stand serves the web UI from `packages/web/dist` of the checkout it runs from.

- Build the UI from the tested checkout first: `pnpm --filter @spur-board/web build`. Without
  it, `/` answers 503 `UI is not built`.
- The stand reads the UI files when it starts: after a rebuild, run `pnpm stand reset`.
- `pnpm stand reset --product-version <v>` restarts the daemon reporting version `v`, as after a
  board update: an open page sees the new version and reloads itself. The version stays for
  later resets of that stand; it also becomes the version `/v1/skills/reload` accepts there.
- `pnpm stand up` prints `webUrl` when the live board's `web.publicOrigin` has `{port}`, e.g.
  `https://{port}.<domain>`. The stand fills `{port}` with its own web port from the live
  `stand.portRange`: the first free one, or the next free one when a concurrent stand binds it
  first. A `--web-port` you pass is never moved: when it is taken, `up` fails. Without such a
  template `up` says so on stderr and the stand runs API-only.
- The stand sets `web.spurUiOrigin` to `https://spur.stand.invalid`, so task cards draw the Spur
  session link. That host does not resolve: check the link's `href`, never follow it.
- Shortcuts for a browser round: `<webUrl>/?open=<task key>` with the key URL-encoded
  (`?open=stand-org%2Fboard%234`) opens a task view (`docs/web-ui-task-view.md`), the localStorage key `board-project` holds the selected project,
  and `document.documentElement.dataset.theme` names the active theme.
- Open the build only at that `webUrl`; never the live board's web address. Prototype static
  files may use a loopback static server
  (`.agents/skills/qa-report/references/prototype-vs-build.md`).
