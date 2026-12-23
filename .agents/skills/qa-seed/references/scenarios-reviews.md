# Reviews flow scenario notes

Part of `references/scenarios.md`.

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
