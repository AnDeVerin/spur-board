import type {
  AnyColumnId,
  ColumnId,
  PrFacts,
  PrState,
  REQUEST_EVENT_TYPES,
  ReviewerKind,
  ReviewsCondition,
  ReviewsMoveReason,
  ReviewState,
} from '@spur-board/contracts';

// The round rules of the reviews flow: where a reviews task belongs from its pull request's facts,
// as pure functions. The facts reader keeps what is ours: requests, request events and reviews
// by the flow's reviewer or one of its teams. The caller resolves the reviewer login.

/** Who "us" is in the reviews flow: the reviewer login and the team slugs of the flow. */
export interface Ours {
  login: string;
  teams: readonly string[];
}

/**
 * A reviewer a request names. A type, not an interface: `task_added.requestedFrom` takes it
 * through an index signature.
 */
type Reviewer = {
  kind: ReviewerKind;
  id: string;
};

/**
 * Whether a request names us: a team by its slug in `teams`, any other kind, bots included, by
 * its login, both without case. A team slug is unique only within its organization; GitHub
 * requests only teams of the repository owner's organization, so the bare slug names one team.
 * A team the token cannot see never reaches here: the adapter drops a request with no reviewer.
 */
export function isOurs(reviewer: Reviewer, ours: Ours): boolean {
  const id = reviewer.id.toLowerCase();
  if (reviewer.kind === 'team') return ours.teams.some((team) => team.toLowerCase() === id);
  return id === ours.login.toLowerCase();
}

/** Whether two reviewers are the same one: the same kind and id, without case. */
function sameReviewer(a: Reviewer, b: Reviewer): boolean {
  return a.kind === b.kind && a.id.toLowerCase() === b.id.toLowerCase();
}

/**
 * The pending review requests of `pr` to us. A request stored by an earlier version names its
 * reviewer without a kind and is not ours.
 */
export function ourRequests(pr: PrFacts, ours: Ours): Reviewer[] {
  const requests: Reviewer[] = [];
  for (const { kind, id } of pr.reviewRequests)
    if (kind !== undefined && id !== undefined && isOurs({ kind, id }, ours))
      requests.push({ kind, id });
  return requests;
}

/** The facts of a pull request the round rules read, kept to what is ours. */
export interface ReviewsFacts {
  state: PrState;
  draft: boolean;
  /** Lowercase head commit. */
  headSha: string;
  /** Pending review requests to us. */
  requests: readonly Reviewer[];
  /** Requests to us made and removed, oldest first, with the reviewer each names. */
  requestEvents: readonly {
    type: (typeof REQUEST_EVENT_TYPES)[number];
    reviewer: Reviewer;
    at: string;
  }[];
  /** Our submitted reviews, oldest first, with lowercase commits. */
  ownReviews: readonly { state: ReviewState; commitSha: string; submittedAt: string }[];
}

/**
 * Reads the round facts of `pr`, or null when the read carries no request events or no own
 * reviews: a snapshot written without the reviews flow tells nothing about rounds.
 */
export function reviewsFacts(pr: PrFacts, ours: Ours): ReviewsFacts | null {
  if (pr.requestEvents === undefined || pr.ownReviews === undefined) return null;
  return {
    state: pr.state,
    draft: pr.draft,
    headSha: pr.headSha.toLowerCase(),
    requests: ourRequests(pr, ours),
    requestEvents: pr.requestEvents
      .filter((event) => isOurs(event.reviewer, ours))
      .map(({ type, reviewer: { kind, id }, at }) => ({ type, reviewer: { kind, id }, at })),
    ownReviews: pr.ownReviews.map(({ state, commitSha, submittedAt }) => ({
      state,
      commitSha: commitSha.toLowerCase(),
      submittedAt,
    })),
  };
}

/** The inputs of a placement besides the facts. */
export interface ReviewsOptions {
  /** `flows.reviews.roundOnNewHeadAfterApprove` of the project. */
  roundOnNewHeadAfterApprove: boolean;
  /** Who reviews the task: the agent, or the operator who took it. */
  owner: 'agent' | 'operator';
  /** A review round of the agent is running; it finishes whatever the facts say. */
  roundRunning: boolean;
  /**
   * The task sits in Done, its shadow column in shadow mode, or the board archived it; absent
   * means false. A task in Done leaves it whenever the rules give a column: where they would hold,
   * it goes to Review with no round due (`no_verdict`).
   */
  inDone?: boolean;
}

/** Where a reviews task belongs, and why. */
export interface ReviewsPlacement {
  /** The column, or null to hold where the task is. */
  column: AnyColumnId | null;
  /**
   * Why; `merged`, `merged_before_review`, `closed` and `request_withdrawn` end it in Done, null
   * with a hold.
   */
  reason: ReviewsMoveReason | 'merged' | null;
  /** A review round of the agent is due now. */
  roundDue: boolean;
  /** Our latest verdict was given on another commit than the head, or dismissed there. */
  headMoved: boolean;
  /** A review is due but the pull request is a draft, so no round starts. */
  draftHeld: boolean;
}

const after = (time: string, than: string) => Date.parse(time) > Date.parse(than);

/**
 * Places a reviews task by its round facts; the first rule that matches wins:
 * 1. a merged or closed pull request ends it: merged with no review of ours is
 *    `merged_before_review`;
 * 2. a running round finishes in Review, a draft included;
 * 3. a review is due when a request to us is pending with no review of ours after the latest
 *    request event naming that same reviewer (with no such event, any review of ours answers it);
 * 4. with no request to us pending, a reviewer whose latest request event is a removal, with no
 *    verdict of ours after its latest request (a comment is none) and no request to us after the
 *    removal in journal order, makes the task done;
 * 5. a review is due when the setting starts a round on a new head, no review of ours is on the
 *    head and our latest verdict is an approval or was dismissed on another commit (GitHub
 *    dismisses a stale approval on a push);
 * 6. our latest verdict places it: changes requested in Author, approved in Approved, dismissed
 *    on the head with no request to us since in Author (`approval_dismissed`); a request after
 *    the dismissal opens a new round, which our next verdict places;
 * 7. otherwise it holds, as after only a comment; a task in Done (`inDone`) goes to Review with
 *    no round due instead (`no_verdict`), so a reopen leaves Done unless rule 1 or 4 ends it.
 * A due review goes to Review for the agent, to Yours for the operator; a draft gets no round.
 * Our latest verdict is our latest review approved, changes requested or dismissed; a dismissed
 * one on an older commit places nothing and hides every older one, and a comment never decides
 * or hides one. A review counts as after a request only when it was submitted strictly later;
 * request events keep their journal order.
 */
export function reviewsPlacement(facts: ReviewsFacts, options: ReviewsOptions): ReviewsPlacement {
  const lastVerdict = facts.ownReviews.findLast(
    (review) =>
      review.state === 'approved' ||
      review.state === 'changes_requested' ||
      review.state === 'dismissed',
  );
  const headMoved = lastVerdict !== undefined && lastVerdict.commitSha !== facts.headSha;
  const base = { roundDue: false, headMoved, draftHeld: false };
  if (facts.state === 'merged')
    return {
      ...base,
      column: 'done',
      reason: facts.ownReviews.length === 0 ? 'merged_before_review' : 'merged',
    };
  if (facts.state !== 'open') return { ...base, column: 'done', reason: facts.state };
  if (options.roundRunning) return { ...base, column: 'agent-review', reason: 'review_due' };
  const agent = options.owner === 'agent';
  const due: ReviewsPlacement = {
    column: agent ? 'agent-review' : 'yours',
    reason: 'review_due',
    roundDue: agent && !facts.draft,
    headMoved,
    draftHeld: facts.draft,
  };
  type OwnReview = ReviewsFacts['ownReviews'][number];
  const anyReview = () => true;
  const verdict = (review: OwnReview) => review.state !== 'commented';
  const answered = (reviewer: Reviewer, counts: (review: OwnReview) => boolean) => {
    const since = facts.requestEvents.findLast(
      (event) => event.type === 'requested' && sameReviewer(event.reviewer, reviewer),
    );
    return facts.ownReviews.some(
      (review) => counts(review) && (since === undefined || after(review.submittedAt, since.at)),
    );
  };
  if (facts.requests.some((request) => !answered(request, anyReview))) return due;
  const withdrawn = (event: ReviewsFacts['requestEvents'][number], index: number) =>
    event.type === 'removed' &&
    !facts.requestEvents.slice(index + 1).some((other) => other.type === 'requested') &&
    facts.requestEvents.findLast((other) => sameReviewer(other.reviewer, event.reviewer)) ===
      event &&
    facts.requestEvents.some(
      (other) => other.type === 'requested' && sameReviewer(other.reviewer, event.reviewer),
    ) &&
    !answered(event.reviewer, verdict);
  if (facts.requests.length === 0 && facts.requestEvents.some(withdrawn))
    return { ...base, column: 'done', reason: 'request_withdrawn' };
  if (
    options.roundOnNewHeadAfterApprove &&
    (lastVerdict?.state === 'approved' || (lastVerdict?.state === 'dismissed' && headMoved)) &&
    !facts.ownReviews.some((review) => review.commitSha === facts.headSha)
  )
    return due;
  if (
    lastVerdict?.state === 'dismissed' &&
    !headMoved &&
    !facts.requestEvents.some(
      (event) => event.type === 'requested' && after(event.at, lastVerdict.submittedAt),
    )
  )
    return { ...base, column: 'author', reason: 'approval_dismissed' };
  if (lastVerdict !== undefined && lastVerdict.state !== 'dismissed')
    return {
      ...base,
      column: lastVerdict.state === 'approved' ? 'approved' : 'author',
      reason: 'verdict',
    };
  if (options.inDone === true) return { ...base, column: 'agent-review', reason: 'no_verdict' };
  return { ...base, column: null, reason: null };
}

/**
 * Whether the facts answered a finished round, so the next one may start: a review of ours
 * submitted at or after the round's turn opened, or a request to us made after it closed. At or
 * after, not strictly after: GitHub's clock and the board's may differ by a little.
 */
export function roundSettled(
  facts: ReviewsFacts,
  round: { openedAt: string; closedAt: string },
): boolean {
  return (
    facts.ownReviews.some((review) => !after(round.openedAt, review.submittedAt)) ||
    facts.requestEvents.some(
      (event) => event.type === 'requested' && after(event.at, round.closedAt),
    )
  );
}

/** The reviews flow columns: its own ones and the shared Done. */
type ReviewsColumnId = Exclude<AnyColumnId, ColumnId> | 'done';

/** The exit conditions of each reviews column, in the order `columns.describe` lists them. */
export const REVIEWS_COLUMN_CONDITIONS: Readonly<
  Partial<Record<AnyColumnId, readonly ReviewsCondition[]>>
> = {
  'agent-review': ['not_draft', 'review_submitted', 'request_withdrawn'],
  yours: ['review_submitted', 'request_withdrawn'],
  author: ['review_requested'],
  approved: ['review_requested', 'approval_dismissed', 'new_head_after_approve'],
  done: [],
} satisfies Record<ReviewsColumnId, readonly ReviewsCondition[]>;

/** What a reviews condition means, for `columns.describe`. */
export function reviewsConditionText(
  condition: ReviewsCondition,
  settings: { roundOnNewHeadAfterApprove: boolean },
): string {
  switch (condition) {
    case 'review_submitted':
      return 'A review of ours is submitted after each pending request to us was last made.';
    case 'request_withdrawn':
      return 'The request to us is withdrawn with no approval or changes requested of ours since it: the task is done.';
    case 'approval_dismissed':
      return 'Our approval on the head is dismissed: the task goes to Author until a new verdict of ours, a new request or, unless roundOnNewHeadAfterApprove is false, a new head.';
    case 'not_draft':
      return 'The pull request is not a draft: a draft gets no review round.';
    case 'review_requested':
      return 'A review is requested from us again: a new round is due.';
    case 'new_head_after_approve':
      return settings.roundOnNewHeadAfterApprove
        ? 'A new head after our approval makes a new round due (roundOnNewHeadAfterApprove).'
        : 'Off: a new head after our approval makes no round due (roundOnNewHeadAfterApprove is false).';
  }
}
