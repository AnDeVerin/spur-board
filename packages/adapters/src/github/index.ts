import {
  AdapterError,
  type Adapter,
  type Batch,
  type Config,
  type PollContext,
  type PrApprovalPair,
  type PrEntityRef,
  type PrFeedback,
  type SourceCursor,
  approvalRuleOf,
  batchSchema,
  prSourceId,
  repoSettings,
  sourceCursorSchema,
} from '@spur-board/contracts';
import { z } from 'zod';
import { parseWire } from '../runner/wire.ts';
import { approvalPairs, offHeadApprovals } from './approvalWatch.ts';
import {
  GithubClient,
  checkAccessDenied,
  basesQuery,
  commitsQuery,
  connectionWire,
  deniedBranchRule,
  deniedReference,
  deniedSuites,
  droppedTimelineEvent,
  detailQuery,
  discoveryQuery,
  indexQuery,
  pageQuery,
  stateQuery,
  timelineAccessDenied,
  type GraphError,
  type ResponseData,
} from './client.ts';
import {
  baselineNodeWire,
  branchScoped,
  defaultBranchFact,
  discover,
  discoveryNodeWire,
  isAuthor,
  latestUpdatedAt,
  listingCutoff,
  nextPage,
  pastCursor,
  readCursor,
  reviewDiscoveryNodeWire,
  selectionToken,
  writeCursor,
  type Discovery,
  type ReviewSelection,
} from './discovery.ts';
import { partialSuites } from './checks.ts';
import {
  commentWire,
  normalizePr,
  normalizeReviewRule,
  projectKeyRule,
  type KeyRule,
} from './prBatch.ts';
import { indexEntry, reusable, type CachedPr, type IndexEntry } from './prIndex.ts';

const MALFORMED = 'Malformed GitHub response';
const discoveryRootWire = z.object({ pullRequests: connectionWire(discoveryNodeWire) });
const reviewDiscoveryRootWire = z.object({
  pullRequests: connectionWire(reviewDiscoveryNodeWire),
});
const baselineRootWire = z.object({
  mergedBaseline: z.object({ nodes: z.array(baselineNodeWire) }),
});
// Pagination reads only the paged connections; normalizePr parses the PR content once merged.
const pagingWire = connectionWire(z.unknown());
// Comments page back from the newest; nodes parse as normalizePr does, so a bad history node
// fails its page instead of the merged PR.
const backPagingWire = z.object({
  nodes: z.array(commentWire),
  pageInfo: z.object({ hasPreviousPage: z.boolean(), startCursor: z.string().nullable() }),
});
// Review request events page back from the newest; normalizePr parses their nodes once merged.
const timelinePagingWire = z.object({
  nodes: z.array(z.unknown()),
  pageInfo: z.object({ hasPreviousPage: z.boolean(), startCursor: z.string().nullable() }),
});
const prPagingWire = z.looseObject({
  reviews: pagingWire,
  comments: backPagingWire,
  reviewThreads: pagingWire,
  reviewRequests: pagingWire,
  statusCheckRollup: z.looseObject({ contexts: pagingWire }).nullish(),
  closingIssuesReferences: pagingWire.nullish(),
  timelineItems: timelinePagingWire.optional(),
});
const aliasWire = z.object({ pullRequest: prPagingWire.nullish() }).nullish();
const pageRootWire = z.object({ pullRequest: prPagingWire.partial() });
const commentsRootWire = z.object({ pullRequest: z.object({ comments: backPagingWire }) });
type Paging = z.output<typeof pagingWire>;
type BackPaging = z.output<typeof backPagingWire>;
type FeedbackCursor = NonNullable<PollContext['feedbackCursors']>[number];
type Held = NonNullable<PollContext['continuations']>[number];
// Comment pages per PR per poll, the first one included.
const FEEDBACK_PAGES = 3;
// Aliases per request: the light index read, and the full detail read.
const INDEX_CHUNK = 50;
const DETAIL_CHUNK = 10;
// Failed requests per poll, halves included; past it the poll sends nothing more.
const MAX_FAILED_REQUESTS = 8;
// The commits read of the approval watch stops below this many times `github.reserveRemaining`.
const APPROVAL_RESERVE_FACTOR = 3;
// How long a head whose commits read came back unreadable waits before one more read; also how
// long the approval watch pauses after an `auth` failure of one of its reads.
const UNREADABLE_RETRY_MS = 900_000;
// The approval watch reads last, on the queue that `pollPr` waits on under a 10 s deadline
// (`board task --refresh`, a manual link). None of its reads starts once 2 s passed since its
// first, and each times out after 4 s, so it holds the queue at most 6 s past the detail reads
// and leaves an on-demand read at least 4 s. A commits read of 7 commits takes about 1 s.
const APPROVAL_PASS_MS = 2_000;
const APPROVAL_REQUEST_MS = 4_000;
// How long the approval watch pauses after GitHub throttled one of its reads with no retry time.
const APPROVAL_THROTTLE_MS = 60_000;
/** Until when a source's approval-watch reads wait after GitHub throttled or refused one. */
interface PairPause {
  until?: number;
}
/** The approval pairs read for a PR's head, by approved commit; never a `rate_limit` pair. */
interface CachedPairs {
  head: string;
  /** The base branch the last readable commits read listed the commits against. */
  base?: string;
  pairs: Map<string, PrApprovalPair>;
  /** Until when no commits read goes out for this head after an unreadable one. */
  unreadableUntil?: number;
}
type PrPaging = z.output<typeof prPagingWire>;
type PagePr = z.output<typeof pageRootWire>['pullRequest'];
type PagedField =
  'reviews' | 'reviewThreads' | 'reviewRequests' | 'contexts' | 'closingIssuesReferences';

export interface GithubSource {
  adapter: Adapter;
  reserveRemaining: number;
  repo: string;
}
export interface GithubOptions {
  token: string;
  now: () => number;
  fetch?: typeof fetch;
}
export function githubSources(config: Config, options: GithubOptions): GithubSource[] {
  const sources: GithubSource[] = [];
  for (const project of config.projects) {
    const seen = new Set<string>();
    for (const { repo, watchDefaultBranch } of repoSettings(project)) {
      const normalized = repo.toLowerCase();
      if (seen.has(normalized))
        throw new AdapterError('config', 'Duplicate GitHub repository in project');
      seen.add(normalized);
      const id = prSourceId(project.id, repo);
      const client = new GithubClient(options.token, options.now, options.fetch);
      const keys = projectKeyRule(project.tracker, project.link, repo);
      // Only a github-rules project's sources read the review rule; others send the same queries.
      const reviewRule = approvalRuleOf(project) === 'github-rules';
      // Only a reviews-flow project's sources read review request events and the reviewer's own
      // reviews; others send the same queries.
      const reviews = project.flows?.reviews;
      const reviewsLogin =
        reviews === undefined ? undefined : (reviews.reviewerLogin ?? project.operatorGithubLogin);
      // Their discovery also keeps other authors' PRs that ask this reviewer for a review.
      const reviewer: ReviewSelection | undefined =
        reviews === undefined || reviewsLogin === undefined
          ? undefined
          : { login: reviewsLogin, teams: reviews.teams };
      // Per source: the facts of each requested or discovered PR's last full read, keyed by
      // number. Kept in memory only. A discovered PR core does not request, also each one at the
      // cursor tie after a restart, gets two full reads (the first without a fingerprint, the
      // second indexed), then one index alias per poll while listed, plus a full read whenever
      // the index shows it changed or not reusable, e.g. open with a non-green rollup.
      const cache = new Map<number, CachedPr>();
      // Per source: the approval pairs of each requested open PR's head, keyed by number. Kept in
      // memory only; `pollPr` neither reads nor changes it.
      const pairCache = new Map<number, CachedPairs>();
      // Per source: the pause of its approval-watch reads after a throttled or refused one.
      const pairPause: PairPause = {};
      async function withUsage(signal: AbortSignal, read: () => Promise<Batch>): Promise<Batch> {
        try {
          const batch = await read();
          const usage = client.takeUsage();
          return { ...batch, ...(usage === undefined ? {} : { usage }) };
        } catch (cause) {
          const usage = client.takeUsage();
          if (signal.aborted || usage === undefined) throw cause;
          const error =
            cause instanceof AdapterError
              ? cause
              : new AdapterError('transient', 'GitHub poll failed', { cause });
          error.usage = usage;
          throw error;
        }
      }
      sources.push({
        repo,
        reserveRemaining: config.github.reserveRemaining,
        adapter: {
          id,
          intervalMs: config.adapters.github.intervalMs,
          takeUsage: () => client.takeUsage(),
          poll: (ctx) =>
            withUsage(ctx.signal, () =>
              pollRepository({
                id,
                repo,
                login: project.operatorGithubLogin,
                keys,
                client,
                now: options.now,
                ctx,
                reserveRemaining: config.github.reserveRemaining,
                cache,
                pairCache,
                pairPause,
                reviewRule,
                reviewer,
                watchDefaultBranch,
              }),
            ),
          pollPr: (ref, ctx) =>
            withUsage(ctx.signal, () =>
              pollOnePr({
                id,
                repo,
                login: project.operatorGithubLogin,
                keys,
                client,
                now: options.now,
                ref,
                ctx,
                cache,
                reviewRule,
                reviewsLogin,
              }),
            ),
        },
      });
    }
  }
  return sources;
}
function scoped(errors: readonly GraphError[], root: string): GraphError[] {
  return errors.filter((error) => error.path?.[0] === root);
}
function requireCheckAccess(errors: readonly GraphError[]): void {
  if (checkAccessDenied(errors))
    throw new AdapterError('auth', 'GitHub token lacks Checks read permission');
}
// A denied review request event list or event blinds the source; a denied reviewer of one event
// only drops that event, as a missing event does (`droppedTimelineEvent`).
function requireTimelineAccess(errors: readonly GraphError[]): void {
  if (timelineAccessDenied(errors))
    throw new AdapterError('auth', 'GitHub token cannot read review request events');
}
function unscoped(errors: readonly GraphError[], roots: readonly string[]): boolean {
  return errors.some((error) => error.path === undefined || !roots.includes(String(error.path[0])));
}
function rejectUnscoped(errors: readonly GraphError[], roots: readonly string[]): void {
  if (unscoped(errors, roots)) throw new AdapterError('transient', 'Unscoped GitHub GraphQL error');
}
function status(error: GraphError): 'not_found' | 'no_access' {
  return error.type === 'NOT_FOUND' ? 'not_found' : 'no_access';
}
function connectionOf(pr: PagePr, field: PagedField): Paging | undefined {
  return (field === 'contexts' ? pr.statusCheckRollup?.contexts : pr[field]) ?? undefined;
}
function withoutDeniedReferences(errors: readonly GraphError[]): GraphError[] {
  return errors.filter((error) => !deniedReference(error));
}
function withConnection(pr: PrPaging, field: PagedField, connection: Paging): PrPaging {
  return field === 'contexts'
    ? { ...pr, statusCheckRollup: { ...pr.statusCheckRollup, contexts: connection } }
    : { ...pr, [field]: connection };
}
// One PR's content failure stays with that PR; every other failure still rejects the poll.
function content<T>(read: () => T): T | AdapterError {
  try {
    return read();
  } catch (error) {
    if (error instanceof AdapterError) return error;
    throw error;
  }
}
type FullPr =
  | { status: 'ok'; pr: PrPaging }
  | { status: 'denied' }
  | { status: 'malformed'; error: AdapterError };
const malformedPaging = (): FullPr => ({
  status: 'malformed',
  error: new AdapterError('transient', 'Malformed GitHub pagination'),
});
// `nextPage` throws on a page that has more but no cursor; here that is this PR's content.
function pageCursor(connection: Paging): string | undefined | null {
  const { hasNextPage, endCursor } = connection.pageInfo;
  return hasNextPage && !endCursor ? null : nextPage(connection);
}
async function fullPr(
  client: GithubClient,
  first: PrPaging,
  owner: string,
  name: string,
  number: number,
  signal: AbortSignal,
  budget: (value: NonNullable<Batch['budget']>) => void,
): Promise<FullPr> {
  let pr = first;
  for (const field of [
    'reviews',
    'reviewThreads',
    'reviewRequests',
    'contexts',
    'closingIssuesReferences',
  ] as const) {
    let target = connectionOf(pr, field);
    if (target === undefined) continue;
    let cursor = pageCursor(target);
    if (cursor === null) return malformedPaging();
    const seen = new Set<string>();
    while (cursor !== undefined) {
      if (seen.has(cursor)) return malformedPaging();
      seen.add(cursor);
      const response = await client.query(
        pageQuery(field),
        { owner, repo: name, number, after: cursor },
        signal,
      );
      budget(response.budget);
      rejectUnscoped(response.errors, ['repository']);
      requireCheckAccess(response.errors);
      const denied = response.errors.some(deniedReference);
      if (withoutDeniedReferences(response.errors).length > 0) return { status: 'denied' };
      const root = content(() =>
        parseWire(pageRootWire, response.data.repository, MALFORMED, ['data', 'repository']),
      );
      if (root instanceof AdapterError) return { status: 'malformed', error: root };
      const page = connectionOf(root.pullRequest, field);
      // A denied later page keeps the references read so far.
      if (page === undefined && denied && field === 'closingIssuesReferences') break;
      if (page === undefined) return malformedPaging();
      target = { nodes: [...target.nodes, ...page.nodes], pageInfo: page.pageInfo };
      pr = withConnection(pr, field, target);
      cursor = pageCursor(page);
      if (cursor === null) return malformedPaging();
    }
  }
  return olderEvents(client, pr, owner, name, number, signal, budget);
}
/** Pages the review request events back to the first one, older events first. */
async function olderEvents(
  client: GithubClient,
  pr: PrPaging,
  owner: string,
  name: string,
  number: number,
  signal: AbortSignal,
  budget: (value: NonNullable<Batch['budget']>) => void,
): Promise<FullPr> {
  let events = pr.timelineItems;
  if (events === undefined) return { status: 'ok', pr };
  const seen = new Set<string>();
  while (events.pageInfo.hasPreviousPage) {
    const before = events.pageInfo.startCursor;
    if (!before || seen.has(before)) return malformedPaging();
    seen.add(before);
    const response = await client.query(
      pageQuery('timelineItems'),
      { owner, repo: name, number, before },
      signal,
    );
    budget(response.budget);
    rejectUnscoped(response.errors, ['repository']);
    requireTimelineAccess(response.errors);
    if (response.errors.some((error) => !droppedTimelineEvent(error))) return { status: 'denied' };
    const root = content(() =>
      parseWire(pageRootWire, response.data.repository, MALFORMED, ['data', 'repository']),
    );
    if (root instanceof AdapterError) return { status: 'malformed', error: root };
    const page = root.pullRequest.timelineItems;
    if (page === undefined) return malformedPaging();
    events = { nodes: [...page.nodes, ...events.nodes], pageInfo: page.pageInfo };
  }
  return { status: 'ok', pr: { ...pr, timelineItems: events } };
}
const at = (time: string): number => Date.parse(time);
type CommentNode = { id: string; createdAt: string };
/** Whether `nodes` hold the `cursor` entry or one strictly older than it. */
function reachesCursor(
  nodes: readonly CommentNode[],
  cursor: { id: string; postedAt: string } | undefined,
): boolean {
  if (cursor === undefined) return false;
  const postedAt = at(cursor.postedAt);
  return nodes.some((node) => node.id === cursor.id || at(node.createdAt) < postedAt);
}
const asNode = (entry: PrFeedback): CommentNode => ({ id: entry.id, createdAt: entry.postedAt });
/** The newest of `items` by `time`; the first one on a tie. */
function newestOf<T>(items: readonly T[], time: (item: T) => string): T | undefined {
  return items.reduce<T | undefined>(
    (found, item) => (found === undefined || at(time(item)) > at(time(found)) ? item : found),
    undefined,
  );
}
/** What core is asked to hold for a PR (A10); undefined says nothing. */
type Continuation = { resume: SourceCursor | null } | null;
interface Feedback {
  /** Comments read in this poll, oldest first. */
  nodes: BackPaging['nodes'];
  /** Held comments of an earlier poll that join the comments read now. */
  held: PrFeedback[];
  complete: boolean;
  continuation: Continuation | undefined;
}
/** Reads one page of comments before `before`; undefined on a GraphQL error or a bad page. */
async function commentPage(
  scope: PrScope,
  number: number,
  before: string,
  budget: (value: NonNullable<Batch['budget']>) => void,
): Promise<BackPaging | undefined> {
  const response = await scope.client.query(
    pageQuery('comments'),
    { owner: scope.owner, repo: scope.name, number, before },
    scope.signal,
  );
  budget(response.budget);
  rejectUnscoped(response.errors, ['repository']);
  if (response.errors.length > 0) return undefined;
  const page = content(
    () =>
      parseWire(commentsRootWire, response.data.repository, MALFORMED, ['data', 'repository'])
        .pullRequest.comments,
  );
  return page instanceof AdapterError ? undefined : page;
}
/**
 * Reads comments back from `first` to `cursor`, or to the start of the PR, within
 * `FEEDBACK_PAGES` for both phases. Phase 1 pages back from the newest comment until it reaches
 * the cursor or the start, or joins the newest `held` comment; phase 2 then reads further back
 * from the held `resume`. A transient failure keeps the comments read so far as incomplete;
 * every other failure, and any failure after an abort, rejects the poll.
 */
async function readFeedback(
  scope: PrScope,
  number: number,
  first: BackPaging,
  cursor: FeedbackCursor | undefined,
  held: Held | undefined,
  budget: (value: NonNullable<Batch['budget']>) => void,
): Promise<Feedback> {
  let nodes = first.nodes;
  let kept: PrFeedback[] = [];
  const result = (complete: boolean, continuation?: Continuation): Feedback => ({
    nodes,
    held: kept,
    complete,
    continuation: scope.states ? continuation : undefined,
  });
  const heldComments = held?.feedback.filter((entry) => entry.kind === 'comment') ?? [];
  const newest = newestOf(heldComments, (entry) => entry.postedAt);
  let pages = 1;
  try {
    // Phase 1: the newest comments, until they reach the cursor or start or join the held ones.
    const seen = new Set<string>();
    for (let page = first; ; pages += 1) {
      if (!page.pageInfo.hasPreviousPage || reachesCursor(page.nodes, cursor))
        return result(true, held === undefined ? undefined : null);
      if (reachesCursor(page.nodes, newest)) break;
      const before = page.pageInfo.startCursor;
      if (!before || seen.has(before)) return result(false);
      // The newest comments no longer reach the held ones: hold a new history from here.
      if (pages >= FEEDBACK_PAGES)
        return result(false, { resume: sourceCursorSchema.parse(before) });
      seen.add(before);
      const next = await commentPage(scope, number, before, budget);
      if (next === undefined) return result(false);
      page = next;
      nodes = [...page.nodes, ...nodes];
    }
    if (held === undefined) return result(false);
    // A held comment newer than the oldest one read now and not listed again was deleted.
    const listed = new Set(nodes.map((node) => node.id));
    const oldestRead = Math.min(...nodes.map((node) => at(node.createdAt)));
    kept = heldComments.filter(
      (entry) => !listed.has(entry.id) && at(entry.postedAt) <= oldestRead,
    );
    const history = (): CommentNode[] => [...nodes, ...kept.map(asNode)];
    const reached = (): boolean => reachesCursor(history(), cursor);
    // Phase 2: further back from where the held history stopped.
    let resume = held.resume;
    const resumed = new Set<string>();
    for (; resume !== null && !reached() && pages < FEEDBACK_PAGES; pages += 1) {
      resumed.add(resume);
      const page = await commentPage(scope, number, resume, budget);
      if (page === undefined) return result(false, null);
      const run = history();
      const ids = new Set(run.map((node) => node.id));
      const oldest = Math.min(...run.map((node) => at(node.createdAt)));
      const latest = newestOf(page.nodes, (node) => node.createdAt);
      // A page that neither overlaps the history nor ends before it does not continue it.
      if (latest !== undefined && !ids.has(latest.id) && at(latest.createdAt) > oldest)
        return result(false, null);
      nodes = [...page.nodes, ...nodes];
      const start = page.pageInfo.startCursor;
      if (!page.pageInfo.hasPreviousPage) resume = null;
      else if (!start || resumed.has(start)) return result(false, null);
      else resume = sourceCursorSchema.parse(start);
    }
    return result(resume === null || reached(), { resume });
  } catch (error) {
    if (scope.signal.aborted) throw error;
    if (error instanceof AdapterError && error.kind === 'transient') return result(false);
    throw error;
  }
}
/** What a poll has read so far; `processPr` adds to it. */
interface Accumulator {
  complete: boolean;
  entities: Batch['entities'];
  items: Batch['items'];
  /** The last budget a response reported; none before the first answer. */
  budget: Batch['budget'];
  /** The first PR content failure, and how many requested refs it and later ones answered. */
  parseError: AdapterError | undefined;
  parseFailedRefs: number;
}
function accumulator(complete: boolean, budget?: Accumulator['budget']): Accumulator {
  return { complete, entities: [], items: [], budget, parseError: undefined, parseFailedRefs: 0 };
}
interface PrScope {
  client: GithubClient;
  repo: string;
  owner: string;
  name: string;
  keys: KeyRule;
  signal: AbortSignal;
  feedbackCursors?: PollContext['feedbackCursors'];
  continuations?: PollContext['continuations'];
  /** Whether items state a continuation (A10): true for `poll`, false for `pollPr` (A9). */
  states: boolean;
  /** Whether items carry the review rule: the source of a github-rules project. */
  reviewRule: boolean;
  /** The reviewer of a reviews-flow source, whose own reviews items carry; undefined otherwise. */
  reviewsLogin: string | undefined;
  /** The operator's login: on a reviews-flow source, items by it are found by `author`. */
  login: string;
}
function malformed(acc: Accumulator, error: AdapterError, ref?: PrEntityRef): void {
  acc.parseError ??= error;
  acc.complete = false;
  if (ref) {
    acc.entities.push({ ref, status: 'no_access' });
    acc.parseFailedRefs += 1;
  }
}
async function processPr(
  scope: PrScope,
  acc: Accumulator,
  number: number,
  alias: string,
  data: Record<string, unknown>,
  scopedErrors: GraphError[],
  ref?: PrEntityRef,
): Promise<Pick<CachedPr, 'facts' | 'reviewRule'> | undefined> {
  // A denied base branch rule keeps the PR's facts; its review rule goes out unreadable.
  const ruleDenied = scopedErrors.some(deniedBranchRule);
  // A denied head commit, suite list or suite leaves no list or a partial one: no newest suite.
  const suitesDenied = scopedErrors.some(deniedSuites);
  const errors = withoutDeniedReferences(scopedErrors).filter(
    (entry) => !deniedBranchRule(entry) && !deniedSuites(entry) && !droppedTimelineEvent(entry),
  );
  requireCheckAccess(errors);
  requireTimelineAccess(errors);
  const error = errors[0];
  if (error !== undefined) {
    const direct = error.path === undefined || error.path.length <= 2;
    if (!ref || !direct || (error.type !== 'NOT_FOUND' && error.type !== 'FORBIDDEN'))
      acc.complete = false;
    if (ref) acc.entities.push({ ref, status: direct ? status(error) : 'no_access' });
    return undefined;
  }
  const root = content(() => parseWire(aliasWire, data[alias], MALFORMED, ['data', alias]));
  if (root instanceof AdapterError) {
    malformed(acc, root, ref);
    return undefined;
  }
  const wire = root?.pullRequest;
  if (wire === null || wire === undefined) {
    if (ref) acc.entities.push({ ref, status: 'not_found' });
    else acc.complete = false;
    return undefined;
  }
  // A selected timeline is non-null on GitHub: a reply without it is malformed, so the PR is
  // neither emitted nor cached without its request events.
  if (scope.reviewsLogin !== undefined && wire.timelineItems === undefined) {
    malformed(acc, new AdapterError('transient', MALFORMED), ref);
    return undefined;
  }
  const report = (next: NonNullable<Batch['budget']>): void => {
    acc.budget = next;
  };
  const full = await fullPr(
    scope.client,
    wire,
    scope.owner,
    scope.name,
    number,
    scope.signal,
    report,
  );
  if (full.status === 'denied') {
    acc.complete = false;
    if (ref) acc.entities.push({ ref, status: 'no_access' });
    return undefined;
  }
  if (full.status === 'malformed') {
    malformed(acc, full.error, ref);
    return undefined;
  }
  const feedback = await readFeedback(
    scope,
    number,
    full.pr.comments,
    entryFor(scope.feedbackCursors, scope.repo, number),
    entryFor(scope.continuations, scope.repo, number),
    report,
  );
  const rollup = full.pr.statusCheckRollup;
  const pr = {
    ...full.pr,
    comments: { ...full.pr.comments, nodes: feedback.nodes },
    ...(suitesDenied && rollup
      ? { statusCheckRollup: { ...rollup, commit: partialSuites(rollup.commit) } }
      : {}),
  };
  const normalized = content(() =>
    normalizePr(
      ref?.repo ?? scope.repo,
      pr,
      scope.keys,
      feedback.complete,
      feedback.held,
      scope.reviewsLogin,
      scope.reviewsLogin === undefined ? undefined : scope.login,
    ),
  );
  if (normalized instanceof AdapterError) {
    malformed(acc, normalized, ref);
    return undefined;
  }
  // A reviews-flow source marks every PR it emits, cached ones too, by the same author test as
  // discovery's `selectPr`: a PR it reads without listing it carries the mark as well.
  const facts =
    scope.reviewsLogin === undefined
      ? normalized
      : {
          ...normalized,
          foundBy: isAuthor(normalized.author, scope.login)
            ? ('author' as const)
            : ('review' as const),
        };
  const reviewRule = scope.reviewRule
    ? content(() => normalizeReviewRule(pr, ruleDenied))
    : undefined;
  if (reviewRule instanceof AdapterError) {
    malformed(acc, reviewRule, ref);
    return undefined;
  }
  const { continuation } = feedback;
  acc.items.push({
    kind: 'pr',
    facts,
    ...(continuation === undefined ? {} : { continuation }),
    ...(reviewRule === undefined ? {} : { reviewRule }),
  });
  if (ref) acc.entities.push({ ref, status: 'ok' });
  return { facts, ...(reviewRule === undefined ? {} : { reviewRule }) };
}
/** The entry of one PR in a per-PR list of the poll context. */
function entryFor<T extends { ref: PrEntityRef }>(
  entries: readonly T[] | undefined,
  repo: string,
  number: number,
): T | undefined {
  return entries?.find(
    (entry) => entry.ref.number === number && entry.ref.repo.toLowerCase() === repo.toLowerCase(),
  );
}
function closingSelected(keys: KeyRule): boolean {
  return keys.type === 'issues' && keys.sources.includes('closing');
}
// Nothing parsed and no other answer: fail loudly with the path rather than go stale-blind.
function rethrowLoneParseFailure(acc: Accumulator): void {
  if (
    acc.parseError !== undefined &&
    acc.items.length === 0 &&
    acc.entities.length === acc.parseFailedRefs
  )
    throw acc.parseError;
}
/** Request outcomes of one poll, for the failure cap and the nothing-answered rule. */
interface Requests {
  failed: number;
  succeeded: number;
  /** The first transient failure, rethrown when no request of the poll succeeded. */
  firstError: AdapterError | undefined;
}
interface RequestScope {
  client: GithubClient;
  owner: string;
  name: string;
  signal: AbortSignal;
  requests: Requests;
}
/**
 * Sends one request, timed out after `timeoutMs` when given (30 s otherwise). A transient failure
 * (5xx, a cut-off body, a timeout) is counted and returns undefined; an abort, `throttled`, `auth`,
 * `config` or any other error rejects the poll.
 */
async function attempt(
  scope: RequestScope,
  query: string,
  variables: Record<string, string | number> = {},
  timeoutMs?: number,
): Promise<ResponseData | undefined> {
  const { requests, signal } = scope;
  // Read through a function: the flag can change while the request is in flight.
  const aborted = (): boolean => signal.aborted;
  if (aborted()) throw new AdapterError('transient', 'GitHub poll aborted');
  try {
    const response = await scope.client.query(
      query,
      { owner: scope.owner, repo: scope.name, ...variables },
      signal,
      timeoutMs,
    );
    requests.succeeded += 1;
    return response;
  } catch (error) {
    if (aborted() || !(error instanceof AdapterError) || error.kind !== 'transient') throw error;
    requests.failed += 1;
    requests.firstError ??= error;
    return undefined;
  }
}
interface Segment {
  numbers: number[];
  /** Undefined when the request failed or was never sent. */
  response: ResponseData | undefined;
}
/**
 * Sends one chunk of aliases. A transient failure resends the chunk as two halves, depth first,
 * down to one PR; once the poll has `MAX_FAILED_REQUESTS` failures nothing more is sent.
 */
async function sendChunk(
  scope: RequestScope,
  numbers: number[],
  build: (numbers: readonly number[]) => string,
): Promise<Segment[]> {
  if (scope.requests.failed >= MAX_FAILED_REQUESTS) return [{ numbers, response: undefined }];
  const response = await attempt(scope, build(numbers));
  if (response !== undefined || numbers.length === 1) return [{ numbers, response }];
  const half = Math.ceil(numbers.length / 2);
  return [
    ...(await sendChunk(scope, numbers.slice(0, half), build)),
    ...(await sendChunk(scope, numbers.slice(half), build)),
  ];
}
function chunks(numbers: readonly number[], size: number): number[][] {
  const out: number[][] = [];
  for (let offset = 0; offset < numbers.length; offset += size)
    out.push(numbers.slice(offset, offset + size));
  return out;
}
const aliasesOf = (numbers: readonly number[]): string[] => numbers.map((_, i) => `pr${String(i)}`);
interface DiscoveryResult {
  ok: boolean;
  found: Discovery;
  /** The time part of the next cursor, without a selection token. */
  cursor: SourceCursor | undefined;
  defaultBranch: Batch['defaultBranch'];
}
/**
 * Lists the repository's PRs since the cursor; a transient failure leaves `ok` false. The first
 * response also gives the default-branch colour, whatever the PR listing's outcome, unless
 * `watchDefaultBranch` is false: then the fields are not requested and the colour is undefined.
 * A reviews-flow source whose cursor lacks its `reviewer`'s token (the flow is new, or its
 * reviewer or teams changed) lists every open PR once, as bootstrap does, and keeps the cursor's
 * time, so the next incremental listing still finds what changed since.
 */
async function readDiscovery(
  scope: RequestScope,
  acc: Accumulator,
  ctx: PollContext,
  login: string,
  watchDefaultBranch: boolean,
  reviewer: ReviewSelection | undefined,
): Promise<DiscoveryResult> {
  const { at, token } = readCursor(ctx.cursor);
  const bootstrap = at === undefined;
  const relist = !bootstrap && reviewer !== undefined && token !== selectionToken(reviewer);
  // Bootstrap and relist list open PRs with no cutoff; incremental stops past `since`, or a
  // lookback window before it on a reviews-flow source.
  const since = bootstrap || relist ? undefined : at;
  const reviews = reviewer !== undefined;
  const cutoff = since === undefined ? undefined : listingCutoff(since, reviews);
  const variables: Record<string, string> = reviews ? { login: reviewer.login } : {};
  const rootWire = reviews ? reviewDiscoveryRootWire : discoveryRootWire;
  const response = await attempt(
    scope,
    discoveryQuery(since === undefined, watchDefaultBranch, reviews),
    variables,
  );
  if (response === undefined)
    return {
      ok: false,
      found: discover([], since, login),
      cursor: undefined,
      defaultBranch: undefined,
    };
  acc.budget = response.budget;
  const errors = response.errors.filter((error) => !branchScoped(error));
  const defaultBranch = watchDefaultBranch
    ? defaultBranchFact(response.data.repository, response.errors.filter(branchScoped))
    : undefined;
  rejectUnscoped(errors, ['repository']);
  let ok = scoped(errors, 'repository').length === 0;
  const first = ok
    ? parseWire(rootWire, response.data.repository, MALFORMED, ['data', 'repository']).pullRequests
    : undefined;
  const nodes: z.output<typeof rootWire>['pullRequests']['nodes'] =
    first === undefined ? [] : [...first.nodes];
  let cursor = first === undefined || pastCursor(nodes, cutoff) ? undefined : nextPage(first);
  const seenPages = new Set<string>();
  while (cursor !== undefined && ok) {
    if (seenPages.has(cursor)) throw new AdapterError('transient', 'Malformed GitHub pagination');
    seenPages.add(cursor);
    const page = await attempt(scope, pageQuery('pullRequests', since === undefined, reviews), {
      ...variables,
      after: cursor,
    });
    if (page === undefined) {
      ok = false;
      break;
    }
    acc.budget = page.budget;
    rejectUnscoped(page.errors, ['repository']);
    if (page.errors.length > 0) {
      ok = false;
      break;
    }
    const connection = parseWire(rootWire, page.data.repository, MALFORMED, [
      'data',
      'repository',
    ]).pullRequests;
    nodes.push(...connection.nodes);
    cursor = pastCursor(connection.nodes, cutoff) ? undefined : nextPage(connection);
  }
  const found = discover(nodes, cutoff, login, reviewer);
  const next = relist
    ? at
    : bootstrap
      ? ok
        ? (latestUpdatedAt(
            parseWire(baselineRootWire, response.data.repository, MALFORMED, ['data', 'repository'])
              .mergedBaseline.nodes,
            found.cursor,
          ) ?? sourceCursorSchema.parse('1970-01-01T00:00:00.000Z'))
        : undefined
      : // The cursor still advances from `since`, never back to the lookback cutoff.
        latestUpdatedAt(nodes, since);
  return { ok, found, cursor: next, defaultBranch };
}
/** Reads the light index of `numbers`; a PR left out of the map is read in full. */
async function readIndex(
  scope: RequestScope,
  acc: Accumulator,
  numbers: readonly number[],
  reviewRule: boolean,
  requestEvents: boolean,
): Promise<Map<number, IndexEntry>> {
  const entries = new Map<number, IndexEntry>();
  for (const chunk of chunks(numbers, INDEX_CHUNK)) {
    for (const { numbers: sent, response } of await sendChunk(scope, chunk, (part) =>
      indexQuery(part, reviewRule, requestEvents),
    )) {
      if (response === undefined) continue;
      acc.budget = response.budget;
      // An unscoped error leaves the whole chunk to the full read.
      if (unscoped(response.errors, aliasesOf(sent))) continue;
      for (const [i, number] of sent.entries()) {
        const alias = `pr${String(i)}`;
        if (scoped(response.errors, alias).length > 0) continue;
        const entry = indexEntry(response.data[alias]);
        if (entry !== undefined) entries.set(number, entry);
      }
    }
  }
  return entries;
}
interface PollArgs {
  id: string;
  repo: string;
  login: string;
  keys: KeyRule;
  client: GithubClient;
  now: () => number;
  ctx: PollContext;
  reserveRemaining: number;
  cache: Map<number, CachedPr>;
  pairCache: Map<number, CachedPairs>;
  pairPause: PairPause;
  reviewRule: boolean;
  /** The reviewer of a reviews-flow source; undefined otherwise. */
  reviewer: ReviewSelection | undefined;
  watchDefaultBranch: boolean;
}
async function pollRepository({
  id,
  repo,
  login,
  keys,
  client,
  now,
  ctx,
  reserveRemaining,
  cache,
  pairCache,
  pairPause,
  reviewRule,
  reviewer,
  watchDefaultBranch,
}: PollArgs): Promise<Batch> {
  const observedAt = sourceCursorSchema.parse(new Date(now()).toISOString());
  const reviewsLogin = reviewer?.login;
  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new AdapterError('config', 'Invalid repository');
  const requested = ctx.observe.prs.filter((ref) => ref.repo.toLowerCase() === repo.toLowerCase());
  const byNumber = new Map<number, PrEntityRef>(requested.map((ref) => [ref.number, ref]));
  const closing = closingSelected(keys);
  const acc = accumulator(true);
  const requests: Requests = { failed: 0, succeeded: 0, firstError: undefined };
  const request: RequestScope = { client, owner, name, signal: ctx.signal, requests };
  const discovery = await readDiscovery(request, acc, ctx, login, watchDefaultBranch, reviewer);
  if (!discovery.ok) acc.complete = false;
  const { found } = discovery;
  const terminal = new Map(
    (ctx.terminalPrs ?? [])
      .filter(({ ref }) => ref.repo.toLowerCase() === repo.toLowerCase())
      .map((entry) => [entry.ref.number, entry]),
  );
  const probes: NonNullable<Batch['prProbes']> = [];
  const fullProbe = new Set<number>();
  const due = (ctx.prRechecks ?? []).filter((ref) => ref.repo.toLowerCase() === repo.toLowerCase());
  // Reopen or merge discovery bypasses closed deferral, even outside the operator's listing.
  for (const [number, entry] of terminal) {
    if (entry.state === 'closed' && ['OPEN', 'MERGED'].includes(found.states.get(number) ?? ''))
      fullProbe.add(number);
  }
  const stateWire = z
    .object({ pullRequest: z.object({ number: z.int().positive(), state: z.string() }).nullable() })
    .nullable();
  for (const chunk of chunks(
    due.filter((ref) => !fullProbe.has(ref.number)).map((ref) => ref.number),
    INDEX_CHUNK,
  )) {
    for (const segment of await sendChunk(request, chunk, stateQuery)) {
      const { response, numbers: sent } = segment;
      if (response !== undefined) acc.budget = response.budget;
      for (const [i, number] of sent.entries()) {
        const ref = due.find((ref) => ref.number === number);
        if (ref === undefined) continue;
        const errors = response === undefined ? [] : scoped(response.errors, `pr${String(i)}`);
        const parsed =
          response === undefined ? undefined : stateWire.safeParse(response.data[`pr${String(i)}`]);
        if (
          response === undefined ||
          unscoped(response.errors, aliasesOf(sent)) ||
          errors.length > 0 ||
          !parsed?.success ||
          parsed.data?.pullRequest == null ||
          parsed.data.pullRequest.number !== number
        ) {
          const missing = errors.some((error) => error.type === 'NOT_FOUND');
          probes.push({ ref, status: missing ? 'not_found' : 'no_access' });
          acc.complete = false;
        } else if (parsed.data.pullRequest.state === 'CLOSED') {
          probes.push({ ref, status: 'closed' });
        } else fullProbe.add(number);
      }
    }
  }
  found.numbers = found.numbers.filter((number) => !terminal.has(number));
  for (const number of fullProbe) {
    cache.delete(number);
    if (!found.numbers.includes(number)) found.numbers.push(number);
  }
  for (const number of terminal.keys()) cache.delete(number);
  // A discovered PR core does not request joins the index once a full read cached it, and is then
  // reused like a requested one: at the cursor tie it costs an index slot, not a full read. It is
  // never a requested entity.
  const numbers = [
    ...byNumber.keys(),
    ...found.numbers.filter((number) => !byNumber.has(number) && cache.has(number)),
  ];
  const fresh = found.numbers.filter((number) => !byNumber.has(number) && !cache.has(number));
  // A failed discovery lists nothing, so it keeps the entries of the PRs it may list again.
  for (const number of cache.keys())
    if (!byNumber.has(number) && discovery.ok && !found.numbers.includes(number))
      cache.delete(number);
  const requestEvents = reviewsLogin !== undefined;
  const entries = await readIndex(request, acc, numbers, reviewRule, requestEvents);
  // A changed feedback cursor or held history forces a full read.
  const cursorKey = (number: number): string =>
    JSON.stringify([
      entryFor(ctx.feedbackCursors, repo, number) ?? 'none',
      entryFor(ctx.continuations, repo, number) ?? 'none',
    ]);
  // Requested PRs found for review that no dev task links, archived ones included: reused
  // whatever their checks.
  const reviewOnly = new Set(
    (ctx.reviewOnlyPrs ?? [])
      .filter((ref) => ref.repo.toLowerCase() === repo.toLowerCase())
      .map((ref) => ref.number),
  );
  const changed: number[] = [];
  for (const number of numbers) {
    const cached = cache.get(number);
    const facts = reusable(
      cached,
      entries.get(number),
      cursorKey(number),
      now(),
      reviewOnly.has(number) && byNumber.has(number),
    );
    const ref = byNumber.get(number);
    if (facts !== undefined) {
      // The review rule goes out again with the facts: core may not have kept the first send.
      const reviewRule = cached?.reviewRule;
      acc.items.push({ kind: 'pr', facts, ...(reviewRule === undefined ? {} : { reviewRule }) });
      if (ref !== undefined) acc.entities.push({ ref, status: 'ok' });
      continue;
    }
    // A full read below writes a fresh entry only with this poll's fingerprint.
    cache.delete(number);
    changed.push(number);
  }
  const scope: PrScope = {
    client,
    repo,
    owner,
    name,
    keys,
    signal: ctx.signal,
    ...(ctx.feedbackCursors === undefined ? {} : { feedbackCursors: ctx.feedbackCursors }),
    ...(ctx.continuations === undefined ? {} : { continuations: ctx.continuations }),
    states: true,
    reviewRule,
    reviewsLogin,
    login,
  };
  let discoveredOk = true;
  // A chunk given up, deferred for budget or never sent: its PRs are unread, not missing.
  const unread = (chunk: readonly number[]): void => {
    acc.complete = false;
    for (const number of chunk) {
      const ref = byNumber.get(number);
      if (ref) acc.entities.push({ ref, status: 'no_access' });
      if (found.numbers.includes(number)) discoveredOk = false;
    }
  };
  // Requested and discovered PRs go out in separate chunks, requested first.
  const discovered = [...changed.filter((number) => !byNumber.has(number)), ...fresh];
  const changedRequested = changed.filter((number) => byNumber.has(number));
  for (const chunk of [
    ...chunks(changedRequested, DETAIL_CHUNK),
    ...chunks(discovered, DETAIL_CHUNK),
  ]) {
    if (acc.budget !== undefined && acc.budget.remaining < reserveRemaining) {
      unread(chunk);
      continue;
    }
    const segments = await sendChunk(request, chunk, (sent) =>
      detailQuery(sent, closing, reviewRule, requestEvents),
    );
    // Every segment was answered before any PR pages, so their budgets come first, in order.
    for (const { response } of segments) if (response !== undefined) acc.budget = response.budget;
    for (const { numbers: sent, response } of segments) {
      if (response === undefined) {
        unread(sent);
        continue;
      }
      rejectUnscoped(response.errors, aliasesOf(sent));
      for (const [i, number] of sent.entries()) {
        const alias = `pr${String(i)}`;
        const ref = byNumber.get(number);
        const errors = scoped(response.errors, alias);
        const read = await processPr(scope, acc, number, alias, response.data, errors, ref);
        if (read === undefined) {
          if (found.numbers.includes(number)) discoveredOk = false;
          continue;
        }
        // Without this poll's index entry the PR is only indexed next poll, never reused.
        cache.set(number, {
          fingerprint: entries.get(number)?.fingerprint ?? null,
          ...read,
          cursorKey: cursorKey(number),
          readAt: now(),
        });
      }
    }
  }
  for (const number of pairCache.keys())
    if (!byNumber.has(number) || terminal.has(number)) pairCache.delete(number);
  await readApprovalPairs(request, acc, {
    byNumber,
    fullRead: new Set(changed),
    pairCache,
    pause: pairPause,
    ...(ctx.optionalSignal === undefined ? {} : { optional: ctx.optionalSignal }),
    reserveRemaining,
    now,
  });
  if (ctx.signal.aborted) throw new AdapterError('transient', 'GitHub poll aborted');
  if (requests.firstError !== undefined && requests.succeeded === 0) throw requests.firstError;
  rethrowLoneParseFailure(acc);
  const fullReadProbes = [...fullProbe].map((number) => ({
    ref: terminal.get(number)?.ref ?? { kind: 'pr' as const, repo, number },
    status: acc.items.some((item) => item.kind === 'pr' && item.facts.number === number)
      ? ('refreshed' as const)
      : ('no_access' as const),
  }));
  if (fullReadProbes.some((probe) => probe.status === 'no_access')) acc.complete = false;
  const prProbes = [...probes, ...fullReadProbes];
  // Every cursor of a reviews-flow source carries its selection token; others stay plain.
  const nextCursor =
    discovery.cursor === undefined
      ? undefined
      : writeCursor(discovery.cursor, reviewer && selectionToken(reviewer));
  return {
    source: id,
    observedAt,
    complete: acc.complete,
    items: acc.items,
    entities: acc.entities,
    ...(prProbes.length === 0 ? {} : { prProbes }),
    ...(discovery.ok && discoveredOk
      ? nextCursor === undefined
        ? {}
        : { cursor: nextCursor }
      : ctx.cursor === undefined
        ? {}
        : { cursor: ctx.cursor }),
    ...(acc.budget === undefined ? {} : { budget: acc.budget }),
    ...(discovery.defaultBranch === undefined ? {} : { defaultBranch: discovery.defaultBranch }),
  };
}
interface PairArgs {
  byNumber: ReadonlyMap<number, PrEntityRef>;
  /** The PRs read in full this poll: a retarget moves `updatedAt`, so it forces a full read. */
  fullRead: ReadonlySet<number>;
  pairCache: Map<number, CachedPairs>;
  pause: PairPause;
  /** `PollContext.optionalSignal`: an on-demand read is waiting, so the pass stops. */
  optional?: AbortSignal;
  reserveRemaining: number;
  now: () => number;
}
type PairRead = (
  query: string,
  variables?: Record<string, string | number>,
) => Promise<ResponseData | undefined>;
/**
 * Sends one approval-watch read, or none (undefined) at the failure cap, past
 * `APPROVAL_PASS_MS`, while paused or once `optional` (`PollContext.optionalSignal`) aborted.
 * The reads are best effort: any error returns undefined, so the poll keeps its batch. A
 * `throttled` or `auth` one also pauses the source's approval-watch reads; `optional` aborting
 * cuts the read in flight short. Only an abort of the poll itself rejects it.
 */
function pairReader(
  scope: RequestScope,
  pause: PairPause,
  now: () => number,
  optional?: AbortSignal,
): PairRead {
  const started = now();
  const signal = optional === undefined ? scope.signal : AbortSignal.any([scope.signal, optional]);
  const pass: RequestScope = { ...scope, signal };
  return async (query, variables = {}) => {
    const paused = pause.until !== undefined && now() < pause.until;
    if (paused || optional?.aborted === true) return undefined;
    if (scope.requests.failed >= MAX_FAILED_REQUESTS) return undefined;
    if (now() - started >= APPROVAL_PASS_MS) return undefined;
    try {
      return await attempt(pass, query, variables, APPROVAL_REQUEST_MS);
    } catch (error) {
      if (scope.signal.aborted) throw error;
      if (error instanceof AdapterError && error.kind === 'throttled')
        pause.until = error.retryAt?.getTime() ?? now() + APPROVAL_THROTTLE_MS;
      else if (error instanceof AdapterError && error.kind === 'auth')
        pause.until = now() + UNREADABLE_RETRY_MS;
      return undefined;
    }
  };
}
const baseWire = z.object({ pullRequest: z.object({ baseRefName: z.string() }) });
/**
 * Keeps an approval-watch read's budget only when `batchSchema` would accept it, so an invalid
 * one (the client takes any `resetAt` string) never replaces the regular reads' budget.
 */
function keepPairBudget(acc: Accumulator, budget: NonNullable<Batch['budget']>): void {
  if (batchSchema.shape.budget.safeParse(budget).success) acc.budget = budget;
}
/** Whether the budget is below `APPROVAL_RESERVE_FACTOR` times the reserve. */
const pairBudgetLow = (acc: Accumulator, reserveRemaining: number): boolean =>
  acc.budget !== undefined && acc.budget.remaining < APPROVAL_RESERVE_FACTOR * reserveRemaining;
/**
 * Drops the cached pairs of each PR read in full this poll whose base branch is no longer the one
 * its commits read named, so the pass reads its commits again. One aliased request for them all;
 * a failed or unanswered alias keeps the pairs.
 */
async function checkBases(
  read: PairRead,
  acc: Accumulator,
  { byNumber, fullRead, pairCache, reserveRemaining }: PairArgs,
): Promise<void> {
  const numbers = acc.items.flatMap((item) => {
    if (item.kind !== 'pr' || item.facts.state !== 'open') return [];
    const { number, headSha } = item.facts;
    const entry = pairCache.get(number);
    const known = entry?.head === headSha && entry.base !== undefined && entry.pairs.size > 0;
    return byNumber.has(number) && fullRead.has(number) && known ? [number] : [];
  });
  if (numbers.length === 0 || pairBudgetLow(acc, reserveRemaining)) return;
  const response = await read(basesQuery(numbers));
  if (response === undefined) return;
  keepPairBudget(acc, response.budget);
  if (unscoped(response.errors, aliasesOf(numbers))) return;
  for (const [i, number] of numbers.entries()) {
    const alias = `pr${String(i)}`;
    const parsed = baseWire.safeParse(response.data[alias]);
    if (scoped(response.errors, alias).length > 0 || !parsed.success) continue;
    if (parsed.data.pullRequest.baseRefName !== pairCache.get(number)?.base)
      pairCache.delete(number);
  }
}
/**
 * Adds `approvalPairs` to each requested open PR item with an approval off its head, after every
 * detail read. A pair missing from `pairCache` costs one commits read per PR, unless the head is
 * in its unreadable wait or `pairReader` sends nothing (left out), or the budget is below
 * `APPROVAL_RESERVE_FACTOR` times the reserve (sent as `rate_limit`, not cached). A failed or
 * unreadable read leaves the PR's missing pairs out and keeps the batch complete. A PR read in
 * full whose base branch changed reads its pairs again (`checkBases`).
 */
async function readApprovalPairs(
  scope: RequestScope,
  acc: Accumulator,
  args: PairArgs,
): Promise<void> {
  const { byNumber, pairCache, reserveRemaining, now } = args;
  const read = pairReader(scope, args.pause, now, args.optional);
  await checkBases(read, acc, args);
  for (const [i, item] of acc.items.entries()) {
    if (item.kind !== 'pr' || !byNumber.has(item.facts.number)) continue;
    const { facts } = item;
    if (facts.state !== 'open') {
      pairCache.delete(facts.number);
      continue;
    }
    let entry = pairCache.get(facts.number);
    if (entry?.head !== facts.headSha) {
      entry = { head: facts.headSha, pairs: new Map() };
      pairCache.set(facts.number, entry);
    }
    const approved = offHeadApprovals(facts);
    const cached = entry.pairs;
    const missing = approved.filter((sha) => !cached.has(sha));
    const waiting = entry.unreadableUntil !== undefined && now() < entry.unreadableUntil;
    const limited =
      missing.length > 0 &&
      !waiting &&
      scope.requests.failed < MAX_FAILED_REQUESTS &&
      pairBudgetLow(acc, reserveRemaining);
    if (missing.length > 0 && !waiting && !limited) {
      const response = await read(commitsQuery(), { number: facts.number });
      if (response !== undefined) {
        keepPairBudget(acc, response.budget);
        const pairs = approvalPairs(facts, response);
        if (pairs === 'unreadable') entry.unreadableUntil = now() + UNREADABLE_RETRY_MS;
        else {
          delete entry.unreadableUntil;
          entry.base = pairs.base;
          for (const pair of pairs.pairs) cached.set(pair.approvedSha, pair);
        }
      }
    }
    // Only a missing pair can be rate-limited: every other one is cached.
    const pairs = approved.flatMap((approvedSha): PrApprovalPair[] => {
      const pair = cached.get(approvedSha);
      if (pair !== undefined) return [pair];
      return limited ? [{ approvedSha, headSha: facts.headSha, notCounted: 'rate_limit' }] : [];
    });
    if (pairs.length > 0) acc.items[i] = { ...item, approvalPairs: pairs };
  }
}
interface PrArgs {
  id: string;
  repo: string;
  login: string;
  keys: KeyRule;
  client: GithubClient;
  now: () => number;
  ref: PrEntityRef;
  ctx: Parameters<NonNullable<Adapter['pollPr']>>[1];
  cache: Map<number, CachedPr>;
  reviewRule: boolean;
  reviewsLogin: string | undefined;
}
// Reads one requested PR without discovery (A9): never complete, no cursor, no continuation; it
// merges the held history but leaves it to the next poll to state. It drops the PR's cached
// facts, so the next poll cannot re-emit facts older than these.
async function pollOnePr({
  id,
  repo,
  login,
  keys,
  client,
  now,
  ref,
  ctx,
  cache,
  reviewRule,
  reviewsLogin,
}: PrArgs): Promise<Batch> {
  const { signal } = ctx;
  const observedAt = new Date(now()).toISOString();
  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new AdapterError('config', 'Invalid repository');
  cache.delete(ref.number);
  const response = await client.query(
    detailQuery([ref.number], closingSelected(keys), reviewRule, reviewsLogin !== undefined),
    { owner, repo: name },
    signal,
  );
  rejectUnscoped(response.errors, ['pr0']);
  const acc = accumulator(false, response.budget);
  const scope: PrScope = {
    client,
    repo,
    owner,
    name,
    keys,
    signal,
    ...(ctx.feedbackCursors === undefined ? {} : { feedbackCursors: ctx.feedbackCursors }),
    ...(ctx.continuations === undefined ? {} : { continuations: ctx.continuations }),
    states: false,
    reviewRule,
    reviewsLogin,
    login,
  };
  await processPr(
    scope,
    acc,
    ref.number,
    'pr0',
    response.data,
    scoped(response.errors, 'pr0'),
    ref,
  );
  if (signal.aborted) throw new AdapterError('transient', 'GitHub poll aborted');
  rethrowLoneParseFailure(acc);
  return {
    source: id,
    observedAt,
    complete: false,
    items: acc.items,
    entities: acc.entities,
    ...(acc.budget === undefined ? {} : { budget: acc.budget }),
  };
}
