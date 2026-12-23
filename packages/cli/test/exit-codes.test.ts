import { createServer, type RequestListener, type Server } from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import {
  configSchema,
  ERRORS,
  OPERATIONS,
  errorEnvelopeSchema,
  renderHttpProblem,
  type ErrorCode,
  type ExitCode,
  type ServerErrorCode,
} from '@spur-board/contracts';
import { runCli, type CliIo } from '../src/cli.ts';
import type { ClientConfig } from '../src/config.ts';

const servers: Server[] = [];
const homes: string[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(async (server) => {
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    }),
  );
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

async function fakeServer(respond: RequestListener): Promise<{ url: string; server: Server }> {
  const server = createServer(respond);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port.');
  return { url: `http://127.0.0.1:${String(address.port)}`, server };
}

function boardHome(config?: string): string {
  const home = mkdtempSync(join(tmpdir(), 'cli-address-'));
  homes.push(home);
  if (config !== undefined) writeFileSync(join(home, 'config.yaml'), config);
  return home;
}

/** The one-project config of the configured-daemon test with a board and `checksGate: <gate>`. */
function gatedConfig(gate: string, port: number): string {
  return `projects:\n  - id: board\n    tracker: { type: github-issues, repo: example/board, label: board }\n    repos: [example/board]\n    operatorGithubLogin: operator\n    columns: [{ id: todo }, { id: dev }, { id: review }, { id: external-review }, { id: ready-to-merge }, { id: done }]\n    checksGate: ${gate}\noperator: { slack: U0000000000 }\ndigest: { tz: UTC }\nhttp: { port: ${String(port)} }\n`;
}

function statusResponse(
  request: Parameters<RequestListener>[0],
  response: Parameters<RequestListener>[1],
) {
  expect(request.url).toBe('/v1/ops/status.get');
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(
    JSON.stringify({
      ok: true,
      requestId: 'req-status',
      value: OPERATIONS[0].examples[0].output,
    }),
  );
}

// What the CLI exits with and reports for each code the daemon answers with. Written out by hand
// so a changed exit in ERRORS fails here instead of being read back from the catalog.
// ServerErrorCode does not narrow at the type level (ErrorSpec types status as number | null), so
// the test checks at runtime that the keys are exactly the codes with a status.
const SERVER_EXITS = {
  usage: { exit: 2, code: 'usage' },
  wrong_id_kind: { exit: 2, code: 'wrong_id_kind' },
  forbidden: { exit: 1, code: 'forbidden' },
  not_operator: { exit: 1, code: 'not_operator' },
  not_found: { exit: 1, code: 'not_found' },
  not_implemented: { exit: 1, code: 'not_implemented' },
  block_not_open: { exit: 1, code: 'block_not_open' },
  block_still_open: { exit: 1, code: 'block_still_open' },
  wrong_block_type: { exit: 1, code: 'wrong_block_type' },
  stale_comment_revision: { exit: 1, code: 'stale_comment_revision' },
  turn_closed: { exit: 1, code: 'turn_closed' },
  not_turn_taker: { exit: 1, code: 'not_turn_taker' },
  turn_wait_limit: { exit: 1, code: 'turn_wait_limit' },
  no_active_wait: { exit: 1, code: 'no_active_wait' },
  head_mismatch: { exit: 1, code: 'head_mismatch' },
  submit_basis_invalid: { exit: 1, code: 'submit_basis_invalid' },
  submit_source_not_tested: { exit: 1, code: 'submit_source_not_tested' },
  submit_sha_required: { exit: 1, code: 'submit_sha_required' },
  return_not_allowed: { exit: 1, code: 'return_not_allowed' },
  report_invalid: { exit: 1, code: 'report_invalid' },
  review_not_allowed: { exit: 1, code: 'review_not_allowed' },
  move_not_allowed: { exit: 1, code: 'move_not_allowed' },
  move_outside_todo_group: { exit: 1, code: 'move_outside_todo_group' },
  work_started: { exit: 1, code: 'work_started' },
  column_mirrored: { exit: 1, code: 'column_mirrored' },
  order_anchor_invalid: { exit: 1, code: 'order_anchor_invalid' },
  order_not_allowed: { exit: 1, code: 'order_not_allowed' },
  takeover_required: { exit: 1, code: 'takeover_required' },
  task_archived: { exit: 1, code: 'task_archived' },
  ticket_not_watchable: { exit: 1, code: 'ticket_not_watchable' },
  pr_not_watchable: { exit: 1, code: 'pr_not_watchable' },
  link_conflict: { exit: 1, code: 'link_conflict' },
  retry_not_applicable: { exit: 1, code: 'retry_not_applicable' },
  idempotency_key_mismatch: { exit: 1, code: 'idempotency_key_mismatch' },
  identity_unavailable: { exit: 3, code: 'identity_unavailable' },
  // The client reports a starting daemon as unavailable (problemError in client.ts).
  starting: { exit: 3, code: 'daemon_unavailable' },
  stopping: { exit: 3, code: 'stopping' },
  rate_limited: { exit: 3, code: 'rate_limited' },
  github_unavailable: { exit: 3, code: 'github_unavailable' },
  tracker_unavailable: { exit: 3, code: 'tracker_unavailable' },
  pr_unavailable: { exit: 3, code: 'pr_unavailable' },
  version_mismatch: { exit: 3, code: 'version_mismatch' },
  unexpected: { exit: 5, code: 'unexpected' },
} as const satisfies Partial<Record<ServerErrorCode, { exit: ExitCode; code: ErrorCode }>>;

function capture(tty = false) {
  let stdout = '';
  let stderr = '';
  const events: string[] = [];
  const io: CliIo = {
    isTTY: tty,
    stdout(text) {
      stdout += text;
      events.push('stdout');
    },
    stderr(text) {
      stderr += text;
      if (text.startsWith('key: ')) events.push('key-written');
    },
  };
  return {
    io,
    events,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function env(url: string, agent = false): NodeJS.ProcessEnv {
  return {
    BOARD_DAEMON_URL: url,
    ...(agent
      ? { SPUR_SESSION: 'test-session', BOARD_TOKEN: 'must-not-send' }
      : { BOARD_TOKEN: 'token' }),
  };
}

function config(url: string, responseTimeoutMs = 30): ClientConfig {
  return {
    address: new URL(url),
    session: 'test-session',
    token: undefined,
    connectTimeoutMs: 100,
    responseTimeoutMs,
  };
}

const ask = OPERATIONS.find((op) => op.id === 'block.ask');
if (!ask) throw new Error('Catalog has no ask operation.');

describe('CLI exit classes and mutation keys', () => {
  it('reaches the configured daemon without BOARD_DAEMON_URL', async () => {
    const { url } = await fakeServer(statusResponse);
    const port = new URL(url).port;
    const home = boardHome(
      `projects:\n  - id: board\n    tracker: { type: github-issues, repo: example/board, label: board }\n    repos: [example/board]\n    operatorGithubLogin: operator\noperator: { slack: U0000000000 }\ndigest: { tz: UTC }\nhttp: { port: ${port} }\n`,
    );
    const output = capture();
    expect(
      await runCli(['status', '--json'], {
        env: { BOARD_HOME: home, BOARD_TOKEN: 'token' },
        io: output.io,
      }),
    ).toBe(0);
    expect(JSON.parse(output.stdout)).toEqual(OPERATIONS[0].examples[0].output);
  });

  it.each([
    ['checksGate external-review', (port: number) => gatedConfig('external-review', port)],
    [
      'approvalRule github-rules on external-review',
      (port: number) =>
        gatedConfig('dev', port).replace(
          '{ id: external-review }',
          '{ id: external-review, approvalRule: github-rules }',
        ),
    ],
  ])('a config with %s reaches the configured daemon', async (_name, configOf) => {
    const { url } = await fakeServer(statusResponse);
    const config = configOf(Number(new URL(url).port));
    expect(configSchema.safeParse(YAML.parse(config)).success).toBe(true);
    const home = boardHome(config);
    const output = capture();
    expect(
      await runCli(['status', '--json'], {
        env: { BOARD_HOME: home, BOARD_TOKEN: 'token' },
        io: output.io,
      }),
    ).toBe(0);
    expect(JSON.parse(output.stdout)).toEqual(OPERATIONS[0].examples[0].output);
  });

  it.each([
    undefined,
    'http: [',
    'http: { port: -1 }',
    gatedConfig('qa', 9),
    gatedConfig('dev', 9).replace('{ id: review }', '{ id: review, quietTurnAfterMs: 60000 }'),
    gatedConfig('dev', 9).replace('{ id: review }', '{ id: review, approvalRule: github-rules }'),
  ])('refuses to send without BOARD_DAEMON_URL or a valid config (%s)', async (text) => {
    const home = boardHome(text);
    const sent: string[] = [];
    const output = capture();
    expect(
      await runCli(['status', '--json'], {
        env: { BOARD_HOME: home, BOARD_TOKEN: 'token' },
        io: output.io,
        sendOperation(op) {
          sent.push(op.id);
          return Promise.resolve(OPERATIONS[0].examples[0].output);
        },
      }),
    ).toBe(4);
    expect(sent).toEqual([]);
    const { error } = errorEnvelopeSchema.parse(JSON.parse(output.stderr));
    expect(error.code).toBe('config');
    expect(error.context).toEqual({
      environmentVariable: 'BOARD_DAEMON_URL',
      configPath: join(home, 'config.yaml'),
    });
    expect(error.hint).toContain('BOARD_DAEMON_URL');
    expect(error.hint).toContain('http.port');

    const into = boardHome();
    const enrollment = capture();
    expect(
      await runCli(['token', 'create', '--name', 'n', '--into', into, '--json'], {
        env: { BOARD_HOME: home },
        io: enrollment.io,
      }),
    ).toBe(4);
    expect(errorEnvelopeSchema.parse(JSON.parse(enrollment.stderr)).error.code).toBe('config');
    expect(existsSync(join(into, '.spur-board'))).toBe(false);
  });

  it('returns 3 when a connection is refused before dispatch', async () => {
    const { url, server } = await fakeServer(() => {});
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    servers.splice(servers.indexOf(server), 1);
    const output = capture();
    const code = await runCli(['status', '--json'], { env: env(url), io: output.io });
    expect(code).toBe(3);
    expect(output.stdout).toBe('');
    expect(errorEnvelopeSchema.parse(JSON.parse(output.stderr)).error.code).toBe(
      'daemon_unavailable',
    );
  });

  it('returns 5 after a sent request times out and keeps its key in JSON', async () => {
    let received = false;
    const { url } = await fakeServer((request) => {
      request.on('data', () => {
        received = true;
      });
      request.resume();
    });
    const key = 'ask-retry-1';
    const timed = capture();
    expect(
      await runCli(['ask', 'PROJ-123', 'Question?', '--key', key, '--json'], {
        env: env(url, true),
        io: timed.io,
        clientConfig: config(url),
      }),
    ).toBe(5);
    expect(received).toBe(true);
    expect(timed.stderr).toContain(`key: ${key}`);
    const timedError = timed.stderr.trim().split('\n').at(-1);
    if (!timedError) throw new Error('Expected a JSON timeout error.');
    expect(errorEnvelopeSchema.parse(JSON.parse(timedError)).error.hint).toContain(
      `retry with --key ${key}`,
    );

    const { url: dropUrl } = await fakeServer((request) => {
      request.resume();
      request.on('end', () => request.socket.destroy());
    });
    const output = capture();
    const code = await runCli(['ask', 'PROJ-123', 'Question?', '--key', key, '--json'], {
      env: env(dropUrl, true),
      io: output.io,
    });
    expect(code).toBe(5);
    expect(output.stdout).toBe('');
    expect(output.stderr).toContain(`key: ${key}`);
    const errorLine = output.stderr.trim().split('\n').at(-1);
    if (!errorLine) throw new Error('Expected a JSON error line.');
    const json = errorEnvelopeSchema.parse(JSON.parse(errorLine));
    expect(json.error.code).toBe('outcome_unknown');
    expect(json.error.hint).toContain(`retry with --key ${key}`);
  });

  it('accepts only the explicit startup marker as not applied', async () => {
    const { url } = await fakeServer((_request, response) => {
      response.writeHead(503, { 'content-type': 'application/problem+json' });
      response.end(
        JSON.stringify({
          type: 'about:blank',
          title: 'Daemon starting',
          status: 503,
          code: 'starting',
          requestId: 'req-starting',
        }),
      );
    });
    const output = capture();
    expect(await runCli(['status', '--json'], { env: env(url), io: output.io })).toBe(3);
    expect(errorEnvelopeSchema.parse(JSON.parse(output.stderr)).error.code).toBe(
      'daemon_unavailable',
    );

    const { url: otherUrl } = await fakeServer((_request, response) => {
      response.writeHead(503, { 'content-type': 'application/problem+json' });
      response.end(
        JSON.stringify({
          type: 'about:blank',
          status: 503,
          code: 'unknown',
          requestId: 'req-other',
        }),
      );
    });
    const other = capture();
    expect(await runCli(['status', '--json'], { env: env(otherUrl), io: other.io })).toBe(5);
    expect(errorEnvelopeSchema.parse(JSON.parse(other.stderr)).error.code).toBe('outcome_unknown');

    const { url: failureUrl } = await fakeServer((_request, response) => {
      response.writeHead(500, { 'content-type': 'application/problem+json' });
      response.end(JSON.stringify({ type: 'about:blank', status: 500, requestId: 'req-failure' }));
    });
    const failure = capture();
    expect(await runCli(['status', '--json'], { env: env(failureUrl), io: failure.io })).toBe(5);
  });

  it('maps catalog problem bodies to their exits and strict CLI errors', async () => {
    const serverCodes = Object.entries(ERRORS)
      .filter(([, spec]) => spec.status !== null)
      .map(([code]) => code);
    expect(Object.keys(SERVER_EXITS).sort()).toEqual(serverCodes.sort());
    for (const [code, expected] of Object.entries(SERVER_EXITS)) {
      const problem = renderHttpProblem({
        code: code as ServerErrorCode,
        requestId: `req-${code}`,
      });
      const { url } = await fakeServer((_request, response) => {
        response.writeHead(problem.status, { 'content-type': 'application/problem+json' });
        response.end(JSON.stringify(problem.body));
      });
      const output = capture();
      const exit = await runCli(['status', '--json'], { env: env(url), io: output.io });
      expect(exit, code).toBe(expected.exit);
      const rendered = errorEnvelopeSchema.parse(JSON.parse(output.stderr));
      expect(rendered.error.code, code).toBe(expected.code);
      expect(rendered.requestId, code).toBe(`req-${code}`);
      expect(output.stdout, code).toBe('');
    }
  });

  it.each([['C770'], ['C770 B12'], ['B12 C770']])(
    'requires a comment revision before acknowledging %s',
    async (entries) => {
      const output = capture();
      const sent: unknown[] = [];
      expect(
        await runCli(['inbox', 'ack', ...entries.split(' ')], {
          clientConfig: config('http://127.0.0.1:1'),
          io: output.io,
          sendOperation(_op, input) {
            sent.push(input);
            return Promise.resolve({ acked: ['B12'] });
          },
        }),
      ).toBe(2);
      expect(sent).toEqual([]);
      expect(output.stdout).toBe('');
      expect(output.events).not.toContain('key-written');
      expect(output.stderr).toContain('\nfix: Use C770@<revision>');
      expect(output.stderr).toContain('board inbox');
      expect(output.stderr).toContain('\nside effects: none\n');
    },
  );

  it('prints a multiline schema hint in human and JSON usage errors', async () => {
    const args = ['inbox', 'ack', 'C770@0'];
    const hint = '✖ Invalid input\n  → at entries[0]';
    const human = capture();
    const clientConfig = config('http://127.0.0.1:1');
    expect(await runCli(args, { clientConfig, io: human.io })).toBe(2);
    expect(human.stderr).toContain(
      '\nfix: ✖ Invalid input\n    → at entries[0]\nside effects: none\n',
    );

    const json = capture();
    expect(await runCli([...args, '--json'], { clientConfig, io: json.io })).toBe(2);
    expect(json.stderr.trimEnd().split('\n')).toHaveLength(1);
    const { error } = errorEnvelopeSchema.parse(JSON.parse(json.stderr));
    expect(error.code).toBe('usage');
    expect(error.hint).toBe(hint);
  });

  it('indents usage hint continuations and escapes other terminal controls', async () => {
    const problem = renderHttpProblem({ code: 'usage', requestId: 'req-usage' });
    const hint =
      'First line\r\nside effects: unknown\nrecovery: retry\t\u001b[31m\u0007\u007f\u009b31m';
    const { url } = await fakeServer((_request, response) => {
      response.writeHead(problem.status, { 'content-type': 'application/problem+json' });
      response.end(JSON.stringify({ ...problem.body, hint }));
    });
    const output = capture();
    expect(await runCli(['status'], { env: env(url), io: output.io })).toBe(2);
    expect(output.stderr).toContain(
      'fix: First line\\u000d\n  side effects: unknown\n  recovery: retry\\u0009\\u001b[31m\\u0007\\u007f\\u009b31m\nside effects: none\n',
    );
  });

  it('shows operation-specific forbidden and PR conflict hints from the daemon', async () => {
    for (const [code, hint] of [
      ['forbidden', 'Allowed role: operator.'],
      ['link_conflict', 'o/r#7 is already the open PR for this task.'],
    ] as const) {
      const problem = renderHttpProblem({ code, requestId: `req-${code}` });
      const { url } = await fakeServer((_request, response) => {
        response.writeHead(problem.status, { 'content-type': 'application/problem+json' });
        response.end(JSON.stringify({ ...problem.body, hint }));
      });
      const args = [
        'link',
        'o/r#9',
        '--pr',
        'https://github.com/o/r/pull/8',
        '--reason',
        'Manual correction.',
      ];
      const human = capture();
      expect(await runCli(args, { env: env(url), io: human.io })).toBe(1);
      expect(human.stderr).toContain(`fix: ${hint}`);
      const json = capture();
      expect(await runCli([...args, '--json'], { env: env(url), io: json.io })).toBe(1);
      const errorLine = json.stderr.trim().split('\n').at(-1);
      if (!errorLine) throw new Error('Expected a JSON error line.');
      expect(errorEnvelopeSchema.parse(JSON.parse(errorLine)).error.hint).toBe(hint);
    }
  });

  it('escapes a server request ID only in human error output', async () => {
    const requestId = 'req\u001b[31m\u0007\u000dnext';
    const problem = renderHttpProblem({ code: 'forbidden', requestId });
    const { url } = await fakeServer((_request, response) => {
      response.writeHead(problem.status, { 'content-type': 'application/problem+json' });
      response.end(JSON.stringify(problem.body));
    });
    const human = capture();
    expect(await runCli(['status'], { env: env(url), io: human.io })).toBe(1);
    expect(human.stderr).toContain('requestId: req\\u001b[31m\\u0007\\u000dnext');
    expect(human.stderr).not.toMatch(/[\u001b\u0007\u000d]/u);

    const json = capture();
    expect(await runCli(['status', '--json'], { env: env(url), io: json.io })).toBe(1);
    expect(errorEnvelopeSchema.parse(JSON.parse(json.stderr)).requestId).toBe(requestId);
  });

  it('returns 4 for missing identity, an empty token or invalid explicit daemon address', async () => {
    const identity = capture();
    expect(
      await runCli(['status', '--json'], {
        env: { BOARD_DAEMON_URL: 'http://127.0.0.1:1' },
        io: identity.io,
      }),
    ).toBe(4);
    const missing = errorEnvelopeSchema.parse(JSON.parse(identity.stderr)).error;
    expect(missing.code).toBe('identity_missing');
    expect(missing.message).toContain('caller identity');
    expect(missing.hint).toContain('Spur session');
    expect(missing.hint).toContain('`board token create --name <name> --into <folder>`');
    const human = capture();
    expect(
      await runCli(['status'], { env: { BOARD_DAEMON_URL: 'http://127.0.0.1:1' }, io: human.io }),
    ).toBe(4);
    expect(human.stderr).toContain('\nfix: Run the command in a Spur session');
    const empty = capture();
    expect(
      await runCli(['status', '--json'], {
        env: { BOARD_DAEMON_URL: 'http://127.0.0.1:1', BOARD_TOKEN: '' },
        io: empty.io,
      }),
    ).toBe(4);
    const emptyError = errorEnvelopeSchema.parse(JSON.parse(empty.stderr)).error;
    expect(emptyError.code).toBe('config');
    expect(emptyError.context.environmentVariable).toBe('BOARD_TOKEN');
    for (const rawAddress of ['ftp://example.com', '']) {
      const address = capture();
      expect(
        await runCli(['status', '--json'], {
          env: { BOARD_DAEMON_URL: rawAddress, BOARD_TOKEN: 'token' },
          io: address.io,
        }),
      ).toBe(4);
      expect(
        errorEnvelopeSchema.parse(JSON.parse(address.stderr)).error.context.environmentVariable,
      ).toBe('BOARD_DAEMON_URL');
    }
  });

  it('refuses plain http to a non-loopback BOARD_DAEMON_URL before sending, without echoing it', async () => {
    const refused = 'http://192.0.2.1:4777/?k=SECRET-Q';
    const run = async (args: string[], runEnv: NodeJS.ProcessEnv) => {
      const sent: string[] = [];
      const output = capture();
      expect(
        await runCli(args, {
          env: runEnv,
          io: output.io,
          sendOperation(op) {
            sent.push(op.id);
            return Promise.resolve(OPERATIONS[0].examples[0].output);
          },
        }),
      ).toBe(4);
      expect(sent).toEqual([]);
      expect(output.stderr).not.toContain('192.0.2.1');
      expect(output.stderr).not.toContain('SECRET');
      return output.stderr;
    };
    for (const runEnv of [
      { BOARD_DAEMON_URL: refused, BOARD_TOKEN: 'SECRET-T' },
      { BOARD_DAEMON_URL: refused, SPUR_SESSION: 'SECRET-S' },
    ]) {
      const { error } = errorEnvelopeSchema.parse(
        JSON.parse(await run(['status', '--json'], runEnv)),
      );
      expect(error.code).toBe('config');
      expect(error.context).toEqual({ environmentVariable: 'BOARD_DAEMON_URL' });
      expect(error.hint).toContain('BOARD_DAEMON_URL');
      expect(error.hint).toContain('loopback');
    }
    expect(await run(['status'], { BOARD_DAEMON_URL: refused, BOARD_TOKEN: 'SECRET-T' })).toContain(
      'loopback',
    );

    const userinfo = errorEnvelopeSchema.parse(
      JSON.parse(
        await run(['status', '--json'], {
          BOARD_DAEMON_URL: 'http://u:SECRET-P@192.0.2.1:4777',
          BOARD_TOKEN: 'SECRET-T',
        }),
      ),
    ).error;
    expect(userinfo.code).toBe('config');
    expect(userinfo.context).toEqual({ environmentVariable: 'BOARD_DAEMON_URL' });

    const into = boardHome();
    const enrollment = capture();
    expect(
      await runCli(['token', 'create', '--name', 'n', '--into', into, '--json'], {
        env: { BOARD_DAEMON_URL: refused },
        io: enrollment.io,
      }),
    ).toBe(4);
    expect(errorEnvelopeSchema.parse(JSON.parse(enrollment.stderr)).error.code).toBe('config');
    expect(enrollment.stderr).not.toContain('192.0.2.1');
    expect(existsSync(join(into, '.spur-board'))).toBe(false);
  });

  it('names the identity an operator-only or agent-only command needs', async () => {
    const run = async (args: string[]) => {
      const output = capture();
      expect(
        await runCli([...args, '--json'], {
          env: { BOARD_DAEMON_URL: 'http://127.0.0.1:1' },
          io: output.io,
        }),
      ).toBe(4);
      const line = output.stderr.trim().split('\n').at(-1);
      if (!line) throw new Error('Expected a JSON error line.');
      return errorEnvelopeSchema.parse(JSON.parse(line)).error;
    };
    const operator = await run(['token', 'list']);
    expect(operator.code).toBe('identity_missing');
    expect(operator.hint).toContain('`board token list` needs operator identity');
    expect(operator.hint).toContain('project whose spurProjects role is operator');
    expect(operator.hint).toContain('`board token create --name <name> --into <folder>`');
    const move = await run(['move', 'o/r#9', 'dev', '--correct', '--reason', 'x']);
    expect(move.code).toBe('identity_missing');
    expect(move.hint).toContain('`board move --correct` needs operator identity');
    const agent = await run(['ask', 'PROJ-123', 'Question?']);
    expect(agent.code).toBe('identity_missing');
    expect(agent.hint).toContain('`board ask` needs an agent identity');
    expect(agent.hint).toContain('Spur session');
    expect(agent.hint).not.toContain('board token create');
    const workerMode = await run(['unblock', 'B13', '--done', 'https://example.test/pr/1']);
    expect(workerMode.hint).toContain('`board unblock --done` needs an agent identity');
    expect(workerMode.hint).not.toContain('board token create');
    expect((await run(['unblock', 'B13', '--reason', 'Fixed.'])).hint).toBe(
      ERRORS.identity_missing.hint,
    );
    expect((await run(['status'])).hint).toBe(ERRORS.identity_missing.hint);
    const ackTurn = await run(['inbox', 'ack', 'T1']);
    expect(ackTurn.code).toBe('identity_missing');
    expect(ackTurn.hint).toBe(ERRORS.identity_missing.hint);
    const submit = await run(['submit', 'T1', 'b'.repeat(40), '--key', 'k']);
    expect(submit.code).toBe('identity_missing');
    expect(submit.hint).toBe(ERRORS.identity_missing.hint);
  });

  it('points the identity hint to a Spur session only when config.yaml has no Slack and picks the daemon', async () => {
    // http.port 1: the daemon address comes from config.yaml, and identity fails before any request.
    const project = `projects:\n  - id: board\n    tracker: { type: github-issues, repo: example/board, label: board }\n    repos: [example/board]\n    operatorGithubLogin: operator\ndigest: { tz: UTC }\nhttp: { port: 1 }\n`;
    const slack = `${project}operator: { slack: U0000000000 }\nslack:\n  channels: { feed: C0000000001, orchestrators: C0000000002 }\n`;
    const spurStatus =
      'Run the command in a Spur session of a project listed in config.yaml, such as one whose spurProjects role is operator, or send that session the request with `spur send <session id> "<request>"`.';
    const spurTokens =
      '`board token list` needs operator identity: run it in a Spur session of a project whose spurProjects role is operator, or send that session the request with `spur send <session id> "<request>"`.';
    const slackStatus =
      'Run the command in a Spur session of a project listed in config.yaml, or run `board token create --name <name> --into <folder>` and ask the operator to approve the request in Slack.';
    const slackTokens =
      '`board token list` needs operator identity: run it in a Spur session of a project whose spurProjects role is operator, or run `board token create --name <name> --into <folder>` and ask the operator to approve the request in Slack.';
    const daemonUrl = { BOARD_DAEMON_URL: 'http://127.0.0.1:1' };
    const cases: {
      name: string;
      config?: string;
      env?: NodeJS.ProcessEnv;
      status: string;
      tokens: string;
    }[] = [
      { name: 'no Slack', config: project, status: spurStatus, tokens: spurTokens },
      { name: 'Slack', config: slack, status: slackStatus, tokens: slackTokens },
      // The local config.yaml may not belong to the daemon BOARD_DAEMON_URL selects.
      {
        name: 'no Slack, BOARD_DAEMON_URL',
        config: project,
        env: daemonUrl,
        status: ERRORS.identity_missing.hint,
        tokens: slackTokens,
      },
      {
        name: 'no config.yaml',
        env: daemonUrl,
        status: ERRORS.identity_missing.hint,
        tokens: slackTokens,
      },
    ];
    for (const item of cases) {
      const home = boardHome(item.config);
      const run = async (args: string[]) => {
        const output = capture();
        expect(
          await runCli([...args, '--json'], {
            env: { BOARD_HOME: home, ...item.env },
            io: output.io,
          }),
          item.name,
        ).toBe(4);
        const { error } = errorEnvelopeSchema.parse(JSON.parse(output.stderr));
        expect(error.code, item.name).toBe('identity_missing');
        return error.hint;
      };
      expect(await run(['status']), item.name).toBe(item.status);
      expect(await run(['token', 'list']), item.name).toBe(item.tokens);
    }
    for (const hint of [spurStatus, spurTokens]) {
      expect(hint).toContain('`spur send');
      expect(hint).not.toContain('board token create');
      expect(hint.toLowerCase()).not.toContain('slack');
    }
  });

  it('explains how to reach a daemon configured with a runtime-assigned port', async () => {
    const home = boardHome(
      `projects:\n  - id: board\n    tracker: { type: github-issues, repo: example/board, label: board }\n    repos: [example/board]\n    operatorGithubLogin: operator\noperator: { slack: U0000000000 }\ndigest: { tz: UTC }\nhttp: { port: 0 }\n`,
    );
    const output = capture();
    expect(
      await runCli(['status', '--json'], {
        env: { BOARD_HOME: home, BOARD_TOKEN: 'token' },
        io: output.io,
      }),
    ).toBe(4);
    const { hint } = errorEnvelopeSchema.parse(JSON.parse(output.stderr)).error;
    expect(hint).toContain('Set BOARD_DAEMON_URL');
    expect(hint).toContain('http.port: 0 assigns a runtime port');
    expect(hint).not.toContain('make config.yaml valid');
  });

  it('generates a missing agent key and announces supplied and generated keys first', async () => {
    let requests = 0;
    const events: string[] = [];
    const received: {
      key: string;
      session: string | undefined;
      authorization: string | undefined;
      via: string | string[] | undefined;
    }[] = [];
    const { url } = await fakeServer((request, response) => {
      requests += 1;
      events.push('request-started');
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { key: string };
        received.push({
          key: body.key,
          session: request.headers['x-board-session'] as string | undefined,
          authorization: request.headers.authorization,
          via: request.headers['x-board-via'],
        });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({ ok: true, requestId: 'req-ok', value: ask.examples[0].output }),
        );
      });
    });
    const agent = capture();
    const agentStderr = agent.io.stderr;
    agent.io.stderr = (text) => {
      events.push('key-written');
      agentStderr(text);
    };
    expect(
      await runCli(['ask', 'PROJ-123', 'Question?', '--key', 'ask-1', '--json'], {
        env: env(url, true),
        io: agent.io,
      }),
    ).toBe(0);
    expect(events.slice(0, 2)).toEqual(['key-written', 'request-started']);
    events.length = 0;

    const operator = capture();
    const operatorStderr = operator.io.stderr;
    operator.io.stderr = (text) => {
      events.push('key-written');
      operatorStderr(text);
    };
    expect(
      await runCli(['ask', 'PROJ-123', 'Question?', '--json'], { env: env(url), io: operator.io }),
    ).toBe(0);
    expect(events.slice(0, 2)).toEqual(['key-written', 'request-started']);
    expect(requests).toBe(2);
    expect(received[0]).toEqual({
      key: 'ask-1',
      session: 'test-session',
      authorization: undefined,
      via: 'cli',
    });
    expect(received[1]?.key).toMatch(/^[0-9a-f-]{36}$/);
    expect(received[1]?.authorization).toBe('Bearer token');
    expect(received[1]?.via).toBe('cli');
    const operatorRequest = received[1];
    if (!operatorRequest) throw new Error('Expected operator request.');
    expect(operator.stderr).toContain(`key: ${operatorRequest.key}`);
    events.length = 0;

    const missing = capture();
    const missingStderr = missing.io.stderr;
    missing.io.stderr = (text) => {
      events.push('key-written');
      missingStderr(text);
    };
    expect(
      await runCli(['ask', 'PROJ-123', 'Question?', '--json'], {
        env: env(url, true),
        io: missing.io,
      }),
    ).toBe(0);
    expect(events.slice(0, 2)).toEqual(['key-written', 'request-started']);
    expect(requests).toBe(3);
    const agentRequest = received[2];
    if (!agentRequest) throw new Error('Expected keyless agent request.');
    expect(agentRequest.key).toMatch(/^[0-9a-f-]{36}$/);
    expect(agentRequest).toEqual({
      key: agentRequest.key,
      session: 'test-session',
      authorization: undefined,
      via: 'cli',
    });
    expect(missing.stderr).toContain(`key: ${agentRequest.key}`);
  });

  it('rejects control characters in a supplied key before announcing or sending it', async () => {
    let requests = 0;
    const { url } = await fakeServer((_request, response) => {
      requests += 1;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ ok: true, requestId: 'req-ok', value: ask.examples[0].output }),
      );
    });
    for (const key of ['ask\u001b[31m', 'ask\nnext', 'ask\u007f', 'ask\u009b31m']) {
      for (const agent of [true, false]) {
        const output = capture();
        expect(
          await runCli(['ask', 'PROJ-123', 'Question?', '--key', key, '--json'], {
            env: env(url, agent),
            io: output.io,
          }),
        ).toBe(2);
        expect(output.stdout).toBe('');
        expect(output.stderr.startsWith('{')).toBe(true);
        expect(errorEnvelopeSchema.parse(JSON.parse(output.stderr)).error.code).toBe('usage');
      }
    }
    expect(requests).toBe(0);
  });
});
