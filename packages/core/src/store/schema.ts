import type {
  Actor,
  ActorId,
  AddresseeRole,
  ArchiveReason,
  BlockOutcome,
  BlockState,
  BlockType,
  ColumnId,
  Config,
  FlowId,
  LinkSource,
  Membership,
  PrLinkState,
  ReviewVerdict,
  RoundStarter,
  SessionEndReason,
  SessionLinkRole,
  SpaceId,
  TOKEN_STATUSES,
  TurnOutcome,
  SubmissionBasis,
  Via,
} from '@spur-board/contracts';
import type { Generated, Insertable, Selectable, Updateable } from 'kysely';

// Row types for `migrations/*.sql`, written by hand. Change them in the same commit as the
// migration that changes a table. Timestamps are ISO-8601 UTC strings, JSON columns are
// strings (read and write them through `parseJson` / `toJson`), flags are 0 or 1 because
// better-sqlite3 does not bind booleans.

type Flag = 0 | 1;

/** A task's tracker: its project's tracker type, or `pr` for a reviews task, keyed by its PR. */
export type TrackerKind = Config['projects'][number]['tracker']['type'] | 'pr';

/** `post_failed`: the sender gave up until the next start; `dead`: superseded or invalid. */
export type OutboxState = 'pending' | 'in_flight' | 'done' | 'post_failed' | 'dead';

/** Delivery of a comment to a gateway conversation. `post_blocked` is reserved for #38. */
export type CommentDeliveryState =
  'pending' | 'delivered' | 'post_failed' | 'post_blocked' | 'superseded';

/** What a conversation is the thread of: a block or a feed line. `digest` is reserved for M2. */
export type ConversationPurpose = 'block' | 'feed_line' | 'digest';

export type ConversationState = 'open' | 'closed';

// `ActorId` (from contracts) types every doer column: `submission.author`, `block.author`,
// `block.unblocked_by`, `comment.author`, `command.actor` and `dismissal.dismissed_by`.

export interface TaskTable {
  id: Generated<number>;
  project: string;
  tracker_kind: TrackerKind;
  tracker_id: string | null;
  key: string;
  membership: Membership;
  archive_reason: ArchiveReason | null;
  column: ColumnId;
  shadow_column: ColumnId | null;
  column_epoch: Generated<number>;
  left_moves: Generated<number>;
  merged_past_gate: Generated<Flag>;
  created_at: string;
  manual_include: Generated<Flag>;
  manual_exclude: Generated<Flag>;
  last_change_at: string | null;
  terminal_at: string | null;
  archive_slot_at: string | null;
  /** When the ticket last went from done to not done (migration 0014); never cleared. */
  reopened_at: string | null;
  /** 1-based place among live tasks of the (project, column), kept dense by migration 0029 triggers. */
  position: Generated<number>;
  /** The task's flow (migration 0033); every task is `dev` until #950. */
  flow: Generated<FlowId>;
  /** Who reviews a reviews task (migration 0035): the agent, or the operator who took it. */
  review_owner: Generated<'agent' | 'operator'>;
  /** The operator asked for one more review round that has not opened yet (migration 0036). */
  round_queued: Generated<Flag>;
}

export interface PrSnapshotTable {
  closed_recheck_at: Generated<string | null>;
  merged_seen_at: Generated<string | null>;
  repo: string;
  number: number;
  head_sha: string;
  head_branch: string;
  state: string;
  draft: Flag;
  mergeable: string | null;
  merge_state: string | null;
  /** JSON. */
  detail: string;
  source: string;
  observed_at: string;
}

export interface TicketSnapshotTable {
  task_id: number;
  status: string;
  assignee: string | null;
  /** JSON. */
  detail: string;
  source: string;
  observed_at: string;
  last_read_at: Generated<string | null>;
}

export interface SessionSnapshotTable {
  id: string;
  spur_project: string;
  branch: string | null;
  pr: string | null;
  /** The state as last observed. */
  raw_state: string;
  /** The smoothed state the board shows. */
  state: string;
  first_seen: string;
  last_seen: string;
  ended_at: string | null;
  end_reason: SessionEndReason | null;
  /** JSON. */
  detail: string;
  source: string;
  observed_at: string;
  /** When a complete poll of `source` first omitted the session; null while it is observed. */
  absent_since: string | null;
  /** When the board first saw `state` in `FINISHED_STATES`; null while it is in another state. */
  finished_at: string | null;
}

/** Only the identity columns for `entity` are set on a link. */
export interface LinkTable {
  id: Generated<number>;
  task_id: number;
  entity: 'pr' | 'session' | 'ticket';
  repo: string | null;
  number: number | null;
  pr_state: PrLinkState | null;
  session_id: string | null;
  role: SessionLinkRole | null;
  source: LinkSource;
  banned: Generated<Flag>;
  created_at: string;
  ticket_key: string | null;
  pr_open: Flag | null;
  /** When a ticket reopen after a merge hid this closed or merged PR link; null while it counts. */
  reopen_hidden_at: string | null;
  /**
   * When the ticket reopened while this PR link was not yet seen merged; a later merged
   * observation with `updatedAt` before it hides the link. Null otherwise.
   */
  reopen_pending_at: string | null;
}

/** A column executor's finished turn at a head commit. No unique key per epoch. */
export interface SubmissionTable {
  id: Generated<number>;
  task_id: number;
  column: ColumnId;
  epoch: number;
  commit_sha: string;
  author: ActorId;
  submitted_at: string;
  note: string | null;
  /**
   * When a left move made this submit stale; null while it counts. Marks are never voided, and a
   * pending submit is voided only when it settles without counting (handed back or superseded).
   */
  voided_at: string | null;
  /**
   * The PR whose fresh head the submit was checked against; null for a submit recorded before
   * migration 0014, which handles feedback on no PR, or for a pending submit made before the
   * board linked a PR (filled in when a poll confirms it).
   */
  pr_repo: string | null;
  pr_number: number | null;
  /**
   * Deadline for a PR to appear for a turn submit accepted before the board could confirm its
   * head; null when not pending (confirmed, or recorded before migration 0021). A pending row is
   * no gate mark until a poll observed after `submitted_at`, or a merged PR's snapshot, confirms
   * the head; a PR seen closed before the submit fails it only past this deadline.
   */
  pending_until: string | null;
  basis: Generated<SubmissionBasis | null>;
  source_sha: Generated<string | null>;
  basis_reason: Generated<string | null>;
  tested_source_id: Generated<number | null>;
  /**
   * For a pending turn submit made while GitHub still showed the head the board had stored before
   * the submit: that head, lowercased. Past `pending_until`, a PR still at it hands the turn back
   * with the `head_mismatch` hint. Null for every other submit and every row before migration 0043.
   */
  stale_head_sha: Generated<string | null>;
}

/** A column executor's turn of one column visit; `seq` counts the turns of the visit. */
export interface TurnTable {
  id: Generated<number>;
  task_id: number;
  column: ColumnId;
  epoch: number;
  seq: number;
  role: AddresseeRole;
  reason: string;
  /** JSON array of `turnHandedSchema` entries: the feedback this turn hands over. */
  handed: string;
  acked_by: ActorId | null;
  acked_at: string | null;
  closed_at: string | null;
  /** Free text in the store, so a new outcome needs no migration; the list is `TURN_OUTCOMES`. */
  closed_reason: TurnOutcome | null;
  created_at: string;
  /** Head commit of the task's PR when the turn opened, lowercase; null without a PR. */
  head_sha: string | null;
  /** The reason of the holder's latest wait; kept after the wait ends for its wake ring. */
  wait_reason: string | null;
  /** When the latest wait started. */
  wait_since: string | null;
  /** When the active wait wakes; null while the turn is not waiting. */
  wait_until: string | null;
  /** When the latest wait ended. */
  wait_ended_at: string | null;
  /** Waits the turn has started, never reset. */
  wait_count: Generated<number>;
  /** Total time the turn's ended waits lasted, in milliseconds, never reset. */
  waited_ms: Generated<number>;
  /** What started the review round; null on every other turn and before migration 0034. */
  started_by: Generated<RoundStarter | null>;
  /** When `review.cancelled` confirmed the stop of a `cancelled` turn (migration 0036); else null. */
  cancel_confirmed_at: Generated<string | null>;
}

/**
 * A review round report of an `agent-review` turn, never changed or deleted. At most one per turn is
 * accepted (`late` 0); a late one is only stored.
 */
export interface ReviewReportTable {
  id: Generated<number>;
  turn_id: number;
  /** Free text in the store; the list is `REVIEW_VERDICTS`. */
  verdict: ReviewVerdict;
  /** Node id or number of the review on GitHub, as reported. */
  review_id: string | null;
  p1: number;
  p2: number;
  p3: number;
  note: string | null;
  /** Lowercase. */
  reported_sha: string;
  late: Flag;
  author: ActorId;
  reported_at: string;
}

export interface BlockTable {
  id: Generated<number>;
  /** Null exactly for a project-level block, which has `project` instead. */
  task_id: number | null;
  type: BlockType;
  reason: string;
  author: ActorId;
  addressee_role: AddresseeRole;
  target_column: ColumnId | null;
  state: BlockState;
  outcome: BlockOutcome | null;
  outcome_reason: string | null;
  repeat_of: number | null;
  unblocked_by: ActorId | null;
  unblocked_at: string | null;
  created_at: string;
  /** Board project of a project-level block; null on a task block. */
  project: string | null;
  /** Spur project an operator conversation is addressed to; null on every other block. */
  addressee_spur_project: string | null;
}

/** The comment watch of a hold opened with `--watch comment`; active while its block is open. */
export interface BlockWatchTable {
  block_id: number;
  /** Opaque tracker gate the adapter last confirmed (A11); core only stores and echoes it. */
  gate: string;
  /** Newest ticket comment when the hold opened; both null when the ticket had none. */
  baseline_id: string | null;
  baseline_at: string | null;
  /** The comment that ended the hold. Untrusted ticket text: only the ring carries it. */
  comment_id: string | null;
  comment_author: string | null;
  comment_at: string | null;
  comment_url: string | null;
  comment_excerpt: string | null;
  created_at: string;
}

/** The pull request watch of a hold opened with `--watch pr-comment`; active while its block is open. */
export interface BlockPrWatchTable {
  block_id: number;
  /** Repository of the watched pull request, in the link's letter case. */
  repo: string;
  number: number;
  /** Newest comment or review (`<kind>:<id>`) when the hold opened; both null when none. */
  baseline_key: string | null;
  baseline_at: string | null;
  /** The entry that ended the hold; all null when a close or merge ended it. */
  end_key: string | null;
  end_kind: 'comment' | 'review' | null;
  end_state: string | null;
  end_author: string | null;
  end_at: string | null;
  end_url: string | null;
  /** Pull request state at the read that ended the hold. */
  end_pr_state: string | null;
  created_at: string;
}

export interface CommentTable {
  id: Generated<number>;
  /** Null for a comment on a project-level block. */
  task_id: number | null;
  block_id: number | null;
  author: ActorId;
  text: string;
  revision: Generated<number>;
  conversation_ref: string | null;
  message_ref: string | null;
  acked_revision: number | null;
  created_at: string;
  /** NULL when the comment is not delivered to a gateway. */
  delivery_state: CommentDeliveryState | null;
}

export interface CommandTable {
  /** The caller, not only its kind: two agents may pick the same `key`. */
  actor: ActorId;
  key: string;
  operation: string;
  fingerprint: string | null;
  /** JSON. */
  result: string;
  at: string;
}

export interface EventTable {
  id: Generated<number>;
  at: string;
  project: string;
  task_id: number | null;
  /** An `EventKind` on write; readers skip kinds they do not know. */
  kind: string;
  actor: Actor;
  /** JSON `{project, session}`, set exactly when `actor` is `agent`. */
  actor_ref: string | null;
  /** JSON. */
  payload: string;
  v: number;
  request_id: string | null;
  /**
   * `web` or `slack` where the daemon received the write; `cli` or `mcp` as the `board` client
   * reported it; NULL otherwise.
   */
  via: Via | null;
}

export interface OutboxTable {
  id: Generated<number>;
  kind: string;
  dedupe_key: string;
  /** JSON. */
  payload: string;
  state: OutboxState;
  attempts: Generated<number>;
  next_at: string;
  last_error: string | null;
  /** JSON, set when the row is done. */
  external_ref: string | null;
  uncertain: Generated<Flag>;
  /** The row this one waits for: it is sent only after the parent is done. */
  parent_outbox_id: number | null;
  /** The first attempt of the current retry window; NULL while the window is suspended. */
  first_attempt_at: string | null;
  /** Earliest possible delivery of this key; never reset after an uncertain send. */
  first_delivery_at: string | null;
  /** Whether the current claimed attempt reached the send-start transaction. */
  attempt_started: Generated<Flag>;
  /** The space the row is delivered in; NULL means the kind's space (`KIND_SPACE`). */
  space: SpaceId | null;
}

/** A gateway conversation, keyed by `(gateway, ref)`. A block may have several. */
export interface ConversationTable {
  ref: string;
  gateway: string;
  space: SpaceId;
  task_id: number | null;
  block_id: number | null;
  purpose: ConversationPurpose;
  state: ConversationState;
  root_message_ref: string;
  after_message_ref: string | null;
  created_at: string;
  closed_at: string | null;
}

/** A failing transport for one `(gateway, space)`; that space's rows wait while it stands. */
export interface TransportHealthTable {
  gateway: string;
  space: SpaceId;
  reason: string;
  since: string;
  /** When the last probe's send started; the next probe waits a minute from it. */
  probe_at: string;
}

/** When the last send into a `(gateway, space)` started; the next one waits the space interval. */
export interface SpaceSlotTable {
  gateway: string;
  space: SpaceId;
  sent_at: string;
}

export interface NotificationTable {
  id: Generated<number>;
  source_key: string;
  kind: 'answer' | 'block' | 'hold_comment' | 'notice' | 'removed' | 'turn' | 'turn_reminder';
  /** Null for a notification on a project-level block. */
  task_id: number | null;
  /**
   * Null exactly for kinds `turn` and `turn_reminder`, which have `turn_id` instead, and for
   * `notice`, a column notice that names only its task and comment (migration 0044).
   */
  block_id: number | null;
  comment_id: number | null;
  revision: number | null;
  role: AddresseeRole;
  author_session: string | null;
  recipient_session: string | null;
  rings: Generated<number>;
  next_at: string;
  last_outbox_id: number | null;
  acked_at: string | null;
  exhausted_at: string | null;
  created_at: string;
  turn_id: number | null;
}

export interface OperatorItemTable {
  id: Generated<number>;
  item_key: string;
  raise_no: number;
  kind: string;
  text: string;
  url: string;
  task_id: number | null;
  block_id: number | null;
  raised_at: string;
  cleared_at: string | null;
  line_outbox_id: number | null;
  fingerprint: Generated<string | null>;
  fact_at: Generated<string | null>;
  source: Generated<string | null>;
  priority: Generated<number | null>;
  /** Normalized event retained for a later explicit retry. */
  inbound_event_json: string | null;
}

export type OperatorTokenStatus = (typeof TOKEN_STATUSES)[number];

export interface OperatorTokenTable {
  id: Generated<number>;
  name: string;
  /** SHA-256 hex of the file secret; the raw secret never reaches the store. */
  hash: string;
  folder: string;
  host: string;
  status: OperatorTokenStatus;
  requested_at: string;
  expires_at: string;
  decided_at: string | null;
  item_id: number;
  /** When the token was approved; revoke keeps it. NULL for a token revoked before migration 16. */
  approved_at: string | null;
  /** When an authenticated call last used the token, written at most once per few minutes. */
  last_used_at: string | null;
}

/** A read-only credential of an external integration; it never authenticates as the operator. */
export interface IntegrationTokenTable extends OperatorTokenTable {
  /** JSON array of the project ids the token may read. */
  projects: string;
  /** When an approved token stops working; null when it has no expiry. */
  valid_until: string | null;
}

export interface DismissalTable {
  item_key: string;
  fingerprint: string;
  dismissed_by: ActorId;
  dismissed_at: string;
}

export interface MetaTable {
  key: string;
  /** JSON. */
  value: string;
}

export interface SourceStateTable {
  source: string;
  initialized: Generated<Flag>;
  last_complete_at: string | null;
  blind_reason: string | null;
  cursor: string | null;
  observed_at: string | null;
  blind_message: string | null;
  /** JSON array of entity refs. */
  gone: Generated<string>;
  budget_remaining: number | null;
  budget_limit: number | null;
  budget_reset_at: string | null;
  /** JSON `DefaultBranchView`, or null until a poll reads the default branch. */
  default_branch: string | null;
  /** `MirrorFailureCode` of the last failed poll of a github-project source, else null. */
  failure_code: string | null;
  failure_message: string | null;
  /** Title of the GitHub Project a github-project source last read completely. */
  project_title: string | null;
}

export interface SourceMissTable {
  source: string;
  ref_key: string;
  /** JSON entity ref. */
  ref: string;
  misses: number;
  gone: Flag;
  outcome: 'ok' | 'not_found' | 'no_access' | null;
  /** Poll start of the latest confirmed missing GitHub Issue since a successful lookup. */
  confirmed_missing_at: Generated<string | null>;
}

/**
 * Ticket keys a source last read for a PR (migration 0022): a candidate index for task add and
 * import, re-checked against the snapshot before linking. Deleted with its snapshot.
 */
export interface PrTicketKeyTable {
  repo: string;
  number: number;
  source: string;
  ticket_key: string;
}

/** A PR comment history a regular poll asked core to hold (A10), per source and PR. */
export interface PrContinuationTable {
  source: string;
  ref_key: string;
  /** Opaque adapter position to read further back from; null at the start of the PR. */
  resume: string | null;
  /** JSON array of PR feedback entries read so far. */
  feedback: string;
}

/** Every table in the store, for `Kysely<Tables>`. */
export interface Tables {
  task: TaskTable;
  pr_snapshot: PrSnapshotTable;
  pr_ticket_key: PrTicketKeyTable;
  ticket_snapshot: TicketSnapshotTable;
  session_snapshot: SessionSnapshotTable;
  link: LinkTable;
  submission: SubmissionTable;
  turn: TurnTable;
  review_report: ReviewReportTable;
  block: BlockTable;
  block_watch: BlockWatchTable;
  block_pr_watch: BlockPrWatchTable;
  comment: CommentTable;
  conversation: ConversationTable;
  command: CommandTable;
  event: EventTable;
  outbox: OutboxTable;
  dismissal: DismissalTable;
  meta: MetaTable;
  source_state: SourceStateTable;
  source_cost: { id: Generated<number>; source: string; at: string; points: number };
  source_miss: SourceMissTable;
  pr_continuation: PrContinuationTable;
  transport_health: TransportHealthTable;
  space_slot: SpaceSlotTable;
  notification: NotificationTable;
  operator_item: OperatorItemTable;
  operator_token: OperatorTokenTable;
  integration_token: IntegrationTokenTable;
}

export type Row<T extends keyof Tables> = Selectable<Tables[T]>;
export type NewRow<T extends keyof Tables> = Insertable<Tables[T]>;
export type RowUpdate<T extends keyof Tables> = Updateable<Tables[T]>;
