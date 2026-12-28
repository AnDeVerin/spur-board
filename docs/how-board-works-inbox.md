# Operator inbox items

Kinds of [operator inbox](how-board-works-blocks.md#operator-inbox) entries: what to do, when each clears.

`board_observation` keys: [Board observation items](how-board-works-observations.md).

## Item kinds

<!-- prettier-ignore-start -->
| Kind | Condition | Action | Severity | Clears when | URL |
| --- | --- | --- | --- | --- | --- |
| `token_request` | an operator or integration token is requested | approve or deny it in Slack within 15 minutes of asking | attention | approved, denied, expired or revoked | stored target |
| `post_blocked` | a text looked like a secret and was not sent | read it, then close the item | attention | its block closes or you close the item | stored target |
| `post_failed` | a chat delivery failed | check the chat gateway, then retry the item | failure | you retry or close the item | own delivered message permalink, else the immediate parent's when known |
| `transport_health` | a chat connection is down | check the Slack app tokens | failure | the connection is back | stored target |
| `answer_undelivered` | an answer did not reach the asking session | check the asking session, then retry the item | failure | you retry the item, the session reads it, another worker session is rung as its recipient (a task's answer to a worker) or its block or turn closes | stored target |
| `worker_not_reading` | the worker does not read its doorbell, or a [hold watch ring](how-board-works-hold-watch-details.md) (a ticket comment, or a pull request reply or close) reached no session: after the curator, or for an operator addressee after its operator Spur session; or the recipient session of a [column notice](how-board-works-columns.md#column-notices) does not read it | check the session that was rung (the item names its role), then retry the item | failure | you retry the item, the worker reads it, another worker session is rung as its recipient or its block or turn closes; a hold watch item: you retry or close it, or the task is archived; a column notice item: also when the notice is withdrawn (the task leaves the column or is archived, or `notify` is removed or mode `on` is left) | stored target |
| `answer_author_unavailable` | no live session can take an answer | with a task: comment on it so a live session reads the answer; without: pass it to the asking session yourself; then close the item | attention | you close the item | stored target |
| `inbound_failure` | a chat message could not be applied | check the daemon log, then retry the item | failure | a retry applies it or you close the item | stored target |
| `inbound_gap` | chat messages may be missing | check the conversation for missed messages | failure | you close the item | stored target |
| `board_observation` | any other key | check the task, then close the item | attention | the condition ends or you close the item | stored target |
| `worker_ended` | an agent holding the current non-Done turn ended, any cause, PRs, links aside; also a killed worker without a PR whose ticket is not done; a new item posts a feed line with Close; each complete Spur poll moves its fact time | start a new worker or archive the task; an operator turn: retake it (`board inbox ack`); reviews: start its orchestrator | attention | the turn closes, its holder changes, the task leaves the visit or is archived; a turnless worker: the health flag ends or the ticket is done | stored target |
| `turn` | a turn is yours | listed as its `T…` entry | attention | the turn closes | absent |
| `anomaly` | a live session or turn of the task is stuck, or a worker completed without a [counting PR](how-board-works-done-wrap-up.md#merged-pr-alerts), its ticket not done, and has no current open turn | wait for the answer to `B<n>`, or answer it yourself; listed only when addressed to the curator; otherwise shown as its block | attention | the condition ends (a done ticket ends it even while Spur is blind) or its block closes | stored target |
| `cycle_limit` | the task reached its column's cycle limit | not listed: shown as its block | attention | its block closes | stored target |
| `course_check` | the task keeps returning from a column | wait for the answer to `B<n>`, or answer it yourself; listed only when addressed to the curator or orchestrator; otherwise shown as its block | attention | its block closes | stored target |
| `conversation_waiting` | your conversation waits for a live session | start a session in its Spur project, or close `B<n>` with a reason | attention | a session starts or the block closes | stored target |
<!-- prettier-ignore-end -->
