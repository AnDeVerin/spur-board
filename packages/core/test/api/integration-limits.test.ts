import type { Config } from '@spur-board/contracts';
import { describe, expect, it, vi } from 'vitest';
import { listenIntegrationServer, requestToken, type Store } from '../../src/index.ts';
import {
  approvedToken,
  hashOf,
  HOST,
  integrationApp,
  integrationConfig,
  NOW,
  SECRET,
  seededStore,
  type Response,
} from '../support/integration.ts';
import {
  connect,
  deferred,
  send,
  splitAnswer,
  targetOf,
  watchSockets,
  type Target,
} from '../support/integration-sockets.ts';

// Each limit of the integration listener, over real sockets where the socket is the point.

const BEARER = { authorization: `Bearer ${SECRET}` };
/** Slack for Node's connection checks and the event loop on a busy runner. */
const SLACK_MS = 1000;

function withLimits(limits: Partial<Config['integrations']['limits']>): Config {
  const { integrations } = integrationConfig;
  return {
    ...integrationConfig,
    integrations: { ...integrations, limits: { ...integrations.limits, ...limits } },
  };
}

/** A store whose transactions wait for `open()`, so a request holds its slot without a lock. */
function gatedStore(store: Store) {
  let gate = deferred();
  const calls = { count: 0 };
  const gated: Store = {
    db: store.db,
    migration: store.migration,
    close: () => store.close(),
    async transaction(fn) {
      calls.count += 1;
      await gate.promise;
      return store.transaction(fn);
    },
  };
  return {
    store: gated,
    calls,
    open() {
      gate.resolve();
    },
    shut() {
      gate = deferred();
    },
  };
}

/** The seeded board with an approved token, behind the gate. */
async function gatedBoard() {
  const store = await seededStore();
  await approvedToken(store);
  return gatedStore(store);
}

async function listening(app: ReturnType<typeof integrationApp>['app']): Promise<Target> {
  await listenIntegrationServer(app, 0);
  return targetOf(app);
}

const hostOf = (target: Target) => `${target.host}:${String(target.port)}`;
const request = (target: Target) =>
  `POST /v1/ops/status.get HTTP/1.1\r\nHost: ${hostOf(target)}\r\nContent-Type: application/json\r\nContent-Length: 12\r\n\r\n{"input":{}}`;

function expectRateLimited(response: Response, retryAfter: string) {
  expect(response.statusCode, response.body).toBe(429);
  expect(response.headers['retry-after']).toBe(retryAfter);
  expect(response.json()).toMatchObject({ code: 'rate_limited' });
}

const inject = (
  app: ReturnType<typeof integrationApp>['app'],
  authorization = `Bearer ${SECRET}`,
) =>
  app.inject({
    method: 'POST',
    url: '/v1/ops/status.get',
    headers: { host: HOST, 'content-type': 'application/json', authorization },
    payload: '{"input":{}}',
  });

describe('connections', () => {
  it('answers a connection past the cap with a raw 429 and serves again once a slot frees', async () => {
    const store = await seededStore();
    await approvedToken(store);
    const logConnectionLimit = vi.fn();
    const { app, clock } = integrationApp(store, {
      // Long timeouts, so the held sockets are not closed mid-test.
      config: withLimits({ connections: 2, headersTimeoutMs: 10_000, requestTimeoutMs: 10_000 }),
      logConnectionLimit,
    });
    const target = await listening(app);
    const seen = watchSockets(app);
    const held = [connect(target), connect(target)];
    await vi.waitFor(
      () => {
        expect(seen.opened()).toBe(2);
      },
      { interval: 10 },
    );

    const refused = await connect(target, request(target)).read;
    expect(refused.error).toBeUndefined();
    const { head, body } = splitAnswer(refused.text);
    expect(head).toMatch(/^http\/1\.1 429 /);
    expect(head).toContain('\r\nretry-after: 1');
    expect(head).toContain('\r\nconnection: close');
    expect(body).toMatchObject({ code: 'rate_limited', status: 429 });
    await connect(target).read;
    await connect(target).read;
    expect(logConnectionLimit.mock.calls).toEqual([[{ limit: 2, refused: 1 }]]);
    clock.at += 60_000;
    await connect(target).read;
    expect(logConnectionLimit.mock.calls).toEqual([
      [{ limit: 2, refused: 1 }],
      [{ limit: 2, refused: 3 }],
    ]);

    await vi.waitFor(
      () => {
        expect(seen.closed()).toBe(seen.opened() - 2);
      },
      { interval: 10 },
    );
    held[0]?.socket.destroy();
    await vi.waitFor(
      () => {
        expect(seen.closed()).toBe(seen.opened() - 1);
      },
      { interval: 10 },
    );
    const served = await send(target, { headers: BEARER }).answer;
    expect(served.status, served.body).toBe(200);

    // Fill the cap again, then leave an over-cap socket that never reads its answer.
    connect(target);
    await vi.waitFor(
      () => {
        expect(seen.opened() - seen.closed()).toBe(2);
      },
      { interval: 10 },
    );
    const lingering = connect(target);
    lingering.socket.pause();
    await vi.waitFor(
      () => {
        expect(seen.opened() - seen.closed()).toBe(3);
      },
      { interval: 10 },
    );
    const started = Date.now();
    await app.close();
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('closes idle and header-dribbling sockets after headersTimeoutMs', async () => {
    // requestTimeoutMs far past the bound below, so only the header timeout can meet it.
    const { app } = integrationApp(await seededStore(), {
      config: withLimits({ headersTimeoutMs: 300, requestTimeoutMs: 5000 }),
    });
    const target = await listening(app);
    const started = Date.now();
    const idle = connect(target);
    const dribbling = connect(target, 'POST /v1/ops/status.get HTTP/1.1\r\n');
    const timer = setInterval(() => dribbling.socket.write('x-dribble: 1\r\n'), 50);
    try {
      for (const { read } of [idle, dribbling]) {
        const { text, at } = await read;
        expect(text).toMatch(/^HTTP\/1\.1 408 /);
        expect(at - started).toBeLessThan(300 + SLACK_MS);
      }
    } finally {
      clearInterval(timer);
    }
  });

  it('closes a dribbled body after requestTimeoutMs', async () => {
    const store = await seededStore();
    await approvedToken(store);
    const { app, logError } = integrationApp(store, {
      config: withLimits({ headersTimeoutMs: 300, requestTimeoutMs: 600 }),
    });
    const target = await listening(app);
    const started = Date.now();
    const dribbling = connect(
      target,
      `POST /v1/ops/status.get HTTP/1.1\r\nHost: ${hostOf(target)}\r\nAuthorization: Bearer ${SECRET}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`,
    );
    const timer = setInterval(() => dribbling.socket.write(' '), 50);
    try {
      const { text, at } = await dribbling.read;
      expect(text).toMatch(/^HTTP\/1\.1 408 /);
      expect(at - started).toBeLessThan(600 + SLACK_MS);
    } finally {
      clearInterval(timer);
    }
    expect(logError).not.toHaveBeenCalled();
  });

  it('keeps store writes and later requests going while slow sockets fill every slot', async () => {
    const store = await seededStore();
    await approvedToken(store);
    const { app } = integrationApp(store, {
      config: withLimits({ connections: 2, headersTimeoutMs: 300, requestTimeoutMs: 600 }),
    });
    const target = await listening(app);
    const seen = watchSockets(app);
    const slow = [connect(target), connect(target, 'POST /v1/ops/status.get HTTP/1.1\r\n')];
    await vi.waitFor(
      () => {
        expect(seen.opened()).toBe(2);
      },
      { interval: 10 },
    );
    await expect(
      requestToken(
        store,
        integrationConfig,
        { name: 'other', folder: 'workspace/other', host: 'local', hash: hashOf('other-secret') },
        new Date(NOW),
      ),
    ).resolves.toBeDefined();
    for (const { read } of slow) await read;
    await vi.waitFor(
      () => {
        expect(seen.closed()).toBe(2);
      },
      { interval: 10 },
    );
    const served = await send(target, { headers: BEARER }).answer;
    expect(served.status, served.body).toBe(200);
  });
});

/**
 * One keep-alive request on its own raw connection: the answer's head, and whether the server
 * closed the connection within `waitMs` after answering.
 */
async function keepAliveCall(target: Target, bearer: string, waitMs = 300) {
  const { socket, read } = connect(
    target,
    `POST /v1/ops/status.get HTTP/1.1\r\nHost: ${hostOf(target)}\r\nAuthorization: Bearer ${bearer}\r\nContent-Type: application/json\r\nContent-Length: 12\r\n\r\n{"input":{}}`,
  );
  let text = '';
  socket.on('data', (chunk: string) => (text += chunk));
  await vi.waitFor(
    () => {
      expect(text).toContain('\r\n\r\n');
    },
    { interval: 10 },
  );
  const closed = await Promise.race([
    read.then(() => true),
    new Promise<boolean>((resolve) =>
      setTimeout(() => {
        resolve(false);
      }, waitMs),
    ),
  ]);
  socket.destroy();
  const head = (text.split('\r\n\r\n')[0] ?? '').toLowerCase();
  return { head, closed };
}

describe('requests', () => {
  it('closes the connection after a token or source 429 and keeps it after a 200', async () => {
    const store = await seededStore();
    await approvedToken(store);
    const { app } = integrationApp(store, {
      config: withLimits({ integrationRequestsPerMinute: 1, sourceRequestsPerMinute: 1 }),
    });
    const target = await listening(app);
    const served = await keepAliveCall(target, SECRET);
    expect(served.head).toMatch(/^http\/1\.1 200 /);
    expect(served.head).toContain('\r\nconnection: keep-alive');
    expect(served.closed).toBe(false);
    for (const bearer of [SECRET, 'wrong-1', 'wrong-2']) {
      const answer = await keepAliveCall(target, bearer);
      if (bearer === 'wrong-1') {
        // The source's first refused bearer is a plain 403 and keeps the connection.
        expect(answer.head).toMatch(/^http\/1\.1 403 /);
        expect(answer.closed).toBe(false);
        continue;
      }
      expect(answer.head, bearer).toMatch(/^http\/1\.1 429 /);
      expect(answer.head).toContain('\r\nretry-after: ');
      expect(answer.head).toContain('\r\nconnection: close');
      expect(answer.closed, bearer).toBe(true);
    }
  });

  it('answers 500 unexpected past requestTimeoutMs and frees the slot', async () => {
    const gate = await gatedBoard();
    const { app, logError } = integrationApp(gate.store, {
      config: withLimits({ headersTimeoutMs: 300, requestTimeoutMs: 600 }),
      verifyToken: () => Promise.resolve({ name: 'watcher' }),
    });
    const target = await listening(app);
    const started = Date.now();
    const late = await send(target, { headers: BEARER }).answer;
    expect(late.status, late.body).toBe(500);
    expect(JSON.parse(late.body)).toMatchObject({ code: 'unexpected' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(600);
    expect(Date.now() - started).toBeLessThan(600 + SLACK_MS);
    expect(logError).toHaveBeenCalledOnce();

    const pending = [send(target, { headers: BEARER }), send(target, { headers: BEARER })];
    await vi.waitFor(
      () => {
        expect(gate.calls.count).toBe(3);
      },
      { interval: 10 },
    );
    gate.open();
    for (const { answer } of pending) expect((await answer).status).toBe(200);
  });

  it('refuses a body over bodyBytes as usage', async () => {
    const store = await seededStore();
    await approvedToken(store);
    const { app } = integrationApp(store, { config: withLimits({ bodyBytes: 16_384 }) });
    const response = await app.inject({
      method: 'POST',
      url: '/v1/ops/status.get',
      headers: { host: HOST, 'content-type': 'application/json', ...BEARER },
      payload: JSON.stringify({ input: {}, key: 'x'.repeat(20 * 1024) }),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'usage', hint: 'Send a smaller JSON body.' });
  });

  it('limits the requests per minute of each token on its own', async () => {
    const store = await seededStore();
    await approvedToken(store);
    await approvedToken(store, { name: 'other', secret: 'other-secret' });
    const { app, clock, logRequest } = integrationApp(store, {
      config: withLimits({ integrationRequestsPerMinute: 60 }),
    });
    for (let index = 0; index < 60; index += 1) {
      expect((await inject(app)).statusCode).toBe(200);
      if (index % 20 === 0) expect((await inject(app, 'Bearer other-secret')).statusCode).toBe(200);
    }
    expectRateLimited(await inject(app), '1');
    expect(logRequest).toHaveBeenLastCalledWith(expect.objectContaining({ status: 429 }));
    expect(JSON.stringify(logRequest.mock.calls)).not.toContain(SECRET);
    expect((await inject(app, 'Bearer other-secret')).statusCode).toBe(200);
    clock.at += 1000;
    expect((await inject(app)).statusCode).toBe(200);
    expect((await inject(app, 'Bearer other-secret')).statusCode).toBe(200);
  });

  it('answers a third concurrent request of a token with 429 and takes no slot', async () => {
    const gate = await gatedBoard();
    const { app } = integrationApp(gate.store, {
      verifyToken: () => Promise.resolve({ name: 'watcher' }),
    });
    const target = await listening(app);
    const pending = [send(target, { headers: BEARER }), send(target, { headers: BEARER })];
    await vi.waitFor(
      () => {
        expect(gate.calls.count).toBe(2);
      },
      { interval: 10 },
    );
    const third = await send(target, { headers: BEARER }).answer;
    expect(third.status, third.body).toBe(429);
    expect(third.headers['retry-after']).toBe('1');
    expect(JSON.parse(third.body)).toMatchObject({ code: 'rate_limited' });
    expect(gate.calls.count).toBe(2);
    gate.open();
    for (const { answer } of pending) expect((await answer).status).toBe(200);
    expect((await send(target, { headers: BEARER }).answer).status).toBe(200);
  });

  it('limits refused bearers per source, and never a valid token from it', async () => {
    const store = await seededStore();
    await approvedToken(store);
    const { app } = integrationApp(store, {
      config: withLimits({ sourceRequestsPerMinute: 3 }),
    });
    for (const bearer of ['Bearer wrong-1', 'Bearer wrong-2', 'Bearer wrong-3'])
      expect((await inject(app, bearer)).json()).toMatchObject({ code: 'forbidden' });
    const limited = await inject(app, 'Bearer wrong-4');
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(limited.json()).toMatchObject({ code: 'rate_limited' });
    const valid = await inject(app);
    expect(valid.statusCode).toBe(200);
    expect(valid.body).not.toContain('rate_limited');
  });

  it.each(['in the operation', 'in the bearer check'])(
    'frees the slot of a client that goes away %s',
    async (where) => {
      const gate = await gatedBoard();
      const checked = deferred<{ name: string }>();
      let first = where === 'in the bearer check';
      const { app } = integrationApp(gate.store, {
        verifyToken: () => {
          if (!first) return Promise.resolve({ name: 'watcher' });
          first = false;
          return checked.promise;
        },
      });
      const target = await listening(app);
      const seen = watchSockets(app);
      const gone = send(target, { headers: BEARER });
      gone.answer.catch(() => {});
      await vi.waitFor(
        () => {
          expect(seen.opened()).toBe(1);
        },
        { interval: 10 },
      );
      if (where === 'in the operation')
        await vi.waitFor(
          () => {
            expect(gate.calls.count).toBe(1);
          },
          { interval: 10 },
        );
      gone.abort();
      await vi.waitFor(
        () => {
          expect(seen.closed()).toBe(1);
        },
        { interval: 10 },
      );
      checked.resolve({ name: 'watcher' });
      const before = gate.calls.count;

      const pending = [send(target, { headers: BEARER }), send(target, { headers: BEARER })];
      await vi.waitFor(
        () => {
          expect(gate.calls.count).toBe(before + 2);
        },
        { interval: 10 },
      );
      gate.open();
      for (const { answer } of pending) expect((await answer).status).toBe(200);
    },
  );

  it('frees the slots of pipelined requests whose connection goes away', async () => {
    const gate = await gatedBoard();
    const { app } = integrationApp(gate.store, {
      verifyToken: () => Promise.resolve({ name: 'watcher' }),
    });
    const target = await listening(app);
    const seen = watchSockets(app);
    // Two admitted requests on one connection: the second answer queues behind the first.
    const call = `POST /v1/ops/status.get HTTP/1.1\r\nHost: ${hostOf(target)}\r\nAuthorization: Bearer ${SECRET}\r\nContent-Type: application/json\r\nContent-Length: 12\r\n\r\n{"input":{}}`;
    const gone = connect(target, call + call);
    await vi.waitFor(
      () => {
        expect(gate.calls.count).toBe(2);
      },
      { interval: 10 },
    );
    gone.socket.destroy();
    await vi.waitFor(
      () => {
        expect(seen.closed()).toBe(1);
      },
      { interval: 10 },
    );

    const pending = [send(target, { headers: BEARER }), send(target, { headers: BEARER })];
    await vi.waitFor(
      () => {
        expect(gate.calls.count).toBe(4);
      },
      { interval: 10 },
    );
    gate.open();
    for (const { answer } of pending) expect((await answer).status).toBe(200);
  });
});
