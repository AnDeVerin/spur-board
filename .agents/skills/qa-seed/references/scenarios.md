# Scenario notes

- The `dispatch-*` scenarios run project `stand` in `dispatcher.mode: on` with To Do, Dev, Review
  (`--as orchestrator`), Ready to Merge (the operator) and Done.
- `dispatch-new-head-in-ready-to-merge` and `dispatch-ci-red-new-head-in-product-review` add
  Product Review and run Review, Product Review and Ready to Merge by `--as orchestrator`.
- `qa-carried` and `qa-skipped` add QA (`--as orchestrator`) to the `dispatch-*` board; the card
  waits in Ready to Merge with the matching QA submission. `dispatch-happy-path` has no QA column.
- `qa-stub-orchestrator` enables all ten columns: Review, Product Review and QA by
  `--as orchestrator`, External Review with no turn, Ready to Merge the operator's. Issues 1-3
  each wait in QA on an untaken turn; the conductor session is `--state waiting`.
- `dispatch-unbound-review` leaves Review and QA unbound, with Ready to Merge the operator's: the
  task waits in Review on an operator turn item; the operator takes it with `board inbox ack T<n>`.
- `approval-stale`, `approval-stale-quiet`, `approval-multi`, `approval-rewritten`,
  `approval-uncounted` and `approval-stale-no-watch` wait in Ready to Merge on the `dispatch-*`
  board with seeded approvals on PR #1 and `approvalWatch` `[back/, front/]` (none for
  `approval-stale-no-watch`, whose chip caps six watched entries); each `settled` checks the
  `prSummary[].approvals` facts.
- `dispatch-ci-pending-after-submit` and `dispatch-ring-closed-turn` set the conductor session
  `--state waiting`.
- The curator scenarios (`question-to-curator`, `curator-escalation`, `curator-absent`,
  `project-question-to-operator`, `curator-across-projects`) add `stand-curator` as the stand
  project's curator; their seeds set the worker and curator sessions `--state waiting` so rings
  go out. `curator-across-projects` also binds it to Product Review and makes it the board-wide
  operator.
- `operator-conversation` gives `stand-curator` the short name `cur` and `stand-qa` the short name
  `qa`, the default addressee; read a conversation with `board inbox --as curator` or
  `--as orchestrator`.
- `dispatch-course-check` adds `stand-curator` as the curator too, and sets the worker and
  curator sessions `--state waiting`, so only the course check holds the worker's rings: answer
  its course block `--as curator`, then `pnpm stand poll`.
- `dispatch-dead-executor` kills the worker role session and keeps its link. To hand the task to
  a new worker, create it with `fake spur session` and `poll`, then `link.remove` the dead
  session and `link.add` the new one; without the removal the new one links as `other` and gets
  no worker turns.
- `columns-basic` writes `task.column` directly, so `shadowDiffers` stays false and no shadow
  marker shows. For one, in the default `dispatcher.mode: shadow`, move a task with `--correct`,
  backwards for a stable result:
  `pnpm stand board move 'stand-org/board#5' dev --correct --reason qa` changes only its shadow
  column, and `status` shows `shadowDiffers: true` (`docs/cli.md`).
- `external-review-quiet` adds External Review with `quietAfterMs: 300000` before Ready to Merge
  on the `dispatch-*` board; the seed shifts the clock six minutes, so the card waits there with
  an `external-quiet:` inbox item. An approval (`fake github review`) and `poll` clear it.
- `ready-mirror` gives project `stand` To Do, Triage, Ready for Dev, Dev and Done, with Ready for
  Dev mirroring `Status = Ready` of the fake Project `stand-org/1` through source
  `github-project:stand:stand-org/1`. A manual move into or out of Ready for Dev is refused:
  move a task with `fake github issue <n> project-status` and `poll`.
- `showcase` fills all ten columns of project `stand` with invented tasks, Ready for Dev
  mirroring `Status = Ready` of `stand-org/1`, with the dispatcher on and `approvalWatch`
  `[back/, front/]`. Both role sessions stay `--state working`, so every ring is held and nothing
  moves; the default branch of `stand-org/board` is red. Demo guide: `docs/contributing/demo.md`.
- `walkthrough` is `showcase` plus issue 440 in Todo. Each `pnpm stand demo next` runs one of its
  15 steps and returns once the board shows it; a failed step refuses `next` until
  `pnpm stand demo reset`, which seeds again. Guide: `docs/contributing/demo-walkthrough.md`.
- `session-provider` adds the fake provider as session source `sessions:provider` (prefix
  `prov-`) and project `stand-remote` with `sessionSource: provider` on the `dispatch-*` board.
  Provider session `prov-1` (`--state waiting`) links issue 1 by `board-worker`: Dev with an
  untaken turn rung at the provider. Drive it with `fake provider`; no `--as` role is a
  provider session.
- The fake provider checks `Authorization: Bearer` against the stand's
  `SESSION_SOURCE_TOKEN_PROVIDER` and answers 401 otherwise, listed in `inspect` `rejected`.
  `fake provider token <value>` changes the token it accepts (`clear` keeps it): a wrong one
  makes `sessions:provider` blind with reason `auth`. `fake provider fail lose --route send`
  delivers a send, then drops its answer as a network failure. `inspect` `deliveries` lists one
  entry per `Idempotency-Key` that got a 2xx, with its attempts; a repeated key answers 200
  without a second entry in `sends`. The ledger is not part of a snapshot, so after a restore the
  provider may deliver an old key again. Provider `inspect` `requests[].boardVersion` holds the
  `x-board-version` it got; that header on a Spur request is a `header` violation.
- `two-session-sources`: Spur serves the `stand` project (issue 1 in Review with the conductor's
  turn, issues 2 and 3 in To Do, free Spur worker `spur-2`); the fake provider (`intervalMs`
  1,000) serves `stand-jira`'s worker project `stand-remote` (`prov-1` in Dev on STAND-1, free
  `prov-2`, STAND-2 in To Do), whose curator `stand-curator` stays on Spur, `working`, with
  `prov-1`'s question still unrung. Blind the provider with `fake provider fail refuse` then
  `clock +20m`, Spur with `fake spur fail refuse` then `clock +40m`. Never `poll` while a source
  should stay blind: a poll starts a new runner and restarts its stale window; wait on
  `status --json` `sources[].blindReason` and tick with `clock +1s`.
- `mixed-worker-sources`: one `stand` project with Spur workers, provider workers and the Spur
  curator, all `waiting`. Issue 1 in Dev for the Spur worker, issue 2 for `prov-1`
  (`board-worker` link); issues 3-5 in To Do; free `spur-2` and `prov-2`. Blind each source as
  for `two-session-sources`.
- `remote-agent`: the fake provider's `stand-remote` is the dispatcher board's only worker
  project, and the remote agents listener is on (`remoteAgentsUrl`). `prov-1` took issue 1
  through Dev with only its credential `sbra_prov-1.gRF1-9vHSGgkl6DA2uyBOFYNtJhR452Q64VV1S0uv1o`
  (secret `SESSION_SOURCE_AGENT_SECRET_PROVIDER`): issue 1 waits in Review, its question open.
  Drive it as `docs/contributing/qa-stand.md` shows, always with `env -u SPUR_SESSION`.
- The reviews flow scenarios: `references/scenarios-reviews.md`.
