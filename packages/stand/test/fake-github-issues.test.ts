import { configSchema, type Batch, type TicketFacts } from '@spur-board/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGithubIssuesAdapter } from '../../adapters/src/github/issues.ts';
import type { Fakes } from '../src/fakes/fetch.ts';
import { createGithubIssuesFake } from '../src/fakes/github-issues.ts';
import { standConfig } from '../src/stand.ts';
import {
  BOARD,
  fakeFetch,
  issue,
  issueFakes,
  NOW,
  pollContext,
  SERVICE,
  violations,
} from './fake-helpers.ts';

const API = 'https://api.github.com';
const HEADERS = {
  accept: 'application/vnd.github+json',
  authorization: 'Bearer dummy',
  'x-github-api-version': '2022-11-28',
};
const SOURCE = 'github-issues:stand:stand-org/board';

let fakes: Fakes;

beforeEach(() => {
  fakes = issueFakes();
});

afterEach(() => {
  expect(violations(fakes)).toEqual([]);
});

type Filter = { label?: string; milestone?: string };

/** The real GitHub Issues adapter on the fakes; no filter is the stand's own tracker. */
function issuesAdapter(filter: Filter = {}, repo = BOARD) {
  const config = configSchema.parse(standConfig(0));
  const project = config.projects.find(({ tracker }) => tracker.type === 'github-issues');
  if (project?.tracker.type !== 'github-issues') throw new Error('No GitHub Issues tracker');
  return createGithubIssuesAdapter({
    id: SOURCE,
    tracker: { ...project.tracker, repo, ...filter },
    token: 'dummy',
    intervalMs: 5_000,
    now: () => NOW,
    fetch: fakeFetch(fakes),
  });
}

/** Polls once through the real GitHub Issues adapter. */
function pollIssues(filter: Filter = {}, tickets: number[] = [], repo = BOARD): Promise<Batch> {
  return issuesAdapter(filter, repo).poll(
    pollContext({
      observe: {
        prs: [],
        tickets: tickets.map((number) => ({
          kind: 'ticket',
          trackerId: SOURCE,
          key: `${repo}#${String(number)}`,
        })),
        sessions: [],
      },
    }),
  );
}

function facts(batch: Batch): TicketFacts[] {
  return batch.items.flatMap((item) => (item.kind === 'ticket' ? [item.facts] : []));
}

const keys = (batch: Batch): string[] => facts(batch).map(({ key }) => key);

function ok(result: { status: number; body: unknown }): void {
  expect(result.status, JSON.stringify(result.body)).toBe(200);
}

/** A module verb that must answer 200. */
function done(result: { status: number; body: unknown } | undefined): void {
  expect(result?.status, JSON.stringify(result?.body)).toBe(200);
}

function get(path: string, headers: Record<string, string> = HEADERS, method = 'GET') {
  return fakeFetch(fakes)(`${API}${path}`, { method, headers });
}

describe('verbs', () => {
  it('open creates an issue the real adapter lists with its node id, number and title', async () => {
    ok(issue(fakes, 3, 'open', { title: 'Stand task three' }));
    const batch = await pollIssues();
    expect(batch.complete).toBe(true);
    const [only] = facts(batch);
    expect(facts(batch)).toHaveLength(1);
    expect(only).toMatchObject({
      trackerId: SOURCE,
      key: `${BOARD}#3`,
      title: 'Stand task three',
      status: 'open',
      assignee: null,
      sprint: null,
      labels: [],
      inFilter: true,
      updatedAt: new Date(NOW).toISOString(),
    });
    expect(only?.id).toMatch(/^I_[0-9a-f]+$/);
  });

  it('open refuses an open issue and reopens a closed one under the same node id', async () => {
    ok(issue(fakes, 3, 'open'));
    const before = facts(await pollIssues())[0]?.id;
    expect(issue(fakes, 3, 'open').status).toBe(409);
    ok(issue(fakes, 3, 'close'));
    ok(issue(fakes, 3, 'open', { title: 'Renamed' }));
    const [reopened] = facts(await pollIssues());
    expect(reopened).toMatchObject({ id: before, title: 'Renamed', status: 'open' });
  });

  it('close drops the issue from the list, and detail answers it as closed', async () => {
    ok(issue(fakes, 3, 'open'));
    ok(issue(fakes, 3, 'label', { labels: ['on-board'] }));
    ok(issue(fakes, 3, 'close'));
    expect(issue(fakes, 3, 'close').status).toBe(409);
    expect(facts(await pollIssues({ label: 'on-board' }))).toEqual([]);
    const batch = await pollIssues({ label: 'on-board' }, [3]);
    expect(batch.entities).toEqual([expect.objectContaining({ status: 'ok' })]);
    // The adapter judges inFilter on detail by label or milestone alone, not by state.
    expect(facts(batch)).toEqual([
      expect.objectContaining({ key: `${BOARD}#3`, status: 'closed', inFilter: true }),
    ]);
  });

  it('label replaces the labels, and the label filter lists only the labelled issues', async () => {
    for (const number of [1, 2, 3]) ok(issue(fakes, number, 'open'));
    ok(issue(fakes, 1, 'label', { labels: ['on-board', 'bug', 'bug'] }));
    ok(issue(fakes, 2, 'label', { labels: ['bug'] }));
    ok(issue(fakes, 3, 'label', { labels: ['on-board'] }));
    ok(issue(fakes, 3, 'label', { labels: [] }));
    const batch = await pollIssues({ label: 'on-board' });
    expect(keys(batch)).toEqual([`${BOARD}#1`]);
    expect(facts(batch)[0]?.labels).toEqual(['on-board', 'bug']);
    expect(keys(await pollIssues())).toEqual([`${BOARD}#3`, `${BOARD}#2`, `${BOARD}#1`]);
  });

  it('milestone sets and clears the sprint, and the milestone filter lists its issues', async () => {
    for (const number of [1, 2, 3]) ok(issue(fakes, number, 'open'));
    ok(issue(fakes, 1, 'milestone', { milestone: 'Sprint 1' }));
    ok(issue(fakes, 2, 'milestone', { milestone: 'Sprint 2' }));
    ok(issue(fakes, 3, 'milestone', { milestone: 'Sprint 2' }));
    ok(issue(fakes, 3, 'milestone', { milestone: null }));
    const batch = await pollIssues({ milestone: 'Sprint 2' });
    expect(facts(batch)).toEqual([
      expect.objectContaining({ key: `${BOARD}#2`, sprint: 'Sprint 2' }),
    ]);
    await expect(pollIssues({ milestone: 'Sprint 9' })).rejects.toMatchObject({ kind: 'config' });
  });

  it('refuses a verb on a missing issue, an unknown repo and bad arguments', () => {
    expect(issue(fakes, 9, 'close').status).toBe(404);
    expect(issue(fakes, 9, 'label', { labels: ['x'] }).status).toBe(404);
    expect(issue(fakes, 1, 'open', {}, 'stand-org/other').status).toBe(400);
    expect(issue(fakes, 1, 'open', { extra: true }).status).toBe(400);
    expect(issue(fakes, 1, 'label', { labels: [''] }).status).toBe(400);
  });

  it('project-status sets, clears, archives and removes the Project item of open issues', () => {
    const module = createGithubIssuesFake({ now: () => NOW, repos: [BOARD] });
    const set = (number: number, status: unknown) =>
      module.control('issue-project-status', { repo: BOARD, number, status });
    const items = () => module.issueProjects('stand-org', 'board');
    expect(set(1, 'Ready')?.status).toBe(404);
    for (const number of [1, 2, 3]) done(module.control('issue-open', { repo: BOARD, number }));
    expect(items()).toEqual([1, 2, 3].map((number) => ({ number, project: null })));
    expect(set(1, 'Ready')).toEqual({
      status: 200,
      body: { issue: `${BOARD}#1`, project: { option: 'Ready', archived: false } },
    });
    done(set(2, 'Backlog'));
    done(set(3, 'none'));
    expect(items()).toEqual([
      { number: 1, project: { option: 'Ready', archived: false } },
      { number: 2, project: { option: 'Backlog', archived: false } },
      { number: 3, project: { option: null, archived: false } },
    ]);
    done(set(1, 'archived'));
    done(set(2, 'removed'));
    done(module.control('issue-close', { repo: BOARD, number: 3 }));
    expect(items()).toEqual([
      { number: 1, project: { option: 'Ready', archived: true } },
      { number: 2, project: null },
    ]);
    for (const status of ['Blocked', 'ready', '', undefined])
      expect(set(1, status)?.status).toBe(400);
    expect(() => module.issueProjects('stand-org', 'other')).toThrow('Unknown repository');
  });

  it('project-status leaves the issue updatedAt as it was', async () => {
    ok(issue(fakes, 1, 'open'));
    const before = facts(await pollIssues());
    ok(issue(fakes, 1, 'project-status', { status: 'Done' }));
    expect(facts(await pollIssues())).toEqual(before);
  });

  it('moves updatedAt strictly forward under a fixed clock', () => {
    const at = (result: { body: unknown }): number =>
      Date.parse((result.body as { updatedAt: string }).updatedAt);
    expect(at(issue(fakes, 1, 'open'))).toBe(NOW);
    expect(at(issue(fakes, 1, 'label', { labels: ['a'] }))).toBe(NOW + 1);
    expect(at(issue(fakes, 1, 'close'))).toBe(NOW + 2);
  });

  it('keeps each repository apart, and reset clears every issue', async () => {
    ok(issue(fakes, 1, 'open', {}, SERVICE));
    expect(facts(await pollIssues())).toEqual([]);
    expect(keys(await pollIssues({}, [], SERVICE))).toEqual([`${SERVICE}#1`]);
    fakes.reset();
    expect(facts(await pollIssues({}, [], SERVICE))).toEqual([]);
  });
});

/** The real adapter's hold-time read of issue `number` in the stand's board repository. */
function newestComment(number: number) {
  return issuesAdapter().newestComment?.(
    { kind: 'ticket', trackerId: SOURCE, key: `${BOARD}#${String(number)}` },
    { signal: new AbortController().signal },
  );
}

describe('comments', () => {
  it('comment adds a comment the real adapter reads as the newest, moving the gate', async () => {
    ok(issue(fakes, 3, 'open'));
    const before = await newestComment(3);
    expect(before).toMatchObject({ status: 'ok', ticketStatus: 'open', newest: null });
    const first = issue(fakes, 3, 'comment');
    ok(first);
    expect(first.body).toMatchObject({ comment: 1, updatedAt: new Date(NOW + 1).toISOString() });
    ok(issue(fakes, 3, 'comment', { author: 'stand-agent', body: 'Which colour?' }));
    const after = await newestComment(3);
    expect(after).toMatchObject({
      status: 'ok',
      newest: {
        author: 'stand-agent',
        at: new Date(NOW + 2).toISOString(),
        url: expect.stringMatching(
          /^https:\/\/github\.stand\.invalid\/stand-org\/board\/issues\/3#issuecomment-\d+$/,
        ) as unknown,
        excerpt: 'Which colour?',
      },
    });
    if (before?.status !== 'ok' || after?.status !== 'ok') throw new Error('Expected ok reads');
    expect(after.gate).not.toBe(before.gate);
  });

  it('defaults the author to stand-reporter and works on a closed issue', async () => {
    ok(issue(fakes, 3, 'open'));
    ok(issue(fakes, 3, 'comment'));
    expect(await newestComment(3)).toMatchObject({
      status: 'ok',
      ticketStatus: 'open',
      newest: { author: 'stand-reporter' },
    });
    ok(issue(fakes, 3, 'close'));
    ok(issue(fakes, 3, 'comment', { body: 'after the close' }));
    const listed = (await (
      await get('/repos/stand-org/board/issues/3/comments?per_page=100')
    ).json()) as { body: string; user: { login: string } }[];
    expect(listed.at(-1)).toMatchObject({
      body: 'after the close',
      user: { login: 'stand-reporter' },
    });
    // The adapter reads no comments of a closed issue: core refuses to watch one.
    expect(await newestComment(3)).toMatchObject({
      status: 'ok',
      ticketStatus: 'closed',
      newest: null,
    });
  });

  it('lists comments oldest first on pages of 100, so the last page holds the newest', async () => {
    ok(issue(fakes, 3, 'open'));
    for (let index = 0; index < 101; index += 1)
      ok(issue(fakes, 3, 'comment', { body: `comment ${String(index)}` }));
    const path = '/repos/stand-org/board/issues/3/comments?per_page=100';
    const first = (await (await get(path)).json()) as { id: number; body: string }[];
    expect(first).toHaveLength(100);
    expect(first[0]?.body).toBe('comment 0');
    expect(first.map(({ id }) => id)).toEqual([...first.map(({ id }) => id)].sort((a, b) => a - b));
    const last = (await (await get(`${path}&page=2`)).json()) as { body: string }[];
    expect(last.map(({ body }) => body)).toEqual(['comment 100']);
    expect(await newestComment(3)).toMatchObject({ newest: { excerpt: 'comment 100' } });
  });

  it('answers 404 for the comments of a missing issue', async () => {
    const response = await get('/repos/stand-org/board/issues/9/comments?per_page=100');
    expect(response.status).toBe(404);
    expect(await newestComment(9)).toEqual({ status: 'not_found' });
  });

  it('refuses a comment on a missing issue and bad comment arguments', () => {
    expect(issue(fakes, 9, 'comment').status).toBe(404);
    ok(issue(fakes, 1, 'open'));
    expect(issue(fakes, 1, 'comment', { author: '' }).status).toBe(400);
    expect(issue(fakes, 1, 'comment', { body: 7 }).status).toBe(400);
    expect(issue(fakes, 1, 'comment', { text: 'x' }).status).toBe(400);
  });
});

describe('detail', () => {
  it('answers a missing observed issue with 404, which the adapter turns into not_found', async () => {
    ok(issue(fakes, 1, 'open'));
    const batch = await pollIssues({}, [1, 404]);
    expect(batch.complete).toBe(true);
    expect(batch.entities.map(({ status }) => status)).toEqual(['ok', 'not_found']);
  });
});

describe('pagination', () => {
  it('serves page two of 101 issues at /repositories/<id>, which the adapter checks', async () => {
    for (let number = 1; number <= 101; number += 1) ok(issue(fakes, number, 'open'));
    const first = await get('/repos/stand-org/board/issues?state=open&per_page=100');
    expect(((await first.json()) as unknown[]).length).toBe(100);
    const link = first.headers.get('link') ?? '';
    const next = /<([^>]+)>; rel="next"/.exec(link)?.[1] ?? '';
    const repo = (await (await get('/repos/stand-org/board')).json()) as { id: number };
    expect(new URL(next).pathname).toBe(`/repositories/${String(repo.id)}/issues`);
    expect(link).toContain('rel="last"');

    const batch = await pollIssues();
    expect(batch.complete).toBe(true);
    expect(facts(batch)).toHaveLength(101);
  });

  it('pages 101 milestones and finds the last one', async () => {
    for (let number = 1; number <= 101; number += 1) {
      ok(issue(fakes, number, 'open'));
      ok(issue(fakes, number, 'milestone', { milestone: `Sprint ${String(number)}` }));
    }
    const batch = await pollIssues({ milestone: 'Sprint 101' });
    expect(keys(batch)).toEqual([`${BOARD}#101`]);
  });
});

describe('matching', () => {
  const ISSUES = '/repos/stand-org/board/issues';

  it.each<[string, string, Record<string, string>?, string?]>([
    ['unknown path', '/user'],
    ['unknown repo path', '/repos/stand-org/board/pulls'],
    ['trailing slash', `${ISSUES}/`],
    ['unknown repository', '/repos/stand-org/other/issues?state=open&per_page=100'],
    ['unknown repository id', '/repositories/1/issues?state=open&per_page=100'],
    ['unknown query parameter', `${ISSUES}?state=open&per_page=100&sort=updated`],
    ['missing per_page', `${ISSUES}?state=open`],
    ['other state', `${ISSUES}?state=all&per_page=100`],
    ['repeated parameter', `${ISSUES}?state=open&state=open&per_page=100`],
    ['bad page', `${ISSUES}?state=open&per_page=100&page=0`],
    ['unknown milestone number', `${ISSUES}?state=open&per_page=100&milestone=7`],
    ['milestones without state=all', '/repos/stand-org/board/milestones?per_page=100'],
    ['query on the repo lookup', '/repos/stand-org/board?x=1'],
    ['inherited key on the repo lookup', '/repos/stand-org/board?constructor=x'],
    ['inherited key on the list', `${ISSUES}?state=open&per_page=100&toString=x`],
    ['query on the detail', `${ISSUES}/1?x=1`],
    ['comments without per_page', `${ISSUES}/1/comments`],
    ['comments with another per_page', `${ISSUES}/1/comments?per_page=30`],
    ['unknown query on the comments', `${ISSUES}/1/comments?per_page=100&sort=created`],
    ['comments of a non-number', `${ISSUES}/x/comments?per_page=100`],
    ['another issue sub-path', `${ISSUES}/1/events`],
    ['a path under the comments', `${ISSUES}/1/comments/5`],
    ['GraphQL path with a query', '/graphql?x=1'],
    ['missing accept', ISSUES, { authorization: 'Bearer dummy' }],
    ['missing authorization', `${ISSUES}/1`, { ...HEADERS, authorization: '' }],
    ['POST', `${ISSUES}?state=open&per_page=100`, HEADERS, 'POST'],
  ])('logs one violation and refuses: %s', async (_name, path, headers, method) => {
    const response = await get(path, headers, method);
    expect(response.status).toBe(400);
    expect(violations(fakes)).toHaveLength(1);
    fakes.reset();
  });

  it('a mismatched adapter request fails the poll and is logged', async () => {
    fakes = issueFakes();
    const adapter = createGithubIssuesAdapter({
      id: SOURCE,
      tracker: { type: 'github-issues', repo: 'stand-org/unknown' },
      token: 'dummy',
      intervalMs: 5_000,
      now: () => NOW,
      fetch: fakeFetch(fakes),
    });
    const batch = await adapter.poll(pollContext());
    expect(batch.complete).toBe(false);
    expect(violations(fakes)).toEqual([
      expect.objectContaining({ reason: 'Unknown repository stand-org/unknown.' }),
    ]);
    fakes.reset();
  });
});

describe('state and restore', () => {
  it('gives a fresh fake the same issues and milestones, unaffected by later changes', async () => {
    ok(issue(fakes, 1, 'open', { title: 'Seeded' }));
    ok(issue(fakes, 2, 'open'));
    ok(issue(fakes, 2, 'milestone', { milestone: 'Sprint 1' }));
    const before = facts(await pollIssues());
    const state = fakes.state();
    ok(issue(fakes, 1, 'close'));
    ok(issue(fakes, 3, 'open'));

    fakes = issueFakes();
    fakes.restore(state);
    expect(facts(await pollIssues())).toEqual(before);
    expect(issue(fakes, 1, 'open').status).toBe(409);
  });

  it('keeps the comments, and new comment ids stay above the restored ones', async () => {
    ok(issue(fakes, 1, 'open'));
    ok(issue(fakes, 1, 'comment', { body: 'kept' }));
    const before = await newestComment(1);
    const state = fakes.state();
    ok(issue(fakes, 1, 'comment', { body: 'dropped' }));

    fakes = issueFakes();
    fakes.restore(state);
    expect(await newestComment(1)).toEqual(before);
    ok(issue(fakes, 1, 'comment', { body: 'after' }));
    const path = '/repos/stand-org/board/issues/1/comments?per_page=100';
    const ids = ((await (await get(path)).json()) as { id: number }[]).map(({ id }) => id);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBeGreaterThan(ids[0] ?? Infinity);
  });

  it('keeps the Project items, unaffected by later changes', () => {
    const module = createGithubIssuesFake({ now: () => NOW, repos: [BOARD] });
    done(module.control('issue-open', { repo: BOARD, number: 1 }));
    done(module.control('issue-project-status', { repo: BOARD, number: 1, status: 'Ready' }));
    const state = module.state();
    done(module.control('issue-project-status', { repo: BOARD, number: 1, status: 'removed' }));

    const restored = createGithubIssuesFake({ now: () => NOW, repos: [BOARD] });
    restored.restore(state);
    expect(restored.issueProjects('stand-org', 'board')).toEqual([
      { number: 1, project: { option: 'Ready', archived: false } },
    ]);
    expect(module.issueProjects('stand-org', 'board')).toEqual([{ number: 1, project: null }]);
  });
});
