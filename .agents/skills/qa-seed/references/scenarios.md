# Scenario notes

- The `dispatch-*` scenarios run project `stand` in `dispatcher.mode: on` with To Do, Dev, Review
  (`--as orchestrator`), Ready to Merge (the operator) and Done.
- `dispatch-new-head-in-ready-to-merge` and `dispatch-ci-red-new-head-in-product-review` add
  Product Review and run Review, Product Review and Ready to Merge by `--as orchestrator`.
- `qa-carried` and `qa-skipped` add QA (`--as orchestrator`) to the `dispatch-*` board; the card
  waits in Ready to Merge with the matching QA submission. `dispatch-happy-path` has no QA column.
- `qa-stub-orchestrator` enables all ten columns: Review, Product Review and QA by
  `--as orchestrator`, External Review with no turn, Ready to Merge the operator's. Issues 1-3
  each wait in QA on an untaken turn; the conductor session is `--state waiting`, so rings go out.
- `dispatch-unbound-review` leaves Review and QA unbound, with Ready to Merge the operator's: the
  task waits in Review on an operator turn item; the operator takes it with `board inbox ack T<n>`.
- `approval-stale`, `approval-stale-quiet`, `approval-multi`, `approval-rewritten`,
  `approval-uncounted` and `approval-stale-no-watch` wait in Ready to Merge on the `dispatch-*`
  board with seeded approvals on PR #1 and `approvalWatch` `[back/, front/]` (none for
  `approval-stale-no-watch`, whose chip caps six watched entries); each `settled` checks the
  `prSummary[].approvals` facts.
- `dispatch-ci-pending-after-submit` and `dispatch-ring-closed-turn` set the conductor session
  `--state waiting` so rings to it go out.
- The curator scenarios (`question-to-curator`, `curator-escalation`, `curator-absent`,
  `project-question-to-operator`) add `stand-curator` as the stand project's curator; their seeds
  set the worker and curator sessions `--state waiting` so rings go out.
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
  column, and `status` shows `shadowDiffers: true`. The gates settle a forward move from the new
  column at once, so its shadow column can move on (`docs/cli.md`).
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
- `review-requests` creates colleague PR `stand-org/board#1` (author `stand-colleague`):
  `stand-reviewer` is requested, reviews it `COMMENTED` on the head, and is requested again. The
  flow sets no `reviewerLogin`, so its reviewer is `stand-agent`, discovery skips the PR and no
  task or item appears; read the request events only through the fake's GraphQL `timelineItems`
  (`references/github-fake.md`).
  The `stand` project has both flows, reviews `on`, so the web shows the `Dev`/`Reviews` tabs;
  `stand-jira` has only dev.
- `review-requests-shadow` is `review-requests` with the `stand` reviews flow in `shadow`.
- `review-request-events` turns `flows.reviews` on for project `stand` (reviewer
  `stand-reviewer`): the operator's PR `stand-org/board#1`, green, is requested from
  `stand-reviewer`, reviewed `COMMENTED` on the head and requested again. It stays unlinked;
  read `requestEvents` and `ownReviews` with `pnpm stand board status --detail --json`
  (`unlinkedPrs`).
- `review-discovery` turns `flows.reviews` on for project `stand` (reviewer `stand-reviewer`,
  team `stand-team`) after a poll, with a plain cursor newer than its PRs, so the poll re-lists
  them. PRs are #3-#7, after issues #1-#2. Colleague PRs #3-#5 (by name, team, own review) are
  found for review and each becomes a reviews task in `agent-review` linked to its PR, #3 with no
  keys though its branch names task #1; #6 asks someone else and is not found; the operator's #7
  links to task #2.
- `review-round` turns `flows.reviews` on for project `stand` (reviewer `stand-reviewer`) with
  `stand-qa` bound as its `orchestrator` and `stand-curator` as the curator; worker, orchestrator
  and curator sessions are `--state waiting`, so rings go out. Issue #1 is a dev task. Colleague
  PR #2 is requested: its reviews task waits in `agent-review` on an open turn rung to
  `--as orchestrator` only. Colleague PR #3 is requested, polled, then merged and polled: its turn
  closes and the task sits in `done` with `doneReason: merged_before_review`. An operator
  `board inbox ack T<n>` on the #2 turn is refused with `takeover_required`. To report the round:
  ack it `--as orchestrator`, post a review (`pnpm stand fake github review`), then keyed
  `board report T<n> <head>` with the review's node id; `pnpm stand fake github push` before the
  report makes it late. After the ack, operator keyed
  `board review take 'stand-org/board#2' --reason <text>` lists the turn under `cancellations` in
  `board inbox` `--as orchestrator`; keyed `board review cancelled T<n>` there sends the task to
  `yours`, and operator keyed `board review round 'stand-org/board#2'` hands it back.
  Stalled items (`review-task` seeds all four); each step ends with `poll`. `review-wait:` - shift
  the clock 16 min; the ack clears it. `review-unreported:` - after the ack and a review, `poll`,
  shift 16 min; its report clears it. `review-missing:` - report a review id the PR lacks.
  `review-cancel:` - after the take of an acked turn, shift 6 min; the confirmation clears it.
- `reviews-board` has the reviews flow on with `stand-qa` bound and one colleague PR per request
  state; `scenario.prs` names them (`queued`, `new-commit`, `board-only`, `yours-approved`, ...).
  To make the due rounds wait: `pnpm stand clock +20m`, then `pnpm stand poll`. For a blind PR source: `pnpm stand fake github fail auth`, then `pnpm stand poll`.
- `review-task` is the same flow for the request view and the inbox: `scenario.prs` names `note`,
  `cancelling`, `cancelled`, `cancelled-late` and `stalled-wait|unreported|missing`; all four
  stalled items are open.
- `reviews-board-busy` is the same flow with forty requests; `reviews-board-shadow` has eight in
  `shadow` mode, placed by their shadow columns with no round. `review-requests` is the empty board.
