import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPERATIONS, renderHttpProblem, type ErrorCode } from '@spur-board/contracts';
import { afterEach } from 'vitest';
import { runCli, type CliIo } from '../../src/cli.ts';

const servers: Server[] = [];
const homes: string[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A daemon double that serves `/v1/schema` and catalog examples, and logs `method url`. */
export async function fakeDaemon(initial: { version: string; instance?: string | undefined }) {
  const state = {
    instance: initial.instance,
    version: initial.version,
    schemaReady: true,
    /** The problem `/v1/schema` answers while `schemaReady` is false. */
    schemaProblem: 'starting' as 'starting' | 'stopping' | 'rate_limited',
    /** `/v1/schema` answers 200 with a body that is not JSON. */
    brokenSchema: false,
    /** Operation ids this daemon does not know, as an older daemon would. */
    unknownOps: [] as string[],
    /** Replaces the catalog example output of every operation, as a newer daemon would. */
    output: undefined as unknown,
    /** Answers every operation with this problem instead of a value. */
    problem: undefined as ErrorCode | undefined,
  };
  const log: string[] = [];
  /** Each request's `method url` with the identity headers it carried. */
  const headers: {
    entry: string;
    authorization: string | undefined;
    session: string | undefined;
  }[] = [];
  let held: Promise<void> | undefined;
  /** Operations whose answers wait until their release is called. */
  const heldOps = new Map<string, Promise<void>>();
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      void (async () => {
        const entry = `${request.method ?? ''} ${request.url ?? ''}`;
        log.push(entry);
        const session = request.headers['x-board-session'];
        headers.push({
          entry,
          authorization: request.headers.authorization,
          session: typeof session === 'string' ? session : undefined,
        });
        const instanceHeader: Record<string, string> =
          state.instance === undefined ? {} : { 'x-board-instance': state.instance };
        if (request.method === 'GET' && request.url === '/v1/schema') {
          if (held) await held;
          if (!state.schemaReady) {
            const problem = renderHttpProblem({
              code: state.schemaProblem,
              requestId: 'req-starting',
            });
            response.writeHead(problem.status, {
              'content-type': 'application/problem+json',
              ...instanceHeader,
            });
            response.end(JSON.stringify(problem.body));
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json', ...instanceHeader });
          if (state.brokenSchema) {
            response.end('not json');
            return;
          }
          response.end(JSON.stringify({ version: state.version, operations: [] }));
          return;
        }
        const id = decodeURIComponent((request.url ?? '').replace('/v1/ops/', ''));
        const op = OPERATIONS.find((item) => item.id === id);
        if (request.method !== 'POST' || op === undefined || state.unknownOps.includes(id)) {
          const problem = renderHttpProblem({ code: 'version_mismatch', requestId: 'req-old' });
          response.writeHead(problem.status, {
            'content-type': 'application/problem+json',
            ...instanceHeader,
          });
          response.end(
            JSON.stringify({
              ...problem.body,
              hint: 'This daemon does not know the operation. Run `board service restart` to update the daemon, then retry.',
            }),
          );
          return;
        }
        const opHold = heldOps.get(id);
        if (opHold) await opHold;
        if (state.problem !== undefined) {
          const problem = renderHttpProblem({ code: state.problem, requestId: 'req-problem' });
          response.writeHead(problem.status, {
            'content-type': 'application/problem+json',
            ...instanceHeader,
          });
          response.end(JSON.stringify(problem.body));
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json', ...instanceHeader });
        response.end(
          JSON.stringify({
            ok: true,
            requestId: 'req-op',
            value: state.output ?? op.examples[0].output,
          }),
        );
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake daemon has no port');
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    log,
    headers,
    state,
    restart(version: string) {
      state.instance = randomUUID();
      state.version = version;
    },
    holdSchema(): () => void {
      let release = () => {};
      held = new Promise<void>((resolve) => {
        release = () => {
          held = undefined;
          resolve();
        };
      });
      return release;
    },
    /** Holds every answer to the operation `id` until the returned function is called. */
    holdOperation(id: string): () => void {
      let release = () => {};
      heldOps.set(
        id,
        new Promise<void>((resolve) => {
          release = () => {
            heldOps.delete(id);
            resolve();
          };
        }),
      );
      return release;
    },
    /** Stops listening, so the port has nothing behind it. */
    close(): Promise<void> {
      servers.splice(servers.indexOf(server), 1);
      server.closeAllConnections();
      return new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

export function capture() {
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
  return {
    io,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

export function boardHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'cli-version-'));
  homes.push(home);
  return home;
}

export async function cli(url: string, home: string, argv = ['status', '--json']) {
  const output = capture();
  const code = await runCli(argv, {
    env: { BOARD_HOME: home, BOARD_DAEMON_URL: url, BOARD_TOKEN: 'token' },
    io: output.io,
  });
  return { code, stdout: output.stdout, stderr: output.stderr };
}

export function warnings(stderr: string): string[] {
  return stderr.split('\n').filter((line) => line.startsWith('warning:'));
}

const binary = fileURLToPath(new URL('../../src/bin.mjs', import.meta.url));

/** Runs the CLI binary as its own process, so the call shares no memory with this test. */
export function spawnCli(argv: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, [binary, ...argv], {
    env: { ...process.env, SPUR_SESSION: '', ...env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    stdout += text;
  });
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    stderr += text;
  });
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}
