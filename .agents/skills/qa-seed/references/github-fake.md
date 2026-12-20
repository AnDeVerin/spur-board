# GitHub fake

- `fake github pr <n> comment` and `fake github pr <n> review <state>` add a comment, or a review
  on the head, at the stand clock. The author is `--author`, else `stand-reviewer`, or `stand-bot`
  with `--bot`; keep bots off `stand-reviewer`, or its approvals stop counting. `review` with
  `--threads <n>` also opens n unresolved review threads; `fake github pr <n> resolve` resolves
  them all, or one with `--thread PRRT_<n>_<i>`.
- `review --threads <n> --inline` gives each thread's first comment to the review, as GitHub
  does; without `--inline` it belongs to no review and no feedback entry links the thread.
  `fake github pr <n> reply --thread PRRT_<n>_<i>` adds a commented review by the author
  holding a reply in that thread; `--author stand-agent` is the worker's reply. Scenario
  `dispatch-answered-thread` plays both.
- `fake github pr <n> request-review <login|org/team>` adds a pending review request and a
  `ReviewRequestedEvent`; `remove-review-request` drops it and adds a
  `ReviewRequestRemovedEvent` naming the removed entry. Each event takes the PR's new
  `updatedAt`: the stand clock, or 1 ms after the PR's last update, so two verbs in one tick
  still differ. `org/team` is a Team by slug. A reviewer
  already pending answers 409, one not pending 404, and neither changes the PR. A review drops
  its author's pending request, so the same login can be requested again after reviewing; a
  user's review never drops a team request.
- `create --seed` takes `requestEvents` (`[{__typename, requestedReviewer, createdAt}]`,
  oldest first, `requestedReviewer` may be null); without it each seeded or default pending
  request gets one `ReviewRequestedEvent` at the PR's `updatedAt`. `create --author <login>`
  sets the PR author. A source of a project with `flows.reviews` reads them: the detail query
  plus `timelineItems(last: 50, itemTypes: [REVIEW_REQUESTED_EVENT,
  REVIEW_REQUEST_REMOVED_EVENT])`, newest last, ids `RRE_<n>_<i>` and `RRRE_<n>_<i>`, older
  ones through a `PrPage` with `before:`, and the index with `timelineItems(last: 1, ...)`
  selecting only `createdAt`. Scenario `review-request-events` turns the flow on.
- A reviews-flow source's discovery listing reads `reviewRequests` and
  `reviews(author:, states:)` of each PR; the fake filters `reviews` by author login in any case
  and by state.
- `fake github pr <n> draft` and `ready` set whether the PR is a draft, at the PR's new
  `updatedAt`; its requests and head stay. An ended PR answers 409.
- `fake github pr <n> merge` changes only the PR: issues in its `closingIssuesReferences` stay
  open. A scenario closes them with `fakes.github('issue-close', ...)`, by hand
  `fake github issue <n> close`.
- `fake github pr <n> edit <index>` edits comment `<index>` (0 is the oldest) at the stand clock;
  the PR's `updatedAt` stays, so only the index `edited` alias shows it.
- `fake github pr <n> create --seed` takes `commits`: `[{oid, parents, changed}]`, oldest first,
  the last `oid` equal to `headRefOid` or `create` answers 400. `changed` names the top-level
  entries a commit changes, `name/` for a directory; a parent not listed is base history. Without
  `commits` the PR has one commit at its head. `push <sha>` appends a commit on the old head that
  changes nothing. `base-merge <sha>` appends a merge of the base: parents the old head and a
  base commit outside the list, the old head's tree, so the approval watch counts nothing after
  it; `--carry-reviews` moves the reviews on the old head to `<sha>`, as GitHub may. A `<sha>`
  already in the PR's history, a commit or a parent, answers 409 and changes nothing. Scenario
  `reviews-base-merge` plays both.
  Tree entry modes are git's, as numbers: 16384 (`040000`) for a directory, 33188 (`100644`) for
  a file.
- `create --seed` takes `baseRefName`, `main` by default, which `PrCommits` and `PrBases` answer.
- `create --seed` takes `checkSuites: [{id, status, createdAt, workflowRun: {event, runNumber, runAttempt, workflow: {id}} | null}]`,
  `[]` by default, answered under `statusCheckRollup.commit.checkSuites` of the detail read; no
  verb changes it. A seeded check run's `checkSuite` also takes `id`, a node id string; `id` is
  null and `runNumber` and `runAttempt` are 1 by default. A non-null `workflowRun`, on a seeded
  check run's `checkSuite` or a seeded suite, needs a non-empty `event`; a seed with only
  `workflow.id` is refused. A failed or timed-out check, required or not, and a skipped or
  cancelled required check follow the newest suite of its workflow and event, ordered by
  `createdAt`, then `runNumber` and `runAttempt`. That suite's run of the check (matched by suite
  `id`) counts. With no matching check, it reads pending while the suite is active and reverts to
  the prior result when the suite is `COMPLETED`. A null suite in the list disables suite
  selection. Wherever the prior result stays, a skipped required check looks at runs of its
  workflow created no earlier than its own, with the same event or an unknown one: it takes the
  newest such run's result of the check when that is failed or unfinished. When the newest suite
  is unknown, and not when it is `COMPLETED`, the check also reads pending while any of those
  runs is unfinished, unless a failed one decides. For a skipped required check only, a listed suite with a null
  `workflowRun` takes it from a check run with the same suite `id`. A required check that would
  read skipped takes the failed or unfinished result of the same check from a run of another
  event of its workflow, whatever the creation times; each event's newest run with the check
  counts.
- A PR's commits are read only once core requests it: a PR created after its issue is only
  discovered on the first poll, so poll twice before reading its `approvals`.
- `fake github issue <n> comment [--author login] [--text t]` adds a comment at the stand clock,
  by `stand-reporter` by default, on an open or closed issue. It moves the issue's `updatedAt`
  and comment count; `issues/<n>/comments` lists comments oldest first, 100 a page, each
  `html_url` ending `#issuecomment-<id>`. Follow it with `pnpm stand poll`. Scenario
  `hold-ticket-comment` holds with `--watch comment` and waits for such a comment.
- Scenario `hold-pr-comment` holds with `--watch pr-comment` on draft PR 1: drive it with
  `fake github pr 1` `comment`, `push`, `edit`, `draft` and `close`, each followed by a poll.
- `fake github issue <n> project-status <Backlog|Ready|Done|none|archived|removed>` sets the
  issue's Status in the one fake GitHub Project, `stand-org/1` ("Stand roadmap", field `Status`);
  `none` clears the field, `archived` archives the item, `removed` takes the issue out; follow it
  with `pnpm stand poll`. Another Project number or field name answers `NOT_FOUND`, as on GitHub.
- `fake github inspect` prints the last 500 GraphQL requests the fake answered: `seq`, operation,
  repo and PR numbers; `reset` clears them. Each `pnpm stand poll` restarts the adapters, so
  in-memory adapter state such as the PR cache starts empty on that poll.
