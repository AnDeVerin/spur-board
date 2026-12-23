import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema, type Config } from '@spur-board/contracts';
import { openStore, requestToken, type Store } from '@spur-board/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDaemonModules } from '../src/composition.ts';
import { createIntegrationModule } from '../src/http-module.ts';
import { startInProcessDaemon, type InProcessDaemon } from '../src/in-process.ts';
import type { ModuleContext } from '../src/lifecycle.ts';
import { createLogger } from '../src/logger.ts';
import { configFor, daemonOptions, type DaemonOptionsInput } from './in-process-fixture.ts';

const SECRET = 'integration-secret-canary';

let home: string;
let daemon: InProcessDaemon | undefined;
let release: () => void = () => undefined;
const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'integration-module-'));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  release();
  await daemon?.stop();
  await daemon?.teardown;
  daemon = undefined;
  rmSync(home, { recursive: true, force: true });
});

const withPort = (port?: number, integrations: Record<string, unknown> = {}): Config =>
  configSchema.parse({
    ...configFor(0),
    ...(port === undefined ? {} : { integrations: { port, ...integrations } }),
  });

/** Starts the daemon and returns the reported listener addresses and the parsed log. */
async function start(
  input: Partial<DaemonOptionsInput> & { config: Config },
  stopAdapters: () => Promise<void> = () => Promise.resolve(),
) {
  const lines: string[] = [];
  const addresses: string[] = [];
  const webAddresses: string[] = [];
  const options = daemonOptions(home, { tick: () => Promise.resolve(), lines, ...input });
  daemon = await startInProcessDaemon({
    ...options,
    ports: {
      ...options.ports,
      startAdapters: () => ({ stop: stopAdapters }),
      onIntegrationsListening: (address) => addresses.push(address),
      onWebListening: (address) => webAddresses.push(address),
    },
  });
  return {
    daemon,
    addresses,
    webAddresses,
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

/** The error code of a connection to `host:port`, or 'connected'. */
function connectResult(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, host);
    socket.once('connect', () => {
      socket.destroy();
      resolve('connected');
    });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      resolve(err.code ?? String(err));
    });
  });
}

/** A TCP server holding a free port on 127.0.0.1, so the listener cannot bind it. */
async function holdPort(): Promise<{ port: number; free: () => Promise<void> }> {
  const holder: Server = createServer();
  await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve));
  const bound = holder.address();
  if (bound === null || typeof bound === 'string') throw new Error('Expected TCP address');
  let open = true;
  const free = async () => {
    if (!open) return;
    open = false;
    await new Promise<void>((resolve) => {
      holder.close(() => {
        resolve();
      });
    });
  };
  cleanups.push(free);
  return { port: bound.port, free };
}

/** The integration module alone, as composition builds it, with its log lines captured. */
function moduleFor(config: Config) {
  const store = openStore(join(home, 'module.sqlite'));
  const records: Record<string, unknown>[] = [];
  const log = createLogger(
    { write: (line) => records.push(JSON.parse(line) as Record<string, unknown>) },
    {},
  ).child({ module: 'integrations' });
  const ctx: ModuleContext<Store> = {
    config,
    secrets: {},
    store,
    log,
    clock: { now: () => Date.now() },
    logCall: (_call, fn) => fn(),
    state: () => 'ready',
  };
  const onListening = vi.fn<(address: string) => void>();
  const module = createIntegrationModule(ctx, { registry: {}, onListening, retryMs: 50 });
  cleanups.push(() => store.close());
  cleanups.push(() => module.stop());
  const failures = () =>
    records.filter((record) => record['msg'] === 'integrations listener failed');
  return { module, onListening, records, failures };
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

describe('bind address and retry', () => {
  it.skipIf(process.platform !== 'linux')(
    'serves integrations.bind only, and the other listeners stay on 127.0.0.1',
    async () => {
      const web = await holdPort();
      await web.free();
      const config = configSchema.parse({
        ...configFor(0),
        // web.port 0 would equal http.port 0, which the schema refuses.
        web: { port: web.port, publicOrigin: 'http://127.0.0.1:{port}' },
        integrations: { port: 0, bind: '127.0.0.2' },
      });
      const { daemon, address, webAddresses } = await start({ config });
      expect(address).toMatch(/^http:\/\/127\.0\.0\.2:\d+$/);
      await approvedToken(daemon.store, config);
      const bearer = { authorization: `Bearer ${SECRET}` };
      expect((await status(address, bearer)).status).toBe(200);
      for (const id of ['task.get', 'task.history']) {
        const answer = await fetch(`${address}/v1/ops/${id}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...bearer },
          body: JSON.stringify({ input: { task: 'example/repo#404' } }),
        });
        // The operation ran: its own not_found for an unknown task, not the route refusal.
        expect(await answer.json(), id).toMatchObject({
          code: 'not_found',
          hint: 'Check the target ID.',
        });
      }
      const integrationsPort = Number(new URL(address).port);
      const httpPort = Number(new URL(daemon.address).port);
      const webPort = Number(new URL(webAddresses[0] ?? '').port);
      expect(webPort).toBeGreaterThan(0);
      expect(await connectResult('127.0.0.1', integrationsPort)).toBe('ECONNREFUSED');
      expect(await connectResult('127.0.0.2', httpPort)).toBe('ECONNREFUSED');
      expect(await connectResult('127.0.0.2', webPort)).toBe('ECONNREFUSED');
    },
  );

  it('logs an absent address, reaches ready and binds nothing else', async () => {
    const { daemon, addresses, records } = await start({
      config: withPort(0, { bind: '192.0.2.1' }),
    });
    expect(addresses).toEqual([]);
    expect(records()).toContainEqual(
      expect.objectContaining({
        level: 50,
        module: 'integrations',
        msg: 'integrations listener failed',
        host: '192.0.2.1',
        err: expect.objectContaining({ code: 'EADDRNOTAVAIL' }) as unknown,
      }),
    );
    expect(records()).toContainEqual(expect.objectContaining({ msg: 'daemon ready' }));
    expect((await fetch(`${daemon.address}/v1/health`)).status).toBe(200);
  });

  it('retries a failed bind, logs it once per error code, and serves once the port is free', async () => {
    const holder = await holdPort();
    const { module, onListening, records, failures } = moduleFor(withPort(holder.port));
    await module.start(new AbortController().signal);
    expect(failures()).toEqual([
      expect.objectContaining({
        host: '127.0.0.1',
        port: holder.port,
        err: expect.objectContaining({ code: 'EADDRINUSE' }) as unknown,
      }),
    ]);
    expect(onListening).not.toHaveBeenCalled();
    // About six more attempts, none logged.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(failures()).toHaveLength(1);
    await holder.free();
    await vi.waitFor(
      () => {
        expect(records).toContainEqual(
          expect.objectContaining({ msg: 'integrations listening', host: '127.0.0.1' }),
        );
      },
      { interval: 10 },
    );
    expect(onListening).toHaveBeenCalledOnce();
    const address = onListening.mock.calls[0]?.[0] ?? '';
    expect(address).toBe(`http://127.0.0.1:${String(holder.port)}`);
    const refused = await status(address);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'forbidden' });
  });

  it('stops retrying on stop', async () => {
    const holder = await holdPort();
    const { module, onListening, failures } = moduleFor(withPort(holder.port));
    await module.start(new AbortController().signal);
    expect(failures()).toHaveLength(1);
    await module.stop();
    await holder.free();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(onListening).not.toHaveBeenCalled();
    expect(await connectResult('127.0.0.1', holder.port)).toBe('ECONNREFUSED');
  });
});

describe('integration requests', () => {
  it('stops at once with a client sending its body slowly and an idle client open', async () => {
    const config = withPort(0);
    const { daemon, address } = await start({ config, shutdownTimeoutMs: 5000 });
    await approvedToken(daemon.store, config);
    const { hostname: host, port } = new URL(address);
    const slow = connect(Number(port), host);
    const idle = connect(Number(port), host);
    cleanups.push(() => {
      slow.destroy();
      idle.destroy();
    });
    for (const socket of [slow, idle]) socket.on('error', () => undefined);
    slow.write(
      `POST /v1/ops/status.get HTTP/1.1\r\nHost: ${host}:${port}\r\nAuthorization: Bearer ${SECRET}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`,
    );
    await Promise.all(
      [slow, idle].map(
        (socket) =>
          new Promise<void>((resolve) =>
            socket.once('connect', () => {
              resolve();
            }),
          ),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const started = Date.now();
    expect(await daemon.stop()).toBe(0);
    expect(Date.now() - started).toBeLessThan(3000);
  });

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
