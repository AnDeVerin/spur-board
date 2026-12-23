# Integration listener

## Serving

- `createIntegrationServer` (`packages/core/src/api/integration-server.ts`) serves only the operations of `INTEGRATION_OPERATIONS`, and each also needs the `integration` grant in the catalog.
- Keep the order of its `onRequest`: request state and the raw `close` listener before any `await`, then the Host guard, allowlist, ready, bearer, then the request slot. What it does not serve gets one `not_found` before identity and before the body is parsed.
- Accept only an integration bearer (`verifyIntegrationToken`); an operator token and `x-board-session` count for nothing here, and `verifyOperatorToken` never reads `integration_token`.
- Read the project scope in the transaction of every operation (`integrationScope`) and never cache it; a target outside it becomes a missing one, with no journal event.
- Answers go through the views in `packages/core/src/app/integration-views.ts` and the strict schemas in `packages/contracts/src/ops/integration-schemas.ts`. Nested catalog shapes pass whole, so a field added inside one reaches integrations; `packages/contracts/test/integration-fields.ts` pins every path. Check a new field for session ids, block ids, reasons and other projects, then allow its path there or omit it.
- The one `pr_snapshot` row of a pull request holds the `ownReviews` of the project that polled it last. A read behind an integration answer that uses them passes `scoped` down to `reviewsPr` (`packages/core/src/app/review-reports.ts`), and while they are `hidden` it leaves the value out or takes it from the round reports.
- Refuse `refresh` before the key is read. No request writes to the journal.
- A change to an operation, field, refusal, token rule or limit updates `docs/integrations.md`.

## Bind and Host

- Bind only `integrations.bind` through `listenIntegrationServer(app, port)`: the address comes from the config the app was built with, so the bound address and the Host check cannot disagree. Never fall back to another address.
- `guardLoopback` (`packages/core/src/api/server.ts`) takes the accepted names: the bind address as `URL` prints it (`[addr]` for IPv6) and each `integrations.hosts` entry in lower case. Compare the lowercased `Host` with `<name>:<bound port>` as a string; never parse it, so userinfo, paths and other address spellings stay refused.
- Test the Host rule with `http.request` and `agent: false` (`packages/core/test/api/integration-network.test.ts`): `fetch` replaces a custom `Host`.
- `createIntegrationModule` (`packages/daemon/src/http-module.ts`) awaits the first bind. On failure it logs `integrations listener failed` with `host`, `port` and `err`, and retries on a timer chain every `retryMs` (10 s), logging again only when `err.code` changes. It is not a `createJob`: a failed first run there would end the retries. `stop` clears the timer and awaits the attempt in flight (`packages/daemon/test/integration-module.test.ts`).

## Limits

- `integrations.limits` feeds `createIntegrationLimits` and `gateConnections` (`packages/core/src/api/integration-limits.ts`); their tests are in `packages/core/test/api/integration-limits.test.ts`.
- `gateConnections` replaces the server's one `connection` listener, Node's HTTP parser, and hands it only sockets within the cap. A socket past it gets a raw 429 with `Retry-After: 1` and `Connection: close`, is destroyed on close or after 1 s, and past 64 lingering sockets is dropped with no bytes. A `preClose` hook destroys the lingering ones: `close()` does not see them. Refusals log `integrations connection limit reached` with `limit` and `refused`, at most once a minute.
- Token buckets per token name and per source address, refilled linearly from `options.clock`. Only a refused bearer charges its source; an accepted token never touches it. An admitted request takes one of the token's `integrationConcurrent` slots.
- Release a slot exactly once, from `onResponse`, the raw `close` listener or the socket's `close`, whichever comes first: a pipelined answer queued behind another one gets neither `finish` nor `close`. A request whose connection closed before admission takes none.
- A 429 is `rate_limited` with `Retry-After` and `Connection: close` set on the reply before the throw, so a client held at a limit frees its connection; a body over `bodyBytes` stays 400 `usage`, and a header or body timeout is Node's raw 408.
- Node checks `headersTimeout` and `requestTimeout` every `connectionsCheckingInterval`; keep it at most 1 s. The socket idle timeout stays above `requestTimeoutMs`, and keep-alive is 5 s.
- `forceCloseConnections: true`, so `close()` never waits on a client still sending its request.
- The operation deadline (`requestTimeoutMs`, then `unexpected`) is a race in the ops route only. A server-level `handlerTimeout` destroys streaming replies, and a route-level one stops once Node has read a request body (`packages/core/test/api/integration-network.test.ts` pins the server value at 0).

## Event stream contract

The stream is not served yet. Its user contract is in `docs/integrations.md` `## Event stream (later release)`; build it as follows.

- No lifetime limit; a heartbeat every 15 s; close a reader that takes no data for 30 s. Time a stalled reader on Node-side `writableLength > 0`: the kernel buffer keeps taking heartbeats.
- 2 streams per token, a third closing that token's oldest; 8 on the listener, counted apart from the web console's. Streams have their own quota and never take request slots.
- A refused stream gets 429 `rate_limited` with `Retry-After`; the client reconnects with its last cursor.
- End streams in a `preClose` hook and destroy each about 1 s after `end()`, or `close()` waits on a stalled reader.
- An aborted stream never reaches `onResponse`: release its quota and log it from the raw `close` listener, once per request (a `WeakSet`).
- Check `writableEnded || destroyed` before each write, and make end, destroy and unsubscribe idempotent, so closing the oldest stream cannot close it twice.
