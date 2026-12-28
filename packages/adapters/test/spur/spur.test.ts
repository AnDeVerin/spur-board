import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AdapterError,
  batchSchema,
  sourceCursorSchema,
  type PollContext,
} from '@spur-board/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startRunner, type AdapterRunner, type PollFailure } from '../../src/runner/runner.ts';
import {
  createSpurAdapter as createRealSpurAdapter,
  type SpurNotice,
} from '../../src/spur/spur.ts';
import { createFakeCore } from '../../src/testing.ts';

// Legacy snapshot cases use an explicitly synthetic empty transition feed.
const createSpurAdapter: typeof createRealSpurAdapter = (options) =>
  createRealSpurAdapter({
    ...options,
    fetch: (input, init) =>
      requestUrl(input).pathname === '/sessions/transitions'
        ? Promise.resolve(response({ entries: [], nextCursor: 'synthetic-empty', hasMore: false }))
        : (options.fetch ?? fetch)(input, init),
  });

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const defaults = {
  sources: { authRetryMs: 900_000, goneAfterPolls: 3 },
  thresholds: { staleMultiplier: 3, blockOpenMs: 86_400_000, holdReminderMs: 86_400_000 },
};
const wire = {
  id: 'demo-worker-1',
  project: 'demo',
  branch: 'work-1',
  status: 'running',
  state: 'waiting',
  lastActivityAt: '2025-12-31T23:59:00.000Z',
  slots: {
    links: [
      { label: 'pr', url: 'https://github.com/demo/app/pull/42' },
      { label: 'board-worker', url: 'https://github.com/demo/app/issues/1' },
    ],
  },
};
const at = (ms: number) => new Date(T0 + ms).toISOString();
const response = (body: unknown, status = 200, instanceId?: string) =>
  Response.json(body, {
    status,
    headers: instanceId ? { 'x-spur-lifecycle-instance-id': instanceId } : {},
  });
function requestUrl(input: RequestInfo | URL): URL {
  if (input instanceof URL) return input;
  return new URL(input instanceof Request ? input.url : input);
}
const context = (ids: string[] = []): PollContext => ({
  observe: {
    prs: [],
    tickets: [],
    sessions: ids.map((id) => ({ kind: 'session', id })),
  },
  signal: new AbortController().signal,
});
const adapterOptions = {
  baseUrl: 'http://127.0.0.1:4310',
  intervalMs: 15_000,
  flipSmoothingMs: 30_000,
  now: () => Date.now(),
};
const runners: AdapterRunner[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.stop()));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Spur adapter', () => {
  it('carries its session source id in the adapter id and every batch', async () => {
    const fetcher = vi.fn(() => Promise.resolve(response([wire])));
    const adapter = createSpurAdapter({ ...adapterOptions, id: 'spur-b', fetch: fetcher });
    const batch = await adapter.poll(context());

    expect(adapter.id).toBe('spur-b');
    expect(batch.source).toBe('spur-b');
    expect(createSpurAdapter(adapterOptions).id).toBe('spur');
  });

  it('sends the given headers on every request', async () => {
    const calls: { path: string; init: RequestInit | undefined }[] = [];
    const fetcher = (input: RequestInfo | URL, init?: RequestInit) => {
      const path = requestUrl(input).pathname;
      calls.push({ path, init });
      if (path === '/sessions/transitions')
        return Promise.resolve(response({ entries: [], nextCursor: 'c', hasMore: false }));
      if (path === '/sessions') return Promise.resolve(response([]));
      return Promise.resolve(response({ error: 'Session not found' }, 404));
    };
    const headers = { Authorization: `Bearer ${'t'.repeat(32)}` };
    const withHeaders = createRealSpurAdapter({
      ...adapterOptions,
      id: 'sessions:provider',
      fetch: fetcher,
      headers,
      redirectScope: { base: new URL('http://127.0.0.1:4310/'), refused: [] },
    });
    await withHeaders.poll(context(['gone-1']));
    expect(calls.map(({ path }) => path)).toEqual([
      '/sessions/transitions',
      '/sessions',
      '/sessions/gone-1',
    ]);
    for (const { init } of calls) {
      expect(init?.headers).toEqual(headers);
      expect(init?.redirect).toBe('manual');
    }
    calls.length = 0;
    await createRealSpurAdapter({ ...adapterOptions, fetch: fetcher }).poll(context(['gone-1']));
    expect(calls).toHaveLength(3);
    for (const { init } of calls) {
      expect(init?.headers).toBeUndefined();
      expect(init?.redirect).toBeUndefined();
    }
  });

  it('follows a poll redirect outside the base for a source with no redirect scope', async () => {
    vi.useRealTimers();
    const paths: string[] = [];
    const server = createServer((req, res) => {
      paths.push((req.url ?? '').split('?')[0] ?? '');
      if (paths.at(-1) === '/api/sessions') {
        res.writeHead(307, { Location: '/legacy/sessions' }).end();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(
        paths.at(-1) === '/legacy/sessions'
          ? '[]'
          : JSON.stringify({ entries: [], nextCursor: 'c', hasMore: false }),
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      const adapter = createRealSpurAdapter({
        ...adapterOptions,
        id: 'sessions:provider',
        baseUrl: `http://127.0.0.1:${String(port)}/api`,
      });
      const batch = await adapter.poll(context());
      expect(batch.complete).toBe(true);
      expect(paths).toEqual(['/api/sessions/transitions', '/api/sessions', '/legacy/sessions']);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('normalizes live sessions and strips unrelated wire fields', async () => {
    const requested: URL[] = [];
    const fetcher = vi.fn((input: RequestInfo | URL) => {
      requested.push(requestUrl(input));
      return Promise.resolve(
        response([{ ...wire, unrelated: 'ignored', slots: { ...wire.slots, title: 'ignored' } }]),
      );
    });
    const adapter = createSpurAdapter({ ...adapterOptions, fetch: fetcher });
    const batch = await adapter.poll(context([wire.id]));

    expect(batchSchema.parse(batch)).toEqual(batch);
    expect(batch).toEqual({
      source: 'spur',
      cursor: 'synthetic-empty',
      sessionTransitions: [],
      observedAt: at(0),
      complete: true,
      items: [
        {
          kind: 'session',
          facts: {
            id: wire.id,
            spurProject: 'demo',
            branch: 'work-1',
            pr: { repo: 'demo/app', number: 42 },
            links: {
              pr: 'https://github.com/demo/app/pull/42',
              'board-worker': 'https://github.com/demo/app/issues/1',
            },
            lifecycle: 'running',
            health: 'waiting',
            healthSince: at(0),
            lastActivityAt: wire.lastActivityAt,
            endedAt: null,
            endReason: null,
          },
        },
      ],
      entities: [{ ref: { kind: 'session', id: wire.id }, status: 'ok' }],
    });
    expect(requested[0]?.href).toBe('http://127.0.0.1:4310/sessions');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a stopped session with stale_timeout', 'stopped', 'stale_timeout', 'stale_timeout'],
    ['a running session with manual_pause', 'running', 'manual_pause', undefined],
    ['a stopped session without one', 'stopped', undefined, undefined],
    ['a stopped session with null', 'stopped', null, undefined],
  ] as const)(
    'reports stopReason only for a stopped session: %s',
    async (_, status, reason, expected) => {
      const listed = { ...wire, status, ...(reason === undefined ? {} : { stopReason: reason }) };
      const adapter = createSpurAdapter({
        ...adapterOptions,
        fetch: () => Promise.resolve(response([listed])),
      });
      const batch = await adapter.poll(context([wire.id]));

      const item = batch.items[0];
      expect(item?.kind).toBe('session');
      const facts = item?.kind === 'session' ? item.facts : undefined;
      expect(facts?.lifecycle).toBe(status);
      expect(facts?.stopReason).toBe(expected);
      expect(facts !== undefined && 'stopReason' in facts).toBe(expected !== undefined);
    },
  );

  it.each(['inventory', 'detail'] as const)(
    'retains web links and other session facts when %s contains local links',
    async (path) => {
      const id = 'local-links';
      const session = {
        ...wire,
        id,
        slots: {
          links: [
            { label: 'report', url: '/tmp/report.html' },
            { label: 'trace', url: 'file:///tmp/trace.log' },
            {
              label: 'pr',
              url: path === 'inventory' ? '/tmp/pr.md' : 'file://github.com/demo/app/pull/42',
            },
            { label: 'tracker', url: 'https://example.com/1' },
            { label: 'preview', url: 'http://example.com/2' },
          ],
        },
      };
      const inventory = path === 'inventory' ? [wire, session] : [wire];
      const adapter = createSpurAdapter({
        ...adapterOptions,
        fetch: (input) =>
          Promise.resolve(
            response(requestUrl(input).pathname === '/sessions' ? inventory : session),
          ),
      });
      const batch = await adapter.poll(context([id]));

      expect(batch.complete).toBe(true);
      expect(batch.items).toMatchObject([
        { kind: 'session', facts: { id: wire.id, pr: { repo: 'demo/app', number: 42 } } },
        { kind: 'session', facts: { id, lifecycle: 'running', health: 'waiting', pr: null } },
      ]);
      expect(batch.items[1]?.facts).toHaveProperty('links', {
        tracker: 'https://example.com/1',
        preview: 'http://example.com/2',
      });
      expect(batch.entities).toEqual([{ ref: { kind: 'session', id }, status: 'ok' }]);
    },
  );

  it('discards local transition links and warns once per session and label across all reads', async () => {
    const links = [
      { label: 'report', url: '/tmp/report.html' },
      { label: 'trace', url: 'file:///tmp/trace.log' },
      { label: 'tracker', url: 'https://example.com/1' },
    ];
    const session = { ...wire, slots: { links } };
    const other = { ...session, id: 'other-session', slots: { links: links.slice(0, 1) } };
    const transition = {
      cursor: 'history',
      sessionId: session.id,
      project: session.project,
      kind: 'state',
      from: 'working',
      to: 'waiting',
      at: at(0),
      links,
    };
    const warn = vi.fn<(message: string) => void>();
    let listed = true;
    const adapter = createRealSpurAdapter({
      ...adapterOptions,
      warn,
      fetch: (input) => {
        switch (requestUrl(input).pathname) {
          case '/sessions/transitions':
            return Promise.resolve(
              response({
                entries: listed ? [transition] : [],
                nextCursor: 'history',
                hasMore: false,
              }),
            );
          case '/sessions':
            return Promise.resolve(response(listed ? [session, other] : [other]));
          default:
            return Promise.resolve(response(session));
        }
      },
    });

    const first = await adapter.poll(context([session.id]));
    expect(first.sessionTransitions).toMatchObject([
      { session: session.id, dimension: 'health', to: 'waiting' },
    ]);
    expect(first.sessionTransitions?.[0]?.links).toEqual({ tracker: 'https://example.com/1' });
    listed = false;
    await adapter.poll(context([session.id]));

    expect(warn).toHaveBeenCalledTimes(3);
    const [report, trace, otherReport] = warn.mock.calls.flat();
    expect(report).toContain(session.id);
    expect(report).toContain('report');
    expect(trace).toContain(session.id);
    expect(trace).toContain('trace');
    expect(otherReport).toContain(other.id);
    expect(otherReport).toContain('report');
    expect(warn.mock.calls.flat().join('\n')).not.toContain('/tmp/');
  });

  it('stamps observation and health times from the injected now', async () => {
    const adapter = createSpurAdapter({
      ...adapterOptions,
      now: () => T0 + 5_000,
      fetch: () => Promise.resolve(response([wire])),
    });
    const batch = await adapter.poll(context());

    expect(batch.observedAt).toBe(at(5_000));
    expect(batch.items[0]?.facts).toMatchObject({ healthSince: at(5_000) });
  });

  it('retains an unknown health value and reports each new value once', async () => {
    const notices: SpurNotice[] = [];
    const states = ['future_state', 'future_state', 'another_state', 'another_state'];
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: () => Promise.resolve(response([{ ...wire, state: states.shift() }])),
      onNotice: (notice) => {
        notices.push(notice);
      },
    });
    const first = await adapter.poll(context());
    await adapter.poll(context());
    await adapter.poll(context());
    await adapter.poll(context());

    expect(first.items[0]?.kind === 'session' && first.items[0].facts.health).toBe('future_state');
    expect(notices).toEqual([
      { kind: 'unknown_state', value: 'future_state' },
      { kind: 'unknown_state', value: 'another_state' },
    ]);
  });

  it('waits for an unknown-value notice before returning the batch', async () => {
    let release: () => void = () => undefined;
    let settled = false;
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: () => Promise.resolve(response([{ ...wire, state: 'future_state' }])),
      onNotice: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });
    const poll = adapter.poll(context()).then((batch) => {
      settled = true;
      return batch;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    release();
    await expect(poll).resolves.toMatchObject({ source: 'spur', complete: true });
  });

  it('retries a notice whose durable callback rejected', async () => {
    let calls = 0;
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: () => Promise.resolve(response([{ ...wire, state: 'future_state' }])),
      onNotice: () => {
        calls += 1;
        if (calls === 1) return Promise.reject(new Error('store unavailable'));
        return undefined;
      },
    });
    await expect(adapter.poll(context())).rejects.toThrow('store unavailable');
    await expect(adapter.poll(context())).resolves.toMatchObject({ source: 'spur' });
    expect(calls).toBe(2);
  });

  it('reports an unknown health value immediately after a known error', async () => {
    let state = 'error';
    const notices: SpurNotice[] = [];
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: () => Promise.resolve(response([{ ...wire, state }])),
      onNotice: (notice) => {
        notices.push(notice);
      },
    });
    await adapter.poll(context());
    vi.setSystemTime(T0 + 1);
    state = 'future_state';
    const batch = await adapter.poll(context());
    const item = batch.items[0];

    expect(item?.kind === 'session' && item.facts.health).toBe('future_state');
    expect(item?.kind === 'session' && item.facts.healthSince).toBe(at(1));
    expect(notices).toEqual([{ kind: 'unknown_state', value: 'future_state' }]);
  });

  it.each(['id', 'project', 'status', 'state'])(
    'fails the poll when required %s is missing',
    async (field) => {
      const malformed = Object.fromEntries(Object.entries(wire).filter(([key]) => key !== field));
      const adapter = createSpurAdapter({
        ...adapterOptions,
        fetch: () => Promise.resolve(response([malformed])),
      });
      await expect(adapter.poll(context())).rejects.toMatchObject({
        kind: 'transient',
        message: `Invalid Spur response at 0.${field}`,
      });
    },
  );

  it('reads board rings from the Spur queue', async () => {
    const queued = {
      ...wire,
      queuedMessages: {
        messages: [
          'reply to the operator on block B2 (N7-2)',
          'please also check the logs',
          'see (N3-1) for details',
          'check board inbox (N3-1)',
          'check board inbox (N3-1)',
        ],
        awaitingPrompt: false,
        pipelineMessages: ['pipeline step (N9-1)'],
      },
    };
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: () => Promise.resolve(response([queued])),
    });
    const batch = await adapter.poll(context());

    expect(batchSchema.parse(batch)).toEqual(batch);
    const item = batch.items[0];
    expect(item?.kind === 'session' && item.facts.queuedRings).toEqual([
      { notification: 3, ring: 1 },
      { notification: 7, ring: 2 },
    ]);
    const text = JSON.stringify(batch);
    for (const raw of ['check board inbox', 'reply to the operator', 'logs', 'pipeline', 'see ']) {
      expect(text).not.toContain(raw);
    }
  });

  it.each([
    ['an absent queue', undefined],
    ['an empty queue', { messages: [], awaitingPrompt: false }],
    [
      'a queue without rings',
      { messages: ['hello', '(N1-1) not at the end'], awaitingPrompt: true },
    ],
  ])('omits queuedRings for %s', async (_name, queuedMessages) => {
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: () => Promise.resolve(response([{ ...wire, queuedMessages }])),
    });
    const batch = await adapter.poll(context());
    const item = batch.items[0];
    expect(item?.kind === 'session' && 'queuedRings' in item.facts).toBe(false);
  });

  it('fails the poll on a malformed queue', async () => {
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: () =>
        Promise.resolve(response([{ ...wire, queuedMessages: { messages: 'check (N1-1)' } }])),
    });
    await expect(adapter.poll(context())).rejects.toMatchObject({
      kind: 'transient',
      message: 'Invalid Spur response at 0.queuedMessages.messages',
    });
  });

  it('passes extra fields on a session, its slots and its links', async () => {
    const extra = {
      ...wire,
      extra: { nested: true },
      slots: {
        ...wire.slots,
        other: [1],
        links: wire.slots.links.map((link) => ({ ...link, kind: 'x' })),
      },
    };
    const poll = (body: unknown) =>
      createSpurAdapter({
        ...adapterOptions,
        fetch: () => Promise.resolve(response([body])),
      }).poll(context());
    const [plain, extended] = [await poll(wire), await poll(extra)];
    expect(extended.items).toEqual(plain.items);
    expect(plain.items).toHaveLength(1);
  });

  it('resolves ended linked sessions and a vanished session without polling completed lists', async () => {
    const ids = ['done-1', 'killed-1', 'gone-1'];
    const fetcher = vi.fn((input: RequestInfo | URL) => {
      const path = requestUrl(input).pathname;
      if (path === '/sessions') return Promise.resolve(response([]));
      if (path === '/sessions/done-1')
        return Promise.resolve(response({ ...wire, id: 'done-1', status: 'completed' }));
      if (path === '/sessions/killed-1')
        return Promise.resolve(response({ ...wire, id: 'killed-1', status: 'killed' }));
      return Promise.resolve(response({ error: 'missing' }, 404));
    });
    const adapter = createSpurAdapter({ ...adapterOptions, fetch: fetcher });
    const batch = await adapter.poll(context(ids));

    expect(batchSchema.parse(batch)).toEqual(batch);
    expect(batch.complete).toBe(true);
    expect(batch.entities).toEqual([
      { ref: { kind: 'session', id: ids[0] }, status: 'ok' },
      { ref: { kind: 'session', id: ids[1] }, status: 'ok' },
      { ref: { kind: 'session', id: ids[2] }, status: 'not_found' },
    ]);
    expect(
      batch.items.map(
        (item) => item.kind === 'session' && [item.facts.endReason, item.facts.endedAt],
      ),
    ).toEqual([
      ['complete', at(0)],
      ['kill', at(0)],
    ]);
    expect(fetcher.mock.calls.map(([input]) => requestUrl(input).pathname)).toEqual([
      '/sessions',
      '/sessions/done-1',
      '/sessions/killed-1',
      '/sessions/gone-1',
    ]);
  });

  it('keeps a missing linked session live when its detail has a non-ended lifecycle', async () => {
    let status = 'running';
    const notices: SpurNotice[] = [];
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: (input) =>
        Promise.resolve(
          requestUrl(input).pathname === '/sessions'
            ? response([])
            : response({ ...wire, id: 'late-1', status }),
        ),
      onNotice: (notice) => {
        notices.push(notice);
      },
    });
    const first = await adapter.poll(context(['late-1']));
    expect(batchSchema.parse(first)).toEqual(first);
    expect(first.complete).toBe(true);
    expect(first.entities).toEqual([{ ref: { kind: 'session', id: 'late-1' }, status: 'ok' }]);
    expect(first.items[0]?.kind === 'session' && first.items[0].facts.endReason).toBeNull();
    expect(notices).toEqual([]);

    status = 'budget_limited';
    const unknown = await adapter.poll(context(['late-1']));
    await adapter.poll(context(['late-1']));
    expect(batchSchema.parse(unknown)).toEqual(unknown);
    expect(unknown.items[0]?.kind === 'session' && unknown.items[0].facts.lifecycle).toBe(
      'budget_limited',
    );
    expect(unknown.items[0]?.kind === 'session' && unknown.items[0].facts.endedAt).toBeNull();
    expect(notices).toEqual([{ kind: 'unknown_status', value: 'budget_limited' }]);
  });

  it('continues smoothing a non-ended detail across polls outside the live list', async () => {
    let listed = true;
    let state = 'waiting';
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: (input) =>
        Promise.resolve(
          requestUrl(input).pathname === '/sessions'
            ? response(listed ? [{ ...wire, state }] : [])
            : response({ ...wire, state }),
        ),
    });
    const health = async () => {
      const batch = await adapter.poll(context([wire.id]));
      const item = batch.items[0];
      if (item?.kind !== 'session') throw new Error('Missing session detail');
      return [item.facts.health, item.facts.healthSince];
    };

    expect(await health()).toEqual(['waiting', at(0)]);
    vi.setSystemTime(T0 + 15_000);
    listed = false;
    state = 'error';
    expect(await health()).toEqual(['waiting', at(0)]);
    vi.setSystemTime(T0 + 30_000);
    expect(await health()).toEqual(['waiting', at(0)]);
    vi.setSystemTime(T0 + 45_000);
    expect(await health()).toEqual(['error', at(15_000)]);
  });

  it('sends a session provider the state each poll read beside its smoothed health, and Spur none', async () => {
    let state = 'waiting';
    const fetcher = (input: RequestInfo | URL) =>
      Promise.resolve(
        requestUrl(input).pathname === '/sessions'
          ? response([{ ...wire, state }])
          : response({ ...wire, id: 'late-1', state }),
      );
    const provider = createSpurAdapter({
      ...adapterOptions,
      id: 'sessions:provider',
      fetch: fetcher,
    });
    const spur = createSpurAdapter({ ...adapterOptions, fetch: fetcher });

    for (const adapter of [provider, spur]) await adapter.poll(context(['late-1']));
    vi.setSystemTime(T0 + 15_000);
    state = 'working';
    const second = await provider.poll(context(['late-1']));
    expect(batchSchema.parse(second)).toEqual(second);
    const read = second.items.map(
      (item) =>
        item.kind === 'session' && [
          item.facts.id,
          item.facts.health,
          item.facts.healthSince,
          item.reportedState,
        ],
    );
    expect(read).toEqual([
      [wire.id, 'waiting', at(0), 'working'],
      ['late-1', 'waiting', at(0), 'working'],
    ]);
    const spurItems = (await spur.poll(context(['late-1']))).items;
    expect(spurItems.map((item) => item.kind === 'session' && item.facts.health)).toEqual([
      'waiting',
      'waiting',
    ]);
    for (const item of spurItems) expect(item).not.toHaveProperty('reportedState');
  });

  it('rejects an unresolved detail instead of publishing absence', async () => {
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: (input) =>
        Promise.resolve(
          requestUrl(input).pathname === '/sessions'
            ? response([])
            : response({ error: 'unavailable' }, 503),
        ),
    });
    await expect(adapter.poll(context(['missing-1']))).rejects.toMatchObject({ kind: 'transient' });
  });

  it('suppresses brief error and promotes a sustained change at 30 seconds', async () => {
    let state = 'waiting';
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: () => Promise.resolve(response([{ ...wire, state }])),
    });
    const health = async () => {
      const batch = await adapter.poll(context());
      const item = batch.items[0];
      if (item?.kind !== 'session') throw new Error('Missing session');
      return [item.facts.health, item.facts.healthSince];
    };
    expect(await health()).toEqual(['waiting', at(0)]);
    vi.setSystemTime(T0 + 1);
    state = 'error';
    expect(await health()).toEqual(['waiting', at(0)]);
    vi.setSystemTime(T0 + 20_000);
    state = 'waiting';
    expect(await health()).toEqual(['waiting', at(0)]);
    vi.setSystemTime(T0 + 30_000);
    state = 'error';
    expect(await health()).toEqual(['waiting', at(0)]);
    vi.setSystemTime(T0 + 59_999);
    expect(await health()).toEqual(['waiting', at(0)]);
    vi.setSystemTime(T0 + 60_000);
    expect(await health()).toEqual(['error', at(30_000)]);
  });

  it('detects a restart and clears a pending health change before smoothing', async () => {
    let state = 'waiting';
    let instance = 'first';
    const notices: SpurNotice[] = [];
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: () => Promise.resolve(response([{ ...wire, state }], 200, instance)),
      onNotice: (notice) => {
        notices.push(notice);
      },
    });
    await adapter.poll(context());
    vi.setSystemTime(T0 + 1);
    state = 'error';
    await adapter.poll(context());
    vi.setSystemTime(T0 + 15_000);
    instance = 'second';
    const restart = await adapter.poll(context());
    expect(restart.items[0]?.kind === 'session' && restart.items[0].facts.health).toBe('waiting');
    vi.setSystemTime(T0 + 30_001);
    const early = await adapter.poll(context());
    expect(early.items[0]?.kind === 'session' && early.items[0].facts.health).toBe('waiting');
    vi.setSystemTime(T0 + 45_000);
    const settled = await adapter.poll(context());
    expect(settled.items[0]?.kind === 'session' && settled.items[0].facts.health).toBe('error');
    expect(settled.items[0]?.kind === 'session' && settled.items[0].facts.healthSince).toBe(
      at(15_000),
    );
    expect(notices).toEqual([
      { kind: 'restart', previousInstanceId: 'first', instanceId: 'second' },
    ]);
  });

  it('forgets health for a session absent from a complete live list', async () => {
    let listed = true;
    let state = 'waiting';
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: () => Promise.resolve(response(listed ? [{ ...wire, state }] : [])),
    });
    await adapter.poll(context());
    vi.setSystemTime(T0 + 15_000);
    listed = false;
    await adapter.poll(context());
    vi.setSystemTime(T0 + 30_000);
    listed = true;
    state = 'error';
    const batch = await adapter.poll(context());

    expect(batch.items[0]?.kind === 'session' && batch.items[0].facts.health).toBe('error');
    expect(batch.items[0]?.kind === 'session' && batch.items[0].facts.healthSince).toBe(at(30_000));
  });

  it('times out a request after five seconds', async () => {
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
        }),
    });
    const poll = adapter.poll(context());
    const assertion = expect(poll).rejects.toMatchObject<Partial<AdapterError>>({
      kind: 'transient',
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;
  });

  it('keeps the five-second timeout active while reading the response body', async () => {
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: (_input, init) => {
        const result = response([]);
        vi.spyOn(result, 'json').mockImplementation(
          () =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                reject(new Error('aborted'));
              });
            }),
        );
        return Promise.resolve(result);
      },
    });
    const assertion = expect(adapter.poll(context())).rejects.toMatchObject({ kind: 'transient' });
    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;
  });

  describe('request timeouts and failure places', () => {
    const emptyPage = () => response({ entries: [], nextCursor: 'c1', hasMore: false });
    const hang = (init: RequestInit | undefined) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new Error('aborted'));
        });
      });
    const after = (ms: number, make: () => Response) =>
      new Promise<Response>((resolve) => {
        setTimeout(() => {
          resolve(make());
        }, ms);
      });
    /** The real adapter: `transitions` answers the transitions route, `sessions` the rest. */
    const routed = (
      transitions: (init: RequestInit | undefined) => Promise<Response>,
      sessions: (url: URL, init: RequestInit | undefined) => Promise<Response> = () =>
        Promise.resolve(response([])),
      warn?: (message: string) => void,
    ) =>
      createRealSpurAdapter({
        ...adapterOptions,
        ...(warn === undefined ? {} : { warn }),
        fetch: (input, init) => {
          const url = requestUrl(input);
          return url.pathname === '/sessions/transitions' ? transitions(init) : sessions(url, init);
        },
      });
    const settledFlag = (promise: Promise<unknown>) => {
      const state = { settled: false };
      promise.then(
        () => (state.settled = true),
        () => (state.settled = true),
      );
      return state;
    };
    const timedOutTransitions = {
      kind: 'transient',
      message: 'Spur request timed out on sessions/transitions page 1 after 15000 ms',
      sourceFailure: {
        code: 'spur_request_timeout',
        message: 'sessions/transitions page 1 timed out after 15 s (timeout 15 s)',
      },
      path: 'sessions/transitions',
      page: 1,
      durationMs: 15_000,
    };

    it('times out a transitions page after 15 seconds while waiting for headers', async () => {
      const poll = routed(hang).poll({
        ...context(),
        cursor: sourceCursorSchema.parse('private-cursor'),
      });
      const state = settledFlag(poll);
      const assertion = expect(poll).rejects.toMatchObject({
        ...timedOutTransitions,
        message: 'Spur request timed out on sessions/transitions page 1 after 15400 ms',
        sourceFailure: {
          code: 'spur_request_timeout',
          message: 'sessions/transitions page 1 timed out after 15400 ms (timeout 15 s)',
        },
        durationMs: 15_400,
      });
      await vi.advanceTimersByTimeAsync(14_999);
      expect(state.settled).toBe(false);
      vi.setSystemTime(Date.now() + 400);
      await vi.advanceTimersByTimeAsync(1);
      await assertion;
      await expect(poll).rejects.not.toHaveProperty('code', expect.anything());
    });

    it('times out a transitions page after 15 seconds while reading the body', async () => {
      const adapter = routed((init) => {
        const result = emptyPage();
        vi.spyOn(result, 'json').mockImplementation(() => hang(init));
        return Promise.resolve(result);
      });
      const poll = adapter.poll(context());
      const state = settledFlag(poll);
      const assertion = expect(poll).rejects.toMatchObject(timedOutTransitions);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await assertion;
    });

    it('names the transitions page of a refused request', async () => {
      const poll = routed(() => Promise.reject(new Error('ECONNREFUSED'))).poll(context());
      await expect(poll).rejects.toMatchObject({
        kind: 'transient',
        message: 'Spur request failed on sessions/transitions page 1 after 0 ms',
        path: 'sessions/transitions',
        page: 1,
        durationMs: 0,
      });
      await expect(poll).rejects.toBeInstanceOf(AdapterError);
      await expect(poll).rejects.not.toHaveProperty('sourceFailure', expect.anything());
    });

    it('names the transitions page of an invalid JSON response', async () => {
      const poll = routed(() => Promise.resolve(new Response('not json'))).poll(context());
      await expect(poll).rejects.toMatchObject({
        kind: 'transient',
        message: 'Invalid Spur response JSON on sessions/transitions page 1 after 0 ms',
        path: 'sessions/transitions',
        page: 1,
      });
      await expect(poll).rejects.not.toHaveProperty('sourceFailure', expect.anything());
    });

    it('times out a session detail read after five seconds without a page', async () => {
      const adapter = routed(
        () => Promise.resolve(emptyPage()),
        (url, init) => (url.pathname === '/sessions' ? Promise.resolve(response([])) : hang(init)),
      );
      const poll = adapter.poll(context(['ghost-1']));
      const assertion = expect(poll).rejects.toMatchObject({
        kind: 'transient',
        message: 'Spur request timed out on sessions/ghost-1 after 5000 ms',
        sourceFailure: {
          code: 'spur_request_timeout',
          message: 'sessions/<id> timed out after 5 s (timeout 5 s)',
        },
        path: 'sessions/ghost-1',
        durationMs: 5_000,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await assertion;
      await expect(poll).rejects.not.toHaveProperty('page');
    });

    it('names the list path of an HTTP 503 and keeps its kind', async () => {
      const poll = createSpurAdapter({
        ...adapterOptions,
        fetch: () => Promise.resolve(response({ error: 'down' }, 503)),
      }).poll(context());
      await expect(poll).rejects.toMatchObject({
        kind: 'transient',
        message: 'HTTP 503 on sessions after 0 ms',
        path: 'sessions',
        durationMs: 0,
      });
      await expect(poll).rejects.not.toHaveProperty('page');
      await expect(poll).rejects.not.toHaveProperty('code', expect.anything());
    });

    it('keeps the throttled kind and retry time of an HTTP 429 on the list', async () => {
      const poll = createSpurAdapter({
        ...adapterOptions,
        fetch: () =>
          Promise.resolve(
            Response.json(
              { error: 'slow down' },
              { status: 429, headers: { 'retry-after': '30' } },
            ),
          ),
      }).poll(context());
      await expect(poll).rejects.toMatchObject({
        kind: 'throttled',
        message: 'HTTP 429 on sessions after 0 ms',
        path: 'sessions',
        retryAt: new Date(T0 + 30_000),
      });
      await expect(poll).rejects.not.toHaveProperty('code', expect.anything());
    });

    it.each(['spur', 'sessions:provider'])(
      'reports one blind state for %s over auth retries of different latencies',
      async (id) => {
        vi.spyOn(Math, 'random').mockReturnValue(0);
        const latencies = [0, 3, 7, 11];
        let call = 0;
        const adapter = createRealSpurAdapter({
          ...adapterOptions,
          id,
          fetch: () =>
            after(latencies[call++ % latencies.length] ?? 0, () =>
              response({ error: 'unauthorized' }, 401),
            ),
        });
        const failures: PollFailure[] = [];
        const core = createFakeCore();
        runners.push(
          startRunner({
            entries: [{ adapter }],
            core,
            config: { ...defaults, sources: { ...defaults.sources, authRetryMs: 10_000 } },
            now: () => Date.now(),
            onFailure: (failure) => failures.push(failure),
          }),
        );
        await vi.advanceTimersByTimeAsync(31_000);
        const message = 'HTTP 401 on sessions/transitions page 1';
        expect(failures.length).toBeGreaterThanOrEqual(3);
        for (const failure of failures) {
          expect(failure).toMatchObject({ source: id, kind: 'auth', error: { message } });
        }
        const durations = new Set(
          failures.map((failure) => (failure.error as { durationMs: number }).durationMs),
        );
        expect(durations.size).toBeGreaterThan(1);
        expect(core.states.filter((entry) => entry.source === id)).toEqual([
          { source: id, state: { blind: { reason: 'auth', message }, gone: [] } },
        ]);
      },
    );

    it('warns once about a transitions page slower than half its timeout', async () => {
      const warn = vi.fn();
      const poll = routed(() => after(7_501, emptyPage), undefined, warn).poll(context());
      await vi.advanceTimersByTimeAsync(7_501);
      await poll;
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'Slow Spur request: sessions/transitions page 1 took 7501 ms of a 15000 ms timeout',
      );
    });

    it('does not warn about a transitions page that took exactly half its timeout', async () => {
      const warn = vi.fn();
      const poll = routed(() => after(7_500, emptyPage), undefined, warn).poll(context());
      await vi.advanceTimersByTimeAsync(7_500);
      await poll;
      expect(warn).not.toHaveBeenCalled();
    });

    it('warns about a list read slower than half its timeout', async () => {
      const warn = vi.fn();
      const poll = createSpurAdapter({
        ...adapterOptions,
        warn,
        fetch: () => after(2_501, () => response([])),
      }).poll(context());
      await vi.advanceTimersByTimeAsync(2_501);
      await poll;
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'Slow Spur request: sessions took 2501 ms of a 5000 ms timeout',
      );
    });

    it('does not warn about a list read that took exactly half its timeout', async () => {
      const warn = vi.fn();
      const poll = createSpurAdapter({
        ...adapterOptions,
        warn,
        fetch: () => after(2_500, () => response([])),
      }).poll(context());
      await vi.advanceTimersByTimeAsync(2_500);
      await poll;
      expect(warn).not.toHaveBeenCalled();
    });

    const badProjectPage = () =>
      response({
        entries: [
          {
            cursor: 'p1',
            sessionId: wire.id,
            project: 'my project',
            at: at(0),
            links: [],
            kind: 'state',
            from: 'working',
            to: 'waiting',
          },
        ],
        nextCursor: 'p1',
        hasMore: false,
      });
    it.each([
      {
        name: 'a transitions timeout names its request',
        transitions: hang,
        afterMs: 15_000,
        kind: 'transient',
        place: {
          message: 'Spur request timed out on sessions/transitions page 1 after 15000 ms',
          path: 'sessions/transitions',
          page: 1,
          durationMs: 15_000,
        },
      },
      {
        name: 'a network failure names its request',
        transitions: () => Promise.reject(new TypeError('fetch failed')),
        afterMs: 0,
        kind: 'transient',
        place: {
          message: 'Spur request failed on sessions/transitions page 1 after 0 ms',
          path: 'sessions/transitions',
          page: 1,
          durationMs: 0,
        },
      },
      {
        // A transition that passes the wire schema but fails the contract schema.
        name: 'an unknown error passes through unchanged',
        transitions: () => Promise.resolve(badProjectPage()),
        afterMs: 0,
        kind: 'unexpected',
        place: undefined,
      },
    ] as {
      name: string;
      transitions: (init: RequestInit | undefined) => Promise<Response>;
      afterMs: number;
      kind: PollFailure['kind'];
      place: Record<string, unknown> | undefined;
    }[])('$name', async (row) => {
      const failures: PollFailure[] = [];
      const runner = startRunner({
        entries: [{ adapter: routed(row.transitions) }],
        core: createFakeCore(),
        config: defaults,
        now: () => Date.now(),
        onFailure: (failure) => failures.push(failure),
      });
      runners.push(runner);
      await vi.advanceTimersByTimeAsync(row.afterMs);
      expect(failures[0]).toMatchObject({ source: 'spur', step: 'poll', kind: row.kind });
      const error = failures[0]?.error;
      if (row.place === undefined) {
        expect(error).not.toBeInstanceOf(AdapterError);
        expect(error).not.toHaveProperty('path');
        expect(error).not.toHaveProperty('durationMs');
      } else {
        expect(error).toBeInstanceOf(AdapterError);
        expect(error).toMatchObject({ kind: row.kind, ...row.place });
        expect(error).not.toHaveProperty('code', expect.anything());
      }
    });
  });

  it('cancels an in-flight request without returning a batch', async () => {
    const controller = new AbortController();
    const adapter = createSpurAdapter({
      ...adapterOptions,
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
        }),
    });
    const assertion = expect(
      adapter.poll({ ...context(), signal: controller.signal }),
    ).rejects.toThrow('Spur poll aborted');
    controller.abort();
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['refused', 'timeout', 'server error'] as const)(
    'becomes blind after 45 seconds of %s and recovers on success',
    async (failure) => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      let calls = 0;
      const fetcher: typeof fetch = (_input, init) => {
        calls += 1;
        if (calls > 2) return Promise.resolve(response([wire]));
        if (failure === 'refused') return Promise.reject(new Error('ECONNREFUSED'));
        if (failure === 'server error') return Promise.resolve(response({ error: 'down' }, 503));
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
        });
      };
      const core = createFakeCore();
      const runner = startRunner({
        entries: [{ adapter: createSpurAdapter({ ...adapterOptions, fetch: fetcher }) }],
        core,
        config: defaults,
        now: () => Date.now(),
      });
      runners.push(runner);
      await vi.advanceTimersByTimeAsync(45_001);
      expect(core.observed).toHaveLength(0);
      expect(core.states.at(-1)?.state.blind?.reason).toBe('stale');
      await vi.advanceTimersByTimeAsync(70_000);
      expect(core.observed.length).toBeGreaterThan(0);
      expect(core.states.at(-1)?.state.blind).toBeUndefined();
    },
  );

  describe('sessions the source does not own', () => {
    const foreign = { ...wire, id: 'prov-1', project: 'remote' };
    const refuse = (session: { id: string }) => session.id !== foreign.id;

    it('drops a refused listed session and feed entry and warns once per id over polls', async () => {
      const transition = {
        cursor: 'c-1',
        sessionId: foreign.id,
        project: foreign.project,
        kind: 'state',
        from: 'working',
        to: 'waiting',
        at: at(0),
        links: [],
      };
      const warn = vi.fn<(message: string) => void>();
      let feed = [transition];
      const adapter = createRealSpurAdapter({
        ...adapterOptions,
        id: 'sessions:provider',
        warn,
        accepts: refuse,
        fetch: (input) =>
          Promise.resolve(
            requestUrl(input).pathname === '/sessions/transitions'
              ? response({ entries: feed, nextCursor: feed[0]?.cursor ?? 'c-1', hasMore: false })
              : response([wire, { ...foreign, state: 'mystery' }]),
          ),
      });
      const notices: SpurNotice[] = [];
      const first = await createRealSpurAdapter({
        ...adapterOptions,
        accepts: refuse,
        onNotice: (notice) => {
          notices.push(notice);
        },
        fetch: (input) =>
          Promise.resolve(
            requestUrl(input).pathname === '/sessions/transitions'
              ? response({ entries: [], nextCursor: 'c-0', hasMore: false })
              : response([{ ...foreign, state: 'mystery' }]),
          ),
      }).poll(context());
      expect(first.items).toEqual([]);
      expect(notices).toEqual([]);

      const one = await adapter.poll(context());
      feed = [{ ...transition, cursor: 'c-2' }];
      const two = await adapter.poll(context());
      for (const batch of [one, two]) {
        expect(batch.items.map((item) => item.kind === 'session' && item.facts.id)).toEqual([
          wire.id,
        ]);
        expect(batch.sessionTransitions).toEqual([]);
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toBe(
        'Dropped session "prov-1" of project "remote" at session source sessions:provider',
      );
    });

    it('reports a requested refused listed session not_found with no detail request', async () => {
      const requested: string[] = [];
      const adapter = createSpurAdapter({
        ...adapterOptions,
        accepts: refuse,
        fetch: (input) => {
          requested.push(requestUrl(input).pathname);
          return Promise.resolve(response([foreign]));
        },
      });
      const batch = await adapter.poll(context([foreign.id]));
      expect(batchSchema.parse(batch)).toEqual(batch);
      expect(batch.items).toEqual([]);
      expect(batch.entities).toEqual([
        { ref: { kind: 'session', id: foreign.id }, status: 'not_found' },
      ]);
      expect(requested).not.toContain(`/sessions/${foreign.id}`);
    });

    it('reports a requested session whose refused detail answers not_found', async () => {
      const requested: string[] = [];
      const adapter = createSpurAdapter({
        ...adapterOptions,
        accepts: refuse,
        fetch: (input) => {
          const path = requestUrl(input).pathname;
          requested.push(path);
          return Promise.resolve(response(path === '/sessions' ? [] : foreign));
        },
      });
      const batch = await adapter.poll(context([foreign.id]));
      expect(requested).toContain(`/sessions/${foreign.id}`);
      expect(batch.items).toEqual([]);
      expect(batch.entities).toEqual([
        { ref: { kind: 'session', id: foreign.id }, status: 'not_found' },
      ]);
    });
  });
});

describe('Spur data from a live board', () => {
  // The shapes the board saw when the spur source stopped advancing (#275).
  const listed = [
    wire,
    {
      id: 'other-1',
      project: 'other-project',
      branch: 'fix/issue-1',
      status: 'stopped',
      state: 'stale',
      stopReason: 'stale_timeout',
      lastActivityAt: '2025-12-31T17:00:00.000Z',
      slots: { title: 'Elsewhere', links: [{ label: 'tracker', url: 'https://example.com/1' }] },
    },
    {
      id: 'retained-1',
      project: 'retained-project',
      branch: 'retained-1',
      status: 'completed',
      state: 'stopped',
      retainInList: true,
      lastActivityAt: '2025-12-01T20:00:00.000Z',
      slots: { title: 'Retained', titleSource: 'manual', links: [] },
    },
  ];
  const ended = (id: string, status: 'completed' | 'killed') => ({
    id,
    project: 'demo',
    branch: `work-${id}`,
    status,
    state: status === 'completed' ? 'stopped' : 'killed',
    lastActivityAt: '2025-12-31T23:00:00.000Z',
    slots: { links: [{ label: 'pr', url: `https://github.com/demo/app/pull/${id.slice(-1)}` }] },
  });
  const linked = ['done-1', 'done-2', 'done-3', 'killed-4'];

  it('advances the source through ended linked sessions and a Spur restart', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    let lists = 0;
    const fetcher = (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      if (url.pathname === '/sessions') {
        lists += 1;
        return Promise.resolve(response(listed, 200, lists === 1 ? 'instance-a' : 'instance-b'));
      }
      const id = url.pathname.split('/').at(-1) ?? '';
      return Promise.resolve(response(ended(id, id.startsWith('killed') ? 'killed' : 'completed')));
    };
    const core = createFakeCore({ context: () => context([wire.id, ...linked]) });
    const failures: PollFailure[] = [];
    const runner = startRunner({
      entries: [{ adapter: createSpurAdapter({ ...adapterOptions, fetch: fetcher }) }],
      core,
      config: defaults,
      now: () => Date.now(),
      onFailure: (failure) => failures.push(failure),
    });
    runners.push(runner);
    await vi.advanceTimersByTimeAsync(15_000);

    expect(failures).toEqual([]);
    expect(core.observed.map((call) => call.observation.state.lastCompleteAt)).toEqual([
      at(0),
      at(15_000),
    ]);
    const sessions = core.observed[1]?.batch.items.flatMap((item) =>
      item.kind === 'session' ? [item.facts] : [],
    );
    expect(
      sessions?.map(({ id, lifecycle, health, endReason }) => [id, lifecycle, health, endReason]),
    ).toEqual([
      [wire.id, 'running', 'waiting', null],
      ['other-1', 'stopped', 'stale', null],
      ['retained-1', 'completed', 'stopped', null],
      ['done-1', 'completed', 'stopped', 'complete'],
      ['done-2', 'completed', 'stopped', 'complete'],
      ['done-3', 'completed', 'stopped', 'complete'],
      ['killed-4', 'killed', 'killed', 'kill'],
    ]);
  });
});
