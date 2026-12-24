import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:net';
import { request } from 'node:http';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  configSchema,
  DEFAULT_HTTP_PORT,
  DEFAULT_STAND_PORT_RANGE,
  type PrFacts,
} from '@spur-board/contracts';
import { statusOutputSchema } from '@spur-board/contracts/browser';
import { openStore } from '@spur-board/core';
import { isScrubbed } from '@spur-board/testkit';
import { acquireLock } from '@spur-board/daemon/in-process';
import { sql } from 'kysely';
import { afterEach, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import YAML from 'yaml';
import type { z } from 'zod';
import { runCli, type CliIo } from '../../cli/src/cli.ts';
// Types `inject('webAssetsRoot')`.
import type {} from '../../testkit/src/global-setup.ts';
import { readManifest, standManifest, type StandManifest } from '../src/manifest.ts';
import { roleEnv, type StandRole } from '../src/roles.ts';
import { PROVIDER_TOKEN } from '../src/scenarios/helpers.ts';
import { SCENARIOS, type Scenario } from '../src/scenarios/index.ts';
import {
  pickWebPort,
  retryWebPort,
  startStand,
  StandRefusedError,
  WEB_DIST,
  type Stand,
} from '../src/stand.ts';
import { liveConfigDir, writeLiveConfig } from './live-config.ts';

const SOURCES = [
  'spur',
  'github-issues:stand:stand-org/board',
  'github:stand:stand-org/board',
  'jira:stand-jira',
  'github:stand-jira:stand-org/service',
].sort();

let base: string;
let root: string;
let osHome: string;
let portRange: { min: number; max: number };
let stand: Stand | undefined;
/** A stand still live at the end of its test; `afterEach` fails on a non-empty violation log. */
let checked: StandManifest | undefined;

const DRIFT_URL = 'http://spur.stand.invalid/drift';
const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const CHECKOUT = fileURLToPath(new URL('../../../', import.meta.url));

function expectedVersion(): string {
  try {
    return (
      execFileSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*'], {
        cwd: CHECKOUT,
        env: { PATH: process.env['PATH'] ?? '' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .trim()
        .replace(/^v/, '') || 'dev'
    );
  } catch {
    return 'dev';
  }
}

beforeAll(async () => {
  const lease = await leaseStandPorts(
    () => readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8'),
    bindStandPortBlock,
  );
  portRange = lease.portRange;
  return () => closeLoopback(lease.claim);
});

function writeTestLiveConfig(dir: string, options: Parameters<typeof writeLiveConfig>[1] = {}) {
  writeLiveConfig(dir, { ...options, portRange });
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'stand-it-'));
  root = join(base, 'tmp');
  osHome = join(base, 'home');
  // Private, so the umask cannot make the root group-writable.
  mkdirSync(root, { mode: 0o700 });
  chmodSync(root, 0o700);
  mkdirSync(osHome);
  root = realpathSync(root);
  writeTestLiveConfig(liveConfigDir(osHome));
});

/** A live web template whose `{port}` the stand web port fills. */
const LIVE_WEB = { port: 4778, publicOrigin: 'https://{port}.local.example' };

/** The status and body of a GET to the stand web listener on `port` with `host` as Host. */
function webGet(port: number, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path: '/', method: 'GET', headers: { host } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** One server-sent event with the client time it arrived. */
interface Frame {
  event: string;
  data: string;
  at: number;
}

/** Reads `/v1/events` on the stand web listener; `next` waits for a frame matching `match`. */
function webEvents(port: number, host: string) {
  const frames: Frame[] = [];
  let wake: () => void = () => undefined;
  const req = request(
    {
      host: '127.0.0.1',
      port,
      path: '/v1/events',
      method: 'GET',
      headers: { host, accept: 'text/event-stream' },
    },
    (res) => {
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const field = (name: string) =>
            block
              .split('\n')
              .filter((line) => line.startsWith(`${name}:`))
              .map((line) => line.slice(name.length + 1).trim())
              .join('\n');
          if (field('event') !== '')
            frames.push({ event: field('event'), data: field('data'), at: Date.now() });
        }
        wake();
      });
    },
  );
  req.on('error', () => undefined);
  req.end();
  return {
    async next(match: (frame: Frame) => boolean, timeoutMs: number): Promise<Frame> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = frames.find(match);
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`no matching frame in ${String(timeoutMs)} ms`);
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, 500);
        });
      }
    },
    close() {
      req.destroy();
    },
  };
}

/** `status.get` through the stand web listener, as the browser calls it. */
function webStatus(port: number, host: string): Promise<z.output<typeof statusOutputSchema>> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/v1/ops/status.get',
        method: 'POST',
        headers: { host, origin: `https://${host}`, 'content-type': 'application/json' },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body) as { ok: boolean; value?: unknown };
            if (!parsed.ok) throw new Error(`status.get failed: ${body}`);
            resolve(statusOutputSchema.parse(parsed.value));
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify({ input: {} }));
  });
}

afterEach(async () => {
  let log: { status: number; body: unknown } | undefined;
  try {
    // The runner swallows a violation's 400, so only the log shows an unknown request.
    if (checked !== undefined) log = await control(checked, '/violations');
  } finally {
    await stand?.stop();
    stand = undefined;
    checked = undefined;
    rmSync(base, { recursive: true, force: true });
  }
  if (log !== undefined) expect(log.status, JSON.stringify(log.body)).toBe(200);
});

function listenLoopback(port: number): Promise<Server> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

function closeLoopback(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
}

function automaticPortRange(read: () => string): typeof portRange | undefined {
  let contents: string;
  try {
    contents = read().trim();
  } catch (error) {
    // A restricted procfs may expose process metadata while hiding network settings.
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'EPERM')
    ) {
      return undefined;
    }
    throw error;
  }
  const [min = NaN, max = NaN] = contents.split(/\s+/).map(Number);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min > max) {
    throw new Error(`Invalid automatic TCP port range: ${contents}`);
  }
  return { min, max };
}

/** Keeps the first port bound and leaves the other two for the stand's real listeners. */
async function bindStandPortBlock(port: number, { min, max }: typeof portRange): Promise<Server> {
  const sockets: Server[] = [];
  try {
    const claim = await listenLoopback(port);
    sockets.push(claim);
    sockets.push(await listenLoopback(min));
    sockets.push(await listenLoopback(max));
    await Promise.all(sockets.slice(1).map(closeLoopback));
    return claim;
  } catch (error) {
    await Promise.all(sockets.filter((server) => server.listening).map(closeLoopback));
    throw error;
  }
}

async function leaseStandPorts<Claim>(
  readAutomaticRange: () => string,
  bindBlock: (port: number, range: typeof portRange) => Promise<Claim>,
): Promise<{ portRange: typeof portRange; claim: Claim }> {
  const automatic = automaticPortRange(readAutomaticRange);
  const excluded = [
    DEFAULT_STAND_PORT_RANGE,
    { min: DEFAULT_HTTP_PORT, max: LIVE_WEB.port },
    { min: 7777, max: 7777 },
  ];
  // Explicit binds can use the automatic range when every preferred block is unavailable.
  for (const useAutomaticRange of automatic === undefined ? [false] : [false, true]) {
    for (let port = 1024; port + 2 <= 65535; port += 3) {
      const min = port + 1;
      const max = port + 2;
      if (excluded.some((range) => port <= range.max && max >= range.min)) continue;
      const overlapsAutomatic =
        automatic !== undefined && port <= automatic.max && max >= automatic.min;
      if (overlapsAutomatic !== useAutomaticRange) continue;

      try {
        const claim = await bindBlock(port, { min, max });
        return { portRange: { min, max }, claim };
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        if (code !== 'EADDRINUSE' && code !== 'EACCES' && code !== 'EPERM') throw error;
      }
    }
  }
  throw new Error('No free three-port block for stand tests');
}

/** Holds the first leased stand port to force a real bind failure. */
async function occupyStandPort(): Promise<{ port: number; close(): Promise<void> }> {
  const port = portRange.min;
  const server = await listenLoopback(port);
  return { port, close: () => closeLoopback(server) };
}

/** The database and the WAL and SHM files SQLite keeps beside it are owner-only. */
function expectPrivateDatabase(home: string): void {
  const files = readdirSync(home).filter((name) => name.startsWith('board.sqlite'));
  expect(files).toContain('board.sqlite');
  expect(files).toContain('board.sqlite-wal');
  for (const name of files) expect(statSync(join(home, name)).mode & 0o777, name).toBe(0o600);
}

async function up(): Promise<StandManifest> {
  stand = await startStand({ root, port: 0, env: {}, osHome });
  checked = stand.manifest();
  return checked;
}

/** A stand whose board calls Spur under a path the fake does not model; not checked. */
async function upDrifted(): Promise<StandManifest> {
  stand = await startStand({ root, port: 0, env: {}, osHome, spurBaseUrl: DRIFT_URL });
  return stand.manifest();
}

async function control(
  manifest: StandManifest,
  route: string,
  body: unknown = {},
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${manifest.controlUrl}${route}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${manifest.controlToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function waitFor(manifest: StandManifest, condition: string): Promise<void> {
  const result = await control(manifest, '/wait', { condition, timeoutMs: 20_000 });
  expect(result, JSON.stringify(result.body)).toMatchObject({ status: 200 });
}

async function instance(manifest: StandManifest): Promise<string | null> {
  const response = await fetch(`${manifest.daemonUrl}/v1/schema`);
  await response.body?.cancel();
  return response.headers.get('x-board-instance');
}

function operatorStatus(
  manifest: StandManifest,
  role: StandRole = 'operator',
): Promise<{ code: number; stdout: string; stderr: string }> {
  return boardStatus(roleEnv(manifest, role, {}));
}

async function boardStatus(
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const io: CliIo = {
    isTTY: false,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  };
  const code = await runCli(['status', '--json'], { env, io });
  return { code, stdout, stderr };
}

/** Raw control call, so the test sets Host, Origin and Authorization itself. */
function rawReset(manifest: StandManifest, headers: Record<string, string>): Promise<number> {
  const url = new URL(`${manifest.controlUrl}/reset`);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end('{}');
  });
}

/** Runs one fake Spur verb and expects it to succeed. */
async function fake(
  manifest: StandManifest,
  verb: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  const result = await control(manifest, '/fake', { system: 'spur', verb, args });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body;
}

interface Inspected {
  instanceId: string;
  sessions: { id: string; project?: string }[];
  rules: Record<string, unknown>;
  requests: { method: string; path: string }[];
  sends: { session: string; message: string }[];
}

const inspect = async (manifest: StandManifest) => (await fake(manifest, 'inspect')) as Inspected;

async function poll(manifest: StandManifest): Promise<Record<string, string>> {
  const result = await control(manifest, '/poll');
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  const { outcomes } = result.body as { outcomes: { source: string; outcome: string }[] };
  return Object.fromEntries(outcomes.map(({ source, outcome }) => [source, outcome]));
}

async function snapshot(manifest: StandManifest, id: string) {
  const store = openStore(join(manifest.home, 'board.sqlite'));
  try {
    return await store.db
      .selectFrom('session_snapshot')
      .select(['raw_state', 'detail', 'ended_at', 'absent_since'])
      .where('id', '=', id)
      .executeTakeFirst();
  } finally {
    await store.close();
  }
}

/** A raw doorbell row: the stand has no tasks that would produce one until GitHub is faked. */
async function insertDoorbell(manifest: StandManifest, session: string): Promise<void> {
  const store = openStore(join(manifest.home, 'board.sqlite'));
  try {
    await store.db
      .insertInto('outbox')
      .values({
        kind: 'doorbell',
        dedupe_key: `doorbell:${session}`,
        payload: JSON.stringify({ session, text: 'ring' }),
        state: 'pending',
        next_at: new Date().toISOString(),
        last_error: null,
        external_ref: null,
        parent_outbox_id: null,
        first_attempt_at: null,
        first_delivery_at: null,
      })
      .execute();
  } finally {
    await store.close();
  }
}

async function doorbellState(manifest: StandManifest, session: string) {
  const store = openStore(join(manifest.home, 'board.sqlite'));
  try {
    const row = await store.db
      .selectFrom('outbox')
      .select('state')
      .where('dedupe_key', '=', `doorbell:${session}`)
      .executeTakeFirst();
    return row?.state;
  } finally {
    await store.close();
  }
}

/** Waits until the doorbell's POST has reached the fake. */
async function waitForSendRequest(manifest: StandManifest, session: string): Promise<void> {
  await vi.waitFor(
    async () => {
      expect((await inspect(manifest)).requests).toContainEqual(
        expect.objectContaining({ method: 'POST', path: `/sessions/${session}/send` }),
      );
    },
    { timeout: 20_000, interval: 100 },
  );
}

/**
 * The stand CLI in a child, with `extra` added to its environment. Async: `spawnSync` would block
 * the control endpoint in this process.
 */
function standCli(
  args: string[],
  extra: Record<string, string> = {},
  cwd?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { cwd, env: { ...extra, PATH: process.env['PATH'] ?? '', HOME: osHome, TMPDIR: root } },
      (error, stdout, stderr) => {
        resolve({ code: error === null ? 0 : Number(error.code ?? -1), stdout, stderr });
      },
    );
  });
}

async function fingerprint(manifest: StandManifest) {
  const files = Object.fromEntries(
    ['config.yaml', 'secrets.env', 'token'].map((name) => [
      name,
      readFileSync(join(manifest.home, name), 'utf8'),
    ]),
  );
  const store = openStore(join(manifest.home, 'board.sqlite'));
  try {
    const tables = await sql<{
      name: string;
    }>`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`.execute(store.db);
    const counts: Record<string, number> = {};
    for (const { name } of tables.rows) {
      const result = await sql<{
        n: number;
      }>`SELECT count(*) AS n FROM ${sql.table(name)}`.execute(store.db);
      counts[name] = result.rows[0]?.n ?? -1;
    }
    const sources = await store.db
      .selectFrom('source_state')
      .select(['source', 'blind_reason', 'initialized', 'last_complete_at', 'gone'])
      .orderBy('source')
      .execute();
    return {
      files,
      counts,
      // A source the fake answers has a poll time, which differs between any two runs.
      sources: sources.map((row) => ({
        ...row,
        last_complete_at: row.last_complete_at !== null,
      })),
    };
  } finally {
    await store.close();
  }
}

interface OutboxMessage {
  n: number;
  message: string;
  text: string;
  actions: string[];
}

interface Outbox {
  messages: OutboxMessage[];
  violations: { method: string; params: Record<string, string> }[];
}

const DELIVERY_WAIT = { timeout: 10_000 };

async function outbox(manifest: StandManifest): Promise<Outbox> {
  const result = await control(manifest, '/fake/slack/outbox');
  expect(result.status).toBe(200);
  return result.body as Outbox;
}

function click(
  manifest: StandManifest,
  message: number,
  button: string,
  text?: string,
): Promise<{ status: number; body: unknown }> {
  return control(manifest, '/fake/slack/click', {
    message,
    button,
    ...(text === undefined ? {} : { text }),
  });
}

/** The value of SLACK_API_URL in the stand's generated secrets. */
function slackUrl(manifest: StandManifest): string {
  const match = /^SLACK_API_URL=(.+)$/m.exec(
    readFileSync(join(manifest.home, 'secrets.env'), 'utf8'),
  );
  if (match?.[1] === undefined) throw new Error('secrets.env has no SLACK_API_URL');
  return match[1];
}

/** Requests an operator token and waits until the fake holds its approval message. */
async function requestToken(manifest: StandManifest, name: string): Promise<OutboxMessage> {
  const response = await fetch(`${manifest.daemonUrl}/v1/tokens/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name,
      folder: `/work/${name}`,
      host: 'box',
      hash: createHash('sha256').update(name).digest('hex'),
    }),
  });
  expect(response.ok, await response.text()).toBe(true);
  return vi.waitFor(async () => {
    const found = (await outbox(manifest)).messages.find((message) =>
      message.text.includes(`token ${name} `),
    );
    if (found === undefined) throw new Error(`no message for token ${name}`);
    return found;
  }, DELIVERY_WAIT);
}

function button(message: OutboxMessage, pattern: RegExp): { id: string; item: number } {
  const id = message.actions.find((action) => pattern.test(action));
  if (id === undefined) throw new Error(`no ${String(pattern)} in ${message.actions.join(', ')}`);
  return { id, item: Number(id.split(':')[1]) };
}

async function withStore<T>(
  manifest: StandManifest,
  read: (store: ReturnType<typeof openStore>) => Promise<T>,
): Promise<T> {
  const store = openStore(join(manifest.home, 'board.sqlite'));
  try {
    return await read(store);
  } finally {
    await store.close();
  }
}

function clearedAt(manifest: StandManifest, item: number): Promise<string | null> {
  return withStore(manifest, async (store) => {
    const row = await store.db
      .selectFrom('operator_item')
      .select('cleared_at')
      .where('id', '=', item)
      .executeTakeFirstOrThrow();
    return row.cleared_at;
  });
}

/** Seeds an active task in a column with no orchestrator and asks a question on it as worker. */
async function askQuestion(manifest: StandManifest): Promise<OutboxMessage> {
  await withStore(manifest, (store) =>
    store.db
      .insertInto('task')
      .values({
        project: 'stand',
        tracker_kind: 'github-issues',
        tracker_id: '1',
        key: 'board#1',
        membership: 'active',
        archive_reason: null,
        column: 'dev',
        created_at: new Date().toISOString(),
      })
      .execute(),
  );
  let stderr = '';
  const io: CliIo = {
    isTTY: false,
    stdout: () => undefined,
    stderr: (text) => {
      stderr += text;
    },
  };
  const code = await runCli(['ask', 'board#1', 'Which version?', '--key', 'k', '--json'], {
    env: roleEnv(manifest, 'worker', {}),
    io,
  });
  expect(code, stderr).toBe(0);
  await waitFor(manifest, 'outbox-drained');
  const message = (await outbox(manifest)).messages.find((posted) =>
    posted.text.includes('Which version?'),
  );
  if (message === undefined) throw new Error('the question was not posted');
  return message;
}

function answeredBlock(manifest: StandManifest) {
  return withStore(manifest, async (store) => ({
    block: await store.db
      .selectFrom('block')
      .select(['state', 'outcome'])
      .executeTakeFirstOrThrow(),
    comments: await store.db.selectFrom('comment').select(['author', 'text']).execute(),
  }));
}

/** A second connection takes the fake's envelopes from the gateway; this one acks nothing itself. */
async function silentClient(manifest: StandManifest) {
  const socketUrl = new URL('../socket', slackUrl(manifest));
  socketUrl.protocol = 'ws:';
  const client = new WebSocket(socketUrl);
  const frames: { type: string; envelope_id?: string }[] = [];
  await new Promise<void>((resolve) => {
    client.addEventListener('message', (event) => {
      frames.push(JSON.parse(String(event.data)) as { type: string; envelope_id?: string });
      resolve();
    });
  });
  return { client, frames, types: () => frames.map((frame) => frame.type) };
}

describe('stand', () => {
  it.each<[string, string | undefined, string | undefined, number]>([
    ['the automatic port range file is hidden', undefined, undefined, 1024],
    ['the automatic port range covers 10000 and above', '10000 65535\n', undefined, 1024],
    ['an automatic block comes before a preferred block', '1024 1026\n', undefined, 1027],
    ['the automatic port range covers every allowed port', '1024 65535\n', undefined, 1024],
    ['the only preferred block is occupied', '1027 65535\n', 'EADDRINUSE', 1027],
    ['permissions deny the first preferred block', '32768 60999\n', 'EACCES', 1027],
    ['socket policy denies the first preferred block', '32768 60999\n', 'EPERM', 1027],
  ])('leases test ports when %s', async (_name, automatic, firstError, expectedPort) => {
    const readAutomaticRange = () => {
      if (automatic === undefined) {
        throw Object.assign(new Error('missing TCP port range'), { code: 'ENOENT' });
      }
      return automatic;
    };
    const bindBlock = (port: number) =>
      port === 1024 && firstError !== undefined
        ? Promise.reject(Object.assign(new Error('cannot bind test port'), { code: firstError }))
        : Promise.resolve(port);
    const lease = await leaseStandPorts(readAutomaticRange, bindBlock);
    expect(lease).toEqual({
      claim: expectedPort,
      portRange: { min: expectedPort + 1, max: expectedPort + 2 },
    });
  });

  it.each([
    ['live_home', () => ({ env: { BOARD_HOME: root }, port: 0 })],
    ['live_port', () => ({ env: {}, port: 4777 })],
    ['port_range', () => ({ env: {}, port: portRange.min - 1 })],
    ['port_clash', () => ({ env: {}, port: portRange.min, webPort: portRange.min })],
    ['web_origin', () => ({ env: {}, port: 0, webPort: portRange.min })],
    [
      'live_config',
      () => {
        rmSync(join(liveConfigDir(osHome), 'config.yaml'));
        return { env: {}, port: 0 };
      },
    ],
    ['external_secrets', () => ({ env: { GITHUB_TOKEN: 'real' }, port: 0 })],
    ['env_proxy', () => ({ env: { NODE_USE_ENV_PROXY: '1' }, port: 0 })],
    [
      'unsafe_root',
      () => {
        chmodSync(root, 0o777);
        return { env: {}, port: 0 };
      },
    ],
  ])('refuses %s before creating anything', async (reason, input) => {
    const error: unknown = await startStand({ root, osHome, ...input() }).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(StandRefusedError);
    expect((error as StandRefusedError).reason).toBe(reason);
    expect(readdirSync(root).filter((name) => name.startsWith('spur-board-stand.'))).toEqual([]);
  });

  it('removes the home it created when the daemon cannot start', async () => {
    const taken = await occupyStandPort();
    try {
      await expect(startStand({ root, port: taken.port, env: {}, osHome })).rejects.toThrow(
        `Port ${String(taken.port)} on 127.0.0.1 is in use`,
      );
      expect(readdirSync(root).filter((name) => name.startsWith('spur-board-stand.'))).toEqual([]);
    } finally {
      await taken.close();
    }
  }, 60_000);

  it('keeps a home the caller passed when the daemon cannot start', async () => {
    const home = mkdtempSync(join(root, 'spur-board-stand.'));
    const taken = await occupyStandPort();
    try {
      await expect(startStand({ root, home, port: taken.port, env: {}, osHome })).rejects.toThrow(
        `Port ${String(taken.port)} on 127.0.0.1 is in use`,
      );
      expect(readdirSync(root)).toEqual([basename(home)]);
    } finally {
      await taken.close();
    }
  }, 60_000);

  it.each([
    ['up', ['up'], 'up'],
    ['up with a scenario', ['up', '--scenario', 'walkthrough'], 'up --scenario walkthrough'],
    [
      'up with a port and a scenario',
      ['up', '--port', '0', '--scenario', 'showcase'],
      'up --port 0 --scenario showcase',
    ],
    [
      'a foreground up',
      ['up', '--foreground', '--scenario', 'walkthrough'],
      'up --foreground --scenario walkthrough',
    ],
    ['demo next', ['demo', 'next'], 'demo next'],
    [
      'demo status with a spaced home',
      ['demo', 'status', '--home', '/s/my stand'],
      "demo status --home '/s/my stand'",
    ],
    [
      'demo reset with a quote in the home',
      ['demo', 'reset', '--home', "/s/it's"],
      "demo reset --home '/s/it'\\''s'",
    ],
  ])(
    'refuses %s with external credentials and prints the full command to rerun',
    async (_name, args, rerun) => {
      const refused = await standCli(args, { JIRA_API_TOKEN: 'real-value-123', GH_TOKEN: 'real' });
      expect(refused.code, refused.stderr).toBe(3);
      expect(refused.stderr).toContain('stand refused (external_secrets)');
      expect(refused.stderr).toContain(
        `Run the stand without them: env -u GH_TOKEN -u JIRA_API_TOKEN pnpm stand ${rerun}\n`,
      );
      expect(refused.stderr).not.toContain('real-value-123');
      expect(readdirSync(root).filter((name) => name.startsWith('spur-board-stand.'))).toEqual([]);
    },
  );

  it('keeps host board, Spur, Slack and proxy variables away from the stand daemon', async () => {
    // What a host running a live board and an agent session exports; none is a credential.
    const host = {
      BOARD_HOME: join(base, 'live-home'),
      BOARD_DAEMON_URL: 'http://127.0.0.1:4777',
      SPUR_SESSION: 'live-session',
      SPUR_PROJECT: 'live-project',
      HTTP_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: 'example.invalid',
    };
    // The only live config is under BOARD_HOME: the detached child starts only if it got it.
    writeTestLiveConfig(host.BOARD_HOME);
    rmSync(join(liveConfigDir(osHome), 'config.yaml'));
    const refused = await standCli(['up'], { ...host, SLACK_BOT_TOKEN: 'xoxb-host' });
    expect(refused.code, refused.stderr).toBe(3);
    expect(refused.stderr).toContain('stand refused (external_secrets)');
    expect(refused.stderr).not.toContain('xoxb-host');
    expect(readdirSync(root).filter((name) => name.startsWith('spur-board-stand.'))).toEqual([]);

    const started = await standCli(['up'], host);
    expect(started.code, started.stderr).toBe(0);
    const { home } = JSON.parse(started.stdout) as { home: string };
    try {
      // The daemon runs in the stand process, so its environment is the daemon's.
      const pid = readManifest(home)?.pid;
      if (pid === undefined) throw new Error('the stand wrote no manifest');
      const names = readFileSync(`/proc/${String(pid)}/environ`, 'utf8')
        .split('\0')
        .filter((entry) => entry !== '')
        .map((entry) => entry.slice(0, entry.indexOf('=')));
      expect(names).toContain('HOME');
      for (const name of Object.keys(host)) expect(names).not.toContain(name);
      expect(names.filter(isScrubbed)).toEqual([]);
    } finally {
      const downed = await standCli(['down', '--home', home]);
      expect(downed.code, downed.stderr).toBe(0);
    }
  }, 60_000);

  it('refuses a passed home holding files it did not create, without writing through links', async () => {
    const outside = join(base, 'live-config.yaml');
    writeFileSync(outside, 'live: true\n');
    const home = mkdtempSync(join(root, 'spur-board-stand.'));
    symlinkSync(outside, join(home, 'config.yaml'));
    await expect(startStand({ root, home, port: 0, env: {}, osHome })).rejects.toThrow(
      /did not create/,
    );
    expect(readFileSync(outside, 'utf8')).toBe('live: true\n');
    expect(readdirSync(home)).toEqual(['config.yaml']);
  });

  it('refuses a passed home whose spawn log is a symlink', async () => {
    const outside = join(base, 'outside.log');
    writeFileSync(outside, '');
    const home = mkdtempSync(join(root, 'spur-board-stand.'));
    mkdirSync(join(home, 'logs'));
    symlinkSync(outside, join(home, 'logs', 'stand.log'));
    await expect(startStand({ root, home, port: 0, env: {}, osHome })).rejects.toThrow(
      /did not create/,
    );
  });

  it.each([
    ['the home is writable by others', 'home', 0o777, /not a stand directory/],
    ['the home is readable by others', 'home', 0o755, /not a stand directory/],
    ['its logs directory is writable by others', 'logs', 0o777, /did not create/],
    ['its logs directory is readable by others', 'logs', 0o750, /did not create/],
  ])('refuses a passed home when %s', async (_name, which, mode, message) => {
    const home = mkdtempSync(join(root, 'spur-board-stand.'));
    mkdirSync(join(home, 'logs'), { mode: 0o700 });
    chmodSync(which === 'home' ? home : join(home, 'logs'), mode);
    await expect(startStand({ root, home, port: 0, env: {}, osHome })).rejects.toThrow(message);
    expect(readdirSync(join(home, 'logs'))).toEqual([]);
  });

  it('refuses a passed home that is the live board home', async () => {
    const home = mkdtempSync(join(root, 'spur-board-stand.'));
    // The live board's own config; the stand writes nothing beside it.
    writeTestLiveConfig(home);
    const error: unknown = await startStand({
      root,
      home,
      port: 0,
      env: { BOARD_HOME: home },
      osHome,
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(StandRefusedError);
    expect((error as StandRefusedError).reason).toBe('live_home');
    expect(readdirSync(home)).toEqual(['config.yaml']);
  });

  it('points WEB_DIST at the web package build directory', () => {
    expect(basename(WEB_DIST)).toBe('dist');
    const pkg = JSON.parse(readFileSync(join(WEB_DIST, '..', 'package.json'), 'utf8')) as {
      name: string;
    };
    expect(pkg.name).toBe('@spur-board/web');
  });

  it('up prints the webUrl built from the live publicOrigin template', async () => {
    writeTestLiveConfig(liveConfigDir(osHome), { web: LIVE_WEB });
    const started = await standCli(['up']);
    expect(started.code, started.stderr).toBe(0);
    const shown = JSON.parse(started.stdout) as {
      home: string;
      daemonUrl: string;
      webUrl?: string;
    };
    try {
      const match = /^https:\/\/(\d+)\.local\.example$/.exec(shown.webUrl ?? '');
      expect(match, started.stdout).not.toBeNull();
      const webPort = Number(match?.[1]);
      expect(webPort).toBe(portRange.min);
      expect(webPort).not.toBe(Number(new URL(shown.daemonUrl).port));
      expect(readManifest(shown.home)?.webUrl).toBe(shown.webUrl);
      expect((await webGet(webPort, `${String(webPort)}.local.example`)).status).not.toBe(403);
      expect((await webGet(webPort, `127.0.0.1:${String(webPort)}`)).status).toBe(403);
    } finally {
      const downed = await standCli(['down', '--home', shown.home]);
      expect(downed.code, downed.stderr).toBe(0);
    }
  }, 60_000);

  it.each<[string, (first: number, hold: () => Promise<void>) => Promise<string | undefined>]>([
    [
      'a foreground start, at the start check',
      async (first, hold) => {
        stand = await retryWebPort({ port: 0, env: {}, osHome }, first, async (webPort) => {
          if (webPort === first) await hold();
          return startStand({ root, port: 0, webPort, env: {}, osHome, webRoot: base });
        });
        return stand.manifest().webUrl;
      },
    ],
    [
      'a foreground start, at the web bind',
      async (first, hold) => {
        stand = await retryWebPort({ port: 0, env: {}, osHome }, first, (webPort) =>
          startStand({
            root,
            port: 0,
            webPort,
            env: {},
            osHome,
            webRoot: base,
            ...(webPort === first ? { afterPortCheck: hold } : {}),
          }),
        );
        return stand.manifest().webUrl;
      },
    ],
    [
      'up, before its detached child starts',
      async (_first, hold) => {
        // `up` creates the home right before it spawns the child, which takes the port later.
        const holding = vi.waitFor(
          async () => {
            expect(readdirSync(root).some((name) => name.startsWith('spur-board-stand.'))).toBe(
              true,
            );
            await hold();
          },
          { timeout: 30_000, interval: 5 },
        );
        const starting = standCli(['up']);
        // Observe either failure now, and wait for startup so a launched child can be stopped.
        await Promise.allSettled([holding, starting]);
        const started = await starting;
        expect(started.code, started.stderr).toBe(0);
        const shown = JSON.parse(started.stdout) as { home: string; webUrl?: string };
        try {
          await holding;
          return shown.webUrl;
        } finally {
          const downed = await standCli(['down', '--home', shown.home]);
          expect(downed.code, downed.stderr).toBe(0);
        }
      },
    ],
  ])(
    'takes the next free web port when the picked one is taken in %s',
    async (_name, run) => {
      writeTestLiveConfig(liveConfigDir(osHome), { web: LIVE_WEB });
      const first = await pickWebPort({ port: 0, env: {}, osHome });
      expect(first).toBe(portRange.min);
      let held: Server | undefined;
      const hold = async (): Promise<void> => {
        held = await listenLoopback(portRange.min);
      };
      try {
        const webUrl = await run(portRange.min, hold);
        expect(held?.listening).toBe(true);
        const match = /^https:\/\/(\d+)\.local\.example$/.exec(webUrl ?? '');
        expect(match, webUrl).not.toBeNull();
        const webPort = Number(match?.[1]);
        expect(webPort).toBe(portRange.max);
        // The attempt on the taken port left no home behind.
        expect(readdirSync(root).filter((name) => name.startsWith('spur-board-stand.'))).toEqual(
          stand === undefined ? [] : [basename(stand.manifest().home)],
        );
      } finally {
        if (held !== undefined) await closeLoopback(held);
      }
    },
    90_000,
  );

  it('returns without arming cleanup timers when the requested API port is taken', async () => {
    const taken = await occupyStandPort();
    const preload = `data:text/javascript,${encodeURIComponent(`
      import { writeSync } from 'node:fs';
      const set = globalThis.setTimeout;
      globalThis.setTimeout = (callback, delay, ...args) => {
        if (delay === 15000 || delay === 5000) {
          writeSync(2, 'unexpected cleanup timer\\n');
          return set(callback, 0, ...args);
        }
        return set(callback, delay, ...args);
      };
    `)}`;
    try {
      const started = await standCli(['up', '--port', String(taken.port)], {
        NODE_OPTIONS: `--import=${preload}`,
      });
      expect(started.code, started.stderr).toBe(1);
      expect(started.stderr).toContain('The stand did not start. Log:');
      expect(started.stderr).toContain(`Port ${String(taken.port)} on 127.0.0.1 is in use`);
      expect(started.stderr).not.toContain('unexpected cleanup timer');
      expect(readdirSync(root).filter((name) => name.startsWith('spur-board-stand.'))).toEqual([]);
    } finally {
      await taken.close();
    }
  }, 60_000);

  it('fails without a retry when a requested web port is taken', async () => {
    writeTestLiveConfig(liveConfigDir(osHome), { web: LIVE_WEB });
    const taken = await occupyStandPort();
    try {
      const started = await standCli(['up', '--web-port', String(taken.port)]);
      expect(started.code).toBe(1);
      expect(started.stderr).toContain(`Port ${String(taken.port)} on 127.0.0.1 is in use`);
      expect(readdirSync(root).filter((name) => name.startsWith('spur-board-stand.'))).toEqual([]);
    } finally {
      await taken.close();
    }
  }, 60_000);

  it('serves the 503 hint without a built SPA and the SPA when built', async () => {
    writeTestLiveConfig(liveConfigDir(osHome), { web: LIVE_WEB });
    const webPort = await pickWebPort({ port: 0, env: {}, osHome });
    if (webPort === undefined) throw new Error('no web port picked');
    const host = `${String(webPort)}.local.example`;
    stand = await startStand({
      root,
      port: 0,
      webPort,
      env: {},
      osHome,
      webRoot: join(base, 'no-web'),
    });
    expect(stand.manifest().webUrl).toBe(`https://${host}`);
    const missing = await webGet(webPort, host);
    expect(missing.status).toBe(503);
    expect(missing.body).toContain('UI is not built');
    await stand.stop();
    stand = undefined;

    stand = await startStand({
      root,
      port: 0,
      webPort,
      env: {},
      osHome,
      webRoot: inject('webAssetsRoot'),
    });
    checked = stand.manifest();
    const built = await new Promise<{ status: number; type: string | undefined }>(
      (resolve, reject) => {
        request({ host: '127.0.0.1', port: webPort, path: '/', headers: { host } }, (res) => {
          res.resume();
          resolve({ status: res.statusCode ?? 0, type: res.headers['content-type'] });
        })
          .on('error', reject)
          .end();
      },
    );
    expect(built.status).toBe(200);
    expect(built.type).toContain('text/html');
    const before = readManifest(checked.home)?.webUrl;
    expect(before).toBe(`https://${host}`);
    const reset = await control(checked, '/reset');
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    expect(readManifest(checked.home)?.webUrl).toBe(before);
    expect((await webGet(webPort, host)).status).toBe(200);
  }, 60_000);

  it('streams a blind Spur in the next status frame on the web port', async () => {
    writeTestLiveConfig(liveConfigDir(osHome), { web: LIVE_WEB });
    const webPort = await pickWebPort({ port: 0, env: {}, osHome });
    if (webPort === undefined) throw new Error('no web port picked');
    const host = `${String(webPort)}.local.example`;
    stand = await startStand({
      root,
      port: 0,
      webPort,
      env: {},
      osHome,
      webRoot: join(base, 'no-web'),
    });
    checked = stand.manifest();
    const events = webEvents(webPort, host);
    try {
      await events.next((frame) => frame.event === 'hello', 20_000);
      await fake(checked, 'fail', { mode: 'refuse', route: 'all' });
      const moved = await control(checked, '/clock', { shiftMs: 40 * 60_000 });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      // The runner's own scheduled poll turns the refused, shifted Spur blind.
      await vi.waitFor(
        async () => {
          const { sources } = await webStatus(webPort, host);
          expect(sources.find(({ source }) => source === 'spur')?.blindReason).toBe('stale');
        },
        { timeout: 20_000, interval: 500 },
      );
      // A frame read in flight when Spur turned blind may predate it.
      const blindAt = Date.now() + 1000;
      const frame = await events.next(
        ({ event, at }) => event === 'status' && at >= blindAt,
        45_000,
      );
      const data = JSON.parse(frame.data) as {
        spurUnavailable: string | null;
        sources: { source: string; blindReason: string | null }[];
      };
      expect(data.sources.find(({ source }) => source === 'spur')?.blindReason).toBe('stale');
      expect(data.spurUnavailable).not.toBeNull();
      const { services } = await webStatus(webPort, host);
      expect(services.find(({ service }) => service === 'spur')?.state).toBe('failing');
    } finally {
      events.close();
    }
  }, 90_000);

  it('starts on a passed home that holds only its spawn log', async () => {
    const home = mkdtempSync(join(root, 'spur-board-stand.'));
    mkdirSync(join(home, 'logs'), { mode: 0o700 });
    writeFileSync(join(home, 'logs', 'stand.log'), '', { mode: 0o600 });
    stand = await startStand({ root, home, port: 0, env: {}, osHome });
    checked = stand.manifest();
    expect(stand.manifest().home).toBe(realpathSync(home));
  }, 60_000);

  it('starts a stand', async () => {
    const manifest = await up();
    const { home } = manifest;
    expect(statSync(home).mode & 0o777).toBe(0o700);
    for (const name of ['stand.json', 'secrets.env', 'token'])
      expect(statSync(join(home, name)).mode & 0o777, name).toBe(0o600);
    expectPrivateDatabase(home);
    expect(standManifest.parse(JSON.parse(readFileSync(join(home, 'stand.json'), 'utf8')))).toEqual(
      manifest,
    );
    const config: unknown = YAML.parse(readFileSync(join(home, 'config.yaml'), 'utf8'));
    expect(configSchema.safeParse(config).success).toBe(true);
    expect((config as { web?: { spurUiOrigin?: string } }).web?.spurUiOrigin).toBe(
      'https://spur.stand.invalid',
    );
    expect((await fetch(`${manifest.daemonUrl}/v1/schema`)).status).toBe(200);
    const status = await operatorStatus(manifest);
    expect(status.code, status.stderr).toBe(0);
    const parsed = statusOutputSchema.parse(JSON.parse(status.stdout));
    expect(parsed.daemon.version).toBe(expectedVersion());
  }, 60_000);

  it('reports the checkout release when launched from an unrelated directory', async () => {
    const started = await standCli(['up', '--port', '0'], {}, base);
    expect(started.code, started.stderr).toBe(0);
    const { home } = JSON.parse(started.stdout) as { home: string };
    try {
      const manifest = readManifest(home);
      if (manifest === undefined) throw new Error('the stand wrote no manifest');
      const status = await operatorStatus(manifest);
      expect(status.code, status.stderr).toBe(0);
      expect(statusOutputSchema.parse(JSON.parse(status.stdout)).daemon.version).toBe(
        expectedVersion(),
      );
    } finally {
      const stopped = await standCli(['down', '--home', home]);
      expect(stopped.code, stopped.stderr).toBe(0);
    }
  }, 60_000);

  it('leaves no source blind', async () => {
    const manifest = await up();
    await waitFor(manifest, 'sources-polled');
    const store = openStore(join(manifest.home, 'board.sqlite'));
    try {
      const rows = await store.db
        .selectFrom('source_state')
        .select(['source', 'blind_reason'])
        .execute();
      expect(rows.map((row) => row.source).sort()).toEqual(SOURCES);
      for (const row of rows) expect(row.blind_reason, row.source).toBeNull();
    } finally {
      await store.close();
    }
    const status = await operatorStatus(manifest);
    expect(status.code, status.stderr).toBe(0);
    const parsed = JSON.parse(status.stdout) as {
      sources: { source: string; blindReason: string | null }[];
    };
    expect(parsed.sources.map((source) => source.source).sort()).toEqual(SOURCES);
    for (const source of parsed.sources)
      expect(['config', 'auth']).not.toContain(source.blindReason);
  }, 60_000);

  it('rejects unauthenticated or foreign-host control calls', async () => {
    const manifest = await up();
    const before = await instance(manifest);
    const port = Number(new URL(manifest.controlUrl).port);
    const host = `127.0.0.1:${String(port)}`;
    const bearer = `Bearer ${manifest.controlToken}`;
    expect(await rawReset(manifest, { host })).toBe(401);
    expect(await rawReset(manifest, { host, authorization: 'Bearer wrong' })).toBe(401);
    expect(
      await rawReset(manifest, { host: `localhost:${String(port)}`, authorization: bearer }),
    ).toBe(403);
    expect(
      await rawReset(manifest, { host: `127.0.0.1:${String(port + 1)}`, authorization: bearer }),
    ).toBe(403);
    expect(await rawReset(manifest, { host, authorization: bearer, origin: 'http://evil' })).toBe(
      403,
    );
    expect(await instance(manifest)).toBe(before);
    await waitFor(manifest, 'api-ready');
  }, 60_000);

  it('reset equals a fresh start', async () => {
    const manifest = await up();
    const fresh = await fingerprint(manifest);
    expect(fresh.counts['conversation']).toBe(1);
    expect((await outbox(manifest)).messages.map(({ text }) => text)).toEqual([
      'spur-board\n\n> spur-board is live: 0 tasks, 0 for you',
    ]);
    const before = await instance(manifest);

    const request = await fetch(`${manifest.daemonUrl}/v1/tokens/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'extra',
        folder: '/work/extra',
        host: 'box',
        hash: createHash('sha256').update('extra').digest('hex'),
      }),
    });
    expect(request.ok, await request.text()).toBe(true);
    writeFileSync(join(manifest.home, 'config.yaml'), '# edited\n', { flag: 'a' });
    expect(await fingerprint(manifest)).not.toEqual(fresh);

    expect((await control(manifest, '/reset')).status).toBe(200);
    const after = stand?.manifest();
    if (after === undefined) throw new Error('stand stopped');
    expect(readManifest(after.home)).toEqual(after);
    const reset = await fingerprint(after);
    expect(reset.counts['conversation']).toBe(1);
    expect(reset).toEqual(fresh);
    expect((await outbox(after)).messages.map(({ text }) => text)).toEqual([
      'spur-board\n\n> spur-board is live: 0 tasks, 0 for you',
    ]);
    expectPrivateDatabase(after.home);
    expect(await instance(after)).not.toBe(before);
    const status = await operatorStatus(after);
    expect(status.code, status.stderr).toBe(0);
    expect(statusOutputSchema.parse(JSON.parse(status.stdout)).daemon.version).toBe(
      expectedVersion(),
    );
  }, 60_000);

  it('reset --product-version restarts the daemon on that version', async () => {
    const manifest = await up();
    const version = async () => {
      const current = stand?.manifest();
      if (current === undefined) throw new Error('stand stopped');
      const status = await operatorStatus(current);
      expect(status.code, status.stderr).toBe(0);
      return statusOutputSchema.parse(JSON.parse(status.stdout)).daemon.version;
    };
    expect((await control(manifest, '/reset', { version: '9.9.9' })).status).toBe(200);
    expect(await version()).toBe('9.9.9');
    expect((await control(manifest, '/reset')).status).toBe(200);
    expect(await version()).toBe('9.9.9');
    expect((await control(manifest, '/reset', { version: '' })).status).toBe(400);
    const misplaced = await standCli(['up', '--product-version', 'x']);
    expect(misplaced.code).toBe(2);
    expect(misplaced.stderr).toContain('--product-version goes only with reset');
  }, 60_000);

  it('gives each stand its own random role sessions and keeps them across reset', async () => {
    const first = await up();
    const other = await startStand({ root, port: 0, env: {}, osHome });
    try {
      for (const role of ['worker', 'orchestrator', 'curator'] as const) {
        expect(first.roles[role]).toMatch(/^stand-(worker|qa|curator)-[0-9a-f]{24}$/);
        expect(other.manifest().roles[role]).not.toBe(first.roles[role]);
      }
    } finally {
      await other.stop();
    }
    expect((await control(first, '/reset')).status).toBe(200);
    expect(stand?.manifest().roles).toEqual(first.roles);
  }, 60_000);

  it('answers worker and orchestrator calls after up and after reset', async () => {
    const manifest = await up();
    // A Spur poll has listed them by now; the seeded sessions must survive it.
    await waitFor(manifest, 'sources-polled');
    for (const role of ['worker', 'orchestrator'] as const) {
      const result = await operatorStatus(manifest, role);
      expect(result.code, `${role}: ${result.stderr}`).toBe(0);
    }
    expect((await control(manifest, '/reset')).status).toBe(200);
    const after = stand?.manifest();
    if (after === undefined) throw new Error('stand stopped');
    await waitFor(after, 'sources-polled');
    for (const role of ['worker', 'orchestrator'] as const) {
      const result = await operatorStatus(after, role);
      expect(result.code, `${role}: ${result.stderr}`).toBe(0);
    }
  }, 60_000);

  it('aborts reset, keeps every file and waits for the old daemon to let go', async () => {
    // A board tick that stalls until released keeps the daemon from stopping within its timeout.
    let release: () => void = () => undefined;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Released in finally too, so a failed assertion cannot leave afterEach waiting on it.
    try {
      stand = await startStand({
        root,
        port: 0,
        env: {},
        osHome,
        shutdownTimeoutMs: 300,
        tick: () => stalled,
      });
      const current = stand;
      const manifest = current.manifest();
      await waitFor(manifest, 'api-ready');
      const files = ['config.yaml', 'secrets.env', 'token', 'board.sqlite'];
      const before = files.map((name) => statSync(join(manifest.home, name)).ino);
      const result = await control(manifest, '/reset');
      expect(result.status).toBe(500);
      expect(JSON.stringify(result.body)).toContain('did not stop cleanly');
      expect(files.map((name) => statSync(join(manifest.home, name)).ino)).toEqual(before);

      // A failed reset starts the stand's own shutdown: `stopping` reports it before `exited`.
      await current.stopping;
      // The old daemon still tears down: the stand has not exited and the lock is still held.
      let exited: number | undefined;
      void current.exited.then((code) => {
        exited = code;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(exited).toBeUndefined();
      expect(() => acquireLock(join(manifest.home, 'board.lock'))).toThrow();

      release();
      expect(await current.exited).toBe(1);
      acquireLock(join(manifest.home, 'board.lock')).release();
    } finally {
      release();
    }
  }, 60_000);

  it('a stop during a stalled reset waits for the retiring daemon and exits 1', async () => {
    let release: () => void = () => undefined;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Released in finally too, so a failed assertion cannot leave afterEach waiting on it.
    try {
      stand = await startStand({
        root,
        port: 0,
        env: {},
        osHome,
        shutdownTimeoutMs: 300,
        tick: () => stalled,
      });
      const current = stand;
      const manifest = current.manifest();
      await waitFor(manifest, 'api-ready');
      const log = join(manifest.home, 'logs', 'daemon.log');
      const reset = control(manifest, '/reset');
      // The reset has signalled the old daemon, which now waits for the stalled tick.
      await vi.waitFor(
        () => {
          expect(readFileSync(log, 'utf8')).toContain('"msg":"shutting down"');
        },
        { timeout: 10_000 },
      );
      let stopped: number | undefined;
      const stopping = current.stop().then((code) => {
        stopped = code;
        return code;
      });
      expect((await reset).status).toBe(500);
      // Past the shutdown timeout the old daemon still holds its lock, and stop has not resolved.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(stopped).toBeUndefined();
      expect(() => acquireLock(join(manifest.home, 'board.lock'))).toThrow();

      release();
      expect(await stopping).toBe(1);
      expect(await current.exited).toBe(1);
      acquireLock(join(manifest.home, 'board.lock')).release();
    } finally {
      release();
    }
  }, 60_000);

  it('poll reports every source', async () => {
    const manifest = await up();
    const polled = await control(manifest, '/poll');
    expect(polled.status).toBe(200);
    const { outcomes } = polled.body as { outcomes: { source: string; outcome: string }[] };
    // The fakes answer Spur, GitHub pull requests, GitHub Issues and Jira.
    expect(Object.fromEntries(outcomes.map(({ source, outcome }) => [source, outcome]))).toEqual({
      spur: 'delivered',
      'github-issues:stand:stand-org/board': 'delivered',
      'github:stand:stand-org/board': 'delivered',
      'jira:stand-jira': 'delivered',
      'github:stand-jira:stand-org/service': 'delivered',
    });
    expect(outcomes).toHaveLength(SOURCES.length);
    const unknown = await control(manifest, '/poll', { source: 'nope' });
    expect(unknown.status).toBe(400);
    expect((unknown.body as { sources: string[] }).sources.sort()).toEqual(SOURCES);
  }, 60_000);

  it('poll, wait and a restore follow the session sources of the session-provider scenario', async () => {
    stand = await startStand({ root, port: 0, env: {}, osHome, scenario: 'session-provider' });
    const manifest = stand.manifest();
    checked = manifest;
    await waitFor(manifest, 'scenario');
    const polled = await control(manifest, '/poll', { source: 'sessions:provider' });
    expect(polled.status, JSON.stringify(polled.body)).toBe(200);
    const { outcomes } = polled.body as { outcomes: { source: string; outcome: string }[] };
    expect(outcomes).toContainEqual({ source: 'sessions:provider', outcome: 'delivered' });
    const unknown = await control(manifest, '/poll', { source: 'nope' });
    expect(unknown.status).toBe(400);
    expect((unknown.body as { sources: string[] }).sources.sort()).toEqual(
      [...SOURCES, 'sessions:provider'].sort(),
    );
    await waitFor(manifest, 'sources-polled');

    // Without its row the provider is what sources-polled still misses.
    const store = openStore(join(manifest.home, 'board.sqlite'));
    try {
      await store.db.deleteFrom('source_state').where('source', '=', 'sessions:provider').execute();
    } finally {
      await store.close();
    }
    const missing = await control(manifest, '/wait', {
      condition: 'sources-polled',
      timeoutMs: 0,
    });
    expect(missing.status).toBe(504);
    expect(missing.body).toMatchObject({ diagnostics: { missing: ['sessions:provider'] } });
    await waitFor(manifest, 'sources-polled');

    const reset = await control(manifest, '/reset');
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    expect(reset.body).toMatchObject({ snapshot: 'restored' });
    const restored = await control(manifest, '/fake', {
      system: 'provider',
      verb: 'inspect',
      args: {},
    });
    expect((restored.body as Inspected).sessions).toContainEqual(
      expect.objectContaining({ id: 'prov-1', project: 'stand-remote' }),
    );
    expect((await inspect(manifest)).sessions.map(({ id }) => id)).not.toContain('prov-1');
  }, 90_000);

  it('lists a request the fake provider does not model under system provider', async () => {
    const provider = SCENARIOS.find(({ name }) => name === 'session-provider');
    if (provider?.config?.adapters === undefined) throw new Error('no session-provider config');
    const drifted: Scenario = {
      ...provider,
      name: 'provider-drift',
      config: {
        ...provider.config,
        adapters: {
          sessionSources: [
            {
              name: 'provider',
              baseUrl: 'http://provider.stand.invalid/drift',
              idPrefix: 'prov-',
              allowPlainHttp: true,
            },
          ],
        },
      },
      seed: () => Promise.resolve({}),
      settled: () => Promise.resolve({ ok: true }),
    };
    stand = await startStand({
      root,
      port: 0,
      env: {},
      osHome,
      scenarios: [drifted],
      scenario: 'provider-drift',
    });
    const manifest = stand.manifest();
    expect((await poll(manifest))['sessions:provider']).toBe('failed');
    const log = await control(manifest, '/violations');
    expect(log.status).toBe(409);
    expect(log.body).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          system: 'provider',
          path: expect.stringMatching(/^\/drift\/sessions/) as unknown,
          reason: 'route',
        }),
      ]) as unknown,
    });
  }, 60_000);

  it('posts a question to the fake Slack and a click answers it', async () => {
    const manifest = await up();
    expect(new URL(slackUrl(manifest)).hostname).toBe('127.0.0.1');
    const question = await askQuestion(manifest);
    expect(question.text).toContain('Which version?');
    expect(question.actions).toEqual([]);

    const answer = await click(manifest, question.n, 'answer', 'Use v2.');
    expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 200 });
    await vi.waitFor(async () => {
      const { block, comments } = await answeredBlock(manifest);
      expect(block).toEqual({ state: 'unblocked', outcome: 'done' });
      expect(comments).toContainEqual({ author: 'operator', text: 'Use v2.' });
    }, DELIVERY_WAIT);
    // The answer rings the asking worker; the fake Spur takes the doorbell, so the outbox drains.
    await waitFor(manifest, 'outbox-drained');
    expect((await outbox(manifest)).violations).toEqual([]);
  }, 60_000);

  it('tears the fake down with stop and restores it on reset', async () => {
    const manifest = await up();
    const url = slackUrl(manifest);
    await requestToken(manifest, 'before');
    const unknown = await fetch(`${url}no.such.method`, { method: 'POST', body: 'a=1' });
    expect(await unknown.json()).toEqual({ ok: false, error: 'unknown_method' });
    const before = await outbox(manifest);
    expect(before.messages).not.toEqual([]);
    expect(before.violations).toEqual([{ method: 'no.such.method', params: { a: '1' } }]);

    expect((await control(manifest, '/reset')).status).toBe(200);
    const current = stand;
    if (current === undefined) throw new Error('stand stopped');
    const after = current.manifest();
    expect(slackUrl(after)).toBe(url);
    await waitFor(after, 'outbox-drained');
    const restored = await outbox(after);
    expect(restored.violations).toEqual([]);
    expect(restored.messages).toHaveLength(1);
    expect(restored.messages[0]?.text).toBe(
      'spur-board\n\n> spur-board is live: 0 tasks, 0 for you',
    );

    const message = await requestToken(after, 'after');
    const close = button(message, /^item:\d+:close$/);
    expect(await click(after, message.n, close.id)).toEqual({
      status: 200,
      body: { ok: true, responses: [`Closed I${String(close.item)}.`] },
    });
    expect(await clearedAt(after, close.item)).not.toBeNull();

    // The stand stops here, so the violation check afterEach runs happens now.
    const log = await control(after, '/violations');
    expect(log.status, JSON.stringify(log.body)).toBe(200);
    checked = undefined;
    expect(await current.stop()).toBe(0);
    await expect(fetch(`${url}auth.test`, { method: 'POST' })).rejects.toThrow();
  }, 60_000);

  it('folds the fake Slack unknown methods into the shared log, and reset clears them', async () => {
    const manifest = await up();
    const unknown = await fetch(`${slackUrl(manifest)}no.such.method`, {
      method: 'POST',
      body: 'a=1',
    });
    expect(await unknown.json()).toEqual({ ok: false, error: 'unknown_method' });

    const log = await control(manifest, '/violations');
    expect(log.status).toBe(409);
    expect(log.body).toMatchObject({ total: 1 });
    expect((log.body as { items: unknown[] }).items).toContainEqual({
      system: 'slack',
      method: 'no.such.method',
      params: { a: '1' },
    });
    const cli = await standCli(['violations', '--home', manifest.home]);
    expect(cli.code, cli.stderr).toBe(1);
    expect(cli.stdout).toContain('no.such.method');
    const status = await standCli(['status', '--home', manifest.home, '--json']);
    expect(status.code, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ violations: 1 });
    expect((await outbox(manifest)).violations).toEqual([
      { method: 'no.such.method', params: { a: '1' } },
    ]);

    const reset = await control(manifest, '/reset');
    expect(reset.status).toBe(200);
    expect((reset.body as { violationsCleared: number }).violationsCleared).toBeGreaterThanOrEqual(
      1,
    );
    const after = await control(manifest, '/violations');
    expect(after, JSON.stringify(after.body)).toMatchObject({ status: 200, body: { total: 0 } });
    const clean = await standCli(['violations', '--home', manifest.home]);
    expect(clean.code, clean.stderr).toBe(0);
  }, 60_000);

  it('stamps the fake and the daemon from one injected clock', async () => {
    const offset = 30 * 24 * 60 * 60 * 1_000;
    const startedAt = Date.now();
    stand = await startStand({
      root,
      port: 0,
      env: {},
      osHome,
      clock: { now: () => Date.now() + offset },
    });
    let manifest = stand.manifest();
    const message = await requestToken(manifest, 'later');
    const { ts } = JSON.parse(message.message) as { ts: string };
    const raised = await withStore(manifest, (store) =>
      store.db
        .selectFrom('operator_item')
        .select('raised_at')
        .where('item_key', '=', 'token:later')
        .executeTakeFirstOrThrow(),
    );
    for (const at of [Number(ts) * 1_000, Date.parse(raised.raised_at)]) {
      expect(at).toBeGreaterThanOrEqual(startedAt + offset);
      expect(at).toBeLessThanOrEqual(startedAt + offset + 60_000);
    }
    const seededToken = () =>
      withStore(manifest, (store) =>
        store.db
          .selectFrom('operator_token')
          .select('requested_at')
          .where('name', '=', 'stand')
          .executeTakeFirstOrThrow(),
      );
    expect(Date.parse((await seededToken()).requested_at)).toBeGreaterThanOrEqual(
      startedAt + offset,
    );

    // A runtime shift reaches the answer, fake Slack, core and fake Spur, and outlives a reset.
    const shift = 24 * 60 * 60 * 1_000;
    const shifted = startedAt + offset + shift;
    const moved = await control(manifest, '/clock', { shiftMs: shift });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const answer = moved.body as { now: string; offsetMs: number };
    expect(answer.offsetMs).toBe(shift);
    expect(Date.parse(answer.now)).toBeGreaterThanOrEqual(shifted);
    const stampsOf = async (name: string) => {
      const posted = await requestToken(manifest, name);
      const item = await withStore(manifest, (store) =>
        store.db
          .selectFrom('operator_item')
          .select('raised_at')
          .where('item_key', '=', `token:${name}`)
          .executeTakeFirstOrThrow(),
      );
      return [
        Number((JSON.parse(posted.message) as { ts: string }).ts) * 1_000,
        Date.parse(item.raised_at),
      ];
    };
    for (const at of await stampsOf('shifted')) expect(at).toBeGreaterThanOrEqual(shifted);
    await vi.waitFor(async () => {
      const { requests } = (await inspect(manifest)) as unknown as { requests: { at: string }[] };
      expect(requests.some(({ at }) => Date.parse(at) >= shifted)).toBe(true);
    }, DELIVERY_WAIT);

    const reset = await control(manifest, '/reset');
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    manifest = stand.manifest();
    expect(Date.parse((await seededToken()).requested_at)).toBeGreaterThanOrEqual(shifted);
    for (const at of await stampsOf('after-reset')) expect(at).toBeGreaterThanOrEqual(shifted);
    // A day's shift crosses the open-block threshold and the digest slots; nothing goes unmodelled.
    const log = await control(manifest, '/violations');
    expect(log, JSON.stringify(log.body)).toMatchObject({ status: 200, body: { total: 0 } });
  }, 60_000);

  it('runs fake slack outbox and click through the real CLI', async () => {
    const manifest = await up();
    const question = await askQuestion(manifest);

    const listed = await standCli(['fake', 'slack', 'outbox', '--home', manifest.home]);
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).toContain('Which version?');

    const answered = await standCli([
      'fake',
      'slack',
      'click',
      String(question.n),
      'answer',
      '--text',
      'Use v2.',
      '--home',
      manifest.home,
    ]);
    expect(answered.code, answered.stderr).toBe(0);
    await vi.waitFor(async () => {
      expect((await answeredBlock(manifest)).block).toEqual({
        state: 'unblocked',
        outcome: 'done',
      });
    }, DELIVERY_WAIT);

    const missing = await standCli([
      'fake',
      'slack',
      'click',
      '999',
      'answer',
      '--text',
      'x',
      '--home',
      manifest.home,
    ]);
    expect(missing.code, missing.stderr).toBe(1);

    const usage = await standCli([
      'fake',
      'slack',
      'click',
      'abc',
      'answer',
      '--home',
      manifest.home,
    ]);
    expect(usage.code).toBe(2);
    expect(usage.stderr).toContain('fake slack click needs a message number and a button');
    expect(usage.stderr).toContain('pnpm stand help');

    // --text belongs to fake slack click only.
    const stray = await standCli(['reset', '--text', 'x', '--home', manifest.home]);
    expect(stray.code, stray.stdout).toBe(2);
    expect(stray.stderr).toContain("Unknown option '--text'");
    expect(stray.stderr).toContain('pnpm stand help');
  }, 60_000);

  it('approves a token and closes an item by click', async () => {
    const manifest = await up();
    const first = await requestToken(manifest, 'alpha');
    const second = await requestToken(manifest, 'beta');
    const approve = button(first, /^token:\d+:approve$/);
    const close = button(second, /^item:\d+:close$/);

    expect(await click(manifest, first.n, close.id)).toMatchObject({
      status: 400,
      body: { actions: first.actions },
    });
    expect(await clearedAt(manifest, close.item)).toBeNull();
    expect((await click(manifest, 999, close.id)).status).toBe(404);

    expect(await click(manifest, first.n, approve.id)).toEqual({
      status: 200,
      body: { ok: true, responses: ['alpha: approved'] },
    });
    expect(await click(manifest, second.n, close.id)).toEqual({
      status: 200,
      body: { ok: true, responses: [`Closed I${String(close.item)}.`] },
    });
    const token = await withStore(manifest, (store) =>
      store.db
        .selectFrom('operator_token')
        .select('status')
        .where('name', '=', 'alpha')
        .executeTakeFirstOrThrow(),
    );
    expect(token.status).toBe('approved');
    expect(await clearedAt(manifest, close.item)).not.toBeNull();
  }, 60_000);

  it('answers 504 without an ack and 503 on a closed socket, after validating', async () => {
    const manifest = await up();
    const message = await requestToken(manifest, 'silent');
    const close = button(message, /^item:\d+:close$/);

    const { client, types } = await silentClient(manifest);

    expect((await click(manifest, 999, close.id)).status).toBe(404);
    expect((await click(manifest, message.n, 'nope')).status).toBe(400);
    expect((await click(manifest, message.n, 'answer')).status).toBe(400);
    expect((await click(manifest, message.n, close.id, 'extra')).status).toBe(400);
    expect(types()).toEqual(['hello']);

    expect((await click(manifest, message.n, close.id)).status).toBe(504);
    expect(types()).toEqual(['hello', 'probe']);
    expect(await clearedAt(manifest, close.item)).toBeNull();

    const closed = new Promise((resolve) => {
      client.addEventListener('close', resolve);
    });
    client.close();
    await closed;
    expect((await click(manifest, message.n, close.id)).status).toBe(503);
    expect(types()).toEqual(['hello', 'probe']);
    expect(await clearedAt(manifest, close.item)).toBeNull();
  }, 60_000);

  it('sends no action when the probe is acked after the 504', async () => {
    const manifest = await up();
    const message = await requestToken(manifest, 'late');
    const close = button(message, /^item:\d+:close$/);
    const { client, frames, types } = await silentClient(manifest);

    expect((await click(manifest, message.n, close.id)).status).toBe(504);
    const probe = frames.find((frame) => frame.type === 'probe');
    if (probe === undefined) throw new Error('no probe arrived');
    client.send(JSON.stringify({ envelope_id: probe.envelope_id }));

    // A late action would reach this client, not the gateway, so the frames are what can fail.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(types()).toEqual(['hello', 'probe']);
    expect(await clearedAt(manifest, close.item)).toBeNull();
  }, 60_000);

  describe('fake GitHub', () => {
    const REPO = 'stand-org/board';
    const pr = (manifest: StandManifest, number: number, verb: string, extra = {}) =>
      control(manifest, '/fake', {
        system: 'github',
        verb,
        args: { repo: REPO, number, ...extra },
      });
    const fail = (manifest: StandManifest, args: Record<string, unknown>) =>
      control(manifest, '/fake', { system: 'github', verb: 'fail', args });

    /** The PR's stored facts, or undefined when no poll has written them. */
    async function snapshot(manifest: StandManifest, number: number): Promise<PrFacts | undefined> {
      const store = openStore(join(manifest.home, 'board.sqlite'));
      try {
        const row = await store.db
          .selectFrom('pr_snapshot')
          .select('detail')
          .where('number', '=', number)
          .executeTakeFirst();
        return row === undefined ? undefined : (JSON.parse(row.detail) as PrFacts);
      } finally {
        await store.close();
      }
    }

    async function polled(manifest: StandManifest, number: number): Promise<PrFacts> {
      const result = await control(manifest, '/poll');
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      const facts = await snapshot(manifest, number);
      if (facts === undefined) throw new Error(`no pr_snapshot row for ${String(number)}`);
      return facts;
    }

    /** A stand whose GitHub fake knows no repo, so every PR poll is a violation; not checked. */
    async function upUnknownRepos(spurBaseUrl?: string): Promise<StandManifest> {
      stand = await startStand({
        root,
        port: 0,
        env: {},
        osHome,
        githubRepos: [],
        ...(spurBaseUrl === undefined ? {} : { spurBaseUrl }),
      });
      return stand.manifest();
    }

    interface Log {
      total: number;
      items: { system: string }[];
    }

    it('answers 409 and exits 1 on a violation from the GitHub fake alone', async () => {
      const manifest = await upUnknownRepos();
      expect((await control(manifest, '/poll')).status).toBe(200);
      const log = await control(manifest, '/violations');
      expect(log.status).toBe(409);
      const { total, items } = log.body as Log;
      expect(total).toBeGreaterThan(0);
      expect(new Set(items.map(({ system }) => system))).toEqual(new Set(['github']));
      const cli = await standCli(['violations', '--home', manifest.home]);
      expect(cli.code, cli.stderr).toBe(1);
    }, 60_000);

    it('keeps both fakes in one log, and reset counts both', async () => {
      const manifest = await upUnknownRepos(DRIFT_URL);
      expect((await control(manifest, '/poll')).status).toBe(200);
      const log = await control(manifest, '/violations');
      expect(log.status).toBe(409);
      const { total, items } = log.body as Log;
      expect(total).toBe(items.length);
      expect(new Set(items.map(({ system }) => system))).toEqual(new Set(['spur', 'github']));
      const reset = await control(manifest, '/reset');
      expect(reset.status).toBe(200);
      expect(
        (reset.body as { violationsCleared: number }).violationsCleared,
      ).toBeGreaterThanOrEqual(total);
    }, 60_000);

    it('leaves doctor GraphQL at the network guard, out of the fake', async () => {
      const manifest = await up();
      const doctor = await fetch(`${manifest.daemonUrl}/v1/doctor`);
      expect(doctor.status).toBe(200);
      await doctor.body?.cancel();
      const { items } = (await control(manifest, '/violations')).body as Log;
      expect(items.filter(({ system }) => system === 'github')).toEqual([]);
    }, 60_000);

    it('learns an unlinked PR closed without a merge and hides it 7 days later', async () => {
      const manifest = await up();
      const unlinked = async () => {
        const status = await operatorStatus(manifest);
        expect(status.code, status.stderr).toBe(0);
        return JSON.parse(status.stdout) as {
          unlinkedPrs: { number: number; state: string }[];
          hiddenUnlinkedPrs: number;
        };
      };
      expect((await pr(manifest, 31, 'create')).status).toBe(200);
      expect((await polled(manifest, 31)).state).toBe('open');
      expect((await unlinked()).unlinkedPrs).toContainEqual(
        expect.objectContaining({ number: 31, state: 'open' }),
      );

      expect((await pr(manifest, 31, 'close')).status).toBe(200);
      const poll = await control(manifest, '/poll');
      expect(poll.status, JSON.stringify(poll.body)).toBe(200);
      const { outcomes } = poll.body as { outcomes: { source: string; outcome: string }[] };
      expect(outcomes).toContainEqual({ source: `github:stand:${REPO}`, outcome: 'delivered' });
      expect((await snapshot(manifest, 31))?.state).toBe('closed');

      const week = 8 * 24 * 60 * 60 * 1_000;
      expect((await control(manifest, '/clock', { shiftMs: week })).status).toBe(200);
      const later = await unlinked();
      expect(later.unlinkedPrs.map(({ number }) => number)).not.toContain(31);
      expect(later.hiddenUnlinkedPrs).toBe(1);
      const log = await control(manifest, '/violations');
      expect(log, JSON.stringify(log.body)).toMatchObject({ status: 200, body: { total: 0 } });
    }, 60_000);

    it('drives the fake through the CLI, with --home on either side', async () => {
      const { home } = await up();
      const created = await standCli(['fake', '--home', home, 'github', 'pr', '7', 'create']);
      expect(created.code, created.stderr).toBe(0);
      const approved = await standCli(['fake', 'github', 'pr', '7', 'approve', '--home', home]);
      expect(approved.code, approved.stderr).toBe(0);
      const failed = await standCli(['fake', '--home', home, 'github', 'fail', 'hang']);
      expect(failed.code, failed.stderr).toBe(0);
      expect((await standCli(['fake', '--home', home, 'github', 'pr', '7', 'nope'])).code).toBe(2);
      const cleared = await standCli(['fake', '--home', home, 'github', 'fail', 'clear']);
      expect(cleared.code, cleared.stderr).toBe(0);
    }, 60_000);

    it('stops reading the PR of an archived task', async () => {
      const manifest = await up();
      const ok = async (route: string, body: object) => {
        const result = await control(manifest, route, body);
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        return result.body;
      };
      /** One operation as the operator, through the public API. */
      const op = async (id: string, input: object) => {
        const token = readFileSync(manifest.tokenPath, 'utf8').trim();
        const response = await fetch(`${manifest.daemonUrl}/v1/ops/${id}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ input }),
        });
        const body: unknown = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(200);
      };
      const requests = async () =>
        (
          (await ok('/fake', { system: 'github', verb: 'inspect', args: {} })) as {
            requests: { seq: number; operation: string; repo: string; numbers: number[] }[];
          }
        ).requests.filter(({ repo }) => repo === REPO);
      const names =
        (operation: string, number: number) =>
        (entry: Awaited<ReturnType<typeof requests>>[number]) =>
          entry.operation === operation && entry.numbers.includes(number);
      const linked = async (number: number) => {
        const store = openStore(join(manifest.home, 'board.sqlite'));
        try {
          return await store.db
            .selectFrom('link')
            .innerJoin('task', 'task.id', 'link.task_id')
            .select('task.key')
            .where('link.entity', '=', 'pr')
            .where('link.number', '=', number)
            .execute();
        } finally {
          await store.close();
        }
      };
      for (const number of [1, 2])
        await ok('/fake', {
          system: 'github',
          verb: 'issue-open',
          args: { repo: REPO, number, title: `Stand issue ${String(number)}` },
        });
      await poll(manifest);
      for (const number of [1, 2]) {
        const closing = [{ number, repository: { nameWithOwner: REPO } }];
        expect(
          (await pr(manifest, number, 'create', { seed: { closingIssuesReferences: closing } }))
            .status,
        ).toBe(200);
      }
      await poll(manifest);
      expect(await linked(1)).toEqual([{ key: `${REPO}#1` }]);
      expect(await linked(2)).toEqual([{ key: `${REPO}#2` }]);
      expect((await pr(manifest, 2, 'merge')).status).toBe(200);
      await poll(manifest);

      const before = await requests();
      expect(before.some(names('PrIndex', 2))).toBe(true);
      const boundary = Math.max(...before.map(({ seq }) => seq));
      await op('task.archive', { task: `${REPO}#2` });
      // PR 1 moves past PR 2, so the next cursor leaves PR 2 behind.
      expect((await pr(manifest, 1, 'approve')).status).toBe(200);
      // `/poll` restarts the runner, so this fresh adapter reads PR 2 once at the cursor tie.
      await poll(manifest);
      const restarted = Math.max(...(await requests()).map(({ seq }) => seq));
      // The scheduled poll after it lists PR 1 only: wait until the one after that has begun.
      const next = await vi.waitFor(
        async () => {
          const batches = (await requests()).filter(
            ({ seq, operation }) => seq > restarted && operation === 'PrBatch',
          );
          const second = batches[1];
          if (second === undefined) throw new Error('no second scheduled poll yet');
          return second.seq;
        },
        { timeout: 20_000, interval: 250 },
      );

      const after = (await requests()).filter(({ seq }) => seq > boundary);
      const indexes = after.filter(({ operation }) => operation === 'PrIndex');
      expect(indexes.length).toBeGreaterThan(0);
      for (const { numbers } of indexes) expect(numbers).toEqual([1]);
      const scheduled = after.filter(({ seq }) => seq > restarted && seq < next);
      expect(scheduled.filter(names('PrIndex', 1))).not.toEqual([]);
      expect(scheduled.filter(({ numbers }) => numbers.includes(2))).toEqual([]);
      const log = await control(manifest, '/violations');
      expect(log, JSON.stringify(log.body)).toMatchObject({ status: 200, body: { total: 0 } });
    }, 60_000);

    it('drives the issues fake through the CLI into the real adapter', async () => {
      const manifest = await up();
      const { home } = manifest;
      const run = async (args: string[]): Promise<void> => {
        const result = await standCli(['fake', '--home', home, 'github', 'issue', ...args]);
        expect(result.code, result.stderr).toBe(0);
      };
      await run(['3', 'open', '--title', 'Stand task']);
      await run(['3', 'label', 'on-board', 'bug']);
      await run(['3', 'milestone', 'Sprint 1']);
      await run(['4', 'open']);
      await run(['4', 'close']);
      expect((await standCli(['fake', '--home', home, 'github', 'issue', '4', 'close'])).code).toBe(
        1,
      );
      expect((await standCli(['fake', '--home', home, 'github', 'issue', '4', 'nope'])).code).toBe(
        2,
      );
      const polled = await control(manifest, '/poll');
      expect(polled.status).toBe(200);
      const { outcomes } = polled.body as { outcomes: { source: string; outcome: string }[] };
      expect(outcomes).toContainEqual({
        source: 'github-issues:stand:stand-org/board',
        outcome: 'delivered',
      });
      const store = openStore(join(home, 'board.sqlite'));
      try {
        const rows = await store.db
          .selectFrom('ticket_snapshot')
          .select('detail')
          .where('source', '=', 'github-issues:stand:stand-org/board')
          .execute();
        const byKey = new Map(
          rows.map(({ detail }) => {
            const facts = JSON.parse(detail) as { key: string; status: string };
            return [facts.key, facts];
          }),
        );
        expect(byKey.get(`${REPO}#3`)).toMatchObject({
          title: 'Stand task',
          status: 'open',
          labels: ['on-board', 'bug'],
          sprint: 'Sprint 1',
        });
        // A timed poll may have seen #4 while it was open; the board then reads its detail.
        if (byKey.has(`${REPO}#4`)) expect(byKey.get(`${REPO}#4`)?.status).toBe('closed');
        for (const key of byKey.keys()) expect([`${REPO}#3`, `${REPO}#4`]).toContain(key);
      } finally {
        await store.close();
      }
      expect((await control(manifest, '/violations')).status).toBe(200);
    }, 60_000);

    it('runs the real adapter against the fake', async () => {
      const manifest = await up();
      expect((await pr(manifest, 7, 'create')).status).toBe(200);
      const result = await control(manifest, '/poll');
      expect(result.status).toBe(200);
      const { outcomes } = result.body as { outcomes: { source: string; outcome: string }[] };
      const bySource = Object.fromEntries(outcomes.map((o) => [o.source, o.outcome]));
      expect(bySource['github:stand:stand-org/board']).toBe('delivered');
      expect(bySource['github:stand-jira:stand-org/service']).toBe('delivered');
      expect(await snapshot(manifest, 7)).toMatchObject({ repo: REPO, number: 7, state: 'open' });
      expect(
        YAML.parse(readFileSync(join(manifest.home, 'config.yaml'), 'utf8')),
      ).not.toHaveProperty('adapters.github.baseUrl');
      expect((await control(manifest, '/violations')).status).toBe(200);
    }, 60_000);

    it('walks every verb through the control endpoint and the real daemon', async () => {
      const manifest = await up();
      const sha = 'c'.repeat(40);
      expect((await pr(manifest, 8, 'create')).status).toBe(200);
      const first = await polled(manifest, 8);
      expect(first).toMatchObject({
        author: 'stand-agent',
        headBranch: 'stand-8',
        mergeable: 'mergeable',
        mergeState: 'blocked',
        requiredChecks: [{ name: 'build', state: 'pending' }],
        reviews: [],
        reviewRequests: [{ kind: 'user', id: 'stand-reviewer', asCodeOwner: false }],
      });
      expect(first.checks.map((check) => check.name)).toEqual(['build', 'status/lint']);

      let previous = first.updatedAt;
      /** Applies a verb, polls, and checks the verb moved `updatedAt` forward. */
      const step = async (verb: string, extra = {}): Promise<PrFacts> => {
        expect((await pr(manifest, 8, verb, extra)).status).toBe(200);
        const facts = await polled(manifest, 8);
        expect(Date.parse(facts.updatedAt), verb).toBeGreaterThan(Date.parse(previous));
        previous = facts.updatedAt;
        return facts;
      };

      const approved = await step('approve');
      expect(approved.reviewRequests).toEqual([]);
      expect(approved.reviews).toMatchObject([
        { reviewer: 'stand-reviewer', state: 'approved', commitSha: first.headSha },
      ]);
      expect(approved.feedback).toMatchObject([
        { kind: 'review', author: { login: 'stand-reviewer', type: 'user' } },
      ]);
      expect(approved.feedbackComplete).toBe(true);

      const red = await step('ci-red');
      expect(red.mergeState).toBe('blocked');
      expect(red.requiredChecks).toMatchObject([{ name: 'build', state: 'failure' }]);
      expect(red.checks.find((c) => c.name === 'status/lint')?.state).toBe('pending');

      const green = await step('ci-green');
      expect(green.mergeState).toBe('clean');
      expect(green.checks.map((check) => check.state)).toEqual(['success', 'success']);

      expect(await step('conflict')).toMatchObject({
        mergeable: 'conflicting',
        mergeState: 'dirty',
      });

      expect((await pr(manifest, 8, 'push', { sha: 'nope' })).status).toBe(400);
      const pushed = await step('push', { sha });
      expect(pushed).toMatchObject({
        headSha: sha,
        mergeable: 'mergeable',
        mergeState: 'blocked',
        reviews: [{ reviewer: 'stand-reviewer', commitSha: first.headSha }],
      });
      expect(pushed.checks.map((check) => check.state)).toEqual(['pending', 'pending']);

      const again = await pr(manifest, 8, 'create', { seed: { title: 'overwritten' } });
      expect(again.status).toBe(409);
      expect((await polled(manifest, 8)).title).toBe(pushed.title);

      expect(await step('merge')).toMatchObject({
        state: 'merged',
        mergeable: 'unknown',
        mergeState: 'unknown',
      });
      expect((await pr(manifest, 8, 'approve')).status).toBe(409);
      expect((await pr(manifest, 99, 'approve')).status).toBe(404);
    }, 120_000);

    it('a reset removes fake pull requests', async () => {
      const manifest = await up();
      expect((await pr(manifest, 9, 'create')).status).toBe(200);
      await polled(manifest, 9);
      expect((await control(manifest, '/reset')).status).toBe(200);
      const after = stand?.manifest();
      if (after === undefined) throw new Error('stand stopped');
      expect((await control(after, '/poll')).status).toBe(200);
      const store = openStore(join(after.home, 'board.sqlite'));
      try {
        expect(await store.db.selectFrom('pr_snapshot').selectAll().execute()).toEqual([]);
      } finally {
        await store.close();
      }
      expect((await pr(after, 9, 'approve')).status).toBe(404);
    }, 60_000);

    it('bounds a poll under hang, then resets and stops', async () => {
      const manifest = await up();
      await waitFor(manifest, 'sources-polled');
      expect((await fail(manifest, { mode: 'hang' })).status).toBe(200);
      const bounded = await control(manifest, '/poll', { timeoutMs: 300 });
      expect(bounded.status).toBe(504);
      expect((await control(manifest, '/reset')).status).toBe(200);
      const after = stand?.manifest();
      if (after === undefined) throw new Error('stand stopped');
      // The failure went with the reset: this poll answers.
      const result = await control(after, '/poll', { timeoutMs: 20_000 });
      expect(result.status).toBe(200);
      const current = stand;
      stand = undefined;
      // This test stops its own stand, which then cannot answer the log check.
      checked = undefined;
      await current?.stop();
    }, 60_000);

    it.each<[string, Record<string, unknown>]>([
      ['hang', { mode: 'hang' }],
      ['delay', { mode: 'delay', ms: 600_000 }],
    ])(
      'stops in time with %s set and two polls sent',
      async (_name, failure) => {
        const manifest = await up();
        await waitFor(manifest, 'sources-polled');
        expect((await fail(manifest, failure)).status).toBe(200);
        const polls = [control(manifest, '/poll'), control(manifest, '/poll')];
        let answered = false;
        for (const poll of polls)
          void poll.then(
            () => {
              answered = true;
            },
            () => {
              answered = true;
            },
          );
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(answered).toBe(false);
        const started = Date.now();
        const current = stand;
        stand = undefined;
        // This test stops its own stand, which then cannot answer the log check.
        checked = undefined;
        await current?.stop();
        expect(Date.now() - started).toBeLessThan(10_000);
        await Promise.allSettled(polls);
      },
      60_000,
    );
  });

  describe('fake Jira', () => {
    it('drives the Jira fake through the CLI into the real adapter', async () => {
      const manifest = await up();
      const { home } = manifest;
      const jira = (args: string[]) => standCli(['fake', '--home', home, 'jira', ...args]);
      const run = async (args: string[]): Promise<void> => {
        const result = await jira(args);
        expect(result.code, result.stderr).toBe(0);
      };
      await run(['issue', 'STAND-1', '--title', 'Stand ticket']);
      await run(['issue', 'STAND-1', '--status', 'In Progress']);
      await run(['issue', 'STAND-2']);
      expect((await jira(['issue', 'STAND-2'])).code).toBe(1);
      expect((await jira(['issue', 'STAND-2', '--status', 'Blocked'])).code).toBe(1);
      expect((await jira(['issue', 'OPS-1'])).code).toBe(1);
      expect((await jira(['issue', 'stand-3'])).code).toBe(2);
      expect((await jira(['issue', 'STAND-3', '--repo', 'stand-org/board'])).code).toBe(2);
      await run(['fail', 'server-error']);
      await run(['fail', 'clear']);

      const polled = await control(manifest, '/poll');
      expect(polled.status).toBe(200);
      const { outcomes } = polled.body as { outcomes: { source: string; outcome: string }[] };
      expect(outcomes).toContainEqual({ source: 'jira:stand-jira', outcome: 'delivered' });
      const store = openStore(join(home, 'board.sqlite'));
      try {
        const rows = await store.db
          .selectFrom('ticket_snapshot')
          .select('detail')
          .where('source', '=', 'jira:stand-jira')
          .execute();
        const byKey = new Map(
          rows.map(({ detail }) => {
            const facts = JSON.parse(detail) as { key: string; title: string; status: string };
            return [facts.key, facts];
          }),
        );
        expect(byKey.get('STAND-1')).toMatchObject({
          title: 'Stand ticket',
          status: 'In Progress',
          inFilter: true,
          url: 'https://jira.stand.invalid/browse/STAND-1',
        });
        expect(byKey.get('STAND-2')).toMatchObject({ status: 'To Do' });
        expect([...byKey.keys()].sort()).toEqual(['STAND-1', 'STAND-2']);
      } finally {
        await store.close();
      }
      expect((await control(manifest, '/violations')).status).toBe(200);
    }, 60_000);
  });
});

describe('fake Spur in a running stand', () => {
  const HELD: [string, Record<string, unknown>][] = [
    ['hang', { mode: 'hang', route: 'send' }],
    ['delay', { mode: 'delay', route: 'send', ms: 60_000 }],
  ];

  it('carries list facts to the snapshot and marks an unlisted session absent', async () => {
    const manifest = await up();
    await fake(manifest, 'session', { id: 'run-1', status: 'running', state: 'waiting' });
    await fake(manifest, 'session', { id: 'stop-1', status: 'stopped', state: 'stale' });
    await fake(manifest, 'session', {
      id: 'done-1',
      status: 'completed',
      state: 'stale',
      retain: true,
    });
    await fake(manifest, 'session', { id: 'kill-1' });
    expect((await poll(manifest))['spur']).toBe('delivered');

    for (const [id, status, health] of [
      ['run-1', 'running', 'waiting'],
      ['stop-1', 'stopped', 'stale'],
      ['done-1', 'completed', 'stale'],
    ] as const) {
      const row = await snapshot(manifest, id);
      expect(row, id).toMatchObject({ raw_state: status, ended_at: null, absent_since: null });
      expect(JSON.parse(row?.detail ?? '{}'), id).toMatchObject({ health });
    }
    expect((await snapshot(manifest, 'kill-1'))?.absent_since).toBeNull();

    // absent_since is set only on a row that exists, so the session was listed once above.
    await fake(manifest, 'session', { id: 'kill-1', status: 'killed' });
    await poll(manifest);
    expect((await snapshot(manifest, 'kill-1'))?.absent_since).not.toBeNull();
    expect((await snapshot(manifest, 'run-1'))?.absent_since).toBeNull();
  }, 60_000);

  it('logs spur restarted on a scheduled poll after restart', async () => {
    const manifest = await up();
    await waitFor(manifest, 'sources-polled');
    const log = join(manifest.home, 'logs', 'daemon.log');
    expect(readFileSync(log, 'utf8')).not.toContain('"msg":"spur restarted"');
    await fake(manifest, 'restart');
    await vi.waitFor(
      () => {
        expect(readFileSync(log, 'utf8')).toContain('"msg":"spur restarted"');
      },
      { timeout: 20_000, interval: 100 },
    );
  }, 60_000);

  it('serves the adapter poll, the session lookup and the send port from one fake', async () => {
    const manifest = await up();
    await waitFor(manifest, 'sources-polled');
    await fake(manifest, 'session', { id: 'list-1' });
    expect((await poll(manifest))['spur']).toBe('delivered');
    expect(await snapshot(manifest, 'list-1')).toMatchObject({ raw_state: 'running' });
    expect((await inspect(manifest)).requests).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/sessions' }),
    );

    // Refused first, so live-1 never reaches a snapshot and identity must look it up.
    await fake(manifest, 'fail', { mode: 'refuse', route: 'list' });
    await fake(manifest, 'session', { id: 'live-1' });
    const status = await boardStatus({
      ...roleEnv(manifest, 'worker', {}),
      SPUR_SESSION: 'live-1',
    });
    expect(status.code, status.stderr).toBe(0);
    expect(await snapshot(manifest, 'live-1')).toBeUndefined();
    expect((await inspect(manifest)).requests).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/sessions/live-1' }),
    );

    await insertDoorbell(manifest, 'list-1');
    await vi.waitFor(
      async () => {
        expect((await inspect(manifest)).sends).toContainEqual(
          expect.objectContaining({ session: 'list-1', message: 'ring' }),
        );
        expect(await doorbellState(manifest, 'list-1')).toBe('done');
      },
      { timeout: 20_000, interval: 100 },
    );
  }, 60_000);

  it('passes the daemon doctor Spur checks without a violation', async () => {
    const manifest = await up();
    const response = await fetch(`${manifest.daemonUrl}/v1/doctor`);
    expect(response.status).toBe(200);
    const { checks } = (await response.json()) as { checks: { id: string; status: string }[] };
    const byId = new Map(checks.map((check) => [check.id, check.status]));
    expect(byId.get('spur.api')).toBe('pass');
    expect(byId.get('spur.send')).toBe('pass');
    expect(byId.get('spur.version')).toBe('pass');
  }, 60_000);

  it('passes the provider doctor checks twice, warns about its plain HTTP and a refused token', async () => {
    const manifest = await up();
    expect((await control(manifest, '/seed', { scenario: 'session-provider' })).status).toBe(200);
    const seeded = stand?.manifest() ?? manifest;
    let version = '';
    for (let run = 0; run < 2; run++) {
      const response = await fetch(`${seeded.daemonUrl}/v1/doctor`);
      expect(response.status).toBe(200);
      const report = (await response.json()) as {
        version: string;
        checks: { id: string; status: string }[];
      };
      const { checks } = report;
      if (run === 0) version = report.version;
      const byId = new Map(checks.map((check) => [check.id, check.status]));
      for (const id of ['provider.api', 'provider.token', 'provider.contract', 'provider.send'])
        expect(byId.get(id), id).toBe('pass');
      expect(byId.get('provider.plain_http')).toBe('warning');
      expect(byId.get('spur.version')).toBe('pass');
    }
    // The probes name the board's release, the report's `version`, to the provider.
    const probes = (
      (await control(seeded, '/fake', { system: 'provider', verb: 'inspect', args: {} })).body as {
        requests: { method: string; path: string; route: string; boardVersion?: string }[];
      }
    ).requests.filter(
      ({ route, path }) =>
        route === 'info' ||
        route === 'list' ||
        path === '/sessions/prov-spur-board-doctor-probe/send',
    );
    expect(probes.map(({ route }) => route)).toEqual(
      expect.arrayContaining(['info', 'list', 'send']),
    );
    expect(version).not.toBe('');
    expect(probes.filter(({ boardVersion }) => boardVersion !== version)).toEqual([]);
    const wrong = 'wrong-token-wrong-token-wrong-token';
    const set = { system: 'provider', verb: 'token', args: { value: wrong } };
    expect((await control(seeded, '/fake', set)).status).toBe(200);
    // The daemon serves a doctor report for 5 s of its clock before it probes again.
    expect((await control(seeded, '/clock', { shiftMs: 6_000 })).status).toBe(200);
    const refused = (await (await fetch(`${seeded.daemonUrl}/v1/doctor`)).json()) as {
      checks: { id: string; status: string; fix: string | null }[];
    };
    expect(refused.checks.find(({ id }) => id === 'provider.token')).toMatchObject({
      status: 'warning',
      fix: "The provider refused the token: make the key's value match the provider's token, then restart the board: provider (SESSION_SOURCE_TOKEN_PROVIDER).",
    });
    expect(JSON.stringify(refused)).not.toContain(PROVIDER_TOKEN);
    expect((await control(seeded, '/violations')).body).toMatchObject({ total: 0 });
  }, 120_000);

  it('reset replaces the fake and reports an empty log', async () => {
    const manifest = await up();
    await fake(manifest, 'session', { id: 'old-1' });
    await fake(manifest, 'restart');
    await fake(manifest, 'fail', { mode: '5xx', route: 'detail' });
    const start = 'stand-spur-1';
    expect((await inspect(manifest)).instanceId).not.toBe(start);

    const reset = await control(manifest, '/reset');
    expect(reset).toMatchObject({ status: 200, body: { violationsCleared: 0 } });
    const after = await inspect(manifest);
    expect(after.instanceId).toBe(start);
    expect(after.sessions.map((session) => session.id)).not.toContain('old-1');
    expect(after.rules).toEqual({});
  }, 60_000);

  it.each(HELD)(
    'reset does not stall behind a held send: %s',
    async (_name, rule) => {
      const manifest = await up();
      await fake(manifest, 'fail', rule);
      await insertDoorbell(manifest, 'held-1');
      await waitForSendRequest(manifest, 'held-1');
      expect((await control(manifest, '/reset')).status).toBe(200);
    },
    60_000,
  );

  it.each(HELD)(
    'stop does not stall behind a held send: %s',
    async (_name, rule) => {
      stand = await startStand({ root, port: 0, env: {}, osHome });
      const manifest = stand.manifest();
      await fake(manifest, 'fail', rule);
      await insertDoorbell(manifest, 'held-1');
      await waitForSendRequest(manifest, 'held-1');
      expect(await stand.stop()).toBe(0);
    },
    60_000,
  );

  it('records a drifted route, fails the poll and answers 409 on violations', async () => {
    const manifest = await upDrifted();
    expect((await poll(manifest))['spur']).toBe('failed');
    const log = await control(manifest, '/violations');
    expect(log.status).toBe(409);
    expect(log.body).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          method: 'GET',
          path: '/drift/sessions/transitions?limit=1000&kinds=status%2Cstate',
          reason: 'route',
        }),
      ]) as unknown,
    });
  }, 60_000);

  it('reports how many violations a reset dropped', async () => {
    const manifest = await upDrifted();
    await poll(manifest);
    const reset = await control(manifest, '/reset');
    expect(reset.status).toBe(200);
    expect((reset.body as { violationsCleared: number }).violationsCleared).toBeGreaterThanOrEqual(
      1,
    );
  }, 60_000);

  it('drives the fake and reads the log through the CLI on a clean stand', async () => {
    const { home } = await up();
    const session = await standCli([
      'fake',
      '--home',
      home,
      'spur',
      'session',
      's1',
      '--state',
      'stale',
      '--status',
      'stopped',
    ]);
    expect(session.code, session.stderr).toBe(0);
    expect(JSON.parse(session.stdout)).toMatchObject({
      session: { id: 's1', state: 'stale', status: 'stopped' },
    });
    expect((await standCli(['fake', '--home', home, 'spur', 'nope'])).code).toBe(2);
    const violations = await standCli(['violations', '--home', home]);
    expect(violations.code, violations.stderr).toBe(0);
    const status = await standCli(['status', '--home', home, '--json']);
    expect(status.code, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ violations: 0 });
  }, 60_000);

  it('exits 1 on violations and counts them in status on a drifted stand', async () => {
    const manifest = await upDrifted();
    await poll(manifest);
    const violations = await standCli(['violations', '--home', manifest.home]);
    expect(violations.code, violations.stderr).toBe(1);
    const status = await standCli(['status', '--home', manifest.home, '--json']);
    expect(status.code, status.stderr).toBe(0);
    const { violations: count } = JSON.parse(status.stdout) as { violations: number };
    expect(count).toBeGreaterThan(0);
  }, 60_000);
});
