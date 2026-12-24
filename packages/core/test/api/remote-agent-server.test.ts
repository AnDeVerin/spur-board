import http from 'node:http';
import type { Socket } from 'node:net';
import { OPERATIONS } from '@spur-board/contracts';
import { describe, expect, it, vi } from 'vitest';
import { listenRemoteAgentServer } from '../../src/index.ts';
import { expectSameAnswer, type Response } from '../support/integration.ts';
import { connect, deferred, send, targetOf, type Target } from '../support/integration-sockets.ts';
import {
  bearer,
  credential,
  expectOk,
  expectRefused,
  INSTANCE,
  HOST,
  noBrowserHeaders,
  remoteApp,
  seed,
  VECTOR,
} from '../support/remote-agents.ts';

// The remote agents listener: its surface, the identities it refuses, its limits, and that no
// timer or close cuts an admitted operation. The credential check order is in
// `remote-agent-credential.test.ts`.

describe('remote agents listener', () => {
  it('serves schema and ops only', async () => {
    const { app, store, call } = await remoteApp();
    await seed(store, 'prov-1');
    const schema = await app.inject({ method: 'GET', url: '/v1/schema', headers: { host: HOST } });
    expect(schema.statusCode).toBe(200);
    expect(schema.headers['x-board-instance']).toBe(INSTANCE);
    expect(schema.json<{ operations: unknown[] }>().operations.length).toBe(OPERATIONS.length);
    const answers = [schema];
    for (const url of ['/', '/v1/health', '/v1/doctor', '/v1/events', '/v1/tokens/requests']) {
      const response = await app.inject({ method: 'GET', url, headers: { host: HOST } });
      expect(response.statusCode, url).toBe(404);
      expectRefused(response, 'not_found');
      expect(response.headers['x-board-instance']).toBe(INSTANCE);
      answers.push(response);
    }
    for (const url of ['/v1/tokens/requests', '/v1/skills/reload', '/v1/tokens/status']) {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: {
          host: HOST,
          'content-type': 'application/json',
          ...bearer(credential('prov-1')),
        },
        payload: '{}',
      });
      expect(response.statusCode, url).toBe(404);
      answers.push(response);
    }
    const origin = await call({ ...bearer(credential('prov-1')), origin: 'https://example.test' });
    expect(origin.statusCode).toBe(403);
    answers.push(origin, await call(bearer(credential('prov-1'))));
    expectOk(answers.at(-1) as Response);
    for (const response of answers) expect(noBrowserHeaders(response)).toEqual([]);
  });

  it('checks Host against the bind and hosts with the bound port, over real sockets', async () => {
    const { app, store } = await remoteApp({ remote: { hosts: ['board.tail.test'] } });
    await seed(store, 'prov-1');
    await listenRemoteAgentServer(app, 0);
    const target: Target = targetOf(app);
    const port = String(target.port);
    const post = (host: string) =>
      send(target, {
        path: '/v1/ops/comment.add',
        headers: { host, ...bearer(credential('prov-1')) },
        body: JSON.stringify({ input: { task: 'PROJ-123', text: 'Target v2.' }, key: host }),
      }).answer;
    for (const host of [`127.0.0.1:${port}`, `board.tail.test:${port}`, `BOARD.tail.test:${port}`])
      expect((await post(host)).status, host).toBe(200);
    for (const host of [
      `board.tail.test:${String(target.port + 1)}`,
      `localhost:${port}`,
      `x@127.0.0.1:${port}`,
      '127.0.0.1',
    ]) {
      const answer = await post(host);
      expect(answer.status, host).toBe(403);
      expect(noBrowserHeaders(answer)).toEqual([]);
    }
  });

  it('accepts the documented test vector and refuses it padded', async () => {
    const { store, call, actors } = await remoteApp();
    await seed(store, 'prov-7.worker');
    expectOk(await call(bearer(VECTOR)));
    expect(actors).toEqual(['agent:remote/prov-7.worker']);
    const padded = await call(bearer(`${VECTOR}=`));
    const wrong = await call(bearer(`${VECTOR.slice(0, -1)}B`));
    expect(padded.statusCode).toBe(403);
    expectSameAnswer([padded, wrong]);
    expect(actors).toHaveLength(1);
  });

  it('refuses other identities', async () => {
    const { store, call, actors } = await remoteApp();
    await seed(store, 'prov-1');
    for (const headers of [
      { 'x-board-session': 'prov-1' },
      { 'x-board-session': 'prov-1', ...bearer(credential('prov-1')) },
      { 'x-board-session': ['prov-1', 'prov-1'], ...bearer(credential('prov-1')) },
    ]) {
      const refused = await call(headers);
      expect(refused.statusCode).toBe(403);
      expect(refused.json<{ hint: string }>().hint).toContain('unset SPUR_SESSION');
    }
    // Bearers of other shapes get the one refusal; an approved operator token is checked in
    // packages/daemon/test/remote-agent-module.test.ts.
    expectSameAnswer([
      await call(bearer('operator-secret')),
      await call(bearer('integration-secret-value')),
      await call(bearer(`sbra_${'A'.repeat(38)}`)),
    ]);
    expect(actors).toEqual([]);
  });

  it('limits refused credentials per address and never a valid credential', async () => {
    const { store, call, actors } = await remoteApp({ limits: { addressRefusalsPerMinute: 2 } });
    await seed(store, 'prov-1');
    const refused = () => call(bearer(`${credential('prov-1')}x`));
    expect((await refused()).statusCode).toBe(403);
    expect((await refused()).statusCode).toBe(403);
    const limited = await refused();
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
    expect(limited.headers['connection']).toBe('close');
    for (let index = 0; index < 3; index += 1) expectOk(await call(bearer(credential('prov-1'))));
    expect(actors).toHaveLength(3);
  });

  it('limits concurrent requests per session', async () => {
    const gate = deferred();
    const entered: string[] = [];
    const { store, call } = await remoteApp({
      limits: { sessionConcurrent: 2 },
      runOperation: async (_id, _input, run) => {
        entered.push('run');
        await gate.promise;
        return run();
      },
    });
    await seed(store, 'prov-1');
    await seed(store, 'prov-2');
    const held = [call(bearer(credential('prov-1'))), call(bearer(credential('prov-1')))];
    await vi.waitFor(() => {
      expect(entered).toHaveLength(2);
    });
    const third = await call(bearer(credential('prov-1')));
    expect(third.statusCode).toBe(429);
    expect(third.headers['retry-after']).toBe('1');
    const other = call(bearer(credential('prov-2')));
    await vi.waitFor(() => {
      expect(entered).toHaveLength(3);
    });
    gate.resolve();
    expectOk(await other);
    for (const response of await Promise.all(held)) expectOk(response);
  });

  it('answers a mutation slower than requestTimeoutMs, and one in flight at close', async () => {
    let entered = 0;
    const { app, store, actors } = await remoteApp({
      limits: { requestTimeoutMs: 100, headersTimeoutMs: 100 },
      runOperation: async (_id, _input, run) => {
        entered += 1;
        await new Promise((resolve) => setTimeout(resolve, 2500));
        return run();
      },
    });
    await seed(store, 'prov-1');
    await listenRemoteAgentServer(app, 0);
    const target = targetOf(app);
    const post = (key: string) =>
      send(target, {
        path: '/v1/ops/comment.add',
        headers: bearer(credential('prov-1')),
        body: JSON.stringify({ input: { task: 'PROJ-123', text: 'Target v2.' }, key }),
        timeoutMs: 10_000,
      }).answer;
    const slow = await post('slow-1');
    expect(slow.status, slow.body).toBe(200);
    expect(actors).toHaveLength(1);
    const late = post('slow-2');
    await vi.waitFor(() => {
      expect(entered).toBe(2);
    });
    const closed = app.close();
    const answer = await late;
    expect(answer.status, answer.body).toBe(200);
    await closed;
    expect(actors).toHaveLength(2);
    const commands = await store.db.selectFrom('command').select('key').execute();
    expect(commands.map(({ key }) => key).sort()).toEqual(['slow-1', 'slow-2']);
  }, 15_000);

  it('admits a session before its provider lookup', async () => {
    const gate = deferred();
    const lookups: string[] = [];
    const { call } = await remoteApp({
      limits: { sessionConcurrent: 1 },
      lookupSession: async (id) => {
        lookups.push(id);
        await gate.promise;
        return { project: 'remote', status: 'running' };
      },
    });
    const first = call(bearer(credential('prov-1')));
    await vi.waitFor(() => {
      expect(lookups).toHaveLength(1);
    });
    const second = call(bearer(credential('prov-1')));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(lookups).toHaveLength(1);
    gate.resolve();
    expect((await second).statusCode).toBe(429);
    expectOk(await first);
    expect(lookups).toHaveLength(1);
  });

  it('runs no provider lookup past the session rate', async () => {
    const lookups: string[] = [];
    const { call } = await remoteApp({
      limits: { sessionRequestsPerMinute: 1 },
      lookupSession: (id) => {
        lookups.push(id);
        return Promise.resolve({ project: 'remote', status: 'running' });
      },
    });
    expectOk(await call(bearer(credential('prov-1'))));
    expect((await call(bearer(credential('prov-1')))).statusCode).toBe(429);
    expect(lookups).toEqual(['prov-1']);
  });

  it.each([
    ['the listener drains', 'close', 503],
    ['the daemon is stopping', 'stop', 503],
    ['control: ready and not draining', 'none', 200],
  ] as const)(
    'dispatches no operation once shutdown begins: %s',
    async (_name, signal, expected) => {
      const daemon = { ready: true };
      const ran: string[] = [];
      const { app, store } = await remoteApp({
        ready: () => daemon.ready,
        stopping: () => !daemon.ready,
        runOperation: async (_id, input, run) => {
          const { text } = input as { text: string };
          ran.push(text);
          if (text === 'first') await new Promise((resolve) => setTimeout(resolve, 1500));
          return run();
        },
      });
      // The checkpoint: the late request is past onRequest (identity and admission), its body
      // not yet read.
      const passedOnRequest = deferred();
      app.addHook('preParsing', (request, _reply, payload, done) => {
        if (request.headers['x-test-late'] === '1') passedOnRequest.resolve();
        done(null, payload);
      });
      await seed(store, 'prov-1');
      await listenRemoteAgentServer(app, 0);
      const target = targetOf(app);
      const body = (text: string) =>
        JSON.stringify({ input: { task: 'PROJ-123', text }, key: text });
      // Only the drain row needs an operation in flight: without one the close ends at once.
      const slow =
        signal === 'close'
          ? send(target, {
              path: '/v1/ops/comment.add',
              headers: bearer(credential('prov-1')),
              body: body('first'),
              timeoutMs: 10_000,
            }).answer
          : undefined;
      if (slow !== undefined)
        await vi.waitFor(() => {
          expect(ran).toEqual(['first']);
        });
      const late = body('late');
      const { socket, read } = connect(
        target,
        [
          'POST /v1/ops/comment.add HTTP/1.1',
          `Host: ${target.host}:${String(target.port)}`,
          `Authorization: Bearer ${credential('prov-1')}`,
          'Content-Type: application/json',
          'Connection: close',
          'x-test-late: 1',
          `Content-Length: ${String(Buffer.byteLength(late))}`,
          '',
          '',
        ].join('\r\n'),
      );
      await passedOnRequest.promise;
      const closed = signal === 'close' ? app.close() : undefined;
      if (signal === 'stop') daemon.ready = false;
      // Fastify starts the preClose hooks a few ticks after close().
      if (closed !== undefined) await new Promise((resolve) => setTimeout(resolve, 100));
      socket.write(late);
      const answer = await read;
      expect(answer.text).toMatch(new RegExp(`^HTTP/1\\.1 ${String(expected)} `));
      if (expected === 503) expect(answer.text).toContain('"code":"stopping"');
      expect(ran.filter((text) => text === 'late')).toHaveLength(expected === 200 ? 1 : 0);
      // The one in flight at close still answers.
      if (slow !== undefined) expect((await slow).status).toBe(200);
      await closed;
    },
    15_000,
  );

  it('waits at close for an operation whose client went away', async () => {
    let entered = 0;
    const { app, store, actors } = await remoteApp({
      runOperation: async (_id, _input, run) => {
        entered += 1;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return run();
      },
    });
    await seed(store, 'prov-1');
    await listenRemoteAgentServer(app, 0);
    const gone = send(targetOf(app), {
      path: '/v1/ops/comment.add',
      headers: bearer(credential('prov-1')),
      body: JSON.stringify({ input: { task: 'PROJ-123', text: 'Target v2.' }, key: 'gone' }),
      timeoutMs: 10_000,
    });
    gone.answer.catch(() => undefined);
    await vi.waitFor(() => {
      expect(entered).toBe(1);
    });
    gone.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await app.close();
    // Closed only once the write was in: the daemon may close the store now.
    expect(actors).toHaveLength(1);
    const commands = await store.db.selectFrom('command').select('key').execute();
    expect(commands.map(({ key }) => key)).toEqual(['gone']);
  });

  it("keeps a keep-alive connection's close listeners flat across requests", async () => {
    const { app, store } = await remoteApp();
    await seed(store, 'prov-1');
    const sockets: Socket[] = [];
    app.server.on('connection', (socket: Socket) => sockets.push(socket));
    await listenRemoteAgentServer(app, 0);
    const target = targetOf(app);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const post = (key: string) =>
      new Promise<number>((resolve, reject) => {
        const payload = JSON.stringify({ input: { task: 'PROJ-123', text: 'x' }, key });
        const request = http.request(
          {
            host: target.host,
            port: target.port,
            method: 'POST',
            path: '/v1/ops/comment.add',
            agent,
            headers: {
              host: `${target.host}:${String(target.port)}`,
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(payload)),
              ...bearer(credential('prov-1')),
            },
          },
          (response) => {
            response.resume();
            response.on('end', () => {
              resolve(response.statusCode ?? 0);
            });
          },
        );
        request.on('error', reject);
        request.end(payload);
      });
    const counts: number[] = [];
    try {
      for (let index = 0; index < 6; index += 1) {
        expect(await post(`keep-${String(index)}`)).toBe(200);
        counts.push(sockets[0]?.listenerCount('close') ?? -1);
      }
    } finally {
      agent.destroy();
    }
    expect(sockets).toHaveLength(1);
    expect(new Set(counts.slice(1)).size).toBe(1);
    expect(counts.at(-1)).toBe(counts[0]);
  });
});
