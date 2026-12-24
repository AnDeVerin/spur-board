# CI workflow and dependency policy

- Keep PR CI active for draft PRs, including edits and ready-for-review transitions; do not add
  a top-level path filter. Scope optional jobs through `changes` instead (`.github/workflows/ci.yml`,
  `scripts/ci.ts`).
- A code event cancels the older run for the PR; an edit never cancels and waits behind it; main
  and manual runs finish. The PR-number group and `cancel-in-progress` enforce this
  (`.github/workflows/ci.yml`). An edit that replaces a pending code run runs the code jobs itself.
- On an edit, `reuse` looks for this PR's newest code run on the head commit whose `changes` step
  `Revision <sha>` matches this run's merge commit. When it finds one, the code jobs skip and
  `ci-ok` judges that run's code jobs plus this run's title and body, never that run's `ci-ok`.
  Otherwise (base moved, fork PR, nothing found, lookup failed) the edit runs them. A red reused
  run keeps the edit red: after a cancel or infrastructure failure, rerun the code run's failed
  jobs and then rerun the whole edit run (not `--failed`); otherwise push a fix. A new code job
  needs `reuse` with the guard (or `changes` with `needs.changes.result == 'success'`) and joins
  `CODE_JOBS`. To recheck an edit, rerun the edit run: a code run rerun replays its old payload
  (`scripts/ci-runs.ts`, `scripts/ci-runs.test.ts`, `describe('reuse gating in ci.yml',`).
- `ci-ok` writes test and slowest stand shard time per Node to the job summary and warns when
  stand is slower; the step never fails `ci-ok` (`scripts/ci-runs.ts`, `standTiming`).
- CI `guardrails` runs on every PR event, edits included. It fails when `## Changed checks` misses
  a file it reports, each added, changed or deleted test file included, and warns on a named path
  the PR does not change (`scripts/guardrails.ts`, `scripts/guardrails.test.ts`,
  `describe('guardrails.ts CLI',`).
- CI `acceptance-gates` fails a UI PR whose `## Acceptance gates` heads have a UI diff to the PR
  head (`scripts/acceptance-gates.ts`, `describe('acceptance-gates.ts CLI',`).
- Locally, `pnpm guardrails <base>` compares committed HEAD with its merge base and ignores
  uncommitted changes: after merging `main`, run it once the merge commit exists
  (`scripts/guardrails.ts`).
- CI `test` and `stand` jobs: `check:full --only test` and `--only stand` (`.github/workflows/ci.yml`).
- CI `package-smoke` job: `pnpm package:smoke` and `pnpm upgrade:smoke` on PRs, then
  `pnpm update:smoke`; on a PR it runs only when `classifyChanges` in `scripts/ci.ts` marks a
  package change, and on an edit only when `reuse` found no code run. Pushes and dispatches smoke the candidate in `release-smoke`.
- `.github/workflows/nightly.yml`: runs the published package's `--version`; on failure
  `scripts/nightly.ts` opens or updates one `ci-nightly` issue.
- Run test, stand and package-smoke jobs on Node 24 and 26; pin workflow actions to commit SHAs and give
  each job a timeout (`.github/workflows/ci.yml`).
- Report a scheduled workflow through `scripts/nightly.ts` under its own issue title. Grant
  `issues: write` only to its `report` job, list every other job in that job's `needs`, and gate
  it to `main` (`scripts/nightly.test.ts`, `describe('scheduled workflows',`).
- The nightly test run shuffles with the run id as seed; reproduce a failing order with
  `--sequence.shuffle --sequence.seed=<run id>`; the shuffled runs name every Vitest project
  (`.github/workflows/nightly-tests.yml`, `scripts/nightly.test.ts`, `describe('nightly-tests.yml',`).
- Keep knip in the `quality` job, not in scheduled workflows (`.github/workflows/ci.yml`).
- Run Stryker weekly over `packages/core/src/domain` with no threshold: the score goes to the job
  summary, the report to the `mutation-report` artifact. Call it as
  `GITHUB_ACTIONS=false pnpm exec stryker run`, never through `env`, which hides it from knip.
  Keep `vitest.pool: "forks"` so the testkit env scrub applies, and load the runner by its
  `./node_modules` path, which pnpm's plugin glob misses (`.github/workflows/mutation.yml`,
  `stryker.config.json`).
- Size the mutation shards from a measured full run: the weekly cache is usually evicted, so
  most runs are full. Split the files over matrix shards until each fits its job timeout; the
  last shard negates the files the others name, so a new domain file is still mutated, and the
  `summary` job joins the shard reports into one JSON report and one HTML page, swapping the
  merged report into a shard's page (`.github/workflows/mutation.yml`,
  `scripts/mutation-summary.test.ts`). Keep `ignoreStatic` (a static mutant reruns every related
  test) and the `progress-append-only` reporter, which tells a stall from a slow run in the log
  (`stryker.config.json`). Bump the incremental cache key when a Stryker option changes
  how mutants are planned: cached statuses win; shards drop RuntimeErrors first
  (`scripts/mutation-incremental.ts`).
- Run Vitest locally with Vitest's default reporters plus the signal reporter. In CI, configure
  default, github-actions, junit (`reports/junit.xml`) and signal reporters; upload `reports/`
  on test failure so annotations and JUnit evidence survive (`vitest.config.ts`,
  `.github/workflows/ci.yml`).
- Keep the signal reporter in both lists: on SIGTERM it prints the test files and tests running
  before the run exits 143. That narrows a stray signal's sender to those; it does not identify
  the sender (`packages/testkit/src/signal-reporter.ts`,
  `packages/testkit/test/signal-reporter.test.ts`).
- Run actionlint and zizmor when `.github/` changes; `changes` selects the workflows job and
  `ci-ok` accepts its skip only for unrelated changes (`.github/workflows/ci.yml`, `scripts/ci.ts`).
- Release only after `ci-ok` succeeds on a main push. Grant `id-token: write` for trusted
  publishing and do not pass an npm token; `release.config.cjs` disables the npm plugin's direct
  publish (`.github/workflows/ci.yml`, `release.config.cjs`).
- Analyzer and notes share `parserOpts`: no `fieldPattern`, uppercase `BREAKING CHANGE: ` only.
  Notes list only closing references. `nextVersion` matches `@semantic-release/commit-analyzer`
  by resolved path (`scripts/release-policy.test.ts`).
- `RELEASE_CHANGELOG_COMMIT=true` adds the changelog commit. The commit and tag push with the
  release App token, which the same variable gates and only the semantic-release step gets, as
  `GIT_CREDENTIALS`; `scripts/release-changelog.ts` drops untagged entries first
  (`scripts/release-workflow.test.ts`, `scripts/release-policy.test.ts`).
- Smoke the release candidate outside `release`: `release-build` packs it at the dry-run version
  with `contents: read` and no cache, `release-smoke` checks its sha256 and smokes it, and
  `release` publishes only those bytes and fails closed on a version or sha256 mismatch. After
  that failure re-run all jobs, not failed jobs: the old outputs are stale
  (`scripts/release-package.ts`, `scripts/release-workflow.test.ts`).
- Keep Renovate on its weekly schedule with a seven-day minimum release age and no automerge.
  The runtime group commits as `fix(deps)`, so it releases; everything else commits as
  `chore(deps)` (`renovate.json`, `release.config.cjs`).
- Renovate tags every catalog entry `pnpm.catalog.default`, so the last packageRule names the
  third-party dependencies the published package installs or inlines. A dependency only a
  `./testing` export uses, like ws, stays out. Add a new runtime dependency there;
  `scripts/renovate.test.ts` (`describe('renovate.json',`) fails until you do.
- Keep `@types/node` on the major of the oldest Node in `engines.node`. Change its
  `allowedVersions` rule and catalog range with `engines.node` (`renovate.json`,
  `pnpm-workspace.yaml`, `package.json`, `packages/cli/package.json`).
- Keep pnpm's seven-day minimum release age and strict dependency builds. Permit install scripts
  only through `allowBuilds` (`pnpm-workspace.yaml`).
- Keep audit exceptions keyed to an exact advisory ID with a reason and removal path; the
  scheduled security job still runs `pnpm audit` (`pnpm-workspace.yaml`,
  `.github/workflows/security.yml`).
