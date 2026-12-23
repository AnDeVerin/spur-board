# Integration access

An external service, such as one that watches review results, can read the Board with an
integration token. The token is read-only, is limited to the projects it lists and works only on
its own listener. It never acts as the operator.

## Before you start

By default the listener is on `127.0.0.1`, for an integration process on the Board host. It can
also bind an address of a trusted private network, such as a tailnet, for an integration on another
machine of that network: see [Another machine on a trusted network](#another-machine-on-a-trusted-network).
The agent API and the web console stay on `127.0.0.1` either way.

- The process must not be able to reach the web console without authentication. The optional web
  listener has no login of its own, and any process on the host that can connect to `web.port`
  acts as the operator for every project. Leave web off, or keep the process from connecting to
  `web.port`.
- Run the process under another OS user than the Board. A process of the Board's own user can read
  the operator's token files and the database, and needs no integration token.
- Approving a token needs Slack.

See [SECURITY.md](../SECURITY.md#trust-model) for the limits.

## Turn the listener on

The listener is off until `integrations.port` is set in `config.yaml`:

```yaml
integrations:
  port: 7788
```

A port other than 0 must differ from `http.port` and `web.port` and lie outside an
explicit `stand.portRange`. Port 0 takes a free port. Restart the daemon with `board service restart`.

Choose a port outside the range of the QA stands, 4780 to 4799 unless `stand.portRange` sets another:
a stand started while the Board is down could take the port. Do not use port 80: the listener wants
the port in the `Host` header, and HTTP clients leave out the default one.

The service log then has an `integrations listening` line with the address and port. When the
address is missing or the port is taken it has `integrations listener failed` instead, and the rest
of the Board keeps running. The daemon tries the same address again every 10 seconds and logs again
only when the cause changes, so a network interface that comes up after the Board is served once it
is there. It never falls back to another address.

`board doctor`, `--offline` included, has an `integrations.bind` check. It warns when the listener
binds every address (`0.0.0.0` or `::`) or a public one, and when it binds an address that is
not loopback while the web console has a public origin that is not loopback.

## Another machine on a trusted network

Set `integrations.bind` to the Board host's address on that network, such as its tailnet address,
and restart the daemon:

```yaml
integrations:
  port: 7788
  bind: 100.101.102.103
  hosts:
    - board.example-tailnet.ts.net
```

- `bind` is an IP address, never a host name. An IPv6 address is written without brackets, such as
  `fd7a:115c:a1e0::1`.
- The `Host` of a request must be the bind address with the port, such as `100.101.102.103:7788`,
  or `[fd7a:115c:a1e0::1]:7788` for IPv6. To call the listener by a name, list that name under
  `hosts`; the port is added to it. A name is matched without regard to case, but an address must be
  written as the Board prints it: `127.2` or a leading zero is refused.
- The listener serves plain HTTP. Anyone who can read the traffic on that network can read the
  secret and the answers, so bind only an address of a network you trust, such as an encrypted
  tailnet or a private LAN. A TLS proxy in front of the listener is possible but not covered here.
- Copy the secret from the `--into` folder to a file on the other machine that only the
  integration's OS user can read.
- The network decides who can connect. The token still decides who is served and which projects it
  reads, and the [limits](#limits) cap what one client can take.
- Keep the web console off that network. It has no login, and a client that reaches it acts as the
  operator. It stays on `127.0.0.1`, but a proxy that publishes it on that network makes it
  reachable there, and `board doctor` warns about that setup.

## Issue a token

On the Board host, choose an existing folder and request a token for one or more projects of
`config.yaml`:

```sh
board token create --integration --name review-watch --projects web,api \
  --into ./review-watch --expires 2027-01-31T18:00:00Z
```

- `--into` is required. The secret goes to `<folder>/.spur-board/integration-token`, mode `0600`.
  An operator token in the same folder is not touched. The `board` CLI never uses the integration
  file.
- `--projects` takes project ids separated by commas.
- `--expires` is optional; without it the token has no expiry. It takes an ISO 8601 time with an
  offset.
- `--name` must be new among operator and integration tokens.
- A request whose approval text does not fit in one message is refused, so everything you approve
  stands next to the button. List fewer projects per token or use a shorter folder path.

The command prints the request: its `name`, `status: pending`, `expiresAt` and `requestHash`. Here
`expiresAt` is the end of the approval window, not the time you gave to `--expires`.

A person approves the request in Slack within 15 minutes, or before the `--expires` time when that
comes first. The message says that it is a read-only integration token and names its projects.
Approve it only when its request hash equals the printed `requestHash`. The token does not work
before that.

Carry the secret to the integration yourself, for example by copying the file to a place only the
integration's OS user can read. The Board stores only a hash and never sends the secret anywhere.

## Scope

The project list is fixed when the token is approved. For another list, issue another token.

A listed project that leaves `config.yaml` is ignored: its tasks answer as if they did not exist,
and the other projects stay readable. A token whose projects have all left gets `not_found` for
every read.

A repository or Spur project that two Board projects share does not widen the scope: tasks, links,
history and task keys of a project outside the list stay out of the answers, apart from the free
text named [below](#what-the-answers-leave-out).

When two projects of one token track the same issue, each has a task with the same key. `status.get`
lists both, but `task.get` and `task.history` answer with only one of them. Issue one token per
project to read each.

The Board keeps one copy of a pull request that two projects share, with the reviews by the reviewer
of the project that polled it last. While that was another project than the task's, `task.get` leaves
out `ownReviews`, `missingRounds`, `unreported`, `boardOnly` and `postedAt`. The `url` of a report is
null when its `reviewId` is not a number, and `why.waitsFor` falls back to general wording, such as
the merge or close of the pull request. In `status.get` the `verdict` and `headMoved` of a `review`
come from the round reports alone, `boardOnly` is false, and `due` and `waitsSince` are null unless
the operator asked for the round. The full answer returns with the next poll of the task's own
project.

The Board sets the column of a task and journals its moves when it polls, so on a shared pull request
they can still reflect the reviews of the other project.

## Expiry and revocation

Two times apply to a token:

| Time            | Set by                | Effect                                                  |
| --------------- | --------------------- | ------------------------------------------------------- |
| Approval window | the Board, 15 minutes | an unapproved request lapses and its name is free again |
| `--expires`     | you, optional         | an approved token stops working at that time            |

`board token list` shows both kinds of token. An integration token has `kind: integration`, its
`projects`, its `validUntil` when it has an expiry, and `lastUsedAt`, written at most once in 5
minutes. Doctor's `operator.tokens` check also warns about an integration token nothing uses.

Revoke a token with `board token revoke <name>`, or with the Revoke button on its Slack
card or in the `/board tokens` list. The daemon reads the token on every call, so an expired or
revoked token is refused on the next request. The name of a token that was once approved stays
taken.

When an update changed the database schema, as the one that adds this listener does,
`board rollback` restores the database backup made before the update. Tokens issued after that
update are then gone and their secrets stop working. Issue them again after the next update. A token
approved before the update and revoked after it works again, so revoke it once more. Before a
rollback to a version without this listener, remove `integrations` from `config.yaml`: that
version refuses a key it does not know, and a rollback does not change the file. For the same
reason, remove `integrations.bind`, `hosts` and `limits` before a rollback to a version without
them.

## Requests

The listener serves `POST /v1/ops/<operation>` for three operations: `status.get`, `task.get` and
`task.history`.

- Send the token as `Authorization: Bearer <secret>`. An operator token does not work here, and an
  `x-board-session` header has no effect. An integration token does not work on the agent API.
- Call the bind address, `127.0.0.1` by default, not `localhost`: `Host` must be exactly
  `<bind>:<port>` or `<name>:<port>` for a name under `hosts`. It is compared as written, so a
  `Host` with a path, user, other spelling of the address or no port is refused.
- A request with an `Origin` header is refused, and so is a body that is not `application/json`.
- The body is `{"input": {...}}`. An input field that is not listed below is refused.

A success answers `{"ok": true, "requestId": "...", "value": {...}}`; the fields below are those of
`value`. The examples read the secret from a file and give the header to `curl` on stdin, so the
secret is not in the command line or the shell history.

### status.get

Lists the tasks of the token's projects.

```sh
printf 'Authorization: Bearer %s\n' "$(cat integration-token)" |
  curl -sS -H @- -H 'Content-Type: application/json' \
    --data '{"input":{"project":"web","detail":true}}' \
    http://127.0.0.1:7788/v1/ops/status.get
```

Input: `project`, optional, limits the tasks to one project; without it the answer has every project
of the token. `detail`, optional, adds the fields marked below.

| Field                 | Content                                                                                                                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tasks[]`             | `key`, `project`, `column`                                                                                                                                                                      |
| `tasks[].turn`        | `id`, `column` and `head` of the open turn, or null                                                                                                                                             |
| `tasks[].prSummary`   | for each linked pull request: `repo`, `number`, `checks`, `mergeable`, `threads`, `reviewsOnHead`, `draft`, `factAt`, `unconfirmed` and, with an approval, `approvals`; null when none was read |
| `tasks[].links.prs[]` | `repo`, `number`, `url`                                                                                                                                                                         |
| `tasks[].prs[]`       | with `detail`: the pull request facts, see below                                                                                                                                                |
| `tasks[].review`      | with `detail`, on a reviews task: `owner`, `enteredAt`, `round`, `due`, `waitsSince`, `headMoved`, `verdict`, `requestedAt`, `reviewer`, `roundRefusals`                                        |
| `sources[]`           | the tracker and GitHub sources of every project of the token, whatever `project` says: `source`, `project`, `observedAt`, `lastCompleteAt`, `stale`, `warmingUp`                                |
| `daemon.version`      | the version of the running daemon                                                                                                                                                               |

Pull request facts are `repo`, `number`, `url`, `title`, `author`, `headSha`, `headBranch`, `state`,
`draft`, `mergeable`, `mergeState`, `requiredChecks`, `checks`, `reviews`, `reviewThreads`,
`reviewRequests`, `updatedAt`, `mergedAt`, `closedAt`, `feedback` and `feedbackComplete`. `feedback`
lists comments and reviews without their text. It reaches back to the last comment that a turn or
submission of a task linked to the pull request already covered, so older comments can be missing
while `feedbackComplete` is true. Both fields are left out when a task of another project is or was
linked to the pull request.

`factAt` is when the Board last read the pull request, for whichever project it polled.

`unconfirmed` is true when the Board cannot vouch that the summary is current: `factAt` is too old, or
the GitHub source of the task's own project for that repository is blind or was never read. It is
always true for a pull request linked by hand from a repository that project does not list. The
sources of other projects do not count.

### task.get

Reads one task.

```sh
printf 'Authorization: Bearer %s\n' "$(cat integration-token)" |
  curl -sS -H @- -H 'Content-Type: application/json' \
    --data '{"input":{"task":"example-org/example-repo#42","why":true,"detail":true,"includePrFacts":true}}' \
    http://127.0.0.1:7788/v1/ops/task.get
```

Input: `task`, the task key; `why`, `detail` and `includePrFacts`, all optional, add the fields
marked below.

| Field             | Content                                                                                                                                                                             |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task`            | `key`, `project`, `column`                                                                                                                                                          |
| `submission`      | the latest submission: `column`, `sha`, `at`, `basis`, `from`, `testedOrigin`, `pending`, `voided`; null when none                                                                  |
| `links[]`         | the linked pull requests: `ref` and, when known, `state` and `approvals`                                                                                                            |
| `prFacts[]`       | with `includePrFacts`, for each linked pull request: `repo`, `number`, `facts` and `summary`, see below                                                                             |
| `turn`            | the open turn: `id`, `column`, `addressee`, `at`, `takenAt`, `closedAt`, `outcome`, `head`; null when none is open                                                                  |
| `turns[]`         | with `detail`: the last 5 closed turns, newest first, with the same fields                                                                                                          |
| `rounds[]`        | on a reviews task: `number`, `turn`, `head`, `startedBy`, `startedAt`, `endedAt`, `outcome`, `report` and, while a posted review is not reported, `unreported`                      |
| `rounds[].report` | `verdict`, `sha`, `p1`, `p2`, `p3`, `note`, `reviewId`, `url`, `late`, `at` and, when they apply, `text`, `boardOnly` and `postedAt`; null when no report was sent                  |
| `ownReviews[]`    | on a reviews task, the operator's own reviews: `state`, `head`, `at`, `url`                                                                                                         |
| `missingRounds[]` | on a reviews task, the numbers of rounds whose review GitHub does not show                                                                                                          |
| `why`             | with `why`: `waitsFor`, `column`, `dispatcher`, `holds`, `gates`, `checksWaivedBy`, `moves` and, when they apply, `pendingSubmit`, `submittedWithoutCommit`, `alsoOn` and `waiting` |

In `prFacts[]`, `facts` has the pull request facts that `status.get` lists and `summary` the fields of
its `prSummary`. Both are null until the Board has read the pull request.

### task.history

Lists what happened to one task, oldest first.

```sh
printf 'Authorization: Bearer %s\n' "$(cat integration-token)" |
  curl -sS -H @- -H 'Content-Type: application/json' \
    --data '{"input":{"task":"example-org/example-repo#42"}}' \
    http://127.0.0.1:7788/v1/ops/task.history
```

Input: `task`, the task key.

| Field      | Content                               |
| ---------- | ------------------------------------- |
| `task`     | `key`, `project`, `column`            |
| `events[]` | `at`, `kind` and a one-line `summary` |

Only these kinds are listed: `checks_changed`, `head_moved`, `mergeable_changed`,
`pr_state_changed`, `review_submitted`, `review_requested`, `review_reported`,
`review_round_requested`, `external_round`, `task_moved`, `turn_opened`, `turn_taken` and
`turn_closed`. The events of a pull request that is not linked to the task now are left out, those
from before it was unlinked included; a `task_moved` stays but does not name that pull request. The
same holds for the `why` moves of `task.get`.

A `checks_changed` line names cancelled checks apart from the failed ones, such as
`Checks on o/r#7: 1 failed: unit; 1 cancelled: lint`. It does not say whether a gate counts them as
failed or still waits for a new run; `why.gates` of `task.get` has the task's own gates.

A `review_submitted` line never says that a review is the operator's own; `ownReviews` of `task.get`
lists those.

## What the answers leave out

Answers have no session ids, no ticket link, no comments, blocks or block ids, no host, service or
Spur data and no unlinked pull requests. The reasons people and agents give for a turn, wait, hold,
move or submission are left out too, and `why.waitsFor` names no session provider: a task waiting
for one reads `a session provider to be readable`.

Some free text can still appear, and it can name anything its author wrote:

- the `note` of a review report, in `rounds[].report` and in the `review_reported` summary;
- the `title` and `headBranch` of a pull request linked to a task in scope.

## Limits

The listener caps what each connection, token and address can take. The defaults fit an integration
that polls a few times a minute; set others under `integrations.limits` in `config.yaml`:

| Key                            | Default | Effect                                                                                               |
| ------------------------------ | ------- | ---------------------------------------------------------------------------------------------------- |
| `connections`                  | 16      | open connections at once; the next gets 429 `rate_limited` and is closed                             |
| `headersTimeoutMs`             | 10000   | time to send the request headers, at most `requestTimeoutMs`; then a raw 408 and the connection ends |
| `requestTimeoutMs`             | 30000   | time to send the whole request (else a raw 408) and for the operation to answer (else 500)           |
| `bodyBytes`                    | 16384   | largest request body; a larger one gets 400 `usage`                                                  |
| `integrationRequestsPerMinute` | 60      | requests of one token per minute, refilled evenly; the next gets 429 `rate_limited`                  |
| `integrationConcurrent`        | 2       | requests of one token answered at once; the next gets 429 `rate_limited`                             |
| `sourceRequestsPerMinute`      | 60      | refused bearers from one address per minute; past that the refusal is 429 `rate_limited`             |

A request with an accepted token never counts against its address, so a client that sent wrong
secrets can still be served with the right one. The address limit caps refusals only: a 32-byte
secret, not this limit, is what keeps a secret from being guessed. An idle connection is closed
after 5 seconds between requests, so idle clients do not hold the connections.

A 429 answer has a `Retry-After` header in whole seconds, and the listener closes the connection
after it, so a client held at a limit does not hold one of the `connections`. Wait at least that long, then send the
same request again.

## Errors

An error is a problem body with `status`, `code`, `requestId` and `hint`; [errors](errors.md) has
every code.

| Answer                                                        | When                                                                                                                                                                                                                        |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 403 `forbidden`, `An accepted integration token is required.` | the token is missing, malformed, unknown, pending, expired or revoked; the answer never says which                                                                                                                          |
| 403 `forbidden`, another hint                                 | wrong `Host`, an `Origin` header or a body that is not JSON; the hint names the cause                                                                                                                                       |
| 404 `not_found`, `This route is not available.`               | anything the listener does not serve: a write, another operation, an unknown operation or another path, with or without a valid token                                                                                       |
| 404 `not_found`, `Check the target ID.`                       | the task or project does not exist or is outside the scope of the token; both answer the same                                                                                                                               |
| 400 `wrong_id_kind`                                           | `task` is another kind of id, such as `B12` or `T4`                                                                                                                                                                         |
| 400 `usage`                                                   | the body or an input field is wrong                                                                                                                                                                                         |
| 503 `starting` or `stopping`                                  | the daemon is not ready; retry later                                                                                                                                                                                        |
| 429 `rate_limited`, with `Retry-After`                        | the token is over its requests per minute or its concurrent requests, the address sent too many refused bearers, or the listener has `limits.connections` open connections; wait at least `Retry-After` seconds, then retry |
| 400 `usage`, `Send a smaller JSON body.`                      | the body is larger than `limits.bodyBytes`                                                                                                                                                                                  |
| 408, not a problem body                                       | the headers or the body did not arrive within `headersTimeoutMs` or `requestTimeoutMs`; the connection is closed; send the request again at once                                                                            |
| 500 `unexpected`                                              | the operation did not answer within `requestTimeoutMs`, or another fault of the Board; retry after a short delay, and the service log has `integration request failed`                                                      |
| connection closed with no answer                              | more than 64 connections past `limits.connections` within a second; retry after 1 second                                                                                                                                    |

`refresh` in `task.get` is refused, `true` or `false`, with 400 `usage` and this hint:

```text
Remove refresh: this listener serves stored facts and never reads GitHub.
```

The answer is the same for a task in scope, a task outside it and a key that does not exist, so it
says nothing about the task.

A refused request writes nothing to the journal. The service log has one `integration request` line
for each request, with the request id, method, path and status, and the token's name once the token
is accepted. It never has the secret or the query string.

A 408 and the 429 of a connection past `limits.connections` never reach the request handling, so
they have no `integration request` line. A 408 is not logged at all. Connections refused over the
cap log `integrations connection limit reached` at warn level with `limit` and `refused`, the
number refused since the last such line: once for the first, then at most once a minute while
refusals go on.

## Event stream (later release)

A later release adds an event stream to this listener
([issue 1103](https://github.com/AnDeVerin/spur-board/issues/1103)); this release does not serve
it. Its contract is fixed now, so an integration can plan for it:

- A stream has no lifetime limit. It stays open until either side closes it.
- The listener sends a heartbeat every 15 s.
- A reader that takes no data for 30 s is closed.
- A token holds at most 2 streams. A third closes the oldest stream of that token.
- The listener holds at most 8 streams in all. The web console's streams are counted apart.
- Streams have a quota of their own: they never take the 2 concurrent request slots of a token.
- A stream refused for a limit gets 429 `rate_limited` with `Retry-After`. Wait at least that many
  seconds, then reconnect with the last cursor you received, so no event is lost.
