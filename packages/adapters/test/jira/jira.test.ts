import {
  AdapterError,
  COMMENT_EXCERPT_MAX,
  batchSchema,
  commentGateSchema,
  ticketCommentValueSchema,
  type PollContext,
  type TicketEntityRef,
} from '@spur-board/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createJiraAdapter } from '../../src/jira/jira.ts';

const NOW = new Date('2026-01-01T00:00:00.000Z');
/** An injected clock seven seconds ahead of the fake system time. */
const LATER = new Date(NOW.getTime() + 7_000);
const BASE = 'https://jira.example.test';
const FIELD = 'customfield_10020';
const CREDENTIALS = { email: 'operator@example.test', token: 'synthetic-secret' };

function tracker() {
  return {
    type: 'jira' as const,
    baseUrl: BASE,
    jql: 'project = PROJ AND status != Closed',
    projectKeys: ['PROJ'],
    doneStatuses: ['Done'],
    readyStatuses: ['Ready'],
  };
}

function issue(
  id: string,
  key: string,
  sprint: unknown = [{ name: 'Sprint 12', state: 'active' }],
) {
  return {
    id,
    key,
    fields: {
      summary: `Synthetic ticket ${key}`,
      status: { name: 'Ready' },
      assignee: { accountId: 'user-123' },
      labels: ['demo'],
      updated: '2025-12-31T11:00:00.000+0000',
      [FIELD]: sprint,
    },
  };
}

function context(
  tickets: TicketEntityRef[] = [],
  signal = new AbortController().signal,
): PollContext {
  return { observe: { prs: [], tickets, sessions: [] }, signal };
}

function ref(id: string, key: string): TicketEntityRef {
  return { kind: 'ticket', trackerId: 'jira-proj', id, key };
}

interface Call {
  path: string;
  body: Record<string, unknown> | undefined;
  headers: Headers;
  signal: AbortSignal | null;
}

function fake(
  search: (body: Record<string, unknown>) => unknown = () => ({ issues: [] }),
  statuses: () => unknown = () => [{ statuses: [{ name: 'Ready' }, { name: 'Done' }] }],
  byId?: (id: string) => unknown,
) {
  const calls: Call[] = [];
  const fetcher: typeof fetch = (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const body =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    const headers = new Headers(init?.headers);
    calls.push({ path: url.pathname, body, headers, signal: init?.signal ?? null });
    let result: unknown;
    if (url.pathname.endsWith('/statuses')) result = statuses();
    else if (url.pathname.endsWith('/field'))
      result = [{ id: FIELD, schema: { custom: 'com.pyxis.greenhopper.jira:gh-sprint' } }];
    else if (url.pathname.endsWith('/search/jql')) result = search(body ?? {});
    else if (url.pathname.startsWith('/rest/api/3/issue/') && byId)
      result = byId(decodeURIComponent(url.pathname.split('/').at(-1) ?? ''));
    else throw new Error(`Unexpected path ${url.pathname}`);
    if (result instanceof Response) return Promise.resolve(result);
    return Promise.resolve(Response.json(result));
  };
  return { fetcher, calls };
}

function adapter(
  fetcher: typeof fetch,
  current = tracker(),
  warn = vi.fn(),
  now: () => number = () => Date.now(),
) {
  return {
    source: createJiraAdapter({
      id: 'jira-proj',
      tracker: () => current,
      credentials: CREDENTIALS,
      now,
      fetch: fetcher,
      warn,
    }),
    warn,
  };
}

async function rejection(promise: Promise<unknown>): Promise<AdapterError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AdapterError) return error;
    throw error;
  }
  throw new Error('Expected a Jira adapter failure');
}

/** A fetch that never answers; it rejects with the signal's reason once the signal aborts. */
const hanging: typeof fetch = (_input, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(init.signal?.reason as Error);
    });
  });

/** Records how `promise` settles without awaiting it. */
function settle(promise: Promise<unknown>): { settled: boolean; error?: unknown } {
  const state: { settled: boolean; error?: unknown } = { settled: false };
  promise.then(
    () => {
      state.settled = true;
    },
    (error: unknown) => {
      state.settled = true;
      state.error = error;
    },
  );
  return state;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Jira adapter', () => {
  it('resolves a manually included key before its stable id is known', async () => {
    const pending: TicketEntityRef = { kind: 'ticket', trackerId: 'jira-proj', key: 'PROJ-9' };
    const { fetcher, calls } = fake(
      () => ({ issues: [], isLast: true }),
      undefined,
      () => issue('109', 'PROJ-9'),
    );
    const result = await adapter(fetcher).source.poll(context([pending]));
    expect(batchSchema.safeParse(result).success).toBe(true);
    expect(result.entities).toEqual([{ ref: pending, status: 'ok' }]);
    expect(result.items).toMatchObject([
      { kind: 'ticket', facts: { id: '109', key: 'PROJ-9', inFilter: false } },
    ]);
    expect(calls.some((call) => call.path.endsWith('/issue/PROJ-9'))).toBe(true);
  });

  it.each([
    [404, 'not_found'],
    [403, 'no_access'],
  ] as const)('reports a pending key HTTP %i as %s', async (status, outcome) => {
    const pending: TicketEntityRef = { kind: 'ticket', trackerId: 'jira-proj', key: 'PROJ-9' };
    const { fetcher } = fake(
      () => ({ issues: [], isLast: true }),
      undefined,
      () => new Response('', { status }),
    );
    const result = await adapter(fetcher).source.poll(context([pending]));
    expect(result.entities).toEqual([{ ref: pending, status: outcome }]);
    expect(result.items).toEqual([]);
  });

  it('walks the full JQL filter and normalizes stable ticket facts', async () => {
    const { fetcher, calls } = fake((body) => {
      if (body['nextPageToken'] === undefined)
        return { issues: [issue('100', 'PROJ-1')], nextPageToken: 'page-2' };
      if (body['nextPageToken'] === 'page-2')
        return {
          issues: [
            issue('101', 'PROJ-2', [
              { name: 'Old', state: 'closed' },
              { name: 'Next', state: 'future' },
            ]),
          ],
          nextPageToken: 'page-3',
        };
      return { issues: [issue('102', 'PROJ-3', [])], isLast: true };
    });
    const { source } = adapter(fetcher, tracker(), vi.fn(), () => LATER.getTime());
    const poll = new AbortController();
    const result = await source.poll(context([], poll.signal));

    expect(source.intervalMs).toBe(120_000);
    expect(batchSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({
      source: 'jira-proj',
      observedAt: LATER.toISOString(),
      complete: true,
      entities: [],
    });
    expect(result.items.map((item) => item.facts)).toEqual([
      {
        trackerId: 'jira-proj',
        id: '100',
        key: 'PROJ-1',
        title: 'Synthetic ticket PROJ-1',
        status: 'Ready',
        assignee: 'user-123',
        sprint: 'Sprint 12',
        labels: ['demo'],
        inFilter: true,
        url: `${BASE}/browse/PROJ-1`,
        updatedAt: '2025-12-31T11:00:00.000Z',
      },
      expect.objectContaining({ id: '101', key: 'PROJ-2', sprint: 'Next', inFilter: true }),
      expect.objectContaining({ id: '102', key: 'PROJ-3', sprint: null, inFilter: true }),
    ]);
    expect(
      calls
        .filter((call) => call.path.endsWith('/search/jql'))
        .map((call) => call.body?.['nextPageToken']),
    ).toEqual([undefined, 'page-2', 'page-3']);
    expect(calls[0]?.path).toBe('/rest/api/3/project/PROJ/statuses');
    expect(calls[1]?.path).toBe('/rest/api/3/field');
    expect(calls.some((call) => call.signal?.aborted)).toBe(false);
    poll.abort();
    expect(calls.every((call) => call.signal?.aborted)).toBe(true);
    expect(calls.every((call) => call.headers.get('authorization')?.startsWith('Basic '))).toBe(
      true,
    );
  });

  it('fails a request with no answer as timed out after 30 s', async () => {
    const poll = settle(adapter(hanging).source.poll(context()));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(poll.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll.error).toBeInstanceOf(AdapterError);
    expect(poll.error).toMatchObject({ kind: 'transient', message: 'Jira request timed out' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects an abort mid-request as a poll abort, not a timeout', async () => {
    const controller = new AbortController();
    const poll = settle(adapter(hanging).source.poll(context([], controller.signal)));
    await vi.advanceTimersByTimeAsync(10_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.error).toMatchObject({ kind: 'transient', message: 'Jira poll aborted' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll.error).toMatchObject({ message: 'Jira poll aborted' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses an active sprint from Jira legacy values and ignores closed-only history', async () => {
    const legacy =
      'Sprint@[id=12,rapidViewId=1,state=ACTIVE,name=Sprint Legacy,goal=Demo,startDate=2025-12-01]';
    const closed =
      'Sprint@[id=11,rapidViewId=1,state=CLOSED,name=Sprint Old,goal=Demo,startDate=2025-11-01]';
    const { fetcher } = fake(() => ({
      issues: [issue('100', 'PROJ-1', [closed, legacy]), issue('101', 'PROJ-2', [closed])],
      isLast: true,
    }));
    const result = await adapter(fetcher).source.poll(context());
    expect(
      result.items.filter((item) => item.kind === 'ticket').map((item) => item.facts.sprint),
    ).toEqual(['Sprint Legacy', null]);
  });

  it.each([true, false])('stops at page 20 (continuation %s)', async (continued) => {
    let pages = 0;
    const { fetcher, calls } = fake(() => {
      pages += 1;
      return {
        issues: [issue(String(pages), `PROJ-${String(pages)}`)],
        ...(pages < 20 || continued
          ? { nextPageToken: `page-${String(pages + 1)}` }
          : { isLast: true }),
      };
    });
    const { source, warn } = adapter(fetcher);
    const result = await source.poll(context());
    expect(calls.filter((call) => call.path.endsWith('/search/jql'))).toHaveLength(20);
    expect(result.items).toHaveLength(20);
    expect(result.complete).toBe(!continued);
    expect(warn).toHaveBeenCalledTimes(continued ? 1 : 0);
  });

  it.each([
    [
      'project = PROJ AND status != Closed',
      '(project = PROJ AND status != Closed) AND key in ("PROJ-21", "PROJ-200")',
    ],
    [
      'project = PROJ AND summary ~ "ORDER BY Rank" ORDER BY Rank DESC',
      '(project = PROJ AND summary ~ "ORDER BY Rank") AND key in ("PROJ-21", "PROJ-200") ORDER BY Rank DESC',
    ],
    ['ORDER BY Rank', 'key in ("PROJ-21", "PROJ-200") ORDER BY Rank'],
    ['  ORDER BY Rank', 'key in ("PROJ-21", "PROJ-200") ORDER BY Rank'],
  ])('checks capped-scan membership for JQL %s', async (jql, membershipJql) => {
    const current = tracker();
    current.jql = jql;
    let filterPages = 0;
    const { fetcher, calls } = fake((body) => {
      const requestedJql = String(body['jql']);
      if (requestedJql === current.jql) {
        filterPages += 1;
        return {
          issues: [issue(String(filterPages), `PROJ-${String(filterPages)}`)],
          nextPageToken: `page-${String(filterPages + 1)}`,
        };
      }
      if (requestedJql === membershipJql) return { issues: [issue('21', 'PROJ-21')], isLast: true };
      if (requestedJql === 'key in ("PROJ-200")')
        return { issues: [issue('200', 'PROJ-200')], isLast: true };
      throw new Error(`Unexpected JQL ${requestedJql}`);
    });
    const { source, warn } = adapter(fetcher, current);
    const result = await source.poll(context([ref('21', 'PROJ-21'), ref('200', 'PROJ-200')]));
    expect(batchSchema.safeParse(result).success).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.entities.map((entity) => entity.status)).toEqual(['ok', 'ok']);
    expect(
      result.items
        .filter((item) => item.kind === 'ticket')
        .filter((item) => ['21', '200'].includes(item.facts.id))
        .map((item) => [item.facts.id, item.facts.inFilter]),
    ).toEqual([
      ['21', true],
      ['200', false],
    ]);
    expect(filterPages).toBe(20);
    expect(calls.filter((call) => call.body?.['jql'] === membershipJql)).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('isolates a missing key when capped-scan membership search rejects the batch', async () => {
    let filterPages = 0;
    const { fetcher, calls } = fake(
      (body) => {
        const jql = String(body['jql']);
        if (jql === tracker().jql) {
          filterPages += 1;
          return {
            issues: [issue(String(filterPages), `PROJ-${String(filterPages)}`)],
            nextPageToken: `page-${String(filterPages + 1)}`,
          };
        }
        if (jql.includes('"PROJ-201"'))
          return Response.json(
            { errorMessages: ['A synthetic key is unavailable'] },
            { status: 400 },
          );
        if (jql.startsWith('('))
          return {
            issues: jql.includes('"PROJ-21"') ? [issue('21', 'PROJ-21')] : [],
            isLast: true,
          };
        if (jql === 'key in ("PROJ-200")')
          return { issues: [issue('200', 'PROJ-200')], isLast: true };
        throw new Error(`Unexpected JQL ${jql}`);
      },
      undefined,
      (id) =>
        id === '201'
          ? new Response('', { status: 404 })
          : issue(id, id === '21' ? 'PROJ-21' : 'PROJ-200'),
    );
    const { source, warn } = adapter(fetcher);
    const result = await source.poll(
      context([ref('21', 'PROJ-21'), ref('200', 'PROJ-200'), ref('201', 'PROJ-201')]),
    );
    expect(batchSchema.safeParse(result).success).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.entities.map((entry) => entry.status)).toEqual(['ok', 'ok', 'not_found']);
    expect(
      result.items
        .filter((item) => item.kind === 'ticket')
        .filter((item) => ['21', '200'].includes(item.facts.id))
        .map((item) => [item.facts.id, item.facts.inFilter]),
    ).toEqual([
      ['21', true],
      ['200', false],
    ]);
    expect(filterPages).toBe(20);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(calls.filter((call) => call.path.startsWith('/rest/api/3/issue/'))).toHaveLength(1);
    expect(calls.filter((call) => String(call.body?.['jql']).startsWith('('))).toHaveLength(5);
  });

  it('fetches outside tickets through every page before assigning per-ticket outcomes', async () => {
    const { fetcher, calls } = fake((body) => {
      if (String(body['jql']).startsWith('key in')) {
        if (!body['nextPageToken'])
          return { issues: [issue('200', 'PROJ-20')], nextPageToken: 'outside-2' };
        return { issues: [issue('201', 'PROJ-21')], isLast: true };
      }
      return { issues: [issue('100', 'PROJ-1')], isLast: true };
    });
    const { source } = adapter(fetcher);
    const result = await source.poll(
      context([
        ref('100', 'PROJ-1'),
        ref('200', 'PROJ-20'),
        ref('201', 'PROJ-21'),
        ref('202', 'PROJ-22'),
      ]),
    );
    expect(batchSchema.safeParse(result).success).toBe(true);
    expect(result.complete).toBe(true);
    expect(result.entities.map((entry) => entry.status)).toEqual(['ok', 'ok', 'ok', 'not_found']);
    expect(
      result.items
        .filter((item) => item.kind === 'ticket')
        .map((item) => [item.facts.id, item.facts.inFilter]),
    ).toEqual([
      ['100', true],
      ['200', false],
      ['201', false],
    ]);
    const outside = calls.filter((call) => String(call.body?.['jql']).startsWith('key in'));
    expect(outside).toHaveLength(2);
    expect(outside[0]?.body?.['jql']).toBe('key in ("PROJ-20", "PROJ-21", "PROJ-22")');
    expect(outside[1]?.body?.['nextPageToken']).toBe('outside-2');
  });

  it('keeps valid tickets when an outside ticket is deleted or inaccessible', async () => {
    const { fetcher, calls } = fake(
      (body) =>
        String(body['jql']).startsWith('key in')
          ? Response.json({ errorMessages: ['A synthetic key is unavailable'] }, { status: 400 })
          : { issues: [issue('100', 'PROJ-1')], isLast: true },
      undefined,
      (id) =>
        id === '200'
          ? issue('200', 'NEXT-20')
          : new Response('', { status: id === '201' ? 404 : 403 }),
    );
    const { source } = adapter(fetcher);
    const result = await source.poll(
      context([ref('200', 'PROJ-20'), ref('201', 'PROJ-21'), ref('202', 'PROJ-22')]),
    );
    expect(batchSchema.safeParse(result).success).toBe(true);
    expect(result.complete).toBe(true);
    expect(result.entities).toEqual([
      { ref: ref('200', 'PROJ-20'), status: 'ok' },
      { ref: ref('201', 'PROJ-21'), status: 'not_found' },
      { ref: ref('202', 'PROJ-22'), status: 'not_found' },
    ]);
    expect(
      result.items.filter((item) => item.kind === 'ticket').map((item) => item.facts.id),
    ).toEqual(['100', '200']);
    expect(
      result.items.find((item) => item.kind === 'ticket' && item.facts.id === '200'),
    ).toMatchObject({
      facts: { id: '200', key: 'NEXT-20' },
    });
    expect(
      calls.filter((call) => call.path.startsWith('/rest/api/3/issue/')).map((call) => call.path),
    ).toEqual(['/rest/api/3/issue/200', '/rest/api/3/issue/201', '/rest/api/3/issue/202']);
  });

  it('bisects a rejected bulk lookup instead of reading every linked ticket', async () => {
    const refs = Array.from({ length: 50 }, (_, index) =>
      ref(String(200 + index), `PROJ-${String(200 + index)}`),
    );
    const { fetcher, calls } = fake(
      (body) => {
        const jql = String(body['jql']);
        if (!jql.startsWith('key in')) return { issues: [], isLast: true };
        if (jql.includes('"PROJ-225"'))
          return Response.json(
            { errorMessages: ['A synthetic key is unavailable'] },
            { status: 400 },
          );
        const ids = [...jql.matchAll(/"PROJ-(\d+)"/g)].map((match) => match[1] ?? '');
        return { issues: ids.map((id) => issue(id, `PROJ-${id}`)), isLast: true };
      },
      undefined,
      () => new Response('', { status: 404 }),
    );
    const result = await adapter(fetcher).source.poll(context(refs));
    expect(batchSchema.safeParse(result).success).toBe(true);
    expect(result.entities.filter((entity) => entity.status === 'not_found')).toEqual([
      { ref: refs[25], status: 'not_found' },
    ]);
    expect(calls.filter((call) => call.path.startsWith('/rest/api/3/issue/'))).toHaveLength(1);
    expect(calls.filter((call) => call.path.endsWith('/search/jql')).length).toBeLessThan(16);
  });

  it('stops a pathological fallback at the per-poll request limit', async () => {
    const refs = Array.from({ length: 100 }, (_, index) =>
      ref(String(200 + index), `PROJ-${String(200 + index)}`),
    );
    const { fetcher, calls } = fake(
      (body) =>
        String(body['jql']).startsWith('key in')
          ? Response.json({ errorMessages: ['Synthetic invalid keys'] }, { status: 400 })
          : { issues: [], isLast: true },
      undefined,
      () => new Response('', { status: 404 }),
    );
    const failure = await rejection(adapter(fetcher).source.poll(context(refs)));
    expect(failure.kind).toBe('transient');
    expect(failure.message).toContain('fallback request limit');
    expect(calls).toHaveLength(104);
  });

  it('fails an outside lookup that cannot reach its final page', async () => {
    let outsidePages = 0;
    const { fetcher } = fake((body) => {
      if (!String(body['jql']).startsWith('key in')) return { issues: [], isLast: true };
      outsidePages += 1;
      return { issues: [], nextPageToken: `outside-${String(outsidePages + 1)}` };
    });
    const { source } = adapter(fetcher);
    const failure = await rejection(source.poll(context([ref('200', 'PROJ-20')])));
    expect(failure.kind).toBe('transient');
    expect(outsidePages).toBe(20);
  });

  it.each([
    [401, {}, 'auth', undefined],
    [
      429,
      { 'retry-after': '30', 'x-ratelimit-reset': '1767225720' },
      'throttled',
      LATER.getTime() + 30_000,
    ],
    [429, { 'x-ratelimit-reset': '1767225720' }, 'throttled', 1_767_225_720_000],
  ] as const)(
    'classifies HTTP %s without revealing credentials',
    async (status, headers, kind, retryAt) => {
      const { fetcher } = fake(
        () => ({ issues: [] }),
        () => new Response('private response', { status, headers }),
      );
      const { source, warn } = adapter(fetcher, tracker(), vi.fn(), () => LATER.getTime());
      const error = await rejection(source.poll(context()));
      expect(error.kind).toBe(kind);
      expect(error.retryAt?.getTime()).toBe(retryAt);
      expect(error.message).not.toContain(CREDENTIALS.token);
      expect(error.message).not.toContain('private response');
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('rejects invalid statuses on the first and every later poll, then recovers', async () => {
    const current = tracker();
    let remoteStatuses = ['Ready', 'Done'];
    const { fetcher, calls } = fake(
      () => ({ issues: [] }),
      () => [{ statuses: remoteStatuses.map((name) => ({ name })) }],
    );
    const { source } = adapter(fetcher, current);
    current.doneStatuses = ['Finished'];
    const first = await rejection(source.poll(context()));
    expect(first.kind).toBe('config');
    expect(first.message).toContain('Finished');
    expect(calls.map((call) => call.path)).toEqual(['/rest/api/3/project/PROJ/statuses']);
    current.doneStatuses = ['Done'];
    await expect(source.poll(context())).resolves.toMatchObject({ complete: true });
    remoteStatuses = ['Ready'];
    const third = await rejection(source.poll(context()));
    expect(third.kind).toBe('config');
    expect(third.message).toContain('Done');
    remoteStatuses = ['Ready', 'Done'];
    await expect(source.poll(context())).resolves.toMatchObject({ complete: true });
    current.readyStatuses = ['Prepared'];
    const fifth = await rejection(source.poll(context()));
    expect(fifth.kind).toBe('config');
    expect(fifth.message).toContain('Prepared');
    expect(calls.filter((call) => call.path.endsWith('/statuses'))).toHaveLength(5);
    expect(calls.filter((call) => call.path.endsWith('/search/jql'))).toHaveLength(2);
  });

  it('names a missing project key and rejects an empty project-key list', async () => {
    const { fetcher, calls } = fake(
      () => ({ issues: [] }),
      () => new Response('', { status: 404 }),
    );
    const { source } = adapter(fetcher);
    const missing = await rejection(source.poll(context()));
    expect(missing.kind).toBe('config');
    expect(missing.message).toContain('PROJ');
    expect(calls).toHaveLength(1);
    const empty = tracker();
    empty.projectKeys = [];
    const withoutKey = adapter(fetcher, empty).source;
    const noKey = await rejection(withoutKey.poll(context()));
    expect(noKey.kind).toBe('config');
    expect(noKey.message).toContain('project key');
    expect(calls).toHaveLength(1);
  });

  it('rejects an oversized smoke GET URL before sending search and keeps normal POST search', async () => {
    const current = tracker();
    current.jql = `project = PROJ AND text ~ "${'x'.repeat(4000)}"`;
    const { fetcher, calls } = fake();
    const smoke = createJiraAdapter({
      id: 'jira-proj',
      tracker: () => current,
      credentials: CREDENTIALS,
      now: () => Date.now(),
      fetch: fetcher,
      warn: vi.fn(),
      searchMethod: 'GET',
    });
    const error = await rejection(smoke.poll(context()));
    expect(error.kind).toBe('config');
    expect(error.message).toContain('Jira GET search URL is too long');
    expect(calls.map((call) => call.path)).toEqual([
      '/rest/api/3/project/PROJ/statuses',
      '/rest/api/3/field',
    ]);

    const ordinary = adapter(fetcher, current).source;
    await expect(ordinary.poll(context())).resolves.toMatchObject({ complete: true });
    const search = calls.filter((call) => call.path.endsWith('/search/jql'));
    expect(search).toHaveLength(1);
    expect(search[0]?.body?.['jql']).toBe(current.jql);
  });

  it('passes extra fields and an unknown status name', async () => {
    const base = issue('100', 'PROJ-1');
    const extended = {
      ...base,
      expand: 'names',
      fields: {
        ...base.fields,
        status: { name: 'Future Status', statusCategory: { key: 'new' } },
        assignee: { accountId: 'user-123', active: true },
        priority: { name: 'High' },
      },
    };
    const { fetcher } = fake(() => ({ issues: [extended], isLast: true, total: 1 }));
    const result = await adapter(fetcher).source.poll(context());
    expect(result.items.map((item) => item.facts)).toEqual([
      expect.objectContaining({ id: '100', status: 'Future Status', assignee: 'user-123' }),
    ]);
  });

  it('fails the poll naming a missing search issue field', async () => {
    const base = issue('100', 'PROJ-1');
    const fields: Partial<typeof base.fields> = { ...base.fields };
    delete fields.summary;
    const { fetcher } = fake(() => ({ issues: [{ ...base, fields }], isLast: true }));
    const error = await rejection(adapter(fetcher).source.poll(context()));
    expect(error).toMatchObject({
      kind: 'transient',
      message: 'Invalid Jira response at issues.0.fields.summary',
    });
    expect(error.cause).toBeUndefined();
  });

  it('fails the poll on an empty summary as today', async () => {
    const base = issue('100', 'PROJ-1');
    const { fetcher } = fake(() => ({
      issues: [{ ...base, fields: { ...base.fields, summary: '' } }],
      isLast: true,
    }));
    const error = await rejection(adapter(fetcher).source.poll(context()));
    expect(error).toMatchObject({
      kind: 'transient',
      message: 'Invalid Jira response at issues.0.fields.summary',
    });
  });
});

describe('Jira comment watch', () => {
  const GATE = '2025-12-31T11:00:00.000Z';
  const watch = (id: string, key: string, gate: string) => ({
    ref: { kind: 'ticket', trackerId: 'jira-proj', id, key } as const,
    gate: commentGateSchema.parse(gate),
  });
  const adf = (...paragraphs: string[]) => ({
    type: 'doc',
    version: 1,
    content: paragraphs.map((line) => ({
      type: 'paragraph',
      content: [
        { type: 'text', text: line },
        { type: 'hardBreak' },
        { type: 'text', text: 'end', marks: [{ type: 'strong' }] },
      ],
    })),
  });
  const page = (comments: unknown[]) => ({ startAt: 0, maxResults: 20, total: 3, comments });
  const comment = (id: string, body: unknown = adf('First line', 'Second')) => ({
    id,
    author: { displayName: 'Rae Porter', accountId: 'acc-1' },
    body,
    created: '2025-12-31T12:00:00.000+0100',
  });

  /** Routes the Jira API; `issue` answers `/issue/<id>`, `comments` answers `/issue/<id>/comment`. */
  function routes(
    listed: unknown[],
    comments: (id: string) => unknown = () => page([comment('900')]),
    single: (id: string) => unknown = () => new Response('', { status: 404 }),
  ) {
    const calls: URL[] = [];
    const fetcher: typeof fetch = (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      calls.push(url);
      const parts = url.pathname.split('/');
      let result: unknown;
      if (url.pathname.endsWith('/statuses'))
        result = [{ statuses: [{ name: 'Ready' }, { name: 'Done' }] }];
      else if (url.pathname.endsWith('/field')) result = [];
      else if (url.pathname.endsWith('/search/jql')) result = { issues: listed, isLast: true };
      else if (url.pathname.endsWith('/comment')) result = comments(parts.at(-2) ?? '');
      else if (url.pathname.startsWith('/rest/api/3/issue/')) result = single(parts.at(-1) ?? '');
      else throw new Error(`Unexpected path ${url.pathname}`);
      return Promise.resolve(result instanceof Response ? result : Response.json(result));
    };
    const commentCalls = () => calls.filter((url) => url.pathname.endsWith('/comment'));
    return { fetcher, calls, commentCalls };
  }
  const watched = (
    watches: ReturnType<typeof watch>[],
    tickets: TicketEntityRef[] = [],
  ): PollContext => ({ ...context(tickets), commentWatches: watches });

  it('sends no comment request while the gate is unchanged', async () => {
    const { fetcher, commentCalls } = routes([issue('100', 'PROJ-1')]);
    const batch = await adapter(fetcher).source.poll(watched([watch('100', 'PROJ-1', GATE)]));
    expect(commentCalls()).toEqual([]);
    expect(batch.items[0]).not.toHaveProperty('comments');
  });

  it('reads the newest comment once when the gate moved', async () => {
    const long = 'y'.repeat(900);
    const { fetcher, commentCalls } = routes(
      [issue('100', 'PROJ-1'), issue('101', 'PROJ-2')],
      (id) => (id === '100' ? page([comment('900', adf('First line', long))]) : page([])),
    );
    const batch = await adapter(fetcher).source.poll(
      watched([watch('100', 'PROJ-1', 'older'), watch('101', 'PROJ-2', 'older')]),
    );
    expect(batchSchema.parse(batch)).toEqual(batch);
    expect(batch.complete).toBe(true);
    expect(commentCalls().map((url) => url.pathname + url.search)).toEqual([
      '/rest/api/3/issue/100/comment?orderBy=-created&maxResults=20',
      '/rest/api/3/issue/101/comment?orderBy=-created&maxResults=20',
    ]);
    expect(batch.items.map((item) => item.kind === 'ticket' && item.comments)).toEqual([
      {
        gate: GATE,
        newest: {
          id: '900',
          author: 'Rae Porter',
          at: '2025-12-31T11:00:00.000Z',
          url: `${BASE}/browse/PROJ-1?focusedCommentId=900`,
          excerpt: `First line end ${long}`.slice(0, COMMENT_EXCERPT_MAX),
        },
      },
      { gate: GATE, newest: null },
    ]);
  });

  it('flattens the comment body and falls back to the account id', async () => {
    const { fetcher } = routes([issue('100', 'PROJ-1')], () =>
      page([
        { ...comment('901', adf('One', 'Two')), author: { displayName: '', accountId: 'acc-9' } },
      ]),
    );
    const batch = await adapter(fetcher).source.poll(watched([watch('100', 'PROJ-1', 'older')]));
    expect(batch.items[0]).toMatchObject({
      comments: { newest: { author: 'acc-9', excerpt: 'One end Two end' } },
    });
  });

  it.each([
    ['group', { type: 'group', value: 'jira-staff', identifier: 'g-1' }],
    ['role', { type: 'role', value: 'Administrators' }],
  ])(
    'skips a newer comment restricted to a %s and reports the newest unrestricted one',
    async (_name, visibility) => {
      const restricted = {
        ...comment('903', adf('Internal only')),
        author: { displayName: 'Ira Inside', accountId: 'acc-7' },
        created: '2025-12-31T13:00:00.000+0100',
        visibility,
      };
      const { fetcher, commentCalls } = routes([issue('100', 'PROJ-1')], () =>
        page([restricted, comment('902')]),
      );
      const batch = await adapter(fetcher).source.poll(watched([watch('100', 'PROJ-1', 'older')]));
      expect(batchSchema.parse(batch)).toEqual(batch);
      expect(commentCalls()).toHaveLength(1);
      expect(batch.items[0]).toMatchObject({
        comments: {
          gate: GATE,
          newest: {
            id: '902',
            author: 'Rae Porter',
            at: '2025-12-31T11:00:00.000Z',
            url: `${BASE}/browse/PROJ-1?focusedCommentId=902`,
          },
        },
      });
      const json = JSON.stringify(batch);
      for (const hidden of ['903', 'Internal only', 'Ira Inside', 'acc-7', visibility.value])
        expect(json).not.toContain(hidden);
      expect(json).not.toContain('2025-12-31T12:00:00.000Z');
    },
  );

  it('reports no newest comment when every comment read is restricted', async () => {
    const visibility = { type: 'group', value: 'jira-staff' };
    const { fetcher, commentCalls } = routes([issue('100', 'PROJ-1')], () =>
      page([
        { ...comment('905', adf('Internal only')), visibility },
        { ...comment('904', adf('Also internal')), visibility },
      ]),
    );
    const batch = await adapter(fetcher).source.poll(watched([watch('100', 'PROJ-1', 'older')]));
    expect(batchSchema.parse(batch)).toEqual(batch);
    // The gate still moves, so the next poll sends no comment request for the same update.
    expect(batch.items[0]).toMatchObject({ comments: { gate: GATE, newest: null } });
    expect(commentCalls()).toHaveLength(1);
    const json = JSON.stringify(batch);
    for (const hidden of ['904', '905', 'Internal only', 'Rae Porter'])
      expect(json).not.toContain(hidden);
  });

  it('reads no ticket for a watch it neither lists nor is asked for', async () => {
    const { fetcher, calls } = routes([issue('100', 'PROJ-1')]);
    const batch = await adapter(fetcher).source.poll(watched([watch('555', 'PROJ-55', 'older')]));
    expect(calls.map((url) => url.pathname)).toEqual([
      '/rest/api/3/project/PROJ/statuses',
      '/rest/api/3/field',
      '/rest/api/3/search/jql',
    ]);
    expect(batch.items[0]).not.toHaveProperty('comments');
  });

  it.each([
    ['transient', () => new Response('', { status: 502 })],
    ['403', () => new Response('', { status: 403 })],
    ['404', () => new Response('', { status: 404 })],
    ['malformed', () => ({ comments: [{ id: '' }] })],
  ])(
    'keeps the poll complete and omits comments when the comment read answers %s',
    async (_name, failure) => {
      const { fetcher, commentCalls } = routes(
        [issue('100', 'PROJ-1'), issue('101', 'PROJ-2')],
        (id) => (id === '100' ? failure() : page([comment('902')])),
      );
      const batch = await adapter(fetcher).source.poll(
        watched(
          [watch('100', 'PROJ-1', 'older'), watch('101', 'PROJ-2', 'older')],
          [ref('100', 'PROJ-1')],
        ),
      );
      expect(batchSchema.parse(batch)).toEqual(batch);
      expect(batch.complete).toBe(true);
      expect(batch.entities).toEqual([{ ref: ref('100', 'PROJ-1'), status: 'ok' }]);
      expect(commentCalls()).toHaveLength(2);
      expect(batch.items[0]).not.toHaveProperty('comments');
      expect(batch.items[1]).toMatchObject({ comments: { newest: { id: '902' } } });
    },
  );

  it('keeps the poll complete and omits comments when the comment read fails transient', async () => {
    const { fetcher } = routes([issue('100', 'PROJ-1')], () => {
      throw new TypeError('synthetic network failure');
    });
    const batch = await adapter(fetcher).source.poll(watched([watch('100', 'PROJ-1', 'older')]));
    expect(batch.complete).toBe(true);
    expect(batch.items[0]).not.toHaveProperty('comments');
  });

  it('rejects the poll when the comment read is throttled', async () => {
    const { fetcher } = routes([issue('100', 'PROJ-1')], () => new Response('', { status: 429 }));
    const error = await rejection(
      adapter(fetcher).source.poll(watched([watch('100', 'PROJ-1', 'older')])),
    );
    expect(error.kind).toBe('throttled');
  });

  it('rejects the poll when it aborts during the comment read', async () => {
    const controller = new AbortController();
    const { fetcher } = routes([issue('100', 'PROJ-1')], () => {
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    });
    const error = await rejection(
      adapter(fetcher).source.poll({
        ...watched([watch('100', 'PROJ-1', 'older')]),
        signal: controller.signal,
      }),
    );
    expect(error.kind).toBe('transient');
  });

  it('newestComment reads the issue before its newest comment', async () => {
    const { fetcher, calls } = routes([], undefined, (id) => issue(id, 'PROJ-1'));
    const value = await adapter(fetcher).source.newestComment?.(ref('100', 'PROJ-1'), context());
    // Exactly two requests: no sprint field lookup, no validation, no search.
    expect(calls.map((url) => url.pathname + url.search)).toEqual([
      '/rest/api/3/issue/100',
      '/rest/api/3/issue/100/comment?orderBy=-created&maxResults=20',
    ]);
    expect(ticketCommentValueSchema.parse(value)).toMatchObject({
      status: 'ok',
      gate: GATE,
      newest: { id: '900', author: 'Rae Porter' },
    });
  });

  it.each([
    ['only restricted comments', [], null],
    ['an older unrestricted comment', [comment('906', adf('Public'))], '906'],
  ])(
    'newestComment counts a restricted comment as absent, given %s',
    async (_name, older, newest) => {
      const { fetcher, commentCalls } = routes(
        [],
        () =>
          page([
            {
              ...comment('904', adf('Internal only')),
              visibility: { type: 'group', value: 'staff' },
            },
            ...older,
          ]),
        (id) => issue(id, 'PROJ-1'),
      );
      const value = await adapter(fetcher).source.newestComment?.(ref('100', 'PROJ-1'), context());
      expect(commentCalls()).toHaveLength(1);
      expect(ticketCommentValueSchema.parse(value)).toMatchObject({
        status: 'ok',
        ticketStatus: 'Ready',
        gate: GATE,
        newest: newest === null ? null : { id: newest, excerpt: 'Public end' },
      });
      const json = JSON.stringify(value);
      expect(json).not.toContain('904');
      expect(json).not.toContain('Internal only');
    },
  );

  it('newestComment returns the ticket status', async () => {
    const base = issue('100', 'PROJ-1');
    const { fetcher } = routes(
      [],
      () => page([]),
      () => ({ ...base, fields: { ...base.fields, status: { name: 'Done' } } }),
    );
    await expect(
      adapter(fetcher).source.newestComment?.(ref('100', 'PROJ-1'), context()),
    ).resolves.toEqual({ status: 'ok', ticketStatus: 'Done', gate: GATE, newest: null });
  });

  it.each([
    ['a missing ticket', () => new Response('', { status: 404 }), undefined, 'not_found'],
    ['a denied ticket', () => new Response('', { status: 403 }), undefined, 'not_found'],
    [
      'denied comments',
      () => issue('100', 'PROJ-1'),
      () => new Response('', { status: 403 }),
      'no_access',
    ],
    [
      'missing comments',
      () => issue('100', 'PROJ-1'),
      () => new Response('', { status: 404 }),
      'not_found',
    ],
  ])('newestComment answers %s', async (_name, single, comments, status) => {
    const { fetcher } = routes([], comments, single);
    await expect(
      adapter(fetcher).source.newestComment?.(ref('100', 'PROJ-1'), context()),
    ).resolves.toEqual({ status });
  });

  it.each([
    ['another ticket id', () => issue('999', 'PROJ-1'), undefined],
    [
      'a failed comment read',
      () => issue('100', 'PROJ-1'),
      () => new Response('', { status: 500 }),
    ],
    [
      'a throttled comment read',
      () => issue('100', 'PROJ-1'),
      () => new Response('', { status: 429 }),
    ],
  ])('newestComment rejects %s', async (_name, single, comments) => {
    const { fetcher } = routes([], comments, single);
    await expect(
      adapter(fetcher).source.newestComment?.(ref('100', 'PROJ-1'), context()),
    ).rejects.toBeInstanceOf(AdapterError);
  });
});
