// PR discovery of a reviews-flow source: other authors' PRs found for review, the selection token
// in the cursor and the one re-list it triggers. Flow-less discovery: discovery.test.ts.
import { configSchema, sourceCursorSchema, type Adapter, type Batch } from '@spur-board/contracts';
import { describe, expect, it, vi } from 'vitest';
import { discoveryQuery, pageQuery } from '../../src/github/client.ts';
import {
  discover,
  selectPr,
  selectionToken,
  type ReviewSelection,
} from '../../src/github/discovery.ts';
import { githubSources } from '../../src/github/index.ts';

const old = '2026-01-01T00:00:00.000Z';
const newer = '2026-01-02T00:00:00.000Z';
const node = (number: number, updatedAt: string, login = 'operator', state = 'OPEN') => ({
  number,
  updatedAt,
  author: { login },
  state,
});
const conn = (nodes: unknown[], endCursor: string | null = null) => ({
  nodes,
  pageInfo: { hasNextPage: endCursor !== null, endCursor },
});
const response = (data: object) =>
  new Response(
    JSON.stringify({
      data: { rateLimit: { remaining: 90, resetAt: '2026-01-03T00:00:00.000Z' }, ...data },
    }),
  );
/** One project on demo/widgets, with a reviews flow for `reviewerLogin` and `teams` if given. */
function config(teams?: string[], reviewerLogin = 'reviewer') {
  return configSchema.parse({
    projects: [
      {
        id: 'demo',
        tracker: {
          type: 'jira',
          baseUrl: 'https://jira.example.test',
          jql: 'project = DEMO',
          doneStatuses: ['Done'],
          readyStatuses: ['Ready'],
        },
        repos: ['demo/widgets'],
        operatorGithubLogin: 'operator',
        ...(teams === undefined ? {} : { flows: { reviews: { reviewerLogin, teams } } }),
      },
    ],
    operator: { slack: 'U123' },
    digest: { tz: 'UTC' },
    // The mocks report 90 requests left; no reserve, so detail reads are never deferred.
    github: { reserveRemaining: 0 },
  });
}
const reviewsConfig = (teams: string[] = [], reviewerLogin = 'reviewer') =>
  config(teams, reviewerLogin);
function adapter(fetcher: typeof fetch, configured = reviewsConfig()): Adapter {
  const source = githubSources(configured, {
    token: 'synthetic',
    now: Date.now,
    fetch: fetcher,
  })[0];
  if (source === undefined) throw new Error('Missing GitHub source');
  return source.adapter;
}
const context = {
  observe: { prs: [], tickets: [], sessions: [] },
  cursor: sourceCursorSchema.parse(old),
  signal: new AbortController().signal,
};
type Reviewer = NonNullable<
  Parameters<typeof selectPr>[0]['reviewRequests']
>['nodes'][number]['requestedReviewer'];
/** A reviews-flow listing node with its pending `requests` and the reviewer's `reviews`. */
const flowNode = (
  number: number,
  updatedAt: string,
  login: string,
  requests: Reviewer[] = [],
  { more = false, reviews = [] as unknown[] } = {},
) => ({
  ...node(number, updatedAt, login),
  reviewRequests: {
    nodes: requests.map((requestedReviewer) => ({ requestedReviewer })),
    pageInfo: { hasNextPage: more },
  },
  reviews: { nodes: reviews },
});
const user = (login: string): Reviewer => ({ __typename: 'User', login });
const team = (slug: string, type: 'Team' | 'EnterpriseTeam' = 'Team'): Reviewer => ({
  __typename: type,
  slug,
});
/** A PR detail as a reviews-flow source reads it, with no checks, reviews or events. */
const detail = (number: number, login: string) => ({
  id: `PR_${String(number)}`,
  number,
  url: `https://github.com/demo/widgets/pull/${String(number)}`,
  title: 'Widget',
  updatedAt: newer,
  mergedAt: null,
  closedAt: null,
  state: 'OPEN',
  isDraft: false,
  mergeable: 'UNKNOWN',
  mergeStateStatus: 'BLOCKED',
  author: { login },
  headRefName: 'widget',
  headRefOid: 'a'.repeat(40),
  statusCheckRollup: null,
  reviews: conn([]),
  comments: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
  reviewThreads: conn([]),
  reviewRequests: conn([]),
  timelineItems: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
});
interface Sent {
  url: string;
  query: string;
  variables: Record<string, unknown>;
}
/**
 * Answers each listing request (`PrBatch`, `DiscoveryPage`) with the next of `listings`, and each
 * detail read with the PRs it names, authored as the listing said.
 */
function flowFetcher(listings: object[]) {
  const sent: Sent[] = [];
  const authors = new Map<number, string>();
  const fetcher = vi.fn<typeof fetch>((input, init) => {
    const body = JSON.parse(init?.body as string) as Omit<Sent, 'url'>;
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    sent.push({ url, ...body });
    const operation = /^query (\w+)/.exec(body.query)?.[1];
    if (operation === 'PrDetails') {
      const numbers = [...body.query.matchAll(/pullRequest\(number: (\d+)\)/g)].map((match) =>
        Number(match[1]),
      );
      return Promise.resolve(
        response(
          Object.fromEntries(
            numbers.map((number, i) => [
              `pr${String(i)}`,
              { pullRequest: detail(number, authors.get(number) ?? 'operator') },
            ]),
          ),
        ),
      );
    }
    const next = listings.shift();
    if (next === undefined) throw new Error(`Unexpected ${String(operation)} request`);
    const listed = (next as { repository?: { pullRequests?: { nodes?: unknown[] } } }).repository
      ?.pullRequests?.nodes as { number: number; author: { login: string } }[] | undefined;
    for (const item of listed ?? []) authors.set(item.number, item.author.login);
    return Promise.resolve(response(next));
  });
  return { fetcher, sent };
}
const listing = (nodes: unknown[], endCursor: string | null = null, baseline: unknown[] = []) => ({
  repository: { pullRequests: conn(nodes, endCursor), mergedBaseline: { nodes: baseline } },
});
const tokenOf = (teams: string[] = [], login = 'reviewer') => selectionToken({ login, teams });
const factsOf = (batch: Batch, number: number) =>
  batch.items.flatMap((item) =>
    item.kind === 'pr' && item.facts.number === number ? [item.facts] : [],
  )[0];

describe('GitHub review discovery', () => {
  it("selects other authors' PRs requested from the reviewer, a listed team or reviewed by it", () => {
    const reviewer: ReviewSelection = { login: 'Reviewer', teams: ['core'] };
    const nodes = [
      flowNode(1, newer, 'colleague', [user('reviewer')]),
      flowNode(2, newer, 'colleague', [{ __typename: 'Bot', login: 'REVIEWER' }]),
      flowNode(3, newer, 'colleague', [{ __typename: 'Mannequin', login: 'reviewer' }]),
      flowNode(4, newer, 'colleague', [team('Core')]),
      flowNode(5, newer, 'colleague', [team('core', 'EnterpriseTeam')]),
      flowNode(6, newer, 'colleague', [null]),
      flowNode(7, newer, 'colleague', [user('other'), team('web')]),
      flowNode(8, newer, 'colleague', [], { reviews: [{ state: 'COMMENTED' }] }),
      flowNode(9, newer, 'colleague', [user('other')], { more: true }),
      flowNode(10, newer, 'Operator', [user('reviewer')]),
      flowNode(11, newer, 'colleague'),
      { ...flowNode(12, newer, 'colleague'), author: null },
    ];
    expect(nodes.map((item) => selectPr(item, 'operator', reviewer))).toEqual([
      'review',
      'review',
      'review',
      'review',
      'review',
      undefined,
      undefined,
      'review',
      'review',
      'author',
      undefined,
      undefined,
    ]);
    expect(discover(nodes, undefined, 'operator', reviewer).numbers).toEqual([
      1, 2, 3, 4, 5, 8, 9, 10,
    ]);
    // Without a reviewer, only the operator's PRs are kept, whatever the review fields say.
    expect(discover(nodes, undefined, 'operator').numbers).toEqual([10]);
  });
  it('lists open PRs again once when a reviews-flow source meets a plain cursor', async () => {
    const { fetcher, sent } = flowFetcher([
      listing([flowNode(3, '2025-12-30T00:00:00.000Z', 'someone')], 'next'),
      listing([flowNode(2, '2025-12-29T00:00:00.000Z', 'colleague', [user('Reviewer')])]),
    ]);
    const source = adapter(fetcher);
    const batch = await source.poll(context);
    expect(sent.map(({ query }) => /^query (\w+)/.exec(query)?.[1])).toEqual([
      'PrBatch',
      'DiscoveryPage',
      'PrDetails',
    ]);
    expect(sent[0]?.query).toBe(discoveryQuery(true, true, true));
    expect(sent[1]?.query).toBe(pageQuery('pullRequests', true, true));
    expect(sent[0]?.variables).toEqual({ owner: 'demo', repo: 'widgets', login: 'reviewer' });
    expect(sent[1]?.variables).toEqual({
      owner: 'demo',
      repo: 'widgets',
      login: 'reviewer',
      after: 'next',
    });
    expect(sent[2]?.query).toContain('pullRequest(number: 2)');
    expect(sent[2]?.query).not.toContain('pullRequest(number: 3)');
    // The listing reads what selection needs; nothing goes through search or REST.
    expect(sent[0]?.query).toContain('reviewRequests(first: 100)');
    expect(sent[0]?.query).toContain('reviews(first: 1, author: $login');
    for (const request of sent) {
      expect(request.url).toBe('https://api.github.com/graphql');
      expect(request.query).not.toContain('search(');
    }
    expect(batch.complete).toBe(true);
    expect(factsOf(batch, 2)?.foundBy).toBe('review');
    expect(batch.cursor).toBe(`${old}|${tokenOf()}`);

    const next = flowFetcher([listing([])]);
    const again = adapter(next.fetcher);
    const later = await again.poll({ ...context, cursor: batch.cursor });
    expect(next.sent[0]?.query).toBe(discoveryQuery(false, true, true));
    expect(later.cursor).toBe(`${old}|${tokenOf()}`);
  });
  it('keeps a plain cursor when a re-list fails, so the next poll lists again', async () => {
    const pages = flowFetcher([
      listing([flowNode(1, newer, 'colleague', [user('reviewer')])], 'next'),
    ]);
    // The second listing page fails as GitHub's 502 does; every other request goes through.
    const fetcher = vi.fn<typeof fetch>((input, init) =>
      /^query DiscoveryPage/.test((JSON.parse(init?.body as string) as { query: string }).query)
        ? Promise.resolve(new Response('bad gateway', { status: 502 }))
        : pages.fetcher(input, init),
    );
    const batch = await adapter(fetcher).poll(context);
    expect(pages.sent[0]?.query).toBe(discoveryQuery(true, true, true));
    expect(fetcher.mock.results.length).toBeGreaterThan(pages.sent.length);
    expect(batch.complete).toBe(false);
    expect(batch.cursor).toBe(old);

    const next = flowFetcher([listing([])]);
    await adapter(next.fetcher).poll({ ...context, cursor: batch.cursor });
    expect(next.sent[0]?.query).toBe(discoveryQuery(true, true, true));
  });
  it('tags the bootstrap cursor of a reviews-flow source', async () => {
    const { fetcher, sent } = flowFetcher([listing([], null, [{ updatedAt: newer }])]);
    const batch = await adapter(fetcher).poll({
      ...context,
      cursor: undefined,
    });
    expect(sent[0]?.query).toBe(discoveryQuery(true, true, true));
    expect(batch.cursor).toBe(`${newer}|${tokenOf()}`);

    const next = flowFetcher([
      listing(
        [flowNode(5, newer, 'someone'), flowNode(6, old, 'colleague', [user('reviewer')])],
        'unused',
      ),
    ]);
    const later = await adapter(next.fetcher).poll({
      ...context,
      cursor: batch.cursor,
    });
    expect(next.sent.map(({ query }) => query)).toEqual([discoveryQuery(false, true, true)]);
    expect(later.cursor).toBe(`${newer}|${tokenOf()}`);
  });
  it('re-lists once when teams or the reviewer change, not on reorder', async () => {
    const pollWith = async (cursor: string, teams: string[], login = 'reviewer') => {
      const { fetcher, sent } = flowFetcher([listing([])]);
      const batch = await adapter(fetcher, reviewsConfig(teams, login)).poll({
        ...context,
        cursor: sourceCursorSchema.parse(cursor),
      });
      return { first: sent[0]?.query, cursor: batch.cursor };
    };
    const incremental = discoveryQuery(false, true, true);
    const relist = discoveryQuery(true, true, true);
    const stored = `${old}|${tokenOf(['a'])}`;
    expect(await pollWith(stored, ['a'])).toEqual({ first: incremental, cursor: stored });
    const changed = await pollWith(stored, ['A', 'b']);
    expect(changed).toEqual({ first: relist, cursor: `${old}|${tokenOf(['a', 'b'])}` });
    expect(await pollWith(String(changed.cursor), ['b', 'a', 'B'])).toEqual({
      first: incremental,
      cursor: changed.cursor,
    });
    expect(await pollWith(stored, ['a'], 'someone-else')).toEqual({
      first: relist,
      cursor: `${old}|${tokenOf(['a'], 'someone-else')}`,
    });
    expect(tokenOf(['a'], 'Reviewer')).toBe(tokenOf(['a']));
  });
  it('strips a selection token from a flow-less cursor and writes a plain one', async () => {
    const { fetcher, sent } = flowFetcher([
      listing([node(1, newer, 'someone'), node(2, '2025-12-31T00:00:00.000Z')], 'unused'),
    ]);
    const batch = await adapter(fetcher, config()).poll({
      ...context,
      cursor: sourceCursorSchema.parse(`${old}|rv1:abc`),
    });
    expect(sent.map(({ query }) => query)).toEqual([discoveryQuery()]);
    expect(sent[0]?.variables).toEqual({ owner: 'demo', repo: 'widgets' });
    expect(batch.cursor).toBe(newer);
    expect(batch.cursor).toMatch(/^[^|]+$/);
  });
  it('blinds a reviews-flow source without read:org on a listed team request', async () => {
    const path = [
      'repository',
      'pullRequests',
      'nodes',
      0,
      'reviewRequests',
      'nodes',
      0,
      'requestedReviewer',
      'slug',
    ];
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: null,
          errors: [
            {
              type: 'INSUFFICIENT_SCOPES',
              path,
              message: "Your token has not been granted the required scopes: ['read:org']",
            },
          ],
        }),
      ),
    );
    await expect(adapter(fetcher).poll(context)).rejects.toMatchObject({
      kind: 'auth',
      message: 'GitHub token needs read:org for team review requests',
    });
  });
});
