import { readFileSync } from 'node:fs';
import {
  AdapterError,
  type Batch,
  commentGateSchema,
  configSchema,
  err,
  ok,
  type PollContext,
  type PrEntityRef,
  type SessionEntityRef,
  type SourceState,
  sourceCursorSchema,
  type TicketCommentValue,
  type TicketEntityRef,
} from '@spur-board/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as entry from '../../src/index.ts';
import { githubSources } from '../../src/github/index.ts';
import { classifyHttpFailure } from '../../src/runner/http.ts';
import { nextDelay } from '../../src/runner/policy.ts';
import {
  type AdapterRunner,
  type PollFailure,
  startRunner,
  type StartedRunner,
} from '../../src/runner/runner.ts';
import {
  createFakeAdapter,
  createFakeCore,
  type FakeAdapter,
  type FakeCore,
  type FakeCoreOptions,
} from '../../src/testing.ts';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const I = 60_000;
/** The setTimeout limit; a longer delay would fire after 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;
const YEAR = 365 * 86_400_000;
const sha = 'b'.repeat(40);
const defaults = {
  sources: { authRetryMs: 900_000, goneAfterPolls: 3 },
  thresholds: { staleMultiplier: 3, blockOpenMs: 86_400_000, holdReminderMs: 86_400_000 },
};

const pr: PrEntityRef = { kind: 'pr', repo: 'acme/web', number: 42 };
const ticket: TicketEntityRef = { kind: 'ticket', trackerId: 'web', id: '10042', key: 'PROJ-1' };
const session: SessionEntityRef = { kind: 'session', id: 'demo-worker-1' };

const prItem: Batch['items'][number] = {
  kind: 'pr',
  facts: {
    repo: 'acme/web',
    number: 42,
    url: 'https://github.com/acme/web/pull/42',
    title: 'PROJ-1 Add the login page',
    author: 'octocat',
    headSha: sha,
    headBranch: 'PROJ-1-login-page',
    state: 'open',
    draft: false,
    mergeable: 'unknown',
    mergeState: 'unknown',
    requiredChecks: [],
    checks: [],
    reviews: [],
    reviewThreads: [],
    reviewRequests: [],
    ticketKeys: ['PROJ-1'],
    updatedAt: '2025-12-31T11:00:00Z',
  },
};

function at(ms: number): string {
  return new Date(T0 + ms).toISOString();
}

function elapsed(): number {
  return Date.now() - T0;
}

async function advanceTo(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms - elapsed());
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

function batch(overrides: Partial<Batch> = {}): Batch {
  return {
    source: 'github',
    observedAt: at(0),
    complete: true,
    items: [],
    entities: [],
    ...overrides,
  };
}

const prOk = (overrides: Partial<Batch> = {}) =>
  batch({ items: [prItem], entities: [{ ref: pr, status: 'ok' }], ...overrides });
const prNotFound = (overrides: Partial<Batch> = {}) =>
  batch({ entities: [{ ref: pr, status: 'not_found' }], ...overrides });

function context(observe: Partial<PollContext['observe']> = {}): Omit<PollContext, 'signal'> {
  return { observe: { prs: [], tickets: [], sessions: [], ...observe } };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** A poll that only ends when its signal aborts, as an adapter honouring A7 does. */
function hang(ctx: PollContext): Promise<Batch> {
  return new Promise((_, reject) => {
    ctx.signal.addEventListener('abort', () => {
      reject(new Error('aborted'));
    });
  });
}

type FakeAdapterRead = NonNullable<Parameters<typeof createFakeAdapter>[0]['newestComment']>;

function random(value: number): void {
  vi.spyOn(Math, 'random').mockReturnValue(value);
}

const runners: AdapterRunner[] = [];

interface Started {
  core: FakeCore;
  adapter: FakeAdapter;
  runner: StartedRunner;
  /** Elapsed ms at each poll start. */
  starts: number[];
  /** The last reported state. */
  last: () => SourceState | undefined;
  /** Every failure the runner reported, in order. */
  failures: PollFailure[];
}

function start(
  poll: (ctx: PollContext, n: number) => Promise<Batch>,
  options: {
    core?: FakeCoreOptions;
    reserveRemaining?: number;
    defaultFailureCode?: 'mirror_read_failed';
    config?: typeof defaults;
    now?: () => number;
    onFailure?: (failure: PollFailure) => void;
    pollPr?: (ref: PrEntityRef, ctx: Pick<PollContext, 'signal'>) => Promise<Batch>;
  } = {},
): Started {
  const core = createFakeCore(options.core);
  const starts: number[] = [];
  const failures: PollFailure[] = [];
  const adapter = createFakeAdapter({
    id: 'github',
    intervalMs: I,
    poll: (ctx) => {
      starts.push(elapsed());
      return poll(ctx, starts.length - 1);
    },
    ...(options.pollPr === undefined ? {} : { pollPr: options.pollPr }),
  });
  const runner = startRunner({
    entries: [
      {
        adapter,
        reserveRemaining: options.reserveRemaining,
        defaultFailureCode: options.defaultFailureCode,
      },
    ],
    core,
    config: options.config ?? defaults,
    now: options.now ?? (() => Date.now()),
    onFailure: (failure) => {
      failures.push(failure);
      options.onFailure?.(failure);
    },
  });
  runners.push(runner);
  return { core, adapter, runner, starts, last: () => core.states.at(-1)?.state, failures };
}

/** `values` with consecutive repeats dropped: a stale-deadline report repeats the failure. */
function distinct<T>(values: readonly T[]): T[] {
  return values.filter(
    (value, index) => index === 0 || JSON.stringify(value) !== JSON.stringify(values[index - 1]),
  );
}

function gaps(starts: readonly number[]): number[] {
  return starts.slice(1).map((value, index) => value - (starts[index] ?? 0));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.stop()));
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('startAdapters', () => {
  it('exports only startAdapters, the doctor link sample, rule and Project reads, the GitHub classifiers and the test fakes', () => {
    expect(Object.keys(entry).sort()).toEqual([
      'checkAccessDenied',
      'classifyHttpFailure',
      'graphEnvelopeWire',
      'graphqlFailure',
      'readBranchRule',
      'readProjectMirror',
      'sampleLinkRules',
      'startAdapters',
      'teamScopeDenied',
    ]);
    const manifest = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { exports: Record<string, string> };
    expect(Object.keys(manifest.exports)).toEqual(['.', './smoke', './testing']);
  });

  it('starts the Spur adapter and stops cleanly', async () => {
    const config = configSchema.parse({
      projects: [
        {
          id: 'web',
          tracker: {
            type: 'jira',
            baseUrl: 'https://example.atlassian.net',
            jql: 'project = PROJ',
            doneStatuses: ['Done'],
            readyStatuses: ['Ready for Dev'],
          },
          repos: ['example-org/web'],
          operatorGithubLogin: 'octocat',
        },
      ],
      operator: { slack: 'U0000000000' },
      digest: { tz: 'Europe/Berlin' },
    });
    const sourceIds: string[] = [];
    const core = createFakeCore({
      context: (source) => {
        sourceIds.push(source);
        return context();
      },
    });
    const fetchSpur = vi.fn<typeof fetch>((input) =>
      Promise.resolve(
        Response.json(
          new URL(input instanceof Request ? input.url : input).pathname.endsWith(
            '/sessions/transitions',
          )
            ? { entries: [], nextCursor: 'synthetic-empty', hasMore: false }
            : [],
        ),
      ),
    );
    vi.stubGlobal('fetch', fetchSpur);
    const runner = entry.startAdapters(config, core, { now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(0);
    await expect(runner.stop()).resolves.toBeUndefined();
    expect(fetchSpur).toHaveBeenCalledTimes(2);
    expect(core.observed).toHaveLength(1);
    expect(core.observed[0]?.batch).toMatchObject({ source: 'spur', complete: true, items: [] });
    expect(core.states.at(-1)?.source).toBe('spur');
    expect(sourceIds).toContain('jira:web');
    expect(sourceIds).toContain('github:web:example-org/web');
    expect(sourceIds).toContain('spur');
    expect(core.reports.find((report) => report.source === 'jira:web')?.state.blind).toEqual({
      reason: 'config',
      message: 'Jira credential is missing',
    });
    expect(
      core.reports.find((report) => report.source === 'github:web:example-org/web')?.state.blind,
    ).toEqual({ reason: 'config', message: 'GitHub credential is missing' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("polls an extra session source and turns its notices into warnings, not Spur's", async () => {
    const config = configSchema.parse({
      adapters: {
        sessionSources: [{ name: 'provider', baseUrl: 'http://127.0.0.1:4410', idPrefix: 'prov-' }],
      },
      projects: [
        {
          id: 'web',
          tracker: { type: 'github-issues', repo: 'example-org/web' },
          repos: ['example-org/web'],
          operatorGithubLogin: 'octocat',
          spurProjects: [{ name: 'remote', role: 'worker', sessionSource: 'provider' }],
        },
      ],
      operator: { slack: 'U0000000000' },
      digest: { tz: 'Europe/Berlin' },
    });
    const session = {
      id: 'prov-1',
      project: 'remote',
      status: 'running',
      state: 'mystery',
      lastActivityAt: '2025-12-31T23:59:00.000Z',
    };
    const fetchSessions = vi.fn<typeof fetch>((input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith('/sessions/transitions'))
        return Promise.resolve(Response.json({ entries: [], nextCursor: 'c', hasMore: false }));
      return Promise.resolve(Response.json(url.port === '4410' ? [session] : []));
    });
    const core = createFakeCore();
    const warn = vi.fn<(message: string) => void>();
    const onSpurNotice = vi.fn();
    const token = 'x'.repeat(32);
    const runner = entry.startAdapters(config, core, {
      now: () => Date.now(),
      fetch: fetchSessions,
      secrets: { SESSION_SOURCE_TOKEN_PROVIDER: token },
      warn,
      onSpurNotice,
      productVersion: '1.2.3',
    });
    await vi.advanceTimersByTimeAsync(0);
    await runner.stop();
    const provider = core.observed.find((seen) => seen.batch.source === 'sessions:provider');
    expect(provider?.batch.items).toHaveLength(1);
    expect(onSpurNotice).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'Session source sessions:provider reported unknown state "mystery"',
    );
    const calls = fetchSessions.mock.calls.map(([input, init]) => ({
      port: new URL(input instanceof Request ? input.url : input).port,
      init,
    }));
    expect(calls.filter(({ port }) => port === '4410').length).toBeGreaterThan(0);
    for (const { port, init } of calls) {
      if (port === '4410') {
        expect(init?.headers).toEqual({
          Authorization: `Bearer ${token}`,
          'x-board-version': '1.2.3',
        });
        expect(init?.redirect).toBe('manual');
      } else {
        expect(init?.headers).toBeUndefined();
      }
    }
  });

  it('keeps an extra session source without its token blind and polls Spur', async () => {
    const config = configSchema.parse({
      adapters: {
        sessionSources: [{ name: 'provider', baseUrl: 'http://127.0.0.1:4410', idPrefix: 'prov-' }],
      },
      projects: [
        {
          id: 'web',
          tracker: { type: 'github-issues', repo: 'example-org/web' },
          repos: ['example-org/web'],
          operatorGithubLogin: 'octocat',
          spurProjects: [{ name: 'remote', role: 'worker', sessionSource: 'provider' }],
        },
      ],
      operator: { slack: 'U0000000000' },
      digest: { tz: 'Europe/Berlin' },
    });
    const fetchSessions = vi.fn<typeof fetch>((input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith('/sessions/transitions'))
        return Promise.resolve(Response.json({ entries: [], nextCursor: 'c', hasMore: false }));
      return Promise.resolve(Response.json([]));
    });
    const core = createFakeCore();
    const runner = entry.startAdapters(config, core, {
      now: () => Date.now(),
      fetch: fetchSessions,
      secrets: { SESSION_SOURCE_TOKEN_PROVIDER: 'short' },
    });
    await vi.advanceTimersByTimeAsync(0);
    await runner.stop();
    expect(
      core.reports.find((report) => report.source === 'sessions:provider')?.state.blind,
    ).toEqual({
      reason: 'config',
      message: 'SESSION_SOURCE_TOKEN_PROVIDER in secrets.env is shorter than 32 characters',
    });
    const ports = fetchSessions.mock.calls.map(
      ([input]) => new URL(input instanceof Request ? input.url : input).port,
    );
    expect(ports).not.toContain('4410');
    expect(core.observed.some((seen) => seen.batch.source === 'spur')).toBe(true);
  });

  describe('Spur backoff cap', () => {
    const jiraProjectConfig = () =>
      configSchema.parse({
        projects: [
          {
            id: 'web',
            tracker: {
              type: 'jira',
              baseUrl: 'https://example.atlassian.net',
              jql: 'project = PROJ',
              projectKeys: ['PROJ'],
              doneStatuses: ['Done'],
              readyStatuses: ['Ready for Dev'],
            },
            repos: ['example-org/web'],
            operatorGithubLogin: 'octocat',
          },
        ],
        operator: { slack: 'U0000000000' },
        digest: { tz: 'UTC' },
      });
    const emptyPage = () =>
      Response.json({ entries: [], nextCursor: 'synthetic-empty', hasMore: false });
    /** A request that only ends when its signal aborts. */
    const hangRequest = (init: RequestInit | undefined) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new Error('aborted'));
        });
      });
    const startsOf = (starts: readonly [string, number][], source: string) =>
      starts.filter(([id]) => id === source).map(([, ms]) => ms);

    it('caps the Spur backoff at 60 s and keeps 15 min for GitHub and Jira', async () => {
      random(0);
      const starts: [string, number][] = [];
      const core = createFakeCore({
        context: (source) => {
          starts.push([source, elapsed()]);
          return context();
        },
      });
      const fetcher: typeof fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.hostname === '127.0.0.1')
          return url.pathname === '/sessions/transitions'
            ? hangRequest(init)
            : Promise.resolve(Response.json([]));
        return Promise.resolve(Response.json({ message: 'down' }, { status: 503 }));
      };
      const runner = entry.startAdapters(jiraProjectConfig(), core, {
        now: () => Date.now(),
        fetch: fetcher,
        secrets: { GITHUB_TOKEN: 'dummy-token', JIRA_EMAIL: 'a@example.test', JIRA_API_TOKEN: 'x' },
      });
      runners.push(runner);
      await advanceTo(2_600_000);

      const spur = startsOf(starts, 'spur');
      expect(spur.slice(0, 5)).toEqual([0, 45_000, 120_000, 195_000, 270_000]);
      expect(new Set(gaps(spur.slice(4)))).toEqual(new Set([75_000]));
      expect(gaps(startsOf(starts, 'github:web:example-org/web')).slice(0, 4)).toEqual([
        120_000, 240_000, 480_000, 900_000,
      ]);
      expect(gaps(startsOf(starts, 'jira:web')).slice(0, 4)).toEqual([
        240_000, 480_000, 900_000, 900_000,
      ]);
    });

    it.each(['refusal', 'invalid response'] as const)(
      'shows a settled Spur timeout while stale, falls back for %s, and clears on recovery',
      async (otherFailure) => {
        random(0);
        let result: 'timeout' | typeof otherFailure | 'complete' = 'timeout';
        const core = createFakeCore();
        const fetcher: typeof fetch = (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          if (url.pathname === '/sessions/transitions') {
            if (result === 'timeout') return hangRequest(init);
            if (result === 'refusal') return Promise.reject(new Error('ECONNREFUSED'));
            if (result === 'invalid response') return Promise.resolve(Response.json({}));
            return Promise.resolve(emptyPage());
          }
          return Promise.resolve(Response.json([]));
        };
        const runner = entry.startAdapters(jiraProjectConfig(), core, {
          now: () => Date.now(),
          fetch: fetcher,
        });
        runners.push(runner);
        const spurStates = () => core.states.filter((s) => s.source === 'spur');

        await advanceTo(59_999);
        expect(spurStates().some((s) => s.state.blind?.reason === 'stale')).toBe(false);
        expect(spurStates().every((s) => s.state.failure === undefined)).toBe(true);
        await advanceTo(60_000);
        const message = 'sessions/transitions page 1 timed out after 15 s (timeout 15 s)';
        const timeout = {
          blind: { reason: 'stale', message },
          failure: { code: 'spur_request_timeout', message },
        };
        expect(spurStates().at(-1)?.state).toMatchObject(timeout);

        result = otherFailure;
        await advanceTo(120_000);
        expect(spurStates().at(-1)?.state.blind).toEqual({
          reason: 'stale',
          message: 'No complete observation in 3 poll intervals',
        });
        expect(spurStates().at(-1)?.state.failure).toBeUndefined();

        result = 'timeout';
        await advanceTo(194_999);
        expect(spurStates().at(-1)?.state.failure).toBeUndefined();
        await advanceTo(195_000);
        expect(spurStates().at(-1)?.state).toMatchObject(timeout);

        result = 'complete';
        await advanceTo(255_000);
        expect(spurStates().at(-1)?.state.blind).toBeUndefined();
        expect(spurStates().at(-1)?.state.failure).toBeUndefined();
      },
    );
  });

  it('waits for an outstanding Spur notice before stop completes', async () => {
    const config = configSchema.parse({
      projects: [
        {
          id: 'web',
          tracker: {
            type: 'jira',
            baseUrl: 'https://jira.example.test',
            jql: 'project = PROJ',
            doneStatuses: ['Done'],
            readyStatuses: ['Ready'],
          },
          repos: ['acme/web'],
          operatorGithubLogin: 'octocat',
        },
      ],
      operator: { slack: 'U0000000000' },
      digest: { tz: 'UTC' },
    });
    const core = createFakeCore();
    const fetchSpur = vi.fn<typeof fetch>((input) =>
      Promise.resolve(
        new URL(input instanceof Request ? input.url : input).pathname.endsWith(
          '/sessions/transitions',
        )
          ? Response.json({ entries: [], nextCursor: 'synthetic-empty', hasMore: false })
          : Response.json([
              {
                id: 'worker-1',
                project: 'web',
                status: 'running',
                state: 'future_state',
              },
            ]),
      ),
    );
    vi.stubGlobal('fetch', fetchSpur);
    let release: () => void = () => undefined;
    const notices: string[] = [];
    const runner = entry.startAdapters(config, core, {
      now: () => Date.now(),
      onSpurNotice: (notice) =>
        new Promise<void>((resolve) => {
          notices.push(notice.kind);
          release = resolve;
        }),
    });
    await flush();
    expect(notices).toEqual(['unknown_state']);
    let stopped = false;
    const stop = runner.stop().then(() => {
      stopped = true;
    });
    await flush();
    expect(stopped).toBe(false);
    release();
    await stop;
    expect(stopped).toBe(true);
  });
});

describe('repository context', () => {
  it('sends and validates only PR refs from the source repository', async () => {
    const foreign: PrEntityRef = { kind: 'pr', repo: 'demo/other', number: 9 };
    const feedbackCursors = [{ ref: pr, id: 'IC_1', postedAt: '2026-01-01T00:00:00.000Z' }];
    const core = createFakeCore({
      context: () => ({ ...context({ prs: [pr, foreign] }), feedbackCursors }),
    });
    const poll = vi.fn(() => Promise.resolve(prNotFound()));
    const adapter = createFakeAdapter({ id: 'github', intervalMs: I, poll });
    const runner = startRunner({
      entries: [{ adapter, repo: pr.repo }],
      core,
      config: defaults,
      now: () => Date.now(),
    });
    runners.push(runner);
    await flush();
    expect(adapter.contexts[0]?.observe.prs).toEqual([pr]);
    expect(adapter.contexts[0]?.feedbackCursors).toEqual(feedbackCursors);
    expect(core.observed).toHaveLength(1);
  });
});

describe('mixed source context', () => {
  it('projects tickets and sessions out of a GitHub poll and accepts its PR batch', async () => {
    const foreign: PrEntityRef = { kind: 'pr', repo: 'demo/other', number: 9 };
    const core = createFakeCore({
      context: () => context({ prs: [pr, foreign], tickets: [ticket], sessions: [session] }),
    });
    const adapter = createFakeAdapter({
      id: 'github',
      intervalMs: I,
      poll: () => Promise.resolve(prNotFound()),
    });
    const runner = startRunner({
      entries: [{ adapter, repo: pr.repo }],
      core,
      config: defaults,
      now: () => Date.now(),
    });
    runners.push(runner);
    await flush();
    expect(adapter.contexts[0]?.observe).toEqual({ prs: [pr], tickets: [], sessions: [] });
    expect(core.observed).toHaveLength(1);
  });
});

describe('schedule', () => {
  it('polls at start and every intervalMs', async () => {
    random(0);
    const { starts } = start(() => Promise.resolve(batch()));
    await advanceTo(3 * I);
    expect(starts).toEqual([0, I, 2 * I, 3 * I]);
  });

  it('never starts a poll while the previous one is pending', async () => {
    random(0);
    const first = deferred<Batch>();
    const { starts } = start((_, n) => (n === 0 ? first.promise : Promise.resolve(batch())));
    await advanceTo(10 * I);
    expect(starts).toEqual([0]);
    first.resolve(batch());
    await advanceTo(11 * I - 1);
    expect(starts).toEqual([0]);
    await advanceTo(11 * I);
    expect(starts).toEqual([0, 11 * I]);
  });

  it('jitter shortens the interval by at most 10 percent', async () => {
    random(0.999);
    const { starts } = start(() => Promise.resolve(batch()));
    await advanceTo(3 * I);
    expect(gaps(starts)).toEqual([54_006, 54_006, 54_006]);
    for (const gap of gaps(starts)) {
      expect(gap).toBeGreaterThanOrEqual(0.9 * I);
      expect(gap).toBeLessThan(I);
    }
  });

  it('gives each poll its own signal', async () => {
    random(0);
    const { adapter } = start(() => Promise.resolve(batch()));
    await advanceTo(I);
    const [first, second] = adapter.contexts;
    expect(first?.signal).toBeInstanceOf(AbortSignal);
    expect(second?.signal).toBeInstanceOf(AbortSignal);
    expect(first?.signal).not.toBe(second?.signal);
  });

  it('passes core context and cursor through and sends the batch to core.observe', async () => {
    const cursor = sourceCursorSchema.parse('cursor-1');
    const next = sourceCursorSchema.parse('cursor-2');
    const returned = prOk({ cursor: next });
    const { core, adapter } = start(() => Promise.resolve(returned), {
      core: { context: () => ({ ...context({ prs: [pr] }), cursor }) },
    });
    await flush();
    expect(adapter.contexts[0]?.observe).toEqual({ prs: [pr], tickets: [], sessions: [] });
    expect(adapter.contexts[0]?.cursor).toBe(cursor);
    expect(core.observed).toMatchObject([
      {
        source: 'github',
        batch: { ...returned, observedAt: at(0) },
        observation: {
          effectiveComplete: true,
          state: { lastCompleteAt: at(0), gone: [] },
          outcomes: [{ ref: pr, misses: 0, gone: false }],
        },
      },
    ]);
    expect(core.observed[0]?.batch.cursor).toBe(next);
  });

  it('sets observedAt to the poll start', async () => {
    random(0);
    const { core } = start((_, n) =>
      n === 0
        ? Promise.resolve(batch())
        : new Promise((resolve) =>
            setTimeout(() => {
              resolve(batch({ observedAt: '2020-01-01T00:00:00.000Z' }));
            }, 5000),
          ),
    );
    await advanceTo(I + 5000);
    expect(core.observed.map((call) => call.batch.observedAt)).toEqual([at(0), at(I)]);
  });
});

describe('failures', () => {
  it('backs off x2 up to 15 min and resets on success', async () => {
    random(0);
    const { starts } = start((_, n) =>
      n < 5 ? Promise.reject(new AdapterError('transient', 'down')) : Promise.resolve(batch()),
    );
    await advanceTo(3000 * 1000);
    expect(gaps(starts).slice(0, 6)).toEqual([120_000, 240_000, 480_000, 900_000, 900_000, 60_000]);
  });

  it('treats a plain rejection as transient', async () => {
    random(0);
    const { starts } = start((_, n) =>
      n < 2 ? Promise.reject(new Error('boom')) : Promise.resolve(batch()),
    );
    await advanceTo(10 * I);
    expect(gaps(starts).slice(0, 3)).toEqual([2 * I, 4 * I, I]);
  });

  it('backs off when core.observe rejects', async () => {
    random(0);
    let calls = 0;
    const { starts, core } = start(() => Promise.resolve(batch()), {
      core: {
        observe: () => {
          calls += 1;
          if (calls === 1) throw new Error('core down');
        },
      },
    });
    await advanceTo(3 * I);
    expect(gaps(starts)).toEqual([2 * I, I]);
    expect(core.states[0]?.state).toEqual({ gone: [] });
  });

  it('does not consume a miss when core rejects an observation', async () => {
    random(0);
    let attempts = 0;
    const { core } = start(() => Promise.resolve(prNotFound()), {
      core: {
        context: () => context({ prs: [pr] }),
        observe: () => {
          attempts += 1;
          if (attempts === 1) throw new Error('store unavailable');
        },
      },
    });
    await advanceTo(2 * I);
    expect(core.observed.map((call) => call.observation.outcomes[0]?.misses)).toEqual([1, 1]);
    expect(core.states.at(-1)?.state.gone).toEqual([]);
  });

  it('hydrates persisted miss counts after a runner restart', async () => {
    const { core } = start(() => Promise.resolve(prNotFound()), {
      core: { context: () => ({ ...context({ prs: [pr] }), missCounts: [{ ref: pr, count: 2 }] }) },
    });
    await flush();
    expect(core.observed[0]?.observation).toMatchObject({
      effectiveComplete: true,
      outcomes: [{ ref: pr, misses: 3, gone: true }],
      state: { gone: [pr] },
    });
  });
});

describe('http failure classification', () => {
  const now = T0;
  const epochSeconds = (ms: number) => String((now + ms) / 1000);

  it.each([
    ['429 Retry-After seconds', 429, { 'retry-after': '30' }, '', 'throttled', now + 30_000],
    [
      '429 Retry-After HTTP-date',
      429,
      { 'retry-after': 'Thu, 01 Jan 2026 00:05:00 GMT' },
      '',
      'throttled',
      now + 300_000,
    ],
    [
      '429 X-RateLimit-Reset epoch seconds',
      429,
      { 'x-ratelimit-reset': epochSeconds(120_000) },
      '',
      'throttled',
      now + 120_000,
    ],
    [
      '429 X-RateLimit-Reset ISO',
      429,
      { 'x-ratelimit-reset': '2026-01-01T00:02:00Z' },
      '',
      'throttled',
      now + 120_000,
    ],
    ['429 invalid reset', 429, { 'x-ratelimit-reset': 'soon' }, '', 'throttled', undefined],
    ['403 remaining 0', 403, { 'x-ratelimit-remaining': '0' }, '', 'throttled', undefined],
    ['403 retry-after', 403, { 'retry-after': '10' }, '', 'throttled', now + 10_000],
    ['403 rate limit body', 403, {}, 'API rate limit exceeded for user', 'throttled', undefined],
    ['plain 403', 403, { 'x-ratelimit-remaining': '12' }, 'Forbidden', 'auth', undefined],
    ['401', 401, {}, '', 'auth', undefined],
    ['500', 500, { 'retry-after': '30' }, '', 'transient', undefined],
  ] as const)('%s', (_, status, headers, body, kind, retryAt) => {
    const error = classifyHttpFailure({ status, headers: new Headers(headers), body }, now);
    expect(error).toBeInstanceOf(AdapterError);
    expect(error.kind).toBe(kind);
    expect(error.retryAt?.getTime()).toBe(retryAt);
  });

  it('starts the next poll at the reset time after a 403 with no remaining requests', async () => {
    random(0);
    const { starts } = start((_, n) => {
      if (n > 0) return Promise.resolve(batch());
      const headers = new Headers({
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': epochSeconds(300_000),
      });
      return Promise.reject(classifyHttpFailure({ status: 403, headers }, Date.now()));
    });
    await advanceTo(300_000);
    expect(starts).toEqual([0, 300_000]);
  });

  it('waits until retryAt but never less than the interval; no retryAt backs off', async () => {
    random(0);
    const { starts } = start((_, n) => {
      if (n === 0) {
        const headers = new Headers({ 'retry-after': '10' });
        return Promise.reject(classifyHttpFailure({ status: 429, headers }, Date.now()));
      }
      if (n === 1) {
        return Promise.reject(classifyHttpFailure({ status: 429, headers: new Headers() }, 0));
      }
      return Promise.resolve(batch());
    });
    await advanceTo(4 * I);
    expect(starts).toEqual([0, I, 3 * I, 4 * I]);
  });

  it('caps a throttle wait a year ahead at the timer limit', async () => {
    random(0);
    const retryAt = new Date(T0 + YEAR);
    const { starts } = start((_, n) =>
      n === 0
        ? Promise.reject(new AdapterError('throttled', 'slow down', { retryAt }))
        : Promise.resolve(batch()),
    );
    await advanceTo(1_000);
    expect(starts).toEqual([0]);
    await advanceTo(MAX_TIMER_MS - 1);
    expect(starts).toEqual([0]);
    await advanceTo(MAX_TIMER_MS);
    expect(starts).toEqual([0, MAX_TIMER_MS]);
  });
});

describe('budget', () => {
  it('pauses below the reserve until resetAt', async () => {
    random(0);
    const { starts } = start(
      (_, n) =>
        Promise.resolve(
          n === 0 ? batch({ budget: { remaining: 999, resetAt: at(600_000) } }) : batch(),
        ),
      { reserveRemaining: 1000 },
    );
    await advanceTo(600_000);
    expect(starts).toEqual([0, 600_000]);
  });

  it('caps a budget pause a year ahead at the timer limit', async () => {
    random(0);
    const { starts } = start(
      (_, n) =>
        Promise.resolve(
          n === 0 ? batch({ budget: { remaining: 999, resetAt: at(YEAR) } }) : batch(),
        ),
      { reserveRemaining: 1000 },
    );
    await advanceTo(1_000);
    expect(starts).toEqual([0]);
    await advanceTo(MAX_TIMER_MS - 1);
    expect(starts).toEqual([0]);
    await advanceTo(MAX_TIMER_MS);
    expect(starts).toEqual([0, MAX_TIMER_MS]);
  });

  it('does not pause at the reserve or without one', async () => {
    random(0);
    const atReserve = start(
      () => Promise.resolve(batch({ budget: { remaining: 1000, resetAt: at(600_000) } })),
      { reserveRemaining: 1000 },
    );
    const noReserve = start(() =>
      Promise.resolve(batch({ budget: { remaining: 0, resetAt: at(600_000) } })),
    );
    await advanceTo(I);
    expect(atReserve.starts).toEqual([0, I]);
    expect(noReserve.starts).toEqual([0, I]);
  });

  it.each([
    [
      'a budget under the reserve',
      { kind: 'delivered', budget: { remaining: 999, resetAt: at(600_000) } },
      true,
    ],
    [
      'a budget at the reserve',
      { kind: 'delivered', budget: { remaining: 1000, resetAt: at(600_000) } },
      false,
    ],
    ['no budget', { kind: 'delivered' }, false],
    [
      'a transient failure',
      { kind: 'failed', error: new AdapterError('transient', 'down') },
      false,
    ],
    [
      'a throttled failure',
      {
        kind: 'failed',
        error: new AdapterError('throttled', 'slow', { retryAt: new Date(T0 + 600_000) }),
      },
      true,
    ],
    [
      'a throttled failure without a retry time',
      { kind: 'failed', error: new AdapterError('throttled', 'slow') },
      true,
    ],
    [
      'a config failure',
      { kind: 'failed', error: new AdapterError('config', 'bad setting') },
      false,
    ],
    ['an auth failure', { kind: 'failed', error: new AdapterError('auth', 'bad token') }, false],
  ] as const)(
    'nextDelay marks only a rate limit pause as a budget wait: %s',
    (_name, outcome, budgetWait) => {
      expect(
        nextDelay({
          outcome,
          intervalMs: I,
          failures: 0,
          authRetryMs: 900_000,
          reserveRemaining: 1000,
          now: T0,
        }).budgetWait,
      ).toBe(budgetWait);
    },
  );

  it('nextDelay caps a transient backoff at maxBackoffMs and at 15 min without it', () => {
    random(0);
    const delay = (failures: number, maxBackoffMs?: number) =>
      nextDelay({
        outcome: { kind: 'failed', error: new AdapterError('transient', 'down') },
        intervalMs: 15_000,
        failures,
        authRetryMs: 900_000,
        ...(maxBackoffMs === undefined ? {} : { maxBackoffMs }),
        now: T0,
      }).delayMs;
    expect(Array.from({ length: 10 }, (_, failures) => delay(failures, 60_000))).toEqual([
      30_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000,
    ]);
    expect(Array.from({ length: 6 }, (_, failures) => delay(failures))).toEqual([
      30_000, 60_000, 120_000, 240_000, 480_000, 900_000,
    ]);
  });

  it('holds a source in budgetWaits from its budget pause until the paused poll starts', async () => {
    random(0);
    const low = { budget: { remaining: 999, resetAt: at(600_000) } };
    const { runner, starts } = start(
      (_, n) => Promise.resolve(n === 1 ? batch() : n === 2 ? batch(low) : batch()),
      {
        reserveRemaining: 1000,
        // An on-demand read under the reserve neither adds nor removes a wait.
        pollPr: () => Promise.resolve(prOk({ complete: false, ...low })),
      },
    );
    const waits = () => [...runner.budgetWaits];
    await flush();
    expect(waits()).toEqual([]);
    await expect(runner.pollPr?.('github', pr, { timeoutMs: I })).resolves.toMatchObject({
      ok: true,
    });
    expect(waits()).toEqual([]);
    await advanceTo(2 * I);
    expect(starts).toEqual([0, I, 2 * I]);
    expect(waits()).toEqual(['github']);
    await expect(runner.pollPr?.('github', pr, { timeoutMs: I })).resolves.toMatchObject({
      ok: true,
    });
    expect(waits()).toEqual(['github']);
    await advanceTo(600_000 - 1);
    expect(waits()).toEqual(['github']);
    // The paused poll starts at the reset and delivers no budget.
    await advanceTo(600_000);
    expect(starts).toEqual([0, I, 2 * I, 600_000]);
    expect(waits()).toEqual([]);
  });

  it('drops a budget wait on stop', async () => {
    random(0);
    const { runner } = start(
      () => Promise.resolve(batch({ budget: { remaining: 999, resetAt: at(600_000) } })),
      { reserveRemaining: 1000 },
    );
    await flush();
    expect([...runner.budgetWaits]).toEqual(['github']);
    await runner.stop();
    expect([...runner.budgetWaits]).toEqual([]);
  });

  /** One GitHub Issues project with one PR repo, through startAdapters on a routed fetch. */
  function startGithubBoard(issuesRemaining: string) {
    const config = configSchema.parse({
      projects: [
        {
          id: 'board',
          tracker: { type: 'github-issues', repo: 'acme/board' },
          repos: ['acme/web'],
          operatorGithubLogin: 'octocat',
        },
      ],
      operator: { slack: 'U0000000000' },
      digest: { tz: 'UTC' },
    });
    const times = { issues: new Set<number>(), graphql: new Set<number>() };
    const fetch = vi.fn<typeof globalThis.fetch>((input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.href.startsWith('https://api.github.com/repos/acme/board/issues')) {
        times.issues.add(elapsed());
        return Promise.resolve(
          Response.json([], {
            headers: {
              'x-ratelimit-remaining': issuesRemaining,
              'x-ratelimit-reset': String((T0 + 600_000) / 1000),
            },
          }),
        );
      }
      if (url.href === 'https://api.github.com/graphql') {
        times.graphql.add(elapsed());
        return Promise.resolve(
          Response.json({
            data: {
              rateLimit: { remaining: 4000, resetAt: at(3_600_000) },
              repository: {
                mergedBaseline: { nodes: [] },
                pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
              },
            },
          }),
        );
      }
      if (url.pathname.endsWith('/sessions/transitions'))
        return Promise.resolve(
          Response.json({ entries: [], nextCursor: 'synthetic-empty', hasMore: false }),
        );
      if (url.pathname.endsWith('/sessions')) return Promise.resolve(Response.json([]));
      return Promise.resolve(new Response('', { status: 404 }));
    });
    const core = createFakeCore();
    const runner = entry.startAdapters(config, core, {
      secrets: { GITHUB_TOKEN: 'synthetic' },
      fetch,
      now: () => Date.now(),
    });
    runners.push(runner);
    const issuesSource = 'github-issues:board:acme/board';
    return {
      runner,
      issues: () => [...times.issues],
      graphql: () => [...times.graphql],
      issuesReports: () => core.reports.filter((report) => report.source === issuesSource),
      issuesStates: () => core.states.filter((report) => report.source === issuesSource),
    };
  }

  it('holds the GitHub Issues source below the reserve while the PR source keeps polling', async () => {
    random(0);
    const board = startGithubBoard('999');
    await flush();
    // startAdapters hands on the runner's own pause set, the one status.get reads.
    expect([...board.runner.budgetWaits]).toEqual(['github-issues:board:acme/board']);
    await advanceTo(360_000);
    expect(board.issuesReports().filter((report) => report.state.blind)).toEqual([]);
    await advanceTo(360_001);
    expect(board.issuesReports().at(-1)?.state.blind?.reason).toBe('stale');
    await advanceTo(599_999);
    expect(board.issues()).toEqual([0]);
    expect(board.graphql()).toEqual(Array.from({ length: 10 }, (_, n) => n * I));
    await advanceTo(600_000);
    expect(board.issues()).toEqual([0, 600_000]);
    expect(board.issuesStates().at(-1)?.state.blind).toBeUndefined();
  });

  it('polls the GitHub Issues source every adapters.githubIssues.intervalMs above the reserve', async () => {
    random(0);
    const board = startGithubBoard('4000');
    await advanceTo(120_000);
    expect(board.issues()).toEqual([0, 120_000]);
    expect(board.graphql()).toEqual([0, I, 2 * I]);
    await advanceTo(360_001);
    expect(board.issuesReports().filter((report) => report.state.blind)).toEqual([]);
  });

  const mirroredColumns = [
    { id: 'todo' },
    { id: 'triage' },
    {
      id: 'ready-for-dev',
      source: { type: 'tracker', project: 'acme/7', field: 'Status', value: 'Ready' },
    },
    { id: 'dev' },
    { id: 'review' },
    { id: 'ready-to-merge' },
    { id: 'done' },
  ];

  it('holds the GitHub Project source at twice the reserve while the PR source keeps polling', async () => {
    random(0);
    const config = configSchema.parse({
      projects: [
        {
          id: 'board',
          tracker: { type: 'github-issues', repo: 'acme/board' },
          repos: ['acme/web'],
          operatorGithubLogin: 'octocat',
          columns: mirroredColumns,
        },
      ],
      operator: { slack: 'U0000000000' },
      digest: { tz: 'UTC' },
    });
    // Remaining 1500 sits between the reserve (1000) and twice it.
    expect(config.github.reserveRemaining).toBe(1000);
    const times = { mirror: [] as number[], pr: [] as number[] };
    const fetch = vi.fn<typeof globalThis.fetch>((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.href === 'https://api.github.com/graphql') {
        const { query } = JSON.parse(init?.body as string) as { query: string };
        if (query.startsWith('query ProjectMirror(')) {
          times.mirror.push(elapsed());
          return Promise.resolve(
            Response.json({
              data: {
                rateLimit: { cost: 1, limit: 5000, remaining: 1500, resetAt: at(600_000) },
                repositoryOwner: {
                  projectV2: {
                    id: 'PVT_7',
                    title: 'Roadmap',
                    field: {
                      __typename: 'ProjectV2SingleSelectField',
                      id: 'PVTSSF_7',
                      options: [{ id: 'ready', name: 'Ready' }],
                    },
                  },
                },
                repository: { issues: { pageInfo: { hasNextPage: false }, nodes: [] } },
              },
            }),
          );
        }
        times.pr.push(elapsed());
        return Promise.resolve(
          Response.json({
            data: {
              rateLimit: { remaining: 4000, resetAt: at(3_600_000) },
              repository: {
                mergedBaseline: { nodes: [] },
                pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
              },
            },
          }),
        );
      }
      if (url.href.startsWith('https://api.github.com/repos/acme/board/issues'))
        return Promise.resolve(Response.json([]));
      if (url.pathname.endsWith('/sessions/transitions'))
        return Promise.resolve(
          Response.json({ entries: [], nextCursor: 'synthetic-empty', hasMore: false }),
        );
      if (url.pathname.endsWith('/sessions')) return Promise.resolve(Response.json([]));
      return Promise.resolve(new Response('', { status: 404 }));
    });
    const core = createFakeCore();
    const runner = entry.startAdapters(config, core, {
      secrets: { GITHUB_TOKEN: 'synthetic' },
      fetch,
      now: () => Date.now(),
    });
    runners.push(runner);
    const mirror = 'github-project:board:acme/7';
    await flush();
    expect([...runner.budgetWaits]).toEqual([mirror]);
    const delivered = core.observed.find((observed) => observed.source === mirror);
    expect(delivered?.batch.budget).toEqual({ remaining: 1500, limit: 5000, resetAt: at(600_000) });
    expect(delivered?.batch.mirror).toEqual({ title: 'Roadmap', readiness: [] });
    await advanceTo(599_999);
    expect(times.mirror).toEqual([0]);
    expect(times.pr).toEqual(Array.from({ length: 10 }, (_, n) => n * I));
    await advanceTo(600_000);
    expect(times.mirror).toEqual([0, 600_000]);
  });

  it('reports a GitHub Project source without GITHUB_TOKEN blind with mirror_project_forbidden', async () => {
    random(0);
    const config = configSchema.parse({
      projects: [
        {
          id: 'board',
          tracker: { type: 'github-issues', repo: 'acme/board' },
          repos: ['acme/web'],
          operatorGithubLogin: 'octocat',
          columns: mirroredColumns,
        },
      ],
      operator: { slack: 'U0000000000' },
      digest: { tz: 'UTC' },
    });
    const core = createFakeCore();
    const runner = entry.startAdapters(config, core, {
      fetch: vi.fn<typeof globalThis.fetch>(() =>
        Promise.resolve(new Response('', { status: 404 })),
      ),
      now: () => Date.now(),
    });
    runners.push(runner);
    await flush();
    const reports = core.reports.filter(
      (report) => report.source === 'github-project:board:acme/7',
    );
    expect(reports.at(-1)?.state).toEqual({
      blind: { reason: 'config', message: 'GitHub credential is missing' },
      failure: { code: 'mirror_project_forbidden', message: 'GitHub credential is missing' },
      gone: [],
    });
    expect(
      core.reports.filter((report) => report.state.failure !== undefined).map((r) => r.source),
    ).toEqual(['github-project:board:acme/7']);
  });
});

describe('auth and config errors', () => {
  it.each(['auth', 'config'] as const)(
    'reports blind %s at once, retries every authRetryMs, clears on the first delivered batch',
    async (kind) => {
      random(0);
      const { starts, core, last } = start((_, n) =>
        n < 2 ? Promise.reject(new AdapterError(kind, 'bad token')) : Promise.resolve(batch()),
      );
      await flush();
      expect(last()).toEqual({ blind: { reason: kind, message: 'bad token' }, gone: [] });
      await advanceTo(1_800_000);
      expect(starts).toEqual([0, 900_000, 1_800_000]);
      expect(core.states.map((call) => call.state.blind?.reason)).toEqual([kind, undefined]);
      expect(last()).toEqual({ lastCompleteAt: at(1_800_000), gone: [] });
    },
  );

  it('reports a coded failure in state and clears it on the next delivered batch', async () => {
    random(0);
    const { core, last } = start(
      (ctx, n) =>
        n === 0
          ? Promise.reject(
              new AdapterError('transient', 'Read did not fit one page', {
                code: 'mirror_snapshot_incomplete',
              }),
            )
          : n === 1
            ? Promise.reject(
                new AdapterError('config', 'No such field', { code: 'mirror_field_not_found' }),
              )
            : n === 2
              ? Promise.resolve(batch())
              : hang(ctx),
      { defaultFailureCode: 'mirror_read_failed' },
    );
    await flush();
    expect(last()).toEqual({
      failure: { code: 'mirror_snapshot_incomplete', message: 'Read did not fit one page' },
      gone: [],
    });
    await advanceTo(2_000_000);
    expect(core.observed).toHaveLength(1);
    expect(distinct(core.states.map(({ state }) => state.failure?.code))).toEqual([
      'mirror_snapshot_incomplete',
      'mirror_field_not_found',
      undefined,
    ]);
    expect(core.observed[0]?.observation.state.failure).toBeUndefined();
    // The hanging poll after it goes stale, still without a failure.
    expect(last()?.failure).toBeUndefined();
  });

  it("gives an uncoded failure the entry's defaultFailureCode, including an invalid batch", async () => {
    random(0);
    const { core } = start(
      (ctx, n) =>
        n === 0
          ? Promise.reject(new AdapterError('throttled', 'HTTP 429'))
          : n === 1
            ? Promise.reject(new Error('boom'))
            : n === 2
              ? Promise.resolve(batch({ source: 'another' }))
              : hang(ctx),
      { defaultFailureCode: 'mirror_read_failed' },
    );
    await advanceTo(2_000_000);
    expect(core.observed).toEqual([]);
    expect(distinct(core.reports.map(({ state }) => state.failure))).toEqual([
      { code: 'mirror_read_failed', message: 'HTTP 429' },
      { code: 'mirror_read_failed', message: 'The poll step failed' },
      { code: 'mirror_read_failed', message: 'Invalid batch: names another source' },
    ]);
  });

  it('an entry without defaultFailureCode never reports failure', async () => {
    random(0);
    const { core } = start((_, n) =>
      n === 0
        ? Promise.reject(new AdapterError('auth', 'bad token'))
        : n === 1
          ? Promise.reject(new Error('boom'))
          : n === 2
            ? Promise.resolve(batch({ source: 'another' }))
            : Promise.reject(new AdapterError('transient', 'HTTP 502')),
    );
    await advanceTo(4_000_000);
    expect(core.reports.length).toBeGreaterThan(0);
    expect(core.states.filter(({ state }) => 'failure' in state)).toEqual([]);
  });
});

describe('blind and completeness', () => {
  it('turns blind stale after more than staleMultiplier intervals without a poll in between', async () => {
    random(0);
    const { starts, last } = start((_, n) =>
      n === 0 ? Promise.resolve(batch()) : Promise.reject(new Error('down')),
    );
    await advanceTo(3 * I);
    expect(starts).toEqual([0, I, 3 * I]);
    expect(last()).toEqual({ lastCompleteAt: at(0), gone: [] });
    await advanceTo(3 * I + 1);
    expect(last()).toEqual({
      lastCompleteAt: at(0),
      blind: { reason: 'stale', message: 'No complete observation in 3 poll intervals' },
      gone: [],
    });
  });

  it('recovers on the next complete batch', async () => {
    random(0);
    const { starts, last } = start((_, n) =>
      n === 0 || n === 3 ? Promise.resolve(batch()) : Promise.reject(new Error('down')),
    );
    await advanceTo(7 * I - 1);
    expect(last()?.blind?.reason).toBe('stale');
    await advanceTo(7 * I);
    expect(starts).toEqual([0, I, 3 * I, 7 * I]);
    expect(last()).toEqual({ lastCompleteAt: at(7 * I), gone: [] });
  });

  it.each([
    [0, 180_000, 5000],
    [0.999, 162_018, 20_000],
  ])(
    'defers the stale decision while a poll that started before the deadline is in flight (Math.random %s)',
    async (value, fourthStart, fourthTakes) => {
      random(value);
      const { starts, core, last } = start(
        (_, n) => {
          if (n === 0) return Promise.resolve(prOk());
          if (n < 3) return Promise.resolve(prNotFound());
          return new Promise((resolve) =>
            setTimeout(() => {
              resolve(prNotFound());
            }, fourthTakes),
          );
        },
        { core: { context: () => context({ prs: [pr] }) } },
      );
      await advanceTo(3 * I + 1);
      expect(starts[3]).toBe(fourthStart);
      expect(starts).toHaveLength(4);
      await advanceTo(200_000);
      expect(core.states.some((call) => call.state.blind?.reason === 'stale')).toBe(false);
      expect(last()).toEqual({ lastCompleteAt: at(fourthStart), gone: [pr] });
    },
  );

  it('accepts an in-flight batch while a stale report is pending', async () => {
    random(0);
    const second = deferred<Batch>();
    const { core } = start((_, n) => (n === 1 ? second.promise : Promise.resolve(batch())));
    await flush();
    expect(core.observed).toHaveLength(1);
    core.holdReports();
    await advanceTo(3 * I + 1);
    expect(core.reports).toHaveLength(0);
    await advanceTo(6 * I + 1);
    expect(core.reports).toHaveLength(0);
    await advanceTo(6 * I + 2);
    expect(core.reports).toHaveLength(1);
    expect(core.reports[0]?.state).toMatchObject({
      lastCompleteAt: at(0),
      blind: { reason: 'stale' },
    });
    second.resolve(batch());
    await flush();
    expect(core.observed).toHaveLength(1);
    core.releaseReport();
    await flush();
    expect(core.observed).toHaveLength(2);
    expect(core.observed[1]?.observation.state).toMatchObject({
      lastCompleteAt: at(I),
      blind: { reason: 'stale' },
    });
    expect(core.maxReportsInFlight).toBe(1);
  });

  it('commits a recovered batch while a stale report is in flight', async () => {
    random(0);
    const { core } = start((_, n) => Promise.resolve(batch({ complete: n >= 4 })));
    await flush();
    core.holdReports();
    await advanceTo(3 * I + 1);
    expect(core.reports).toHaveLength(1);
    expect(core.reports[0]?.state.blind?.reason).toBe('stale');
    await advanceTo(4 * I);
    expect(core.observed.at(-1)?.observation.state).not.toEqual({
      lastCompleteAt: at(4 * I),
      gone: [],
    });
    core.releaseReport();
    await flush();
    expect(core.observed.at(-1)?.observation.state).toEqual({
      lastCompleteAt: at(4 * I),
      gone: [],
    });
    expect(core.reports).toHaveLength(1);
    expect(core.maxReportsInFlight).toBe(1);
  });

  it('delivers an incomplete batch and keeps lastCompleteAt', async () => {
    const incomplete = batch({ complete: false, items: [prItem] });
    const { core, last } = start(() => Promise.resolve(incomplete));
    await flush();
    expect(core.observed[0]?.batch.items).toEqual([prItem]);
    expect(last()).toEqual({ gone: [] });
  });

  it('reports the source state only when it changes', async () => {
    random(0);
    const { core } = start(() => Promise.resolve(batch({ complete: false })));
    await advanceTo(3 * I);
    expect(core.reports).toEqual([]);
    expect(core.observed).toHaveLength(4);
    await advanceTo(5 * I);
    expect(core.reports.map((call) => call.state.blind?.reason)).toEqual(['stale']);
  });

  it('retries a rejected report on the next outcome', async () => {
    random(0);
    let calls = 0;
    const { core } = start(() => Promise.reject(new Error('poll failed')), {
      core: {
        reportSourceState: () => {
          calls += 1;
          if (calls === 1) throw new Error('core busy');
        },
      },
    });
    await advanceTo(2 * I);
    expect(core.reports.map((call) => call.state)).toEqual([{ gone: [] }, { gone: [] }]);
  });
});

describe('gone entities', () => {
  const requestPr = { core: { context: () => context({ prs: [pr] }) } };

  it('marks an entity gone after goneAfterPolls complete polls and stops it blocking completeness', async () => {
    random(0);
    const { last } = start(() => Promise.resolve(prNotFound()), requestPr);
    await advanceTo(I);
    expect(last()).toEqual({ gone: [] });
    await advanceTo(2 * I);
    expect(last()).toEqual({ lastCompleteAt: at(2 * I), gone: [pr] });
  });

  it('does not count an incomplete no_access placeholder toward gone', async () => {
    random(0);
    const { last } = start(
      (_, n) =>
        Promise.resolve(
          n === 1
            ? batch({ complete: false, entities: [{ ref: pr, status: 'no_access' }] })
            : prNotFound(),
        ),
      requestPr,
    );
    await advanceTo(2 * I);
    expect(last()?.gone).toEqual([]);
    await advanceTo(3 * I);
    expect(last()?.gone).toEqual([pr]);
  });

  it('counts a ticket the same way', async () => {
    random(0);
    const { last } = start(
      () => Promise.resolve(batch({ entities: [{ ref: ticket, status: 'no_access' }] })),
      { core: { context: () => context({ tickets: [ticket] }) } },
    );
    await advanceTo(2 * I);
    expect(last()).toEqual({ lastCompleteAt: at(2 * I), gone: [ticket] });
  });

  it('clears gone on ok', async () => {
    random(0);
    const { last } = start((_, n) => Promise.resolve(n < 3 ? prNotFound() : prOk()), requestPr);
    await advanceTo(2 * I);
    expect(last()?.gone).toEqual([pr]);
    await advanceTo(3 * I);
    expect(last()).toEqual({ lastCompleteAt: at(3 * I), gone: [] });
  });

  it('clears gone on an ok in an incomplete batch', async () => {
    random(0);
    const { last } = start((_, n) => {
      if (n < 3) return Promise.resolve(prNotFound());
      if (n === 3) return Promise.resolve(prOk({ complete: false }));
      return Promise.resolve(prNotFound());
    }, requestPr);
    await advanceTo(2 * I);
    expect(last()?.gone).toEqual([pr]);
    await advanceTo(3 * I);
    expect(last()).toEqual({ lastCompleteAt: at(2 * I), gone: [] });
    await advanceTo(5 * I);
    expect(last()?.gone).toEqual([]);
    await advanceTo(6 * I);
    expect(last()?.gone).toEqual([pr]);
  });

  it('does not count a miss in an incomplete batch or a failed poll', async () => {
    random(0);
    const { starts, last } = start((_, n) => {
      if (n === 1 || n === 3) return Promise.resolve(prNotFound({ complete: false }));
      if (n === 2) return Promise.reject(new Error('down'));
      return Promise.resolve(prNotFound());
    }, requestPr);
    await advanceTo(5 * I);
    expect(starts).toEqual([0, I, 2 * I, 4 * I, 5 * I]);
    expect(last()?.gone).toEqual([]);
    await advanceTo(6 * I);
    expect(last()?.gone).toEqual([pr]);
  });

  it('never counts a session', async () => {
    random(0);
    const { last } = start(
      () => Promise.resolve(batch({ entities: [{ ref: session, status: 'not_found' }] })),
      { core: { context: () => context({ sessions: [session] }) } },
    );
    await advanceTo(5 * I);
    expect(last()).toEqual({ lastCompleteAt: at(5 * I), gone: [] });
  });

  it('drops a ref core no longer requests', async () => {
    random(0);
    let contexts = 0;
    const { last } = start(
      (ctx) => Promise.resolve(ctx.observe.prs.length > 0 ? prNotFound() : batch()),
      {
        core: {
          context: () => {
            contexts += 1;
            return context({ prs: contexts === 4 ? [] : [pr] });
          },
        },
      },
    );
    await advanceTo(2 * I);
    expect(last()?.gone).toEqual([pr]);
    await advanceTo(3 * I);
    expect(last()?.gone).toEqual([]);
    await advanceTo(5 * I);
    expect(last()?.gone).toEqual([]);
    await advanceTo(6 * I);
    expect(last()?.gone).toEqual([pr]);
  });
});

describe('batch validation', () => {
  it.each([
    ['an ok entity without its item', () => batch({ entities: [{ ref: pr, status: 'ok' }] })],
    ['bad budget remaining -1', () => prNotFound({ budget: { remaining: -1, resetAt: at(0) } })],
    ['an unknown top-level key', () => Object.assign(prNotFound(), { extra: 1 })],
    ['source other than adapter.id', () => prNotFound({ source: 'jira' })],
    ['a complete batch with no entry for a requested ref', () => batch()],
    [
      'an entry for a ref that was not requested',
      () =>
        batch({
          entities: [
            { ref: pr, status: 'not_found' },
            { ref: ticket, status: 'not_found' },
          ],
        }),
    ],
  ])('rejects %s without delivering it', async (_, invalid) => {
    random(0);
    const { starts, core, last } = start(
      (_ctx, n) => Promise.resolve(n === 0 ? prOk() : n === 1 ? invalid() : prNotFound()),
      { core: { context: () => context({ prs: [pr] }) } },
    );
    await advanceTo(I);
    expect(core.observed).toHaveLength(1);
    expect(last()).toEqual({ lastCompleteAt: at(0), gone: [] });
    await advanceTo(3 * I);
    expect(gaps(starts)).toEqual([I, 2 * I]);
    await advanceTo(4 * I);
    expect(last()?.gone).toEqual([]);
    await advanceTo(5 * I);
    expect(core.observed).toHaveLength(4);
    expect(last()).toEqual({ lastCompleteAt: at(5 * I), gone: [pr] });
  });

  it('does not clear blind auth on an invalid batch', async () => {
    random(0);
    const { core } = start((_, n) => {
      if (n === 0) return Promise.reject(new AdapterError('auth', 'bad token'));
      return Promise.resolve(n === 1 ? batch({ source: 'jira' }) : batch());
    });
    await advanceTo(900_000);
    expect(core.observed).toHaveLength(0);
    expect(core.states.map((call) => call.state.blind?.reason)).toEqual(['auth']);
    await advanceTo(900_000 + 2 * I);
    expect(core.states.map((call) => call.state.blind?.reason)).toEqual(['auth', undefined]);
  });

  it('treats a poll that resolves to no batch as transient and keeps polling', async () => {
    random(0);
    const { starts, core } = start((_, n) =>
      Promise.resolve(n === 0 ? (undefined as unknown as Batch) : batch()),
    );
    await advanceTo(2 * I);
    expect(starts).toEqual([0, 2 * I]);
    expect(core.observed).toHaveLength(1);
  });

  it("ignores the adapter's own observedAt when validating", async () => {
    const { core } = start(() => Promise.resolve(batch({ observedAt: 'not-a-date' })));
    await flush();
    expect(core.observed.map((call) => call.batch.observedAt)).toEqual([at(0)]);
  });
});

describe('stop', () => {
  it('stop aborts the in-flight poll, drops a late batch and leaves no timers', async () => {
    const late = deferred<Batch>();
    const { runner, adapter, core } = start(() => late.promise);
    await flush();
    const stopped = runner.stop();
    expect(adapter.contexts[0]?.signal.aborted).toBe(true);
    late.resolve(batch());
    await stopped;
    expect(core.observed).toEqual([]);
    expect(core.states).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * I);
    expect(core.states).toEqual([]);
  });

  it('stop does not wait for an adapter that ignores its signal', async () => {
    const late = deferred<Batch>();
    const { runner, core } = start(() => late.promise);
    await flush();
    await runner.stop();
    expect(vi.getTimerCount()).toBe(0);
    late.resolve(batch());
    await flush();
    expect(core.observed).toEqual([]);
    expect(core.states).toEqual([]);
  });

  it('removes its abort listener once a poll settles', async () => {
    const added = vi.spyOn(AbortSignal.prototype, 'addEventListener');
    const removed = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
    start(() => Promise.resolve(batch()));
    await flush();
    const listeners = (spy: typeof added) =>
      spy.mock.calls.filter(([type]) => type === 'abort').map(([, listener]) => listener);
    expect(listeners(added)).toHaveLength(1);
    expect(listeners(removed)).toEqual(listeners(added));
  });

  it('stop clears a pending stale deferral', async () => {
    random(0);
    const { runner, core, starts } = start((ctx, n) =>
      n === 0 ? Promise.resolve(batch()) : hang(ctx),
    );
    await advanceTo(4 * I);
    expect(starts).toEqual([0, I]);
    expect(vi.getTimerCount()).toBe(1);
    await runner.stop();
    expect(vi.getTimerCount()).toBe(0);
    const reported = core.states.length;
    await vi.advanceTimersByTimeAsync(10 * I);
    expect(core.states).toHaveLength(reported);
  });
});

describe('failure log', () => {
  const stale = { reason: 'stale', message: 'No complete observation in 3 poll intervals' };
  const brief = (failures: PollFailure[]) =>
    failures.map(({ source, step, kind, error }) => ({
      source,
      step,
      kind,
      message: error instanceof Error ? error.message : String(error),
    }));

  it('reports a rejected context and a rejected poll with their kind', async () => {
    random(0);
    let contexts = 0;
    const { failures } = start(() => Promise.reject(new AdapterError('throttled', 'slow down')), {
      core: {
        context: () => {
          contexts += 1;
          if (contexts === 1) throw new Error('store busy');
          return context();
        },
      },
    });
    await advanceTo(2 * I);
    expect(brief(failures)).toEqual([
      { source: 'github', step: 'context', kind: 'unexpected', message: 'store busy' },
      { source: 'github', step: 'poll', kind: 'throttled', message: 'slow down' },
    ]);
  });

  it.each([
    [
      'fails the batch schema',
      () => batch({ entities: [{ ref: pr, status: 'ok' }] }),
      [{ path: 'entities.0.status', code: 'custom', message: 'An ok entity needs its item' }],
    ],
    ['names another source', () => prNotFound({ source: 'jira' }), undefined],
    ['does not answer the request', () => batch(), undefined],
  ])('reports an invalid batch that %s', async (reason, invalid, issues) => {
    const { failures } = start(() => Promise.resolve(invalid()), {
      core: { context: () => context({ prs: [pr] }) },
    });
    await flush();
    expect(brief(failures)).toEqual([
      { source: 'github', step: 'batch', kind: 'transient', message: `Invalid batch: ${reason}` },
    ]);
    expect(failures[0]?.issues).toEqual(issues);
  });

  it('reports a batch that throws while read as a batch failure', async () => {
    const throwing = Object.defineProperty(prNotFound(), 'items', {
      enumerable: true,
      get: () => {
        throw new Error('getter failed');
      },
    });
    const { failures } = start(() => Promise.resolve(throwing), {
      core: { context: () => context({ prs: [pr] }) },
    });
    await flush();
    expect(brief(failures)).toEqual([
      { source: 'github', step: 'batch', kind: 'unexpected', message: 'getter failed' },
    ]);
  });

  it('reports a throw after a valid batch as an outcomes failure', async () => {
    let broken = false;
    const { core, failures } = start(
      () =>
        Promise.resolve(prNotFound()).then((value) => {
          broken = true;
          return value;
        }),
      {
        core: { context: () => context({ prs: [pr] }) },
        now: () => {
          if (broken) {
            broken = false;
            throw new Error('clock failed');
          }
          return Date.now();
        },
      },
    );
    await flush();
    expect(brief(failures)).toEqual([
      { source: 'github', step: 'outcomes', kind: 'unexpected', message: 'clock failed' },
    ]);
    expect(core.observed).toHaveLength(0);
  });

  it('reports a rejected observation and turns the source blind stale after the deadline', async () => {
    random(0);
    const { core, failures, last } = start(() => Promise.resolve(batch()), {
      core: {
        observe: () => {
          throw new Error('Gateway secret scan replay limit exceeded');
        },
      },
    });
    await advanceTo(3 * I);
    expect(core.observed.length).toBeGreaterThan(1);
    expect(new Set(brief(failures).map((failure) => JSON.stringify(failure)))).toEqual(
      new Set([
        JSON.stringify({
          source: 'github',
          step: 'observe',
          kind: 'unexpected',
          message: 'Gateway secret scan replay limit exceeded',
        }),
      ]),
    );
    expect(last()).toEqual({ gone: [] });
    await advanceTo(3 * I + 1);
    expect(last()).toEqual({ blind: stale, gone: [] });
  });

  it('reports a rejected source report and reports the stale blind source after the deadline', async () => {
    random(0);
    let calls = 0;
    const { core, failures } = start(() => Promise.reject(new Error('down')), {
      core: {
        reportSourceState: () => {
          calls += 1;
          if (calls <= 2) throw new Error('report rejected');
        },
      },
    });
    await advanceTo(3 * I);
    expect(brief(failures).filter((failure) => failure.step === 'report')).toEqual([
      { source: 'github', step: 'report', kind: 'unexpected', message: 'report rejected' },
      { source: 'github', step: 'report', kind: 'unexpected', message: 'report rejected' },
    ]);
    await advanceTo(3 * I + 1);
    expect(core.reports.map((call) => call.state)).toEqual([
      { gone: [] },
      { gone: [] },
      { blind: stale, gone: [] },
    ]);
    expect(failures.filter((failure) => failure.step === 'report')).toHaveLength(2);
  });

  it('keeps polling and reports the stale blind source when the failure callback throws', async () => {
    random(0);
    const { core, runner, starts, failures } = start(() => Promise.reject(new Error('down')), {
      core: {
        reportSourceState: (() => {
          let calls = 0;
          return () => {
            calls += 1;
            if (calls === 1) throw new Error('report rejected');
          };
        })(),
      },
      onFailure: () => {
        throw new Error('sink down');
      },
    });
    await advanceTo(3 * I + 1);
    expect(starts.length).toBeGreaterThan(1);
    expect(failures.map((failure) => failure.step)).toContain('report');
    expect(core.reports.at(-1)?.state).toEqual({ blind: stale, gone: [] });
    await expect(runner.stop()).resolves.toBeUndefined();
  });

  it('reports nothing for a poll stopped by an abort', async () => {
    const { runner, failures } = start((ctx) => hang(ctx));
    await flush();
    await runner.stop();
    expect(failures).toEqual([]);
  });
});

describe('on-demand PR poll', () => {
  const demandOk = (overrides: Partial<Batch> = {}) => prOk({ complete: false, ...overrides });
  const demandNotFound = (overrides: Partial<Batch> = {}) =>
    prNotFound({ complete: false, ...overrides });
  const withHead = (headSha: string): Batch['items'][number] => ({
    kind: 'pr',
    facts: { ...prItem.facts, headSha },
  });
  const otherPrItem: Batch['items'][number] = {
    kind: 'pr',
    facts: { ...prItem.facts, number: 43, url: 'https://github.com/acme/web/pull/43' },
  };
  const wait = { timeoutMs: 10 * I };

  /** Calls pollPr and records when it settles. */
  function request(runner: AdapterRunner, ref: PrEntityRef = pr, options = wait) {
    const call = { settled: false, result: runner.pollPr?.('github', ref, options) };
    void call.result?.then(() => {
      call.settled = true;
    });
    return call;
  }

  it('applies one PR out of turn and returns its facts', async () => {
    random(0);
    const { core, adapter, runner } = start(() => Promise.resolve(batch()), {
      pollPr: () => Promise.resolve(demandOk({ observedAt: at(0) })),
    });
    await advanceTo(I / 2);
    const prior = core.states.at(-1)?.state;
    expect(prior).toBeDefined();
    const result = await runner.pollPr?.('github', pr, wait);
    expect(result).toEqual({
      ok: true,
      value: { status: 'ok', facts: prItem.facts, observedAt: at(I / 2) },
    });
    expect(adapter.prRequests.map((call) => call.ref)).toEqual([pr]);
    expect(core.observed).toHaveLength(2);
    expect(core.observed[1]?.observation).toEqual({
      batch: demandOk({ observedAt: at(I / 2) }),
      effectiveComplete: false,
      state: prior,
      outcomes: [],
    });
  });

  it.each(['not_found', 'invalid', 'rejected', 'expired'] as const)(
    'preserves live miss counts when a demand read is %s',
    async (mode) => {
      random(0);
      const held = deferred<Batch>();
      const { core, runner } = start(
        () =>
          Promise.resolve(
            batch({
              complete: false,
              entities: [{ ref: pr, status: 'no_access' }],
            }),
          ),
        {
          core: {
            context: () => ({ ...context({ prs: [pr] }), missCounts: [{ ref: pr, count: 3 }] }),
            observe: (_, observation) => {
              if (mode === 'rejected' && observation.batch.items.length > 0)
                throw new Error('Reject facts');
            },
          },
          pollPr: () =>
            mode === 'expired'
              ? held.promise
              : Promise.resolve(
                  mode === 'not_found'
                    ? demandNotFound()
                    : mode === 'invalid'
                      ? demandOk({ source: 'other' })
                      : demandOk(),
                ),
        },
      );
      await flush();
      const pending = runner.pollPr?.('github', pr, { timeoutMs: 100 });
      if (mode === 'expired') {
        await advanceTo(100);
        held.resolve(demandOk());
      }
      const result = await pending;
      expect(result).toMatchObject(
        mode === 'not_found' ? { ok: true, value: { status: 'not_found' } } : { ok: false },
      );
      await advanceTo(I);
      expect(core.observed.at(-1)?.observation.outcomes).toEqual([
        { ref: pr, misses: 3, gone: true },
      ]);
      expect(core.states.at(-1)?.state.gone).toEqual([pr]);
    },
  );

  it('answers not_found without an item', async () => {
    const { runner } = start(() => Promise.resolve(batch()), {
      pollPr: () => Promise.resolve(demandNotFound()),
    });
    await flush();
    await expect(runner.pollPr?.('github', pr, wait)).resolves.toEqual({
      ok: true,
      value: { status: 'not_found', observedAt: at(0) },
    });
  });

  it('waits for the regular poll in flight; the newer head is committed last', async () => {
    const shaA = 'a'.repeat(40);
    const shaB = 'c'.repeat(40);
    const regular = deferred<Batch>();
    const { core, adapter, runner } = start(() => regular.promise, {
      core: { context: () => context({ prs: [pr] }) },
      pollPr: () => Promise.resolve(demandOk({ items: [withHead(shaB)] })),
    });
    await advanceTo(I / 4);
    const call = request(runner);
    await advanceTo(I / 2);
    expect(adapter.prRequests).toHaveLength(0);
    expect(call.settled).toBe(false);
    regular.resolve(prOk({ items: [withHead(shaA)] }));
    const result = await call.result;
    expect(adapter.prRequests).toHaveLength(1);
    expect(
      core.observed.map((observed) => observed.batch.items.map((item) => item.facts)),
    ).toMatchObject([[{ headSha: shaA }], [{ headSha: shaB }]]);
    expect(core.observed[1]?.batch.observedAt).toBe(at(I / 2));
    expect(result).toMatchObject({ ok: true, value: { status: 'ok', observedAt: at(I / 2) } });
  });

  it.each([
    ['the poll in flight when an on-demand call queues', false],
    ['a poll that starts with an on-demand call queued behind it', true],
  ])('cuts short the optional reads of %s', async (_name, behindQueuedPoll) => {
    random(0);
    const signals: AbortSignal[] = [];
    /** Whether each regular poll's optional signal was already aborted when the poll started. */
    const startedAborted: boolean[] = [];
    const first = deferred<Batch>();
    // The regular poll's optional reads run until an on-demand call aborts them.
    const { adapter, runner } = start(
      (ctx) => {
        const optional = ctx.optionalSignal;
        if (optional === undefined) return Promise.reject(new Error('no optional signal'));
        signals.push(optional);
        startedAborted.push(optional.aborted);
        if (optional.aborted) return Promise.resolve(batch());
        return new Promise((resolve) => {
          optional.addEventListener('abort', () => {
            resolve(batch());
          });
        });
      },
      {
        pollPr: () =>
          behindQueuedPoll && adapter.prRequests.length === 1
            ? first.promise
            : Promise.resolve(demandOk()),
      },
    );
    await advanceTo(I / 4);
    expect(signals.map((signal) => signal.aborted)).toEqual([false]);
    const call = request(runner);
    await flush();
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    if (behindQueuedPoll) {
      // The next timer poll queues behind the first call, and a second call behind that poll.
      await advanceTo(I / 4 + I + 1);
      const second = request(runner);
      await flush();
      first.resolve(demandOk());
      await call.result;
      await flush();
      expect(startedAborted).toEqual([false, true]);
      await expect(second.result).resolves.toMatchObject({ ok: true });
      expect(adapter.prRequests).toHaveLength(2);
      return;
    }
    await expect(call.result).resolves.toMatchObject({ ok: true });
    expect(adapter.prRequests).toHaveLength(1);
  });

  it('a timer poll waits for the on-demand call', async () => {
    random(0);
    const onDemand = deferred<Batch>();
    const { runner, starts } = start(() => Promise.resolve(batch()), {
      pollPr: () => onDemand.promise,
    });
    await advanceTo(I / 2);
    const call = request(runner);
    await advanceTo(I);
    expect(starts).toEqual([0]);
    onDemand.resolve(demandOk());
    await call.result;
    await flush();
    expect(starts).toEqual([0, I]);
  });

  it('reports completed demand usage exactly once when timeout discards its queued observation', async () => {
    const ready = deferred<Batch>();
    const { core, adapter, runner } = start(() => Promise.resolve(batch({ complete: false })), {
      pollPr: () => ready.promise,
    });
    await flush();
    core.holdReports();
    const pending = runner.pollPr?.('github', pr, { timeoutMs: 4 * I });
    await flush();
    await advanceTo(3 * I + 1);
    expect(core.reports).toHaveLength(1);
    expect(core.reports[0]?.usage).toBeUndefined();
    ready.resolve(demandOk({ usage: { points: 7 } }));
    await flush();
    expect(adapter.prRequests).toHaveLength(1);
    await advanceTo(4 * I);
    await expect(pending).resolves.toMatchObject({ ok: false, error: { kind: 'timeout' } });
    core.releaseReport();
    await flush();
    expect(core.reports.map((report) => report.usage)).toEqual([undefined, { points: 7 }]);
    core.releaseReport();
    await flush();
    await runner.stop();
    expect(core.observed.every(({ batch }) => batch.items.length === 0)).toBe(true);
    expect(core.reports.flatMap((report) => (report.usage ? [report.usage] : []))).toEqual([
      { points: 7 },
    ]);
  });

  it('leaves schedule, cursor and miss counts alone', async () => {
    random(0);
    const cursor = sourceCursorSchema.parse('cursor-1');
    const { core, adapter, runner, starts } = start(() => Promise.resolve(prNotFound()), {
      core: { context: () => ({ ...context({ prs: [pr] }), cursor }) },
      pollPr: () => Promise.resolve(demandNotFound()),
    });
    await advanceTo(I / 2);
    await runner.pollPr?.('github', pr, wait);
    await advanceTo(2 * I);
    expect(gaps(starts)).toEqual([I, I]);
    expect(adapter.contexts[1]?.cursor).toBe(cursor);
    expect(core.observed.map((observed) => observed.observation.outcomes)).toEqual([
      [{ ref: pr, misses: 1, gone: false }],
      [],
      [{ ref: pr, misses: 2, gone: false }],
      [{ ref: pr, misses: 3, gone: true }],
    ]);
  });

  it("passes pollPr only its ref's feedback cursor and held history from core.context", async () => {
    const mixedCase: PrEntityRef = { ...pr, repo: 'Acme/Web' };
    const otherNumber: PrEntityRef = { ...pr, number: 43 };
    const otherRepo: PrEntityRef = { ...pr, repo: 'acme/api' };
    const cursorOf = (ref: PrEntityRef, id: string) => ({ ref, id, postedAt: at(0) });
    const heldOf = (ref: PrEntityRef, resume: string | null) => ({
      ref,
      resume: resume === null ? null : sourceCursorSchema.parse(resume),
      feedback: [
        { kind: 'comment' as const, id: `IC_${resume ?? 'start'}`, author: null, postedAt: at(0) },
      ],
    });
    const { adapter, runner } = start(() => Promise.resolve(batch()), {
      core: {
        context: () => ({
          ...context({ prs: [pr, otherNumber, otherRepo] }),
          feedbackCursors: [
            cursorOf(otherNumber, 'IC_43'),
            cursorOf(mixedCase, 'IC_42'),
            cursorOf(otherRepo, 'IC_api'),
          ],
          continuations: [
            heldOf(otherRepo, 'p-api'),
            heldOf(mixedCase, 'p-42'),
            heldOf(otherNumber, null),
          ],
        }),
      },
      pollPr: () => Promise.resolve(demandOk()),
    });
    await flush();
    await expect(runner.pollPr?.('github', pr, wait)).resolves.toMatchObject({ ok: true });
    expect(adapter.prRequests).toHaveLength(1);
    const [call] = adapter.prRequests;
    expect(Object.keys(call ?? {}).sort()).toEqual([
      'continuations',
      'feedbackCursors',
      'ref',
      'signal',
    ]);
    expect(call?.ref).toEqual(pr);
    expect(call?.feedbackCursors).toEqual([cursorOf(mixedCase, 'IC_42')]);
    expect(call?.continuations).toEqual([heldOf(mixedCase, 'p-42')]);
  });

  it('passes pollPr no feedback cursor or held history when core.context has none for it', async () => {
    const { adapter, runner } = start(() => Promise.resolve(batch()), {
      pollPr: () => Promise.resolve(demandOk()),
    });
    await flush();
    await runner.pollPr?.('github', pr, wait);
    expect(adapter.prRequests).toHaveLength(1);
    expect(Object.keys(adapter.prRequests[0] ?? {}).sort()).toEqual(['ref', 'signal']);
  });

  it('fails at the context step when core.context rejects and never calls the adapter', async () => {
    let calls = 0;
    const { core, adapter, runner, failures } = start(() => Promise.resolve(batch()), {
      core: {
        context: () => {
          calls += 1;
          return calls === 1 ? context() : Promise.reject(new Error('locked'));
        },
      },
      pollPr: () => Promise.resolve(demandOk()),
    });
    await flush();
    await expect(runner.pollPr?.('github', pr, wait)).resolves.toEqual({
      ok: false,
      error: { kind: 'failed', adapterKind: 'unexpected', message: 'The context step failed' },
    });
    expect(calls).toBe(2);
    expect(adapter.prRequests).toHaveLength(0);
    expect(core.observed).toHaveLength(1);
    expect(failures).toMatchObject([{ step: 'context', kind: 'unexpected' }]);
  });

  describe('timeout', () => {
    it('times out while queued and never calls the adapter', async () => {
      const regular = deferred<Batch>();
      const { core, adapter, runner } = start(() => regular.promise, {
        pollPr: () => Promise.resolve(demandOk()),
      });
      await flush();
      const call = request(runner, pr, { timeoutMs: I });
      await vi.advanceTimersByTimeAsync(I);
      await expect(call.result).resolves.toEqual({
        ok: false,
        error: { kind: 'timeout', message: 'The on-demand poll timed out' },
      });
      regular.resolve(batch());
      await flush();
      expect(adapter.prRequests).toHaveLength(0);
      expect(core.observed).toHaveLength(1);
    });

    it('aborts an adapter call in flight and observes nothing', async () => {
      const { core, adapter, runner, failures } = start(() => Promise.resolve(batch()), {
        pollPr: (_, ctx) => hang({ ...context(), signal: ctx.signal }),
      });
      await flush();
      const call = request(runner, pr, { timeoutMs: I / 2 });
      await vi.advanceTimersByTimeAsync(I / 2);
      await expect(call.result).resolves.toMatchObject({ ok: false, error: { kind: 'timeout' } });
      expect(adapter.prRequests[0]?.signal.aborted).toBe(true);
      await flush();
      expect(core.observed).toHaveLength(1);
      expect(failures).toEqual([]);
    });

    it('times out behind a pending state report and never writes', async () => {
      random(0);
      const onDemand = deferred<Batch>();
      const { core, runner } = start(() => Promise.resolve(batch({ complete: false })), {
        pollPr: () => onDemand.promise,
      });
      await advanceTo(3 * I);
      core.holdReports();
      const call = request(runner, pr, { timeoutMs: I / 2 });
      await flush();
      // The stale deadline report is now ahead of the request on the report chain.
      await advanceTo(3 * I + 1);
      expect(core.reports).toHaveLength(1);
      onDemand.resolve(demandOk());
      await advanceTo(3 * I + I / 2);
      await expect(call.result).resolves.toEqual({
        ok: false,
        error: { kind: 'timeout', message: 'The on-demand poll timed out' },
      });
      core.releaseReport();
      await flush();
      expect(core.observed.filter((observed) => observed.batch.entities.length > 0)).toEqual([]);
    });

    it('returns the real result once core.observe started', async () => {
      const held = deferred<undefined>();
      const { core, runner } = start(() => Promise.resolve(batch()), {
        core: {
          observe: (_, observation) => (observation.effectiveComplete ? undefined : held.promise),
        },
        pollPr: () => Promise.resolve(demandOk()),
      });
      await flush();
      const call = request(runner, pr, { timeoutMs: I });
      await vi.advanceTimersByTimeAsync(I);
      expect(call.settled).toBe(false);
      held.resolve(undefined);
      await expect(call.result).resolves.toMatchObject({ ok: true, value: { status: 'ok' } });
      expect(core.observed).toHaveLength(2);
    });
  });

  it('refuses a blind source without calling the adapter', async () => {
    const { adapter, runner } = start(() => Promise.reject(new AdapterError('auth', 'bad token')), {
      pollPr: () => Promise.resolve(demandOk()),
    });
    await flush();
    await expect(runner.pollPr?.('github', pr, wait)).resolves.toEqual({
      ok: false,
      error: { kind: 'blind', reason: 'auth', message: 'bad token' },
    });
    expect(adapter.prRequests).toHaveLength(0);
  });

  it('answers blind for a GitHub source without a token', async () => {
    const config = configSchema.parse({
      projects: [
        {
          id: 'web',
          tracker: {
            type: 'jira',
            baseUrl: 'https://example.atlassian.net',
            jql: 'project = PROJ',
            doneStatuses: ['Done'],
            readyStatuses: ['Ready for Dev'],
          },
          repos: ['example-org/web'],
          operatorGithubLogin: 'octocat',
        },
      ],
      operator: { slack: 'U0000000000' },
      digest: { tz: 'Europe/Berlin' },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json([])));
    const runner = entry.startAdapters(config, createFakeCore(), { now: () => Date.now() });
    runners.push(runner);
    await flush();
    const ref: PrEntityRef = { kind: 'pr', repo: 'example-org/web', number: 7 };
    await expect(runner.pollPr?.('github:web:example-org/web', ref, wait)).resolves.toEqual({
      ok: false,
      error: { kind: 'blind', reason: 'config', message: 'GitHub credential is missing' },
    });
  });

  it('unknown source', async () => {
    const { runner } = start(() => Promise.resolve(batch()), {
      pollPr: () => Promise.resolve(demandOk()),
    });
    await expect(runner.pollPr?.('github:web:acme/other', pr, wait)).resolves.toMatchObject({
      ok: false,
      error: { kind: 'unknown_source' },
    });
  });

  it('ref outside the source repository', async () => {
    const adapter = createFakeAdapter({
      id: 'github',
      intervalMs: I,
      poll: () => Promise.resolve(batch()),
      pollPr: (ref) =>
        Promise.resolve(
          demandOk({ items: [{ kind: 'pr', facts: { ...prItem.facts, repo: ref.repo } }] }),
        ),
    });
    const runner = startRunner({
      entries: [{ adapter, repo: 'acme/web' }],
      core: createFakeCore(),
      config: defaults,
      now: () => Date.now(),
    });
    runners.push(runner);
    await flush();
    const foreign: PrEntityRef = { kind: 'pr', repo: 'demo/other', number: 42 };
    await expect(runner.pollPr?.('github', foreign, wait)).resolves.toMatchObject({
      ok: false,
      error: { kind: 'unknown_source' },
    });
    expect(adapter.prRequests).toHaveLength(0);
    const upper: PrEntityRef = { kind: 'pr', repo: 'ACME/web', number: 42 };
    const answered = await runner.pollPr?.('github', upper, wait);
    expect(adapter.prRequests).toHaveLength(1);
    expect(answered).toMatchObject({ ok: false, error: { kind: 'failed' } });
  });

  it('unsupported adapter', async () => {
    const { runner } = start(() => Promise.resolve(batch()));
    await flush();
    await expect(runner.pollPr?.('github', pr, wait)).resolves.toEqual({
      ok: false,
      error: { kind: 'unsupported', message: 'The source does not poll one PR on demand' },
    });
  });

  it('returns failed with kind and retryAt', async () => {
    random(0);
    const retryAt = new Date(T0 + 5 * I);
    const { runner, starts, failures } = start(() => Promise.resolve(batch()), {
      pollPr: () => Promise.reject(new AdapterError('throttled', 'slow down', { retryAt })),
    });
    await flush();
    await expect(runner.pollPr?.('github', pr, wait)).resolves.toEqual({
      ok: false,
      error: { kind: 'failed', adapterKind: 'throttled', retryAt: at(5 * I), message: 'slow down' },
    });
    expect(failures).toMatchObject([{ step: 'poll', kind: 'throttled' }]);
    await advanceTo(I);
    expect(starts).toEqual([0, I]);
  });

  it('returns failed unexpected for a plain rejection', async () => {
    const { runner, failures } = start(() => Promise.resolve(batch()), {
      pollPr: () => Promise.reject(new Error('boom')),
    });
    await flush();
    await expect(runner.pollPr?.('github', pr, wait)).resolves.toEqual({
      ok: false,
      error: { kind: 'failed', adapterKind: 'unexpected', message: 'The poll step failed' },
    });
    expect(failures).toMatchObject([{ step: 'poll', kind: 'unexpected' }]);
  });

  describe('retry', () => {
    const transient = () => Promise.reject(new AdapterError('transient', 'HTTP 502'));

    it('tries a transient failure again after 1 s and 2 s and returns the answer', async () => {
      let calls = 0;
      const { core, adapter, runner, failures } = start(() => Promise.resolve(batch()), {
        pollPr: () => {
          calls += 1;
          return calls < 3 ? transient() : Promise.resolve(demandOk());
        },
      });
      await flush();
      const call = request(runner, pr, { timeoutMs: 10_000 });
      await flush();
      expect(adapter.prRequests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(adapter.prRequests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(adapter.prRequests).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(adapter.prRequests).toHaveLength(2);
      expect(call.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(call.result).resolves.toMatchObject({ ok: true, value: { status: 'ok' } });
      expect(adapter.prRequests).toHaveLength(3);
      expect(core.observed.filter((observed) => observed.batch.entities.length > 0)).toHaveLength(
        1,
      );
      expect(failures).toMatchObject([
        { step: 'poll', kind: 'transient' },
        { step: 'poll', kind: 'transient' },
      ]);
    });

    it('returns the third transient failure', async () => {
      const { adapter, runner, failures } = start(() => Promise.resolve(batch()), {
        pollPr: transient,
      });
      await flush();
      const call = request(runner, pr, { timeoutMs: 10_000 });
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(call.result).resolves.toEqual({
        ok: false,
        error: { kind: 'failed', adapterKind: 'transient', message: 'HTTP 502' },
      });
      expect(adapter.prRequests).toHaveLength(3);
      expect(failures).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(adapter.prRequests).toHaveLength(3);
    });

    it('skips a wait that would end past timeoutMs and returns the failure', async () => {
      const { adapter, runner } = start(() => Promise.resolve(batch()), { pollPr: transient });
      await flush();
      const call = request(runner, pr, { timeoutMs: 500 });
      await flush();
      expect(call.settled).toBe(true);
      await expect(call.result).resolves.toMatchObject({
        ok: false,
        error: { kind: 'failed', adapterKind: 'transient' },
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(adapter.prRequests).toHaveLength(1);
    });

    it.each([
      ['throttled', () => new AdapterError('throttled', 'slow down'), 'throttled'],
      ['auth', () => new AdapterError('auth', 'bad token'), 'auth'],
      ['a plain Error', () => new Error('boom'), 'unexpected'],
    ])('does not retry %s', async (_, error, adapterKind) => {
      const { adapter, runner } = start(() => Promise.resolve(batch()), {
        pollPr: () => Promise.reject(error()),
      });
      await flush();
      const call = request(runner, pr, { timeoutMs: 10_000 });
      await flush();
      expect(call.settled).toBe(true);
      await expect(call.result).resolves.toMatchObject({
        ok: false,
        error: { kind: 'failed', adapterKind },
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(adapter.prRequests).toHaveLength(1);
    });

    it('stop during the wait resolves stopped and calls the source no more', async () => {
      const { adapter, runner } = start(() => Promise.resolve(batch()), { pollPr: transient });
      await flush();
      const call = request(runner, pr, { timeoutMs: 10_000 });
      await vi.advanceTimersByTimeAsync(500);
      expect(adapter.prRequests).toHaveLength(1);
      await runner.stop();
      await expect(call.result).resolves.toEqual({
        ok: false,
        error: { kind: 'stopped', message: 'The adapter runner is stopping' },
      });
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(adapter.prRequests).toHaveLength(1);
    });
  });

  it.each([
    ['a cursor', demandOk({ cursor: sourceCursorSchema.parse('cursor-1') })],
    ['a continuation', demandOk({ items: [{ ...prItem, continuation: null }] })],
    ['complete true', prOk()],
    ['a missing entity', batch({ complete: false })],
    [
      'another entity',
      demandNotFound({ entities: [{ ref: { ...pr, number: 43 }, status: 'not_found' }] }),
    ],
    ['another source', demandOk({ source: 'other' })],
    ['an extra PR item beside its own', demandOk({ items: [prItem, otherPrItem] })],
    ['an extra PR item with a not_found entity', demandNotFound({ items: [otherPrItem] })],
  ])('rejects a batch that breaks A9: %s', async (_, invalid) => {
    const { core, runner, failures } = start(() => Promise.resolve(batch()), {
      pollPr: () => Promise.resolve(invalid),
    });
    await flush();
    await expect(runner.pollPr?.('github', pr, wait)).resolves.toMatchObject({
      ok: false,
      error: { kind: 'failed', adapterKind: 'transient' },
    });
    expect(core.observed).toHaveLength(1);
    expect(failures).toMatchObject([{ step: 'batch' }]);
  });

  it('returns failed when observe rejects', async () => {
    const { runner, failures } = start(() => Promise.resolve(batch()), {
      core: {
        observe: (_, observation) =>
          observation.effectiveComplete ? undefined : Promise.reject(new Error('locked')),
      },
      pollPr: () => Promise.resolve(demandOk()),
    });
    await flush();
    await expect(runner.pollPr?.('github', pr, wait)).resolves.toMatchObject({
      ok: false,
      error: { kind: 'failed', adapterKind: 'unexpected' },
    });
    expect(failures).toMatchObject([{ step: 'observe' }]);
  });

  describe('stop', () => {
    it('stop resolves queued and in-flight on-demand requests as stopped', async () => {
      random(0);
      const { adapter, runner, starts } = start(() => Promise.resolve(batch()), {
        pollPr: (_, ctx) => hang({ ...context(), signal: ctx.signal }),
      });
      await advanceTo(I / 2);
      const inFlight = request(runner);
      const queued = request(runner);
      await advanceTo(I);
      expect(starts).toEqual([0]);
      expect(adapter.prRequests).toHaveLength(1);
      await runner.stop();
      expect(adapter.prRequests[0]?.signal.aborted).toBe(true);
      const stopped = {
        ok: false,
        error: { kind: 'stopped', message: 'The adapter runner is stopping' },
      };
      await expect(inFlight.result).resolves.toEqual(stopped);
      await expect(queued.result).resolves.toEqual(stopped);
      await expect(runner.pollPr?.('github', pr, wait)).resolves.toEqual(stopped);
      expect(starts).toEqual([0]);
      expect(adapter.prRequests).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('stop resolves a request queued behind a pending context as stopped at once', async () => {
      const held = deferred<Omit<PollContext, 'signal'>>();
      const { adapter, runner } = start(() => Promise.resolve(batch()), {
        core: { context: () => held.promise },
        pollPr: () => Promise.resolve(demandOk()),
      });
      await flush();
      const call = request(runner, pr, { timeoutMs: I / 2 });
      const stopped = runner.stop();
      await flush();
      expect(call.settled).toBe(true);
      await expect(call.result).resolves.toEqual({
        ok: false,
        error: { kind: 'stopped', message: 'The adapter runner is stopping' },
      });
      expect(vi.getTimerCount()).toBe(0);
      held.resolve(context());
      await stopped;
      expect(adapter.prRequests).toHaveLength(0);
    });
  });

  it('refuses during a regular throttle wait and goes ahead after it', async () => {
    random(0);
    const retryAt = new Date(T0 + 5 * I);
    // The runner clock lags the timers, so the next poll is delivered before retryAt.
    let lag = 0;
    const { adapter, runner, failures } = start(
      (_, n) =>
        n === 0
          ? Promise.reject(new AdapterError('throttled', 'quota spent', { retryAt }))
          : Promise.resolve(batch()),
      { pollPr: () => Promise.resolve(demandOk()), now: () => Date.now() - lag },
    );
    await flush();
    expect(failures).toHaveLength(1);
    await expect(runner.pollPr?.('github', pr, wait)).resolves.toEqual({
      ok: false,
      error: {
        kind: 'failed',
        adapterKind: 'throttled',
        retryAt: at(5 * I),
        message: 'The source is throttled until retryAt',
      },
    });
    expect(adapter.prRequests).toHaveLength(0);
    expect(failures).toHaveLength(1);
    lag = 2 * I;
    await advanceTo(5 * I);
    expect(adapter.contexts).toHaveLength(2);
    await expect(runner.pollPr?.('github', pr, wait)).resolves.toMatchObject({ ok: true });
    expect(adapter.prRequests).toHaveLength(1);
  });

  it('goes ahead below the budget reserve', async () => {
    random(0);
    const { adapter, runner, starts } = start(
      () => Promise.resolve(batch({ budget: { remaining: 10, resetAt: at(10 * I) } })),
      { reserveRemaining: 100, pollPr: () => Promise.resolve(demandOk()) },
    );
    await flush();
    await expect(runner.pollPr?.('github', pr, wait)).resolves.toMatchObject({ ok: true });
    expect(adapter.prRequests).toHaveLength(1);
    await advanceTo(10 * I);
    expect(starts).toEqual([0, 10 * I]);
  });
});

describe('state probes and reported source cost', () => {
  it('accepts closed probe outcomes separately from ordinary entity coverage and miss counters', async () => {
    const { core } = start(
      () =>
        Promise.resolve(batch({ prProbes: [{ ref: pr, status: 'closed' }], usage: { points: 2 } })),
      { core: { context: () => ({ ...context(), prRechecks: [pr] }) } },
    );
    await flush();
    expect(core.observed).toHaveLength(1);
    expect(core.observed[0]?.observation.outcomes).toEqual([]);
    expect(core.observed[0]?.batch.usage).toEqual({ points: 2 });
    expect(core.reports.flatMap((report) => (report.usage ? [report.usage] : []))).toEqual([]);
  });
  it('rejects missing probe outcomes without accepting a successful listing', async () => {
    const { core, failures } = start(() => Promise.resolve(batch()), {
      core: { context: () => ({ ...context(), prRechecks: [pr] }) },
    });
    await flush();
    expect(core.observed).toEqual([]);
    expect(failures[0]?.error).toMatchObject({
      message: 'Invalid batch: does not answer state probes',
    });
  });
  it('reports every rejected attempt cost despite identical state text', async () => {
    random(0);
    const { core, starts } = start(() => {
      const error = new AdapterError('transient', 'Malformed PR');
      error.usage = { points: 4 };
      return Promise.reject(error);
    });
    await flush();
    expect(starts).toHaveLength(1);
    await advanceTo(2 * I);
    expect(starts.length).toBeGreaterThan(1);
    expect(core.reports.filter((report) => report.usage !== undefined)).toHaveLength(starts.length);
    expect(
      core.reports
        .filter((report) => report.usage !== undefined)
        .every((report) => report.usage?.points === 4),
    ).toBe(true);
  });
  it('reports on-demand failure cost and never reports successful demand usage twice', async () => {
    let fails = true;
    const { core, runner } = start(() => Promise.resolve(batch()), {
      pollPr: () => {
        if (fails) {
          const error = new AdapterError('auth', 'Denied');
          error.usage = { points: 5 };
          return Promise.reject(error);
        }
        return Promise.resolve(prOk({ complete: false, usage: { points: 6 } }));
      },
    });
    await flush();
    await expect(runner.pollPr?.('github', pr, { timeoutMs: 10_000 })).resolves.toMatchObject({
      ok: false,
    });
    expect(
      core.reports.filter((report) => report.usage !== undefined).map((report) => report.usage),
    ).toEqual([{ points: 5 }]);
    fails = false;
    await expect(runner.pollPr?.('github', pr, { timeoutMs: 10_000 })).resolves.toMatchObject({
      ok: true,
    });
    expect(core.observed.at(-1)?.batch.usage).toEqual({ points: 6 });
    expect(
      core.reports.filter((report) => report.usage !== undefined).map((report) => report.usage),
    ).toEqual([{ points: 5 }]);
  });
});

describe('reported cost before cancellation', () => {
  const configured = configSchema.parse({
    projects: [
      {
        id: 'web',
        tracker: { type: 'github-issues', repo: 'acme/web' },
        repos: ['acme/web'],
        operatorGithubLogin: 'operator',
      },
    ],
    operator: { slack: 'operator' },
    digest: { tz: 'UTC' },
    github: { reserveRemaining: 0 },
  });
  const wire = (data: object, cost: number) =>
    new Response(
      JSON.stringify({ data: { rateLimit: { cost, remaining: 4000, resetAt: at(I) }, ...data } }),
    );
  const discovery = (cost: number) =>
    wire(
      {
        repository: {
          pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          mergedBaseline: { nodes: [] },
        },
      },
      cost,
    );
  const held = (_url: unknown, init?: RequestInit): Promise<Response> =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener(
        'abort',
        () => {
          const reason: unknown = init.signal?.reason;
          reject(reason instanceof Error ? reason : new Error('Request aborted'));
        },
        { once: true },
      );
    });
  function source(fetcher: typeof fetch) {
    const entry = githubSources(configured, {
      token: 'synthetic',
      now: () => Date.now(),
      fetch: fetcher,
    })[0];
    if (entry === undefined) throw new Error('Missing source');
    return entry;
  }
  it('preserves cancellation cost queued while a state-only report is held, exactly once', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(discovery(7))
      .mockImplementation(held);
    const entry = source(fetcher);
    const read = entry.adapter.poll.bind(entry.adapter);
    let pollSignal: AbortSignal | undefined;
    let rejected: unknown;
    const adapter = {
      ...entry.adapter,
      intervalMs: 1,
      poll(ctx: PollContext) {
        pollSignal = ctx.signal;
        return read(ctx).catch((error: unknown) => {
          rejected = error;
          throw error;
        });
      },
    };
    const core = createFakeCore({ context: () => context({ prs: [pr] }) });
    core.holdReports();
    const runner = startRunner({
      entries: [{ ...entry, adapter }],
      core,
      config: { ...configured, thresholds: { ...configured.thresholds, staleMultiplier: 1 } },
      now: () => Date.now(),
    });
    runners.push(runner);
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(2);
    // The hard stale deadline reports state while the second GraphQL request is still held.
    await vi.advanceTimersByTimeAsync(4);
    expect(core.reports).toHaveLength(1);
    expect(core.reports[0]?.usage).toBeUndefined();
    const stopped = runner.stop();
    core.releaseReport();
    await flush();
    expect(core.reports.map((report) => report.usage)).toEqual([undefined, { points: 7 }]);
    core.releaseReport();
    await stopped;
    expect(core.observed).toEqual([]);
    expect(core.maxReportsInFlight).toBe(1);
    expect(pollSignal?.aborted).toBe(true);
    expect(rejected).toBeInstanceOf(Error);
    expect(rejected).toBe(pollSignal?.reason);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await runner.stop();
    expect(core.reports.flatMap((report) => (report.usage ? [report.usage] : []))).toEqual([
      { points: 7 },
    ]);
  });
  it('persists already reported cost before stopping a regular poll, with no full batch', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(discovery(7))
      .mockImplementation(held);
    const entry = source(fetcher);
    const core = createFakeCore({ context: () => context({ prs: [pr] }) });
    const runner = startRunner({
      entries: [entry],
      core,
      config: configured,
      now: () => Date.now(),
    });
    runners.push(runner);
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(2);
    await runner.stop();
    expect(core.observed).toEqual([]);
    expect(core.reports.flatMap((report) => (report.usage ? [report.usage] : []))).toEqual([
      { points: 7 },
    ]);
  });
  it('persists reported detail cost before a demand timeout without inventing a cost for the hung page', async () => {
    const connection = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(discovery(0))
      .mockResolvedValueOnce(
        wire(
          {
            pr0: {
              pullRequest: {
                reviews: connection,
                reviewThreads: connection,
                reviewRequests: connection,
                statusCheckRollup: null,
                comments: { nodes: [], pageInfo: { hasPreviousPage: true, startCursor: 'older' } },
              },
            },
          },
          5,
        ),
      )
      .mockImplementation(held);
    const entry = source(fetcher);
    const core = createFakeCore();
    const runner = startRunner({
      entries: [entry],
      core,
      config: configured,
      now: () => Date.now(),
    });
    runners.push(runner);
    await flush();
    const pending = runner.pollPr?.(entry.adapter.id, pr, { timeoutMs: 100 });
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(100);
    await expect(pending).resolves.toMatchObject({ ok: false, error: { kind: 'timeout' } });
    expect(core.observed).toHaveLength(1);
    expect(core.reports.flatMap((report) => (report.usage ? [report.usage] : []))).toEqual([
      { points: 5 },
    ]);
    await runner.stop();
    expect(core.reports.flatMap((report) => (report.usage ? [report.usage] : []))).toEqual([
      { points: 5 },
    ]);
  });
});

describe('on-demand newest comment', () => {
  const wait = { timeoutMs: 10 * I };
  const value: TicketCommentValue = {
    status: 'ok',
    ticketStatus: 'open',
    gate: commentGateSchema.parse('gate-1'),
    newest: {
      id: '7',
      author: 'reporter',
      at: at(0),
      url: 'https://github.com/acme/web/issues/1#issuecomment-7',
      excerpt: 'Ready?',
    },
  };

  /** A read that only ends when its signal aborts. */
  const hangRead: FakeAdapterRead = (_, ctx) =>
    new Promise((_resolve, reject) => {
      ctx.signal.addEventListener('abort', () => {
        reject(new Error('aborted'));
      });
    });

  /** One source on the runner whose adapter answers `newestComment` with `read`, when given. */
  function startReader(
    poll: (ctx: PollContext, n: number) => Promise<Batch>,
    read?: FakeAdapterRead,
    options: { reserveRemaining?: number } = {},
  ) {
    const core = createFakeCore();
    const failures: PollFailure[] = [];
    let polls = 0;
    const adapter = createFakeAdapter({
      id: 'github',
      intervalMs: I,
      poll: (ctx) => poll(ctx, polls++),
      ...(read === undefined ? {} : { newestComment: read }),
    });
    const runner = startRunner({
      entries: [{ adapter, reserveRemaining: options.reserveRemaining }],
      core,
      config: defaults,
      now: () => Date.now(),
      onFailure: (failure) => failures.push(failure),
    });
    runners.push(runner);
    return { core, adapter, runner, failures };
  }

  it('reads one ticket out of turn and returns the parsed value', async () => {
    const { adapter, runner } = startReader(
      () => Promise.resolve(batch()),
      () => Promise.resolve(value),
    );
    await flush();
    await expect(runner.newestComment?.('github', ticket, wait)).resolves.toEqual(ok(value));
    expect(adapter.commentRequests.map((call) => call.ref)).toEqual([ticket]);
  });

  it('never commits a newest-comment read', async () => {
    const { core, adapter, runner } = startReader(
      () => Promise.resolve(batch()),
      () => Promise.resolve(value),
    );
    await flush();
    const observed = core.observed.length;
    const states = core.states.length;
    await runner.newestComment?.('github', ticket, wait);
    expect(core.observed).toHaveLength(observed);
    expect(core.states).toHaveLength(states);
    expect(adapter.contexts).toHaveLength(1);
  });

  it('waits for the regular poll in flight', async () => {
    const held = deferred<Batch>();
    const { adapter, runner } = startReader(
      () => held.promise,
      () => Promise.resolve(value),
    );
    await flush();
    const call = runner.newestComment?.('github', ticket, wait);
    await flush();
    expect(adapter.commentRequests).toHaveLength(0);
    expect(adapter.contexts[0]?.optionalSignal?.aborted).toBe(true);
    held.resolve(batch());
    await expect(call).resolves.toEqual(ok(value));
    expect(adapter.commentRequests).toHaveLength(1);
  });

  it('refuses a newest-comment read below the reserve', async () => {
    const { adapter, runner } = startReader(
      () => Promise.resolve(batch({ budget: { remaining: 10, resetAt: at(10 * I) } })),
      () => Promise.resolve(value),
      { reserveRemaining: 100 },
    );
    await flush();
    await expect(runner.newestComment?.('github', ticket, wait)).resolves.toEqual({
      ok: false,
      error: {
        kind: 'failed',
        adapterKind: 'throttled',
        retryAt: at(10 * I),
        message: 'The source budget is under its reserve until retryAt',
      },
    });
    expect(adapter.commentRequests).toHaveLength(0);
  });

  it.each([
    ['no budget reported', undefined],
    ['a reserve budget whose reset has passed', { remaining: 10, resetAt: at(0) }],
  ])('reads with %s', async (_name, budget) => {
    const { adapter, runner } = startReader(
      () => Promise.resolve(batch(budget === undefined ? {} : { budget })),
      () => Promise.resolve(value),
      { reserveRemaining: 100 },
    );
    await flush();
    await expect(runner.newestComment?.('github', ticket, wait)).resolves.toEqual(ok(value));
    expect(adapter.commentRequests).toHaveLength(1);
  });

  it('refuses during a regular throttle wait', async () => {
    const retryAt = new Date(T0 + 5 * I);
    const { adapter, runner } = startReader(
      () => Promise.reject(new AdapterError('throttled', 'quota spent', { retryAt })),
      () => Promise.resolve(value),
    );
    await flush();
    await expect(runner.newestComment?.('github', ticket, wait)).resolves.toEqual({
      ok: false,
      error: {
        kind: 'failed',
        adapterKind: 'throttled',
        retryAt: at(5 * I),
        message: 'The source is throttled until retryAt',
      },
    });
    expect(adapter.commentRequests).toHaveLength(0);
  });

  it('answers blind', async () => {
    const { adapter, runner } = startReader(
      () => Promise.reject(new AdapterError('auth', 'bad token')),
      () => Promise.resolve(value),
    );
    await flush();
    await expect(runner.newestComment?.('github', ticket, wait)).resolves.toEqual({
      ok: false,
      error: { kind: 'blind', reason: 'auth', message: 'bad token' },
    });
    expect(adapter.commentRequests).toHaveLength(0);
  });

  it('answers unsupported without newestComment', async () => {
    const { runner } = startReader(() => Promise.resolve(batch()));
    await flush();
    await expect(runner.newestComment?.('github', ticket, wait)).resolves.toMatchObject({
      ok: false,
      error: { kind: 'unsupported' },
    });
  });

  it('answers unknown_source', async () => {
    const { runner } = startReader(
      () => Promise.resolve(batch()),
      () => Promise.resolve(value),
    );
    await expect(runner.newestComment?.('jira:web', ticket, wait)).resolves.toMatchObject({
      ok: false,
      error: { kind: 'unknown_source' },
    });
  });

  it('a 403 comment read leaves the source sighted', async () => {
    const { core, adapter, runner, failures } = startReader(
      () => Promise.resolve(batch()),
      () => Promise.reject(new AdapterError('auth', 'HTTP 403')),
    );
    await flush();
    const states = core.states.length;
    await expect(runner.newestComment?.('github', ticket, wait)).resolves.toEqual({
      ok: false,
      error: { kind: 'failed', adapterKind: 'auth', message: 'HTTP 403' },
    });
    expect(failures.map((failure) => [failure.step, failure.kind])).toEqual([['poll', 'auth']]);
    expect(core.states).toHaveLength(states);
    // The next read still reaches the source: the failure made nothing blind.
    await expect(runner.newestComment?.('github', ticket, wait)).resolves.toMatchObject({
      error: { kind: 'failed', adapterKind: 'auth' },
    });
    expect(adapter.commentRequests).toHaveLength(2);
    await advanceTo(I);
    expect(core.states.at(-1)?.state.blind).toBeUndefined();
  });

  it('gives a transient failure one attempt', async () => {
    const { adapter, runner } = startReader(
      () => Promise.resolve(batch()),
      () => Promise.reject(new AdapterError('transient', 'HTTP 502')),
    );
    await flush();
    await expect(runner.newestComment?.('github', ticket, wait)).resolves.toEqual({
      ok: false,
      error: { kind: 'failed', adapterKind: 'transient', message: 'HTTP 502' },
    });
    await advanceTo(I / 2);
    expect(adapter.commentRequests).toHaveLength(1);
  });

  it('answers a throttled read with its retry time', async () => {
    const retryAt = new Date(T0 + 3 * I);
    const { runner } = startReader(
      () => Promise.resolve(batch()),
      () => Promise.reject(new AdapterError('throttled', 'HTTP 429', { retryAt })),
    );
    await flush();
    await expect(runner.newestComment?.('github', ticket, wait)).resolves.toEqual({
      ok: false,
      error: { kind: 'failed', adapterKind: 'throttled', retryAt: at(3 * I), message: 'HTTP 429' },
    });
  });

  it('fails an invalid value as transient', async () => {
    const { runner, failures } = startReader(
      () => Promise.resolve(batch()),
      () => Promise.resolve({ ...value, gate: commentGateSchema.parse('g'), ticketStatus: '' }),
    );
    await flush();
    await expect(runner.newestComment?.('github', ticket, wait)).resolves.toEqual({
      ok: false,
      error: { kind: 'failed', adapterKind: 'transient', message: 'Invalid newest-comment value' },
    });
    expect(failures.at(-1)?.step).toBe('batch');
  });

  it('times out and aborts the read', async () => {
    const { adapter, runner } = startReader(() => Promise.resolve(batch()), hangRead);
    await flush();
    const call = runner.newestComment?.('github', ticket, { timeoutMs: 10_000 });
    await advanceTo(10_000);
    await expect(call).resolves.toEqual({
      ok: false,
      error: { kind: 'timeout', message: 'The on-demand comment read timed out' },
    });
    expect(adapter.commentRequests[0]?.signal.aborted).toBe(true);
  });

  it('stop resolves queued and in-flight reads as stopped', async () => {
    const { adapter, runner } = startReader(() => Promise.resolve(batch()), hangRead);
    await flush();
    const inFlight = runner.newestComment?.('github', ticket, wait);
    const queued = runner.newestComment?.('github', ticket, wait);
    await flush();
    await runner.stop();
    const stopped = err({ kind: 'stopped', message: 'The adapter runner is stopping' });
    await expect(inFlight).resolves.toEqual(stopped);
    await expect(queued).resolves.toEqual(stopped);
    await expect(runner.newestComment?.('github', ticket, wait)).resolves.toEqual(stopped);
    expect(adapter.commentRequests).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('startAdapters reads a GitHub issue through the tracker source', async () => {
    const config = configSchema.parse({
      projects: [
        {
          id: 'board',
          tracker: { type: 'github-issues', repo: 'acme/board' },
          repos: ['acme/web'],
          operatorGithubLogin: 'octocat',
        },
      ],
      operator: { slack: 'U0000000000' },
      digest: { tz: 'UTC' },
    });
    const issue = {
      node_id: 'issue-node-3',
      number: 3,
      title: 'Issue 3',
      state: 'open',
      labels: [],
      html_url: 'https://github.com/acme/board/issues/3',
      updated_at: '2025-12-31T11:00:00Z',
      comments: 0,
    };
    const fetch = vi.fn<typeof globalThis.fetch>((input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === '/repos/acme/board/issues/3')
        return Promise.resolve(Response.json(issue));
      if (url.pathname.endsWith('/sessions/transitions'))
        return Promise.resolve(
          Response.json({ entries: [], nextCursor: 'synthetic-empty', hasMore: false }),
        );
      if (url.pathname === '/repos/acme/board/issues' || url.pathname.endsWith('/sessions'))
        return Promise.resolve(Response.json([]));
      return Promise.resolve(new Response('', { status: 404 }));
    });
    const runner = entry.startAdapters(config, createFakeCore(), {
      secrets: { GITHUB_TOKEN: 'synthetic' },
      fetch,
      now: () => Date.now(),
    });
    runners.push(runner);
    await flush();
    const ref: TicketEntityRef = {
      kind: 'ticket',
      trackerId: 'github-issues:board:acme/board',
      id: 'issue-node-3',
      key: 'acme/board#3',
    };
    await expect(
      runner.newestComment?.('github-issues:board:acme/board', ref, wait),
    ).resolves.toEqual(
      ok({
        status: 'ok',
        ticketStatus: 'open',
        gate: '2025-12-31T11:00:00.000Z|0',
        newest: null,
      }),
    );
  });
});
