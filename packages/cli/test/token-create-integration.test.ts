import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  integrationTokenRequestSchema,
  tokenRequestSchema,
  type tokenRequestStatusSchema,
} from '@spur-board/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { runCli } from '../src/cli.ts';
import { findTokenFile } from '../src/config.ts';

type Status = z.output<typeof tokenRequestStatusSchema>['status'];

const servers: Server[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** A fake daemon that knows the state of some tokens and accepts every valid request. */
async function fakeDaemon(known: Record<string, Status> = {}) {
  const requests: { url: string; authorization: string | undefined; raw: string }[] = [];
  const states = new Map(Object.entries(known).map(([secret, state]) => [sha256(secret), state]));
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      const url = request.url ?? '';
      requests.push({ url, authorization: request.headers.authorization, raw });
      const body = JSON.parse(raw) as { hash: string; kind?: string };
      const schema = body.kind === undefined ? tokenRequestSchema : integrationTokenRequestSchema;
      const value =
        url === '/v1/tokens/status'
          ? { status: states.get(body.hash) ?? 'unknown' }
          : {
              name: schema.parse(body).name,
              status: 'pending',
              expiresAt: '2026-11-04T10:15:00.000Z',
            };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, requestId: 'request-1', value }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP port.');
  return { url: `http://127.0.0.1:${String(address.port)}`, requests };
}

/** A project folder below a temporary home, with the given files in its `.spur-board`. */
function project(files: Record<string, string> = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'cli-integration-token-')));
  dirs.push(home);
  const folder = join(home, 'project');
  const board = join(folder, '.spur-board');
  mkdirSync(folder);
  if (Object.keys(files).length > 0) mkdirSync(board, { mode: 0o700 });
  for (const [name, secret] of Object.entries(files))
    writeFileSync(join(board, name), `${secret}\n`, { mode: 0o600 });
  return {
    home,
    folder,
    operator: join(board, 'token'),
    integration: join(board, 'integration-token'),
  };
}

async function create(url: string, paths: { home: string; folder: string }, ...flags: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(
    ['token', 'create', '--name', 'watcher', '--into', paths.folder, ...flags],
    {
      env: { BOARD_DAEMON_URL: url },
      home: paths.home,
      io: {
        isTTY: false,
        stdout: (text) => void (stdout += text),
        stderr: (text) => void (stderr += text),
      },
    },
  );
  return { code, stdout, stderr };
}

const INTEGRATION = ['--integration', '--projects', 'a, b'];

describe('token create --integration', () => {
  it('writes a private integration-token file and sends only its hash', async () => {
    const daemon = await fakeDaemon();
    const paths = project();
    const result = await create(
      daemon.url,
      paths,
      ...INTEGRATION,
      '--expires',
      '2027-01-31T18:00:00+02:00',
    );
    expect(result).toMatchObject({ code: 0, stderr: '' });
    const secret = readFileSync(paths.integration, 'utf8').trim();
    expect(secret).toMatch(/^[\w-]{43}$/);
    expect(statSync(paths.integration).mode & 0o777).toBe(0o600);
    expect(statSync(join(paths.folder, '.spur-board')).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(paths.folder, '.spur-board'))).toEqual(['integration-token']);
    expect(daemon.requests.map(({ url, authorization }) => ({ url, authorization }))).toEqual([
      { url: '/v1/tokens/requests', authorization: undefined },
    ]);
    expect(JSON.parse(daemon.requests[0]?.raw ?? '')).toEqual({
      kind: 'integration',
      name: 'watcher',
      folder: paths.folder,
      host: expect.any(String) as string,
      hash: sha256(secret),
      projects: ['a', 'b'],
      validUntil: '2027-01-31T18:00:00+02:00',
    });
    expect(JSON.parse(result.stdout)).toEqual({
      name: 'watcher',
      status: 'pending',
      expiresAt: '2026-11-04T10:15:00.000Z',
      requestHash: sha256(secret).slice(0, 10),
    });
    expect(result.stdout + (daemon.requests[0]?.raw ?? '')).not.toContain(secret);
    // The client's own identity lookup never picks the integration secret up.
    expect(findTokenFile(paths.folder, paths.home)).toBeUndefined();
  });

  it.each(['approved', 'expired', 'denied', 'pending'] as const)(
    'leaves the %s operator token of the folder alone and never asks about it',
    async (state) => {
      const daemon = await fakeDaemon({ 'operator-secret': state });
      const paths = project({ token: 'operator-secret' });
      const before = readFileSync(paths.operator);
      const inode = statSync(paths.operator).ino;
      expect((await create(daemon.url, paths, ...INTEGRATION)).code).toBe(0);
      expect(readFileSync(paths.operator)).toEqual(before);
      expect(statSync(paths.operator).ino).toBe(inode);
      expect(existsSync(paths.integration)).toBe(true);
      expect(daemon.requests.map(({ url }) => url)).toEqual(['/v1/tokens/requests']);
      expect(daemon.requests[0]?.raw).not.toContain(sha256('operator-secret'));
      expect(findTokenFile(paths.folder, paths.home)).toBe('operator-secret');
    },
  );

  it('replaces an expired integration token and refuses an approved one', async () => {
    const files = { token: 'operator-secret', 'integration-token': 'old-secret' };
    const expired = await fakeDaemon({ 'old-secret': 'expired', 'operator-secret': 'approved' });
    const paths = project(files);
    expect((await create(expired.url, paths, ...INTEGRATION)).code).toBe(0);
    expect(readFileSync(paths.integration, 'utf8')).not.toBe('old-secret\n');
    expect(readFileSync(paths.operator, 'utf8')).toBe('operator-secret\n');

    const approved = await fakeDaemon({ 'old-secret': 'approved', 'operator-secret': 'expired' });
    const kept = project(files);
    const refused = await create(approved.url, kept, ...INTEGRATION);
    expect(refused.code).toBe(4);
    expect(refused.stderr).toContain(kept.integration);
    expect(refused.stderr).toContain('Send it as the bearer on the integration listener');
    expect(readFileSync(kept.integration, 'utf8')).toBe('old-secret\n');
    expect(readFileSync(kept.operator, 'utf8')).toBe('operator-secret\n');
  });

  it('leaves an integration token alone when it creates an operator token', async () => {
    const daemon = await fakeDaemon({ 'integration-secret': 'expired' });
    const paths = project({ 'integration-token': 'integration-secret' });
    expect((await create(daemon.url, paths)).code).toBe(0);
    expect(readFileSync(paths.integration, 'utf8')).toBe('integration-secret\n');
    const secret = readFileSync(paths.operator, 'utf8').trim();
    expect(daemon.requests.map(({ url }) => url)).toEqual(['/v1/tokens/requests']);
    expect(JSON.parse(daemon.requests[0]?.raw ?? '')).toEqual({
      name: 'watcher',
      folder: paths.folder,
      host: expect.any(String) as string,
      hash: sha256(secret),
    });
  });

  it.each([
    { flags: ['--projects', 'a'], hint: 'Add --integration' },
    { flags: ['--expires', '2027-01-31T18:00:00Z'], hint: 'Add --integration' },
    { flags: ['--integration'], hint: 'Pass --projects' },
    { flags: ['--integration', '--projects', ''], hint: 'Pass --projects' },
    { flags: ['--integration', '--projects', 'a,'], hint: 'Pass --projects' },
    { flags: ['--integration', '--projects', 'a,a'], hint: 'Pass --projects' },
    { flags: [...INTEGRATION, '--expires', '2027-01-31T18:00:00'], hint: 'Pass --expires' },
    { flags: [...INTEGRATION, '--expires', '2027-01-31'], hint: 'Pass --expires' },
    { flags: [...INTEGRATION, '--expires', ''], hint: 'Pass --expires' },
  ])('refuses $flags as usage before any file or request', async ({ flags, hint }) => {
    const daemon = await fakeDaemon();
    const paths = project();
    const result = await create(daemon.url, paths, ...flags, '--json');
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: { code: 'usage', hint: expect.stringContaining(hint) as string },
    });
    expect(existsSync(join(paths.folder, '.spur-board'))).toBe(false);
    expect(daemon.requests).toEqual([]);
  });
});
