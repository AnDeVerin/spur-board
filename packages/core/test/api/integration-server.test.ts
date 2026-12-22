import { INTEGRATION_OPERATIONS, OPERATIONS } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { listenIntegrationServer, requestToken, tokenRevokeMutation } from '../../src/index.ts';
import type { Store } from '../../src/index.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import {
  approvedToken,
  decideToken,
  DEV_KEY,
  emptyStore,
  expectSameAnswer,
  FOREIGN_KEY,
  hashOf,
  HOST,
  integrationApp,
  integrationConfig,
  NOW,
  SECRET,
  seededStore,
  writeCounts,
  type Response,
} from '../support/integration.ts';

const REFRESH_HINT = 'Remove refresh: this listener serves stored facts and never reads GitHub.';
const JSON_HEADERS = { host: HOST, 'content-type': 'application/json' };
const BEARER = { authorization: `Bearer ${SECRET}` };

function expectRefusal(response: Response | undefined, code: string, status: number, hint: string) {
  expect(response?.statusCode).toBe(status);
  expect(response?.json()).toMatchObject({ code, hint });
}

function revoke(store: Store, name: string) {
  return scanTransaction(store, integrationConfig, (trx) =>
    tokenRevokeMutation.run(trx, { name }, { actor: 'operator', at: NOW }),
  );
}

describe('refusals', () => {
  it('refuses refresh before anything reads the key, and never polls', async () => {
    const store = await seededStore();
    await approvedToken(store);
    const { call, pollPr } = integrationApp(store);
    const before = await writeCounts(store);
    const responses: Response[] = [];
    for (const task of [DEV_KEY, FOREIGN_KEY, 'o/a-tracker#404', 'not a key'])
      for (const refresh of [true, false])
        responses.push(await call('task.get', { task, refresh }));
    responses.push(await call('task.get', { refresh: true }));
    for (const task of [DEV_KEY, FOREIGN_KEY])
      responses.push(await call('task.get', { task, includePrFacts: true, refresh: true }));
    expectRefusal(responses[0], 'usage', 400, REFRESH_HINT);
    expectSameAnswer(responses);
    expect((await call('task.get', { task: DEV_KEY, detail: true })).statusCode).toBe(200);
    expect(pollPr).not.toHaveBeenCalled();
    expect(await writeCounts(store)).toEqual(before);
  });

  it('gives everything it does not serve one answer, whoever asks and whenever', async () => {
    const store = await seededStore();
    await approvedToken(store);
    let ready = true;
    const { app } = integrationApp(store, { ready: () => ready });
    const before = await writeCounts(store);
    const refused = OPERATIONS.map((operation) => operation.id).filter(
      (id) => !Object.hasOwn(INTEGRATION_OPERATIONS, id),
    );
    expect(refused).toEqual(expect.arrayContaining(['task.add', 'token.revoke', 'inbox.get']));
    const requests: { method: 'GET' | 'POST' | 'PUT'; url: string; payload?: string }[] = [
      ...refused.map((id) => ({
        method: 'POST' as const,
        url: `/v1/ops/${id}`,
        payload: JSON.stringify({ input: { task: DEV_KEY, project: 'a', name: 'watcher' } }),
      })),
      { method: 'POST', url: '/v1/ops/no.such', payload: '{}' },
      { method: 'POST', url: '/v1/ops/toString', payload: '{}' },
      { method: 'POST', url: '/v1/ops/__proto__', payload: '{}' },
      { method: 'GET', url: '/v1/schema' },
      { method: 'GET', url: '/v1/ops/status.get' },
      { method: 'PUT', url: '/v1/ops/status.get', payload: '{}' },
      { method: 'POST', url: '/v1/tokens/requests', payload: '{}' },
      { method: 'GET', url: '/' },
      // A body that does not parse must not answer first.
      { method: 'POST', url: '/v1/nope', payload: '{' },
      { method: 'POST', url: '/v1/ops/task.add', payload: '{' },
    ];
    const responses: Response[] = [];
    for (const state of [true, false]) {
      ready = state;
      for (const credentials of [{}, BEARER, { authorization: 'Bearer unknown' }])
        for (const request of requests)
          responses.push(
            await app.inject({ ...request, headers: { ...JSON_HEADERS, ...credentials } }),
          );
    }
    expectRefusal(responses[0], 'not_found', 404, 'This route is not available.');
    expectSameAnswer(responses);
    expect(await writeCounts(store)).toEqual(before);
  });

  it('refuses an input field its schema does not list', async () => {
    const store = await seededStore();
    await approvedToken(store);
    const { call } = integrationApp(store);
    for (const [id, input] of [
      ['status.get', { all: true }],
      ['task.get', { task: DEV_KEY, extra: 1 }],
      ['task.history', {}],
    ] as const)
      expect((await call(id, input)).statusCode).toBe(400);
  });

  it('answers starting for a served operation before it is ready', async () => {
    const store = await seededStore();
    await approvedToken(store);
    const { call } = integrationApp(store, { ready: () => false });
    const response = await call('status.get', {});
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ code: 'starting' });
  });
});

const FORBIDDEN = 'An accepted integration token is required.';

describe('credentials', () => {
  it('refuses every credential but an accepted integration token with one body', async () => {
    const store = await seededStore();
    await approvedToken(store);
    await requestToken(
      store,
      integrationConfig,
      { name: 'desk', folder: 'workspace/desk', host: 'local', hash: hashOf('operator-secret') },
      new Date(NOW),
    );
    await decideToken(store, 'desk');
    const { app, call } = integrationApp(store);
    const before = await writeCounts(store);
    const responses: Response[] = [];
    for (const headers of [
      { authorization: 'Bearer operator-secret' },
      { 'x-board-session': 'sess-taker' },
      {},
      { authorization: SECRET },
      { authorization: `Basic ${SECRET}` },
      { authorization: 'Bearer' },
      { authorization: 'Bearer unknown' },
      { authorization: `Bearer ${hashOf(SECRET)}` },
    ])
      responses.push(
        await app.inject({
          method: 'POST',
          url: '/v1/ops/status.get',
          headers: { ...JSON_HEADERS, ...headers },
          payload: '{"input":{}}',
        }),
      );
    expectRefusal(responses[0], 'forbidden', 403, FORBIDDEN);
    expectSameAnswer(responses);
    expect(await writeCounts(store)).toEqual(before);

    const plain = await call('status.get', {});
    const withSession = await call('status.get', {}, { 'x-board-session': 'sess-taker' });
    expect(plain.statusCode).toBe(200);
    expect(withSession.json<{ value: unknown }>().value).toEqual(
      plain.json<{ value: unknown }>().value,
    );
  });

  it('answers identity_unavailable when the check fails', async () => {
    const { call } = integrationApp(emptyStore(), {
      verifyToken: () => Promise.reject(new Error('locked')),
    });
    const response = await call('status.get', {});
    expect(response.json()).toMatchObject({ code: 'identity_unavailable' });
    expect(response.body).not.toContain('locked');
  });
});

describe('revocation and expiry', () => {
  it('refuses the next call after a revocation', async () => {
    const store = await seededStore();
    await approvedToken(store);
    const { call } = integrationApp(store);
    const unknown = await call('status.get', {}, { authorization: 'Bearer unknown' });
    expect((await call('status.get', {})).statusCode).toBe(200);
    await revoke(store, 'watcher');
    const refused = await call('status.get', {});
    expectRefusal(refused, 'forbidden', 403, FORBIDDEN);
    expectSameAnswer([unknown, refused]);
  });

  it('refuses from validUntil on, before any sweep', async () => {
    const store = await seededStore();
    await approvedToken(store, { validUntil: '2026-11-04T11:00:00+02:00' });
    const { call, clock } = integrationApp(store);
    clock.at = Date.parse('2026-11-04T09:00:00.000Z') - 1;
    expect((await call('status.get', {})).statusCode).toBe(200);
    clock.at += 1;
    expectRefusal(await call('status.get', {}), 'forbidden', 403, FORBIDDEN);
  });

  it('checks the row again in the transaction of the operation', async () => {
    const store = await seededStore();
    await approvedToken(store);
    await approvedToken(store, {
      name: 'ending',
      secret: 'ending-secret',
      validUntil: '2026-11-04T09:00:00Z',
    });
    let name = 'watcher';
    const { call, clock } = integrationApp(store, { verifyToken: () => Promise.resolve({ name }) });
    expect((await call('status.get', {})).statusCode).toBe(200);
    await revoke(store, 'watcher');
    const before = await writeCounts(store);
    const responses: Response[] = [];
    for (const [id, input] of [
      ['status.get', {}],
      ['task.get', { task: DEV_KEY }],
      ['task.history', { task: DEV_KEY }],
    ] as const)
      responses.push(await call(id, input));
    name = 'ending';
    expect((await call('status.get', {})).statusCode).toBe(200);
    clock.at = Date.parse('2026-11-04T09:00:00.000Z');
    responses.push(await call('status.get', {}));
    // An operator token's name gives no scope either.
    name = 'nobody';
    responses.push(await call('status.get', {}));
    expectRefusal(responses[0], 'forbidden', 403, FORBIDDEN);
    expectSameAnswer(responses);
    expect(await writeCounts(store)).toEqual(before);
  });
});

describe('guards', () => {
  it('refuses a wrong Host, any Origin and a body that is not JSON', async () => {
    const store = await seededStore();
    await approvedToken(store);
    const { app } = integrationApp(store);
    const before = await writeCounts(store);
    for (const credentials of [{}, BEARER])
      for (const headers of [
        { host: 'evil.example' },
        { host: '127.0.0.1:1' },
        { origin: `http://${HOST}` },
        { 'content-type': 'text/plain' },
      ]) {
        const response = await app.inject({
          method: 'POST',
          url: '/v1/ops/status.get',
          headers: { ...JSON_HEADERS, ...credentials, ...headers },
          payload: '{"input":{}}',
        });
        expect(response.statusCode, JSON.stringify(headers)).toBe(403);
        expect(response.json()).toMatchObject({ code: 'forbidden' });
        expect(response.body).not.toContain('integration token');
      }
    expect(await writeCounts(store)).toEqual(before);
  });

  it('binds the loopback address only', async () => {
    const { app } = integrationApp(emptyStore());
    expect(await listenIntegrationServer(app, 0)).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(app.addresses()).toMatchObject([{ address: '127.0.0.1' }]);
  });
});

describe('request log', () => {
  it('logs each request without its token and query, and names only an accepted token', async () => {
    const store = await seededStore();
    await approvedToken(store);
    const { app, logRequest } = integrationApp(store);
    const post = (url: string, headers: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url,
        headers: { ...JSON_HEADERS, ...headers },
        payload: '{"input":{}}',
      });
    const accepted = await post(`/v1/ops/status.get?token=${SECRET}`, BEARER);
    await post('/v1/ops/status.get', { authorization: 'Bearer unknown-secret' });
    await post(`/v1/ops/task.add?token=${SECRET}`, BEARER);
    const entries = logRequest.mock.calls.map(([entry]) => entry);
    expect(entries).toEqual([
      {
        requestId: accepted.headers['x-request-id'],
        method: 'POST',
        path: '/v1/ops/status.get',
        status: 200,
        tokenName: 'watcher',
      },
      {
        requestId: expect.any(String) as string,
        method: 'POST',
        path: '/v1/ops/status.get',
        status: 403,
      },
      {
        requestId: expect.any(String) as string,
        method: 'POST',
        path: '/v1/ops/task.add',
        status: 404,
      },
    ]);
    expect(JSON.stringify(entries)).not.toMatch(/secret|\?/);
  });
});
