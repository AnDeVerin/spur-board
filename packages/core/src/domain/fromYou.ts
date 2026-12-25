import { ITEM_KINDS, type INBOX_SEVERITIES, type StalledReview } from '@spur-board/contracts';
import { createHash } from 'node:crypto';

export type ItemKind = (typeof ITEM_KINDS)[number];
type Severity = (typeof INBOX_SEVERITIES)[number];

/** What `board item retry` does for a kind; `never_sent` and `none` refuse with a hint. */
type RetryAction =
  'requeue_post' | 'restart_ring' | 'reapply_inbound' | 'probe_transport' | 'never_sent' | 'none';

interface ItemPolicy {
  retry: RetryAction;
  /** Whether a raise enqueues a feed line. */
  feed: boolean;
  /** The stored priority when the raise names none. */
  priority: number;
  buttons: 'approve_deny' | 'item';
  /** Whether `reconcileItems` raises and clears the kind from board state. */
  reconciled: boolean;
  /**
   * Whether the item is the ledger of an operator block: its raise opens the block, its clear
   * closes it, and the block, not a feed line, is what the operator sees.
   */
  block: boolean;
  /**
   * How `inbox.operator` marks the kind: `failure` when the board or a connection broke, else
   * `attention` when a decision, answer or other operator action is wanted. A `source:` item is a
   * failure whatever its kind.
   */
  severity: Severity;
}

export const ITEM_POLICY = {
  token_request: {
    retry: 'none',
    feed: true,
    priority: 4,
    buttons: 'approve_deny',
    reconciled: false,
    block: false,
    severity: 'attention',
  },
  post_blocked: {
    retry: 'never_sent',
    feed: true,
    priority: 4,
    buttons: 'item',
    reconciled: false,
    block: false,
    severity: 'attention',
  },
  post_failed: {
    retry: 'requeue_post',
    feed: false,
    priority: 1,
    buttons: 'item',
    reconciled: true,
    block: false,
    severity: 'failure',
  },
  transport_health: {
    retry: 'probe_transport',
    feed: false,
    priority: 1,
    buttons: 'item',
    reconciled: false,
    block: false,
    severity: 'failure',
  },
  answer_undelivered: {
    retry: 'restart_ring',
    feed: false,
    priority: 4,
    buttons: 'item',
    reconciled: false,
    block: false,
    severity: 'failure',
  },
  worker_not_reading: {
    retry: 'restart_ring',
    feed: true,
    priority: 4,
    buttons: 'item',
    reconciled: false,
    block: false,
    severity: 'failure',
  },
  answer_author_unavailable: {
    retry: 'none',
    feed: true,
    priority: 4,
    buttons: 'item',
    reconciled: false,
    block: false,
    severity: 'attention',
  },
  inbound_failure: {
    retry: 'reapply_inbound',
    feed: true,
    priority: 4,
    buttons: 'item',
    reconciled: false,
    block: false,
    severity: 'failure',
  },
  inbound_gap: {
    retry: 'none',
    feed: true,
    priority: 4,
    buttons: 'item',
    reconciled: false,
    block: false,
    severity: 'failure',
  },
  board_observation: {
    retry: 'none',
    feed: true,
    priority: 4,
    buttons: 'item',
    reconciled: true,
    block: false,
    severity: 'attention',
  },
  worker_ended: {
    retry: 'none',
    feed: true,
    priority: 4,
    buttons: 'item',
    reconciled: true,
    block: false,
    severity: 'attention',
  },
  /** A turn whose executor is the operator; `closeTurns` clears it. */
  turn: {
    retry: 'none',
    feed: true,
    priority: 4,
    buttons: 'item',
    reconciled: false,
    block: false,
    severity: 'attention',
  },
  /** A task-scoped condition only the operator can fix; `reconcileItems` owns its block. */
  anomaly: {
    retry: 'none',
    feed: false,
    priority: 4,
    buttons: 'item',
    reconciled: true,
    block: true,
    severity: 'attention',
  },
  /** A task that reached its column's cycle limit; the operator's close resets it. */
  cycle_limit: {
    retry: 'none',
    feed: false,
    priority: 4,
    buttons: 'item',
    reconciled: false,
    block: true,
    severity: 'attention',
  },
  /**
   * A task whose returns from a column reached its course check; the answer to its block, sent to
   * the curator or the operator, resets it.
   */
  course_check: {
    retry: 'none',
    feed: false,
    priority: 4,
    buttons: 'item',
    reconciled: false,
    block: true,
    severity: 'attention',
  },
  /** An operator conversation whose ring waits for a live session of its Spur project. */
  conversation_waiting: {
    retry: 'none',
    feed: false,
    priority: 4,
    buttons: 'item',
    reconciled: true,
    block: false,
    severity: 'attention',
  },
} as const satisfies Record<ItemKind, ItemPolicy>;

/**
 * The `inbox.operator` severity of an item; a blind source's item and a red default branch's
 * item are failures.
 */
export function itemSeverity(kind: ItemKind, key: string): Severity {
  return key.startsWith(SOURCE_KEY) || key.startsWith(DEFAULT_BRANCH_KEY)
    ? 'failure'
    : ITEM_POLICY[kind].severity;
}

/** Key prefixes of the items `reconcileItems` raises about a source, its default branch or a block. */
export const SOURCE_KEY = 'source:';
export const DEFAULT_BRANCH_KEY = 'default-branch:';
export const OPERATOR_BLOCK_KEY = 'operator-block:';
export const BLOCK_KEY = 'block:';
export const CONVERSATION_KEY = 'conversation:';
/** The item of a named-orchestrator column whose untaken turns have no live session to ring. */
export const NO_SESSION_KEY = 'no-session:';
/** The item of a notify column whose column notices have no live session of its Spur project. */
export const NOTICE_NO_SESSION_KEY = 'notice-no-session:';
/** The operator's reminder of an open hold, `hold:<block id>`, raised again each period. */
export const HOLD_KEY = 'hold:';

/** What a no-session item's summary records: its column, Spur project and oldest ringing turn. */
export interface NoSessionSummary {
  project: string;
  column: string;
  spur: string;
  turn: number;
  ringAt: string;
}

/** The stored summary of a no-session item; `parseNoSessionSummary` reads it back. */
export function noSessionSummary(summary: NoSessionSummary): string {
  return `${summary.project} ${summary.column}: turns wait for a live session of Spur project ${summary.spur}; oldest T${String(summary.turn)} since ${summary.ringAt}`;
}

// The Spur project is greedy: it runs to the last `; oldest T<n> since <time>`.
const NO_SESSION_SUMMARY =
  /^(\S+) (\S+): turns wait for a live session of Spur project (.+); oldest T(\d+) since (\S+)$/;

/** The fields `noSessionSummary` wrote, or undefined for other text or an unreadable ring time. */
export function parseNoSessionSummary(text: string): NoSessionSummary | undefined {
  const match = NO_SESSION_SUMMARY.exec(text);
  if (!match) return undefined;
  const [, project = '', column = '', spur = '', turn = '', ringAt = ''] = match;
  if (Number.isNaN(Date.parse(ringAt))) return undefined;
  return { project, column, spur, turn: Number(turn), ringAt };
}
/** The item of a github-rules task whose PR head GitHub has left undecided in External Review. */
export const REVIEW_RULE_KEY = 'review-rule:';
/** The item of a task waiting in External Review with no new external review round for its quietAfterMs. */
export const EXTERNAL_QUIET_KEY = 'external-quiet:';
/** The operator's action on an external-quiet item; its inbox entry and its feed line end with it. */
export const EXTERNAL_QUIET_ACTION =
  'request a new external review round or approve the PR by hand';
/** The items of a stalled review, a reviews task each; `reviewItems` says when each is raised. */
export const REVIEW_WAIT_KEY = 'review-wait:';
export const REVIEW_UNREPORTED_KEY = 'review-unreported:';
export const REVIEW_MISSING_KEY = 'review-missing:';
/** `review-cancel:<taskId>:<turnId>`. */
export const REVIEW_CANCEL_KEY = 'review-cancel:';

/** What the stalled-review item with `key` is about, or undefined for another item's key. */
export function stalledReviewKind(key: string): StalledReview | undefined {
  if (key.startsWith(REVIEW_WAIT_KEY)) return 'wait';
  if (key.startsWith(REVIEW_UNREPORTED_KEY)) return 'unreported';
  if (key.startsWith(REVIEW_MISSING_KEY)) return 'missing';
  return key.startsWith(REVIEW_CANCEL_KEY) ? 'cancel' : undefined;
}

/** The operator's action on a stalled-review item, or undefined for another item's key. */
function stalledReviewAction(key: string): string | undefined {
  switch (stalledReviewKind(key)) {
    case 'wait':
      return 'check the agent-review orchestrator, or take the review over';
    case 'unreported':
      return 'have the session that holds the turn report its review';
    case 'missing':
      return 'check the review on the pull request, then close the item';
    case 'cancel':
      return `check that the reviewer stopped; its orchestrator confirms with board review cancelled T${key.slice(key.lastIndexOf(':') + 1)}`;
    case undefined:
      return undefined;
  }
}

/**
 * The operator's action on a board observation this module names by key: a notice-no-session
 * item or a stalled review; undefined for any other key.
 */
export function keyedObservationAction(key: string): string | undefined {
  if (key.startsWith(NOTICE_NO_SESSION_KEY))
    return 'start a session in the Spur project the item names';
  return stalledReviewAction(key);
}

/** The text of an item's feed line: its text, and for an external-quiet item its action. */
export function itemLineText(item: { item_key: string; text: string }): string {
  return item.item_key.startsWith(EXTERNAL_QUIET_KEY)
    ? `${item.text}: ${EXTERNAL_QUIET_ACTION}`
    : item.text;
}

/** The block an item is about: its ledger block, else the block its key names. */
export function itemBlockRef(item: {
  item_key: string;
  block_id: number | null;
}): number | undefined {
  if (item.block_id !== null) return item.block_id;
  for (const prefix of [OPERATOR_BLOCK_KEY, BLOCK_KEY, CONVERSATION_KEY]) {
    if (!item.item_key.startsWith(prefix)) continue;
    const id = Number(item.item_key.slice(prefix.length));
    return Number.isSafeInteger(id) && id > 0 ? id : undefined;
  }
  return undefined;
}

/** Guards a stored kind: the column is free text and old or hand-written rows may hold others. */
export function isItemKind(kind: string): kind is ItemKind {
  return Object.hasOwn(ITEM_POLICY, kind);
}

/** Whether the kind's feed line and status entry offer Retry. */
export function hasRetryButton(kind: ItemKind): boolean {
  const retry: RetryAction = ITEM_POLICY[kind].retry;
  return (
    retry === 'requeue_post' ||
    retry === 'restart_ring' ||
    retry === 'reapply_inbound' ||
    retry === 'probe_transport'
  );
}

type ReconciledKind = {
  [K in ItemKind]: (typeof ITEM_POLICY)[K]['reconciled'] extends true ? K : never;
}[ItemKind];

/** The kinds `reconcileItems` owns: it clears an active one whose candidate is gone. */
export const RECONCILED_KINDS = ITEM_KINDS.filter(
  (kind): kind is ReconciledKind => ITEM_POLICY[kind].reconciled,
);

type BlockItemKind = {
  [K in ItemKind]: (typeof ITEM_POLICY)[K]['block'] extends true ? K : never;
}[ItemKind];

/** The kinds whose item is the ledger of an operator block. */
export const BLOCK_ITEM_KINDS = ITEM_KINDS.filter(
  (kind): kind is BlockItemKind => ITEM_POLICY[kind].block,
);

export interface ItemCandidate {
  key: string;
  kind: ReconciledKind;
  taskId: number | null;
  summary: string;
  factAt: string | null;
  source: string | null;
  priority: number;
  revision?: string | null;
  /**
   * The text the fingerprint hashes in place of `summary`, when the shown text may change while
   * the item stays the same, so its dismissal holds.
   */
  hashedSummary?: string;
  /** The feed line's link when it is not the task's (or the board's, task-less). */
  url?: string;
}

export function fingerprint(
  candidate: Pick<ItemCandidate, 'key' | 'summary' | 'source' | 'revision' | 'hashedSummary'>,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        candidate.key,
        candidate.hashedSummary ?? candidate.summary,
        candidate.source,
        candidate.revision ?? null,
      ]),
    )
    .digest('hex');
}

/** Stable ordering within priority, then by item identity. */
export function orderItems(items: readonly ItemCandidate[]): ItemCandidate[] {
  return [...items].sort(
    (left, right) => left.priority - right.priority || left.key.localeCompare(right.key),
  );
}
