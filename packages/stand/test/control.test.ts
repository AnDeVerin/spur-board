import { request } from 'node:http';
import { connect } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  callLocal,
  MAX_SHIFT_MS,
  MAX_WAIT_MS,
  startControl,
  type Control,
  type RouteResult,
} from '../src/control.ts';

const TOKEN = 'control-token';

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function post(control: Control, path: string, init: { signal?: AbortSignal } = {}) {
  return fetch(`${control.url}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: path === '/wait' ? JSON.stringify({ condition: 'x', timeoutMs: 60_000 }) : '{}',
    ...init,
  });
}

/** A raw request, so the test sets Host and Origin itself. */
function raw(control: Control, headers: Record<string, string>, path = '/reset'): Promise<number> {
  const url = new URL(`${control.url}${path}`);
  return new Promise((resolve, reject) => {
    const req = request(
      { host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end('{}');
  });
}

/** The routes a test does not exercise. */
const unused = {
  seed: vi.fn(),
  clock: vi.fn(),
  fake: vi.fn(),
  violations: vi.fn(),
  slackOutbox: vi.fn(),
  slackClick: vi.fn(),
  slackPost: vi.fn(),
  demo: vi.fn(),
};

let control: Control | undefined;

afterEach(async () => {
  await control?.close();
  control = undefined;
});

describe('control endpoint', () => {
  it('rejects a missing or wrong token, a foreign Host and an Origin before any route runs', async () => {
    const reset = vi.fn(() => Promise.resolve({ status: 200, body: {} }));
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll: vi.fn(), reset },
    });
    const port = new URL(control.url).port;
    const host = `127.0.0.1:${port}`;
    expect(await raw(control, { host })).toBe(401);
    expect(await raw(control, { host, authorization: 'Bearer wrong' })).toBe(401);
    expect(
      await raw(control, { host: `localhost:${port}`, authorization: `Bearer ${TOKEN}` }),
    ).toBe(403);
    expect(
      await raw(control, { host, authorization: `Bearer ${TOKEN}`, origin: 'http://evil' }),
    ).toBe(403);
    expect(reset).not.toHaveBeenCalled();
    expect(await raw(control, { host, authorization: `Bearer ${TOKEN}` })).toBe(200);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it.each(['/fake/slack/outbox', '/fake/slack/click', '/fake/slack/post'])(
    'rejects a missing token, a foreign Host and an Origin on %s',
    async (path) => {
      const slackOutbox = vi.fn(() => Promise.resolve({ status: 200, body: {} }));
      const slackClick = vi.fn(() => Promise.resolve({ status: 200, body: {} }));
      const slackPost = vi.fn(() => Promise.resolve({ status: 200, body: {} }));
      control = await startControl({
        token: TOKEN,
        routes: {
          ...unused,
          wait: vi.fn(),
          poll: vi.fn(),
          reset: vi.fn(),
          slackOutbox,
          slackClick,
          slackPost,
        },
      });
      const port = new URL(control.url).port;
      const host = `127.0.0.1:${port}`;
      const authorization = `Bearer ${TOKEN}`;
      expect(await raw(control, { host }, path)).toBe(401);
      expect(await raw(control, { host, authorization: 'Bearer wrong' }, path)).toBe(401);
      expect(await raw(control, { host: `localhost:${port}`, authorization }, path)).toBe(403);
      expect(await raw(control, { host, authorization, origin: 'http://evil' }, path)).toBe(403);
      expect(slackOutbox).not.toHaveBeenCalled();
      expect(slackClick).not.toHaveBeenCalled();
      expect(slackPost).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['no fields', {}],
    ['a zero message', { message: 0, button: 'b' }],
    ['a negative message', { message: -1, button: 'b' }],
    ['a fractional message', { message: 1.5, button: 'b' }],
    ['a string message', { message: '1', button: 'b' }],
    ['no button', { message: 1 }],
    ['an empty button', { message: 1, button: '' }],
    ['a numeric button', { message: 1, button: 2 }],
    ['non-string text', { message: 1, button: 'answer', text: 1 }],
  ])('answers 400 to a click with %s', async (_name, body) => {
    const slackClick = vi.fn(() => Promise.resolve({ status: 200, body: {} }));
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll: vi.fn(), reset: vi.fn(), slackClick },
    });
    const response = await fetch(`${control.url}/fake/slack/click`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(400);
    expect(slackClick).not.toHaveBeenCalled();
  });

  it('passes a valid click to its route', async () => {
    const slackClick = vi.fn(() => Promise.resolve({ status: 200, body: { ok: true } }));
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll: vi.fn(), reset: vi.fn(), slackClick },
    });
    const click = (body: unknown) =>
      fetch(`${control?.url ?? ''}/fake/slack/click`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await click({ message: 2, button: 'answer', text: 'Yes.' })).status).toBe(200);
    expect((await click({ message: 1, button: 'item:1:close' })).status).toBe(200);
    expect(slackClick.mock.calls).toEqual([
      [{ message: 2, button: 'answer', text: 'Yes.' }],
      [{ message: 1, button: 'item:1:close' }],
    ]);
  });

  it('passes a post with text to its route and answers 400 without text', async () => {
    const slackPost = vi.fn(() => Promise.resolve({ status: 200, body: { ok: true, message: 3 } }));
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll: vi.fn(), reset: vi.fn(), slackPost },
    });
    const post = (body: unknown) =>
      fetch(`${control?.url ?? ''}/fake/slack/post`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await post({})).status).toBe(400);
    expect((await post({ text: 1 })).status).toBe(400);
    const posted = await post({ text: '@cur hello' });
    expect(posted.status).toBe(200);
    expect(await posted.json()).toEqual({ ok: true, message: 3 });
    expect(slackPost.mock.calls).toEqual([[{ text: '@cur hello' }]]);
  });

  it('queues a click behind a reset and answers the outbox beside it', async () => {
    const pending = deferred<RouteResult>();
    const reset = vi.fn(() => pending.promise);
    const slackOutbox = vi.fn(() => Promise.resolve({ status: 200, body: {} }));
    const slackClick = vi.fn(() => Promise.resolve({ status: 200, body: {} }));
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll: vi.fn(), reset, slackOutbox, slackClick },
    });
    const running = post(control, '/reset');
    await vi.waitFor(() => {
      expect(reset).toHaveBeenCalled();
    });
    const clicking = fetch(`${control.url}/fake/slack/click`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 1, button: 'b' }),
    });
    expect((await post(control, '/fake/slack/outbox')).status).toBe(200);
    // The click is queued: give its request time to arrive, then check it has not run.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(slackClick).not.toHaveBeenCalled();
    pending.resolve({ status: 200, body: {} });
    expect((await running).status).toBe(200);
    expect((await clicking).status).toBe(200);
    expect(slackClick).toHaveBeenCalledTimes(1);
  });

  it('queues seed behind a reset and checks its body', async () => {
    const pending = deferred<RouteResult>();
    const reset = vi.fn(() => pending.promise);
    const seed = vi.fn(() => Promise.resolve({ status: 200, body: { seeded: true } }));
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll: vi.fn(), reset, seed },
    });
    const seedBody = (body: string) =>
      fetch(`${control?.url ?? ''}/seed`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body,
      });
    for (const body of ['{}', '{"scenario":""}', '{"scenario":1}'])
      expect((await seedBody(body)).status, body).toBe(400);
    expect(seed).not.toHaveBeenCalled();

    const running = post(control, '/reset');
    await vi.waitFor(() => {
      expect(reset).toHaveBeenCalled();
    });
    const seeding = seedBody('{"scenario":"empty"}');
    // The seed is queued: give its request time to arrive, then check it has not run.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seed).not.toHaveBeenCalled();
    pending.resolve({ status: 200, body: {} });
    expect((await running).status).toBe(200);
    const seeded = await seeding;
    expect(seeded.status).toBe(200);
    expect(await seeded.json()).toEqual({ seeded: true });
    expect(seed).toHaveBeenCalledExactlyOnceWith({ scenario: 'empty' });
  });

  it('queues demo next and reset behind a reset, answers demo status beside it and checks the verb', async () => {
    const pending = deferred<RouteResult>();
    const reset = vi.fn(() => pending.promise);
    const demo = vi.fn((body: { verb: string }) =>
      Promise.resolve({ status: 200, body: { verb: body.verb } }),
    );
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll: vi.fn(), reset, demo },
    });
    const demoBody = (body: string, signal?: AbortSignal) =>
      fetch(`${control?.url ?? ''}/demo`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body,
        ...(signal === undefined ? {} : { signal }),
      });
    for (const body of ['{}', '{"verb":"jump"}', '{"verb":1}'])
      expect((await demoBody(body)).status, body).toBe(400);
    expect(demo).not.toHaveBeenCalled();

    const running = post(control, '/reset');
    let stepping: Promise<Response>;
    let resetting: Promise<Response>;
    try {
      await vi.waitFor(() => {
        expect(reset).toHaveBeenCalled();
      });
      stepping = demoBody('{"verb":"next"}');
      resetting = demoBody('{"verb":"reset"}');
      // Bounded: a status queued by mistake would wait behind the held reset and fail here.
      const shown = await demoBody('{"verb":"status"}', AbortSignal.timeout(2_000));
      expect(await shown.json()).toEqual({ verb: 'status' });
      // next and reset are queued: give their requests time to arrive, then check neither ran.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(demo).toHaveBeenCalledExactlyOnceWith({ verb: 'status' });
    } finally {
      // Released even after a failure, so afterEach's close does not wait on the queue.
      pending.resolve({ status: 200, body: {} });
    }
    expect((await running).status).toBe(200);
    expect(await (await stepping).json()).toEqual({ verb: 'next' });
    expect(await (await resetting).json()).toEqual({ verb: 'reset' });
    // Status ran first, beside the reset; next and reset reach the queue in the order their
    // bodies finish arriving, so only their set is fixed.
    const verbs = demo.mock.calls.map(([body]) => body.verb);
    expect(verbs[0]).toBe('status');
    expect(verbs.slice(1).sort()).toEqual(['next', 'reset']);
  });

  it('forwards a reset product version and refuses an invalid one', async () => {
    const reset = vi.fn(() => Promise.resolve({ status: 200, body: {} }));
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll: vi.fn(), reset },
    });
    const resetBody = (body: string) =>
      fetch(`${control?.url ?? ''}/reset`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body,
      });
    for (const body of [
      '{"version":""}',
      '{"version":1}',
      '{"version":"9.9 9"}',
      `{"version":"${'9'.repeat(65)}"}`,
    ])
      expect((await resetBody(body)).status, body).toBe(400);
    expect(reset).not.toHaveBeenCalled();
    expect((await resetBody('{"version":"9.9.9-rc.1+b"}')).status).toBe(200);
    expect((await resetBody('{}')).status).toBe(200);
    expect(reset.mock.calls).toEqual([[{ version: '9.9.9-rc.1+b' }], [{}]]);
  });

  it('rejects a missing token, a foreign Host and an Origin on /clock', async () => {
    const clock = vi.fn(() => Promise.resolve({ status: 200, body: {} }));
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll: vi.fn(), reset: vi.fn(), clock },
    });
    const port = new URL(control.url).port;
    const host = `127.0.0.1:${port}`;
    const authorization = `Bearer ${TOKEN}`;
    expect(await raw(control, { host }, '/clock')).toBe(401);
    expect(await raw(control, { host, authorization: 'Bearer wrong' }, '/clock')).toBe(401);
    expect(await raw(control, { host: `localhost:${port}`, authorization }, '/clock')).toBe(403);
    expect(await raw(control, { host, authorization, origin: 'http://evil' }, '/clock')).toBe(403);
    expect(clock).not.toHaveBeenCalled();
  });

  it.each([
    ['no shiftMs', {}],
    ['a zero shift', { shiftMs: 0 }],
    ['a negative shift', { shiftMs: -1 }],
    ['a fractional shift', { shiftMs: 1.5 }],
    ['a string shift', { shiftMs: '1' }],
    ['a shift over the cap', { shiftMs: MAX_SHIFT_MS + 1 }],
  ])('answers 400 to a clock with %s', async (_name, body) => {
    const clock = vi.fn(() => Promise.resolve({ status: 200, body: {} }));
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll: vi.fn(), reset: vi.fn(), clock },
    });
    const response = await fetch(`${control.url}/clock`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(400);
    expect(clock).not.toHaveBeenCalled();
  });

  it('queues clock behind a reset and passes its shift', async () => {
    const pending = deferred<RouteResult>();
    const reset = vi.fn(() => pending.promise);
    const clock = vi.fn(() => Promise.resolve({ status: 200, body: { offsetMs: 180_000 } }));
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll: vi.fn(), reset, clock },
    });
    const running = post(control, '/reset');
    await vi.waitFor(() => {
      expect(reset).toHaveBeenCalled();
    });
    const shifting = fetch(`${control.url}/clock`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ shiftMs: 180_000 }),
    });
    // The clock is queued: give its request time to arrive, then check it has not run.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(clock).not.toHaveBeenCalled();
    pending.resolve({ status: 200, body: {} });
    expect((await running).status).toBe(200);
    const shifted = await shifting;
    expect(shifted.status).toBe(200);
    expect(await shifted.json()).toEqual({ offsetMs: 180_000 });
    expect(clock).toHaveBeenCalledExactlyOnceWith({ shiftMs: 180_000 });
  });

  it('answers 404 to an unknown route and 413 to a large body', async () => {
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll: vi.fn(), reset: vi.fn() },
    });
    const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
    expect((await fetch(`${control.url}/nope`, { method: 'POST', headers })).status).toBe(404);
    const big = await fetch(`${control.url}/poll`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ source: 'x'.repeat(70_000) }),
    });
    expect(big.status).toBe(413);
  });

  it('runs reset beside a pending wait and serialises resets', async () => {
    const calls: string[] = [];
    const first = deferred<RouteResult>();
    let resets = 0;
    control = await startControl({
      token: TOKEN,
      routes: {
        ...unused,
        wait: (_body, signal) =>
          new Promise((resolve) => {
            calls.push('wait');
            signal.addEventListener('abort', () => {
              resolve({ status: 504, body: {} });
            });
          }),
        poll: vi.fn(),
        reset: () => {
          resets += 1;
          const n = resets;
          calls.push(`reset ${String(n)} start`);
          if (n === 1)
            return first.promise.then((result) => {
              calls.push('reset 1 end');
              return result;
            });
          calls.push(`reset ${String(n)} end`);
          return Promise.resolve({ status: 200, body: { n } });
        },
      },
    });
    const closeWait = new AbortController();
    const waiting = post(control, '/wait', { signal: closeWait.signal }).catch(() => undefined);
    await vi.waitFor(() => {
      expect(calls).toContain('wait');
    });

    const one = post(control, '/reset');
    await vi.waitFor(() => {
      expect(calls).toContain('reset 1 start');
    });
    const two = post(control, '/reset');
    // The second reset is queued: give its request time to arrive, then check it has not run.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls).not.toContain('reset 2 start');

    first.resolve({ status: 200, body: { n: 1 } });
    expect((await one).status).toBe(200);
    expect((await two).status).toBe(200);
    expect(calls).toEqual(['wait', 'reset 1 start', 'reset 1 end', 'reset 2 start', 'reset 2 end']);

    closeWait.abort();
    await waiting;
  });

  it('answers 503 once close has begun and awaits the queued reset', async () => {
    const pending = deferred<RouteResult>();
    const reset = vi.fn(() => pending.promise);
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll: vi.fn(), reset },
    });
    const running = post(control, '/reset');
    await vi.waitFor(() => {
      expect(reset).toHaveBeenCalled();
    });
    let closed = false;
    const closing = control.close().then(() => {
      closed = true;
    });
    expect((await post(control, '/poll')).status).toBe(503);
    expect(closed).toBe(false);
    pending.resolve({ status: 200, body: {} });
    expect((await running).status).toBe(200);
    await closing;
    expect(closed).toBe(true);
  });

  it('applies the auth checks to the fake and violations routes', async () => {
    const fake = vi.fn(() => Promise.resolve({ status: 200, body: {} }));
    const violations = vi.fn(() => Promise.resolve({ status: 200, body: {} }));
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll: vi.fn(), reset: vi.fn(), fake, violations },
    });
    for (const path of ['/fake', '/violations']) {
      const denied = await fetch(`${control.url}${path}`, { method: 'POST', body: '{}' });
      expect(denied.status).toBe(401);
    }
    expect(fake).not.toHaveBeenCalled();
    expect(violations).not.toHaveBeenCalled();
  });

  it('checks the fake body and passes system, verb and args through the queue', async () => {
    const calls: string[] = [];
    const first = deferred<RouteResult>();
    const fake = vi.fn((body: unknown) => {
      calls.push(`fake ${JSON.stringify(body)}`);
      return Promise.resolve({ status: 200, body: {} });
    });
    control = await startControl({
      token: TOKEN,
      routes: {
        ...unused,
        wait: vi.fn(),
        poll: vi.fn(),
        reset: () => {
          calls.push('reset');
          return first.promise;
        },
        fake,
        violations: () => {
          calls.push('violations');
          return Promise.resolve({ status: 409, body: { total: 1 } });
        },
      },
    });
    const url = control.url;
    const call = (path: string, body: string) =>
      fetch(`${url}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body,
      });
    expect((await call('/fake', '{"system":"spur"}')).status).toBe(400);
    expect((await call('/fake', '{"verb":"clear"}')).status).toBe(400);
    expect(fake).not.toHaveBeenCalled();

    const reset = post(control, '/reset');
    await vi.waitFor(() => {
      expect(calls).toContain('reset');
    });
    const queued = call('/fake', '{"system":"spur","verb":"session","args":{"id":"s1"}}');
    // A reset replaces the fake provider too, so its verbs wait in the same queue.
    const provider = call('/fake', '{"system":"provider","verb":"inspect"}');
    // Violations runs outside the queue, so it answers while the reset still holds it.
    expect((await call('/violations', '{}')).status).toBe(409);
    expect(fake).not.toHaveBeenCalled();

    first.resolve({ status: 200, body: {} });
    expect((await reset).status).toBe(200);
    expect((await queued).status).toBe(200);
    expect((await provider).status).toBe(200);
    expect(calls).toEqual([
      'reset',
      'violations',
      'fake {"system":"spur","verb":"session","args":{"id":"s1"}}',
      'fake {"system":"provider","verb":"inspect","args":{}}',
    ]);
  });

  it('rejects a non-finite wait timeout and clamps a long one', async () => {
    const asked: number[] = [];
    control = await startControl({
      token: TOKEN,
      routes: {
        ...unused,
        wait: (body) => {
          asked.push(body.timeoutMs);
          return Promise.resolve({ status: 200, body: {} });
        },
        poll: vi.fn(),
        reset: vi.fn(),
      },
    });
    const wait = (raw: string) =>
      fetch(`${control?.url ?? ''}/wait`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: raw,
      });
    expect((await wait('{"condition":"x","timeoutMs":1e309}')).status).toBe(400);
    expect((await wait('{"condition":"x","timeoutMs":10000000}')).status).toBe(200);
    expect(asked).toEqual([MAX_WAIT_MS]);
  });

  it('answers a GitHub /fake beside a held poll, passing its body through', async () => {
    const held = deferred<RouteResult>();
    const poll = vi.fn(() => held.promise);
    const fake = vi.fn(() => Promise.resolve({ status: 200, body: { ok: 1 } }));
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll, reset: vi.fn(), fake },
    });
    const polling = post(control, '/poll');
    await vi.waitFor(() => {
      expect(poll).toHaveBeenCalled();
    });
    const answer = await fetch(`${control.url}/fake`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ system: 'github', verb: 'fail', args: { mode: 'clear' } }),
    });
    expect(answer.status).toBe(200);
    expect(fake).toHaveBeenCalledWith({
      system: 'github',
      verb: 'fail',
      args: { mode: 'clear' },
    });
    held.resolve({ status: 200, body: {} });
    expect((await polling).status).toBe(200);
  });

  it('passes a poll timeout through, clamps a long one and rejects a bad one', async () => {
    const asked: unknown[] = [];
    control = await startControl({
      token: TOKEN,
      routes: {
        ...unused,
        wait: vi.fn(),
        poll: (body) => {
          asked.push(body);
          return Promise.resolve({ status: 200, body: {} });
        },
        reset: vi.fn(),
      },
    });
    const poll = (raw: string) =>
      fetch(`${control?.url ?? ''}/poll`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: raw,
      });
    expect((await poll('{}')).status).toBe(200);
    expect((await poll('{"source":"s","timeoutMs":5}')).status).toBe(200);
    expect((await poll('{"timeoutMs":10000000}')).status).toBe(200);
    expect((await poll('{"timeoutMs":-1}')).status).toBe(400);
    expect((await poll('{"timeoutMs":"5"}')).status).toBe(400);
    expect(asked).toEqual([{}, { source: 's', timeoutMs: 5 }, { timeoutMs: MAX_WAIT_MS }]);
  });

  it('drops a request whose body is still arriving when close begins', async () => {
    const reset = vi.fn(() => Promise.resolve({ status: 200, body: {} }));
    let reading: () => void = () => undefined;
    const bodyRead = new Promise<void>((resolve) => {
      reading = resolve;
    });
    control = await startControl({
      token: TOKEN,
      routes: { ...unused, wait: vi.fn(), poll: vi.fn(), reset },
      onBodyRead: () => {
        reading();
      },
    });
    const url = new URL(`${control.url}/reset`);
    const req = request({
      host: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      headers: {
        host: url.host,
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        'content-length': '100',
      },
    });
    const failed = new Promise<unknown>((resolve) => {
      req.on('error', resolve);
      req.on('response', (response) => {
        response.resume();
        resolve(response.statusCode);
      });
    });
    req.write('{');
    // The server is inside the body read when close begins.
    await bodyRead;
    await control.close();
    expect(await failed).not.toBe(200);
    expect(reset).not.toHaveBeenCalled();
  });

  it('drops a connection whose client stops reading the answer once the flush bound passes', async () => {
    let answered: () => void = () => undefined;
    const answering = new Promise<void>((resolve) => {
      answered = resolve;
    });
    control = await startControl({
      token: TOKEN,
      routes: {
        ...unused,
        wait: () => {
          answered();
          // Far larger than the socket buffers, so it cannot flush to a client that reads nothing.
          return Promise.resolve({
            status: 504,
            body: { diagnostics: 'x'.repeat(32 * 1024 * 1024) },
          });
        },
        poll: vi.fn(),
        reset: vi.fn(),
      },
    });
    const url = new URL(control.url);
    const body = JSON.stringify({ condition: 'x', timeoutMs: 1 });
    const socket = connect(Number(url.port), '127.0.0.1');
    socket.on('error', () => undefined);
    socket.pause();
    socket.write(
      [
        'POST /wait HTTP/1.1',
        `host: ${url.host}`,
        `authorization: Bearer ${TOKEN}`,
        'content-type: application/json',
        `content-length: ${String(body.length)}`,
        '',
        body,
      ].join('\r\n'),
    );
    await answering;
    const started = Date.now();
    await control.close();
    expect(Date.now() - started).toBeLessThan(4_000);
    socket.destroy();
  }, 10_000);

  it('calls the control endpoint directly and refuses a host other than 127.0.0.1', async () => {
    control = await startControl({
      token: TOKEN,
      routes: {
        ...unused,
        wait: vi.fn(),
        poll: vi.fn(),
        reset: () => Promise.resolve({ status: 200, body: { ok: 1 } }),
      },
    });
    const answer = await callLocal(`${control.url}/reset`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
      body: '{}',
      timeoutMs: 5_000,
    });
    expect(answer).toEqual({ status: 200, body: '{"ok":1}\n' });
    const port = new URL(control.url).port;
    await expect(
      callLocal(`http://localhost:${port}/reset`, { method: 'POST', body: '{}', timeoutMs: 5_000 }),
    ).rejects.toThrow(/127\.0\.0\.1/);
  });
});
