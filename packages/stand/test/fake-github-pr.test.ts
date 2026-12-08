import { readFileSync } from 'node:fs';
import { sourceCursorSchema, type PrFacts } from '@spur-board/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as client from '../../adapters/src/github/client.ts';
import {
  basesQuery,
  commitsQuery,
  detailQuery,
  discoveryQuery,
  indexQuery,
  pageQuery,
  stateQuery,
} from '../../adapters/src/github/client.ts';
import {
  PROJECT_MIRROR_QUERY,
  readProjectMirror,
} from '../../adapters/src/github/projectMirror.ts';
import type { Fakes } from '../src/fakes/fetch.ts';
import { isKnownShape } from '../src/fakes/github-pr-shapes.ts';
import { createScenarioFakes, type Board } from '../src/scenarios/index.ts';
import { reviewRequests } from '../src/scenarios/review-requests.ts';
import {
  BOARD,
  fakeFetch,
  githubFakes,
  GRAPHQL,
  issue,
  issueFakes,
  NOW,
  pollContext,
  pollRepo,
  postQuery,
  pr,
  repoSource,
  SERVICE,
  violations,
} from './fake-helpers.ts';

const SHA = 'a'.repeat(40);
const AT = '2026-01-01T00:00:00.000Z';
const NOW_ISO = new Date(NOW).toISOString();
const CONNECTIONS = {
  pullRequests: true,
  reviews: true,
  reviewThreads: true,
  reviewRequests: true,
  contexts: true,
  closingIssuesReferences: true,
  comments: true,
  timelineItems: true,
} satisfies Record<Parameters<typeof pageQuery>[0], true>;
const FIELDS = Object.keys(CONNECTIONS) as (keyof typeof CONNECTIONS)[];
// The review request timeline written out here, apart from the adapter's builders.
const ITEM_TYPES = 'itemTypes: [REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT]';
const REQUESTED =
  'requestedReviewer { __typename ... on Bot { login } ... on Mannequin { login } ... on User { login } ... on Team { slug } ... on EnterpriseTeam { slug } }';
const TIMELINE_NODES = `nodes { __typename ... on ReviewRequestedEvent { id createdAt ${REQUESTED} } ... on ReviewRequestRemovedEvent { id createdAt ${REQUESTED} } } pageInfo { hasPreviousPage startCursor }`;
const TIMELINE = `timelineItems(last: 50, ${ITEM_TYPES}) { ${TIMELINE_NODES} }`;
/** The detail read with the timeline in every alias. */
const timelineDetail = (numbers: readonly number[], closing = false): string =>
  detailQuery(numbers, closing).replaceAll(
    '\n reviewRequests(first: 100)',
    ` ${TIMELINE}\n reviewRequests(first: 100)`,
  );
const TIMELINE_PAGE = `query PrPage($owner: String!, $repo: String!, $number: Int!, $before: String!) { rateLimit { cost limit remaining resetAt } repository(owner: $owner, name: $repo) { pullRequest(number: $number) { timelineItems(last: 50, before: $before, ${ITEM_TYPES}) { ${TIMELINE_NODES} } } } }`;

let fakes: Fakes;

beforeEach(() => {
  fakes = githubFakes();
});

afterEach(() => {
  expect(violations(fakes)).toEqual([]);
});

function factsOf(batch: { items: readonly unknown[] }, number: number): PrFacts {
  const items = batch.items as { kind: string; facts: PrFacts }[];
  const item = items.find(({ kind, facts }) => kind === 'pr' && facts.number === number);
  if (item === undefined) throw new Error(`PR ${String(number)} was not delivered`);
  return item.facts;
}

function created(number: number, seed: Record<string, unknown> = {}, repo = BOARD): void {
  expect(pr(fakes, number, 'create', { seed }, repo).status).toBe(200);
}

describe('adapter queries', () => {
  const booleans = [false, true];
  const numberSets = [[1], [7, 8, 9]];

  it('exports only the builders this file walks', () => {
    expect(
      Object.keys(client)
        .filter((name) => name.endsWith('Query'))
        .sort(),
    ).toEqual([
      'basesQuery',
      'commitsQuery',
      'detailQuery',
      'discoveryQuery',
      'indexQuery',
      'pageQuery',
      'stateQuery',
    ]);
  });

  it('knows PrCommits', () => {
    expect(isKnownShape(commitsQuery())).toBe(true);
  });

  it('knows PrBases', () => {
    for (const numbers of numberSets) expect(isKnownShape(basesQuery(numbers))).toBe(true);
  });

  it.each(booleans)('knows PrBatch for bootstrap %s', (bootstrap) => {
    expect(isKnownShape(discoveryQuery(bootstrap))).toBe(true);
    expect(isKnownShape(discoveryQuery(bootstrap, false))).toBe(true);
    expect(isKnownShape(discoveryQuery(bootstrap, true, true))).toBe(true);
    expect(isKnownShape(discoveryQuery(bootstrap, false, true))).toBe(true);
  });

  it('knows the identity/state-only probe', () => {
    for (const numbers of numberSets) expect(isKnownShape(stateQuery(numbers))).toBe(true);
  });

  it('knows PrIndex', () => {
    for (const numbers of numberSets) expect(isKnownShape(indexQuery(numbers))).toBe(true);
  });

  it('refuses an aliased PrBatch with one violation', async () => {
    // The combined discovery and detail request the adapter sent before discovery split off.
    const combined = discoveryQuery().replace(
      /\s+}$/,
      ` ${detailQuery([1]).slice(detailQuery([1]).indexOf('pr0:'), -2)} }`,
    );
    expect(combined).toContain('query PrBatch');
    expect(combined).toContain('pr0: repository');
    expect(isKnownShape(combined)).toBe(false);
    const response = await postQuery(fakeFetch(fakes), combined);
    expect(response.ok).toBe(false);
    expect(violations(fakes)).toHaveLength(1);
    fakes.reset();
  });

  it.each(booleans)('knows PrDetails for closing %s', (closing) => {
    for (const numbers of numberSets)
      expect(isKnownShape(detailQuery(numbers, closing))).toBe(true);
  });

  it.each(FIELDS.flatMap((field) => booleans.map((bootstrap) => [field, bootstrap] as const)))(
    'knows the %s page for bootstrap %s',
    (field, bootstrap) => {
      expect(isKnownShape(pageQuery(field, bootstrap))).toBe(true);
    },
  );

  it.each(booleans)('knows the reviews-flow discovery page for bootstrap %s', (bootstrap) => {
    expect(isKnownShape(pageQuery('pullRequests', bootstrap, true))).toBe(true);
  });

  it('answers a reviews-flow listing with requests and the reviews filtered by author and state', async () => {
    const review = (login: string, state: string) => ({
      author: { __typename: 'User', login },
      state,
      commit: null,
      submittedAt: AT,
    });
    created(1, {
      reviewRequests: [
        { requestedReviewer: null, asCodeOwner: false },
        { requestedReviewer: { __typename: 'Team', slug: 'stand-team' }, asCodeOwner: true },
      ],
      reviews: [
        review('someone-else', 'APPROVED'),
        review('Stand-Reviewer', 'PENDING'),
        review('stand-reviewer', 'COMMENTED'),
      ],
    });
    const variables = { owner: 'stand-org', repo: 'board', login: 'STAND-REVIEWER' };
    const response = await postQuery(
      fakeFetch(fakes),
      discoveryQuery(false, false, true),
      variables,
    );
    expect(response.status).toBe(200);
    const answer = (await response.json()) as {
      data: { repository: { pullRequests: { nodes: Record<string, unknown>[] } } };
      errors?: unknown;
    };
    expect(answer.errors).toBeUndefined();
    expect(answer.data.repository.pullRequests.nodes).toEqual([
      {
        number: 1,
        updatedAt: NOW_ISO,
        author: { login: 'stand-agent' },
        state: 'OPEN',
        reviewRequests: {
          nodes: [
            { requestedReviewer: null },
            { requestedReviewer: { __typename: 'Team', slug: 'stand-team' } },
          ],
          pageInfo: { hasNextPage: false },
        },
        reviews: { nodes: [{ state: 'COMMENTED' }] },
      },
    ]);
  });
});

describe('matching', () => {
  const batch = detailQuery([1, 2]);
  const page = pageQuery('reviews');
  const pageVars = { owner: 'stand-org', repo: 'board', number: 1, after: 'fake:reviews:1' };

  it.each<[string, string, Record<string, unknown>?]>([
    ['unknown field', batch.replace('isDraft', 'isDraft locked')],
    ['dropped field', batch.replaceAll(' isDraft', '')],
    ['changed argument', batch.replaceAll('reviews(first: 100)', 'reviews(first: 50)')],
    ['missing variable', batch, { owner: 'stand-org' }],
    ['extra variable', batch, { owner: 'stand-org', repo: 'board', extra: 'x' }],
    ['wrongly typed variable', batch, { owner: 'stand-org', repo: 7 }],
    ['unknown repo', batch, { owner: 'stand-org', repo: 'other' }],
    ['unknown cursor', page, { ...pageVars, after: 'nope' }],
    ['cursor of another connection', page, { ...pageVars, after: 'fake:reviewThreads:1' }],
    ['non-contiguous alias', batch.replace('pr1:', 'pr2:')],
    [
      'mismatched isRequired number',
      batch.replace('isRequired(pullRequestNumber: 2)', 'isRequired(pullRequestNumber: 3)'),
    ],
    ['directive on a field', batch.replaceAll(' isDraft', ' isDraft @skip(if: true)')],
    [
      'directive on a field with arguments',
      batch.replaceAll('reviews(first: 100)', 'reviews(first: 100) @include(if: false)'),
    ],
    [
      'directive on an aliased root',
      batch.replace(/pr\d: repository\([^)]*\)/g, '$& @include(if: true)'),
    ],
    [
      'directive on an inline fragment',
      batch.replaceAll('... on CheckRun', '... on CheckRun @skip(if: false)'),
    ],
    ['directive on the operation', batch.replace('$repo: String!)', '$repo: String!) @live')],
    ['directive on a variable', batch.replace('$repo: String!', '$repo: String! @deprecated')],
    ['variable default', batch.replace('$repo: String!', '$repo: String! = "x"')],
    ['syntax error', 'query {'],
    [
      'timeline read with first',
      timelineDetail([1]).replace('timelineItems(last: 50', 'timelineItems(first: 50'),
    ],
    [
      'timeline read with since',
      timelineDetail([1]).replace(
        'timelineItems(last: 50,',
        'timelineItems(last: 50, since: "2026-01-01T00:00:00Z",',
      ),
    ],
    [
      'timeline read with an actor',
      timelineDetail([1]).replace(
        '... on ReviewRequestedEvent { id createdAt',
        '... on ReviewRequestedEvent { id createdAt actor { login }',
      ),
    ],
    [
      'timeline read with PULL_REQUEST_REVIEW',
      timelineDetail([1]).replace(
        ITEM_TYPES,
        'itemTypes: [REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT, PULL_REQUEST_REVIEW]',
      ),
    ],
    [
      'timeline read with reversed item types',
      timelineDetail([1]).replace(
        ITEM_TYPES,
        'itemTypes: [REVIEW_REQUEST_REMOVED_EVENT, REVIEW_REQUESTED_EVENT]',
      ),
    ],
    [
      'timeline in PrIndex',
      indexQuery([1]).replace(' edited: comments', ` ${TIMELINE} edited: comments`),
    ],
  ])('logs one violation and refuses: %s', async (_name, query, variables) => {
    created(1, {
      reviews: [
        {
          author: { __typename: 'User', login: 'r' },
          state: 'APPROVED',
          commit: { oid: SHA },
          submittedAt: AT,
        },
      ],
    });
    const response = await postQuery(fakeFetch(fakes), query, variables);
    expect(response.ok).toBe(false);
    expect(violations(fakes)).toHaveLength(1);
    fakes.reset();
  });

  it('logs one violation and refuses a non-POST', async () => {
    const response = await fakeFetch(fakes)(GRAPHQL, { method: 'GET' });
    expect(response.ok).toBe(false);
    expect(violations(fakes)).toHaveLength(1);
    fakes.reset();
  });

  it('accepts selections and arguments in another order', async () => {
    const reordered = discoveryQuery(false)
      .replaceAll('(owner: $owner, name: $repo)', '(name: $repo, owner: $owner)')
      .replace('$owner: String!, $repo: String!', '$repo: String!, $owner: String!')
      .replace(
        'first: 100, states: [OPEN, MERGED, CLOSED], orderBy: {field: UPDATED_AT, direction: DESC}',
        'orderBy: {direction: DESC, field: UPDATED_AT}, states: [OPEN, MERGED, CLOSED], first: 100',
      );
    expect(reordered).not.toBe(discoveryQuery(false));
    expect((await postQuery(fakeFetch(fakes), reordered)).status).toBe(200);
    created(1);
    const fields = detailQuery([1]).replace('id number url', 'url number id');
    expect(fields).not.toBe(detailQuery([1]));
    expect((await postQuery(fakeFetch(fakes), fields)).status).toBe(200);
  });
});

describe('wire facts', () => {
  it('reaches PrFacts with seeded state through the real adapter', async () => {
    created(5, {
      title: 'feat: #12 seeded',
      isDraft: true,
      mergeable: 'CONFLICTING',
      mergeStateStatus: 'DIRTY',
      headRefName: 'claude-12-seeded',
      headRefOid: SHA,
      contexts: [
        {
          __typename: 'CheckRun',
          name: 'required-run',
          status: 'COMPLETED',
          conclusion: 'SUCCESS',
          startedAt: AT,
          completedAt: AT,
          checkSuite: { createdAt: AT },
          isRequired: true,
        },
        {
          __typename: 'CheckRun',
          name: 'optional-run',
          status: 'QUEUED',
          conclusion: null,
          startedAt: null,
          completedAt: null,
          checkSuite: null,
          isRequired: false,
        },
        {
          __typename: 'StatusContext',
          context: 'required-status',
          state: 'FAILURE',
          createdAt: AT,
          isRequired: true,
        },
        {
          __typename: 'StatusContext',
          context: 'optional-status',
          state: 'SUCCESS',
          createdAt: AT,
          isRequired: false,
        },
      ],
      reviews: [
        {
          author: { __typename: 'User', login: 'alice' },
          state: 'CHANGES_REQUESTED',
          commit: { oid: SHA },
          submittedAt: AT,
        },
      ],
      reviewThreads: [{ isResolved: true }, { isResolved: false }],
      reviewRequests: [
        { requestedReviewer: { __typename: 'User', login: 'u' }, asCodeOwner: false },
        { requestedReviewer: { __typename: 'Mannequin', login: 'm' }, asCodeOwner: false },
        { requestedReviewer: { __typename: 'Bot', login: 'b' }, asCodeOwner: true },
        { requestedReviewer: { __typename: 'Team', slug: 't' }, asCodeOwner: true },
        { requestedReviewer: { __typename: 'EnterpriseTeam', slug: 'e' }, asCodeOwner: false },
        { requestedReviewer: null, asCodeOwner: false },
      ],
      closingIssuesReferences: [{ number: 44, repository: { nameWithOwner: BOARD } }],
    });
    const batch = await pollRepo(fakes, BOARD);
    expect(batch.complete).toBe(true);
    expect(factsOf(batch, 5)).toMatchObject({
      repo: BOARD,
      title: 'feat: #12 seeded',
      author: 'stand-agent',
      headSha: SHA,
      headBranch: 'claude-12-seeded',
      state: 'open',
      draft: true,
      mergeable: 'conflicting',
      mergeState: 'dirty',
      checks: [
        { name: 'optional-run', state: 'pending', completedAt: null },
        { name: 'optional-status', state: 'success', completedAt: null },
        { name: 'required-run', state: 'success', completedAt: AT },
        { name: 'required-status', state: 'failure', completedAt: null },
      ],
      requiredChecks: [
        { name: 'required-run', state: 'success', completedAt: AT },
        { name: 'required-status', state: 'failure', completedAt: null },
      ],
      reviews: [{ reviewer: 'alice', state: 'changes_requested', commitSha: SHA, submittedAt: AT }],
      reviewThreads: [{ resolved: true }, { resolved: false }],
      reviewRequests: [
        { kind: 'user', id: 'u', asCodeOwner: false },
        { kind: 'user', id: 'm', asCodeOwner: false },
        { kind: 'bot', id: 'b', asCodeOwner: true },
        { kind: 'team', id: 't', asCodeOwner: true },
        { kind: 'team', id: 'e', asCodeOwner: false },
      ],
      ticketKeys: [`${BOARD}#44`],
    });
  });

  it('answers seeded check suites that the real adapter folds into a pending required check', async () => {
    const later = '2026-01-01T00:01:00.000Z';
    const workflowRun = { event: 'pull_request', workflow: { id: 'W_stand_ci' } };
    created(5, {
      contexts: [
        {
          __typename: 'CheckRun',
          name: 'Slack notification',
          status: 'COMPLETED',
          conclusion: 'SKIPPED',
          startedAt: AT,
          completedAt: AT,
          checkSuite: { createdAt: AT, id: 'CS_stand_1', workflowRun },
          isRequired: true,
        },
      ],
      checkSuites: [
        { id: 'CS_stand_1', status: 'COMPLETED', createdAt: AT, workflowRun },
        { id: 'CS_stand_2', status: 'IN_PROGRESS', createdAt: later, workflowRun },
      ],
    });
    const batch = await pollRepo(fakes, BOARD);
    expect(batch.complete).toBe(true);
    expect(factsOf(batch, 5).requiredChecks).toEqual([
      { name: 'Slack notification', state: 'pending', completedAt: null },
    ]);
  });

  it('reports a merged PR once the cursor is past bootstrap', async () => {
    created(6, { state: 'MERGED', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' });
    const cursor = sourceCursorSchema.parse('2025-01-01T00:00:00.000Z');
    const batch = await pollRepo(fakes, BOARD, pollContext({ cursor }));
    expect(factsOf(batch, 6)).toMatchObject({
      state: 'merged',
      mergeable: 'unknown',
      mergeState: 'unknown',
      mergedAt: new Date(NOW).toISOString(),
    });
  });

  it('reports a PR closed without a merge once the cursor is past bootstrap', async () => {
    created(6);
    expect(pr(fakes, 6, 'close').status).toBe(200);
    const cursor = sourceCursorSchema.parse('2025-01-01T00:00:00.000Z');
    const batch = await pollRepo(fakes, BOARD, pollContext({ cursor }));
    expect(batch.complete).toBe(true);
    const facts = factsOf(batch, 6);
    expect(facts.state).toBe('closed');
    expect(facts).not.toHaveProperty('mergedAt');
    expect(facts.closedAt).toBeDefined();
    expect(facts.closedAt).toBe(facts.updatedAt);
  });

  it('starts the bootstrap cursor at a closed PR newer than every open one', async () => {
    created(1, { updatedAt: '2026-01-01T00:00:00.001Z' });
    created(2, { updatedAt: '2026-01-01T00:00:00.003Z', state: 'CLOSED' });
    const batch = await pollRepo(fakes, BOARD, pollContext());
    expect(batch.complete).toBe(true);
    expect(batch.cursor).toBe('2026-01-01T00:00:00.003Z');
    expect(() => factsOf(batch, 2)).toThrow('PR 2 was not delivered');
  });

  it('starts the bootstrap cursor of a repository with only closed PRs at the newest', async () => {
    created(3, { updatedAt: '2026-01-01T00:00:00.002Z', state: 'CLOSED' });
    const batch = await pollRepo(fakes, BOARD, pollContext());
    expect(batch.complete).toBe(true);
    expect(batch.cursor).toBe('2026-01-01T00:00:00.002Z');
    expect(batch.items).toEqual([]);
  });

  it('answers a missing aliased PR with null and a NOT_FOUND error at its path', async () => {
    const response = await postQuery(fakeFetch(fakes), detailQuery([999]));
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Record<string, unknown>;
      errors: { type: string; path: unknown[] }[];
    };
    expect(body.data['pr0']).toEqual({ pullRequest: null });
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]).toMatchObject({ type: 'NOT_FOUND', path: ['pr0', 'pullRequest'] });
  });

  it('turns a missing PR into not_found, keeps the batch complete and delivers its sibling', async () => {
    created(1);
    const missing = { kind: 'pr' as const, repo: BOARD, number: 999 };
    const sibling = { kind: 'pr' as const, repo: BOARD, number: 1 };
    const batch = await pollRepo(
      fakes,
      BOARD,
      pollContext({ observe: { prs: [missing, sibling], tickets: [], sessions: [] } }),
    );
    expect(batch.complete).toBe(true);
    expect(batch.entities).toEqual([
      { ref: missing, status: 'not_found' },
      { ref: sibling, status: 'ok' },
    ]);
    expect(factsOf(batch, 1).number).toBe(1);
  });

  it('answers null closing references', async () => {
    created(1, { headRefName: 'no-link', closingIssuesReferences: null });
    const batch = await pollRepo(fakes, BOARD);
    expect(batch.complete).toBe(true);
    expect(factsOf(batch, 1).ticketKeys).toEqual([]);
  });

  it('answers null closing nodes with a non-null pageInfo and keeps seeded casing', async () => {
    created(1, {
      closingIssuesReferences: [
        null,
        { number: 7, repository: { nameWithOwner: 'Stand-Org/Board' } },
      ],
    });
    const response = await postQuery(fakeFetch(fakes), detailQuery([1], true));
    const body = (await response.json()) as {
      data: { pr0: { pullRequest: { closingIssuesReferences: unknown } } };
    };
    expect(body.data.pr0.pullRequest.closingIssuesReferences).toEqual({
      nodes: [null, { number: 7, repository: { nameWithOwner: 'Stand-Org/Board' } }],
      pageInfo: { hasNextPage: false, endCursor: 'fake:closingIssuesReferences:2' },
    });
    const batch = await pollRepo(fakes, BOARD);
    expect(factsOf(batch, 1).ticketKeys).toEqual([`${BOARD}#7`]);
  });

  it('finds a repository under another letter case', async () => {
    created(1);
    const response = await postQuery(fakeFetch(fakes), detailQuery([1]), {
      owner: 'Stand-Org',
      repo: 'BOARD',
    });
    const body = (await response.json()) as { data: { pr0: { pullRequest: unknown } } };
    expect(body.data.pr0.pullRequest).not.toBeNull();
  });
});

describe('pagination', () => {
  const CURSOR = sourceCursorSchema.parse('2025-01-01T00:00:00.000Z');
  const many = <T>(make: (i: number) => T): T[] =>
    Array.from({ length: 101 }, (_, i) => make(i + 1));
  const comment = (i: number) => ({
    author: { __typename: 'User', login: `commenter-${String(i)}` },
    createdAt: new Date(Date.parse(AT) + i * 1000).toISOString(),
  });

  it('reads every connection past its first page through the real adapter', async () => {
    created(1, {
      contexts: many((i) => ({
        __typename: 'StatusContext',
        context: `status-${String(i)}`,
        state: 'SUCCESS',
        createdAt: AT,
        isRequired: false,
      })),
      reviews: many((i) => ({
        author: { __typename: 'User', login: `reviewer-${String(i)}` },
        state: 'APPROVED',
        commit: { oid: SHA },
        submittedAt: AT,
      })),
      reviewThreads: many(() => ({ isResolved: false })),
      reviewRequests: many((i) => ({
        requestedReviewer: { __typename: 'User', login: `asked-${String(i)}` },
        asCodeOwner: false,
      })),
      closingIssuesReferences: many((i) => ({
        number: i,
        repository: { nameWithOwner: BOARD },
      })),
      comments: many(comment),
    });
    const ref = { kind: 'pr' as const, repo: BOARD, number: 1 };
    const batch = await pollRepo(
      fakes,
      BOARD,
      pollContext({ observe: { prs: [ref], tickets: [], sessions: [] } }),
    );
    expect(batch.complete).toBe(true);
    const facts = factsOf(batch, 1);
    expect(facts.checks).toHaveLength(101);
    expect(facts.reviews).toHaveLength(101);
    expect(facts.reviewThreads).toHaveLength(101);
    expect(facts.reviewRequests).toHaveLength(101);
    expect(facts.feedback).toHaveLength(202);
    expect(facts.feedbackComplete).toBe(true);
  });

  it('reads comments back to the cursor through the real adapter', async () => {
    created(1, { comments: Array.from({ length: 250 }, (_, i) => comment(i)) });
    const ref = { kind: 'pr' as const, repo: BOARD, number: 1 };
    const batch = await pollRepo(
      fakes,
      BOARD,
      pollContext({
        observe: { prs: [ref], tickets: [], sessions: [] },
        feedbackCursors: [{ ref, id: 'IC_1_120', postedAt: comment(120).createdAt }],
      }),
    );
    const facts = factsOf(batch, 1);
    expect(facts.feedback?.filter((entry) => entry.kind === 'comment')).toHaveLength(200);
    expect(facts.feedback?.[0]).toMatchObject({ id: 'IC_1_50', author: { type: 'user' } });
    expect(facts.feedbackComplete).toBe(true);
  });

  it.each([
    ['bootstrap', undefined],
    ['a later poll', CURSOR],
  ])('discovers 101 PRs over two pages on %s', async (_name, cursor) => {
    for (let number = 1; number <= 101; number += 1)
      created(number, { updatedAt: new Date(NOW + number).toISOString() }, SERVICE);
    const batch = await pollRepo(fakes, SERVICE, pollContext({ cursor }));
    expect(batch.complete).toBe(true);
    expect(batch.items).toHaveLength(101);
  });

  it.each([
    ['closing, with a cursor', BOARD, CURSOR],
    ['no closing, with a cursor', SERVICE, CURSOR],
    ['no closing, on bootstrap', SERVICE, undefined],
  ])('answers an observed PR in PrBatch: %s', async (_name, repo, cursor) => {
    created(1, {}, repo);
    const ref = { kind: 'pr' as const, repo, number: 1 };
    const batch = await pollRepo(
      fakes,
      repo,
      pollContext({ cursor, observe: { prs: [ref], tickets: [], sessions: [] } }),
    );
    expect(batch.complete).toBe(true);
    expect(batch.entities).toEqual([{ ref, status: 'ok' }]);
    expect(factsOf(batch, 1).repo).toBe(repo);
  });

  it('answers newest first and honours states', async () => {
    created(1, { updatedAt: '2026-01-01T00:00:00.001Z' });
    created(2, { updatedAt: '2026-01-01T00:00:00.003Z', state: 'MERGED' });
    created(3, { updatedAt: '2026-01-01T00:00:00.002Z' });
    const read = async (bootstrap: boolean): Promise<number[]> => {
      const response = await postQuery(fakeFetch(fakes), discoveryQuery(bootstrap));
      const body = (await response.json()) as {
        data: { repository: { pullRequests: { nodes: { number: number }[] } } };
      };
      return body.data.repository.pullRequests.nodes.map((node) => node.number);
    };
    expect(await read(false)).toEqual([2, 3, 1]);
    expect(await read(true)).toEqual([3, 1]);
  });
});

describe('updatedAt', () => {
  it('moves strictly forward under a fixed clock and takes a later now as given', () => {
    let now = NOW;
    fakes = githubFakes(() => now);
    const at = (result: { body: unknown }): string =>
      (result.body as { updatedAt: string }).updatedAt;
    const first = at(pr(fakes, 1, 'create'));
    const second = at(pr(fakes, 1, 'ci-green'));
    const third = at(pr(fakes, 1, 'approve'));
    expect(Date.parse(first)).toBe(NOW);
    expect(Date.parse(second)).toBe(NOW + 1);
    expect(Date.parse(third)).toBe(NOW + 2);
    now = NOW + 60_000;
    expect(Date.parse(at(pr(fakes, 1, 'conflict')))).toBe(NOW + 60_000);
  });
});

describe('feedback verbs', () => {
  const iso = (ms: number): string => new Date(ms).toISOString();
  const updatedAt = (result: { body: unknown }): number =>
    Date.parse((result.body as { updatedAt: string }).updatedAt);

  it('adds comments and reviews on the head that reach PrFacts.feedback', async () => {
    let now = NOW;
    fakes = githubFakes(() => now);
    created(1, { headRefOid: SHA });
    const steps: [string, Record<string, unknown>][] = [
      ['comment', {}],
      ['comment', { bot: true }],
      ['comment', { author: 'carol', bot: true }],
      ['review', { state: 'CHANGES_REQUESTED' }],
      ['review', { state: 'COMMENTED', bot: true }],
      ['review', { state: 'APPROVED', author: 'dave' }],
      ['comment', { body: 'Review completed.\n\n<!-- board-reviewer-progress:1 -->' }],
    ];
    let last = NOW;
    for (const [verb, extra] of steps) {
      now += 1_000;
      const result = pr(fakes, 1, verb, extra);
      expect(result.status).toBe(200);
      expect(updatedAt(result)).toBeGreaterThan(last);
      last = updatedAt(result);
    }
    const ref = { kind: 'pr' as const, repo: BOARD, number: 1 };
    const batch = await pollRepo(
      fakes,
      BOARD,
      pollContext({ observe: { prs: [ref], tickets: [], sessions: [] } }),
      () => now,
    );
    const facts = factsOf(batch, 1);
    const at = (step: number) => iso(NOW + step * 1_000);
    const url = `https://github.stand.invalid/${BOARD}/pull/1`;
    expect(facts.feedback).toEqual(
      expect.arrayContaining([
        {
          kind: 'comment',
          id: 'IC_1_0',
          author: { login: 'stand-reviewer', type: 'user' },
          postedAt: at(1),
          url: `${url}#issuecomment-0`,
        },
        {
          kind: 'comment',
          id: 'IC_1_1',
          author: { login: 'stand-bot', type: 'bot' },
          postedAt: at(2),
          url: `${url}#issuecomment-1`,
        },
        {
          kind: 'comment',
          id: 'IC_1_2',
          author: { login: 'carol', type: 'bot' },
          postedAt: at(3),
          url: `${url}#issuecomment-2`,
        },
        {
          kind: 'review',
          id: 'PRR_1_0',
          author: { login: 'stand-reviewer', type: 'user' },
          postedAt: at(4),
          state: 'changes_requested',
          url: `${url}#pullrequestreview-0`,
        },
        {
          kind: 'review',
          id: 'PRR_1_1',
          author: { login: 'stand-bot', type: 'bot' },
          postedAt: at(5),
          state: 'commented',
          url: `${url}#pullrequestreview-1`,
        },
        {
          kind: 'review',
          id: 'PRR_1_2',
          author: { login: 'dave', type: 'user' },
          postedAt: at(6),
          state: 'approved',
          url: `${url}#pullrequestreview-2`,
        },
        {
          kind: 'comment',
          id: 'IC_1_3',
          author: { login: 'stand-reviewer', type: 'user' },
          postedAt: at(7),
          statusComment: true,
          url: `${url}#issuecomment-3`,
        },
      ]),
    );
    expect(facts.feedback).toHaveLength(7);
    expect(facts.reviews).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reviewer: 'stand-reviewer', commitSha: SHA }),
        expect.objectContaining({ reviewer: 'dave', commitSha: SHA }),
      ]),
    );
    expect(facts.reviewRequests).toEqual([]);
  });

  it('edits a comment at the stand clock, leaves updatedAt, and the index reads the PR again', async () => {
    let now = NOW;
    fakes = githubFakes(() => now);
    created(1);
    expect(pr(fakes, 1, 'ci-green').status).toBe(200);
    expect(pr(fakes, 1, 'comment').status).toBe(200);
    const ref = { kind: 'pr' as const, repo: BOARD, number: 1 };
    const context = pollContext({ observe: { prs: [ref], tickets: [], sessions: [] } });
    const source = repoSource(fakes, BOARD, () => now);
    const details = () =>
      (
        fakes.control({ system: 'github', verb: 'inspect', args: {} }).body as {
          requests: { operation: string }[];
        }
      ).requests.filter(({ operation }) => operation === 'PrDetails').length;
    // A full read without a fingerprint, then an indexed one; the third poll reuses the facts.
    await source.poll(context);
    const before = factsOf(await source.poll(context), 1);
    expect(before.feedback?.[0]).not.toHaveProperty('editedAt');
    const read = details();
    await source.poll(context);
    expect(details()).toBe(read);

    now += 5_000;
    const edited = pr(fakes, 1, 'edit', { index: 0, body: 'Edited.' });
    expect(edited.body).toEqual({ pr: `${BOARD}#1`, editedAt: iso(now) });
    const second = pr(fakes, 1, 'edit', { index: 0 });
    expect(second.body).toEqual({ pr: `${BOARD}#1`, editedAt: iso(now + 1) });
    const after = factsOf(await source.poll(context), 1);
    expect(details()).toBe(read + 1);
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.feedback?.[0]).toMatchObject({ id: 'IC_1_0', editedAt: iso(now + 1) });
    expect(pr(fakes, 1, 'edit', { index: 1 }).status).toBe(404);
    expect(pr(fakes, 1, 'edit', {}).status).toBe(400);
  });

  it('lists seeded inline comments under their review with url and thread id', async () => {
    created(1, {
      reviews: [
        {
          author: { __typename: 'User', login: 'stand-reviewer' },
          state: 'COMMENTED',
          commit: { oid: SHA },
          submittedAt: AT,
        },
      ],
      reviewThreads: [
        { isResolved: false, comments: [{ review: 0 }, { review: null, lastEditedAt: AT }] },
      ],
    });
    const facts = factsOf(await pollRepo(fakes, BOARD), 1);
    const url = `https://github.stand.invalid/${BOARD}/pull/1`;
    expect(facts.feedback).toEqual([
      expect.objectContaining({
        id: 'PRR_1_0',
        url: `${url}#pullrequestreview-0`,
        comments: [{ id: 'PRRC_1_0_0', url: `${url}#discussion_r0_0`, threadId: 'PRRT_1_0' }],
      }),
    ]);
    expect(facts.reviewThreads).toEqual([
      { resolved: false, id: 'PRRT_1_0', url: `${url}#discussion_r0_0`, outdated: false },
    ]);
  });

  it.each<[string, string, Record<string, unknown>]>([
    ['an empty author', 'comment', { author: '' }],
    ['a non-boolean bot', 'comment', { bot: 'yes' }],
    ['a missing review state', 'review', {}],
    ['an unknown review state', 'review', { state: 'DISMISSED' }],
    ['an unknown field', 'comment', { text: 'hi' }],
    ['a non-string comment body', 'comment', { body: 1 }],
    ['a review body', 'review', { state: 'COMMENTED', body: 'hi' }],
  ])('answers 400 to %s', (_name, verb, extra) => {
    created(1);
    expect(pr(fakes, 1, verb, extra).status).toBe(400);
  });

  it.each<[string, Record<string, unknown>]>([
    ['comment', {}],
    ['review', { state: 'APPROVED' }],
  ])('answers 409 to %s on a merged PR', (verb, extra) => {
    created(1);
    expect(pr(fakes, 1, 'merge').status).toBe(200);
    expect(pr(fakes, 1, verb, extra).status).toBe(409);
  });

  it.each<[string, Record<string, unknown>]>([
    ['comment', {}],
    ['merge', {}],
    ['close', {}],
  ])('answers 409 to %s on a closed PR', (verb, extra) => {
    created(1);
    expect(pr(fakes, 1, 'close').status).toBe(200);
    expect(pr(fakes, 1, verb, extra).status).toBe(409);
  });

  it('keeps the new entries through state and restore', async () => {
    created(1);
    expect(pr(fakes, 1, 'comment').status).toBe(200);
    expect(pr(fakes, 1, 'review', { state: 'COMMENTED', bot: true }).status).toBe(200);
    const before = factsOf(await pollRepo(fakes, BOARD), 1);
    const restored = githubFakes();
    restored.restore(fakes.state());
    expect(factsOf(await pollRepo(restored, BOARD), 1).feedback).toEqual(before.feedback);
    expect(before.feedback).toHaveLength(2);
    expect(violations(restored)).toEqual([]);
  });
});

describe('review thread verbs', () => {
  const url = (i: number) =>
    `https://github.stand.invalid/${BOARD}/pull/1#discussion_r${String(i)}`;
  const threadsOf = async () => factsOf(await pollRepo(fakes, BOARD), 1).reviewThreads;

  it('opens unresolved threads with a review and resolves one by id, then the rest', async () => {
    created(1);
    expect(pr(fakes, 1, 'review', { state: 'APPROVED', threads: 2 }).status).toBe(200);
    expect(pr(fakes, 1, 'review', { state: 'COMMENTED' }).status).toBe(200);
    const open = (i: number, resolved = false) => ({
      resolved,
      id: `PRRT_1_${String(i)}`,
      url: url(i),
      outdated: false,
    });
    expect(await threadsOf()).toEqual([open(0), open(1)]);
    expect(pr(fakes, 1, 'resolve', { thread: 'PRRT_1_1' }).status).toBe(200);
    expect(await threadsOf()).toEqual([open(0), open(1, true)]);
    expect(pr(fakes, 1, 'resolve').status).toBe(200);
    expect(await threadsOf()).toEqual([open(0, true), open(1, true)]);
  });

  it('an inline review owns its thread roots, and a reply adds a commented review by its author', async () => {
    created(1);
    expect(pr(fakes, 1, 'review', { state: 'COMMENTED', threads: 1, inline: true }).status).toBe(
      200,
    );
    expect(pr(fakes, 1, 'review', { state: 'COMMENTED', threads: 1 }).status).toBe(200);
    for (const thread of ['PRRT_1_0', 'PRRT_1_1'])
      expect(pr(fakes, 1, 'reply', { thread, author: 'stand-agent' }).status).toBe(200);
    const facts = factsOf(await pollRepo(fakes, BOARD), 1);
    const inline = (thread: number, comment: number) => ({
      id: `PRRC_1_${String(thread)}_${String(comment)}`,
      url: `${url(thread)}_${String(comment)}`,
      threadId: `PRRT_1_${String(thread)}`,
    });
    expect(
      facts.feedback?.map(({ id, author, comments }) => ({ id, login: author?.login, comments })),
    ).toEqual([
      { id: 'PRR_1_0', login: 'stand-reviewer', comments: [inline(0, 0)] },
      { id: 'PRR_1_1', login: 'stand-reviewer', comments: undefined },
      { id: 'PRR_1_2', login: 'stand-agent', comments: [inline(0, 1)] },
      { id: 'PRR_1_3', login: 'stand-agent', comments: [inline(1, 1)] },
    ]);
    expect(await threadsOf()).toEqual([
      { resolved: false, id: 'PRRT_1_0', url: `${url(0)}_0`, outdated: false },
      { resolved: false, id: 'PRRT_1_1', url: `${url(1)}_0`, outdated: false },
    ]);
  });

  it('lists a seeded outdated thread as outdated', async () => {
    created(1, { reviewThreads: [{ isResolved: false, isOutdated: true }] });
    expect(await threadsOf()).toEqual([
      { resolved: false, id: 'PRRT_1_0', url: url(0), outdated: true },
    ]);
  });

  it('answers 404 to an unknown thread and changes nothing', async () => {
    created(1);
    expect(pr(fakes, 1, 'review', { state: 'COMMENTED', threads: 1 }).status).toBe(200);
    expect(pr(fakes, 1, 'resolve', { thread: 'PRRT_1_1' }).status).toBe(404);
    expect(pr(fakes, 1, 'reply', { thread: 'PRRT_1_1' }).status).toBe(404);
    expect(await threadsOf()).toEqual([
      { resolved: false, id: 'PRRT_1_0', url: url(0), outdated: false },
    ]);
  });

  it.each<[string, string, Record<string, unknown>]>([
    ['negative threads', 'review', { state: 'COMMENTED', threads: -1 }],
    ['fractional threads', 'review', { state: 'COMMENTED', threads: 1.5 }],
    ['an empty thread id', 'resolve', { thread: '' }],
    ['threads on resolve', 'resolve', { threads: 1 }],
    ['a reply without a thread', 'reply', {}],
    ['inline on resolve', 'resolve', { inline: true }],
  ])('answers 400 to %s', (_name, verb, extra) => {
    created(1);
    expect(pr(fakes, 1, verb, extra).status).toBe(400);
  });

  it('answers 409 to resolve on a merged PR', () => {
    created(1);
    expect(pr(fakes, 1, 'merge').status).toBe(200);
    expect(pr(fakes, 1, 'resolve').status).toBe(409);
  });
});

describe('review requests', () => {
  interface Event {
    __typename: string;
    id: string;
    createdAt: string;
    requestedReviewer: unknown;
  }
  interface Timeline {
    nodes: Event[];
    pageInfo: { hasPreviousPage: boolean; startCursor: string | null };
  }
  interface Detail {
    updatedAt: string;
    headRefOid: string;
    author: { login: string } | null;
    reviews: { nodes: Record<string, unknown>[] };
    reviewRequests: { nodes: unknown[] };
    timelineItems: Timeline;
  }
  interface Answer {
    data: {
      pr0?: { pullRequest: Detail | null };
      repository?: { pullRequest: { timelineItems: Timeline } | null };
    };
    errors?: { type: string; path: unknown[] }[];
  }
  const REVIEWER = 'stand-reviewer';
  const user = (login: string) => ({ __typename: 'User', login });
  const pending = (reviewer: object) => ({ requestedReviewer: reviewer, asCodeOwner: false });
  const read = async (
    query: string,
    variables?: Record<string, unknown>,
    from: Fakes = fakes,
  ): Promise<Answer> => {
    const response = await postQuery(fakeFetch(from), query, variables);
    expect(response.status).toBe(200);
    return (await response.json()) as Answer;
  };
  const detail = async (from: Fakes = fakes): Promise<Detail> => {
    const answer = await read(timelineDetail([1]), undefined, from);
    expect(answer.errors).toBeUndefined();
    const found = answer.data.pr0?.pullRequest;
    if (found == null) throw new Error('PR 1 was not answered');
    return found;
  };
  const request = (verb: string, reviewer: unknown) =>
    pr(fakes, 1, verb, reviewer === undefined ? {} : { reviewer });

  it('adds and removes a user request, each with its event at the new updatedAt', async () => {
    created(1, { reviewRequests: [] });
    const added = request('request-review', 'dave');
    expect(added.status).toBe(200);
    const first = await detail();
    expect(first.reviewRequests.nodes).toEqual([pending(user('dave'))]);
    const requested = {
      __typename: 'ReviewRequestedEvent',
      id: 'RRE_1_0',
      createdAt: first.updatedAt,
      requestedReviewer: user('dave'),
    };
    expect(first.timelineItems.nodes).toEqual([requested]);
    expect(added.body).toEqual({ pr: `${BOARD}#1`, updatedAt: first.updatedAt });

    expect(request('remove-review-request', 'dave').status).toBe(200);
    const second = await detail();
    expect(Date.parse(second.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));
    expect(second.reviewRequests.nodes).toEqual([]);
    expect(second.timelineItems.nodes).toEqual([
      requested,
      {
        __typename: 'ReviewRequestRemovedEvent',
        id: 'RRRE_1_1',
        createdAt: second.updatedAt,
        requestedReviewer: user('dave'),
      },
    ]);
  });

  it('requests a team by org/slug, which no user review drops', async () => {
    created(1, { reviewRequests: [] });
    expect(request('request-review', 'stand-org/reviewers').status).toBe(200);
    const team = { __typename: 'Team', slug: 'reviewers' };
    expect(pr(fakes, 1, 'review', { state: 'APPROVED', author: 'reviewers' }).status).toBe(200);
    const after = await detail();
    expect(after.reviewRequests.nodes).toEqual([pending(team)]);
    expect(after.timelineItems.nodes.map((event) => event.requestedReviewer)).toEqual([team]);
    expect(request('remove-review-request', 'stand-org/reviewers').status).toBe(200);
    expect((await detail()).reviewRequests.nodes).toEqual([]);
  });

  it('names the removed entry with its own type in the removed event', async () => {
    const mannequin = { __typename: 'Mannequin', login: 'ghost' };
    created(1, { reviewRequests: [pending(mannequin)] });
    expect(request('remove-review-request', 'ghost').status).toBe(200);
    expect((await detail()).timelineItems.nodes.at(-1)).toMatchObject({
      __typename: 'ReviewRequestRemovedEvent',
      requestedReviewer: mannequin,
    });
  });

  it.each<[number, string, string]>([
    [409, 'request-review', REVIEWER],
    [404, 'remove-review-request', 'dave'],
    [404, 'remove-review-request', 'stand-org/reviewers'],
  ])('answers %i to %s %s and changes nothing', async (status, verb, reviewer) => {
    created(1);
    const before = await detail();
    expect(request(verb, reviewer).status).toBe(status);
    expect(await detail()).toEqual(before);
  });

  it.each<[string, string, unknown]>(
    ['request-review', 'remove-review-request'].flatMap((verb) => [
      [verb, 'an empty reviewer', ''],
      [verb, 'a nested team', 'a/b/c'],
      [verb, 'a space', 'a b'],
      [verb, 'no reviewer', undefined],
    ]),
  )('answers 400 to %s with %s and changes nothing', async (verb, _name, reviewer) => {
    created(1);
    const before = await detail();
    expect(request(verb, reviewer).status).toBe(400);
    expect(await detail()).toEqual(before);
  });

  it('drops the pending request of any reviewer who reviews, on the head', async () => {
    created(1, { reviewRequests: [] });
    expect(request('request-review', 'dave').status).toBe(200);
    expect(request('request-review', REVIEWER).status).toBe(200);
    expect(pr(fakes, 1, 'review', { state: 'COMMENTED', author: 'dave' }).status).toBe(200);
    const answer = await read(detailQuery([1]));
    const found = answer.data.pr0?.pullRequest;
    expect(found?.reviewRequests.nodes).toEqual([pending(user(REVIEWER))]);
    expect(found?.reviews.nodes).toHaveLength(1);
    expect(found?.reviews.nodes[0]).toMatchObject({
      id: 'PRR_1_0',
      author: user('dave'),
      state: 'COMMENTED',
      commit: { oid: found?.headRefOid },
      submittedAt: found?.updatedAt,
    });
  });

  it('pages the timeline back from the newest 50 events, with a null reviewer answered null', async () => {
    const requestEvents = Array.from({ length: 51 }, (_, i) => ({
      __typename: 'ReviewRequestedEvent',
      requestedReviewer: i === 50 ? null : user(`r${String(i)}`),
      createdAt: new Date(NOW - (51 - i) * 1_000).toISOString(),
    }));
    created(1, { requestEvents });
    const newest = (await detail()).timelineItems;
    expect(newest.nodes).toHaveLength(50);
    expect(newest.nodes.map(({ id }) => id)).toEqual(
      Array.from({ length: 50 }, (_, i) => `RRE_1_${String(i + 1)}`),
    );
    expect(newest.nodes.at(-1)).toEqual({ id: 'RRE_1_50', ...requestEvents[50] });
    expect(newest.pageInfo).toEqual({ hasPreviousPage: true, startCursor: 'fake:timelineItems:1' });

    const older = await read(TIMELINE_PAGE, {
      owner: 'stand-org',
      repo: 'board',
      number: 1,
      before: newest.pageInfo.startCursor,
    });
    expect(older.errors).toBeUndefined();
    expect(older.data.repository?.pullRequest?.timelineItems).toEqual({
      nodes: [{ id: 'RRE_1_0', ...requestEvents[0] }],
      pageInfo: { hasPreviousPage: false, startCursor: 'fake:timelineItems:0' },
    });
  });

  it('answers a missing PR with null and NOT_FOUND on both timeline reads', async () => {
    const aliased = await read(timelineDetail([999]));
    expect(aliased.data.pr0).toEqual({ pullRequest: null });
    expect(aliased.errors).toHaveLength(1);
    expect(aliased.errors?.[0]).toMatchObject({ type: 'NOT_FOUND', path: ['pr0', 'pullRequest'] });
    const paged = await read(TIMELINE_PAGE, {
      owner: 'stand-org',
      repo: 'board',
      number: 999,
      before: 'fake:timelineItems:0',
    });
    expect(paged.data.repository).toEqual({ pullRequest: null });
    expect(paged.errors).toHaveLength(1);
    expect(paged.errors?.[0]).toMatchObject({
      type: 'NOT_FOUND',
      path: ['repository', 'pullRequest'],
    });
  });

  it('gives a default create one request event at its updatedAt, unless events are seeded', async () => {
    created(1);
    const fresh = await detail();
    expect(fresh.timelineItems.nodes).toEqual([
      {
        __typename: 'ReviewRequestedEvent',
        id: 'RRE_1_0',
        createdAt: fresh.updatedAt,
        requestedReviewer: user(REVIEWER),
      },
    ]);
    expect(fresh.updatedAt).toBe(new Date(NOW).toISOString());
    fakes.reset();
    created(1, { requestEvents: [] });
    expect((await detail()).timelineItems.nodes).toEqual([]);
  });

  it('keeps the events through state and restore', async () => {
    created(1);
    expect(request('request-review', 'dave').status).toBe(200);
    const before = await detail();
    expect(before.timelineItems.nodes).toHaveLength(2);
    const restored = githubFakes();
    restored.restore(fakes.state());
    expect(await detail(restored)).toEqual(before);
    expect(violations(restored)).toEqual([]);
  });

  it('answers the PR author that create seeds', async () => {
    created(1, { author: { login: 'stand-colleague' } });
    expect((await detail()).author).toEqual({ login: 'stand-colleague' });
  });

  describe('timeline shapes', () => {
    it.each([false, true])('knows the timeline PrDetails for closing %s', (closing) => {
      for (const numbers of [[1], [7, 8, 9]])
        expect(isKnownShape(timelineDetail(numbers, closing))).toBe(true);
      expect(timelineDetail([7, 8, 9], closing).split('timelineItems(')).toHaveLength(4);
    });

    it('knows the timeline PrPage before-page', () => {
      expect(isKnownShape(TIMELINE_PAGE)).toBe(true);
    });

    it.each([false, true])(
      'knows the reviews-flow reads of the adapter for closing %s',
      (closing) => {
        for (const numbers of [[1], [7, 8, 9]]) {
          expect(isKnownShape(detailQuery(numbers, closing, false, true))).toBe(true);
          expect(isKnownShape(indexQuery(numbers, false, true))).toBe(true);
        }
        expect(isKnownShape(pageQuery('timelineItems'))).toBe(true);
      },
    );

    it('knows no legacy form of a timeline document', () => {
      const recording = JSON.parse(
        readFileSync(
          new URL('../recordings/github-pr/stand-org-board.json', import.meta.url),
          'utf8',
        ),
      ) as { exchanges: { request: { body: { query: string } } }[] };
      const recorded = recording.exchanges[1]?.request.body.query ?? '';
      // The legacy marker; a re-record in the current form must fail here, not as a leak.
      expect(recorded).toContain('query PrDetails');
      expect(recorded).toContain('rateLimit { remaining resetAt }');
      const noClosing = recorded.replaceAll(
        '\n closingIssuesReferences(first: 100) { nodes { number repository { nameWithOwner } } pageInfo { hasNextPage endCursor } }',
        '',
      );
      expect(noClosing).not.toBe(recorded);
      expect(noClosing).not.toContain('closingIssuesReferences');
      expect(isKnownShape(recorded)).toBe(true);
      expect(isKnownShape(noClosing)).toBe(true);

      const spliced = recorded.replaceAll(
        '\n closingIssuesReferences(first: 100)',
        ` ${TIMELINE}\n closingIssuesReferences(first: 100)`,
      );
      const splicedNoClosing = noClosing.replaceAll(
        '\n reviewRequests(first: 100)',
        ` ${TIMELINE}\n reviewRequests(first: 100)`,
      );
      expect(spliced).toContain('timelineItems(');
      expect(splicedNoClosing).toContain('timelineItems(');
      expect(isKnownShape(spliced)).toBe(false);
      expect(isKnownShape(splicedNoClosing)).toBe(false);

      // Swapping the rate limit alone is the legacy form of a page with no edited fields.
      expect(
        isKnownShape(pageQuery('reviewRequests').replace('cost limit remaining', 'remaining')),
      ).toBe(true);
      expect(isKnownShape(TIMELINE_PAGE.replace('cost limit remaining', 'remaining'))).toBe(false);
    });
  });

  it('review-requests seed answers two request events and one review', async () => {
    const refuse = () => Promise.reject(new Error('The seed reached Slack.'));
    const scenarioFakes = createScenarioFakes({
      fake: (body) => Promise.resolve(fakes.control(body)),
      slackOutbox: refuse,
      slackClick: refuse,
      slackCommand: refuse,
    });
    const board = { poll: () => Promise.resolve({}) } as unknown as Board;
    const entities = await reviewRequests.seed(board, scenarioFakes, { now: () => NOW });
    expect(entities).toEqual({ prs: { colleague: `${BOARD}#1` } });

    const answer = await detail();
    expect(answer.author).toEqual({ login: 'stand-colleague' });
    const [first, second] = answer.timelineItems.nodes;
    expect(answer.timelineItems.nodes).toEqual([
      {
        __typename: 'ReviewRequestedEvent',
        id: 'RRE_1_0',
        createdAt: first?.createdAt,
        requestedReviewer: user(REVIEWER),
      },
      {
        __typename: 'ReviewRequestedEvent',
        id: 'RRE_1_1',
        createdAt: second?.createdAt,
        requestedReviewer: user(REVIEWER),
      },
    ]);
    expect(Date.parse(second?.createdAt ?? '')).toBeGreaterThan(Date.parse(first?.createdAt ?? ''));
    expect(answer.reviews.nodes).toHaveLength(1);
    expect(answer.reviews.nodes[0]).toMatchObject({
      id: 'PRR_1_0',
      author: user(REVIEWER),
      state: 'COMMENTED',
      commit: { oid: answer.headRefOid },
    });
    expect(answer.reviewRequests.nodes).toEqual([pending(user(REVIEWER))]);
  });
});

describe('default branch', () => {
  const branch = (args: Record<string, unknown>) =>
    fakes.control({ system: 'github', verb: 'branch', args });
  const runs = async () => {
    const response = await postQuery(fakeFetch(fakes), discoveryQuery());
    const body = (await response.json()) as {
      data: { repository: { defaultBranchRef: unknown } };
    };
    return body.data.repository.defaultBranchRef as {
      name: string;
      target: {
        oid: string;
        statusCheckRollup: {
          contexts: {
            nodes: { name: string; conclusion: string; checkSuite: { workflowRun: unknown } }[];
          };
        };
      };
    } | null;
  };

  it('answers defaultBranchRef null until branch sets a head', async () => {
    expect(await runs()).toBeNull();
    expect((await pollRepo(fakes, BOARD)).defaultBranch).toBeUndefined();
    expect(branch({ repo: BOARD, state: 'red' }).status).toBe(200);
    const batch = await pollRepo(fakes, BOARD);
    expect(batch.defaultBranch).toMatchObject({
      state: 'red',
      branch: 'main',
      check: 'build',
      url: `https://github.stand.invalid/${BOARD}/actions/runs/1`,
    });
    expect((await pollRepo(fakes, SERVICE)).defaultBranch).toBeUndefined();
    expect(branch({ repo: BOARD, state: 'green' }).status).toBe(200);
    expect((await pollRepo(fakes, BOARD)).defaultBranch).toMatchObject({ state: 'green' });
  });

  it('marks the branch run push and scheduledFailure schedule', async () => {
    expect(branch({ repo: BOARD, state: 'green', scheduledFailure: 'nightly' }).status).toBe(200);
    const ref = await runs();
    expect(ref?.target.statusCheckRollup.contexts.nodes).toMatchObject([
      {
        name: 'build',
        conclusion: 'SUCCESS',
        checkSuite: { workflowRun: { event: 'push', workflow: { id: 'W_stand_ci' } } },
      },
      {
        name: 'nightly',
        conclusion: 'FAILURE',
        checkSuite: { workflowRun: { event: 'schedule', workflow: { id: 'W_stand_nightly' } } },
      },
    ]);
    expect((await pollRepo(fakes, BOARD)).defaultBranch).toMatchObject({ state: 'green' });
  });

  it('looks back seven first parents for the most recent checked default-branch commit', async () => {
    expect(branch({ repo: BOARD, state: 'red' }).status).toBe(200);
    const head = await runs();
    for (let i = 0; i < 7; i += 1)
      expect(branch({ repo: BOARD, state: 'unchecked' }).status).toBe(200);
    expect((await pollRepo(fakes, BOARD)).defaultBranch).toMatchObject({
      state: 'red',
      sha: head?.target.oid,
    });
    expect(branch({ repo: BOARD, state: 'unchecked' }).status).toBe(200);
    expect((await pollRepo(fakes, BOARD)).defaultBranch).toBeUndefined();
  });

  it('refuses a bad branch request and keeps heads through state and restore', async () => {
    expect(branch({ repo: BOARD, state: 'amber' }).status).toBe(400);
    expect(branch({ repo: 'stand-org/other', state: 'red' }).status).toBe(400);
    expect(branch({ repo: BOARD, state: 'red' }).status).toBe(200);
    const before = await runs();
    const restored = githubFakes();
    restored.restore(fakes.state());
    expect((await pollRepo(restored, BOARD)).defaultBranch).toMatchObject({
      state: 'red',
      sha: before?.target.oid,
    });
    fakes.reset();
    expect(await runs()).toBeNull();
  });

  it('knows the recorded PrBatch without the default-branch fragment', () => {
    for (const bootstrap of [false, true]) {
      const legacy = discoveryQuery(bootstrap).replace(` ${client.DEFAULT_BRANCH_FIELDS}`, '');
      expect(legacy).not.toContain('defaultBranchRef');
      expect(isKnownShape(legacy.replace('cost limit remaining', 'remaining'))).toBe(true);
    }
  });
});

describe('commits', () => {
  const C1 = '1'.repeat(40);
  const C2 = '2'.repeat(40);
  const C3 = '3'.repeat(40);
  const BASE = 'b'.repeat(40);
  const seeded = {
    headRefOid: C2,
    commits: [
      { oid: C1, parents: [BASE], changed: ['back/'] },
      { oid: C2, parents: [C1], changed: ['back/', 'package.json'] },
    ],
    reviews: [
      {
        author: { __typename: 'User', login: 'alice' },
        state: 'APPROVED',
        commit: { oid: C1 },
        submittedAt: AT,
      },
    ],
  };
  type Entry = { name: string; type: string; mode: number; oid: string };
  type Node = {
    commit: {
      oid: string;
      tree: { entries: Entry[] };
      parents: { totalCount: number; nodes: { oid: string; tree: { entries: Entry[] } }[] };
    };
  };
  async function commitsOf(number = 1) {
    const response = await postQuery(fakeFetch(fakes), commitsQuery(), {
      owner: 'stand-org',
      repo: 'board',
      number,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: {
        repository: {
          pullRequest: {
            commits: { totalCount: number; pageInfo: { hasPreviousPage: boolean }; nodes: Node[] };
          };
        };
      };
    };
    return body.data.repository.pullRequest.commits;
  }
  const differing = (a: Entry[], b: Entry[]) =>
    a
      .filter((entry) => b.find((other) => other.name === entry.name)?.oid !== entry.oid)
      .map((entry) => (entry.type === 'tree' ? `${entry.name}/` : entry.name))
      .sort();

  it('answers PrCommits from seeded commits', async () => {
    created(1, seeded);
    const commits = await commitsOf();
    expect(commits.totalCount).toBe(2);
    expect(commits.pageInfo.hasPreviousPage).toBe(false);
    const [first, second] = commits.nodes;
    expect(first?.commit.oid).toBe(C1);
    expect(first?.commit.parents).toMatchObject({ totalCount: 1, nodes: [{ oid: BASE }] });
    // Git's modes as GraphQL numbers: 040000 for a tree, 100644 for a file.
    expect(first?.commit.tree.entries.map(({ name, type, mode }) => [name, type, mode])).toEqual(
      expect.arrayContaining([
        ['README.md', 'blob', 0o100644],
        ['back', 'tree', 0o40000],
        ['package.json', 'blob', 0o100644],
      ]),
    );
    // Each commit's tree differs from its first parent's exactly at the entries it lists.
    const base = first?.commit.parents.nodes[0]?.tree.entries ?? [];
    expect(differing(first?.commit.tree.entries ?? [], base)).toEqual(['back/']);
    const parent = second?.commit.parents.nodes[0];
    expect(parent?.oid).toBe(C1);
    expect(differing(second?.commit.tree.entries ?? [], parent?.tree.entries ?? [])).toEqual([
      'back/',
      'package.json',
    ]);
    // A push appends a commit on the old head that changes nothing.
    expect(pr(fakes, 1, 'push', { sha: C3 }).status).toBe(200);
    const pushed = await commitsOf();
    expect(pushed.totalCount).toBe(3);
    const last = pushed.nodes.at(-1)?.commit;
    expect(last?.oid).toBe(C3);
    expect(last?.parents.nodes.map(({ oid }) => oid)).toEqual([C2]);
    expect(differing(last?.tree.entries ?? [], last?.parents.nodes[0]?.tree.entries ?? [])).toEqual(
      [],
    );
  });

  it('defaults to one commit at the head and refuses seeded commits that end elsewhere', async () => {
    created(2, { headRefOid: C3 });
    const commits = await commitsOf(2);
    expect(commits.nodes.map(({ commit }) => commit.oid)).toEqual([C3]);
    expect(commits.nodes[0]?.commit.parents.totalCount).toBe(1);
    const wrong = pr(fakes, 3, 'create', { seed: { ...seeded, headRefOid: C3 } });
    expect(wrong.status).toBe(400);
  });

  it('answers PrBases with each PR base branch, main unless seeded', async () => {
    created(1, seeded);
    created(2, { baseRefName: 'release' });
    const response = await postQuery(fakeFetch(fakes), basesQuery([1, 2]), {
      owner: 'stand-org',
      repo: 'board',
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Record<string, unknown> };
    expect(body.data['pr0']).toEqual({ pullRequest: { baseRefName: 'main' } });
    expect(body.data['pr1']).toEqual({ pullRequest: { baseRefName: 'release' } });
  });

  it('the real adapter reads approvalPairs for a requested PR from the fake', async () => {
    created(1, seeded);
    const ref = { kind: 'pr' as const, repo: BOARD, number: 1 };
    const context = pollContext({ observe: { prs: [ref], tickets: [], sessions: [] } });
    const batch = await pollRepo(fakes, BOARD, context);
    expect(batch.complete).toBe(true);
    expect(batch.items[0]).toMatchObject({
      approvalPairs: [
        { approvedSha: C1, headSha: C2, commitsAfter: 1, changed: ['back/', 'package.json'] },
      ],
    });
    expect(pr(fakes, 1, 'approve').status).toBe(200);
    expect(pr(fakes, 1, 'push', { sha: C3 }).status).toBe(200);
    const pushed = await pollRepo(fakes, BOARD, context);
    expect(pushed.items[0]).toMatchObject({
      approvalPairs: [
        { approvedSha: C1, headSha: C3, commitsAfter: 2, changed: ['back/', 'package.json'] },
        { approvedSha: C2, headSha: C3, commitsAfter: 1, changed: [] },
      ],
    });
  });

  it('base-merge makes a two-parent head with the old tree, which the approval watch skips', async () => {
    created(1, seeded);
    const ref = { kind: 'pr' as const, repo: BOARD, number: 1 };
    const context = pollContext({ observe: { prs: [ref], tickets: [], sessions: [] } });
    expect(pr(fakes, 1, 'approve').status).toBe(200);
    expect(pr(fakes, 1, 'base-merge', { sha: C3 }).status).toBe(200);
    const commits = await commitsOf();
    expect(commits.totalCount).toBe(3);
    const merge = commits.nodes.at(-1)?.commit;
    expect(merge?.oid).toBe(C3);
    const parents = merge?.parents.nodes.map(({ oid }) => oid) ?? [];
    expect(parents).toHaveLength(2);
    expect(parents[0]).toBe(C2);
    const base = parents[1];
    expect(base).toMatch(/^[0-9a-f]{40}$/);
    expect(commits.nodes.map(({ commit }) => commit.oid)).not.toContain(base);
    const head = commits.nodes.find(({ commit }) => commit.oid === C2)?.commit;
    expect(differing(merge?.tree.entries ?? [], head?.tree.entries ?? [])).toEqual([]);
    const batch = await pollRepo(fakes, BOARD, context);
    expect(batch.items[0]).toMatchObject({
      approvalPairs: [
        { approvedSha: C1, headSha: C3, commitsAfter: 1, changed: ['back/', 'package.json'] },
        { approvedSha: C2, headSha: C3, commitsAfter: 0, changed: [] },
      ],
    });
  });

  it('base-merge --carry-reviews moves only the reviews on the old head', async () => {
    created(1, seeded);
    created(2, seeded);
    created(3, seeded);
    const ref = (number: number) => ({ kind: 'pr' as const, repo: BOARD, number });
    const context = pollContext({ observe: { prs: [ref(1), ref(2)], tickets: [], sessions: [] } });
    for (const number of [1, 2]) expect(pr(fakes, number, 'approve').status).toBe(200);
    expect(pr(fakes, 1, 'base-merge', { sha: C3, carryReviews: true }).status).toBe(200);
    expect(pr(fakes, 2, 'base-merge', { sha: C3 }).status).toBe(200);
    const batch = await pollRepo(fakes, BOARD, context);
    const carried = factsOf(batch, 1);
    expect(carried.reviews.map(({ reviewer, commitSha }) => [reviewer, commitSha])).toEqual([
      ['alice', C1],
      ['stand-reviewer', C3],
    ]);
    const kept = factsOf(batch, 2);
    expect(kept.reviews.map(({ reviewer, commitSha }) => [reviewer, commitSha])).toEqual([
      ['alice', C1],
      ['stand-reviewer', C2],
    ]);
    const pairsOf = (number: number) =>
      (batch.items as { kind: string; facts: PrFacts; approvalPairs?: unknown }[]).find(
        ({ kind, facts }) => kind === 'pr' && facts.number === number,
      )?.approvalPairs;
    expect(pairsOf(1)).toEqual([
      { approvedSha: C1, headSha: C3, commitsAfter: 1, changed: ['back/', 'package.json'] },
    ]);
    expect(pairsOf(2)).toEqual([
      { approvedSha: C1, headSha: C3, commitsAfter: 1, changed: ['back/', 'package.json'] },
      { approvedSha: C2, headSha: C3, commitsAfter: 0, changed: [] },
    ]);
    expect(pr(fakes, 3, 'merge').status).toBe(200);
    expect(pr(fakes, 3, 'base-merge', { sha: C3, carryReviews: true }).status).toBe(409);
  });

  // `merged` is the base parent the earlier base-merge to C3 derived.
  it.each([
    { row: 'the current head', sha: () => C3, carryReviews: false },
    { row: 'the current head, carried', sha: () => C3, carryReviews: true },
    { row: 'an older listed commit', sha: () => C1, carryReviews: false },
    { row: 'a seeded unlisted base parent', sha: () => BASE, carryReviews: false },
    { row: 'a seeded unlisted base parent, carried', sha: () => BASE, carryReviews: true },
    {
      row: 'the base parent of a base-merge',
      sha: (merged: string) => merged,
      carryReviews: false,
    },
    {
      row: 'the base parent of a base-merge, carried',
      sha: (merged: string) => merged,
      carryReviews: true,
    },
  ])(
    'refuses a base-merge sha already in the PR history ($row) and changes nothing',
    async (row) => {
      created(1, seeded);
      const ref = { kind: 'pr' as const, repo: BOARD, number: 1 };
      const context = pollContext({ observe: { prs: [ref], tickets: [], sessions: [] } });
      expect(pr(fakes, 1, 'approve').status).toBe(200);
      expect(pr(fakes, 1, 'base-merge', { sha: C3 }).status).toBe(200);
      const commits = await commitsOf();
      const merged = commits.nodes.at(-1)?.commit.parents.nodes[1]?.oid ?? '';
      expect(merged).toMatch(/^[0-9a-f]{40}$/);
      const before = await pollRepo(fakes, BOARD, context);
      const sha = row.sha(merged);
      const result = pr(fakes, 1, 'base-merge', { sha, carryReviews: row.carryReviews });
      expect(result).toEqual({
        status: 409,
        body: { error: `${sha} is already in the history of ${BOARD}#1.` },
      });
      expect(await commitsOf()).toEqual(commits);
      const after = await pollRepo(fakes, BOARD, context);
      expect(factsOf(after, 1)).toEqual(factsOf(before, 1));
      // Exact pairs, so a `notCounted: 'history_rewritten'` would fail.
      expect(after.items[0]).toEqual(
        expect.objectContaining({
          approvalPairs: [
            { approvedSha: C1, headSha: C3, commitsAfter: 1, changed: ['back/', 'package.json'] },
            { approvedSha: C2, headSha: C3, commitsAfter: 0, changed: [] },
          ],
        }),
      );
    },
  );
});

describe('state and restore', () => {
  it('gives a fresh fake the same pull requests, unaffected by later changes', async () => {
    created(1, { title: 'Seeded' });
    created(2);
    const before = await pollRepo(fakes, BOARD);
    const state = fakes.state();
    expect(pr(fakes, 1, 'merge').status).toBe(200);
    created(3);

    const restored = githubFakes();
    restored.restore(state);
    const after = await pollRepo(restored, BOARD);
    expect(factsOf(after, 1)).toEqual(factsOf(before, 1));
    expect(factsOf(after, 2)).toEqual(factsOf(before, 2));
    expect(after.items.filter(({ kind }) => kind === 'pr')).toHaveLength(2);
    expect(pr(restored, 1, 'merge').status).toBe(200);
    expect(violations(restored)).toEqual([]);
  });
});

describe('request log', () => {
  const inspect = (target: Fakes = fakes, args: unknown = {}) =>
    target.control({ system: 'github', verb: 'inspect', args });
  const logged = (target: Fakes = fakes) =>
    (inspect(target).body as { requests: { seq: number; operation: string }[] }).requests;

  it('lists each answered request with its operation, repo and PR numbers', async () => {
    created(1);
    created(2);
    const fetcher = fakeFetch(fakes);
    for (const query of [discoveryQuery(), indexQuery([2, 1]), detailQuery([2])])
      expect((await postQuery(fetcher, query)).ok).toBe(true);
    const page = { owner: 'stand-org', repo: 'service', number: 2, after: 'fake:reviews:1' };
    expect((await postQuery(fetcher, pageQuery('reviews'), page)).ok).toBe(true);

    const at = new Date(NOW).toISOString();
    expect(inspect()).toEqual({
      status: 200,
      body: {
        requests: [
          { seq: 1, at, operation: 'PrBatch', repo: BOARD, numbers: [], points: 1 },
          { seq: 2, at, operation: 'PrIndex', repo: BOARD, numbers: [2, 1], points: 2 },
          { seq: 3, at, operation: 'PrDetails', repo: BOARD, numbers: [2], points: 5 },
          { seq: 4, at, operation: 'PrPage', repo: SERVICE, numbers: [2], points: 3 },
        ],
      },
    });
  });

  it('keeps the newest 500 entries and clears them on reset', async () => {
    const fetcher = fakeFetch(fakes);
    for (let i = 0; i < 501; i += 1) await postQuery(fetcher, discoveryQuery());
    const requests = logged();
    expect(requests).toHaveLength(500);
    expect(requests.at(0)?.seq).toBe(2);
    expect(requests.at(-1)?.seq).toBe(501);

    fakes.reset();
    expect(logged()).toEqual([]);
    await postQuery(fetcher, discoveryQuery());
    expect(logged().map(({ seq }) => seq)).toEqual([1]);
  });

  it('changes no pull request and refuses arguments', async () => {
    created(1);
    await pollRepo(fakes, BOARD);
    const state = fakes.state();

    expect(inspect().status).toBe(200);
    expect(inspect(fakes, { number: 1 })).toMatchObject({ status: 400 });
    expect(fakes.state()).toEqual(state);
    expect(pr(fakes, 1, 'merge').status).toBe(200);
  });
});

describe('linked PR volume', () => {
  it('polls 100 linked PRs in bounded chunks and reuses the unchanged ones', async () => {
    const numbers = Array.from({ length: 100 }, (_, i) => i + 1);
    for (const number of numbers.slice(0, 95)) created(number, { state: 'MERGED' });
    for (const number of numbers.slice(95)) {
      created(number);
      expect(pr(fakes, number, 'ci-green').status).toBe(200);
    }
    const aliases = new Map<string, number[]>();
    const inner = fakeFetch(fakes);
    const counting: typeof fetch = (input, init) => {
      const query = (JSON.parse(init?.body as string) as { query: string }).query;
      const operation = /^query (\w+)/.exec(query)?.[1] ?? '';
      aliases.set(operation, [
        ...(aliases.get(operation) ?? []),
        query.match(/pr\d+: repository/g)?.length ?? 0,
      ]);
      return inner(input, init);
    };
    const source = repoSource(fakes, BOARD, () => NOW, counting);
    const refs = numbers.map((number) => ({ kind: 'pr' as const, repo: BOARD, number }));
    const context = pollContext({
      observe: { prs: refs, tickets: [], sessions: [] },
      cursor: sourceCursorSchema.parse(new Date(NOW).toISOString()),
    });
    const batch = await source.poll(context);
    expect(batch.complete).toBe(true);
    expect(batch.entities).toHaveLength(100);
    expect(batch.entities.every((entity) => entity.status === 'ok')).toBe(true);
    expect(batch.items).toHaveLength(100);
    expect(aliases.get('PrIndex')).toEqual([50, 50]);
    expect(aliases.get('PrDetails')).toHaveLength(10);
    expect(Math.max(...(aliases.get('PrDetails') ?? []))).toBeLessThanOrEqual(10);
    aliases.clear();
    const again = await source.poll(context);
    expect(again.complete).toBe(true);
    expect(again.entities.every((entity) => entity.status === 'ok')).toBe(true);
    expect(again.items).toEqual(batch.items);
    expect(aliases.get('PrIndex')).toEqual([50, 50]);
    expect(aliases.has('PrDetails')).toBe(false);
  });
});

describe('state probes and reopen', () => {
  it('returns only selected identity/state fields and deterministic reported cost', async () => {
    created(7, { state: 'CLOSED' });
    const response = await postQuery(fakeFetch(fakes), stateQuery([7]));
    expect(await response.json()).toEqual({
      data: {
        rateLimit: {
          cost: 1,
          limit: 5000,
          remaining: 5000,
          resetAt: new Date(NOW + 3_600_000).toISOString(),
        },
        pr0: { pullRequest: { number: 7, state: 'CLOSED' } },
      },
    });
  });
  it('reopens only closed unmerged PRs, clears closedAt and preserves the head', async () => {
    created(7, { state: 'CLOSED', headRefOid: SHA });
    expect(pr(fakes, 7, 'reopen').status).toBe(200);
    expect(factsOf(await pollRepo(fakes, BOARD), 7)).toMatchObject({ state: 'open', headSha: SHA });
    const response = await postQuery(fakeFetch(fakes), detailQuery([7]));
    expect(await response.json()).toMatchObject({
      data: { pr0: { pullRequest: { closedAt: null, mergedAt: null } } },
    });
    expect(pr(fakes, 7, 'reopen').status).toBe(409);
    expect(pr(fakes, 7, 'merge').status).toBe(200);
    expect(pr(fakes, 7, 'reopen').status).toBe(409);
    const cursor = sourceCursorSchema.parse('2025-01-01T00:00:00.000Z');
    expect(factsOf(await pollRepo(fakes, BOARD, pollContext({ cursor })), 7).state).toBe('merged');
  });
});

describe('draft and ready', () => {
  it('set isDraft at a new updatedAt, keep the head and the requests, and refuse an ended PR', async () => {
    created(7, { headRefOid: SHA });
    const before = factsOf(await pollRepo(fakes, BOARD), 7);
    expect(before).toMatchObject({ draft: false, headSha: SHA });
    expect(before.reviewRequests).toHaveLength(1);
    let last = before.updatedAt;
    for (const [verb, draft] of [
      ['draft', true],
      ['ready', false],
    ] as const) {
      const { status, body } = pr(fakes, 7, verb);
      expect(status).toBe(200);
      const { updatedAt } = body as { updatedAt: string };
      expect(Date.parse(updatedAt)).toBeGreaterThan(Date.parse(last));
      last = updatedAt;
      expect(factsOf(await pollRepo(fakes, BOARD), 7)).toMatchObject({
        draft,
        headSha: SHA,
        reviewRequests: before.reviewRequests,
      });
    }
    expect(pr(fakes, 7, 'close').status).toBe(200);
    for (const verb of ['draft', 'ready']) expect(pr(fakes, 7, verb).status).toBe(409);
  });
});

describe('ProjectMirror', () => {
  const MIRROR = { owner: 'stand-org', number: 1, field: 'Status', value: 'Ready' };
  const LIVE = new URL(
    '../../adapters/test/github/fixtures/project-mirror/live-snapshot.json',
    import.meta.url,
  );
  const variables = (extra: Record<string, unknown> = {}) => ({
    owner: 'stand-org',
    repo: 'board',
    projectOwner: 'stand-org',
    number: 1,
    field: 'Status',
    ...extra,
  });
  interface Answer {
    data: { repositoryOwner: { projectV2: { field: unknown } | null } | null; repository: unknown };
    errors?: { type: string; path: unknown[]; message: string }[];
  }
  const ask = async (extra: Record<string, unknown> = {}): Promise<Answer> => {
    const response = await postQuery(fakeFetch(fakes), PROJECT_MIRROR_QUERY, variables(extra));
    expect(response.status).toBe(200);
    return (await response.json()) as Answer;
  };
  /** Every key path of a response, with list indexes collapsed, as the shape to compare. */
  const keyPaths = (value: unknown, path = ''): string[] => {
    if (Array.isArray(value))
      return [...new Set(value.flatMap((item) => keyPaths(item, `${path}[]`)))];
    if (value === null || typeof value !== 'object') return [path];
    return Object.entries(value).flatMap(([key, child]) => keyPaths(child, `${path}.${key}`));
  };
  const read = () =>
    readProjectMirror(
      { repo: BOARD, mirror: MIRROR },
      {
        token: 'dummy',
        now: () => NOW,
        fetch: fakeFetch(fakes),
        signal: new AbortController().signal,
      },
    );
  const states = async () =>
    Object.fromEntries((await read()).readiness.map(({ key, state }) => [key, state]));

  beforeEach(() => {
    fakes = issueFakes();
    for (const number of [1, 2]) expect(issue(fakes, number, 'open').status).toBe(200);
    expect(issue(fakes, 1, 'project-status', { status: 'Ready' }).status).toBe(200);
    expect(issue(fakes, 2, 'project-status', { status: 'Backlog' }).status).toBe(200);
  });

  it('knows the adapter document', () => {
    expect(isKnownShape(PROJECT_MIRROR_QUERY)).toBe(true);
  });

  it('answers with the key paths of the live recording', async () => {
    const live: unknown = JSON.parse(readFileSync(LIVE, 'utf8'));
    expect(new Set(keyPaths(await ask()))).toEqual(new Set(keyPaths(live)));
  });

  it('matches the ProjectV2Owner fragment on the Organization stand-org', async () => {
    const { data, errors } = await ask();
    expect(errors).toBeUndefined();
    expect(data.repositoryOwner?.projectV2).toMatchObject({
      id: 'PVT_stand_1',
      title: 'Stand roadmap',
    });
  });

  it('answers another Project number with NOT_FOUND at the live path', async () => {
    const { data, errors } = await ask({ number: 2 });
    expect(data.repositoryOwner).toEqual({ projectV2: null });
    expect(errors).toEqual([
      {
        type: 'NOT_FOUND',
        path: ['repositoryOwner', 'projectV2'],
        message: 'Could not resolve to a ProjectV2 with the number 2.',
      },
    ]);
    await expect(
      readProjectMirror(
        { repo: BOARD, mirror: { ...MIRROR, number: 2 } },
        {
          token: 'dummy',
          now: () => NOW,
          fetch: fakeFetch(fakes),
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toMatchObject({ kind: 'auth', code: 'mirror_project_forbidden' });
  });

  it('answers another field name with NOT_FOUND at the live path and no item values', async () => {
    const { data, errors } = await ask({ field: 'NoSuchField' });
    expect(data.repositoryOwner?.projectV2?.field).toBeNull();
    expect(errors).toEqual([
      {
        type: 'NOT_FOUND',
        path: ['repositoryOwner', 'projectV2', 'field'],
        message:
          'Could not resolve to a Unions::ProjectV2FieldConfiguration with the name NoSuchField',
      },
    ]);
    expect(JSON.stringify(data.repository)).not.toContain('optionId');
  });

  it('gives the real reader each issue-fake status: Ready in, every other path out', async () => {
    const one = `${BOARD}#1`;
    const two = `${BOARD}#2`;
    expect((await read()).title).toBe('Stand roadmap');
    expect(await states()).toEqual({ [one]: 'ready', [two]: 'not_ready' });
    for (const status of ['Backlog', 'Done', 'none', 'archived', 'removed']) {
      expect(issue(fakes, 1, 'project-status', { status: 'Ready' }).status).toBe(200);
      expect(issue(fakes, 1, 'project-status', { status }).status).toBe(200);
      expect(await states(), status).toEqual({ [one]: 'not_ready', [two]: 'not_ready' });
    }
    expect(issue(fakes, 2, 'project-status', { status: 'Ready' }).status).toBe(200);
    expect(issue(fakes, 1, 'close').status).toBe(200);
    expect(await states()).toEqual({ [two]: 'ready' });
  });

  it('logs the read with its synthetic cost', async () => {
    await read();
    const { requests } = fakes.control({ system: 'github', verb: 'inspect', args: {} }).body as {
      requests: { operation: string; repo: string; numbers: number[]; points?: number }[];
    };
    expect(requests).toEqual([
      expect.objectContaining({ operation: 'ProjectMirror', repo: BOARD, numbers: [1], points: 1 }),
    ]);
  });
});
