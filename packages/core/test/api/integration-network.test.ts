import type { Config } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { listenIntegrationServer } from '../../src/index.ts';
import {
  approvedToken,
  integrationApp,
  integrationConfig,
  PORT,
  SECRET,
  seededStore,
} from '../support/integration.ts';
import { send, targetOf } from '../support/integration-sockets.ts';

// The bind address and the Host rule of the integration listener, over real sockets: `fetch`
// cannot send a foreign Host.

const BEARER = { authorization: `Bearer ${SECRET}` };

function withNetwork(integrations: Partial<Config['integrations']>): Config {
  return {
    ...integrationConfig,
    integrations: { ...integrationConfig.integrations, ...integrations },
  };
}

async function boundOn(integrations: Partial<Config['integrations']>) {
  const store = await seededStore();
  await approvedToken(store);
  const { app } = integrationApp(store, { config: withNetwork(integrations) });
  return { app, store };
}

describe.skipIf(process.platform !== 'linux')('bind address', () => {
  it('binds integrations.bind and serves its Host and each hosts entry, in any case', async () => {
    const { app } = await boundOn({ bind: '127.0.0.2', hosts: ['board.example.test'] });
    expect(await listenIntegrationServer(app, 0)).toMatch(/^http:\/\/127\.0\.0\.2:\d+$/);
    const target = targetOf(app);
    expect(target.host).toBe('127.0.0.2');
    for (const host of [
      `127.0.0.2:${String(target.port)}`,
      `BOARD.example.test:${String(target.port)}`,
    ]) {
      const answer = await send(target, { headers: { ...BEARER, host } }).answer;
      expect(answer.status, host).toBe(200);
    }
  });

  it.each([
    'evil.example',
    'x@127.0.0.2:<p>',
    '127.0.0.2:<p>/x',
    '127.2:<p>',
    '0x7f.0.0.2:<p>',
    '127.0.0.2',
    '127.0.0.2:1',
    '127.0.0.1:<p>',
    'board.example.test.evil:<p>',
  ])('refuses Host %s over a real socket', async (pattern) => {
    const { app } = await boundOn({ bind: '127.0.0.2', hosts: ['board.example.test'] });
    await listenIntegrationServer(app, 0);
    const target = targetOf(app);
    const host = pattern.replace('<p>', String(target.port));
    const answer = await send(target, { headers: { ...BEARER, host } }).answer;
    expect(answer.status, host).toBe(403);
    expect(JSON.parse(answer.body)).toMatchObject({ code: 'forbidden' });
  });
});

describe('Host rule', () => {
  it('serves an IPv6 bind by its bracketed canonical form only, and never an Origin', async () => {
    const { app } = await boundOn({ bind: '::1' });
    const post = (headers: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: '/v1/ops/status.get',
        headers: { 'content-type': 'application/json', ...BEARER, ...headers },
        payload: '{"input":{}}',
      });
    expect((await post({ host: `[::1]:${String(PORT)}` })).statusCode).toBe(200);
    for (const headers of [
      { host: `[0:0:0:0:0:0:0:1]:${String(PORT)}` },
      { host: `::1:${String(PORT)}` },
      { host: `127.0.0.1:${String(PORT)}` },
      { host: `[::1]:${String(PORT)}`, origin: `http://[::1]:${String(PORT)}` },
    ]) {
      const response = await post(headers);
      expect(response.statusCode, JSON.stringify(headers)).toBe(403);
      expect(response.json()).toMatchObject({ code: 'forbidden' });
    }
  });

  it('has no server-level handler deadline, which would cut streaming replies', async () => {
    const { app } = await boundOn({});
    // Fastify fills it in initialConfig, but its type leaves it out.
    expect((app.initialConfig as { handlerTimeout?: number }).handlerTimeout).toBe(0);
  });

  it('starts with timeouts above Node default requestTimeout of 300 s', async () => {
    const { limits } = integrationConfig.integrations;
    const { app } = await boundOn({
      limits: { ...limits, headersTimeoutMs: 360_000, requestTimeoutMs: 360_000 },
    });
    await listenIntegrationServer(app, 0);
    const answer = await send(targetOf(app), { headers: BEARER }).answer;
    expect(answer.status, answer.body).toBe(200);
  });
});
