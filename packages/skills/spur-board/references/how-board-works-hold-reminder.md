# Hold reminder

Part of [Holds](how-board-works-holds.md).

## Reminder to the operator

Once a hold has been open for `thresholds.holdReminderMs` (default 24 hours), the operator gets
one `board_observation` item `hold:<n>`, `<n>` the hold's block number, in `board inbox operator`,
the web Inbox, `board status` items and, with Slack on, the feed:
`<KEY>: on hold since <time> by <author>: <reason>`, linked to the ticket. Every open hold is
reminded, whoever wrote it and whether or not it silences a turn.

- Close, its only action, mutes it until the next whole period since the hold opened; then it is
  raised again as a new item and feed line. An item still open at that mark is replaced so too.
- Close leaves the hold open. When the hold ends (release, turn close, new hold, archive, a new
  comment in a watched ticket, a person's reply in or a close of a watched pull request) the next
  reconcile, within a minute, clears it; a new hold is reminded one period after it opens.
- A merge moves the item to the surviving task with its hold; each open hold a merge leaves on a
  task gets its own item.
- `0` turns the reminder off and clears any open reminder.
