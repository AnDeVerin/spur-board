// The GraphQL request shapes the stand's GitHub PR fake answers.
import { canonicalizeQuery } from './graphql.ts';

// The request shapes the adapter may send, written out here on purpose: a change to an adapter
// query must fail until this list is updated, so these never come from the adapter's builders.
const REQUESTED_REVIEWER =
  'requestedReviewer { __typename ... on Bot { login } ... on Mannequin { login } ... on User { login } ... on Team { slug } ... on EnterpriseTeam { slug } }';
const REVIEWER_FIELDS = `${REQUESTED_REVIEWER} asCodeOwner`;
// The review request events, newest last; the order of `itemTypes` is part of the shape.
const ITEM_TYPES = 'itemTypes: [REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT]';
const TIMELINE_FIELDS = `nodes { __typename ... on ReviewRequestedEvent { id createdAt ${REQUESTED_REVIEWER} } ... on ReviewRequestRemovedEvent { id createdAt ${REQUESTED_REVIEWER} } } pageInfo { hasPreviousPage startCursor }`;
// The index reads only the time of the latest event.
const INDEX_TIMELINE = `timelineItems(last: 1, ${ITEM_TYPES}) { nodes { __typename ... on ReviewRequestedEvent { createdAt } ... on ReviewRequestRemovedEvent { createdAt } } }`;
const REVIEW_FIELDS =
  'id author { __typename login } state commit { oid } submittedAt url lastEditedAt';
const PAGE_INFO = 'pageInfo { hasNextPage endCursor }';
const COMMENT_FIELDS =
  'nodes { id author { __typename login } createdAt body url lastEditedAt } pageInfo { hasPreviousPage startCursor }';
const THREAD_FIELDS =
  'id isResolved isOutdated comments(last: 100) { nodes { id url lastEditedAt pullRequestReview { id } } }';
const CLOSING_FIELDS = `nodes { number repository { nameWithOwner } } ${PAGE_INFO}`;
const DISCOVERY_FIELDS = `nodes { number updatedAt author { login } state } ${PAGE_INFO}`;
// A reviews-flow source's listing also reads each PR's pending requests and the reviewer's review.
const REVIEW_DISCOVERY_FIELDS = `nodes { number updatedAt author { login } state reviewRequests(first: 100) { nodes { ${REQUESTED_REVIEWER} } pageInfo { hasNextPage } } reviews(first: 1, author: $login, states: [APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED]) { nodes { state } } } ${PAGE_INFO}`;
const listing = (reviews: boolean): string =>
  reviews ? REVIEW_DISCOVERY_FIELDS : DISCOVERY_FIELDS;
const login = (reviews: boolean): string => (reviews ? ', $login: String!' : '');
const RATE_LIMIT = 'rateLimit { cost limit remaining resetAt }';
const ORDER = 'orderBy: {field: UPDATED_AT, direction: DESC}';
// The suite id and workflow or app of a PR check run; the committed recordings select none.
const SUITE_SOURCE = ' id workflowRun { event runNumber runAttempt workflow { id } } app { id }';
const contextNodes = (number: string): string =>
  `nodes { ... on CheckRun { __typename name status conclusion startedAt completedAt checkSuite { createdAt${SUITE_SOURCE} } isRequired(pullRequestNumber: ${number}) } ... on StatusContext { __typename context state createdAt isRequired(pullRequestNumber: ${number}) } }`;
// The head commit's check suites, read only by the detail query; no recording selects them.
const SUITES =
  ' commit { checkSuites(first: 100) { nodes { id status createdAt workflowRun { event runNumber runAttempt workflow { id } } } pageInfo { hasNextPage } } }';
const prAlias = (closing: boolean, timeline = false): string =>
  `pr0: repository(owner: $owner, name: $repo) { pullRequest(number: 1) { id number url title updatedAt mergedAt closedAt state isDraft mergeable mergeStateStatus author { login } headRefName headRefOid statusCheckRollup { contexts(first: 100) { ${contextNodes('1')} ${PAGE_INFO} }${SUITES} } reviews(first: 100) { nodes { ${REVIEW_FIELDS} } ${PAGE_INFO} } comments(last: 100) { ${COMMENT_FIELDS} } reviewThreads(first: 100) { nodes { ${THREAD_FIELDS} } ${PAGE_INFO} } reviewRequests(first: 100) { nodes { ${REVIEWER_FIELDS} } ${PAGE_INFO} }${closing ? ` closingIssuesReferences(first: 100) { ${CLOSING_FIELDS} }` : ''}${timeline ? ` timelineItems(last: 50, ${ITEM_TYPES}) { ${TIMELINE_FIELDS} }` : ''} } }`;
const BRANCH_COMMIT =
  'oid statusCheckRollup { contexts(first: 100) { nodes { ... on CheckRun { __typename name status conclusion startedAt completedAt detailsUrl checkSuite { createdAt workflowRun { event workflow { id } } } } ... on StatusContext { __typename context state createdAt targetUrl } } pageInfo { hasNextPage } } } checkSuites(first: 100) { nodes { workflowRun { event } } pageInfo { hasNextPage } }';
const DEFAULT_BRANCH_HEAD = `defaultBranchRef { name target { __typename ... on Commit { ${BRANCH_COMMIT} } } }`;
const DEFAULT_BRANCH_ANCESTORS = Array.from(
  { length: 7 },
  (_, index) =>
    `defaultBranchParent${String(index + 1)}: defaultBranchRef { target { ... on Commit { oid ${'parents(first: 1) { nodes { '.repeat(index + 1)}${BRANCH_COMMIT}${' } }'.repeat(index + 1)} } } }`,
).join(' ');
const DEFAULT_BRANCH = `${DEFAULT_BRANCH_HEAD} ${DEFAULT_BRANCH_ANCESTORS}`;
// `branch` false is the discovery of a repository set to watchDefaultBranch: false; `reviews` is
// the listing of a reviews-flow source.
const prBatch = (states: string, baseline: string, branch = true, reviews = false): string =>
  `query PrBatch($owner: String!, $repo: String!${login(reviews)}) { ${RATE_LIMIT} repository(owner: $owner, name: $repo) { pullRequests(first: 100, states: [${states}], ${ORDER}) { ${listing(reviews)} }${baseline}${branch ? ` ${DEFAULT_BRANCH}` : ''} } }`;
const prIndex = (timeline = false): string =>
  `query PrIndex($owner: String!, $repo: String!) { ${RATE_LIMIT} pr0: repository(owner: $owner, name: $repo) { pullRequest(number: 1) { number updatedAt state isDraft mergeable mergeStateStatus headRefOid statusCheckRollup { state contexts(first: 100) { totalCount nodes { ... on CheckRun { __typename name status conclusion completedAt } ... on StatusContext { __typename context state } } } } reviews(first: 100) { totalCount nodes { id state lastEditedAt } } reviewThreads(first: 100) { totalCount nodes { isResolved } } reviewRequests(first: 100) { totalCount nodes { ${REVIEWER_FIELDS} } } comments(last: 1) { totalCount nodes { id } } edited: comments(first: 1, ${ORDER}) { nodes { id updatedAt } }${timeline ? ` ${INDEX_TIMELINE}` : ''} } } }`;
const prDetails = (closing: boolean, timeline = false): string =>
  `query PrDetails($owner: String!, $repo: String!) { ${RATE_LIMIT} ${prAlias(closing, timeline)} }`;
const prPage = (field: string, cursor = 'after'): string =>
  `query PrPage($owner: String!, $repo: String!, $number: Int!, $${cursor}: String!) { ${RATE_LIMIT} repository(owner: $owner, name: $repo) { pullRequest(number: $number) { ${field} } } }`;
const discoveryPage = (states: string, reviews = false): string =>
  `query DiscoveryPage($owner: String!, $repo: String!${login(reviews)}, $after: String!) { ${RATE_LIMIT} repository(owner: $owner, name: $repo) { pullRequests(first: 100, after: $after, states: [${states}], ${ORDER}) { ${listing(reviews)} } } }`;
const TREE = 'tree { entries { name type mode oid } }';
const PR_COMMITS = `query PrCommits($owner: String!, $repo: String!, $number: Int!) { ${RATE_LIMIT} repository(owner: $owner, name: $repo) { pullRequest(number: $number) { baseRefName commits(last: 100) { totalCount pageInfo { hasPreviousPage } nodes { commit { oid ${TREE} parents(first: 100) { totalCount nodes { oid ${TREE} } } } } } } } }`;
const PR_BASES = `query PrBases($owner: String!, $repo: String!) { ${RATE_LIMIT} pr0: repository(owner: $owner, name: $repo) { pullRequest(number: 1) { baseRefName } } }`;
// The ready-for-dev mirror's read of a Project's Status and the Project items of open issues.
const PROJECT_MIRROR = `query ProjectMirror($owner: String!, $repo: String!, $projectOwner: String!, $number: Int!, $field: String!) { ${RATE_LIMIT} repositoryOwner(login: $projectOwner) { ... on ProjectV2Owner { projectV2(number: $number) { id title field(name: $field) { __typename ... on ProjectV2SingleSelectField { id options { id name } } } } } } repository(owner: $owner, name: $repo) { issues(first: 100, states: [OPEN]) { pageInfo { hasNextPage } nodes { number projectItems(first: 20, includeArchived: true) { pageInfo { hasNextPage } nodes { isArchived project { id } fieldValueByName(name: $field) { __typename ... on ProjectV2ItemFieldSingleSelectValue { optionId } } } } } } } }`;
const BASELINE = ` mergedBaseline: pullRequests(first: 1, states: [MERGED, CLOSED], ${ORDER}) { nodes { updatedAt } }`;
const KNOWN_DOCUMENTS = [
  prBatch('OPEN, MERGED, CLOSED', ''),
  prBatch('OPEN', BASELINE),
  prBatch('OPEN, MERGED, CLOSED', '', false),
  prBatch('OPEN', BASELINE, false),
  prIndex(),
  `query PrStates($owner: String!, $repo: String!) { ${RATE_LIMIT} pr0: repository(owner: $owner, name: $repo) { pullRequest(number: 1) { number state } } }`,
  prDetails(false),
  prDetails(true),
  prPage(`reviews(first: 100, after: $after) { nodes { ${REVIEW_FIELDS} } ${PAGE_INFO} }`),
  prPage(`reviewThreads(first: 100, after: $after) { nodes { ${THREAD_FIELDS} } ${PAGE_INFO} }`),
  prPage(`reviewRequests(first: 100, after: $after) { nodes { ${REVIEWER_FIELDS} } ${PAGE_INFO} }`),
  prPage(
    `statusCheckRollup { contexts(first: 100, after: $after) { ${contextNodes('$number')} ${PAGE_INFO} } }`,
  ),
  prPage(`closingIssuesReferences(first: 100, after: $after) { ${CLOSING_FIELDS} }`),
  prPage(`comments(last: 100, before: $before) { ${COMMENT_FIELDS} }`, 'before'),
  discoveryPage('OPEN, MERGED, CLOSED'),
  discoveryPage('OPEN'),
  PR_COMMITS,
  PR_BASES,
  PROJECT_MIRROR,
];
// Keep exact legacy shapes for the committed live recordings, which select neither the cost and
// limit, a comment body, links and edits, a thread's id, outdated flag and inline comments, a
// check run's suite id and workflow or app, the head commit's check suites, nor the default
// branch; none is inferred.
const legacy = (query: string): string =>
  query
    .replace(` ${DEFAULT_BRANCH}`, '')
    .replace(SUITES, '')
    .replaceAll(SUITE_SOURCE, '')
    .replace('cost limit remaining', 'remaining')
    .replaceAll('createdAt body url lastEditedAt }', 'createdAt }')
    .replaceAll('submittedAt url lastEditedAt', 'submittedAt')
    .replaceAll(THREAD_FIELDS, 'isResolved')
    .replace('nodes { id state lastEditedAt }', 'nodes { id state }')
    .replace(` edited: comments(first: 1, ${ORDER}) { nodes { id updatedAt } }`, '');
// The reads of a reviews-flow source: the detail read with the PR's review request timeline, its
// older page, the index with the latest event, and the listing with each PR's requests and the
// reviewer's review. No recording has them, so they have no legacy form.
const TIMELINE_DOCUMENTS = [
  prBatch('OPEN, MERGED, CLOSED', '', true, true),
  prBatch('OPEN', BASELINE, true, true),
  prBatch('OPEN, MERGED, CLOSED', '', false, true),
  prBatch('OPEN', BASELINE, false, true),
  discoveryPage('OPEN, MERGED, CLOSED', true),
  discoveryPage('OPEN', true),
  prDetails(false, true),
  prDetails(true, true),
  prIndex(true),
  prPage(
    `timelineItems(last: 50, before: $before, ${ITEM_TYPES}) { ${TIMELINE_FIELDS} }`,
    'before',
  ),
];
export const KNOWN_SHAPES = new Set([
  ...KNOWN_DOCUMENTS.flatMap((query) => [
    canonicalizeQuery(query),
    canonicalizeQuery(legacy(query)),
  ]),
  ...TIMELINE_DOCUMENTS.map(canonicalizeQuery),
]);

/** Whether a query text is one of the shapes this fake answers. */
export function isKnownShape(query: string): boolean {
  return KNOWN_SHAPES.has(canonicalizeQuery(query));
}
