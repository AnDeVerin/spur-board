# Reviews flow: setup and limits

How to turn on the [reviews flow](how-board-works-reviews.md), what it means for a downgrade, and
what it does not cover yet. Enable it only for repositories whose pull request authors you trust:
the reviewer agent posts approvals by itself.

## Enable

1. Add `projects[].flows.reviews` to the project; its mode defaults to `shadow`. Set
   `projects[].flows.reviews.reviewerLogin` when the reviewer account is not
   `projects[].operatorGithubLogin`, and `projects[].flows.reviews.teams` for team requests; a team
   request needs a GitHub token with `read:org`. Bind an orchestrator:
   `projects[].flows.reviews.orchestrator` names a `projects[].spurProjects[]` entry with role
   `orchestrator`, or a board-wide orchestrator lists `agent-review` in its
   `spurProjects[].columns`.
   [Example](https://github.com/AnDeVerin/spur-board/blob/main/docs/configuration.md#example-review-pull-requests-of-other-authors).
2. Restart the daemon while the flow is in `shadow`: it reads the config at start.
3. Watch it in `shadow`: `board status` lists each pull request found for review as a row with
   `flow: reviews` and its `shadowColumn`, and the web shell shows them in Reviews. No turn opens.
   `board columns describe` names the `agent-review` orchestrator.
4. Start a session in the bound Spur project and check that doctor's `orchestrator.sessions` check
   shows its session ID. That check lists `agent-review` even with `no live session`, so the
   column alone is not enough. Its sessions follow the review flow page of the spur-board skill
   (`references/review-flow.md`).
5. Make sure the reviewer agent posts on GitHub as the reviewer account
   (`projects[].flows.reviews.reviewerLogin`, by default `projects[].operatorGithubLogin`): the
   Board counts only reviews by that account. A review posted under other credentials is accepted
   as a report, but after a complete poll its round reads `no review found on GitHub` and the
   operator gets a `review-missing:` item.
6. Set `projects[].flows.reviews.mode` to `on` and restart. The first complete poll opens a turn
   for every due task. A switch back to `shadow` is the emergency stop
   ([Modes](how-board-works-reviews.md#modes)).

## Downgrade

Adding `projects[].flows.reviews` is one-way, in `shadow` too. From the first poll, the pull
request snapshots of the project repos carry review request events and the reviewer's own reviews
(read since 1.7.0) and how each pull request was found (since 1.8.0); 1.8.0 is the first release
that reads them all. Removing the block and polling are no downgrade cleanup: a pull request found
for review keeps that mark on later reads.

- An older release refuses a database with a newer schema.
- A rollback across a schema change restores the backup taken before the update and loses the
  Board changes recorded since the update started. When its hint or result names a recovery
  copy, `update/db/board-<version>.<time>.recovery.sqlite` under the data directory, that file
  holds the database as it was before the restore; the Board does not merge it back, and the
  next successful update removes it. After a rollback to a release that predates recovery copies,
  that release's next update removes the copy as it starts, even a failed one: copy it out of
  `update/db/` before updating again. A hint that names none means no copy was made: either the
  update started from a release that predates recovery copies, or there was no database to copy
  ([Failed update or rollback](https://github.com/AnDeVerin/spur-board/blob/main/TROUBLESHOOTING.md#failed-update-or-rollback)).
- A downgrade by any other means is unsupported: migrations are forward-only.

A rollback does not restore `config.yaml`, and no backup undoes a review already posted on
GitHub. Before a rollback to a release without reviews turns:

1. Set `projects[].flows.reviews.mode` to `shadow` and restart: the switch closes the flow's turns
   ([Modes](how-board-works-reviews.md#modes)).
2. Make sure no reviewer is still running or about to post.
3. Remove `projects[].flows.reviews` from every project and `agent-review` from the
   `spurProjects[].columns` of every board-wide orchestrator, drop each such entry that no longer
   fills a column, an empty `columns` included, and restart.
4. Roll back.

Such a release's config refuses
`projects[].flows.reviews.orchestrator`, `agent-review` in `columns` and such entries; one before
1.4.0 refuses `projects[].flows.reviews` too.

## Known limits

- A reviews task is meant for one pull request. With a follow-up pull request linked to the same
  request, earlier rounds can read `no review found on GitHub`.
- New round runs on the head the Board holds when the request arrives, which can be newer than the
  head the form showed.
- A repeated New round, from another tab or after a lost reply, can queue one extra round; Rounds
  in the task view shows it.
