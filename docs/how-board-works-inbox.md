# Operator inbox items

Kinds of [operator inbox](how-board-works-blocks.md#operator-inbox) entries: what to do, when each clears.

## Item kinds

<!-- prettier-ignore-start -->
| Kind | Condition | Action | Severity | Clears when | URL |
| --- | --- | --- | --- | --- | --- |
| `token_request` | an agent asks for a token | approve or deny it in Slack within 15 minutes of asking | attention | approved, denied, expired or revoked | stored target |
| `post_blocked` | a text looked like a secret and was not sent | read it, then close the item | attention | its block closes or you close the item | stored target |
| `post_failed` | a chat delivery failed | check the chat gateway, then retry the item | failure | you retry or close the item | own delivered message permalink, else the immediate parent's when known |
| `transport_health` | a chat connection is down | check the Slack app tokens | failure | the connection is back | stored target |
| `answer_undelivered` | an answer did not reach the asking session | check the asking session, then retry the item | failure | you retry the item, the session reads it or its block or turn closes | stored target |
| `worker_not_reading` | the worker does not read its doorbell | check the worker session, then retry the item | failure | you retry the item, the worker reads it or its block or turn closes | stored target |
| `answer_author_unavailable` | no live session can take an answer | with a task: comment on it so a live session reads the answer; without: pass it to the asking session yourself; then close the item | attention | you close the item | stored target |
| `inbound_failure` | a chat message could not be applied | check the daemon log, then retry the item | failure | a retry applies it or you close the item | stored target |
| `inbound_gap` | chat messages may be missing | check the conversation for missed messages | failure | you close the item | stored target |
| `board_observation` | any other key | check the task, then close the item | attention | the condition ends or you close the item | stored target |
| `board_observation` `source:` | a source is blind. Stale Spur shows path, elapsed time and limit if its latest poll timed out | for a Spur timeout, check tracked session count and host load. Otherwise follow the item's guidance | failure | reads resume. Dismissed timeouts stay closed across recovery | GitHub or Jira REST docs if applicable |
| `board_observation` `default-branch:` | the default branch is red; [how it is read](how-board-works-blocks.md#red-default-branch). Off: `watchDefaultBranch: false` | open the run, then fix or revert | failure | green, including after a rerun | run or status target, kept after handling |
| `board_observation` `pr-outcome:` | a linked PR closed unmerged or vanished | check the PR, then close the item or archive the task | attention | the PR is seen again or you close the item; unlinking does not clear it | stored target |
| `board_observation` `lookup:` | the ticket lookup failed | check the tracker ticket, then close the item or archive the task | attention | a lookup succeeds or you close the item | stored target |
| `board_observation` `operator-block:` | a block waits for you | not listed: shown as its block | attention | the block closes, also via Close on its feed line | stored target |
| `board_observation` `block:` | a block waits for its addressee | answer `B<n>` if it is a question, or close it with a reason; listed only when the block is not addressed to you; otherwise shown as its block | attention | the block closes | stored target |
| `board_observation` `filter:` | the ticket left the tracker filter but work is live | return the ticket to the filter, or finish or unlink the linked work (`board unlink <task> --pr <pr> --reason <reason>`) | attention | the ticket is back in the filter or no linked open PR or live session is left | stored target |
| `board_observation` `health:` | health flag. A newly observed merge can defer new idle alerts. Open alerts can remain. [Timing](how-board-works-done.md#merged-pr-alerts) | check Spur; replace a vanished worker or archive the task | attention | flag ends, vanished worker's ticket is done, or idle task enters Done | stored target |
| `board_observation` `no-session:` | untaken turns in a named-orchestrator column have no recipient for `noRecipientAfterMs` (default 10 min); [timing](how-board-works-blocks.md#turns-without-a-session) | start a session in `<spur>` or ack its turns (not `agent-review`: `takeover_required`) | attention | a recipient appears or the turns are taken or closed | stored target |
| `board_observation` `review-rule:` | under `github-rules`, an External Review task whose head GitHub left undecided 30 min, or blocks with every thread resolved, approval in place, no reviewer awaited, column unbound (at once; threads return it to Dev); [details](how-board-works-blocks.md#review-rule-items) | check the PR and rules: update the branch, let the token read rules or wait, then close it | attention | the head is decided otherwise, gets its own reason or is replaced, or the task leaves | stored target |
| `board_observation` `external-quiet:` | a task with an open PR sat in External Review past its `quietAfterMs` with no new external review round; held while GitHub is blind or stale | request a new external review round or approve the PR by hand | attention | a new external review or head, or the task leaves | stored target |
| `board_observation` `review-wait:` | a due review round nobody started for `waitAfterMs` ([all four](how-board-works-blocks.md#stalled-reviews)) | check the `agent-review` orchestrator or take the review over | attention | a round starts or none is due | stored target |
| `board_observation` `review-unreported:` | a verdict of ours (not a comment) stands on GitHub in a running round with no report for `waitAfterMs` | have the turn holder report it | attention | it is reported or the round ends | stored target |
| `board_observation` `review-missing:` | a report names a review GitHub does not show on the pull request, by its id, after a complete poll | check the review on the PR, then close the item | attention | GitHub shows it | stored target |
| `board_observation` `review-cancel:` | a cancellation unconfirmed for `cancelAfterMs` | check the reviewer stopped; its orchestrator confirms | attention | it is confirmed or the task is archived | stored target |
| `worker_ended` | an agent holding the current non-Done turn ended, any cause, PRs, links aside; also a killed worker without a PR whose ticket is not done; a new item posts a feed line with Close; each complete Spur poll moves its fact time | start a new worker or archive the task; an operator turn: retake it (`board inbox ack`); reviews: start its orchestrator | attention | the turn closes, its holder changes, the task leaves the visit or is archived; a turnless worker: the health flag ends or the ticket is done | stored target |
| `turn` | a turn is yours | listed as its `T…` entry | attention | the turn closes | absent |
| `anomaly` | a live session or turn of the task is stuck, or a worker completed without a [counting PR](how-board-works-done.md#merged-pr-alerts), its ticket not done, and has no current open turn | wait for the answer to `B<n>`, or answer it yourself; listed only when addressed to the curator; otherwise shown as its block | attention | the condition ends (a done ticket ends it even while Spur is blind) or its block closes | stored target |
| `cycle_limit` | the task reached its column's cycle limit | not listed: shown as its block | attention | its block closes | stored target |
| `course_check` | the task keeps returning from a column | wait for the answer to `B<n>`, or answer it yourself; listed only when addressed to the curator or orchestrator; otherwise shown as its block | attention | its block closes | stored target |
| `conversation_waiting` | your conversation waits for a live session | start a session in its Spur project, or close `B<n>` with a reason | attention | a session starts or the block closes | stored target |
<!-- prettier-ignore-end -->
