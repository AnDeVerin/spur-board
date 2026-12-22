import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema, type Config } from '@spur-board/contracts';
import { openStore, requestToken, type Store } from '@spur-board/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDaemonModules } from '../src/composition.ts';
import { startInProcessDaemon, type InProcessDaemon } from '../src/in-process.ts';
import { createLogger } from '../src/logger.ts';
import { configFor, daemonOptions, type DaemonOptionsInput } from './in-process-fixture.ts';

const SECRET = 'integration-secret-canary';

let home: string;
let daemon: InProcessDaemon | undefined;
let release: () => void = () => undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'integration-module-'));
});

afterEach(async () => {
  release();
  await daemon?.stop();
  await daemon?.teardown;
  daemon = undefined;
  rmSync(home, { recursive: true, force: true });
});

const withPort = (port?: number): Config =>
  configSchema.parse({
    ...configFor(0),
    ...(port === undefined ? {} : { integrations: { port } }),
  });

/** Starts the daemon and returns the reported listener addresses and the parsed log. */
async function start(
  input: Partial<DaemonOptionsInput> & { config: Config },
  stopAdapters: () => Promise<void> = () => Promise.resolve(),
) {
  const lines: string[] = [];
  const addresses: string[] = [];
  const options = daemonOptions(home, { tick: () => Promise.resolve(), lines, ...input });
  daemon = await startInProcessDaemon({
    ...options,
    ports: {
      ...options.ports,
      startAdapters: () => ({ stop: stopAdapters }),
      onIntegrationsListening: (address) => addresses.push(address),
    },
  });
  return {
    daemon,
    addresses,
    address: addresses[0] ?? '',
    lines,
    records: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

/** Requests a token for `proj` and approves it with a test-side update. */
async function approvedToken(store: Store, config: Config): Promise<void> {
  await requestToken(
    store,
    config,
    {
      kind: 'integration',
      name: 'watcher',
      folder: '/work/watcher',
      host: 'local',
      hash: createHash('sha256').update(SECRET).digest('hex'),
      projects: ['proj'],
    },
    new Date(),
  );
  await store.db
    .updateTable('integration_token')
    .set({ status: 'approved', approved_at: new Date().toISOString() })
    .execute();
}

function status(address: string, headers: Record<string, string> = {}, query = '') {
  return fetch(`${address}/v1/ops/status.get${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ input: {} }),
  });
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

describe('integration listener composition', () => {
  it('registers no module without integrations.port', async () => {
    expect((await entriesFor(withPort())).map(({ name }) => name)).not.toContain('integrations');
    const { addresses, lines } = await start({ config: withPort() });
    expect(addresses).toEqual([]);
    expect(lines.join('')).not.toContain('integrations listen');
  });

  it('stops with the other listeners, before the store closes', async () => {
    expect(await entriesFor(withPort(0))).toContainEqual({
      name: 'integrations',
      stopStage: 'final',
    });
  });

  it('binds 127.0.0.1 on a free port and reports the address', async () => {
    const { daemon, addresses, address, records } = await start({ config: withPort(0) });
    expect(addresses).toHaveLength(1);
    expect(address).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
    expect(address).not.toBe(daemon.address);
    expect(records()).toContainEqual(
      expect.objectContaining({
        module: 'integrations',
        msg: 'integrations listening',
        port: Number(new URL(address).port),
      }),
    );
  });

  it('logs a taken port and still reaches ready', async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    try {
      const bound = taken.address();
      if (bound === null || typeof bound === 'string') throw new Error('Expected TCP address');
      const { daemon, addresses, records } = await start({ config: withPort(bound.port) });
      expect(addresses).toEqual([]);
      expect(records()).toContainEqual(
        expect.objectContaining({
          level: 50,
          module: 'integrations',
          msg: 'integrations listener failed',
          port: bound.port,
        }),
      );
      expect(records()).toContainEqual(expect.objectContaining({ msg: 'daemon ready' }));
      expect((await fetch(`${daemon.address}/v1/health`)).status).toBe(200);
    } finally {
      await new Promise<void>((resolve) =>
        taken.close(() => {
          resolve();
        }),
      );
    }
  });
});

describe('integration requests', () => {
  it('serves an approved token on this listener only and refuses it once revoked', async () => {
    const config = withPort(0);
    const { daemon, address } = await start({ config });
    await approvedToken(daemon.store, config);
    const bearer = { authorization: `Bearer ${SECRET}` };
    const served = await status(address, bearer);
    expect(served.status).toBe(200);
    expect(await served.json()).toMatchObject({ ok: true, value: { tasks: [] } });
    expect((await status(daemon.address, bearer)).status).toBe(403);
    expect((await status(address)).status).toBe(403);
    await daemon.store.db.updateTable('integration_token').set({ status: 'revoked' }).execute();
    expect((await status(address, bearer)).status).toBe(403);
  });

  it('logs no token, header or query string, and redacts known secrets in a path', async () => {
    const config = withPort(0);
    const known = 'github-secret-canary';
    const { daemon, address, lines, records } = await start({
      config,
      secrets: { GITHUB_TOKEN: known },
    });
    await approvedToken(daemon.store, config);
    const bearer = { authorization: `Bearer ${SECRET}` };
    expect((await status(address, bearer, `?token=${SECRET}`)).status).toBe(200);
    expect((await status(address, { authorization: 'Bearer wrong-secret' })).status).toBe(403);
    expect((await fetch(`${address}/v1/${known}`)).status).toBe(404);
    const logged = () => records().filter((record) => record['msg'] === 'integration request');
    await vi.waitFor(() => {
      expect(logged()).toHaveLength(3);
    });
    const [accepted, refused, unknown] = logged();
    expect(Object.keys(accepted ?? {}).sort()).toEqual(
      [
        ...['hostname', 'level', 'method', 'module', 'msg', 'path', 'pid'],
        ...['requestId', 'status', 'time', 'tokenName'],
      ].sort(),
    );
    expect(accepted).toMatchObject({
      module: 'integrations',
      method: 'POST',
      path: '/v1/ops/status.get',
      status: 200,
      tokenName: 'watcher',
    });
    expect(refused).toMatchObject({ path: '/v1/ops/status.get', status: 403 });
    expect(refused).not.toHaveProperty('tokenName');
    expect(unknown).toMatchObject({ path: '/v1/[Redacted]', status: 404 });
    const text = lines.join('');
    for (const secret of [SECRET, 'wrong-secret', known, 'Bearer', '?token'])
      expect(text).not.toContain(secret);
  });

  it('answers stopping while the daemon shuts down, then closes its socket', async () => {
    const config = withPort(0);
    // Adapters that stall until released hold the shutdown before the final stage.
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { daemon, address } = await start({ config }, () => stalled);
    await approvedToken(daemon.store, config);
    const bearer = { authorization: `Bearer ${SECRET}` };
    const stopped = daemon.stop();
    const during = await status(address, bearer);
    expect(during.status).toBe(503);
    expect(await during.json()).toMatchObject({ code: 'stopping' });
    release();
    expect(await stopped).toBe(0);
    await daemon.teardown;
    await expect(status(address, bearer)).rejects.toThrow();
  });
});
