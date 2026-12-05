import { readFileSync } from 'node:fs';
import {
  DOCTOR_FIX_MAX,
  configSchema,
  renderHttpProblem,
  type ActorId,
  type DoctorReport,
  type ServerErrorCode,
} from '@spur-board/contracts';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CommandError,
  createApiServer,
  listenApiServer,
  type Mutation,
  type ApiOptions,
  type OperationRegistry,
  type Query,
  type Store,
} from '../../src/index.ts';
import { emit } from '../../src/app/board-utils.ts';
import { submissionBasis } from '../../src/app/submissions.ts';
import { sampleRows } from '../store/sample-rows.ts';
import { openTempStore } from '../support/store.ts';

const config = configSchema.parse({
  projects: [
    {
      id: 'board',
      tracker: { type: 'github-issues', repo: 'o/r', milestone: 'M1' },
      repos: ['o/r'],
      operatorGithubLogin: 'operator',
      spurProjects: [{ name: 'worker', role: 'worker' }],
    },
    {
      id: 'other',
      tracker: { type: 'github-issues', repo: 'x/y', milestone: 'M1' },
      repos: ['x/y'],
      operatorGithubLogin: 'operator',
      spurProjects: [{ name: 'foreign', role: 'worker' }],
    },
  ],
  operator: { slack: 'operator' },
  digest: { tz: 'UTC' },
});

const stores: Store[] = [];
function newStore(): Store {
  const store = openTempStore('board-api-ops-').store;
  stores.push(store);
  return store;
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

const host = '127.0.0.1:4311';
type InjectResponse = Awaited<ReturnType<FastifyInstance['inject']>>;

function expectProblem(response: InjectResponse, code: ServerErrorCode, hint?: string): void {
  const requestId = response.headers['x-request-id'];
  expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
  const expected = renderHttpProblem({ code, requestId: String(requestId) });
  expect(response.statusCode).toBe(expected.status);
  expect(response.headers['content-type']).toContain('application/problem+json');
  expect(response.json()).toEqual(hint === undefined ? expected.body : { ...expected.body, hint });
}

function post(input: unknown, operation = 'task.get', headers: Record<string, string> = {}) {
  return {
    method: 'POST' as const,
    url: `/v1/ops/${operation}`,
    headers: {
      host,
      'content-type': 'application/json',
      'x-board-session': 'session-1',
      ...headers,
    },
    payload: JSON.stringify({ input }),
  };
}

async function server(
  store: Store,
  options: {
    port?: number;
    ready?: () => boolean;
    stopping?: ApiOptions['stopping'];
    registry?: OperationRegistry;
    logRequest?: ApiOptions['logRequest'];
    logError?: ApiOptions['logError'];
    doctor?: ApiOptions['doctor'];
    firstPollDone?: ApiOptions['firstPollDone'];
    clock?: ApiOptions['clock'];
    runOperation?: ApiOptions['runOperation'];
  } = {},
) {
  return createApiServer({
    store,
    config,
    port: options.port ?? 4311,
    ready: options.ready ?? (() => true),
    ...(options.stopping === undefined ? {} : { stopping: options.stopping }),
    clock: options.clock ?? { now: () => Date.parse('2026-11-04T08:00:00.000Z') },
    lookupSession: () => Promise.resolve({ project: 'worker', status: 'running' }),
    verifyToken: () => Promise.resolve({ name: 'test' }),
    registry: options.registry ?? {},
    ...(options.doctor === undefined ? {} : { doctor: options.doctor }),
    ...(options.firstPollDone === undefined ? {} : { firstPollDone: options.firstPollDone }),
    logRequest: options.logRequest ?? vi.fn(),
    ...(options.logError === undefined ? {} : { logError: options.logError }),
    ...(options.runOperation === undefined ? {} : { runOperation: options.runOperation }),
  });
}

const boardTarget = {
  kind: 'found' as const,
  value: {
    project: 'board',
    task: null,
    block: null,
    workers: [],
  },
};

describe('catalog HTTP API', () => {
  it.each([
    { provenance: { basis: 'carried' }, code: 'submit_basis_invalid' },
    {
      provenance: { basis: 'carried', from: 'a'.repeat(40), reason: 'Same work' },
      code: 'submit_source_not_tested',
    },
    { provenance: { basis: 'unknown' }, code: 'usage' },
    { provenance: { basis: 'skipped', reason: 'x'.repeat(2001) }, code: 'usage' },
  ] as const)('returns the public submit refusal $code', async ({ provenance, code }) => {
    const store = newStore();
    await store.db
      .insertInto('task')
      .values({ ...sampleRows.task, project: 'board' })
      .execute();
    const handler: Mutation<'task.submit'> = {
      id: 'task.submit',
      resolveTargets: () =>
        Promise.resolve([
          {
            kind: 'found',
            value: {
              project: 'board',
              task: { id: 1, column: 'dev', flow: 'dev' },
              block: null,
              workers: [{ session_id: 'session-1', role: 'worker', banned: 0 }],
            },
          },
        ]),
      async run(trx, input) {
        await submissionBasis(trx, 1, input);
        throw new Error('Invalid provenance must refuse');
      },
    };
    const app = await server(store, { registry: { 'task.submit': handler } });
    try {
      const response = await app.inject({
        ...post({}, 'task.submit'),
        payload: JSON.stringify({
          input: { turn: 'T1', sha: 'b'.repeat(40), ...provenance },
          key: 'submit-basis',
        }),
      });
      expect(response.statusCode).toBe(code === 'usage' ? 400 : 409);
      expect(response.json()).toMatchObject({
        code,
        hint: expect.any(String) as string,
        recovery: { sideEffects: 'none' },
      });
      expect(await store.db.selectFrom('submission').selectAll().execute()).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('rejects a wildcard reverse-proxy Host on the agent API', async () => {
    const app = await server(newStore());
    try {
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/v1/schema',
            headers: { host: '4777.local.example' },
          })
        ).statusCode,
      ).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('serves the generated catalog snapshot without identity', async () => {
    const app = await server(newStore());
    try {
      const response = await app.inject({ method: 'GET', url: '/v1/schema', headers: { host } });
      const committed = JSON.parse(
        readFileSync(new URL('../../../contracts/ops.snapshot.json', import.meta.url), 'utf8'),
      ) as unknown;
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(committed);
      expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      await app.close();
    }
  });

  it('serves bounded doctor checks without identity and keeps unexpected errors private', async () => {
    const doctor = vi.fn(() =>
      Promise.resolve({
        version: '1.2.3',
        checks: [
          {
            id: 'secrets',
            status: 'fail' as const,
            blocking: true,
            fix: 'Add GITHUB_TOKEN to secrets.env.',
          },
        ],
      }),
    );
    const app = await server(newStore(), { doctor });
    try {
      const response = await app.inject({ method: 'GET', url: '/v1/doctor', headers: { host } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        version: '1.2.3',
        checks: [
          {
            id: 'secrets',
            status: 'fail',
            blocking: true,
            fix: 'Add GITHUB_TOKEN to secrets.env.',
          },
        ],
      });
      expect(doctor).toHaveBeenCalledOnce();
      const wrongHost = await app.inject({
        method: 'GET',
        url: '/v1/doctor',
        headers: { host: 'localhost:4311' },
      });
      expectProblem(wrongHost, 'forbidden', 'Use the local API host.');
      expect(doctor).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
    const secret = 'never-print-this-secret';
    const cause = new Error(secret);
    const logError = vi.fn();
    const failing = await server(newStore(), { doctor: () => Promise.reject(cause), logError });
    try {
      const response = await failing.inject({
        method: 'GET',
        url: '/v1/doctor',
        headers: { host },
      });
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain(secret);
      expect(logError).toHaveBeenCalledExactlyOnceWith({
        requestId: response.headers['x-request-id'],
        err: cause,
      });
    } finally {
      await failing.close();
    }
  });

  it('refuses a doctor fix over DOCTOR_FIX_MAX', async () => {
    const logError = vi.fn();
    const doctor = (): Promise<DoctorReport> =>
      Promise.resolve({
        version: '1.2.3',
        checks: [
          { id: 'secrets', status: 'fail', blocking: true, fix: 'x'.repeat(DOCTOR_FIX_MAX + 1) },
        ],
      });
    const app = await server(newStore(), { doctor, logError });
    try {
      const response = await app.inject({ method: 'GET', url: '/v1/doctor', headers: { host } });
      expect(response.statusCode).toBe(500);
      expect(logError).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it('shares concurrent doctor probes and caches them briefly', async () => {
    let now = 1_000;
    let finish!: (report: { version: string; checks: [] }) => void;
    const doctor = vi.fn(
      () =>
        new Promise<{ version: string; checks: [] }>((resolve) => {
          finish = resolve;
        }),
    );
    const app = await server(newStore(), { doctor, clock: { now: () => now } });
    try {
      const first = app.inject({ method: 'GET', url: '/v1/doctor', headers: { host } });
      const second = app.inject({ method: 'GET', url: '/v1/doctor', headers: { host } });
      await vi.waitFor(() => {
        expect(doctor).toHaveBeenCalledOnce();
      });
      finish({ version: '1.2.3', checks: [] });
      expect((await first).statusCode).toBe(200);
      expect((await second).statusCode).toBe(200);
      expect(
        (await app.inject({ method: 'GET', url: '/v1/doctor', headers: { host } })).statusCode,
      ).toBe(200);
      expect(doctor).toHaveBeenCalledOnce();
      now += 5_001;
      const refreshed = app.inject({ method: 'GET', url: '/v1/doctor', headers: { host } });
      await vi.waitFor(() => {
        expect(doctor).toHaveBeenCalledTimes(2);
      });
      finish({ version: '1.2.3', checks: [] });
      expect((await refreshed).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('does not repeat failed doctor probes within the cooldown', async () => {
    const doctor = vi.fn(() => Promise.reject(new Error('private failure')));
    const app = await server(newStore(), { doctor, clock: { now: () => 1_000 } });
    try {
      const first = await app.inject({ method: 'GET', url: '/v1/doctor', headers: { host } });
      const second = await app.inject({ method: 'GET', url: '/v1/doctor', headers: { host } });
      expect(first.statusCode).toBe(500);
      expect(second.statusCode).toBe(503);
      expect(first.body + second.body).not.toContain('private failure');
      expect(doctor).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it('answers first-poll health per request without identity or doctor probes', async () => {
    let ready = false;
    let done = false;
    const doctor = vi.fn(() => Promise.resolve({ version: '1.2.3', checks: [] }));
    const firstPollDone = vi.fn(() => Promise.resolve(done));
    const app = await server(newStore(), { ready: () => ready, doctor, firstPollDone });
    const health = () => app.inject({ method: 'GET', url: '/v1/health', headers: { host } });
    try {
      expectProblem(await health(), 'starting', 'Wait until the daemon is ready.');
      expect(firstPollDone).not.toHaveBeenCalled();
      ready = true;
      const before = await health();
      expect(before.statusCode).toBe(200);
      expect(before.json()).toEqual({ firstPollDone: false });
      done = true;
      expect((await health()).json()).toEqual({ firstPollDone: true });
      expect(firstPollDone).toHaveBeenCalledTimes(2);
      expect(doctor).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('answers not_found for health when the daemon gives no first-poll state', async () => {
    const app = await server(newStore());
    try {
      expectProblem(
        await app.inject({ method: 'GET', url: '/v1/health', headers: { host } }),
        'not_found',
        'Health is unavailable.',
      );
    } finally {
      await app.close();
    }
  });

  it('returns starting before readiness on both routes with a matching request ID', async () => {
    const logError = vi.fn();
    const app = await server(newStore(), { ready: () => false, logError });
    try {
      for (const request of [
        { method: 'GET' as const, url: '/v1/schema', headers: { host } },
        { method: 'GET' as const, url: '/v1/doctor', headers: { host } },
        post({ task: 'PROJ-123' }),
      ]) {
        const response = await app.inject(request);
        expectProblem(response, 'starting', 'Wait until the daemon is ready.');
      }
      expect(logError).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('answers stopping on every guarded route during shutdown and starting before it', async () => {
    const logError = vi.fn();
    let stopping = true;
    const app = await server(newStore(), {
      ready: () => false,
      stopping: () => stopping,
      logError,
      doctor: () => Promise.resolve({ version: '1.2.3', checks: [] }),
      firstPollDone: () => Promise.resolve(true),
    });
    const hash = 'a'.repeat(64);
    const json = { host, 'content-type': 'application/json' };
    const requests = [
      { method: 'GET' as const, url: '/v1/schema', headers: { host } },
      { method: 'GET' as const, url: '/v1/doctor', headers: { host } },
      { method: 'GET' as const, url: '/v1/health', headers: { host } },
      {
        method: 'POST' as const,
        url: '/v1/tokens/requests',
        headers: json,
        payload: JSON.stringify({ name: 'desk', folder: 'workspace/desk', host: 'local', hash }),
      },
      {
        method: 'POST' as const,
        url: '/v1/tokens/status',
        headers: json,
        payload: JSON.stringify({ hash }),
      },
      {
        method: 'POST' as const,
        url: '/v1/skills/reload',
        headers: json,
        payload: JSON.stringify({ version: '1.2.3' }),
      },
      {
        method: 'POST' as const,
        url: '/v1/skills/reloads',
        headers: json,
        payload: JSON.stringify({ version: '1.2.3', sessions: ['session-1'] }),
      },
      post({ task: 'PROJ-123' }),
    ];
    try {
      for (const request of requests) {
        const response = await app.inject(request);
        expectProblem(response, 'stopping', 'Wait until the daemon is running again.');
        expect(response.json()).toMatchObject({
          message: 'The daemon is stopping; nothing was applied.',
        });
      }
      stopping = false;
      for (const request of requests) {
        expectProblem(await app.inject(request), 'starting', 'Wait until the daemon is ready.');
      }
      expect(logError).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('checks readiness and identity before parsing malformed POST JSON', async () => {
    const store = newStore();
    const logRequest = vi.fn();
    const startingApp = await server(store, { ready: () => false, logRequest });
    const malformed = {
      method: 'POST' as const,
      url: '/v1/ops/task.get',
      headers: { host, 'content-type': 'application/json' },
      payload: '{bad',
    };
    try {
      const response = await startingApp.inject(malformed);
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({
        code: 'starting',
        requestId: response.headers['x-request-id'],
      });
      expect(logRequest).toHaveBeenCalledWith({
        requestId: response.headers['x-request-id'],
        method: 'POST',
        url: '/v1/ops/task.get',
        status: 503,
      });
      for (const headers of [
        { ...malformed.headers, origin: 'https://outside.example' },
        { ...malformed.headers, host: 'outside.example:4311' },
        { ...malformed.headers, 'content-type': 'text/plain' },
      ]) {
        const guarded = await startingApp.inject({ ...malformed, headers });
        expect(guarded.statusCode).toBe(403);
        expect(guarded.json()).toMatchObject({ code: 'forbidden' });
      }
    } finally {
      await startingApp.close();
    }

    const readyLog = vi.fn();
    const readyApp = await server(store, { logRequest: readyLog });
    try {
      const response = await readyApp.inject(malformed);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({
        code: 'forbidden',
        requestId: response.headers['x-request-id'],
      });
      expect(readyLog).toHaveBeenCalledWith({
        requestId: response.headers['x-request-id'],
        method: 'POST',
        url: '/v1/ops/task.get',
        status: 403,
      });
    } finally {
      await readyApp.close();
    }
  });

  it('maps catalog errors to problem JSON with the catalog status and handler hint', async () => {
    const denied: Query<'status.get'> = {
      id: 'status.get',
      resolveTargets() {
        return Promise.resolve([boardTarget]);
      },
      run() {
        return Promise.reject(new CommandError('not_found', 'The requested board was not found.'));
      },
    };
    const app = await server(newStore(), { registry: { 'status.get': denied } });
    try {
      const response = await app.inject(post({}, 'status.get'));
      expect(response.statusCode).toBe(404);
      expect(response.headers['content-type']).toContain('application/problem+json');
      expect(response.json()).toMatchObject({
        code: 'not_found',
        hint: 'The requested board was not found.',
        status: 404,
      });
      expect(response.json()).toMatchObject({ requestId: response.headers['x-request-id'] });
    } finally {
      await app.close();
    }
  });

  it('dispatches each operation inside runOperation with its id and parsed input', async () => {
    const order: string[] = [];
    const handler: Query<'status.get'> = {
      id: 'status.get',
      resolveTargets() {
        return Promise.resolve([boardTarget]);
      },
      run() {
        order.push('run');
        return Promise.reject(new CommandError('not_found', 'The requested board was not found.'));
      },
    };
    const runOperation: NonNullable<ApiOptions['runOperation']> = async (id, input, run) => {
      order.push(`before ${id} ${JSON.stringify(input)}`);
      try {
        return await run();
      } finally {
        order.push('after');
      }
    };
    const app = await server(newStore(), { registry: { 'status.get': handler }, runOperation });
    try {
      expect((await app.inject(post({}, 'status.get'))).statusCode).toBe(404);
      expect(order).toEqual(['before status.get {}', 'run', 'after']);
    } finally {
      await app.close();
    }
  });

  it('returns a catalog problem for unknown routes after the request guard', async () => {
    const logRequest = vi.fn();
    const app = await server(newStore(), { logRequest });
    try {
      const response = await app.inject({ method: 'GET', url: '/missing', headers: { host } });
      expectProblem(response, 'not_found', 'This API route is not available.');
      expect(logRequest).toHaveBeenCalledWith({
        requestId: response.headers['x-request-id'],
        method: 'GET',
        url: '/missing',
        status: 404,
      });
      const guarded = await app.inject({
        method: 'GET',
        url: '/missing',
        headers: { host, origin: 'https://outside.example' },
      });
      expectProblem(guarded, 'forbidden', 'Browser origins are not accepted.');
      const events = await app.inject({ method: 'GET', url: '/v1/events', headers: { host } });
      expectProblem(events, 'not_found', 'This API route is not available.');
    } finally {
      await app.close();
    }
  });

  it('rejects oversized JSON as usage before dispatch with no side effects', async () => {
    const resolveTargets = vi.fn();
    const logError = vi.fn();
    const app = await server(newStore(), {
      logError,
      registry: {
        'task.get': {
          id: 'task.get',
          resolveTargets,
          run: vi.fn(),
        },
      },
    });
    try {
      const response = await app.inject({
        ...post({ task: 'PROJ-123' }),
        payload: JSON.stringify({ input: { task: 'PROJ-123', padding: 'x'.repeat(1_048_576) } }),
      });
      expectProblem(response, 'usage', 'Send a smaller JSON body.');
      expect(resolveTargets).not.toHaveBeenCalled();
      expect(logError).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('renders malformed JSON and wrong content type as catalog problems', async () => {
    const logError = vi.fn();
    const app = await server(newStore(), { logError });
    try {
      const malformed = await app.inject({
        ...post({ task: 'PROJ-123' }),
        payload: '{bad',
      });
      expectProblem(malformed, 'usage');

      const wrongType = await app.inject({
        ...post({ task: 'PROJ-123' }),
        headers: { host, 'x-board-session': 'session-1', 'content-type': 'text/plain' },
      });
      expectProblem(wrongType, 'forbidden', 'Use application/json.');
      expect(logError).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each([
    { input: { task: 'not-an-id' }, code: 'usage' },
    { input: { task: 'B12' }, code: 'wrong_id_kind' },
  ])('validates input as $code before dispatch', async ({ input, code }) => {
    const app = await server(newStore());
    try {
      const response = await app.inject(post(input));
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code, status: 400 });
    } finally {
      await app.close();
    }
  });

  it('reports an unregistered catalog operation as unavailable in this build', async () => {
    const app = await server(newStore());
    try {
      const response = await app.inject(post({ task: 'PROJ-123' }));
      expectProblem(
        response,
        'not_implemented',
        'Operation task.get is not available in this daemon build. Ask the operator to update the daemon.',
      );
      expect(response.json()).toMatchObject({ recovery: { sideEffects: 'none', maxRetries: 0 } });
    } finally {
      await app.close();
    }
  });

  it('passes parsed input, actor and key through a registered app mutation', async () => {
    const seen = vi.fn();
    const add: Mutation<'task.add'> = {
      id: 'task.add',
      resolveTargets() {
        return Promise.resolve([]);
      },
      run(_trx, input, ctx) {
        seen(input, ctx.actor);
        return Promise.resolve({
          task: { key: input.task, project: 'board', column: 'todo', membership: 'active' },
        });
      },
    };
    const store = newStore();
    const app = await server(store, { registry: { 'task.add': add } });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/ops/task.add',
        headers: { host, 'content-type': 'application/json', authorization: 'Bearer accepted' },
        payload: JSON.stringify({ input: { task: 'PROJ-123' }, key: 'add-1' }),
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        ok: true,
        requestId: response.headers['x-request-id'],
        value: {
          task: { key: 'PROJ-123', project: 'board', column: 'todo', membership: 'active' },
        },
      });
      expect(seen).toHaveBeenCalledExactlyOnceWith(
        { task: 'PROJ-123' },
        'operator' satisfies ActorId,
      );
      expect(await store.db.selectFrom('command').select(['key', 'actor']).execute()).toEqual([
        { key: 'add-1', actor: 'operator' },
      ]);
    } finally {
      await app.close();
    }
  });

  it('journals the client write path from x-board-via', async () => {
    const seen = vi.fn();
    const add: Mutation<'task.add'> = {
      id: 'task.add',
      resolveTargets() {
        return Promise.resolve([]);
      },
      async run(trx, input, ctx) {
        seen(input);
        await emit(
          trx,
          'comment_added',
          'board',
          null,
          ctx.at,
          { comment: 'C1', addressee: 'operator' },
          ctx.actor,
        );
        return {
          task: { key: input.task, project: 'board', column: 'todo', membership: 'active' },
        };
      },
    };
    const store = newStore();
    const app = await server(store, { registry: { 'task.add': add } });
    const newestVia = async () =>
      (
        await store.db
          .selectFrom('event')
          .select(['kind', 'via'])
          .orderBy('id', 'desc')
          .executeTakeFirstOrThrow()
      ).via;
    try {
      const cases: [string | string[] | undefined, string | null][] = [
        ['mcp', 'mcp'],
        ['cli', 'cli'],
        ['web', null],
        ['slack', null],
        ['bogus', null],
        ['CLI', null],
        [['cli', 'mcp'], null],
        [undefined, null],
      ];
      for (const [index, [via, expected]] of cases.entries()) {
        const response = await app.inject({
          method: 'POST',
          url: '/v1/ops/task.add',
          headers: {
            host,
            'content-type': 'application/json',
            authorization: 'Bearer accepted',
            ...(via === undefined ? {} : { 'x-board-via': via }),
          },
          payload: JSON.stringify({ input: { task: 'PROJ-123' }, key: `via-${String(index + 1)}` }),
        });
        expect(response.statusCode, String(via)).toBe(200);
        expect(await newestVia(), String(via)).toBe(expected);
      }
      expect(seen).toHaveBeenCalledTimes(cases.length);

      const before = await store.db.selectFrom('event').select('id').execute();
      const denied = await app.inject({
        method: 'POST',
        url: '/v1/ops/task.add',
        headers: {
          host,
          'content-type': 'application/json',
          'x-board-session': 'session-1',
          'x-board-via': 'mcp',
        },
        payload: JSON.stringify({ input: { task: 'PROJ-123' }, key: 'via-session' }),
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).toMatchObject({ code: 'forbidden' });
      expect(seen).toHaveBeenCalledTimes(cases.length);
      const after = await store.db
        .selectFrom('event')
        .select(['kind', 'via'])
        .where(
          'id',
          'not in',
          before.map((row) => row.id),
        )
        .execute();
      expect(after).toEqual([{ kind: 'operation_denied', via: 'mcp' }]);
    } finally {
      await app.close();
    }
  });

  it('denies a foreign project task.get before its test handler reads and journals the refusal', async () => {
    const store = newStore();
    await store.transaction(async (trx) => {
      await trx
        .insertInto('task')
        .values({
          ...sampleRows.task,
          project: 'other',
          key: 'x/y#202',
          tracker_id: '202',
        })
        .execute();
    });
    const read = vi.fn();
    const taskGet: Query<'task.get'> = {
      id: 'task.get',
      async resolveTargets(trx, input) {
        const row = await trx
          .selectFrom('task')
          .select(['id', 'project', 'column', 'flow'])
          .where('key', '=', input.task)
          .executeTakeFirst();
        return row === undefined
          ? [{ kind: 'missing' as const }]
          : [
              {
                kind: 'found' as const,
                value: {
                  project: row.project,
                  task: { id: row.id, column: row.column, flow: row.flow },
                  block: null,
                  workers: [],
                },
              },
            ];
      },
      run() {
        read();
        return Promise.reject(new Error('The foreign task must not be read'));
      },
    };
    const app = await server(store, { registry: { 'task.get': taskGet } });
    try {
      const response = await app.inject(post({ task: 'x/y#202' }));
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ code: 'forbidden' });
      expect(read).not.toHaveBeenCalled();
      expect(
        await store.db.selectFrom('event').select(['kind', 'project', 'task_id']).execute(),
      ).toEqual([{ kind: 'operation_denied', project: 'other', task_id: 1 }]);
    } finally {
      await app.close();
    }
  });

  it('does not run a scoped query when its handler resolves no authorization target', async () => {
    const read = vi.fn();
    const statusGet: Query<'status.get'> = {
      id: 'status.get',
      resolveTargets() {
        return Promise.resolve([]);
      },
      run() {
        read();
        return Promise.resolve({
          tasks: [],
          columnGroups: [{ id: 'todo', columns: ['todo', 'triage', 'ready-for-dev'] }],
          projectBlocks: [],
          items: [],
          unlinkedPrs: [],
          unlinkedSessions: [],
          hiddenUnlinkedPrs: 0,
          hiddenUnlinkedSessions: 0,
          sources: [],
          warmingUp: true,
          spurUnavailable: null,
          hostLoad: null,
          host: null,
          services: [],
          transport: [],
          bindings: { columns: [], operators: [], curators: [], defaultAddressee: null },
          daemon: {
            version: '0.0.0-test',
            startedAt: '2026-11-04T08:00:00.000Z',
            lastDispatchAt: null,
          },
        });
      },
    };
    const app = await server(newStore(), { registry: { 'status.get': statusGet } });
    try {
      const response = await app.inject(post({}, 'status.get'));
      expect(response.statusCode).toBe(404);
      expect(read).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('propagates one request ID through response headers and request logs', async () => {
    const logRequest = vi.fn();
    const app = await server(newStore(), { logRequest });
    try {
      const response = await app.inject({ method: 'GET', url: '/v1/schema', headers: { host } });
      expect(logRequest).toHaveBeenCalledExactlyOnceWith({
        requestId: response.headers['x-request-id'],
        method: 'GET',
        url: '/v1/schema',
        status: 200,
      });
      const notFound = await app.inject({ method: 'GET', url: '/missing', headers: { host } });
      expect(notFound.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      const forbidden = await app.inject({
        method: 'GET',
        url: '/v1/schema',
        headers: { host, origin: 'https://outside.example' },
      });
      expect(forbidden.statusCode).toBe(403);
      const instance = response.headers['x-board-instance'];
      expect(instance).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(notFound.headers['x-board-instance']).toBe(instance);
      expect(forbidden.headers['x-board-instance']).toBe(instance);
      const other = await server(newStore());
      try {
        const second = await other.inject({ method: 'GET', url: '/v1/schema', headers: { host } });
        expect(second.headers['x-board-instance']).toMatch(/^[0-9a-f-]{36}$/);
        expect(second.headers['x-board-instance']).not.toBe(instance);
      } finally {
        await other.close();
      }
    } finally {
      await app.close();
    }
  });

  it('answers an unknown catalog operation with version_mismatch and the service restart hint', async () => {
    const app = await server(newStore());
    try {
      const response = await app.inject(post({}, 'task.renamed'));
      expectProblem(
        response,
        'version_mismatch',
        'This daemon does not know the operation. Run `board service restart` to update the daemon, then retry.',
      );
      expect(response.statusCode).toBe(409);
      expect(response.json<{ hint: string }>().hint).toContain('board service restart');
      const anonymous = await app.inject({
        ...post({}, 'task.renamed'),
        headers: { host, 'content-type': 'application/json' },
      });
      expect(anonymous.json()).toMatchObject({ code: 'forbidden' });
    } finally {
      await app.close();
    }
  });

  it('listens only through the loopback helper', async () => {
    const app = await server(newStore(), { port: 0 });
    try {
      await listenApiServer(app, 0);
      const address = app.server.address();
      expect(address).not.toBeNull();
      expect(typeof address === 'object' && address?.address).toBe('127.0.0.1');
      if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
      const url = `http://127.0.0.1:${String(address.port)}/v1/schema`;
      expect((await fetch(url)).status).toBe(200);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/v1/schema',
            headers: { host: 'outside.example' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/v1/schema',
            headers: {
              host: `127.0.0.1:${String(address.port)}`,
              origin: 'https://outside.example',
            },
          })
        ).statusCode,
      ).toBe(403);
    } finally {
      await app.close();
    }
  });
});
