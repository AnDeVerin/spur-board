# Daemon HTTP modules

## Composition

```text
agent CLI/MCP -> API Fastify (http.port) -> shared ops route -> registry
browser/proxy -> Web Fastify (web.port) -> shared ops route -> registry
                                         operator caller
integration -> Integration Fastify (integrations.port) -> own ops route -> registry
                                         integration:<token name> caller
```

- Build one `createOperationRegistry` and share it with HTTP, web and inbound; share `runOperation`, `afterOperation` and first-poll callbacks across HTTP transports.
- Register the optional `createWebModule` only when `web.port` is set; keep HTTP available without Slack or web.
- Register `createIntegrationModule` only when `integrations.port` is set, with the same registry.
- Bind every instance to `127.0.0.1`; port 0 selects a free port, and web resolves `publicOrigin` using the actual bound port.
- Answer `503 starting` until `state()` is `ready`; retain stopping responses during shutdown.
- Keep every HTTP module at `stopStage: 'final'` so delivery finishes before close and sockets close before the store.
- Close a partially started instance on failure or abort; propagate API startup errors, but log optional web and integration failures and keep the daemon running.
- Report web module state through `web.listening` in daemon doctor, independently of the CLI's offline `web` configuration check.

## Agent API

- Use `listenApiServer` with `http.port`; require the actual loopback Host, reject every Origin and require JSON for POST.
- Keep schema, doctor, token and skill routes on this instance only; health is shared by the agent API and web, and the integration listener does not serve it.
- Resolve sessions through core snapshots and a bounded Spur lookup on a miss; wrap the lookup in `ctx.logCall` and verify bearer tokens against current storage on every request.
- Keep token approval and denial in authenticated inbound handling, outside the catalog; require the configured gateway user and space.
- Log accepted token names, never bearer values.

## Web

- Require exact resolved public-origin Host, exact Origin on methods other than GET/HEAD, JSON POST and no `Sec-Fetch-Site: cross-site` except an origin-form GET/HEAD with `Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest: document` outside `/v1/`; never add CORS headers or trust proxy identity.
- Serve only bound catalog operations, health, the event stream and memory-mapped static assets; leave token, skill, schema and doctor routes absent.
- Identify every web operation as operator and allow it only when `operation.web !== null`; keep the enabled writes in the catalog.
- Wrap request dispatch with `withVia('web', fn)` so journal events and history retain `via: web`; keep `afterOperation` and detached job triggers outside that scope.
- Read `x-board-via` only in the agent API's `identify` (`packages/core/src/api/server.ts`): keep exactly `cli` or `mcp`, ignore any other value without an error, and wrap only `dispatch` in `withVia` (`packages/core/src/api/ops-route.ts`). The web listener never reads it.
- Reject raw and encoded traversal before fallback; use index fallback only for extensionless paths outside the `/v1/` namespace, and return the build-hint 503 when index is absent.
- The build-hint 503 and the event stream's 33rd-connection 503 (`text/plain`, `Retry-After: 5`) are the deliberate exceptions to one problem shape: no browser or proxy reads a problem body there.
- Set CSP (`default-src 'self'; frame-ancestors 'none'`), DENY, nosniff and no-referrer on every response.
- Default webRoot next to the daemon bundle; no request-path filesystem reads.
- Treat network access as operator authority; browser guards do not authenticate network members or local OS users.

## Integration listener

- `createIntegrationServer` (`packages/core/src/api/integration-server.ts`) serves only the operations of `INTEGRATION_OPERATIONS`, and each also needs the `integration` grant in the catalog.
- Keep the order of its `onRequest`: loopback guard, allowlist, ready, bearer. What it does not serve gets one `not_found` before identity and before the body is parsed.
- Accept only an integration bearer (`verifyIntegrationToken`); an operator token and `x-board-session` count for nothing here, and `verifyOperatorToken` never reads `integration_token`.
- Read the project scope in the transaction of every operation (`integrationScope`) and never cache it; a target outside it becomes a missing one, with no journal event.
- Answers go through the views in `packages/core/src/app/integration-views.ts` and the strict schemas in `packages/contracts/src/ops/integration-schemas.ts`. Nested catalog shapes pass whole, so a field added inside one reaches integrations; `packages/contracts/test/integration-fields.ts` pins every path. Check a new field for session ids, block ids, reasons and other projects, then allow its path there or omit it.
- The one `pr_snapshot` row of a pull request holds the `ownReviews` of the project that polled it last. A read behind an integration answer that uses them passes `scoped` down to `reviewsPr` (`packages/core/src/app/review-reports.ts`), and while they are `hidden` it leaves the value out or takes it from the round reports.
- Refuse `refresh` before the key is read. No request writes to the journal.
- A change to an operation, field, refusal or token rule updates `docs/integrations.md`.

## Logs

- Log each request's requestId, method, path and status through `ctx.log`, without query strings or bodies.
- Log the token name of an accepted integration bearer only; an integration bind failure logs `integrations listener failed`, and no doctor check reports it.
- Log web `via`, forwarded client metadata and user agent as untrusted audit fields, never identity.
- Log `unexpected` reply causes at error with err and requestId; never expose causes in responses.

## Event stream

- `GET /v1/events` lives on the web listener only (`packages/core/src/api/sse.ts`); the agent API answers it `not_found`. HEAD is not routed.
- Guards: the listener guard, then 403 `forbidden` for an `Origin` other than the resolved origin, then `starting`/`stopping` 503 until ready.
- Frames: `hello` (`head`, `instance`), `invalidate` (`head`, visible `projects`, task keys as `tasks`), `reset` (`head`), each with `id: <head>`; `status` (the five health fields of `status.get`) without `id`; `: heartbeat` every 15 s. Every frame but the heartbeat has a `data:` line: the client drops a frame without one.
- Cursor: no reset for an absent, empty or past `Last-Event-ID`; `reset` after `hello` for a future or non-decimal one. A daemon restart needs no server reset: the client compares `hello.instance`, shared with the API's `x-board-instance`.
- One poll every 300 ms through `store.db`, never in a transaction; a full 500-row batch is read again at once, one `invalidate` per batch. Timers run only while a stream is open; the cursor advances only after a successful read; a failed read logs `event stream read failed` with `step`.
- A client whose write returns false gets nothing more, with no queue, and exactly one `reset` on drain when frames were skipped. At most 32 streams per listener.
- Shutdown: a `preClose` hook closes the hub: blocked streams are destroyed at once, others ended and destroyed after 1 s, so `close` never waits on a client.
- Audit: an aborted stream never reaches `onResponse`; the route audits on the response `close`, and the listener logs each request once.
- Proxies must not buffer the stream: the route sends `X-Accel-Buffering: no` and `Cache-Control: no-cache`.
