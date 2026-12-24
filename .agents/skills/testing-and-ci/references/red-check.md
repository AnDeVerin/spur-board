# A red or cancelled check on an open PR

Use on a Dev turn whose reason names `checks_red`, with the PR already open. Steps in order.

1. Read the state once: `pnpm ci:status <N>`; exit codes and the superseded rule in `AGENTS.md`,
   Reading a red CI run.
2. Tell a cancel from a failure, in the run of the `ci` workflow; its `ci-ok` is the required
   check, and `ci:status` also lists other workflows on the head, such as `nightly-tests`:
   - A job `cancelled`: a cancel. A body edit never cancels a running code run
     (`concurrency`, `.github/workflows/ci.yml`); a job past its `timeout-minutes` also shows
     `cancelled` (`stand`: 10).
   - A `stand (<node>, <shard>)` leg whose test step hit its 9-minute limit ends `failure`, and
     `Name the unfinished stand tests` lists the tests it did not finish. With no test past its
     own timeout it is an infrastructure failure: step 4, once. Cut again: move a describe
     between the shards in this PR, or open an issue if the PR is unrelated; reproduce one
     shard with `STAND_SHARD=1 pnpm check:full --only stand` (`2` for shard 2).
   - An edit run whose `ci-ok` failed, beside another failed job too: read its `ci-ok` log for
     the `ci-ok: code run <id> <job> <conclusion> FAIL` lines, as `ci:status` prints it only
     when `ci-ok` fails alone. The reused code run, listed as
     superseded, still decides it: a `cancelled` conclusion is a cancel, any other a failure.
     Find the job id as `databaseId` in `gh run view <id> --json jobs`, then read the job with
     `gh run view --job <job-id> --log-failed`.
   - Any other failed job: a failure.
3. A failure in code or tests -> reproduce it and fix it (step 7). The printed `repro:` command
   fits a job of the run itself; for an edit run's `ci-ok` it is `pnpm ci:ok`, which needs CI
   input, so run the failed code job's own step instead (its name is the command, such as
   `pnpm check:full --only stand`). A cancelled job gets no `repro:` line: read it with
   `gh run view --job <job-id> --log`, the job id as in step 2.
4. A cancel or infrastructure failure -> `gh run rerun <code-run-id> --failed`, on the run whose
   code job failed.
   - An edit run reused that code run (its `ci-ok` lines name it in step 2): wait until the code
     rerun has finished and its code jobs, the ones the `ci-ok` lines name, passed; the code
     run's own `ci-ok` may stay red on its old title or body, which the edit run does not read.
     Then rerun the latest edit run `ci:status` reports, once and as a whole:
     `gh run rerun <edit-run-id>`. Its `ci-ok` judged the code run only once (`okCommand`,
     `scripts/ci.ts`).
   - A code job failed or was cancelled again: go to step 3; a repeated failure stands, and an
     edit-run rerun would only repeat the red.
   - No edit run reused it: the code rerun alone decides; rerun nothing else.
   - An edit run's `ci-ok` failed with no line that names a code job, such as
     `ci-ok: code run lookup failed`: its own infrastructure failed, so rerun only the edit run,
     as a whole.
5. A `pr-title`, `guardrails` or `acceptance-gates` step that rejects the title or body -> fix it
   as `gitflow` says; a rerun replays the old event payload and cannot clear it. A failure in
   checkout or tool setup, before the body is read, is a rerun of that run.
6. While a rerun goes, keep the Board turn and do not `board wait`
   (`packages/skills/spur-board/references/how-board-works-waits.md`, A red check and its rerun).
   - Collect and answer new reviews and threads with `pr-comments-fix`.
   - Watch the rerun yourself, at most once a minute: `gh run watch <run-id> -i 60` in the
     background, or `gh run view <run-id> --json status,conclusion`.
7. Commit every fix made meanwhile and push once; time the body edit as `gitflow`, Commits, says.
   After a push, the Board skill's rule for a pushed head applies.
8. No push: submit once the `dev` entry of `why.gates` in `board task <task> --refresh --why` has
   no `checks_red` condition. Read that entry, not the turn's own reason or `ci:status`, which
   also counts workflows the Board does not
   (`packages/skills/spur-board/references/how-board-works-waits.md`, same section).
