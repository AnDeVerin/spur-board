import { createHash } from 'node:crypto';
import {
  defaultBranchFactSchema,
  sourceCursorSchema,
  type Batch,
  type PrFacts,
  type SourceCursor,
} from '@spur-board/contracts';
import { z } from 'zod';
import { checkState, contextName, latestContexts } from './checks.ts';
import { DEFAULT_BRANCH_READS, type GraphError } from './client.ts';
import { reviewer as reviewerOf, reviewerWire } from './reviewRequests.ts';

const timestamp = z
  .string()
  .min(1)
  .refine((value) => !Number.isNaN(Date.parse(value)));
// GitHub returns a null author for a deleted account.
export const discoveryNodeWire = z.object({
  number: z.int().positive(),
  state: z.string().optional(),
  updatedAt: timestamp,
  author: z.object({ login: z.string() }).nullable(),
});
// A reviews-flow source's listing node: the pending review requests, of which only the first
// page is read, and the reviewer's submitted reviews, of which one is enough.
export const reviewDiscoveryNodeWire = discoveryNodeWire.extend({
  reviewRequests: z.object({
    nodes: z.array(z.object({ requestedReviewer: reviewerWire })),
    pageInfo: z.object({ hasNextPage: z.boolean() }),
  }),
  reviews: z.object({ nodes: z.array(z.unknown()) }),
});
export const baselineNodeWire = z.object({ updatedAt: timestamp });
type DiscoveryNode = z.output<typeof discoveryNodeWire>;
type ReviewDiscoveryNode = z.output<typeof reviewDiscoveryNodeWire>;
type ListedNode = DiscoveryNode & Partial<Pick<ReviewDiscoveryNode, 'reviewRequests' | 'reviews'>>;
type BaselineNode = z.output<typeof baselineNodeWire>;

type FoundBy = NonNullable<PrFacts['foundBy']>;
/** The reviewer of a reviews-flow source: `reviewerLogin` (or the operator) and its teams. */
export interface ReviewSelection {
  login: string;
  teams: readonly string[];
}
/**
 * The login of a PR's author. GitHub returns a deleted account as a null author, and names it
 * `ghost` in its REST API and web pages; discovery and the detail read both use that name, so a
 * PR of a deleted account is read like any other author's.
 */
export function authorLogin(author: { login?: string | undefined } | null | undefined): string {
  return author?.login ? author.login : 'ghost';
}
/** Whether `author` is `login`, in any letter case; a deleted account is nobody. */
export function isAuthor(author: string | undefined, login: string): boolean {
  return author !== undefined && author.toLowerCase() === login.toLowerCase();
}
/**
 * Whether discovery keeps a listed PR, and how it found it: `author` for the operator's own PR,
 * first; with a `reviewer`, `review` for a PR with a pending request to the reviewer's login or
 * one of its teams, with more requests than the listing read, or with a review by the reviewer.
 * A null reviewer (a team the token cannot see) names nobody. A deleted account's PR is by
 * `ghost` (`authorLogin`).
 */
export function selectPr(
  node: ListedNode,
  login: string,
  reviewer?: ReviewSelection,
): FoundBy | undefined {
  if (isAuthor(authorLogin(node.author), login)) return 'author';
  if (reviewer === undefined || node.reviewRequests === undefined) return undefined;
  if (node.reviewRequests.pageInfo.hasNextPage || (node.reviews?.nodes.length ?? 0) > 0)
    return 'review';
  const teams = new Set(reviewer.teams.map((team) => team.toLowerCase()));
  const requested = node.reviewRequests.nodes.some(({ requestedReviewer }) => {
    if (requestedReviewer === null) return false;
    const { kind, id } = reviewerOf(requestedReviewer);
    return kind === 'team' ? teams.has(id.toLowerCase()) : isAuthor(id, reviewer.login);
  });
  return requested ? 'review' : undefined;
}

/**
 * How far before its cursor a reviews-flow source's incremental listing reads. A submitted review
 * moves the PR's `updatedAt` some seconds later, so another PR's newer time may already have
 * moved the cursor past it. PRs read again inside the window reuse their cached facts.
 */
const REVIEW_LOOKBACK_MS = 120_000;
/** The cutoff of an incremental listing: `REVIEW_LOOKBACK_MS` before `at` on a reviews flow. */
export function listingCutoff(at: SourceCursor, reviews: boolean): SourceCursor {
  const ms = Date.parse(at);
  if (!reviews || Number.isNaN(ms)) return at;
  return sourceCursorSchema.parse(new Date(ms - REVIEW_LOOKBACK_MS).toISOString());
}
// A reviews-flow source's cursor carries a token of its reviewer and teams after `|`: a cursor
// without it, or with another one, lists the open PRs again once. The token is never parsed.
const TOKEN_SEPARATOR = '|';
const TOKEN_VERSION = 'rv1:';
/** The time part and the selection token of a stored cursor. */
export function readCursor(cursor: SourceCursor | undefined): {
  at: SourceCursor | undefined;
  token: string | undefined;
} {
  if (cursor === undefined) return { at: undefined, token: undefined };
  const split = cursor.indexOf(TOKEN_SEPARATOR);
  if (split === -1) return { at: cursor, token: undefined };
  return {
    at: sourceCursorSchema.parse(cursor.slice(0, split)),
    token: cursor.slice(split + 1),
  };
}
export function writeCursor(at: SourceCursor, token?: string): SourceCursor {
  return token === undefined ? at : sourceCursorSchema.parse(`${at}${TOKEN_SEPARATOR}${token}`);
}
/** The same for any order, letter case or repetition of the teams and the reviewer's case. */
export function selectionToken(reviewer: ReviewSelection): string {
  const teams = [...new Set(reviewer.teams.map((team) => team.toLowerCase()))].sort();
  const digest = createHash('sha256')
    .update(JSON.stringify([reviewer.login.toLowerCase(), teams]))
    .digest('hex');
  return `${TOKEN_VERSION}${digest.slice(0, 16)}`;
}

export interface Discovery {
  numbers: number[];
  states: Map<number, string | undefined>;
  cursor?: SourceCursor;
}
export function latestUpdatedAt(
  nodes: readonly BaselineNode[],
  previous: SourceCursor | undefined,
): SourceCursor | undefined {
  let high = previous;
  for (const node of nodes) {
    const updated = sourceCursorSchema.parse(node.updatedAt);
    if (high === undefined || Date.parse(updated) > Date.parse(high)) high = updated;
  }
  return high;
}
/**
 * The high-water cursor is an ISO timestamp. Equal timestamps are revisited. Without a
 * `reviewer`, only the operator's PRs are kept (`selectPr`).
 */
export function discover(
  nodes: readonly ListedNode[],
  previous: SourceCursor | undefined,
  login: string,
  reviewer?: ReviewSelection,
): Discovery {
  let high = previous;
  const numbers = new Set<number>();
  const states = new Map<number, string | undefined>();
  for (const node of nodes) {
    const updated = sourceCursorSchema.parse(node.updatedAt);
    const updatedMs = Date.parse(updated);
    if (high === undefined || updatedMs > Date.parse(high)) high = updated;
    if (previous !== undefined && updatedMs < Date.parse(previous)) continue;
    states.set(node.number, node.state);
    if (selectPr(node, login, reviewer) === undefined) continue;
    numbers.add(node.number);
  }
  return { numbers: [...numbers], states, ...(high === undefined ? {} : { cursor: high }) };
}
/** Pages are sorted newest first; older nodes end the scan, while ties must be revisited. */
export function pastCursor(
  nodes: readonly Pick<DiscoveryNode, 'updatedAt'>[],
  previous: SourceCursor | undefined,
): boolean {
  const oldest = nodes.at(-1);
  if (previous === undefined || oldest === undefined) return false;
  return Date.parse(oldest.updatedAt) < Date.parse(previous);
}
export function nextPage(connection: {
  nodes: readonly unknown[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}): string | undefined {
  const { hasNextPage, endCursor } = connection.pageInfo;
  if (!hasNextPage) return undefined;
  if (!endCursor) throw new Error('Malformed GitHub pagination');
  return endCursor;
}

const branchCheckRunWire = z.object({
  __typename: z.literal('CheckRun'),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  startedAt: z.string().nullish(),
  completedAt: z.string().nullable(),
  detailsUrl: z.string().nullish(),
  checkSuite: z
    .object({
      createdAt: z.string(),
      workflowRun: z
        .object({ event: z.string(), workflow: z.object({ id: z.string().min(1) }) })
        .nullish(),
    })
    .nullish(),
});
const branchStatusWire = z.object({
  __typename: z.literal('StatusContext'),
  context: z.string(),
  state: z.string(),
  createdAt: z.string(),
  targetUrl: z.string().nullish(),
});
const branchContextWire = z.discriminatedUnion('__typename', [
  branchCheckRunWire,
  branchStatusWire,
]);
type BranchContext = z.output<typeof branchContextWire>;
const branchCommitWire = z.object({
  oid: z.string(),
  checkSuites: z.unknown().optional(),
  statusCheckRollup: z
    .object({
      contexts: z.object({
        nodes: z.array(branchContextWire),
        pageInfo: z.object({ hasNextPage: z.boolean() }),
      }),
    })
    .nullable(),
});
const branchSuitesWire = z.object({
  nodes: z.array(z.object({ workflowRun: z.object({ event: z.string() }).nullable() })),
  pageInfo: z.object({ hasNextPage: z.boolean() }),
});
const branchParentsWire = z.object({ parents: z.object({ nodes: z.tuple([z.unknown()]) }) });
const parentRefWire = z.object({ target: z.looseObject({ oid: z.string() }) });
const defaultBranchWire = z.looseObject({
  defaultBranchRef: z.object({
    name: z.string(),
    target: branchCommitWire.extend({ __typename: z.literal('Commit') }),
  }),
});
// A commit status, or a check run of a push-triggered workflow.
function counted(node: BranchContext): boolean {
  return node.__typename === 'StatusContext' || node.checkSuite?.workflowRun?.event === 'push';
}
const PASSED = new Set(['success', 'neutral', 'skipped']);
const RUNNING = new Set(['pending', 'expected']);

export function branchScoped(error: GraphError): boolean {
  return (
    error.path?.[0] === 'repository' &&
    DEFAULT_BRANCH_READS.some((alias) => error.path?.[1] === alias)
  );
}

function readBranchParent(reference: unknown, tip: string, depth: number): unknown {
  const parsed = parentRefWire.safeParse(reference);
  if (!parsed.success || parsed.data.target.oid !== tip) return undefined;
  let commit: unknown = parsed.data.target;
  for (let hop = 0; hop < depth; hop += 1)
    commit = branchParentsWire.safeParse(commit).data?.parents.nodes[0];
  return commit;
}

function hasNoPushSuite(wire: unknown): boolean {
  const suites = branchSuitesWire.safeParse(wire).data;
  return (
    suites !== undefined &&
    !suites.pageInfo.hasNextPage &&
    suites.nodes.every((suite) => suite.workflowRun?.event !== 'push')
  );
}

/**
 * The colour of the newest checked commit in the default branch's first-parent window. Walk
 * past a commit only when it has no counted checks or push suites. A push suite can precede
 * its first check run. Without a visible failure, an unsettled commit leaves the colour unknown.
 */
export function defaultBranchFact(
  repository: unknown,
  errors: readonly GraphError[],
): Batch['defaultBranch'] {
  const parsed = defaultBranchWire.safeParse(repository);
  if (!parsed.success) return undefined;
  const { name: branch, target } = parsed.data.defaultBranchRef;
  for (const [depth, alias] of DEFAULT_BRANCH_READS.entries()) {
    const readErrors = errors.filter((error) => error.path?.[1] === alias);
    // A nullable suite read can fail independently of a complete check result.
    if (readErrors.some((error) => !error.path?.includes('checkSuites'))) return undefined;
    const commit = depth === 0 ? target : readBranchParent(parsed.data[alias], target.oid, depth);
    const result = branchCommitWire.safeParse(commit);
    if (!result.success) return undefined;
    const { oid, statusCheckRollup, checkSuites } = result.data;
    const contexts = statusCheckRollup?.contexts;
    const kept = contexts?.nodes.filter(counted) ?? [];
    const truncated = contexts?.pageInfo.hasNextPage ?? false;
    if (kept.length > 0 || truncated) return branchColour(branch, oid, kept, truncated);
    if (readErrors.length > 0 || !hasNoPushSuite(checkSuites)) return undefined;
  }
  return undefined;
}

function branchColour(
  branch: string,
  sha: string,
  nodes: BranchContext[],
  truncated: boolean,
): Batch['defaultBranch'] {
  const kept = latestContexts(nodes).map((node) => ({
    check: contextName(node),
    node,
    state: checkState(node),
  }));
  const failing = kept.find(({ state }) => !PASSED.has(state) && !RUNNING.has(state));
  if (failing !== undefined) {
    const { check, node } = failing;
    const url = (node.__typename === 'StatusContext' ? node.targetUrl : node.detailsUrl) ?? null;
    const red = { state: 'red', branch, sha, check, url };
    const fact = defaultBranchFactSchema.safeParse(red);
    if (fact.success) return fact.data;
    return url === null ? undefined : defaultBranchFactSchema.safeParse({ ...red, url: null }).data;
  }
  if (truncated || kept.some(({ state }) => !PASSED.has(state))) return undefined;
  return defaultBranchFactSchema.safeParse({ state: 'green', branch, sha }).data;
}
