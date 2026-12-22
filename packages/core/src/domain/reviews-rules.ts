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
  ReviewVerdict,
  RoundStarter,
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

/** The requests to us of `pr` made and removed, oldest first; undefined when the read has none. */
export function ourRequestEvents(pr: PrFacts, ours: Ours): RequestEvent[] | undefined {
  return pr.requestEvents
    ?.filter((event) => isOurs(event.reviewer, ours))
    .map(({ type, reviewer: { kind, id }, at }) => ({ type, reviewer: { kind, id }, at }));
}

/** A request to us made or removed, with the reviewer it names. */
interface RequestEvent {
  type: (typeof REQUEST_EVENT_TYPES)[number];
  reviewer: Reviewer;
  at: string;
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
  requestEvents: readonly RequestEvent[];
  /** Our submitted reviews, oldest first, with lowercase commits. */
  ownReviews: readonly { state: ReviewState; commitSha: string; submittedAt: string }[];
  /** The agent's latest accepted report skipped this lowercase commit as a trivial change. */
  skipped?: { commitSha: string; at: string };
  /** When the operator last took the task over, on a task they review; absent for the agent. */
  takenOverAt?: string;
}

/** The accepted round report the rules read with the facts. */
export interface RoundReport {
  verdict: ReviewVerdict;
  /** The review as reported: its node id or its number; null for a skip without one. */
  reviewId: string | null;
  /** Lowercase. */
  commitSha: string;
  at: string;
}

/** A review of ours as the source gives it. */
export type OwnReview = NonNullable<PrFacts['ownReviews']>[number];

/** Whether `reviewId`, a node id or the number its web URL ends in, names `review`. */
export function namesReview(reviewId: string, review: Pick<OwnReview, 'id' | 'url'>): boolean {
  return (
    review.id === reviewId ||
    (/^\d+$/.test(reviewId) && review.url?.endsWith(`#pullrequestreview-${reviewId}`) === true)
  );
}

/** A stored round report as the rules match it to a review: the review it names, and if late. */
export interface NamedReport {
  /** The review as reported: its node id or its number; null for a skip without one. */
  reviewId: string | null;
  late: boolean;
}

const names = (report: NamedReport, review: Pick<OwnReview, 'id' | 'url'>) =>
  report.reviewId !== null && namesReview(report.reviewId, review);

/**
 * Whose review `review` is, on an account the agent may share with the operator: the agent's when
 * any of the task's `reports` names it, a late one included; `awaited` when none does and it was
 * submitted at or after `roundSince`, the first take of the running round's turn (null when no
 * round runs): its report may still come; else the operator's. So a take never hides a verdict
 * already read as the operator's, and a takeover keeps the first holder's review awaited.
 */
export function reviewOrigin(
  review: Pick<OwnReview, 'id' | 'url' | 'submittedAt'>,
  reports: readonly NamedReport[],
  roundSince: string | null,
): 'agent' | 'awaited' | 'operator' {
  if (reports.some((report) => names(report, review))) return 'agent';
  return roundSince !== null && !after(roundSince, review.submittedAt) ? 'awaited' : 'operator';
}

/** Whether `reports` name `review` and every one that does is late. */
export function namedOnlyLate(
  review: Pick<OwnReview, 'id' | 'url'>,
  reports: readonly NamedReport[],
): boolean {
  const naming = reports.filter((report) => names(report, review));
  return naming.length > 0 && naming.every((report) => report.late);
}

/**
 * The reviews of ours and the pending requests to us of `pr` as if no review that only late
 * `reports` name had been submitted. One review may be reported by its node id and by its number,
 * so each review is matched, never sets of ids. A request such a review answered is pending
 * again: the latest request event of its reviewer, with no other review of ours, a comment
 * included, after it. A request no event names cannot come back.
 */
function withoutLateReviews(
  ownReviews: readonly OwnReview[],
  facts: Pick<ReviewsFacts, 'requests' | 'requestEvents'>,
  reports: readonly NamedReport[],
): { ownReviews: readonly OwnReview[]; requests: readonly Reviewer[] } {
  const isDropped = (review: OwnReview) => namedOnlyLate(review, reports);
  const dropped = ownReviews.filter(isDropped);
  const kept = ownReviews.filter((review) => !isDropped(review));
  const restored = facts.requestEvents.filter(
    (event) =>
      event.type === 'requested' &&
      facts.requestEvents.findLast((other) => sameReviewer(other.reviewer, event.reviewer)) ===
        event &&
      !facts.requests.some((request) => sameReviewer(request, event.reviewer)) &&
      dropped.some((review) => after(review.submittedAt, event.at)) &&
      !kept.some((review) => after(review.submittedAt, event.at)),
  );
  return {
    ownReviews: kept,
    requests: [...facts.requests, ...restored.map((event) => event.reviewer)],
  };
}

/**
 * Our reviews with the one `report` names as reported: it takes the reported verdict and commit and
 * keeps its time; a dismissed one stays dismissed. Given the lowercase `head`, one GitHub shows on
 * that head keeps its commit: GitHub carried it there, as a base merge does. One the read does not
 * show yet is added at the report's time. A skip changes none.
 */
export function withReport(
  reviews: readonly OwnReview[],
  report: RoundReport | undefined,
  head?: string,
): readonly OwnReview[] {
  if (report === undefined || report.verdict === 'skipped' || report.reviewId === null)
    return reviews;
  const { reviewId, commitSha, at } = report;
  const state = report.verdict === 'approve' ? 'approved' : 'changes_requested';
  const named = reviews.find((review) => namesReview(reviewId, review));
  if (named !== undefined)
    return reviews.map((review) =>
      review === named
        ? {
            ...review,
            commitSha:
              head !== undefined && review.commitSha.toLowerCase() === head
                ? review.commitSha
                : commitSha,
            state: review.state === 'dismissed' ? 'dismissed' : state,
          }
        : review,
    );
  const before = reviews.filter((review) => !after(review.submittedAt, at));
  return [
    ...before,
    { id: reviewId, state, commitSha, submittedAt: at },
    ...reviews.filter((review) => after(review.submittedAt, at)),
  ];
}

/**
 * Reads the round facts of `pr`, or null when the read carries no request events or no own
 * reviews: a snapshot written without the reviews flow tells nothing about rounds. `report` is the
 * task's newest accepted round report: it stands for its own review only (`withReport`), so the
 * newest verdict of ours by time still places the task; one GitHub shows on the head reviews it.
 * `reports`, all the task's reports, is given for a task the operator reviews: a review only late
 * ones name is the agent's and does not count there (`withoutLateReviews`).
 */
export function reviewsFacts(
  pr: PrFacts,
  ours: Ours,
  report?: RoundReport,
  reports: readonly NamedReport[] = [],
): ReviewsFacts | null {
  const requestEvents = ourRequestEvents(pr, ours);
  if (requestEvents === undefined || pr.ownReviews === undefined) return null;
  const { requests, ownReviews } = withoutLateReviews(
    pr.ownReviews,
    { requests: ourRequests(pr, ours), requestEvents },
    reports,
  );
  return {
    state: pr.state,
    draft: pr.draft,
    headSha: pr.headSha.toLowerCase(),
    requests,
    requestEvents,
    ownReviews: withReport(ownReviews, report, pr.headSha.toLowerCase()).map(
      ({ state, commitSha, submittedAt }) => ({
        state,
        commitSha: commitSha.toLowerCase(),
        submittedAt,
      }),
    ),
    ...(report?.verdict === 'skipped'
      ? { skipped: { commitSha: report.commitSha, at: report.at } }
      : {}),
  };
}

/** The inputs of a placement besides the facts. */
export interface ReviewsOptions {
  /** `flows.reviews.roundOnNewHeadAfterApprove` of the project. */
  roundOnNewHeadAfterApprove: boolean;
  /** Who reviews the task: the agent, or the operator who took it. */
  owner: 'agent' | 'operator';
  /**
   * A review round of the agent is running, is cancelled with its stop not confirmed, or was asked
   * for by the operator: the task is in Review whatever the facts of an open pull request say.
   */
  roundRunning: boolean;
  /**
   * The task sits in Done, its shadow column in shadow mode, or the board archived it; absent
   * means false. A task in Done leaves it whenever the rules give a column: where they would hold,
   * it goes to Review, or to Yours for the operator, with no round due (`no_verdict`).
   */
  inDone?: boolean;
  /**
   * The task sits in Review, its shadow column in shadow mode; absent means false. For the operator
   * it leaves to Yours where the rules would hold (`no_verdict`): no round runs for them.
   */
  inReview?: boolean;
  /**
   * The task sits in Author or Approved, its shadow column in shadow mode; absent means false. For
   * the operator it leaves to Yours with no verdict of ours in the facts (`no_verdict`), as after a
   * late report named the only one: nothing places it there any more.
   */
  inVerdictColumn?: boolean;
}

/** Where a reviews task belongs, and why. */
export interface ReviewsPlacement {
  /** The column, or null to hold where the task is. */
  column: AnyColumnId | null;
  /**
   * Why; `merged`, `merged_before_review`, `closed`, `request_withdrawn` and `skipped` end it in
   * Done, null with a hold.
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
 * Whether a time answers the latest request to `reviewer`: it is strictly later, or no event names
 * that request.
 */
function answersRequest(facts: ReviewsFacts, reviewer: Reviewer): (time: string) => boolean {
  const since = facts.requestEvents.findLast(
    (event) => event.type === 'requested' && sameReviewer(event.reviewer, reviewer),
  );
  return (time) => since === undefined || after(time, since.at);
}

/** The pending requests to us that neither a review of ours nor `skip` answers. */
function unanswered(facts: ReviewsFacts, skip: ReviewsFacts['skipped']): Reviewer[] {
  return facts.requests.filter((request) => {
    const answers = answersRequest(facts, request);
    return (
      !facts.ownReviews.some((review) => answers(review.submittedAt)) &&
      (skip === undefined || !answers(skip.at))
    );
  });
}

const isVerdict = (review: ReviewsFacts['ownReviews'][number]) => review.state !== 'commented';

/**
 * Whether the agent's skip still decides: no verdict of ours was submitted after it and no request
 * to us was made after it, one withdrawn since aside. A comment never ends it.
 */
function skipStands(facts: ReviewsFacts, skip: NonNullable<ReviewsFacts['skipped']>): boolean {
  return (
    !facts.ownReviews.some((review) => isVerdict(review) && after(review.submittedAt, skip.at)) &&
    !facts.requestEvents.some(
      (event) =>
        event.type === 'requested' &&
        after(event.at, skip.at) &&
        facts.requestEvents.findLast((other) => sameReviewer(other.reviewer, event.reviewer))
          ?.type === 'requested',
    )
  );
}

/**
 * Whether an exit fact of `at`, a skip or a withdrawn request, binds the task: one no later than
 * the operator's take-over does not, since they took the task over in spite of it. The end of the
 * pull request always binds and still counts a skip (rule 1). GitHub's times have whole seconds and
 * its own clock, so a withdrawal within seconds of the take-over may read as on the other side.
 */
const binds = (facts: ReviewsFacts, at: string): boolean =>
  facts.takenOverAt === undefined || after(at, facts.takenOverAt);

/** The skip of `facts` that binds the task (`binds`). */
const bindingSkip = (facts: ReviewsFacts): ReviewsFacts['skipped'] =>
  facts.skipped !== undefined && binds(facts, facts.skipped.at) ? facts.skipped : undefined;

/**
 * Places a reviews task by its round facts; the first rule that matches wins:
 * 1. a merged or closed pull request ends it: merged with no review of ours and no skip on the
 *    head is `merged_before_review`;
 * 2. a running round finishes in Review, a draft included; a cancellation not confirmed and a
 *    round the operator asked for keep it there too (`roundRunning`);
 * 3. a review is due when a request to us is pending with no review of ours after the latest
 *    request event naming that same reviewer (with no such event, any review of ours answers it);
 *    the agent's skip of the head answers it as a review does;
 * 4. with no request to us pending, a reviewer whose latest request event is a removal, with no
 *    verdict of ours after its latest request (a comment is none) and no request to us after the
 *    removal in journal order, makes the task done. Next, a skip that stands (`skipStands`) makes
 *    it done on the skipped head (`skipped`); on another head a review is due while no review of
 *    ours is on it; any other skip decides nothing. Rules 3 and 4 leave out a skip and a removal
 *    no later than the operator's take-over (`binds`);
 * 5. a review is due when the setting starts a round on a new head, no review of ours is on the
 *    head and our latest verdict is an approval or was dismissed on another commit (GitHub
 *    dismisses a stale approval on a push);
 * 6. our latest verdict places it: changes requested in Author, approved in Approved, dismissed
 *    on the head with no request to us since in Author (`approval_dismissed`); a request after
 *    the dismissal opens a new round, which our next verdict places;
 * 7. otherwise it holds, as after only a comment; a task in Done (`inDone`) goes to Review, or to
 *    Yours for the operator, with no round due instead (`no_verdict`), so a reopen leaves Done
 *    unless rule 1 or 4 ends it; a task in Review (`inReview`) goes to Yours for the operator too,
 *    and so does one in Author or Approved (`inVerdictColumn`) with no verdict of ours.
 * A due review goes to Review for the agent, to Yours for the operator; a draft gets no round.
 * Our latest verdict is our latest review approved, changes requested or dismissed; a dismissed
 * one on an older commit places nothing and hides every older one, and a comment never decides
 * or hides one. A review counts as after a request only when it was submitted strictly later;
 * request events keep their journal order.
 */
export function reviewsPlacement(facts: ReviewsFacts, options: ReviewsOptions): ReviewsPlacement {
  const lastVerdict = facts.ownReviews.findLast(isVerdict);
  const headMoved = lastVerdict !== undefined && lastVerdict.commitSha !== facts.headSha;
  const base = { roundDue: false, headMoved, draftHeld: false };
  if (facts.state === 'merged')
    return {
      ...base,
      column: 'done',
      reason:
        facts.ownReviews.length === 0 && facts.skipped?.commitSha !== facts.headSha
          ? 'merged_before_review'
          : 'merged',
    };
  if (facts.state !== 'open') return { ...base, column: 'done', reason: facts.state };
  if (options.roundRunning) return { ...base, column: 'agent-review', reason: 'review_due' };
  const agent = options.owner === 'agent';
  const toReview = agent ? 'agent-review' : 'yours';
  const skipped = bindingSkip(facts);
  const headSkip = skipped?.commitSha === facts.headSha ? skipped : undefined;
  const due: ReviewsPlacement = {
    column: toReview,
    reason: 'review_due',
    roundDue: agent && !facts.draft,
    headMoved,
    draftHeld: facts.draft,
  };
  if (unanswered(facts, headSkip).length > 0) return due;
  const decided = (reviewer: Reviewer) => {
    const answers = answersRequest(facts, reviewer);
    return facts.ownReviews.some((review) => isVerdict(review) && answers(review.submittedAt));
  };
  const withdrawn = (event: ReviewsFacts['requestEvents'][number], index: number) =>
    event.type === 'removed' &&
    binds(facts, event.at) &&
    !facts.requestEvents.slice(index + 1).some((other) => other.type === 'requested') &&
    facts.requestEvents.findLast((other) => sameReviewer(other.reviewer, event.reviewer)) ===
      event &&
    facts.requestEvents.some(
      (other) => other.type === 'requested' && sameReviewer(other.reviewer, event.reviewer),
    ) &&
    !decided(event.reviewer);
  if (facts.requests.length === 0 && facts.requestEvents.some(withdrawn))
    return { ...base, column: 'done', reason: 'request_withdrawn' };
  const headReviewed = facts.ownReviews.some((review) => review.commitSha === facts.headSha);
  if (skipped !== undefined && skipStands(facts, skipped)) {
    if (headSkip !== undefined) return { ...base, column: 'done', reason: 'skipped' };
    if (!headReviewed) return due;
  }
  if (
    options.roundOnNewHeadAfterApprove &&
    (lastVerdict?.state === 'approved' || (lastVerdict?.state === 'dismissed' && headMoved)) &&
    !headReviewed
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
  const leaves =
    options.inReview === true || (options.inVerdictColumn === true && lastVerdict === undefined);
  if (options.inDone === true || (leaves && !agent))
    return { ...base, column: toReview, reason: 'no_verdict' };
  return { ...base, column: null, reason: null };
}

/**
 * Whether the facts answered a finished round, so the next one may start: a review of ours
 * submitted or a skip made at or after the round's turn opened, or a request to us made after it closed. At or
 * after, not strictly after: GitHub's clock and the board's may differ by a little.
 */
export function roundSettled(
  facts: ReviewsFacts,
  round: { openedAt: string; closedAt: string },
): boolean {
  return (
    facts.ownReviews.some((review) => !after(round.openedAt, review.submittedAt)) ||
    (facts.skipped !== undefined && !after(round.openedAt, facts.skipped.at)) ||
    facts.requestEvents.some(
      (event) => event.type === 'requested' && after(event.at, round.closedAt),
    )
  );
}

/**
 * What starts the round the facts give as due: `new_commit` when a review or a skip of ours answered
 * every pending request, on any head; `re_request` when an unanswered one repeats a request or
 * follows a review or skip of ours; else `request`.
 */
export function roundStarter(facts: ReviewsFacts): RoundStarter {
  const skipped = bindingSkip(facts);
  const open = unanswered(facts, skipped);
  if (open.length === 0) return 'new_commit';
  const repeated = open.some(
    (request) =>
      facts.requestEvents.filter(
        (event) => event.type === 'requested' && sameReviewer(event.reviewer, request),
      ).length > 1,
  );
  return repeated || facts.ownReviews.length > 0 || skipped !== undefined
    ? 're_request'
    : 'request';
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
      return 'A review of ours is submitted after each pending request to us was last made, or the agent reports the head skipped, which counts only on a task the agent reviews.';
    case 'request_withdrawn':
      return 'The request to us is withdrawn with no approval or changes requested of ours since it: the task is done, unless the operator took it over after that.';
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
