import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema, type Config } from '@spur-board/contracts';
import { openStore, remoteAgentCredential, requestToken, type Store } from '@spur-board/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDaemonModules } from '../src/composition.ts';
import { startInProcessDaemon, type InProcessDaemon } from '../src/in-process.ts';
import { createLogger } from '../src/logger.ts';
import { configFor, daemonOptions, type DaemonOptionsInput } from './in-process-fixture.ts';

// The remote agents listener as the daemon runs it: registered only with remoteAgents.port,
// one instance with the agent API, its credential nowhere else, and nothing secret in the log.

const AGENT_SECRET = 'remote-agent-secret-canary-0123456789';
const PROVIDER_TOKEN = 'provider-token-canary-0123456789abcdef';
const INTEGRATION_SECRET = 'integration-secret-canary';
const CREDENTIAL = remoteAgentCredential(AGENT_SECRET, 'prov-1');
const MAC = CREDENTIAL.split('.').at(-1) ?? '';

let home: string;
let daemon: InProcessDaemon | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'remote-agent-module-'));
});

afterEach(async () => {
  await daemon?.stop();
  await daemon?.teardown;
  daemon = undefined;
  rmSync(home, { recursive: true, force: true });
});

/** Project `proj` takes the sessions of `remote` from provider `provider` (`prov-`). */
const remoteConfig = (remoteAgents?: Record<string, unknown>): Config =>
  configSchema.parse({
    ...configFor(0),
    adapters: {
      sessionSources: [{ name: 'provider', baseUrl: 'http://127.0.0.1:4410', idPrefix: 'prov-' }],
    },
    projects: [
      {
        ...configFor(0).projects[0],
        spurProjects: [{ name: 'remote', role: 'worker', sessionSource: 'provider' }],
      },
    ],
    integrations: { port: 0 },
    ...(remoteAgents === undefined ? {} : { remoteAgents }),
  });

const SECRETS = {
  SESSION_SOURCE_TOKEN_PROVIDER: PROVIDER_TOKEN,
  SESSION_SOURCE_AGENT_SECRET_PROVIDER: AGENT_SECRET,
};

/** The provider's session detail: `prov-1` runs, `prov-down` fails, anything else is 404. */
const sessionFetcher: typeof fetch = (input) => {
  const url = input instanceof Request ? input.url : String(input);
  const id = decodeURIComponent(url.split('/').at(-1) ?? '');
  if (id === 'prov-down') return Promise.reject(new Error('provider down'));
  if (id !== 'prov-1') return Promise.resolve(new Response('{}', { status: 404 }));
  return Promise.resolve(Response.json({ id, project: 'remote', status: 'running' }));
};

async function start(input: Partial<DaemonOptionsInput> & { config: Config }) {
  const lines: string[] = [];
  const remote: string[] = [];
  const integrations: string[] = [];
  const options = daemonOptions(home, {
    tick: () => Promise.resolve(),
    lines,
    secrets: SECRETS,
    ...input,
  });
  daemon = await startInProcessDaemon({
    ...options,
    ports: {
      ...options.ports,
      sessionFetcher,
      onRemoteAgentsListening: (address) => remote.push(address),
      onIntegrationsListening: (address) => integrations.push(address),
    },
  });
  return {
    daemon,
    remote: remote[0] ?? '',
    integrations: integrations[0] ?? '',
    remoteAddresses: remote,
    lines,
    records: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

async function entriesFor(config: Config) {
  const store = openStore(join(home, 'entries.sqlite'));
  try {
    const log = createLogger({ write: () => undefined }, {});
    return createDaemonModules(() => ({
      config,
      secrets: {},
      store,
      log,
      clock: { now: () => 0 },
      logCall: (_call, fn) => fn(),
      state: () => 'starting',
    })).entries.map(({ name, stopStage }) => ({ name, stopStage }));
  } finally {
    await store.close();
  }
}

function status(address: string, headers: Record<string, string> = {}, query = '') {
  return fetch(`${address}/v1/ops/status.get${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ input: {} }),
  });
}

const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

async function approvedIntegration(store: Store, config: Config): Promise<void> {
  await requestToken(
    store,
    config,
    {
      kind: 'integration',
      name: 'watcher',
      folder: '/work/watcher',
      host: 'local',
      hash: createHash('sha256').update(INTEGRATION_SECRET).digest('hex'),
      projects: ['proj'],
    },
    new Date(),
  );
  await store.db
    .updateTable('integration_token')
    .set({ status: 'approved', approved_at: new Date().toISOString() })
    .execute();
}

/** A fresh operator token value, so no literal looks like a committed secret. */
const OPERATOR_SECRET = randomUUID();

/** Requests an operator token and approves it with a test-side update. */
async function approvedOperator(store: Store, config: Config): Promise<void> {
  await requestToken(
    store,
    config,
    {
      name: 'desk',
      folder: '/work/desk',
      host: 'local',
      hash: createHash('sha256').update(OPERATOR_SECRET).digest('hex'),
    },
    new Date(),
  );
  await store.db
    .updateTable('operator_token')
    .set({ status: 'approved', approved_at: new Date().toISOString() })
    .execute();
}

describe('remote agents module', () => {
  it('registers no module without remoteAgents.port', async () => {
    expect((await entriesFor(remoteConfig())).map(({ name }) => name)).not.toContain(
      'remote-agents',
    );
    expect(await entriesFor(remoteConfig({ port: 0 }))).toContainEqual({
      name: 'remote-agents',
      stopStage: 'final',
    });
    const { remoteAddresses, lines } = await start({ config: remoteConfig() });
    expect(remoteAddresses).toEqual([]);
    expect(lines.join('')).not.toContain('remote agents');
  });

  it('serves the same x-board-instance as the agent API', async () => {
    const { daemon, remote, records } = await start({ config: remoteConfig({ port: 0 }) });
    expect(remote).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
    expect(records()).toContainEqual(
      expect.objectContaining({ module: 'remote-agents', msg: 'remote agents listening' }),
    );
    const [api, listener] = await Promise.all(
      [daemon.address, remote].map((address) => fetch(`${address}/v1/schema`)),
    );
    expect([api?.status, listener?.status]).toEqual([200, 200]);
    const instance = api?.headers.get('x-board-instance');
    expect(instance).toMatch(/^[0-9a-f-]{36}$/);
    expect(listener?.headers.get('x-board-instance')).toBe(instance);
  });

  it('the credential is refused on the agent API and the integration listener', async () => {
    const config = remoteConfig({ port: 0 });
    const { daemon, remote, integrations } = await start({ config });
    await approvedIntegration(daemon.store, config);
    const served = await status(remote, { ...bearer(CREDENTIAL), 'x-board-via': 'cli' });
    expect(served.status).toBe(200);
    for (const address of [daemon.address, integrations]) {
      const refused = await status(address, bearer(CREDENTIAL));
      expect(refused.status, address).toBe(403);
      expect(await refused.json()).toMatchObject({ code: 'forbidden' });
    }
    // And the integration token, accepted on its own listener, is not one here.
    expect((await status(integrations, bearer(INTEGRATION_SECRET))).status).toBe(200);
    expect((await status(remote, bearer(INTEGRATION_SECRET))).status).toBe(403);
  });

  it('refuses an approved operator token that the agent API accepts', async () => {
    const config = remoteConfig({ port: 0 });
    const { daemon, remote } = await start({ config });
    await approvedOperator(daemon.store, config);
    expect((await status(daemon.address, bearer(OPERATOR_SECRET))).status).toBe(200);
    const refused = await status(remote, bearer(OPERATOR_SECRET));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'forbidden' });
    // Beside a valid credential nothing changes: only one bearer goes in a request, and it counts.
    expect((await status(remote, bearer(CREDENTIAL))).status).toBe(200);
    expect((await status(remote, bearer(OPERATOR_SECRET))).status).toBe(403);
  });

  it('logs no credential or secret', async () => {
    const { remote, lines, records } = await start({ config: remoteConfig({ port: 0 }) });
    expect((await status(remote, bearer(CREDENTIAL), `?token=${CREDENTIAL}`)).status).toBe(200);
    expect((await status(remote, bearer(`${CREDENTIAL}x`))).status).toBe(403);
    const down = await status(remote, bearer(remoteAgentCredential(AGENT_SECRET, 'prov-down')));
    expect(down.status).toBe(503);
    const logged = () => records().filter((record) => record['msg'] === 'remote agent request');
    await vi.waitFor(() => {
      expect(logged()).toHaveLength(3);
    });
    expect(logged().map(({ status, session }) => [status, session])).toEqual([
      [200, 'prov-1'],
      [403, undefined],
      [503, undefined],
    ]);
    const text = lines.join('');
    for (const secret of [CREDENTIAL, MAC, AGENT_SECRET, PROVIDER_TOKEN, 'Bearer', '?token'])
      expect(text).not.toContain(secret);
  });

  it('names the board release and the token on the provider lookup', async () => {
    const seen: Headers[] = [];
    const recording: typeof fetch = (input, init) => {
      seen.push(new Headers(init?.headers));
      return sessionFetcher(input, init);
    };
    const options = daemonOptions(home, {
      tick: () => Promise.resolve(),
      secrets: SECRETS,
      config: remoteConfig({ port: 0 }),
    });
    const remote: string[] = [];
    daemon = await startInProcessDaemon({
      ...options,
      ports: {
        ...options.ports,
        productVersion: '1.2.3',
        sessionFetcher: recording,
        onRemoteAgentsListening: (address) => remote.push(address),
      },
    });
    expect((await status(remote[0] ?? '', bearer(CREDENTIAL))).status).toBe(200);
    expect(
      seen.map((headers) => [headers.get('authorization'), headers.get('x-board-version')]),
    ).toEqual([[`Bearer ${PROVIDER_TOKEN}`, '1.2.3']]);
  });

  it('warns once per unusable agent secret by key, never by value', async () => {
    const short = 'short-secret-canary';
    const { remote, lines, records } = await start({
      config: remoteConfig({ port: 0 }),
      secrets: { ...SECRETS, SESSION_SOURCE_AGENT_SECRET_PROVIDER: short },
    });
    expect(records().filter((record) => record['msg'] === 'remote agent secret unusable')).toEqual([
      expect.objectContaining({
        module: 'remote-agents',
        key: 'SESSION_SOURCE_AGENT_SECRET_PROVIDER',
        reason: 'SESSION_SOURCE_AGENT_SECRET_PROVIDER in secrets.env is shorter than 32 characters',
      }),
    ]);
    expect((await status(remote, bearer(remoteAgentCredential(short, 'prov-1')))).status).toBe(403);
    expect(lines.join('')).not.toContain(short);
  });

  it('logs an absent bind address and still reaches ready', async () => {
    const { daemon, remoteAddresses, records } = await start({
      config: remoteConfig({ port: 0, bind: '192.0.2.1' }),
    });
    expect(remoteAddresses).toEqual([]);
    expect(records()).toContainEqual(
      expect.objectContaining({
        level: 50,
        module: 'remote-agents',
        msg: 'remote agents listener failed',
        host: '192.0.2.1',
      }),
    );
    expect((await fetch(`${daemon.address}/v1/health`)).status).toBe(200);
  });
});
