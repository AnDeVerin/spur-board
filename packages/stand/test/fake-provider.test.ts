import { SESSION_PROVIDER_CONTRACT } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { createFakeProvider, parseFakeArgs } from '../src/fake-provider.ts';
import type { FakeSpur } from '../src/fake-spur.ts';

const BASE = 'http://provider.stand.invalid';
const TOKEN = 'stand-dummy-provider-token-for-tests';
const PROBE_KEY = 'spur-board-doctor-probe';

function createFake(): { fake: FakeSpur; lines: string[] } {
  const lines: string[] = [];
  const fake = createFakeProvider({
    baseUrl: BASE,
    now: () => Date.parse('2026-11-01T12:00:00.000Z'),
    log: (line) => lines.push(line),
    project: 'stand-remote',
    name: 'provider',
    token: TOKEN,
    contract: SESSION_PROVIDER_CONTRACT,
  });
  return { fake, lines };
}

function run(fake: FakeSpur, verb: string, args: Record<string, unknown> = {}): unknown {
  const result = fake.control(verb, args);
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body;
}

interface Inspected {
  requests: { method: string; path: string }[];
  sends: { session: string; message: string }[];
  deliveries: { key: string; session: string; attempts: number }[];
  rejected: { method: string; path: string }[];
  sessions: unknown[];
}

const inspect = (fake: FakeSpur) => run(fake, 'inspect') as Inspected;

function send(fake: FakeSpur, session: string, key: string, token = TOKEN) {
  return fake.fetch(`${BASE}/sessions/${session}/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Idempotency-Key': key,
    },
    body: JSON.stringify({ message: 'ring' }),
  });
}

describe('fake session provider', () => {
  it.each([
    ['without a token', {}],
    ['with a wrong token', { Authorization: 'Bearer wrong' }],
  ])('answers 401 %s and changes nothing', async (_name, headers) => {
    const { fake } = createFake();
    run(fake, 'session', { id: 'prov-1' });
    const response = await fake.fetch(`${BASE}/sessions`, { headers });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    const seen = inspect(fake);
    expect(seen.requests).toEqual([]);
    expect(seen.rejected).toEqual([
      { at: '2026-11-01T12:00:00.000Z', method: 'GET', path: '/sessions' },
    ]);
  });

  it('delivers a key once and counts every attempt', async () => {
    const { fake, lines } = createFake();
    run(fake, 'session', { id: 'prov-1', state: 'waiting' });
    expect((await send(fake, 'prov-1', 'K')).status).toBe(200);
    expect((await send(fake, 'prov-1', 'K')).status).toBe(200);
    const seen = inspect(fake);
    expect(seen.sends.map(({ session }) => session)).toEqual(['prov-1']);
    expect(seen.deliveries).toEqual([{ key: 'K', session: 'prov-1', attempts: 2 }]);
    expect(lines).toEqual([]);
  });

  it('records a lost send and answers its retry without a second delivery', async () => {
    const { fake } = createFake();
    run(fake, 'session', { id: 'prov-1', state: 'waiting' });
    run(fake, 'fail', { mode: 'lose', route: 'send' });
    await expect(send(fake, 'prov-1', 'K')).rejects.toThrow('fetch failed');
    run(fake, 'clear');
    expect((await send(fake, 'prov-1', 'K')).status).toBe(200);
    const seen = inspect(fake);
    expect(seen.sends).toHaveLength(1);
    expect(seen.deliveries).toEqual([{ key: 'K', session: 'prov-1', attempts: 2 }]);
  });

  it('answers the doctor probe 404 on every run and records no delivery', async () => {
    const { fake } = createFake();
    for (let i = 0; i < 2; i++) {
      const response = await send(fake, `prov-${PROBE_KEY}`, PROBE_KEY);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: `Session not found: prov-${PROBE_KEY}`,
      });
    }
    expect(inspect(fake).deliveries).toEqual([]);
  });

  it('answers info with its contract', async () => {
    const { fake } = createFake();
    const response = await fake.fetch(`${BASE}/info`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(await response.json()).toEqual({
      version: expect.any(String) as unknown,
      contract: SESSION_PROVIDER_CONTRACT,
    });
  });

  it('accepts the token set by the token verb and keeps it after clear', async () => {
    const { fake } = createFake();
    run(fake, 'token', { value: 'another-token' });
    run(fake, 'clear');
    const headers = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });
    expect((await fake.fetch(`${BASE}/sessions`, headers(TOKEN))).status).toBe(401);
    expect((await fake.fetch(`${BASE}/sessions`, headers('another-token'))).status).toBe(200);
  });

  it('logs a header violation for a provider send without a key', async () => {
    const { fake, lines } = createFake();
    run(fake, 'session', { id: 'prov-1', state: 'waiting' });
    await fake.fetch(`${BASE}/sessions/prov-1/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ message: 'ring' }),
    });
    expect(fake.violations().items.map(({ reason }) => reason)).toEqual(['header']);
    expect(lines).toHaveLength(1);
  });

  it('parses the provider verbs and refuses them for Spur', () => {
    expect(parseFakeArgs(['provider', 'token', 'v'])).toEqual({
      ok: true,
      value: { system: 'provider', verb: 'token', args: { value: 'v' } },
    });
    expect(parseFakeArgs(['provider', 'fail', 'lose', '--route', 'send'])).toEqual({
      ok: true,
      value: { system: 'provider', verb: 'fail', args: { mode: 'lose', route: 'send' } },
    });
    expect(parseFakeArgs(['spur', 'token', 'v']).ok).toBe(false);
    expect(parseFakeArgs(['spur', 'fail', 'lose']).ok).toBe(false);
  });
});
