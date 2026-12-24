import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { OPERATIONS } from '@spur-board/contracts';
import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.ts';
import { loadClientConfig } from '../src/config.ts';
import { createMcpServer } from '../src/mcp.ts';
import { clientCatalogVersion } from '../src/version.ts';
import { boardHome, capture, cli, fakeDaemon, warnings } from './support/catalog-daemon.ts';

const otherVersion = 'f'.repeat(64);
const restartHint = "Restart your agent session so `board mcp` loads the daemon's catalog";

async function withMcp<T>(url: string, run: (client: Client) => Promise<T>): Promise<T> {
  const server = createMcpServer({ BOARD_DAEMON_URL: url, BOARD_TOKEN: 'token' }, loadClientConfig);
  const client = new Client({ name: 'version-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

const query = () => ({ name: 'status_get', arguments: {} });
const mutation = () => ({
  name: 'task_add',
  arguments: { task: 'PROJ-123', idempotencyKey: `task-add-${randomUUID()}` },
});
const statusPost = 'POST /v1/ops/status.get';
const schemaGet = 'GET /v1/schema';

function structured(result: Awaited<ReturnType<Client['callTool']>>) {
  return result.structuredContent as {
    code: string;
    hint: string;
    context: { clientVersion?: string; serverVersion?: string };
  };
}

function text(result: Awaited<ReturnType<Client['callTool']>>): string {
  const [first] = result.content as { type: string; text: string }[];
  return first?.text ?? '';
}

describe('catalog version check', () => {
  it('matching versions: the second CLI call and the second MCP call send no schema request', async () => {
    const version = await clientCatalogVersion();
    const cliDaemon = await fakeDaemon({ version, instance: randomUUID() });
    const home = boardHome();
    for (let call = 0; call < 2; call += 1) {
      const result = await cli(cliDaemon.url, home);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(OPERATIONS[0].examples[0].output);
      expect(result.stderr).toBe('');
    }
    expect(cliDaemon.log).toEqual([statusPost, schemaGet, statusPost]);

    const mcpDaemon = await fakeDaemon({ version, instance: randomUUID() });
    await withMcp(mcpDaemon.url, async (client) => {
      for (let call = 0; call < 2; call += 1) {
        const result = await client.callTool(query());
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toEqual(OPERATIONS[0].examples[0].output);
      }
    });
    expect(mcpDaemon.log).toEqual([statusPost, schemaGet, statusPost]);
  });

  it('board mcp re-checks the catalog after a daemon restart and fails the detecting query with the restart-session hint', async () => {
    const version = await clientCatalogVersion();
    const daemon = await fakeDaemon({ version, instance: randomUUID() });
    const schemaRequests = () => daemon.log.filter((entry) => entry === schemaGet).length;
    await withMcp(daemon.url, async (client) => {
      expect((await client.callTool(query())).isError).not.toBe(true);
      expect(schemaRequests()).toBe(1);

      daemon.restart(version);
      expect((await client.callTool(query())).isError).not.toBe(true);
      expect(schemaRequests()).toBe(2);

      daemon.restart(otherVersion);
      const detecting = await client.callTool(query());
      expect(detecting.isError).toBe(true);
      expect(structured(detecting).code).toBe('version_mismatch');
      expect(schemaRequests()).toBe(3);
      expect(daemon.log.slice(-2)).toEqual([statusPost, schemaGet]);

      const before = daemon.log.length;
      const refused = await client.callTool(query());
      expect(refused.isError).toBe(true);
      expect(structured(refused).code).toBe('version_mismatch');
      expect(structured(refused).hint).toContain(restartHint);
      expect(text(refused)).toContain(restartHint);
      expect(structured(refused).context).toEqual({
        clientVersion: version,
        serverVersion: otherVersion,
      });
      expect(daemon.log.slice(before)).toEqual([schemaGet]);
    });
  });

  it('a board mcp mutation that detects a mismatch returns its result and the next call fails', async () => {
    const daemon = await fakeDaemon({ version: otherVersion, instance: randomUUID() });
    await withMcp(daemon.url, async (client) => {
      const applied = await client.callTool(mutation());
      expect(applied.isError).toBeUndefined();
      expect(applied.structuredContent).toEqual(
        OPERATIONS.find((op) => op.id === 'task.add')?.examples[0].output,
      );
      expect(daemon.log).toEqual(['POST /v1/ops/task.add', schemaGet]);

      const refused = await client.callTool(query());
      expect(refused.isError).toBe(true);
      expect(structured(refused).code).toBe('version_mismatch');
      expect(daemon.log).toEqual(['POST /v1/ops/task.add', schemaGet, schemaGet]);
    });
  });

  it('overlapping board mcp calls on a new instance share one schema check', async () => {
    const daemon = await fakeDaemon({
      version: await clientCatalogVersion(),
      instance: randomUUID(),
    });
    const release = daemon.holdSchema();
    await withMcp(daemon.url, async (client) => {
      const calls = Promise.all([client.callTool(query()), client.callTool(query())]);
      await vi.waitFor(
        () => {
          expect(daemon.log.filter((entry) => entry === statusPost)).toHaveLength(2);
        },
        { interval: 5 },
      );
      release();
      const results = await calls;
      for (const result of results) expect(result.isError).not.toBe(true);
    });
    expect(daemon.log.filter((entry) => entry === schemaGet)).toHaveLength(1);
  });

  it('board mcp reports a failed probe as not applied, keeps the mismatch mark and clears it once the daemon serves a matching catalog', async () => {
    const version = await clientCatalogVersion();
    const daemon = await fakeDaemon({ version, instance: randomUUID() });
    await withMcp(daemon.url, async (client) => {
      daemon.restart(otherVersion);
      const detecting = await client.callTool(query());
      expect(structured(detecting).code).toBe('version_mismatch');
      expect(daemon.log).toEqual([statusPost, schemaGet]);

      daemon.state.schemaReady = false;
      let before = daemon.log.length;
      const starting = await client.callTool(query());
      expect(starting.isError).toBe(true);
      expect(structured(starting).code).toBe('daemon_unavailable');
      expect(structured(starting).hint).not.toContain(restartHint);
      expect(daemon.log.slice(before)).toEqual([schemaGet]);

      daemon.state.schemaReady = true;
      daemon.state.brokenSchema = true;
      before = daemon.log.length;
      const broken = await client.callTool(query());
      expect(broken.isError).toBe(true);
      expect(structured(broken).code).toBe('daemon_unavailable');
      expect(daemon.log.slice(before)).toEqual([schemaGet]);

      daemon.state.brokenSchema = false;
      before = daemon.log.length;
      const stillMismatched = await client.callTool(query());
      expect(structured(stillMismatched).code).toBe('version_mismatch');
      expect(structured(stillMismatched).context.serverVersion).toBe(otherVersion);
      expect(daemon.log.slice(before)).toEqual([schemaGet]);

      daemon.restart(version);
      before = daemon.log.length;
      const recovered = await client.callTool(query());
      expect(recovered.isError).not.toBe(true);
      expect(daemon.log.slice(before)).toEqual([schemaGet, statusPost]);

      before = daemon.log.length;
      expect((await client.callTool(query())).isError).not.toBe(true);
      expect(daemon.log.slice(before)).toEqual([statusPost]);
    });
  });

  it('works with the credential when the config directory cannot be created', async () => {
    const credential = 'sbra_prov-7.worker.mrrC0WI0bBf7hC5sKMTDVhIHYlvfbrCm6EmiKqVznPA';
    // HOME and XDG_CONFIG_HOME sit under a regular file: mkdir fails with ENOTDIR, even as root.
    const file = join(boardHome(), 'not-a-directory');
    writeFileSync(file, 'file');
    const daemon = await fakeDaemon({
      version: await clientCatalogVersion(),
      instance: randomUUID(),
    });
    const env = {
      HOME: join(file, 'home'),
      XDG_CONFIG_HOME: join(file, 'xdg'),
      BOARD_DAEMON_URL: daemon.url,
      BOARD_TOKEN: credential,
    };
    const status = capture();
    expect(
      await runCli(['status', '--json'], { env, home: env.HOME, io: status.io }),
      status.stderr,
    ).toBe(0);
    expect(JSON.parse(status.stdout)).toEqual(OPERATIONS[0].examples[0].output);
    const comment = capture();
    expect(
      await runCli(['comment', 'PROJ-123', 'Target v2.'], { env, home: env.HOME, io: comment.io }),
      comment.stderr,
    ).toBe(0);
    const keys = daemon.headers.filter(({ entry }) => entry === 'POST /v1/ops/comment.add');
    expect(keys).toHaveLength(1);
    expect(comment.stderr).toMatch(/[0-9a-f-]{36}/);
    expect(daemon.log).toEqual(
      expect.arrayContaining([
        'POST /v1/ops/status.get',
        'POST /v1/ops/comment.add',
        'GET /v1/schema',
      ]),
    );
    const ops = daemon.headers.filter(({ entry }) => entry.startsWith('POST /v1/ops/'));
    expect(ops).toHaveLength(2);
    for (const { authorization } of ops) expect(authorization).toBe(`Bearer ${credential}`);
    expect(statSync(file).isFile()).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('file');
  });

  it('the CLI warns once per invocation on a mismatch, names the side to update and reuses the cached verdict', async () => {
    const daemon = await fakeDaemon({ version: otherVersion, instance: randomUUID() });
    const home = boardHome();
    for (let call = 0; call < 2; call += 1) {
      const result = await cli(daemon.url, home);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(OPERATIONS[0].examples[0].output);
      const lines = warnings(result.stderr);
      expect(lines).toHaveLength(1);
      // The status.get example reports daemon 0.4.0, newer than this source CLI (0.1.0).
      expect(lines[0]).toContain('update this CLI');
      expect(lines[0]).toContain('spur-board@0.4.0');
      expect(lines[0]).not.toContain('board service restart');
    }
    expect(daemon.log.filter((entry) => entry === schemaGet)).toHaveLength(1);
    // Two commands plus one release read for the warning; the second call reuses that release.
    expect(daemon.log.filter((entry) => entry === statusPost)).toHaveLength(3);
    expect(existsSync(join(home, 'version-check.json'))).toBe(true);
  });

  it.each([
    {
      case: 'one instance reads the release once',
      restart: false,
      unwritable: false,
      hold: 'none',
      overlap: false,
      reservedAgoMs: undefined,
      reads: 1,
      sides: ['client', 'client'],
    },
    {
      case: 'a new instance reads the release again',
      restart: true,
      unwritable: false,
      hold: 'none',
      overlap: false,
      reservedAgoMs: undefined,
      reads: 2,
      sides: ['client', 'client'],
    },
    {
      case: 'an unwritable cache reads no release',
      restart: false,
      unwritable: true,
      hold: 'none',
      overlap: false,
      reservedAgoMs: undefined,
      reads: 0,
      sides: ['both', 'both'],
    },
    {
      case: 'a slow release read gives up at its deadline',
      restart: false,
      unwritable: false,
      hold: 'deadline',
      overlap: false,
      reservedAgoMs: undefined,
      reads: 1,
      sides: ['both', 'both'],
    },
    {
      case: 'overlapping commands on a cold cache read the release once',
      restart: false,
      unwritable: false,
      hold: 'first-done',
      overlap: true,
      reservedAgoMs: undefined,
      reads: 1,
      // In finish order: the command without the read finishes while the read is held.
      sides: ['both', 'client'],
    },
    {
      case: 'a stale reservation is taken over',
      restart: false,
      unwritable: false,
      hold: 'none',
      overlap: false,
      reservedAgoMs: 60_000,
      reads: 1,
      sides: ['client', 'client'],
    },
    {
      case: 'a live reservation from another process reads nothing',
      restart: false,
      unwritable: false,
      hold: 'none',
      overlap: false,
      reservedAgoMs: 0,
      reads: 0,
      sides: ['both', 'both'],
    },
  ] as const)(
    'the mismatch warning: $case',
    async ({ restart, unwritable, hold, overlap, reservedAgoMs, reads, sides }) => {
      const instance = randomUUID();
      const daemon = await fakeDaemon({ version: otherVersion, instance });
      const release = hold === 'none' ? () => {} : daemon.holdOperation('status.get');
      let home = boardHome();
      if (unwritable) {
        // BOARD_HOME sits under a regular file: mkdir fails with ENOTDIR, even as root.
        home = join(home, 'not-a-directory');
        writeFileSync(home, 'file');
        home = join(home, 'home');
      }
      if (reservedAgoMs !== undefined) {
        // A reservation another process wrote before this test's commands.
        const reservation = {
          address: new URL(daemon.url).href,
          instance,
          release: null,
          pendingSince: Date.now() - reservedAgoMs,
        };
        writeFileSync(
          join(home, 'daemon-release.json'),
          `${JSON.stringify({ entries: [reservation] })}\n`,
        );
      }
      const env = { BOARD_HOME: home, BOARD_DAEMON_URL: daemon.url, BOARD_TOKEN: 'token' };
      const comment = OPERATIONS.find((op) => op.id === 'comment.add')?.examples[0].output;
      const run = async () => {
        const output = capture();
        const started = Date.now();
        const code = await runCli(['comment', 'PROJ-123', 'Target v2.', '--json'], {
          env,
          io: output.io,
        });
        return { code, output, elapsed: Date.now() - started };
      };
      const results: Awaited<ReturnType<typeof run>>[] = [];
      if (overlap) {
        const calls = [run(), run()].map((call) => call.then((result) => results.push(result)));
        await Promise.race(calls);
        release();
        await Promise.all(calls);
      } else {
        for (let call = 0; call < 2; call += 1) {
          if (restart && call === 1) daemon.restart(otherVersion);
          results.push(await run());
        }
      }
      results.forEach(({ code, output, elapsed }, index) => {
        // The command keeps the 30 s response timeout; the held release read stops at its 2 s deadline.
        expect(elapsed).toBeLessThan(5_000);
        expect(code, output.stderr).toBe(0);
        expect(JSON.parse(output.stdout)).toEqual(comment);
        const lines = warnings(output.stderr);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('update this CLI');
        if (sides[index] === 'client') {
          expect(lines[0]).toContain('spur-board@0.4.0');
          expect(lines[0]).not.toContain('update the daemon');
        } else {
          expect(lines[0]).toContain('Which side is older is unknown');
          expect(lines[0]).toContain('update the daemon');
        }
      });
      release();
      expect(daemon.log.filter((entry) => entry === statusPost)).toHaveLength(reads);
      expect(existsSync(join(home, 'daemon-release.json'))).toBe(!unwritable);
    },
    15_000,
  );

  it('the CLI reports version_mismatch with the board service restart hint for an operation the daemon does not know', async () => {
    const daemon = await fakeDaemon({ version: otherVersion, instance: randomUUID() });
    daemon.state.unknownOps = true;
    const result = await cli(daemon.url, boardHome());
    expect(result.code).toBe(3);
    expect(warnings(result.stderr)).toEqual([]);
    const error = (JSON.parse(result.stderr) as { error: { code: string; hint: string } }).error;
    expect(error.code).toBe('version_mismatch');
    expect(error.hint).toContain('board service restart');
    expect(daemon.log).toEqual([statusPost]);
  });

  it('a value from a newer daemon that this client cannot parse fails as version_mismatch in board mcp and exits 5 in the CLI', async () => {
    const example = OPERATIONS.find((op) => op.id === 'status.get')?.examples[0].output;
    if (example === undefined) throw new Error('status.get has no example');
    const [task] = example.tasks;
    if (task === undefined) throw new Error('the status.get example has no task');
    const daemon = await fakeDaemon({ version: otherVersion, instance: randomUUID() });
    daemon.state.output = { ...example, tasks: [{ ...task, column: 'later-column' }] };

    await withMcp(daemon.url, async (client) => {
      const result = await client.callTool(query());
      expect(result.isError).toBe(true);
      expect(structured(result).code).toBe('version_mismatch');
      expect(structured(result).hint).toContain(restartHint);
    });

    const result = await cli(daemon.url, boardHome());
    expect(result.code).toBe(5);
    expect(warnings(result.stderr)).toHaveLength(1);
    expect(warnings(result.stderr)[0]).toContain('update this CLI');
    expect(result.stderr).toContain('outcome_unknown');
  });

  it('skips the check when the instance header is absent or the schema is unavailable', async () => {
    const daemon = await fakeDaemon({ version: otherVersion });
    const home = boardHome();
    for (let call = 0; call < 2; call += 1) {
      const result = await cli(daemon.url, home);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
    }
    expect(daemon.log).toEqual([statusPost, statusPost]);

    daemon.restart(otherVersion);
    daemon.state.schemaReady = false;
    daemon.log.length = 0;
    for (let call = 0; call < 2; call += 1) {
      const result = await cli(daemon.url, home);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(OPERATIONS[0].examples[0].output);
      expect(result.stderr).toBe('');
    }
    expect(daemon.log).toEqual([statusPost, schemaGet, statusPost, schemaGet]);
    expect(existsSync(join(home, 'version-check.json'))).toBe(false);

    daemon.log.length = 0;
    await withMcp(daemon.url, async (client) => {
      for (let call = 0; call < 2; call += 1) {
        const result = await client.callTool(query());
        expect(result.isError).not.toBe(true);
      }
    });
    expect(daemon.log).toEqual([statusPost, schemaGet, statusPost, schemaGet]);
  });
});
