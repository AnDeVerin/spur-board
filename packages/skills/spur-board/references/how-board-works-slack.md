# Slack now

## Slack now

`slack.channels.feed`: curator answers and operator items,
except delivery/health items and the block items: anomaly, cycle limit,
course check and conversation waiting. A block addressed to you by others
gets a feed line once its thread is out, unless `slack.feedLines.operatorBlock` is `false`;
the line links the thread, or comes without the link when the thread post fails for good.
A thread blocked as a secret gets a blocked-post item, which takes the line's place. A reply
in the thread answers a question block; on another block type it is not processed
and raises an item, unless it is the close reply below. Close on that line closes
the block without an answer, as your unblock with the reason
`closed by the operator from the feed`; on an already closed block it only clears the
line. Every block line says what Close
does above the block's reason. An `external-quiet:` item line
ends with its inbox action.
With `flows.reviews.mode: on` the feed also gets one line per
[reviews](how-board-works-reviews.md) event: a round report, the end of a task with its
reason, `merged before review`, and a new commit that moves a task out of `approved`
because a review is due again: to `agent-review`, or to `yours` on a task you review,
where no agent round opens. A new request or a round you asked for gives no new-commit
line. `shadow` sends none, and no such line needs an action. A round report reads
`Review (<round>) on <sha7>: <verdict> (P1 <n>, P2 <n>, P3 <n>).` and lists only
counts above 0, with no brackets when none is: `Review (1) on <sha7>: approve.` or
`Review (1) on <sha7>: skipped.` A late report ends with `Late report.`
`slack.feedLines` switches off the curator answer, `spur-board is live`, round report,
ended (`merged before review` included) and new-commit lines; all are sent by default.
Each of these set to `false` is never queued and nothing else changes.
`slack.feedLines.operatorBlock: false` drops the line of a block addressed to you by
others while its thread is out; the line still comes, without the link, when the thread
post fails for good or the thread is dropped.
A reply of only `close`, `✅` or `:white_check_mark:` in that block's thread then closes
the block, a question or another type, without an answer, as your unblock with the reason
`closed by the operator in the thread`. The line rule applies to blocks raised after the
next start; from that start the close reply works in the thread of every open block
addressed to you by others, an earlier one included. Anomaly, cycle limit and course check
blocks keep their own thread handling. Other item lines with Close are always sent.
`slack.channels.reviews`, optional: every feed line of a reviews task goes there
instead, item lines with Close and Retry included, which work there as in the feed.
Taskless and dev task lines stay in the feed. It applies from the next start; a line
posted earlier is still edited where it was posted, and with the key removed, unsent
lines go to the feed. Remove the key before a rollback to a release without it.
`slack.channels.orchestrators`: block threads addressed to the operator by
others. Answer in the existing block thread. A later reply on an answered
block is a follow-up, the same as `board followup`.
With `slack.systemBlocksInFeed` set to `true`, Board posts the threads of blocks it raises
itself for you (anomaly, cycle limit, course check) in the feed instead, or in `slack.channels.reviews`
for a reviews task when that key is set: first message, replies and close. Answer in
that thread as in orchestrators; a new feed message still starts nothing. Blocks raised by
an agent and conversations stay in orchestrators. A thread stays in the channel it was
opened in; with `slack.channels.reviews` removed, a thread not yet posted there goes to
the feed. It applies from the next start; remove the key before a rollback to a release
without it.
Board closes a block thread with a ✅ reaction on its first message and a
`resolved: <outcome> (<actor>)` line. With `slack.closingLine` set to `false` it drops the
line in every block thread, conversations and anomaly, cycle limit and course check blocks
included; the reaction, the block history and the task output stay the same. The reaction is Board's mark,
not the `✅` close reply above. A thread first seen after its block closed still gets the
line once. It applies from the next start; remove the key before a rollback to a release
without it.

## Slack addressing

With a `projects[].spurProjects[].shortName`, `spurProjects[].shortName` or
board-wide operator, a new operator message in
`slack.channels.orchestrators` starts a conversation. A leading registered
`@shortName` selects that Spur project and is stripped. With absent or unknown
leading name, complete text, retaining any
unknown prefix, goes to `slack.defaultAddressee`, else board-wide operator, else
first project with an operator; else Board replies once with the valid prefixes.
Middle mentions or Slack `<@U…>` address nobody; unknown names cause no lookup
error. The operator checks short-name collisions with workspace names.
A task key after the prefix attaches it.

Read `board inbox`; reply via `board answer`. While an operator conversation is open, each
operator reply in its thread rings the addressee again; a reply that is only `close` (or a ✅
emoji as the message text) closes it without ringing. Later replies are recorded and ring nobody.
Replies use `projects[].spurProjects[].displayName` and `icon`, top-level ones too,
else project name and the icon of the author's role on the block's task: orchestrator only on its
column's task, else curator or worker; `board` for operator. No session:
`board status` lists it as waiting.
