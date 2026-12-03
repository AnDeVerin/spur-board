# Task history

## Task history

`board task history <task>` lists the task's journal events oldest first by
time; events at one time keep journal order. Each names who acted and its channel
(`via`): `web` or `slack` where the daemon received the write, `cli` or `mcp` as
the client reported it; scheduled work and older clients have none. The summary
says what changed:

| Event                                                               | Summary                                                                                                                                                         |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_state_changed`                                             | `Session <id>: <from> → <to>`, plus `, ended (killed)` and the like                                                                                             |
| `checks_changed`                                                    | `Checks on <repo>#<n>: 2 failed: <names>`, else `3/4 green, 1 pending`; then `<names> cancelled, now counts as red`, `<names> cancelled, waiting for a new run` |
| `head_moved`                                                        | `New head <sha7> on <repo>#<n>`                                                                                                                                 |
| `mergeable_changed`, `pr_state_changed`                             | `Mergeable on <ref>: <from> → <to>`, `PR <ref>: <from> → <to>`                                                                                                  |
| `ticket_status_changed`                                             | `Ticket status: <from> → <to>`                                                                                                                                  |
| `review_submitted`                                                  | `Review by <reviewer> on <ref>: <state>`; on a reviews task yours adds `, the operator's own review`                                                            |
| `review_requested`                                                  | `Review requested from <reviewer> on PR <ref>: the pull request stays on this task`, on a dev task, once per PR                                                 |
| `review_reported`                                                   | `Review report T<n> on <sha7>: <verdict>, P1 <n>, P2 <n>, P3 <n>, accepted — <note>`, `late` instead of `accepted` when only stored                             |
| `review_taken_over`                                                 | `Review taken over by the operator: <reason>`, with `, T<n> cancelled` before `:` when a round ran                                                              |
| `review_round_requested`                                            | `Review round asked for by the operator`, or `Review round queued by the operator behind T<n>`                                                                  |
| `review_cancel_confirmed`                                           | `Reviewer of cancelled turn T<n> confirmed stopped`                                                                                                             |
| `external_round`                                                    | `External change request by <reviewer> on <ref> at <sha7>: a course-check round`                                                                                |
| `task_moved`                                                        | `Moved <from> → <to>: <reason> (<gates>)`; `merged` adds `(PR <ref>)`; `skipped: trivial change`; a reviews move into `done` names why it ended                 |
| `task_manually_moved`                                               | `Manually moved <from> → <to>: <reason>`; actor and channel name the operator write                                                                             |
| `task_mirror_moved`                                                 | `Mirror moved <from> → <to>: <source>`, `(shadow mode)` before `:` when only the shadow column moved; actor `system`                                            |
| `task_shadow_moved`                                                 | `Would move <from> → <to> (shadow mode): <reason> (<gates>)`                                                                                                    |
| `pr_facts_changed`, `session_facts_changed`, `ticket_facts_changed` | `PR <ref>:`, `Session <id>:` or `Ticket <key>:` with up to 3 changes and `+N more`; `first observed` the first time                                             |
| `block_*`, `comment_*`, `doorbell_*`                                | the ID with its addressee, outcome, revision or reason                                                                                                          |
| `turn_opened`, `turn_taken`, `turn_closed`                          | executor, taker, outcome; a review round adds `(request)`, `(re_request)`, `(new_commit)` or `(operator)`                                                       |
| `turn_wait_started`, `turn_wait_ended`                              | `Turn T<n> waits until <until>: <reason>`, `Turn T<n> wait ended: <outcome>`                                                                                    |

`turn_closed` names the operator as actor when an operator's submit, return or
take-over of a reviews task (outcome `cancelled`) closed the turn; every other close
names `system`.

`task_reordered` is journaled but not listed in History.

A `merged` move names the merged PR that decided it, conflict-linked included: History adds
`(PR <ref>)`, and `board task <KEY> --why` gives the move a `pr` field. Moves journaled before the
Board recorded the PR show neither, nor do moves of a reviews task.

A review of your account on a reviews task is marked as yours only when, as the Board first
reads it, no report names it, no running round awaits its report and no cancellation waits for its
confirmation.

Checks count the required ones, else all but skipped. With `checksGate` right of
Dev, a check that still reads cancelled after workflow run selection counts as
pending until the second complete poll after its sighting turns it red. That
poll adds one checks row. See [how checks affect a submit](how-board-works-waits.md).

A facts row leaves out what other rows say (head, checks, PR state, mergeability, reviews,
ticket status) and update and activity times; with nothing else changed it is
not shown.

Manual move event payloads and `board task <KEY> --why` move text preserve the literal
reason. History summaries normalize whitespace to one line and display plain text;
markup-like text is never interpreted as HTML or a Slack mention.
