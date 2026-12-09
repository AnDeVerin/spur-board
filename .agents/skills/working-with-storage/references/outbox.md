# State, journal and outbox

## State, journal and outbox

- A state change, the `event` rows that describe it and the `outbox` rows for its side effects go
  in one transaction. A state change is any write to the board's tables: a `pr_snapshot`,
  `ticket_snapshot` or `session_snapshot` upsert, a `block`, `comment`, `submission` or `command`
  row. A crash between two transactions would leave one without the other.
- A side effect (a message, a call to GitHub) is never performed inside `fn`: it is recorded as
  an `outbox` row, and the sender does the IO after commit. So a rollback has nothing to undo.
- Write outbox rows only through the producers in `packages/core/src/app/outbox.ts`, with the
  caller's `trx`. A new kind gets its payload schema, `KIND_SPACE` and `KIND_PRIORITY` entries
  there; the space comes from the kind, never from the payload. The one exception is the
  stored `outbox.space`, set at insert (`rowSpace` in `packages/core/src/app/outbox.ts`): a
  `feed.line` of a reviews-flow task goes to `reviews` while `slack.channels.reviews` is set, a
  `feed.line.edit` copies its line's space, and a start without the channel moves unsent
  reviews lines back to the feed (`rehomeReviewsRows` in `packages/core/src/app/sender.ts`).
  With `slack.systemBlocksInFeed`, a system block's `conversation.open` goes to `feed`, or to
  `reviews` for a reviews-flow task while that channel is set. A reply or close takes the space
  of the thread it posts to, as the sender aims it: the registered block thread of its
  `targetConversation` (`orchestrators` stored as NULL), else its parent's space, else its
  block's open row's. A start without the reviews channel moves an unsent reviews open
  to `feed` with the unsent replies and closes chained under it that name no
  `targetConversation`; a row aimed at a registered thread, or under a posted or aimed row,
  keeps `reviews`.
- A row that must follow another (reply, close, edit) sets `parent_outbox_id` to the thread's
  latest row; none is written under a dead one. A conversation row retired as `slack off` by a
  start without Slack (`retireGatewayRows` in `packages/core/src/app/sender.ts`) is not the
  latest: a later reply or close follows the last row before it (`notRetired` in
  `packages/core/src/app/outbox.ts`). A row under a dead parent dies `superseded`,
  except a `feed.line` under its block's dead or `post_failed` `conversation.open` while the
  block is still open: it loses the parent and posts without the thread link
  (`detachAbandonedThreads` in `packages/core/src/app/sender.ts`; it finds the block by the
  thread's dedupe key). A `feed.line.edit` written
  before its line is sent means the item was cleared: the sender
  cancels both. A gateway row with `uncertain=1` is never cancelled as stale (it may be posted):
  it goes with `maybeSent`, then its dependents.
- A doorbell's delivered ring count lives in `notification`, not `outbox.attempts`: transport
  retries reuse the same outbox row. Due rings are reconciled by their own job
  (`reconcileDueDoorbells` in `packages/core/src/app/doorbells.ts`), not in the claim transaction,
  and the sender rechecks their recipient before send.
- A doorbell retries for 30 min from its first attempt. A Spur rejection or the end of the window
  kills that ring; it ends the notification only while the ring is still its `last_outbox_id`
  (`ringUndelivered` in `packages/core/src/app/doorbells.ts`,
  `packages/core/test/app/doorbell.test.ts`).
  Archive cancels any ring that is not in flight, uncertain or not.
- A claimed feed line is rechecked against its operator item before send. If the item cleared and
  delivery has not started, cancel the line and its edit; uncertain lines recover before editing.
  Before that recheck the sender expires a lapsed token request of the item (`expireTokenOfItem`
  in `packages/core/src/app/tokens.ts`), so a late expiry sweep never posts its approval line.
- Each claim first returns rows a failed tick left `in_flight`, as `recover()` does at start
  (`releaseOrphans` in `packages/core/src/app/sender.ts`).
- Retries, the per-space limit and transport health belong to the sender
  (`packages/core/src/app/sender.ts`); it calls the gateway between its two transactions,
  never inside one (`packages/core/test/app/delivery.test.ts`, `describe('tick')`;
  `packages/core/test/app/outbox.restart.test.ts`).
- Read sender send stamps after taking the transaction's write lock; a queued writer can wait
  behind another send (`packages/core/src/app/sender.ts`,
  `packages/core/test/app/delivery.test.ts`, `describe('transport health')`).
- Write `event` rows only through `emit` (`packages/core/src/app/board-utils.ts`); lint
  `journalInsertBan` in `eslint.config.js` refuses any other `insertInto('event')` in core or
  daemon sources. `emit` sets `request_id` to the key of the `withCommandKey` scope around it
  (opened by `replayOperation` and inbound `recordFailure`), or null outside one (observation,
  ticks). It sets `via` from the `withVia` scope the same way: `'slack'` in inbound `applyUser`,
  `applyGap` and `reapply` whoever the actor, `'web'` from the web listener, `'cli'` or `'mcp'`
  from the agent API's `x-board-via` header, else null (older clients, ticks). Never call a job `trigger()` or start detached work inside a
  command or a `withVia` scope: it inherits the scope, and the scheduler chains later runs from it,
  so every later scheduled run would carry that key or `via`.
- Event kinds and payloads follow `working-with-contracts`. JSON columns are read and written
  through `parseJson` / `toJson`.
- In SQL, a lookup over the thread rows of every block reads a payload field through `payloadField`
  (`packages/core/src/app/outbox.ts`): `json_extract` throws on a payload that is not JSON, and
  one such row would fail the transaction of an unrelated close or claim
  (`packages/core/test/app/items.test.ts`, "with an unreadable thread row").
- A column that records who did something holds an `ActorId` (`packages/core/src/store/schema.ts`):
  `operator`, `system`, or agent:project/session for an agent. Never write the bare kind there.
  This covers `submission.author`, `block.author`, `block.unblocked_by`, `comment.author`,
  `command.actor` and `dismissal.dismissed_by`. The `event` table is the exception: `actor` holds
  the kind and `actor_ref` the project and session.
