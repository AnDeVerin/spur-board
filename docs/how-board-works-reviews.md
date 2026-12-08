# Reviews flow

The reviewer agent posts its reviews on GitHub by itself, approvals included, under the reviewer
account (`reviewerLogin`, by default `operatorGithubLogin`). Enable the flow only for repositories
whose pull request authors you trust.

Fields in `done` and returns from it: [Reviews flow: done is not final](how-board-works-reviews-done.md).

## Reviews tasks

A pull request found for review (`projects[].flows.reviews`) becomes a reviews task in Review
(`agent-review`), with no ticket, unless a dev task holds it
([below](#one-pull-request-one-task)). Its columns are `agent-review`, `yours`, `author`,
`approved` and `done`; `board columns describe` lists them under `flows`. `board order` refuses a
reviews task (`order_not_allowed`), and `task add` refuses its key. Once `flows.reviews` is
removed, the task stays as it is: a later read of its PR, `--refresh` included, changes nothing.
Who runs its turns, and the round report, are in [Review rounds](how-board-works-rounds.md).

## Round rules

Ours means `reviewerLogin` (default: the operator's GitHub login) or a team in `teams`. The
rules place the task on each read of its PR:

- a pending request to us with no review of ours since goes to `agent-review` (`review_due`);
- our changes requested go to `author`, our approval to `approved` (`verdict`);
- a new head after our approval is due again unless `roundOnNewHeadAfterApprove` is false;
- our approval dismissed on the head goes to `author` (`approval_dismissed`) until a new verdict
  of ours, a new request or, unless `roundOnNewHeadAfterApprove` is false, a new head;
- a draft gets no round;
- a round reported `skipped` on the head goes to `done` (`skipped`) until a new head, a new request,
  a verdict of ours or a later take-over by the operator;
- a merge ends the task in `done` as `merged`, or `merged_before_review` with no review of
  ours and no skip on the head; a close as `closed`; a request withdrawn with no approval or
  changes requested of ours since as `request_withdrawn`: a comment of ours does not keep it, a later
  take-over by the operator does.

A task the operator reviews goes to `yours` instead of `agent-review`, in the returns from [`done`](how-board-works-reviews-done.md)
too, and gets no turn. Every task starts with the agent; `review.take` sets the operator and
`review.round` the agent again ([Take over](how-board-works-rounds.md#take-over-and-new-round)). A
review of yours on GitHub counts on either task:
[Your own review](how-board-works-late-reports.md#your-own-review).

When no rule matches, the task stays where it is, but one the operator reviews leaves `agent-review`
for `yours` (`no_verdict`), and `author` or `approved` too with no verdict of ours in the facts. A
read without request events and reviews of ours (facts stored before the flow) applies only the
merge and close rules. An accepted [round report](how-board-works-rounds.md#the-round-report) counts
as its review on the reported commit, shown on GitHub or not. When GitHub shows that review on the
head, as after a base merge carried it over, the head counts as reviewed by it: the moved head alone
opens no round, and changes requested stay in `author`.

## Modes

In `shadow` mode the column stays and the shadow column follows the rules (`task_shadow_moved`):
no turn, ring, block, item or feed line. In `on` mode the column moves (`task_moved`, a new visit whose
turns close `moved`). A switch of `flows.reviews.mode` to `on` copies each shadow column into the
column (`mode_changed`); a switch back to `shadow` closes the flow's turns (`mode_changed`) and
is the emergency stop. Neither switch touches dev tasks, and a dev mode switch leaves reviews
tasks alone. A blind GitHub source freezes the flow: nothing moves and no turn opens until it
reads again. The first complete poll after a restart in `on` opens a turn for every due task.

## One pull request, one task

While `flows.reviews` is set, a live reviews task (not archived or in `done`) keeps its own open
PR: a new link to another task, keyed `board link <task> --pr <pr> --reason <reason>`, fails with
`link_conflict`, naming it. The link works once that task ends, or after the operator archives it
with keyed `board task archive <task>`. A take-over does not unblock it: a task in `yours` is live.

While an unarchived dev task holds the PR, no reviews task is created and an ended one stays
ended on a reopen, a new request or a new head; `--why` then drops its `; ... returns it` tail.
Once the last one lets the PR go, the rules place it again (a board-archived one on the PR's next
read). A pending request to us adds one History line to the dev task, once per PR
(`review_requested`).

Unlinking a reviews task's own PR fails with `link_conflict`, in `done` too: to take the task off
the board, use keyed `board task archive <task>`.

No link archives or moves a task. A PR that was already on both stays on both, and `--why` on
each names the other (`why.alsoOn`). Your own PRs are unaffected.

Who gets its questions and comments: [addressees](how-board-works-blocks.md#addressees).

## Setup, downgrade and limits

Adding `flows.reviews` is one-way for a downgrade, in `shadow` too: removing it is no cleanup of
the pull request facts it stores, and 1.8.0 is the first release that reads them. How to enable
the flow, what a downgrade needs and the known limits:
[Reviews flow: setup and limits](how-board-works-reviews-setup.md).
