# Board observation items

Part of [Operator inbox items](how-board-works-inbox.md).

## Item kinds

<!-- prettier-ignore-start -->
| Kind | Condition | Action | Severity | Clears when | URL |
| --- | --- | --- | --- | --- | --- |
| `board_observation` `source:` | a source is blind. Stale Spur shows path, elapsed time and limit if its latest poll timed out | for a Spur timeout, check tracked session count and host load. Otherwise follow the item's guidance | failure | reads resume. Dismissed timeouts stay closed across recovery | GitHub or Jira REST docs if applicable |
| `board_observation` `default-branch:` | the default branch is red; [how it is read](how-board-works-observation-rules.md#red-default-branch). Off: `watchDefaultBranch: false` | open the run, then fix or revert | failure | green, including after a rerun | run or status target, kept after handling |
| `board_observation` `pr-outcome:` | a linked PR closed unmerged or vanished | check the PR, then close the item or archive the task | attention | the PR is seen again or you close the item; unlinking does not clear it | stored target |
| `board_observation` `lookup:` | the ticket lookup failed | check the tracker ticket, then close the item or archive the task | attention | a lookup succeeds or you close the item | stored target |
| `board_observation` `operator-block:` | a block waits for you; never for a hold | not listed: shown as its block | attention | the block closes, also via Close on its feed line or, with `slack.feedLines.operatorBlock: false`, a `close` reply in its thread | stored target |
| `board_observation` `block:` | a block waits for its addressee; never for a hold | answer `B<n>` if it is a question, or close it with a reason; listed only when the block is not addressed to you; otherwise shown as its block | attention | the block closes | stored target |
| `board_observation` `hold:` | a hold has been open for a whole `thresholds.holdReminderMs` (default 24 h), raised again at each further multiple; [details](how-board-works-hold-reminder.md) | check the ticket; release `B<n>` with a reason once the answer is in, or close the item to mute it until the next reminder | attention | the hold ends; Close mutes it until the next multiple | the ticket |
| `board_observation` `filter:` | the ticket left the tracker filter but work is live | return the ticket to the filter, or finish or unlink the linked work (`board unlink <task> --pr <pr> --reason <reason>`) | attention | the ticket is back in the filter or no linked open PR or live session is left | stored target |
| `board_observation` `health:` | health flag. A newly observed merge can defer new idle alerts. Open alerts can remain. [Timing](how-board-works-done.md#merged-pr-alerts) | check Spur; replace a vanished worker or archive the task | attention | flag ends, vanished worker's ticket is done, or idle task enters Done | stored target |
| `board_observation` `no-session:` | untaken turns in a named-orchestrator column have no recipient for `noRecipientAfterMs` (default 10 min); [timing](how-board-works-observation-rules.md#turns-without-a-session) | start a session in `<spur>` or ack its turns (not `agent-review`: `takeover_required`) | attention | a recipient appears or the turns are taken or closed | stored target |
| `board_observation` `review-rule:` | under `github-rules`, an External Review task whose head GitHub left undecided 30 min, or blocks with every thread resolved, approval in place, no reviewer awaited, column unbound (at once; threads return it to Dev); [details](how-board-works-observation-rules.md#review-rule-items) | check the PR and rules: update the branch, let the token read rules or wait, then close it | attention | the head is decided otherwise, gets its own reason or is replaced, or the task leaves | stored target |
| `board_observation` `external-quiet:` | a task with an open PR sat in External Review past its `quietAfterMs` with no new external review round; held while GitHub is blind or stale | request a new external review round or approve the PR by hand | attention | a new external review or head, or the task leaves | stored target |
| `board_observation` `review-wait:` | a due review round nobody started for `waitAfterMs` ([all four](how-board-works-observation-rules.md#stalled-reviews)) | check the `agent-review` orchestrator or take the review over | attention | a round starts or none is due | stored target |
| `board_observation` `review-unreported:` | a verdict of ours (not a comment) stands on GitHub in a running round with no report for `waitAfterMs` | have the turn holder report it | attention | it is reported or the round ends | stored target |
| `board_observation` `review-missing:` | a report names a review GitHub does not show on the pull request, by its id, after a complete poll | check the review on the PR, then close the item | attention | GitHub shows it | stored target |
| `board_observation` `review-cancel:` | a cancellation unconfirmed for `cancelAfterMs` | check the reviewer stopped; its orchestrator confirms | attention | it is confirmed or the task is archived | stored target |
<!-- prettier-ignore-end -->
