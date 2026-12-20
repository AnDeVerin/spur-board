import type { PrFacts, PrReviewRule } from '@spur-board/contracts';
import { z } from 'zod';

/** How long the facts of an open PR may be re-emitted before a full read. */
export const OPEN_REFRESH_MS = 900_000;
/** How long the facts of a merged or closed PR may be re-emitted before a full read. */
export const CLOSED_REFRESH_MS = 21_600_000;

const counted = <T extends z.ZodType>(node: T) =>
  z.object({ totalCount: z.int().nonnegative(), nodes: z.array(node) });
// Every field the fingerprint compares; vendor enums stay strings, so an unknown value still
// parses and only forces a full read.
const indexAliasWire = z.object({
  pullRequest: z.object({
    number: z.int().positive(),
    updatedAt: z.string(),
    state: z.string(),
    isDraft: z.boolean(),
    mergeable: z.string(),
    mergeStateStatus: z.string(),
    headRefOid: z.string(),
    // Selected only for a source of a github-rules project: a new review decision forces a full
    // read, which carries the review rule.
    reviewDecision: z.string().nullish(),
    // Each check by name and state: a SUCCESS rollup also covers skipped checks. A newer run may
    // not list such a check yet, so only a full read shows it pending. `isRequired` is not read.
    statusCheckRollup: z
      .object({
        state: z.string(),
        contexts: counted(
          z.union([
            z.object({
              __typename: z.literal('CheckRun'),
              name: z.string(),
              status: z.string(),
              conclusion: z.string().nullable(),
              completedAt: z.string().nullable(),
            }),
            z.object({
              __typename: z.literal('StatusContext'),
              context: z.string(),
              state: z.string(),
            }),
          ]),
        ),
      })
      .nullable(),
    reviews: counted(
      z.object({ id: z.string(), state: z.string(), lastEditedAt: z.string().nullable() }),
    ),
    reviewThreads: counted(z.object({ isResolved: z.boolean() })),
    reviewRequests: counted(
      z.object({
        requestedReviewer: z
          .object({
            __typename: z.string(),
            login: z.string().optional(),
            slug: z.string().optional(),
          })
          .nullable(),
        asCodeOwner: z.boolean(),
      }),
    ),
    comments: counted(z.object({ id: z.string() })),
    // The comment updated last: an edit moves it even when the comment count does not change.
    edited: z.object({ nodes: z.array(z.object({ id: z.string(), updatedAt: z.string() })) }),
    // Selected only for a source of a project with the reviews flow: the latest review request
    // event, so a request removed and made again forces a full read.
    timelineItems: z
      .object({
        nodes: z.array(
          z.object({ __typename: z.string(), createdAt: z.string().optional() }).nullable(),
        ),
      })
      .optional(),
  }),
});

/** One PR as the light index read saw it in this poll. */
export interface IndexEntry {
  fingerprint: string;
  open: boolean;
  rollup: string | null;
  /**
   * Whether every listed check is green whether or not it is required: a completed check run
   * that succeeded or was neutral, or a successful status. A skipped check is not green here: a
   * newer run may not list it yet, so only a full read shows it pending. Read for a PR held only
   * for review only while `cancelled` is set.
   */
  green: boolean;
  /**
   * Whether a completed check run concluded cancelled, the state core counts toward confirming a
   * cancel as red. A replacement suite need not list a run yet, so only a full read shows it
   * pending: a PR held only for review with such a run gets no reuse.
   */
  cancelled: boolean;
  /**
   * Whether every check, review, review thread and review request is in the index; past the
   * first page one could change unseen, while the full read pages them all.
   */
  complete: boolean;
}
/** The facts of a PR's last full read, with the index fingerprint of the same poll. */
export interface CachedPr {
  /** Null when that poll had no index entry for it: never reused, only indexed next poll. */
  fingerprint: string | null;
  facts: PrFacts;
  /** The review rule of that read, for a github-rules source; a reuse sends it with the facts. */
  reviewRule?: PrReviewRule;
  /** The PR's `feedbackCursors` entry at that read, or `none`. */
  cursorKey: string;
  readAt: number;
}

/** Reads one index alias; a shape that does not parse means the PR is read in full. */
export function indexEntry(alias: unknown): IndexEntry | undefined {
  const parsed = indexAliasWire.safeParse(alias);
  if (!parsed.success) return undefined;
  const pr = parsed.data.pullRequest;
  const whole = (conn: { totalCount: number; nodes: unknown[] }) =>
    conn.nodes.length >= conn.totalCount;
  return {
    fingerprint: JSON.stringify(pr),
    open: pr.state !== 'MERGED' && pr.state !== 'CLOSED',
    rollup: pr.statusCheckRollup?.state ?? null,
    green: (pr.statusCheckRollup?.contexts.nodes ?? []).every((node) =>
      node.__typename === 'StatusContext'
        ? node.state === 'SUCCESS'
        : node.status === 'COMPLETED' &&
          (node.conclusion === 'SUCCESS' || node.conclusion === 'NEUTRAL'),
    ),
    cancelled: (pr.statusCheckRollup?.contexts.nodes ?? []).some(
      (node) =>
        node.__typename === 'CheckRun' &&
        node.status === 'COMPLETED' &&
        node.conclusion?.toLowerCase() === 'cancelled',
    ),
    complete:
      (pr.statusCheckRollup === null || whole(pr.statusCheckRollup.contexts)) &&
      whole(pr.reviews) &&
      whole(pr.reviewThreads) &&
      whole(pr.reviewRequests),
  };
}

/**
 * The cached facts when the index shows the PR unchanged since its last full read and lists
 * every check, review, review thread and review request. An open PR is reused only with no
 * rollup or a `SUCCESS` one and every listed check green: a rollup that stays failed or pending
 * can hide a check that finished since, and a newer run may not list a skipped check yet, so only
 * a full read shows it pending. A `reviewOnly` PR, requested only because it was found for review,
 * skips that check rule while no check run is cancelled: no dev gate reads its checks. The open
 * refresh is a reuse cutoff: the first poll at or after it attempts a full read instead. A
 * cancelled run keeps the rule, so core never counts a cancel twice from one read.
 */
export function reusable(
  cached: CachedPr | undefined,
  entry: IndexEntry | undefined,
  cursorKey: string,
  now: number,
  reviewOnly = false,
): PrFacts | undefined {
  if (cached === undefined || entry === undefined) return undefined;
  if (cached.fingerprint !== entry.fingerprint || cached.cursorKey !== cursorKey) return undefined;
  if (!cached.facts.feedbackComplete || !entry.complete) return undefined;
  if (now - cached.readAt >= (entry.open ? OPEN_REFRESH_MS : CLOSED_REFRESH_MS)) return undefined;
  if (
    (!reviewOnly || entry.cancelled) &&
    entry.open &&
    ((entry.rollup !== null && entry.rollup !== 'SUCCESS') || !entry.green)
  ) {
    return undefined;
  }
  return cached.facts;
}
