# Test layers, fakes, waits and quarantine

## Layers

Pick the lowest layer that can fail for the bug you guard against. Projects are in
`vitest.config.ts`; the file name or path picks the project.

- `'unit'` - `packages/*/test/**/*.test.ts` and `scripts/**/*.test.ts`, in process, with fakes.
- `integration` - `*.integration.test.ts`. In-process wiring of several packages:
  `packages/daemon/test/restart-mid-ask.integration.test.ts` builds the daemon with
  `createE2eHarness` (`packages/daemon/test/e2e-harness.ts`) on a fake gateway, no child process.
  The harness and the stand (`packages/stand/test/stand.integration.test.ts`) share one build,
  `startInProcessDaemon` from `@spur-board/daemon/in-process`. Await its `teardown`, not
  `exited`, before removing a home: `exited` can settle while the store and lock are still held.
- `process` - tests that spawn a real process (`scripts/hooks.test.ts`,
  `packages/daemon/test/main.test.ts`, `packages/daemon/test/single-instance.test.ts`,
  `packages/stand/test/fake-cli.test.ts`); a 30 s timeout. Add a file here only when the behaviour lives in the OS process: signals, locks, exit.
  List it in both the `process` include and the `unit` exclude in `vitest.config.ts`, or it runs
  in both projects.
- `startup` - `packages/cli/test/startup.test.ts` only.
- `stand` - `packages/stand/test/scenarios.integration.test.ts` only; `integration` excludes it.
  CI splits it into two shards by top-level describe (`STAND_SHARD_1`, `scripts/check.ts`).
- HTTP level - adapters take an injected `fetch` (`packages/adapters/test/spur/spur.test.ts`);
  Slack code runs against the local HTTP and WebSocket fake in
  `packages/gateway-slack/src/testing.ts`.
- CLI to daemon - `packages/core/test/api/cli-integration.test.ts` runs `runCli` against a real
  `createApiServer`, for flows CLI tests cannot reach: they may not import core. `token create`
  reads the daemon address from `env` (`BOARD_DAEMON_URL`), not `clientConfig`: pass `env`.
- Contract - a gateway passes `runGatewayConformance` from `@spur-board/gateway-testkit`
  (`packages/gateway-slack/test/conformance.test.ts`).
- End to end - `scripts/package-smoke.ts` installs and exercises the packed tarball;
  `scripts/upgrade-smoke.ts` migrates from the previous published version;
  `scripts/update-smoke.ts` updates and rolls back a global install through a loopback registry
  and a fake `systemctl`; `scripts/smoke-live.ts` talks to real Slack and runs by hand only.

A test that wires several packages loads each runtime module through one path: its package name
or a relative path, never both; type-only imports are exempt. Stryker runs tests in a sandbox
copy whose `node_modules` link back to the original tree, so there the two paths load two copies
of the module, each with its own state, as core's `AsyncLocalStorage` in
`packages/core/src/app/secrets.ts` did (`packages/stand/test/pr-recovery.integration.test.ts`).

## Fakes, not module mocks

- Adapters and the runner: `createFakeCore`, `createFakeAdapter` from
  `@spur-board/adapters/testing` (`packages/adapters/src/testing.ts`).
- Gateways: `createFakeGateway` from `@spur-board/gateway-testkit`
  (`packages/gateway-testkit/src/fake.ts`); shared inbound and outbound cases from
  `@spur-board/gateway-testkit/cases` (`packages/gateway-testkit/src/cases.ts`).
- Stand: `createFakeSpur` (`packages/stand/src/fake-spur.ts`) and `createFakes`
  (`packages/stand/src/fakes/fetch.ts`) answer the real adapters; `pnpm stand violations` reads
  their one log together with the fake Slack API's unknown methods. A GitHub GraphQL query
  change must update `KNOWN_DOCUMENTS` in `packages/stand/src/fakes/github-pr-shapes.ts`, and a GitHub
  Issues REST call change the routes and query rules in `packages/stand/src/fakes/github-issues.ts`.
- Recordings: replay matches method, URL and the exact request body (`replayBody` in
  `packages/stand/test/recordings.test.ts`). After a request change, rerun `pnpm record:fakes`
  (maintainer only) or strip the new selection in `replayBody`, with `replaceAll` when it repeats
  once per PR alias.
- Builders: there is no shared test-data builder yet. Inline the data while one test needs it;
  when a second test needs the same shape, move a builder into `packages/<x>/test/`.

## Waits

- Waiting for something to happen uses `vi.useFakeTimers`, an injected clock, `vi.waitFor` or an
  awaited event or promise. Never a fixed sleep followed by a positive assertion.
- A short, bounded real wait is allowed only to assert that nothing happened within a window,
  e.g. no second exit after shutdown in `packages/daemon/test/lifecycle.test.ts`
  (`describe('runDaemon',`) and the timer checks in `packages/daemon/test/systemd.test.ts`.
- The rule covers waits before an assertion. A delay inside a fake that only keeps calls
  overlapping or imitates a slow server is outside it, e.g. the timeout delays in
  `packages/gateway-slack/src/testing.ts` and the overlap delay in
  `packages/cli/test/skills.test.ts`.

## Stand scenarios

- A change needs a scenario when its behaviour crosses adapter, core and gateway, or adds a role
  or entity the stand must know. Add it to `SCENARIOS` (`packages/stand/src/scenarios/index.ts`)
  with its test in `packages/stand/test/scenarios.integration.test.ts`.
- Before pushing, run the new and affected scenarios with `pnpm stand:scenarios <name>...`
  (`packages/stand/src/run-scenarios.ts`) and name them in the PR's Testing section.
- Reproduce a bug seen on the live board in a scenario first.
- A new top-level describe runs in CI stand shard 2. When a shard leg nears 7 min, move a describe
  into or out of `STAND_SHARD_1` (`scripts/check.ts`).

## Flaky tests

- Quarantine: `.skip` the test with `// flaky: #<issue>` on the same line or the line above; the
  `skip-needs-flaky-issue` lint rule rejects a skip without it (`eslint/skip-needs-flaky-issue.ts`,
  `packages/testkit/test/lint-rules.test.ts`, `describe('test-file lint rules',`).
- The linked issue is open and labelled `flaky`. Fix it within one week, as the label says, or
  delete the test.
- No retries: the config sets no `retry`, and a retry hides the race instead of fixing it.
