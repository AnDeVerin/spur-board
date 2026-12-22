import { z } from 'zod';
import {
  ACTORS,
  ADDRESSEE_ROLES,
  ANY_COLUMN_IDS,
  ARCHIVE_REASONS,
  BLOCK_OUTCOMES,
  BLOCK_TYPES,
  COLUMN_IDS,
  DISPATCHER_MODES,
  FLOW_IDS,
  LINK_SOURCES,
  PR_FOUND_BY,
  PR_LINK_STATES,
  REVIEW_VERDICTS,
  ROUND_STARTERS,
  SESSION_END_REASONS,
  SESSION_LINK_ROLES,
  TURN_OUTCOMES,
  TURN_WAIT_OUTCOMES,
  SUBMISSION_BASES,
} from './enums.ts';
import { actorIdSchema, actorPartSchema } from './ids.ts';
import { sessionTransitionSchema } from './adapters.ts';
import { prFactsSchema, REVIEWER_KINDS, sessionFactsSchema, ticketFactsSchema } from './facts.ts';

export const EVENT_KINDS = [
  'head_moved',
  'pr_facts_changed',
  'checks_changed',
  'review_submitted',
  'review_requested',
  'mergeable_changed',
  'pr_state_changed',
  'ticket_status_changed',
  'ticket_facts_changed',
  'session_state_changed',
  'session_facts_changed',
  'spur_unknown_state',
  'link_added',
  'link_removed',
  'task_added',
  'task_archived',
  'task_submitted',
  'task_moved',
  'task_shadow_moved',
  'task_corrected',
  'task_manually_moved',
  'task_mirror_moved',
  'task_reordered',
  'external_round',
  'dispatcher_mode_changed',
  'turn_opened',
  'turn_taken',
  'turn_closed',
  'turn_wait_started',
  'turn_wait_ended',
  'review_reported',
  'review_taken_over',
  'review_round_requested',
  'review_cancel_confirmed',
  'block_opened',
  'block_escalated',
  'block_unblocked',
  'comment_added',
  'comment_edited',
  'comment_deleted',
  'comment_acked',
  'doorbell_rung',
  'doorbell_read',
  'doorbell_undelivered',
  'inbound_failed',
  'inbound_skipped',
  'from_you_raised',
  'from_you_cleared',
  'flag_raised',
  'flag_cleared',
  'operation_denied',
  'token_requested',
  'token_approved',
  'token_denied',
  'token_expired',
  'token_revoked',
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

/** Why a column gate fails, in the order the gates report them. */
export const GATE_REASONS = [
  'no_pr',
  'pr_closed',
  'pr_draft',
  'checks_red',
  'checks_pending',
  'conflict',
  'mergeable_unknown',
  'external_comments',
  'comment_history_incomplete',
  'unresolved_threads',
  'no_submit_on_head',
  'no_review_on_head',
  'not_approved',
  'changes_requested',
  'review_rule_blocked',
  'awaiting_required_reviewers',
  'merge_state_unknown',
  'review_rule_unreadable',
  'not_merged',
] as const;
export type GateReason = (typeof GATE_REASONS)[number];

/** Why the dispatcher moved a task. */
export const MOVE_REASONS = [
  'gate_passed',
  'gate_broken',
  'merged',
  'ticket_done_no_pr',
  'ticket_reopened',
  'mode_changed',
] as const;
export type MoveReason = (typeof MOVE_REASONS)[number];

/**
 * Why the reviews flow moved a task, or its shadow column: a review round is due or the operator
 * asked for one (`review_due`), our latest verdict placed it, our latest verdict was dismissed on
 * the head, no verdict of ours places a reopened PR or a task the operator reviews that leaves
 * Review, Author or Approved (`no_verdict`), or it ended: the agent reported a trivial change it did
 * not review (`skipped`), the PR merged before any review of ours (`merged_before_review`), the
 * request to us was withdrawn or the PR closed (`merged` is in `MOVE_REASONS`).
 */
export const REVIEWS_MOVE_REASONS = [
  'review_due',
  'verdict',
  'approval_dismissed',
  'no_verdict',
  'skipped',
  'merged_before_review',
  'request_withdrawn',
  'closed',
] as const;
export type ReviewsMoveReason = (typeof REVIEWS_MOVE_REASONS)[number];

/**
 * Why a reviews task sits in Done: its PR merged after a review or a skip of ours or before any
 * (`merged_before_review`), closed, the request to us was withdrawn, or the agent skipped a
 * trivial change (`skipped`). Read from the round rules, else the last move into Done, else the PR
 * state; never journaled on its own.
 */
export const REVIEWS_DONE_REASONS = [
  'merged',
  'merged_before_review',
  'closed',
  'request_withdrawn',
  'skipped',
] as const;
export type ReviewsDoneReason = (typeof REVIEWS_DONE_REASONS)[number];

/** Version written to `v` by the current code. */
export const EVENT_VERSION = 1;

const S = z.string().min(1);
const N = z.int().positive();
const from = S.nullable();
const role = z.enum(ADDRESSEE_ROLES);
const prChange = { repo: S, pr: N, from, to: S };
// A check run by name and completion time, as the cancelled-check count identifies it.
const checkRuns = z
  .array(prFactsSchema.shape.checks.element.pick({ name: true, completedAt: true }))
  .optional();

/** `kind` and `projects` are set for an integration token; without `kind` it is an operator token. */
const tokenPayload = z.looseObject({
  name: S,
  kind: z.literal('integration').optional(),
  projects: z.array(S).optional(),
});

// Payloads keep unknown keys, so a field added by a newer writer survives parsing.
export const eventPayloadSchemas = {
  head_moved: z.looseObject(prChange),
  pr_facts_changed: z.looseObject({ facts: prFactsSchema }),
  // `waiting` lists the cancelled check runs inside a right-of-Dev `checksGate` grace window,
  // `confirmed` the ones this poll turned red.
  checks_changed: z.looseObject({ ...prChange, sha: S, waiting: checkRuns, confirmed: checkRuns }),
  review_submitted: z.looseObject({
    repo: S,
    pr: N,
    reviewer: S,
    state: S,
    /** On a reviews task: the operator's own review, not one of the agent's rounds. */
    operatorReview: z.literal(true).optional(),
  }),
  /** A review was asked of the reviews flow's reviewer or team on a PR a dev task holds. */
  review_requested: z.looseObject({ repo: S, pr: N, reviewer: S }),
  mergeable_changed: z.looseObject(prChange),
  pr_state_changed: z.looseObject(prChange),
  ticket_status_changed: z.looseObject({ from, to: S }),
  ticket_facts_changed: z.looseObject({ facts: ticketFactsSchema }),
  session_state_changed: z.looseObject({
    session: S,
    from,
    to: S,
    endReason: z.enum(SESSION_END_REASONS).optional(),
    transition: sessionTransitionSchema.optional(),
  }),
  session_facts_changed: z.looseObject({ facts: sessionFactsSchema }),
  spur_unknown_state: z.looseObject({
    kind: z.enum(['unknown_state', 'unknown_status']),
    value: S,
  }),
  link_added: z.discriminatedUnion('entity', [
    z.looseObject({
      entity: z.literal('session'),
      session: S,
      role: z.enum(SESSION_LINK_ROLES),
      source: z.enum(LINK_SOURCES),
      facts: sessionFactsSchema.optional(),
      reason: S.optional(),
    }),
    z.looseObject({
      entity: z.literal('pr'),
      repo: S,
      pr: N,
      state: z.enum(PR_LINK_STATES),
      source: z.enum(LINK_SOURCES),
      facts: prFactsSchema.optional(),
      reason: S.optional(),
    }),
    z.looseObject({
      entity: z.literal('ticket'),
      ticket: S,
      source: z.enum(LINK_SOURCES),
      reason: S.optional(),
    }),
  ]),
  link_removed: z.discriminatedUnion('entity', [
    z.looseObject({ entity: z.literal('session'), session: S, reason: S.optional() }),
    z.looseObject({ entity: z.literal('pr'), repo: S, pr: N, reason: S.optional() }),
    z.looseObject({ entity: z.literal('ticket'), ticket: S, reason: S.optional() }),
  ]),
  /**
   * A task joined the board. A reviews task names its pull request, how it was found and whose
   * request found it; `reopened` marks its return when the pull request reopens. A reviews task
   * the board archived from Done and revived carries the column the round rules give and their
   * `reason`; a first addition, and a revival journaled by an older version, has none. A revival
   * for a due round also carries what started the round.
   */
  task_added: z.looseObject({
    column: z.enum(ANY_COLUMN_IDS),
    repo: S.optional(),
    pr: N.optional(),
    foundBy: z.enum(PR_FOUND_BY).optional(),
    requestedFrom: z.looseObject({ kind: z.enum(REVIEWER_KINDS), id: S }).optional(),
    reopened: z.literal(true).optional(),
    reason: z.enum(REVIEWS_MOVE_REASONS).optional(),
    startedBy: z.enum(ROUND_STARTERS).optional(),
  }),
  task_archived: z.looseObject({ reason: z.enum(ARCHIVE_REASONS) }),
  task_submitted: z.looseObject({
    basis: z.enum(SUBMISSION_BASES).optional(),
    from: S.optional(),
    testedOrigin: S.optional(),
    reason: S.optional(),
    turn: S.optional(),
    /** The turn's column: a dev column, or `agent-review` for a reviews-flow turn. */
    column: z.enum(ANY_COLUMN_IDS),
    /** Absent for a submit without a commit: a turn outside Dev on a task with no linked PR. */
    sha: S.optional(),
    /** The head was confirmed by the board's newest poll; GitHub did not answer the submit. */
    confirmedByPoll: z.literal(true).optional(),
    /** The board accepted the submit before it could confirm the head; it confirms it on a later poll. */
    pending: z.literal(true).optional(),
    /** A pending submit settled without a turn: its PR merged at this head, not at `sha`. */
    supersededByMerge: S.optional(),
  }),
  /** A move of either flow: a reviews move carries reviews columns and a reviews reason. */
  task_moved: z.looseObject({
    from: z.enum(ANY_COLUMN_IDS),
    to: z.enum(ANY_COLUMN_IDS),
    turn: S.optional(),
    block: S.optional(),
    reason: z.enum([...MOVE_REASONS, ...REVIEWS_MOVE_REASONS]).optional(),
    gate: z.array(z.enum(GATE_REASONS)).optional(),
    /** Number of review findings a return sent, when the returner gave it. */
    findings: z.int().min(0).optional(),
    /** The merged PR a `merged` move was decided by; absent on other and older moves. */
    repo: S.optional(),
    pr: N.optional(),
  }),
  /** A shadow move of either flow: reviews moves carry reviews columns and reasons. */
  task_shadow_moved: z.looseObject({
    from: z.enum(ANY_COLUMN_IDS),
    to: z.enum(ANY_COLUMN_IDS),
    reason: z.enum([...MOVE_REASONS, ...REVIEWS_MOVE_REASONS]),
    gate: z.array(z.enum(GATE_REASONS)).optional(),
    courseCheck: z.literal(true).optional(),
  }),
  task_manually_moved: z.looseObject({
    from: z.enum(COLUMN_IDS),
    to: z.enum(COLUMN_IDS),
    reason: S,
  }),
  task_mirror_moved: z.looseObject({
    from: z.enum(COLUMN_IDS),
    to: z.enum(COLUMN_IDS),
    source: S,
    /** Only the shadow column moved; `from` and `to` are shadow positions. */
    shadow: z.literal(true).optional(),
  }),
  /** An operator moved the task inside its column order; `from` and `to` are 1-based places. */
  task_reordered: z.looseObject({ column: z.enum(COLUMN_IDS), from: N, to: N }),
  /** An external change request on a new PR head while the task is in Dev: one course-check round. */
  external_round: z.looseObject({ repo: S, pr: N, head: S, reviewer: S }),
  task_corrected: z.looseObject({
    from: z.enum(COLUMN_IDS),
    to: z.enum(COLUMN_IDS),
    reason: S,
    shadow: z.boolean(),
  }),
  /** `flow` is the flow whose mode switched; a line without it, written before flows, is dev. */
  dispatcher_mode_changed: z.looseObject({
    from: z.enum(DISPATCHER_MODES),
    to: z.enum(DISPATCHER_MODES),
    flow: z.enum(FLOW_IDS).optional(),
  }),
  /**
   * `addressee` is the turn's executor; an empty `reason` is kept rather than refused. `column` is
   * a dev column, or `agent-review` for a reviews-flow turn.
   */
  turn_opened: z.looseObject({
    turn: S,
    column: z.enum(ANY_COLUMN_IDS),
    addressee: role,
    reason: z.string(),
    /** What started the review round; absent on a turn that is none and on older lines. */
    startedBy: z.enum(ROUND_STARTERS).optional(),
  }),
  turn_taken: z.looseObject({ turn: S, taker: actorIdSchema }),
  turn_closed: z.looseObject({ turn: S, outcome: z.enum(TURN_OUTCOMES) }),
  /** `until` is when the board wakes the holder; `waits` counts the turn's waits so far. */
  turn_wait_started: z.looseObject({ turn: S, reason: S, until: S, waits: N }),
  turn_wait_ended: z.looseObject({
    turn: S,
    outcome: z.enum(TURN_WAIT_OUTCOMES),
    waitedMs: z.int().min(0),
    waits: N,
  }),
  /**
   * A review round report of turn `turn` on commit `sha`. A `late` one is only stored: the turn was
   * closed, the flow did not run, or `sha` was not the board's head.
   */
  review_reported: z.looseObject({
    turn: S,
    sha: S,
    verdict: z.enum(REVIEW_VERDICTS),
    p1: z.int().min(0),
    p2: z.int().min(0),
    p3: z.int().min(0),
    late: z.boolean(),
    reviewId: S.optional(),
    note: S.optional(),
  }),
  /** The operator took a reviews task over; `turn` is the taken turn this cancelled. */
  review_taken_over: z.looseObject({ reason: S, turn: S.optional() }),
  /** The operator asked for a round; a `queued` one opens once `turn`, the running one, ends. */
  review_round_requested: z.looseObject({ queued: z.boolean(), turn: S.optional() }),
  /** The orchestrator confirmed that the reviewer of cancelled turn `turn` stopped. */
  review_cancel_confirmed: z.looseObject({ turn: S }),
  block_opened: z.looseObject({ block: S, type: z.enum(BLOCK_TYPES), addressee: role }),
  block_escalated: z.looseObject({ block: S, from: role, to: role, reason: S.optional() }),
  block_unblocked: z.looseObject({
    block: S,
    outcome: z.enum(BLOCK_OUTCOMES),
    reason: S.optional(),
  }),
  comment_added: z.looseObject({
    comment: S,
    addressee: role,
    /** The comment this one copies; an edit of that comment is applied to the copy too. */
    forwardedFrom: S.optional(),
  }),
  comment_edited: z.looseObject({ comment: S, revision: N, clarification: z.boolean() }),
  comment_deleted: z.looseObject({ comment: S }),
  comment_acked: z.looseObject({ comment: S, revision: N.optional() }),
  doorbell_rung: z.looseObject({ doorbell: S, addressee: role, attempt: N }),
  doorbell_read: z.looseObject({ doorbell: S }),
  doorbell_undelivered: z.looseObject({ doorbell: S, reason: S }),
  inbound_failed: z.looseObject({ gateway: S, reason: S }),
  inbound_skipped: z.looseObject({ gateway: S, reason: S }),
  from_you_raised: z.looseObject({ item: S, rule: S.optional() }),
  from_you_cleared: z.looseObject({ item: S }),
  flag_raised: z.looseObject({ flag: S, session: S.optional() }),
  flag_cleared: z.looseObject({ flag: S, session: S.optional() }),
  operation_denied: z.looseObject({ operation: S, reason: S }),
  token_requested: tokenPayload,
  token_approved: tokenPayload,
  token_denied: tokenPayload,
  token_expired: tokenPayload,
  token_revoked: tokenPayload,
} satisfies Record<EventKind, z.ZodType>;

export type EventPayload<K extends EventKind> = z.output<(typeof eventPayloadSchemas)[K]>;

/**
 * One journal line. `payload` is checked against the schema for `kind` by `parseEvent`.
 * `actorRef` names the agent (its spur project and session) and is set only when `actor` is
 * `agent`. Both parts are non-empty and use only letters, digits, `.`, `_` and `-`, so the pair
 * encodes into one `ActorId`. `requestId` links the event to the command that caused it.
 */
export const eventEnvelopeSchema = z
  .object({
    id: S,
    at: z.iso.datetime(),
    project: S,
    taskId: S.optional(),
    kind: z.enum(EVENT_KINDS),
    actor: z.enum(ACTORS),
    actorRef: z.object({ project: actorPartSchema, session: actorPartSchema }).optional(),
    requestId: S.optional(),
    payload: z.unknown(),
    v: z.int().min(1),
  })
  .superRefine((event, ctx) => {
    if (event.actor === 'agent' && event.actorRef === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['actorRef'],
        message: 'actorRef is required when actor is agent',
      });
    } else if (event.actor !== 'agent' && event.actorRef !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['actorRef'],
        message: `actorRef is set only when actor is agent, not ${event.actor}`,
      });
    }
  });
export type EventEnvelope = z.output<typeof eventEnvelopeSchema>;

export type JournalEvent = {
  [K in EventKind]: Omit<EventEnvelope, 'kind' | 'payload'> & {
    kind: K;
    payload: EventPayload<K>;
  };
}[EventKind];

export type ParsedEvent =
  | { status: 'ok'; event: JournalEvent }
  | { status: 'skipped'; kind: string }
  | { status: 'invalid'; error: z.ZodError };

function isEventKind(kind: string): kind is EventKind {
  return (EVENT_KINDS as readonly string[]).includes(kind);
}

/** Parses one journal line. A kind this code does not know is skipped, not an error. */
export function parseEvent(raw: unknown): ParsedEvent {
  if (typeof raw === 'object' && raw !== null && 'kind' in raw) {
    const { kind } = raw;
    if (typeof kind === 'string' && !isEventKind(kind)) return { status: 'skipped', kind };
  }
  const envelope = eventEnvelopeSchema.safeParse(raw);
  if (!envelope.success) return { status: 'invalid', error: envelope.error };
  const payload = eventPayloadSchemas[envelope.data.kind].safeParse(envelope.data.payload);
  if (!payload.success) {
    return {
      status: 'invalid',
      error: new z.ZodError(
        payload.error.issues.map((issue) => ({ ...issue, path: ['payload', ...issue.path] })),
      ),
    };
  }
  // The kind and its payload were checked together above; TS cannot correlate them.
  const event = { ...envelope.data, payload: payload.data } as JournalEvent;
  return { status: 'ok', event };
}
