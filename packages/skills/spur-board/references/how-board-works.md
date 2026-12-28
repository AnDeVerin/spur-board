# How the Board works

Choose the topic for the decision or action in front of you:

- [Columns and gates](how-board-works-columns.md): find placement rules and gate requirements.
- [Columns and executors](how-board-works-executors.md): the built-in columns, the Todo group and each column's executor and binding.
- [Turns and delivery](how-board-works-turns.md): acknowledge work, submit or return.
- [Doorbells and course checks](how-board-works-doorbells.md): handle doorbells, quiet turns and repeated returns.
- [Turn waits](how-board-works-waits.md): wait on a taken turn for what the Board cannot see, not your own work, and get rung when it ends.
- [How a turn wait ends](how-board-works-wait-ends.md): the outcomes of a wait, its limits and a wait while Spur is blind.
- [Task history](how-board-works-history.md): read the journal events of a task.
- [Blocks and escalation](how-board-works-blocks.md): route a question or escalate a block, see who gets a reviews task's blocks, and read the operator inbox.
- [Holds](how-board-works-holds.md): put a task on hold while it waits for an answer from outside the Board.
- [Watch the ticket or the pull request](how-board-works-hold-watch.md): end a hold on a new comment in the task's tracker ticket, or a person's reply in or close of its pull request.
- [Watched holds: ring, cost and refusals](how-board-works-hold-watch-details.md): where a watched hold's ring goes when no session reads it, what a watch costs, its refusals and limits.
- [Hold reminder](how-board-works-hold-reminder.md): the operator's reminder of each open hold, once a period.
- [Board observation rules](how-board-works-observation-rules.md): red default branch, turns without a session, review rule items and stalled reviews.
- [Operator inbox items](how-board-works-inbox.md): what to do about each item kind and when it clears.
- [Board observation items](how-board-works-observations.md): what to do about each `board_observation` key and when it clears.
- [Slack conversations](how-board-works-slack.md): choose a channel, address an agent and answer in a thread.
- [Done follows the ticket](how-board-works-done.md): check when a task is finished.
- [Merged PR alerts and Done wrap-up](how-board-works-done-wrap-up.md): idle alerts after a merge, the `ended-turn:` and `health:` items of an ended worker, and the Done wrap-up turn.
- [Reviews flow](how-board-works-reviews.md): how pull requests found for review move and end in `done`, and which task keeps a pull request.
- [Reviews flow: done is not final](how-board-works-reviews-done.md): `doneReason`, the `review` detail, the weekly archive and returns from `done`.
- [Review rounds](how-board-works-rounds.md): who runs the turns of a reviews task, the operator's take-over and new round, and the round report.
- [Late reports and own reviews](how-board-works-late-reports.md): late reports, `skipped`, your own review, `rounds` and `ownReviews`.
- [Reviews flow: setup and limits](how-board-works-reviews-setup.md): enable the flow, bind an orchestrator, what it means for a downgrade, and known limits.
- [Browser access and web shell](how-board-works-web.md): the web listener and its checks, what the [web UI](web-ui.md) reads and how it stays live.
- [Status fields](how-board-works-status.md): the fields of `board status` rows, compact and detailed.

Read effective project configuration with `board config get`, then the current overview with
`board status`. Configuration lists enabled columns in order, their executors (with `quietTurnAfterMs` and
`noRecipientAfterMs` on columns with a named orchestrator, and `quietAfterMs` on External Review
when above 0), each column's notice recipient (`notify`: the Spur project and `active`, false
while `dispatcher.mode` is not `on`; `board columns describe` adds when it fires in `text`), dispatcher mode, each flow with its mode (`flows`: `dev`, and `reviews` when the
project has the block),
effective Spur projects with display names, each project's `ticketBrowseBase`
(`<tracker baseUrl>/browse/` for Jira, else null), each project's `checksGate`
and each project's `operatorGithubLogin` (the account whose PRs link to its tasks), plus `web.publicOrigin` (the listener's origin,
null when off or not bound yet) and `web.spurUiOrigin` (null when not configured). It excludes
credentials and adapter settings.
An unbound Dev falls back to the operator when no live worker exists, and an unbound Done opens
a wrap-up turn only for a live worker; unbound Review, Product Review, QA and Ready to Merge go
to the operator, and unbound External Review to the dispatcher.
Column bindings `none` and `operator` keep their routing meaning even when a Spur project has the
same name.
