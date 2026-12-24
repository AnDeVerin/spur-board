# Remote agents listener

- `createRemoteAgentServer` (`packages/core/src/api/remote-agent-server.ts`) serves `GET /v1/schema` and `POST /v1/ops/:id`; every other route is one `not_found` before identity. Register `createRemoteAgentModule` only when `remoteAgents.port` is set, with the API's `instance` and `runOperation`; its bind retry is the integration module's (`bindWithRetry`).
- Identify only through `identifyRemoteAgent` (`packages/core/src/api/identity.ts`): the `sbra_<id>.<mac>` credential checked with `sessionSourceAgentSecret`, never `identifyCaller`; `x-board-session` and any token are refused. Give unproven credentials one refusal and never the Spur-session hint of `sessionActor`.
- A `404` lookup of an absent snapshot ends it only after a re-read in the write transaction (`vanishConfirmed`).
- Never cut an admitted request: no operation deadline, `connectionTimeout: 0`, and a `preClose` hook that awaits dispatched operations before `forceCloseConnections` closes sockets (`packages/core/test/api/remote-agent-server.test.ts`).
- Key rate and concurrency on the session id through `createIntegrationLimits`; charge only refused credentials to the client address. Share `createRequestSlots` and `acceptedHosts` with the integration listener.
- Log the accepted `session`, never the credential; a set but unusable agent secret logs `remote agent secret unusable` at start.
