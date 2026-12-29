# Session providers

A session provider is an orchestrator, other than Spur, whose sessions the Board can lead. The
Board reads its sessions next to Spur's and rings them, through the same four routes of the Spur
session API. It never starts, stops or completes a session.

This page is the contract a provider must meet. The config fields are in the
[configuration reference](configuration.md) under `adapters.sessionSources` and `sessionSource`.

## Setup

```yaml
adapters:
  sessionSources:
    - name: remote
      baseUrl: http://127.0.0.1:4410
      idPrefix: rem-
      intervalMs: 15000
projects:
  - id: app
    spurProjects:
      - name: app-remote
        role: worker
        sessionSource: remote
```

- The Board polls each entry as source `sessions:<name>`, with its own state row, cursor and
  backoff, every `intervalMs` (15 s by default).
- A session belongs to a provider when its id starts with that provider's `idPrefix` and its
  project has `sessionSource: <name>`. Spur keeps every id no prefix matches, from projects that
  are unlisted or have no `sessionSource`.
- A session or feed entry that fails this rule is dropped, and the Board logs one
  `adapter warning` per session id. A session of another source is never stored or journaled.
- A project with `sessionSource` cannot have `role: operator`.
- `auth` is `token` by default: every call to the provider carries its own token (below).
  `auth: none` sends no credential; use it only for a provider on loopback on the Board host.

## Token

With `auth: token` every call the Board makes to the provider carries
`Authorization: Bearer <token>`: polls, the identity lookup, sends and the `board doctor`
probes. Calls to Spur carry no such header.

- The token is the `secrets.env` key `SESSION_SOURCE_TOKEN_<NAME>`: the source name in upper
  case with `-` as `_`, so source `my-remote` reads `SESSION_SOURCE_TOKEN_MY_REMOTE`. It is at
  least 32 characters with no whitespace; a key with any space, tab or newline counts as missing.
  No token goes in `config.yaml`.
- Each provider gets only its own token. Every request to a provider with `auth: token`
  follows a redirect only to a URL on the origin of its `baseUrl` and inside its path, taken as
  a directory (`baseUrl` `http://h/a` allows `/a/...`, not `/b/...` or `/`), and never into the
  deeper `baseUrl` of another configured source on that origin, at most 5 hops. The method rules
  are fetch's: a `303`, or a `301` or `302` on a `POST`, becomes a `GET` without the body and
  `Content-Type`; a `307` or `308` keeps the method and body. `Authorization`,
  `Idempotency-Key` and `x-board-version` go on every hop, and the last answer counts, so a send
  answered `303` to a receipt that answers `2xx` is delivered. A redirect outside that scope, one
  without `Location` or a sixth one fails the request, so the token never reaches another
  provider. A provider with `auth: none` sends no secret and follows redirects as before,
  anywhere fetch follows them. Spur requests are unchanged.
- Without the key, or with a key under 32 characters, the Board sends the provider nothing. The
  daemon still starts, the provider is blind with reason `config`, and its
  `source:sessions:<name>` item names the key. Other sources go on.
- A `401` or `403` on a poll makes the provider blind with reason `auth`; the Board reads it
  again after `sources.authRetryMs`. On a send the ring is retried (below).
- A poll reads the feed first, then the list, then the details, so a provider that refuses the
  token refuses it first on the feed request.
- On a poll, a `403` with `Retry-After` or `x-ratelimit-remaining: 0` is a rate limit, like a
  `429`, not a refused token: the provider does not go blind with reason `auth`. On a send every
  `403` with `auth: token` counts as a refused token.
- Sources on one origin need base paths that do not contain each other, such as `/a/` and
  `/b/`, not `/` and `/b/`: the redirect scope above refuses only the deeper base, and the lookup
  of a session asks only the source whose prefix owns its id. The Board does not check it.
- The Board reads the token at start. A new token needs a restart.
- The token never appears in the log, a delivery error, an operator item or a `board doctor` fix,
  also when the provider echoes it in an error.

## Board version

Every call the Board makes to a provider, with `auth: token` or `auth: none`, carries
`x-board-version: <version>`: polls, the identity lookup, sends and the `board doctor` probes.
Calls to Spur carry no such header. The other two headers are narrower: `Authorization` comes
only with `auth: token`, and `Idempotency-Key` only on sends.

- The value is the Board's release, the one `board --version` prints, as plain
  `MAJOR.MINOR.PATCH` such as `2.0.1`, so `npm install spur-board@<value>` installs the same
  release. Use it to keep the provider's Board client and skill at the release of the Board that
  calls it.
- The header is informational. Never refuse a request because of it, and ignore any other header
  you do not know.
- With `auth: token` it goes only where the token goes (Token, above). With `auth: none` it
  follows redirects as fetch does; it is no secret.

## Plain HTTP in a trusted network

`baseUrl` takes `https:` to any host, and `http:` only to a loopback host (`localhost`,
`127.0.0.0/8` or `[::1]`). Any other `http:` address is a config error.

`allowPlainHttp: true` lets one provider use `http:` to another host. It states that the network
between the two machines is trusted, as the integration listener's trusted bind does. It needs
`auth: token`; with `auth: none` it is a config error. `board doctor` warns about it in
`provider.plain_http`.

```yaml
adapters:
  sessionSources:
    - name: remote
      baseUrl: http://10.0.0.5:4410
      idPrefix: rem-
      allowPlainHttp: true
```

The Board has no proxy support. Do not start the daemon with the Node environment proxy on
(`NODE_USE_ENV_PROXY` or `--use-env-proxy`): Node then sends every request, also one to a
provider, through `HTTP_PROXY`, and the token with it.

## Values

- `id` and `project` use only letters, digits, `.`, `_` and `-`. A session with any other
  character makes the poll fail.
- `status` is one of `spawning`, `running`, `stopped`, `paused`, `errored`, `completed` or
  `killed`.
- `state` is one of `working`, `waiting`, `needs_input`, `stopped`, `error`, `killed`,
  `rate_limited` or `stale`.
- The Board keeps an unknown `status` or `state` as it is and logs one warning per value. An
  unknown `status` fails the identity lookup.
- Times are ISO 8601 in UTC, such as `2026-11-01T12:00:00.000Z`.

## GET sessions

Every poll lists the provider's live sessions. Ended sessions may be left out.

```http
GET /sessions

200 OK
x-spur-lifecycle-instance-id: remote-7
[
  {
    "id": "rem-1",
    "project": "app-remote",
    "branch": "app-12-login",
    "status": "running",
    "state": "waiting",
    "lastActivityAt": "2026-11-01T12:00:00.000Z",
    "slots": { "links": [{ "label": "board-worker", "url": "https://github.com/org/app/issues/12" }] }
  }
]
```

Optional fields and what the Board does with each:

| Field                                 | Use                                                                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `branch`                              | can link the session to a task (below); a non-empty string or `null`: an empty string fails the poll                      |
| `slots.links`                         | the `board-worker`, `board-other` and `pr` links (below); every link with a valid web URL is kept with the session        |
| `lastActivityAt`                      | shown as the session's last activity                                                                                      |
| `stopReason`                          | kept while `status` is `stopped`; `stale_timeout` lets a ring reach the stopped session                                   |
| `rateLimitResetAt`                    | kept while `state` is `rate_limited`                                                                                      |
| `queuedMessages.messages`             | the Board finds its own earlier rings still queued, and holds the next ring of the same series until they leave the queue |
| `x-spur-lifecycle-instance-id` header | a new value reads as a provider restart: health smoothing starts over and the Board logs a warning                        |

## GET sessions/&lt;id&gt;

The Board reads one session when it needs a linked session that the list left out, and for the
identity lookup below. It asks only the session's own provider.

```http
GET /sessions/rem-1

200 OK
{ "id": "rem-1", "project": "app-remote", "status": "completed", "state": "stopped" }
```

- The answer's `id` must equal the requested id.
- An unknown session answers `404` with `{"error": "Session not found: <id>"}`.

## GET sessions/transitions

The feed: the session's status and state changes since a cursor, oldest first.

```http
GET /sessions/transitions?limit=1000&kinds=status%2Cstate&since=feed-41

200 OK
{
  "entries": [
    {
      "cursor": "feed-42",
      "sessionId": "rem-1",
      "project": "app-remote",
      "at": "2026-11-01T12:00:05.000Z",
      "links": [{ "label": "board-worker", "url": "https://github.com/org/app/issues/12" }],
      "kind": "state",
      "from": "working",
      "to": "waiting"
    }
  ],
  "nextCursor": "feed-42",
  "hasMore": false
}
```

- The first poll sends no `since`. Later polls send back the stored `nextCursor` as it is.
- The cursor is an opaque, non-empty string. `nextCursor` is never empty, also with no entries.
- `since` is exclusive: an entry whose cursor equals `since`, or a cursor that comes twice in one
  poll, on one page or across its pages, fails the poll.
- Every entry has `links`, `[]` when the session has none.
- `entries` holds at most `limit` entries, each with a cursor of its own. `rateLimitResetAt` is
  optional on a `state` entry. With `hasMore: true` the Board reads the next page, up to four
  pages per poll; such a page must hold entries and a new `nextCursor`, or the poll fails.
- An expired cursor answers `410` with `{"latestCursor": "<cursor>"}`. The Board goes on from
  that cursor, and the changes in between are not in task history.
- A cursor of another feed answers `400` with exactly
  `{"error": "Invalid or foreign transitions cursor"}`. The Board then reads the feed again
  without `since`. It takes that body only on the first page of a poll that sent `since`; any
  other `400` fails the poll.
- A `400` or `410` answer has a JSON body; one that does not parse fails the poll.
- A provider with no history answers `{"entries": [], "nextCursor": "<cursor>", "hasMore": false}`.
  Sessions still work from the list, but task history then has no `session_state_changed`
  events for them, only `session_facts_changed` from the list.

## POST sessions/&lt;id&gt;/send

A ring: the Board sends one text to one session, to the provider stored with the session.

```http
POST /sessions/rem-1/send
Content-Type: application/json
Authorization: Bearer <token>
Idempotency-Key: <board id>:doorbell:17:rem-1:1
x-board-version: 2.0.1

{ "message": "Board: turn T3 is yours ..." }

200 OK
{ "id": "rem-1", "status": "running", "state": "working" }
```

How the Board reads the answer:

- Any `2xx` is delivered. The body is not read.
- `408`, `409`, `425`, `429`, any `5xx`, no answer within 8 s, or no connection: the ring is
  retried. Without an answer for 30 minutes the ring ends and counts as undelivered.
- `401` or `403` from a provider with `auth: token`, or no usable token on the Board: the ring
  is retried with no time limit while the token is refused, and the next ring of its series
  waits. Once the token works it is delivered. A move or archive of the task still ends it. With
  `auth: none`, a `401` or `403` is final like any other `4xx`.
- Any other `4xx` is final: the ring is not sent again and counts as undelivered.
- An error answer has the body `{"error": "<text>"}`; the Board keeps its first 200 characters
  as the delivery error.
- An unknown session answers `404` with an `error` that starts with `Session not found`.
- A ring to a session that has ended, answered with a retried status such as `409`, is retried
  until a poll stores the end, then dropped, or ends as undelivered after 30 minutes. A final
  `4xx` ends it at once as undelivered.
- For a worker's turn ring, sent through the task's worker link: the drop raises no operator
  item and the turn rings the task's next live worker, or waits for one; a final `4xx` raises
  an operator item, and when the task later has another live worker that is not busy, the series
  rings it from ring 1 and clears the item. A block addressed to a worker's Spur project stays
  exhausted after a final `4xx`, even when an idle replacement joins that project: the operator
  must use Retry on its operator item (`board item retry`). What follows for other rings, such as
  a removal notice: [doorbell guide](how-board-works-doorbells.md).
- A worker ring still picks a session that the list shows with `status: completed`: for it that
  session has not ended. A retried answer is retried for the full 30 minutes, then the ring ends
  as undelivered; a refused token (`401` or `403` with `auth: token`) restarts that window on
  each refusal, so the ring stays pending, and a send refusal does not make the provider blind.
  To end a session, leave it out of the list and answer its detail request
  (What ends a session, below). Other paths read `completed` as final: the Board refuses every
  command of the session's agent, local or remote, as an ended session, and a ring that picks
  any session of a project, such as the curator's, skips it. The
  [doorbell guide](how-board-works-doorbells.md)'s "completed or killed is not rung" assumes a
  list that leaves ended sessions out.

The Board holds a ring while the session's latest poll reads `state: working`, and sends it once
a poll shows another state. After a session stops working, a held ring leaves within about two
seconds of the next poll of its provider (`intervalMs`): the Board checks held rings and sends
once a second. It does not wait for health smoothing (`health.flipSmoothingMs`). Only the send
moves: a series still ends unanswered, ends at the deadline of a ring left in the session's
queue, or restarts on a new worker by the session's health, the state after smoothing.
While the provider is blind, the last state it reported holds nothing and the ring is sent. A
session that reports `status: stopped` with `stopReason: stale_timeout` is still rung, unless its
health, the state after smoothing, is `error`, and the send is expected to resume it.

A return to Dev rings its worker through the turn ring: the return's `code` block ring is held
while that ring waits for the same session, and while only a blind provider keeps that turn from
opening. Once anything else keeps the turn closed, the block rings when the worker's own session
source reads, and the turn rings too if it opens later
([doorbell guide](how-board-works-doorbells.md)).

The Board sends a provider session no skill-reload notices: the paths they name are on the Board
host.

### Idempotency key

Every send carries `Idempotency-Key`: an opaque key, unique per Board and message. Treat it as a
string: its shape may change. It is the same on every retry of the message, also after a Board
crash or restart, and differs for every new message, a restarted ring series included, and for
every Board, so two Boards ringing one provider never share a key. A provider enqueues a message once per session and key and
answers a repeated key with the same `2xx` without enqueueing it again. Spur sends carry no key.

The ring marker `(N<notification>-<ring>)` in the text is not such a key: a restarted series
counts its rings from 1 again.

The marker is the end of the text. The Board finds its rings in `queuedMessages.messages` by that
end alone, so a provider keeps the end of each queued text as sent; trimming whitespace changes
nothing.

## GET info

`board doctor` reads it and checks only `contract`; `version` is informational and not checked.
The daemon never reads it at run time.

```http
GET /info
Authorization: Bearer <token>
x-board-version: 2.0.1

200 OK
{ "version": "2.4.0", "contract": "session-provider/0" }
```

- `contract` is `session-provider/0`, the contract on this page. `provider.contract` warns and
  names a provider that answers another value, quoting it, or none.
- `board doctor` also checks that each provider answers (`provider.api`), takes its token
  (`provider.token`), and answers a send to `<idPrefix>spur-board-doctor-probe`, a session that
  never exists, with `404` and an `error` that starts with `Session not found`
  (`provider.send`). Each check warns, without blocking, and names the failing providers; see
  [troubleshooting](../TROUBLESHOOTING.md#doctor-checks).

## Linking a session to a task

- A `board-worker` link to a ticket URL (`https://github.com/<owner>/<repo>/issues/<n>`, or a
  Jira `/browse/<KEY>-<n>`) makes the session the task's worker. The task can then move to Dev
  and its Dev turn rings that session.
- A `board-other` link ties the session to the task without the worker role.
- The next two rules apply only to a session whose project is listed in that board project's
  `spurProjects` with `role: worker`.
- Without either label, a `pr` link to a GitHub pull request of a task links the session to that
  task. On the pull request's head branch it becomes the worker when the task has no worker,
  otherwise other; off that branch it is always other.
- Otherwise a `branch` that holds the task key, or is the head branch of the task's pull
  request, links the session when exactly one task matches: as the worker when the task has no
  worker, otherwise as other.
- A session of an `orchestrator` project links as other, never as the worker.
- "When the task has no worker" counts the link of a worker that has ended too, so a new session
  that links by its branch or pull request while that link stands links as other, and a link
  keeps its first role: a later `board-worker` label, `board unlink` of the ended worker or
  `board link` of the new session does not make it the worker. To get a new worker, give the new
  session its `board-worker` link before it first links. Removing the ended worker's link with
  `board unlink <task> --session <id> --reason <value> --key <key>` before then only lets the
  [session link rules](configuration.md#session-links) pick the worker again, when they match.
- The full rules, roles and order: [session links](configuration.md#session-links).

## Identity

A session's agent calls the Board with the header `x-board-session: <id>`. The `board` CLI and
`board mcp` send it only from the `SPUR_SESSION` environment variable; without it they send
`BOARD_TOKEN` or a token file instead. A provider therefore starts each session with
`SPUR_SESSION=<id>`, as Spur does, so its agents act as that session. For an id the Board
has not stored yet, it asks `GET sessions/<id>` at the provider whose prefix the id has, else at
Spur. The command is accepted when that answer is live, not `completed` or `killed`, and its
project is listed in the config and takes its sessions from that provider. The actor is `agent:<project>/<id>`.

An agent on another machine cannot send `x-board-session` to the Board: it sends its session's
remote agent credential as `BOARD_TOKEN` instead ([below](#agents-on-another-machine)).

## Agents on another machine

An agent whose session runs on another machine than the Board cannot reach the agent API, which
listens on `127.0.0.1` only. With `remoteAgents.port` set, the Board opens a second listener for
such agents. It takes one credential per session and nothing else, and runs every operation as
`agent:<project>/<id>`, with the grants and the journal actor that `x-board-session` would give
the same session locally. Spur sessions are not served: Spur has no agent secret.

```yaml
remoteAgents:
  port: 4778
  bind: 127.0.0.1
```

- The provider holds the secret `SESSION_SOURCE_AGENT_SECRET_<NAME>` in the Board's
  `secrets.env` and in its own store, named as the token: source `my-remote` reads
  `SESSION_SOURCE_AGENT_SECRET_MY_REMOTE`. It is at least 32 characters with no whitespace and
  differs from `SESSION_SOURCE_TOKEN_<NAME>`. Without a usable one the source has no remote
  agents: its credentials get the one `403 forbidden` answer below. A missing key is not logged.
  With `remoteAgents.port` set, a key that is set but unusable makes the daemon log
  `remote agent secret unusable` at start with the key and the reason, never the value. The
  Board reads it at start; a new secret needs a restart.
- The credential of session `<id>` is `sbra_<id>.<mac>`. `<id>` is the whole session id,
  `idPrefix` included. `<mac>` is HMAC-SHA256 with the UTF-8 bytes of the secret as the key and
  the UTF-8 bytes of `<id>` as the message, with no prefix, `sbra_` or newline, encoded as
  base64url without padding: 43 characters of `A-Z`, `a-z`, `0-9`, `-` and `_`. The Board splits
  the credential at its last `.`, so an id may hold dots.
- Check an implementation against this vector. With the secret
  `test-vector-agent-secret-32-chars-min` and the id `prov-7.worker`:

  ```sh
  printf '%s' 'prov-7.worker' \
    | openssl dgst -sha256 -hmac 'test-vector-agent-secret-32-chars-min' -binary \
    | base64 | tr '+/' '-_' | tr -d '='
  ```

  prints `mrrC0WI0bBf7hC5sKMTDVhIHYlvfbrCm6EmiKqVznPA`, so the credential of that session is
  `sbra_prov-7.worker.mrrC0WI0bBf7hC5sKMTDVhIHYlvfbrCm6EmiKqVznPA`. The same value with `=`
  appended is refused.

- The credential lives only in the worker's environment, never in a file the agent can share.
  It stays valid for the session's whole life, so the provider stops the agent's process before
  it reports the session `completed` or `killed`.
- The worker's environment is `BOARD_DAEMON_URL=http://127.0.0.1:<remoteAgents.port>` (the
  worker's end of the tunnel) and `BOARD_TOKEN=sbra_<id>.<mac>`, with no `SPUR_SESSION`, which
  would outrank the token. The worker needs no `config.yaml` and no token file; a config
  directory that cannot be written is fine. `board mcp` with such a token runs as an agent:
  writes need `idempotencyKey`. `board` and `board mcp` refuse a plain `http:` address that is
  not loopback, so reach the listener through a tunnel or over `https:`.
- To give the agent the client and its skills, run
  `npx -y spur-board@<version> skills install` on the agent's machine, Linux or macOS, with the
  Board's release from `x-board-version` as `<version>`. It needs Node 24.12+ (24.x) or 26.x and
  npm, and no `flock`, systemd or `config.yaml`. Without `config.yaml` it sends no skill reload
  request; with `BOARD_DAEMON_URL` set it prints one line on stderr saying the sessions were not
  asked. To tell a running agent what changed, read the install stamp of each copy: the files
  whose `changedAt` equals its `installedAt` changed in that install, every file on a first
  install; `changedIn` names the release that last changed each file, except after a stamp
  written before 0.116.1 ([`sessions.stale`](../TROUBLESHOOTING.md#sessionsstale)).
- Run `board version --json` in the worker's environment before the agents start work and
  after either side updates. It needs the credential, prints none and needs no `config.yaml`.
  Exit 0 with `match: true` means the catalogs match, so commands work; when `sameRelease` is
  `false`, a `notice:` line on stderr names the side in `update` to update, so the skill text
  matches the Board's release ([Board version](#board-version)). Exit 3 with the result on
  stdout means the catalogs differ: update the side in `update`, as the `warning:` line on
  stderr says. Exit 3 with an error on stderr and nothing on stdout means the listener could
  not be reached.
- Run `board doctor` in the worker's environment to check the setup without `config.yaml`: it
  runs only the client checks, that the listener answers, that the catalogs match and that the
  credential is accepted ([`identity`](../TROUBLESHOOTING.md#identity)). It needs the
  credential and prints none; exit 0 means every check passed, exit 1 names the failed check
  and its fix.
- The provider publishes the `board-worker` and `pr` links of the session itself, through its
  session list, as for any session it runs ([linking](#linking-a-session-to-a-task)).
- The listener checks `Host` as the integration listener does: it must be the bind address, or a
  `remoteAgents.hosts` name, with the bound port. A forward that changes the port never matches,
  so keep the port the same at both ends (`ssh -L 4778:127.0.0.1:4778`). Any `Origin` is refused.
- It serves `GET /v1/schema` and `POST /v1/ops/<id>`, nothing else: no doctor, health, token,
  skill reload or event stream route, so a remote agent gets no skill reload notice. It refuses
  `x-board-session`, an operator token and an integration token. The credential works on this
  listener only.
- A credential that is malformed, padded, of an id no source with a usable secret owns, has a
  wrong mac, or names an id that was never stored and the provider answers `404` gets one
  `403 forbidden` answer. A session that has ended, is stored under another source or whose
  project no longer takes sessions from this provider is refused too. For a stored session the
  last complete list left out, the Board asks `GET sessions/<id>`: a `404` ends it as vanished, a
  failure still lets it act. For an id never stored, a failed lookup is `503 identity_unavailable`.
- Limits, per session: `remoteAgents.limits.sessionRequestsPerMinute` (120) and
  `sessionConcurrent` (4); past either, `429 rate_limited` with `Retry-After` and
  `Connection: close`. They are taken once the mac proves the session, before any lookup at the
  provider. Refused credentials count per client address
  (`addressRefusalsPerMinute`, 60); an accepted one never does, so agents behind one tunnel do
  not lock each other out. `connections` (64, up to 1024) caps the open connections of all
  sessions together; past it a raw `429` with `Retry-After: 1`. A connection still sending its
  headers is closed after `headersTimeoutMs`, an idle one after 5 s, and the CLI and `board mcp`
  open one connection per call.
- `requestTimeoutMs` bounds only how long a request takes to arrive. A started operation is never
  cut by a timer or a limit, and the daemon's shutdown waits for it. A request whose body is
  still arriving when shutdown starts gets `503 stopping` before its operation runs, so it can be
  sent again.
- `board doctor` warns, without blocking, when `remoteAgents.bind` is not loopback
  ([troubleshooting](../TROUBLESHOOTING.md#remoteagentsbind)).

## What ends a session

- A detail answer with `status: completed` or `killed`.
- A `404` for a linked live session that the list left out: the Board ends it at once as
  vanished. A provider that still owns a session but cannot read it answers `5xx`, never `404`.
- A session that a complete list leaves out is marked absent; a linked one is then read by its
  id on the next poll.
- Moving a project to another source: at the next start its live sessions from the old source
  end as vanished, and a command from one of them is refused.
- Removing a provider from the config: at the next start its live sessions end as vanished and
  its source row is removed, so no item names it.

- A `404` from `GET sessions/<id>` when a remote agent of a stored session the last complete
  list left out calls the Board: it ends as vanished, unless it was listed again meanwhile.
- The Board sends the provider no acknowledgement that it stored an end.

Only a session's own provider ends it. A failed or expired poll of one provider moves no other
source's cursor. A session stored under a source that is still configured stays that source's:
a report of the same id from another source is dropped and logged once per source and id as
`session report dropped: another session source owns it`, so a Spur session ended when its
project moved to a provider is never reopened by that provider. A session stored under a source
that is no longer configured is taken over by the source that lists it, as
[renaming a source](#renaming-a-source) needs.

## Health

A blind or stale provider raises one `source:sessions:<name>` operator item naming it. Its stale
window uses its own `intervalMs`. Each check asks only the sources that matter for what it
checks:

| The check is about                                                                                               | Sources it asks                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One session: its health, a stuck turn, a turn stall, a ring held for a busy or queued recipient, a turn reminder | That session's source                                                                                                                                                                     |
| A recipient by role: the curator, a column orchestrator, the `no-session:` item, the reviews wait                | The source of that Spur project                                                                                                                                                           |
| A task's worker: work started, a worker turn, done by absence, the wrap-up close with no recipient               | The sources of the project's worker projects and of every session linked to the task                                                                                                      |
| A project as a whole: the out-of-filter archive, the task change time, the pass after a source recovers          | The sources of every Spur project the board project lists, and Spur when its workers or its reviews flow fall back to it; the archive also asks the sources of the task's linked sessions |

A Spur project no entry lists, and the operator, take their sessions from Spur. The alert for a
cancelled review turn asks the source of the session that held it. A check is held
while any source it asks is blind; a provider no Spur project uses holds nothing. So a blind
provider holds only the projects, sessions and tasks that use it, and a blind Spur leaves a
provider's project going. A task held by its workers' provider shows the `spur_blind` hold and
waits for `session provider <name> to be readable`; one held by Spur waits for
`Spur to be readable`; a finished task whose workers wait for fresh polls of several sources
names each of them, for example `Spur and session provider <name> to be readable`.
Health, stuck-turn, turn-stall and ended-worker items keep the source of
their session. A blind source never ends a session or closes a turn.

The turn-stall observation and the host-load episode are kept per source: Spur's under the keys
`turn_stall_observation` and `host_load_episode` as before, a provider's under the same key with
`:sessions:<name>` appended. A host-load episode counts the error sessions of one source. The
state of a provider session's latest poll is kept under `session_reported_state:<session>`, apart
from its health, and only the hold of a ring's send reads it; Spur sessions have none.

A provider never delays the first-poll readiness that `board update` waits for. `board status`
lists it in `sources[]`; the `spur` service row and `spurUnavailable` stay about Spur. The web
always shows a status bar button and a services box for it ([status bar](web-ui-status.md)), and
never links its sessions to the Spur UI.

## One project with workers from two sources

One board project can take workers from Spur and from a provider at once:

```yaml
adapters:
  sessionSources:
    - name: remote
      baseUrl: http://127.0.0.1:4410
      idPrefix: rem-
projects:
  - id: app
    dispatcher:
      mode: on
    spurProjects:
      - name: app-worker
        role: worker
      - name: app-remote
        role: worker
        sessionSource: remote
      - name: app-curator
        role: curator
```

The turns and rings below need `dispatcher.mode: on`. In the default `shadow` mode the Board
only records where each task would go and opens no turn, doorbell or block.

- Each task's worker is linked by the [link rules](#linking-a-session-to-a-task), whatever its
  source, and is rung at its own session's source only. A worker's question goes to the Spur
  curator when no column orchestrator takes it, from workers of both sources alike, and the
  curator's answer rings the asker at the asker's source.
- A Spur project name has one source on the whole board: every entry of that name sets the same
  `sessionSource` or leaves it out.
- The Board starts no session in either source.
- While either source is blind, a To Do task whose only sign of started work is its linked
  worker session stays in To Do, and no task of the project moves to Done by absence, whichever
  source its worker comes from. The task shows the `spur_blind` hold, and such a To Do task waits
  for `session provider <name> to be readable` or `Spur to be readable`, naming the blind source.
  A linked open PR counts as started work by itself, so this hold does not keep its task in To
  Do.
- A turn already open goes on: its worker can submit, the next column's turn opens, and a
  question to a readable recipient is rung.
- When the source reads again, the Dev turn of each task that waited for its work to start opens
  and its worker gets one first ring. The usual ring retries still apply: a turn left
  unacknowledged rings again after `doorbells.firstRetryMs`.
- To keep a blind source to its own tasks, give each source its own board project: a blind
  source then holds only the project that uses it.

## Renaming a source

Rename a source only while it has no live session. Links to a session keep the old source name
until the renamed source lists the session again. At the next start the Board ends the live
sessions of the old name as vanished, and a command from one of them is refused; when the
renamed source lists them, they are live again under the new name. Until then the Done gate and
the out-of-filter archive of a task linked to such a session do not wait for it.

## Updating to this release

A release before this one sends no token and refuses `auth` and `allowPlainHttp` in
`config.yaml`. With `adapters.sessionSources`, update in this order:

1. Add `SESSION_SOURCE_TOKEN_<NAME>` to `secrets.env` for each source that keeps `auth: token`,
   the default. Do it at any time: the older release keeps unknown `secrets.env` keys and never
   uses them.
2. Run `board doctor` and fix every blocking failure. Once step 3 is done, the older CLI's
   doctor before the update reports only the `config` error, so a check that already blocks
   would count as newly blocking after the update and roll it back.
3. Only if a source needs `auth: none`, or `allowPlainHttp: true` for an `http:` address on a
   host that is not loopback: add those keys to `config.yaml` just before the update. Do not
   restart the Board between this step and the next: the running older daemon would refuse the
   config and stay down.
4. Run the update with the daemon address given, so the older CLI does not read `config.yaml`
   to find it: `BOARD_DAEMON_URL=http://127.0.0.1:<http.port> board update`. Without it the
   older CLI refuses the config before the update starts.

A source on `https:` or loopback `http:` that keeps the token needs only step 1.

## Rolling back

An older release does not know these keys. Before `board rollback`:

1. Remove `remoteAgents` from the config first: a release before the remote agents listener
   refuses the section. Then remove `adapters.sessionSources` and every `sessionSource`.
2. Restart the Board on this release, so the removed providers are retired and their sessions
   ended.
3. Run `board rollback`.

A release before the one that added provider tokens does not know `auth` or `allowPlainHttp`
either, and refuses a config that sets them. If `board update` rolls back, automatically after
a failed update or by `board rollback`, remove both keys from every `adapters.sessionSources`
entry before the restored release restarts; until then it does not start. A provider reached over
`http:` on a host that is not loopback then works on the older release again, without a token.
The older release sends no token, so first also turn off token enforcement at the provider for
this Board, or keep an endpoint there that accepts its calls without one; otherwise the provider
still refuses its polls and rings.

Removing `allowPlainHttp` from such a source also makes the config invalid for the CLI of this
release, which `board rollback` runs, and that CLI reads `config.yaml` to find the daemon
address. After the edit, give the address explicitly:
`BOARD_DAEMON_URL=http://127.0.0.1:<http.port> board rollback`. The restored release reads the
edited config without the key.

The provider's turn-stall and host-load rows (keys ending in `:sessions:<name>`) stay in the
database; an older release never reads them. Spur's rows keep their keys and shape.
