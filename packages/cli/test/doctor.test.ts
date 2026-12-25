import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DOCTOR_FIX_MAX, SLACK_OFF_FIX } from '@spur-board/contracts';
import { runCli, type CliIo } from '../src/cli.ts';
import type { DoctorCheck, DoctorPorts } from '../src/doctor.ts';
import { bindLoopback } from '../src/port.ts';
import { clientCatalogVersion } from '../src/version.ts';
import { fakeDaemon } from './support/catalog-daemon.ts';
import { holder, trickler } from './http-holder.ts';

const yaml = `projects:
  - id: board
    tracker:
      type: github-issues
      repo: example/board
      label: board
    repos: [example/board]
    operatorGithubLogin: operator
    spurProjects:
      - name: worker
        role: worker
operator:
  slack: U0000000000
slack:
  channels:
    feed: C000000002
digest:
  tz: UTC
`;
const withReviews = yaml.replace(
  '    feed: C000000002\n',
  '    feed: C000000002\n    reviews: C000000003\n',
);
const remoteIds = [
  'secrets',
  'web.spurUiOrigin',
  'jira.credentials',
  'github.credentials',
  'link.rules',
  'github.review_rule',
  'github.mirror',
  'spur.api',
  'spur.send',
  'spur.version',
  'slack.auth',
  'slack.orchestrators_member',
  'slack.feed_member',
  'slack.command',
  'operator.path',
  'operator.tokens',
  'curator.sessions',
  'orchestrator.sessions',
];
const stamp = JSON.stringify({ version: '1.2.3', installedAt: '2026-11-04T09:00:00.000Z' });
const spurYaml =
  'projects:\n  worker:\n    path: /main\n    symlinks: [.agents/skills/spur-board]\n';
const mainLink = '/main/.agents/skills/spur-board';
const codexFix =
  "Add .agents/skills/spur-board to the Spur project's symlinks in its config and start a new session.";
const spurFix =
  'Start Spur or correct adapters.spur.baseUrl in config.yaml, then rerun board doctor to check the Codex skill install.';
const daemonResponse = () =>
  Response.json({
    version: '1.2.3',
    checks: remoteIds.map((id): DoctorCheck => ({
      id,
      status: 'pass',
      blocking: false,
      fix: null,
    })),
  });

/** Any request to the configured Spur API, on the default `adapters.spur.baseUrl`. */
function isSpur(input: Parameters<typeof fetch>[0]): boolean {
  return input instanceof URL && input.origin === 'http://127.0.0.1:4310';
}

/** Spur's project list; other Spur reads, such as sessions, answer 404 so every session stays. */
function spurResponse(input: Parameters<typeof fetch>[0]): Response {
  return input instanceof URL && input.pathname === '/projects'
    ? Response.json([{ id: 'worker', path: '/main' }])
    : Response.json({ error: 'not found' }, { status: 404 });
}

function capture() {
  let stdout = '';
  let stderr = '';
  const io: CliIo = {
    isTTY: false,
    stdout(text) {
      stdout += text;
    },
    stderr(text) {
      stderr += text;
    },
  };
  return { io, output: () => stdout, errors: () => stderr };
}

function ports(overrides: Partial<DoctorPorts> = {}): DoctorPorts {
  return {
    readText(path) {
      if (path.endsWith('config.yaml')) return yaml;
      if (path.endsWith('secrets.env'))
        return 'SLACK_BOT_TOKEN=bot-test-value\nSLACK_APP_TOKEN=app-test-value\nGITHUB_TOKEN=github-test-value\n';
      if (path.endsWith('spur-board.service'))
        return 'ExecStart="/usr/bin/node" "/app/daemon.mjs"\n';
      if (path.endsWith('.spur-board-install.json')) return stamp;
      if (path === '/main/spur.yaml') return spurYaml;
      throw new Error('missing');
    },
    secretFile: (path) => ({ path, isFile: true, mode: 0o600 }),
    listDir: () => [],
    exists: () => true,
    realPath: (path) => (path === mainLink ? '/home/.codex/skills/spur-board' : path),
    run: () => ({ exitCode: 0, stdout: '1.2.3\n' }),
    sessions: () => [
      {
        id: 'worker-1',
        project: 'worker',
        path: '/usr/bin',
        codexHome: '/codex',
        startAt: Date.parse('2026-11-04T10:00:00.000Z'),
      },
    ],
    fetcher: (input) => Promise.resolve(isSpur(input) ? spurResponse(input) : daemonResponse()),
    productVersion: () => '1.2.3',
    bind: () => Promise.resolve(null),
    // The run's home, so a token lookup stops at once and never walks the real worktree.
    cwd: () => '/home',
    ...overrides,
  };
}

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A temp folder that serves as both home and working directory of a client-mode run. */
function folder(): string {
  const path = mkdtempSync(join(tmpdir(), 'cli-doctor-client-'));
  folders.push(path);
  return path;
}

/** Ports of a machine with no config.yaml; every port client mode must not use throws. */
function clientPorts(cwd: string): DoctorPorts {
  const refuse = (name: string) => () => {
    throw new Error(`client mode called ${name}`);
  };
  return {
    readText(path) {
      if (path.endsWith('config.yaml'))
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      throw new Error(`client mode read ${path}`);
    },
    secretFile: refuse('secretFile'),
    listDir: refuse('listDir'),
    exists: refuse('exists'),
    realPath: refuse('realPath'),
    run: refuse('run'),
    sessions: refuse('sessions'),
    fetcher: refuse('fetcher'),
    productVersion: refuse('productVersion'),
    bind: refuse('bind'),
    cwd: () => cwd,
  };
}

async function client(
  env: NodeJS.ProcessEnv,
  options: { home?: string; cwd?: string; json?: boolean } = {},
) {
  const home = options.home ?? folder();
  const output = capture();
  const exitCode = await runCli(['doctor', ...(options.json === false ? [] : ['--json'])], {
    io: output.io,
    env: { BOARD_HOME: join(home, 'board'), ...env },
    home,
    doctor: clientPorts(options.cwd ?? home),
  });
  return {
    exitCode,
    text: output.output(),
    errors: output.errors(),
    checks: options.json === false ? [] : (JSON.parse(output.output()) as DoctorCheck[]),
  };
}

const clientIds = ['config', 'daemon.available', 'versions', 'identity'];
const remoteAgentCredential = 'sbra_prov-7.worker.mrrC0WI0bBf7hC5sKMTDVhIHYlvfbrCm6EmiKqVznPA';

async function run(
  args: string[],
  fake: DoctorPorts,
  env: NodeJS.ProcessEnv = { BOARD_HOME: '/board', BOARD_DAEMON_URL: 'http://127.0.0.1:4311' },
) {
  const output = capture();
  const exitCode = await runCli(args, {
    io: output.io,
    env,
    home: '/home',
    doctor: fake,
  });
  return { exitCode, checks: JSON.parse(output.output()) as DoctorCheck[], text: output.output() };
}

describe('board doctor', () => {
  it.each([
    ['PATH binary', false, true, false],
    ['skill stamp', false, false, true],
    ['daemon', true, false, false],
    ['daemon plus auxiliary versions', true, true, true],
  ] as const)(
    'keeps the correct version gate for %s',
    async (_case, critical, pathMismatch, skillMismatch) => {
      const defaults = ports();
      const value = await run(
        ['doctor', '--json'],
        ports({
          run: () => ({ exitCode: 0, stdout: pathMismatch ? '0.0.1\n' : '1.2.3\n' }),
          readText: (path) =>
            path.endsWith('.spur-board-install.json') && skillMismatch
              ? stamp.replace('1.2.3', '0.0.1')
              : defaults.readText(path),
          fetcher: (input) =>
            Promise.resolve(
              isSpur(input)
                ? spurResponse(input)
                : Response.json({
                    version: critical ? '0.0.1' : '1.2.3',
                    checks: remoteIds.map((id) => ({
                      id,
                      status: 'pass',
                      blocking: false,
                      fix: null,
                    })),
                  }),
            ),
        }),
      );
      expect(value.checks.find(({ id }) => id === 'versions')).toMatchObject({
        status: critical ? 'fail' : 'warning',
        blocking: critical,
      });
      expect(value.exitCode).toBe(critical ? 1 : 0);
    },
  );
  it.each(['pass', 'warning', 'fail'] as const)(
    'preserves the exact UI origin check in JSON (%s)',
    async (status) => {
      const check = {
        id: 'web.spurUiOrigin',
        status,
        blocking: status === 'fail',
        fix: status === 'pass' ? null : 'Set web.spurUiOrigin and rerun board doctor.',
      };
      const value = await run(
        ['doctor', '--json'],
        ports({
          fetcher: (input) =>
            Promise.resolve(
              isSpur(input)
                ? spurResponse(input)
                : Response.json({
                    version: '1.2.3',
                    checks: remoteIds.map((id) =>
                      id === check.id ? check : { id, status: 'pass', blocking: false, fix: null },
                    ),
                  }),
            ),
        }),
      );
      expect(value.checks.filter(({ id }) => id === check.id)).toEqual([check]);
      expect(value.exitCode).toBe(status === 'fail' ? 1 : 0);
    },
  );
  it('exits with a blocking GitHub permission hint from the daemon', async () => {
    const fix =
      'Use a classic GitHub personal access token with the repo scope and SSO authorization.';
    const value = await run(
      ['doctor', '--json'],
      ports({
        fetcher: () =>
          Promise.resolve(
            Response.json({
              version: '1.2.3',
              checks: remoteIds.map((id): DoctorCheck =>
                id === 'github.credentials'
                  ? { id, status: 'fail', blocking: true, fix }
                  : { id, status: 'pass', blocking: false, fix: null },
              ),
            }),
          ),
      }),
    );
    expect(value.exitCode).toBe(1);
    expect(value.checks.find((check) => check.id === 'github.credentials')).toEqual({
      id: 'github.credentials',
      status: 'fail',
      blocking: true,
      fix,
    });
  });

  it('documents each check ID emitted with and without Slack exactly once', async () => {
    const configured = await run(['doctor', '--json'], ports());
    const withoutSlack = yaml.replace('slack:\n  channels:\n    feed: C000000002\n', '');
    const unconfigured = await run(
      ['doctor', '--json'],
      ports({
        readText(path) {
          if (path.endsWith('config.yaml')) return withoutSlack;
          if (path.endsWith('secrets.env')) return 'GITHUB_TOKEN=github-test-value\n';
          return ports().readText(path);
        },
        fetcher: () =>
          Promise.resolve(
            Response.json({
              version: '1.2.3',
              checks: [
                ...remoteIds.filter((id) => !id.startsWith('slack.')),
                'slack.configured',
              ].map((id): DoctorCheck => ({
                id,
                status: id === 'slack.configured' ? 'warning' : 'pass',
                blocking: false,
                fix: id === 'slack.configured' ? 'Configure Slack channels.' : null,
              })),
            }),
          ),
      }),
    );
    const reviews = await run(
      ['doctor', '--json'],
      ports({
        readText(path) {
          if (path.endsWith('config.yaml')) return withReviews;
          return ports().readText(path);
        },
        fetcher: () =>
          Promise.resolve(
            Response.json({
              version: '1.2.3',
              checks: [...remoteIds, 'slack.reviews_member'].map((id): DoctorCheck => ({
                id,
                status: 'pass',
                blocking: false,
                fix: null,
              })),
            }),
          ),
      }),
    );
    expect(configured.exitCode).toBe(0);
    expect(unconfigured.exitCode).toBe(0);
    expect(reviews.exitCode).toBe(0);
    expect(reviews.checks.map(({ id }) => id)).toContain('slack.reviews_member');
    const emitted = [
      ...new Set(
        [...configured.checks, ...unconfigured.checks, ...reviews.checks].map(({ id }) => id),
      ),
    ].sort();
    const guide = readFileSync(new URL('../../../TROUBLESHOOTING.md', import.meta.url), 'utf8');
    const section = guide.split('## Doctor checks\n')[1]?.split('\n## ')[0] ?? '';
    const documented = [
      ...section.matchAll(
        /^### ([a-z][a-z0-9_.]+|web\.spurUiOrigin|projects\.checksGate|remoteAgents\.bind)$/gm,
      ),
    ].map((match) => match[1]);
    expect(documented.length).toBe(new Set(documented).size);
    // No config.yaml: the client checks, without a request to the plain-http address.
    const clientOnly = await client({ BOARD_DAEMON_URL: 'http://192.0.2.1:4777' });
    expect(clientOnly.checks.map(({ id }) => id)).toEqual(clientIds);
    const web = await run(
      ['doctor', '--json'],
      ports({
        fetcher: () =>
          Promise.resolve(
            Response.json({
              version: '1.2.3',
              checks: [
                ...remoteIds.map((id): DoctorCheck => ({
                  id,
                  status: 'pass',
                  blocking: false,
                  fix: null,
                })),
                { id: 'web.listening', status: 'pass', blocking: false, fix: null },
                // Sent only with adapters.sessionSources; plain_http only with allowPlainHttp.
                ...[
                  'provider.api',
                  'provider.token',
                  'provider.contract',
                  'provider.send',
                  'provider.plain_http',
                ].map((id): DoctorCheck => ({ id, status: 'pass', blocking: false, fix: null })),
              ],
            }),
          ),
      }),
    );
    expect(web.checks.some((check) => check.id === 'web.listening')).toBe(true);
    expect(documented.sort()).toEqual(
      [...new Set([...emitted, ...web.checks.map(({ id }) => id), ...clientIds])].sort(),
    );
  });

  it.each([
    ['configured port', undefined, 'http://127.0.0.1:4567/v1/doctor'],
    ['explicit URL', 'http://127.0.0.1:9876', 'http://127.0.0.1:9876/v1/doctor'],
  ] as const)('probes the %s address', async (_name, explicit, expected) => {
    const urls: string[] = [];
    const output = capture();
    const exitCode = await runCli(['doctor', '--json'], {
      io: output.io,
      env: { BOARD_HOME: '/board', ...(explicit ? { BOARD_DAEMON_URL: explicit } : {}) },
      home: '/home',
      doctor: ports({
        readText(path) {
          if (path.endsWith('config.yaml')) return `${yaml}\nhttp: { port: 4567 }\n`;
          return ports().readText(path);
        },
        fetcher(input, init) {
          if (!(input instanceof URL)) throw new Error('Expected a URL.');
          if (isSpur(input)) return ports().fetcher(input, init);
          urls.push(input.href);
          return Promise.resolve(daemonResponse());
        },
      }),
    });
    expect(exitCode).toBe(0);
    expect(urls).toEqual([expected]);
  });

  it('does not probe a plain-http non-loopback BOARD_DAEMON_URL', async () => {
    const urls: string[] = [];
    const result = await run(
      ['doctor', '--json'],
      ports({
        fetcher(input, init) {
          if (!(input instanceof URL)) throw new Error('Expected a URL.');
          if (isSpur(input)) return ports().fetcher(input, init);
          urls.push(input.href);
          return Promise.resolve(daemonResponse());
        },
      }),
      { BOARD_HOME: '/board', BOARD_DAEMON_URL: 'http://192.0.2.1:4777' },
    );
    expect(result.exitCode).toBe(1);
    expect(urls.filter((url) => url.includes('/v1/doctor'))).toEqual([]);
    expect(result.checks.find((check) => check.id === 'daemon.available')?.status).toBe('fail');
  });
  it.each(['curator', 'orchestrator'])(
    'shows %s session diagnostics in JSON and human output',
    async (role) => {
      const fix =
        'beta: curator cur-b, no live session. alpha: curator cur-a, session cur-a-7. Start a Spur session of each curator with no live session.';
      const curator: DoctorCheck = {
        id: `${role}.sessions`,
        status: 'warning',
        blocking: false,
        fix,
      };
      const fake = ports({
        fetcher: (input) =>
          Promise.resolve(
            isSpur(input)
              ? Response.json([{ id: 'worker', path: '/main' }])
              : Response.json({
                  version: '1.2.3',
                  checks: remoteIds.map((id): DoctorCheck =>
                    id === curator.id
                      ? curator
                      : { id, status: 'pass', blocking: false, fix: null },
                  ),
                }),
          ),
      });
      const value = await run(['doctor', '--json'], fake);
      expect(value.exitCode).toBe(0);
      expect(value.checks.find((check) => check.id === `${role}.sessions`)).toEqual(curator);
      const human = capture();
      const humanExit = await runCli(['doctor'], {
        io: human.io,
        env: { BOARD_HOME: '/board', BOARD_DAEMON_URL: 'http://127.0.0.1:4311' },
        home: '/home',
        doctor: fake,
      });
      expect(humanExit).toBe(0);
      expect(human.output()).toContain(`WARNING ${role}.sessions: ${fix}`);
    },
  );

  it('returns every local and daemon check in JSON', async () => {
    const value = await run(['doctor', '--json'], ports());
    expect(value.exitCode).toBe(0);
    expect(value.checks.map((check) => check.id)).toEqual([
      'config',
      'web',
      'stand.port_range',
      'integrations.bind',
      'remoteAgents.bind',
      'projects.checksGate',
      'service.installed',
      'service.node',
      'service.running',
      'flock',
      'path.current',
      'path.spur',
      'skills.codex_visibility',
      'sessions.codex_skill',
      'sessions.stale',
      'http.port',
      'database.private',
      'daemon.available',
      ...remoteIds,
      'versions',
    ]);
    expect(value.checks.every((check) => check.status === 'pass' && check.fix === null)).toBe(true);
    expect(value.checks.find((check) => check.id === 'secrets')?.present).toEqual([
      'GITHUB_TOKEN',
      'SLACK_BOT_TOKEN',
      'SLACK_APP_TOKEN',
    ]);
  });

  it('lists present secret names in text while hiding their values', async () => {
    const output = capture();
    const exitCode = await runCli(['doctor'], {
      io: output.io,
      env: { BOARD_HOME: '/board', BOARD_DAEMON_URL: 'http://127.0.0.1:4311' },
      home: '/home',
      doctor: ports(),
    });
    expect(exitCode).toBe(0);
    expect(output.output()).toContain(
      'PASS secrets (present: GITHUB_TOKEN, SLACK_BOT_TOKEN, SLACK_APP_TOKEN)',
    );
    expect(output.output()).not.toContain('bot-test-value');
    expect(output.output()).not.toContain('app-test-value');
    expect(output.output()).not.toContain('github-test-value');
  });

  it.each([
    ['Slack-free config', '', 'pass', null, 0],
    ['pre-channel Slack setup', 'slack:\n  appId: A123ABC\n', 'pass', null, 0],
  ] as const)('checks secret names for %s', async (_case, slackSection, status, fix, exitCode) => {
    const config = yaml.replace('slack:\n  channels:\n    feed: C000000002\n', slackSection);
    const value = await run(
      ['doctor', '--json'],
      ports({
        fetcher: () =>
          Promise.resolve(
            Response.json({
              version: '1.2.3',
              checks: [
                ...remoteIds.filter((id) => !id.startsWith('slack.')),
                'slack.configured',
              ].map((id): DoctorCheck =>
                id === 'slack.configured'
                  ? {
                      id,
                      status: 'warning',
                      blocking: false,
                      fix: 'Slack is not configured: questions addressed to you are only visible through board inbox. Run the spur-board-setup skill to configure slack.channels.',
                    }
                  : { id, status: 'pass', blocking: false, fix: null },
              ),
            }),
          ),
        readText(path) {
          if (path.endsWith('config.yaml')) return config;
          if (path.endsWith('secrets.env')) return 'GITHUB_TOKEN=github-test-value\n';
          if (path.endsWith('spur-board.service'))
            return 'ExecStart="/usr/bin/node" "/app/daemon.mjs"\n';
          if (path.endsWith('.spur-board-install.json')) return stamp;
          throw new Error('missing');
        },
      }),
    );
    expect(value.exitCode).toBe(exitCode);
    expect(value.checks.find((check) => check.id === 'secrets')).toMatchObject({
      status,
      present: ['GITHUB_TOKEN'],
      fix,
    });
    expect(value.checks.filter((check) => check.id.startsWith('slack.'))).toEqual([
      expect.objectContaining({ id: 'slack.configured', status: 'warning', blocking: false }),
    ]);
  });

  it('reports one Slack setup warning when a Slack-free daemon is unavailable', async () => {
    const config = yaml.replace('slack:\n  channels:\n    feed: C000000002\n', '');
    const value = await run(
      ['doctor', '--json'],
      ports({
        fetcher: () => Promise.reject(new Error('daemon unavailable')),
        readText(path) {
          if (path.endsWith('config.yaml')) return config;
          if (path.endsWith('secrets.env')) return 'GITHUB_TOKEN=github-test-value\n';
          if (path.endsWith('spur-board.service'))
            return 'ExecStart="/usr/bin/node" "/app/daemon.mjs"\n';
          if (path.endsWith('.spur-board-install.json')) return stamp;
          throw new Error('missing');
        },
      }),
    );
    expect(value.exitCode).toBe(1);
    expect(value.checks.find((check) => check.id === 'daemon.available')).toMatchObject({
      status: 'fail',
    });
    const slackChecks = value.checks.filter((check) => check.id.startsWith('slack.'));
    expect(slackChecks).toMatchObject([
      { id: 'slack.configured', status: 'warning', blocking: false },
    ]);
    expect(slackChecks).toHaveLength(1);
    expect(slackChecks[0]?.fix).toContain('spur-board-setup');
    expect(value.checks.find((check) => check.id === 'spur.send')).toMatchObject({
      status: 'warning',
      blocking: false,
      fix: 'Start the daemon, then rerun board doctor to complete this check.',
    });
    expect(value.checks.find((check) => check.id === 'link.rules')).toEqual({
      id: 'link.rules',
      status: 'warning',
      blocking: false,
      fix: 'Start the daemon, then rerun board doctor to complete this check.',
    });
  });

  it('reports Slack off as a pass when a config without operator or slack has no daemon', async () => {
    const config = yaml.replace(
      'operator:\n  slack: U0000000000\nslack:\n  channels:\n    feed: C000000002\n',
      '',
    );
    expect(config).not.toContain('slack');
    const value = await run(
      ['doctor', '--json'],
      ports({
        fetcher: () => Promise.reject(new Error('daemon unavailable')),
        readText(path) {
          if (path.endsWith('config.yaml')) return config;
          if (path.endsWith('secrets.env')) return 'GITHUB_TOKEN=github-test-value\n';
          if (path.endsWith('spur-board.service'))
            return 'ExecStart="/usr/bin/node" "/app/daemon.mjs"\n';
          if (path.endsWith('.spur-board-install.json')) return stamp;
          throw new Error('missing');
        },
      }),
    );
    expect(value.checks.filter((check) => check.id.startsWith('slack.'))).toEqual([
      { id: 'slack.configured', status: 'pass', blocking: false, fix: SLACK_OFF_FIX },
    ]);
  });

  it('checks the resolved secrets filename even when the daemon reports healthy', async () => {
    const secretFile = vi.fn((path: string): ReturnType<DoctorPorts['secretFile']> => {
      if (path.endsWith('secrets.env')) throw new Error('missing');
      return { path, isFile: true, mode: 0o600 };
    });
    const value = await run(
      ['doctor', '--json'],
      ports({
        secretFile,
        listDir: () => ['config.yaml', 'slack.env'],
      }),
    );
    expect(secretFile).toHaveBeenCalledWith('/board/secrets.env');
    expect(value.exitCode).toBe(1);
    expect(value.checks.find((check) => check.id === 'secrets')).toMatchObject({
      status: 'fail',
      blocking: true,
      present: [],
      fix: 'Create secrets.env with mode 0600; rename slack.env to secrets.env if it contains the intended tokens.',
    });
  });

  it('lists Jira key names when a Jira tracker is configured', async () => {
    const jiraYaml = yaml.replace(
      'type: github-issues\n      repo: example/board\n      label: board',
      'type: jira\n      baseUrl: https://jira.example.invalid\n      jql: project = BOARD\n      doneStatuses: [Done]\n      readyStatuses: [Ready]',
    );
    const value = await run(
      ['doctor', '--json'],
      ports({
        readText(path) {
          if (path.endsWith('config.yaml')) return jiraYaml;
          if (path.endsWith('secrets.env'))
            return 'GITHUB_TOKEN=github-test-value\nSLACK_BOT_TOKEN=bot-test-value\nSLACK_APP_TOKEN=app-test-value\nJIRA_EMAIL=jira-test-value\n';
          if (path.endsWith('spur-board.service'))
            return 'ExecStart="/usr/bin/node" "/app/daemon.mjs"\n';
          if (path.endsWith('.spur-board-install.json')) return stamp;
          throw new Error('missing');
        },
      }),
    );
    expect(value.exitCode).toBe(1);
    expect(value.checks.find((check) => check.id === 'secrets')).toMatchObject({
      status: 'fail',
      present: ['GITHUB_TOKEN', 'JIRA_EMAIL', 'SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'],
      fix: 'Add JIRA_API_TOKEN to the private secrets.env file.',
    });
    expect(value.text).not.toContain('jira-test-value');
  });

  it.each([
    ['a label filter', yaml],
    ['no filter', yaml.replace('\n      label: board', '')],
    [
      'an author filter',
      yaml.replace('\n      label: board', '\n      label: board\n      author: octocat'),
    ],
    [
      'an assignee filter',
      yaml.replace('\n      label: board', '\n      label: board\n      assignee: octocat'),
    ],
    ['configured UI origin', `${yaml}web:\n  spurUiOrigin: http://ui.example.test\n`],
    [
      'a reviews flow block',
      yaml.replace(
        '    repos: [example/board]\n',
        '    repos: [example/board]\n    flows:\n      reviews:\n        mode: on\n',
      ),
    ],
  ])(
    'uses only config validation offline and does not call any other port (%s)',
    async (filter, config) => {
      expect(config.includes('label:')).toBe(filter !== 'no filter');
      const fake = ports({
        readText(path) {
          if (path.endsWith('config.yaml')) return config;
          throw new Error('offline touched another file');
        },
        exists: () => {
          throw new Error('offline filesystem check');
        },
        realPath: () => {
          throw new Error('offline link check');
        },
        run: () => {
          throw new Error('offline process check');
        },
        sessions: () => {
          throw new Error('offline session check');
        },
        fetcher: () => {
          throw new Error('offline network check');
        },
        productVersion: () => {
          throw new Error('offline version check');
        },
        bind: () => {
          throw new Error('offline port check');
        },
      });
      const value = await run(['doctor', '--offline', '--json'], fake);
      expect(value.exitCode).toBe(0);
      expect(value.checks).toEqual([
        { id: 'config', status: 'pass', blocking: false, fix: null },
        { id: 'web', status: 'pass', blocking: false, fix: null, present: ['off'] },
        { id: 'stand.port_range', status: 'pass', blocking: false, fix: null },
        { id: 'integrations.bind', status: 'pass', blocking: false, fix: null },
        { id: 'remoteAgents.bind', status: 'pass', blocking: false, fix: null },
        {
          id: 'projects.checksGate',
          status: 'pass',
          blocking: false,
          fix: null,
          present: ['board=dev'],
        },
      ]);
    },
  );

  it.each([
    ['', ['off']],
    [
      'web:\n  port: 7777\n  publicOrigin: https://{port}.local.example\n',
      ['on', 'https://7777.local.example'],
    ],
  ])('renders offline web state in JSON and human output (%j)', async (settings, present) => {
    const fake = ports({ readText: () => yaml + settings });
    const value = await run(['doctor', '--offline', '--json'], fake);
    expect(value.exitCode).toBe(0);
    expect(value.checks.find(({ id }) => id === 'web')).toEqual({
      id: 'web',
      status: 'pass',
      blocking: false,
      fix: null,
      present,
    });
    const output = capture();
    output.io.isTTY = true;
    expect(
      await runCli(['doctor', '--offline'], {
        io: output.io,
        home: '/home',
        env: { BOARD_HOME: '/board' },
        doctor: fake,
      }),
    ).toBe(0);
    expect(output.output()).toContain(`PASS web (present: ${present.join(', ')})`);
  });

  it.each([
    ['http:\n  port: 4780\n', ['http.port 4780']],
    ['web:\n  port: 4799\n  publicOrigin: http://localhost:{port}\n', ['web.port 4799']],
    [
      'http:\n  port: 4780\nweb:\n  port: 4799\n  publicOrigin: http://localhost:{port}\n',
      ['http.port 4780', 'web.port 4799'],
    ],
  ])(
    'warns offline without blocking for implicit range overlap (%j)',
    async (settings, overlaps) => {
      const value = await run(
        ['doctor', '--offline', '--json'],
        ports({ readText: () => yaml + settings }),
      );
      expect(value.exitCode).toBe(0);
      const check = value.checks.find(({ id }) => id === 'stand.port_range');
      expect(check).toMatchObject({ status: 'warning', blocking: false });
      expect(check?.fix).toContain('Set a nonoverlapping stand.portRange');
      for (const overlap of overlaps) expect(check?.fix).toContain(overlap);
    },
  );

  const publicWeb = 'web:\n  port: 7777\n  publicOrigin: https://board.example.test\n';
  const loopbackWeb = 'web:\n  port: 7777\n  publicOrigin: http://127.0.0.1:{port}\n';
  const bind = (address: string) => `integrations:\n  port: 7788\n  bind: '${address}'\n`;
  it.each([
    [bind('0.0.0.0'), 'serves every network'],
    [bind('::'), 'serves every network'],
    [bind('8.8.8.8'), 'is a public address'],
    [bind('2001:4860::1'), 'is a public address'],
    [bind('100.101.102.103') + publicWeb, 'https://board.example.test'],
  ])(
    'warns offline without blocking about a risky integrations bind (%j)',
    async (settings, fix) => {
      const value = await run(
        ['doctor', '--offline', '--json'],
        ports({ readText: () => yaml + settings }),
      );
      expect(value.exitCode).toBe(0);
      const check = value.checks.find(({ id }) => id === 'integrations.bind');
      expect(check).toMatchObject({ status: 'warning', blocking: false });
      expect(check?.fix).toContain(fix);
    },
  );

  it.each([
    bind('127.0.0.1'),
    bind('127.0.0.2') + publicWeb,
    bind('100.101.102.103'),
    bind('192.168.1.5') + loopbackWeb,
    bind('fd7a:115c:a1e0::1'),
    publicWeb,
  ])('passes a loopback, private or unused integrations bind (%j)', async (settings) => {
    const value = await run(
      ['doctor', '--offline', '--json'],
      ports({ readText: () => yaml + settings }),
    );
    expect(value.checks.find(({ id }) => id === 'integrations.bind')).toEqual({
      id: 'integrations.bind',
      status: 'pass',
      blocking: false,
      fix: null,
    });
  });

  const remoteBind = (address: string) => `remoteAgents:\n  port: 7789\n  bind: '${address}'\n`;
  it.each([remoteBind('0.0.0.0'), remoteBind('100.101.102.103'), remoteBind('8.8.8.8')])(
    'warns offline without blocking about a remote agents bind that is not loopback (%j)',
    async (settings) => {
      const value = await run(
        ['doctor', '--offline', '--json'],
        ports({ readText: () => yaml + settings }),
      );
      expect(value.exitCode).toBe(0);
      const check = value.checks.find(({ id }) => id === 'remoteAgents.bind');
      expect(check).toMatchObject({ status: 'warning', blocking: false });
      expect(check?.fix).toContain('is not loopback');
    },
  );

  it.each(['', remoteBind('127.0.0.1'), remoteBind('::1'), "remoteAgents:\n  bind: '0.0.0.0'\n"])(
    'passes a loopback or unused remote agents bind (%j)',
    async (settings) => {
      const value = await run(
        ['doctor', '--offline', '--json'],
        ports({ readText: () => yaml + settings }),
      );
      expect(value.checks.find(({ id }) => id === 'remoteAgents.bind')).toEqual({
        id: 'remoteAgents.bind',
        status: 'pass',
        blocking: false,
        fix: null,
      });
    },
  );

  it.each([
    [
      'http:\n  port: 4780\nstand:\n  portRange: {}\n',
      'stand.portRange',
      'Stand port range includes http.port 4780',
    ],
    ['web:\n  port: 7777\n', 'web.publicOrigin', 'Set web.port and web.publicOrigin together'],
    ['web:\n  extra: true\n', 'web', 'Unrecognized key: "extra"'],
    ['stand:\n  extra: true\n', 'stand', 'Unrecognized key: "extra"'],
  ])('rejects invalid offline settings (%j) at %s', async (settings, path, message) => {
    const value = await run(
      ['doctor', '--offline', '--json'],
      ports({ readText: () => yaml + settings }),
    );
    expect(value.exitCode).toBe(1);
    expect(value.checks).toEqual([
      {
        id: 'config',
        status: 'fail',
        blocking: true,
        fix: `Correct ${path} in config.yaml using the configuration schema: ${message}`,
      },
    ]);
  });

  it('rejects an empty tracker author offline', async () => {
    const config = yaml.replace('\n      label: board', "\n      label: board\n      author: ''");
    const value = await run(['doctor', '--offline', '--json'], ports({ readText: () => config }));
    expect(value.exitCode).toBe(1);
    expect(value.checks).toEqual([
      {
        id: 'config',
        status: 'fail',
        blocking: true,
        fix: 'Correct projects.0.tracker.author in config.yaml using the configuration schema: Expected a GitHub login',
      },
    ]);
  });

  it.each(["''", 'none'])('rejects tracker assignee %s offline', async (assignee) => {
    const config = yaml.replace(
      '\n      label: board',
      `\n      label: board\n      assignee: ${assignee}`,
    );
    const value = await run(['doctor', '--offline', '--json'], ports({ readText: () => config }));
    expect(value.exitCode).toBe(1);
    expect(value.checks).toEqual([
      {
        id: 'config',
        status: 'fail',
        blocking: true,
        fix: 'Correct projects.0.tracker.assignee in config.yaml using the configuration schema: Expected a GitHub login other than none',
      },
    ]);
  });

  const gated = (gate: string) =>
    yaml
      .replace('  - id: board\n', '  - id: web\n')
      .replace(
        '    operatorGithubLogin: operator\n',
        `    operatorGithubLogin: operator\n    checksGate: ${gate}\n`,
      );

  it('reports each project checksGate from config.yaml offline', async () => {
    const fake = ports({ readText: () => gated('external-review') });
    const value = await run(['doctor', '--offline', '--json'], fake);
    expect(value.exitCode).toBe(0);
    expect(value.checks.find(({ id }) => id === 'projects.checksGate')).toEqual({
      id: 'projects.checksGate',
      status: 'pass',
      blocking: false,
      fix: null,
      present: ['web=external-review'],
    });
    const output = capture();
    output.io.isTTY = true;
    expect(
      await runCli(['doctor', '--offline'], {
        io: output.io,
        home: '/home',
        env: { BOARD_HOME: '/board' },
        doctor: fake,
      }),
    ).toBe(0);
    expect(output.output()).toContain('PASS projects.checksGate (present: web=external-review)');
  });

  it('fails config offline on checksGate qa', async () => {
    const value = await run(
      ['doctor', '--offline', '--json'],
      ports({ readText: () => gated('qa') }),
    );
    expect(value.exitCode).toBe(1);
    expect(value.checks).toEqual([
      {
        id: 'config',
        status: 'fail',
        blocking: true,
        fix: 'Correct projects.0.checksGate in config.yaml using the configuration schema: checksGate "qa" is not allowed: use one of dev, review, product-review, external-review',
      },
    ]);
  });

  it('returns a config fix and nonzero exit for invalid offline config', async () => {
    const fake = ports({ readText: () => 'projects: []\n' });
    const value = await run(['doctor', '--offline', '--json'], fake);
    expect(value.exitCode).toBe(1);
    expect(value.checks).toEqual([
      {
        id: 'config',
        status: 'fail',
        blocking: true,
        fix: 'Correct projects in config.yaml using the configuration schema: Too small: expected array to have >=1 items',
      },
    ]);
  });

  /** Board projects a and b; the board-wide operator pm is the curator of b. */
  const curatorAcross = (bShortName = '') => `projects:
${['a', 'b']
  .map(
    (id) => `  - id: ${id}
    tracker:
      type: github-issues
      repo: example-org/${id}
      label: board
    repos: [example-org/${id}]
    operatorGithubLogin: operator
    spurProjects:
${
  id === 'a'
    ? '      - name: a-cur\n        role: curator\n'
    : `      - name: pm\n        role: curator\n${bShortName}`
}${id === 'b' ? '    columns:\n      - id: todo\n      - id: dev\n      - id: product-review\n        orchestrator: pm\n      - id: done\n' : ''}`,
  )
  .join('')}spurProjects:
  - name: pm
    role: operator
    shortName: pm
operator:
  slack: U0000000000
digest:
  tz: UTC
`;

  it('passes config offline for the board-wide operator as the curator of one project', async () => {
    const value = await run(
      ['doctor', '--offline', '--json'],
      ports({ readText: () => curatorAcross() }),
    );
    expect(value.checks.find(({ id }) => id === 'config')).toMatchObject({ status: 'pass' });
  });

  it('names both entries of a Spur project whose short names differ offline', async () => {
    const value = await run(
      ['doctor', '--offline', '--json'],
      ports({ readText: () => curatorAcross('        shortName: pmx\n') }),
    );
    expect(value.exitCode).toBe(1);
    expect(value.checks).toEqual([
      {
        id: 'config',
        status: 'fail',
        blocking: true,
        fix: 'Correct spurProjects.0.shortName in config.yaml using the configuration schema: Spur project "pm" sets shortName "pmx" in projects[b].spurProjects[0] and "pm" in spurProjects[0]: set the same value or leave it out of one',
      },
    ]);
  });

  it('keeps the path alone when the issue message would overflow the fix', async () => {
    const long = 'x'.repeat(300);
    const value = await run(
      ['doctor', '--offline', '--json'],
      ports({
        readText: () =>
          yaml.replace(
            '    operatorGithubLogin: operator\n',
            `    operatorGithubLogin: operator\n    columns:\n      - id: ${long}\n`,
          ),
      }),
    );
    expect(value.checks).toEqual([
      {
        id: 'config',
        status: 'fail',
        blocking: true,
        fix: 'Correct projects.0.columns.0.id in config.yaml using the configuration schema.',
      },
    ]);
  });

  it.each([
    [
      'service.installed',
      'Run board service install.',
      {
        readText: (path: string) =>
          path.endsWith('spur-board.service')
            ? (() => {
                throw new Error('missing');
              })()
            : path.endsWith('config.yaml')
              ? yaml
              : stamp,
      },
    ],
    [
      'service.node',
      'Reinstall the service with a valid Node executable path.',
      { exists: (path: string) => path !== '/usr/bin/node' },
    ],
    [
      'service.running',
      'Start or restart the user service and inspect its journal.',
      { run: (command: string) => ({ exitCode: command === 'systemctl' ? 1 : 0, stdout: '' }) },
    ],
    [
      'flock',
      'Install flock from util-linux.',
      { run: (command: string) => ({ exitCode: command === 'flock' ? 1 : 0, stdout: '' }) },
    ],
    [
      'path.current',
      'Install board into the current PATH.',
      {
        run: (command: string, _args: readonly string[], env?: NodeJS.ProcessEnv) => ({
          exitCode: command === 'board' && env === undefined ? 1 : 0,
          stdout: '',
        }),
      },
    ],
    [
      'path.spur',
      'Install board into the live Spur session PATH.',
      {
        run: (command: string, _args: readonly string[], env?: NodeJS.ProcessEnv) => ({
          exitCode: command === 'board' && env !== undefined ? 1 : 0,
          stdout: '',
        }),
      },
    ],
    [
      'skills.codex_visibility',
      codexFix,
      {
        realPath: (path: string) => {
          if (path === mainLink) throw new Error('missing link');
          return path;
        },
      },
    ],
    [
      'versions',
      'Install matching CLI and skills versions, then restart the daemon.',
      { productVersion: () => '9.9.9' },
    ],
  ] as const)('gives an actionable fix for %s', async (id, fix, override) => {
    const value = await run(['doctor', '--json'], ports(override));
    const check = value.checks.find((entry) => entry.id === id);
    const advisory = ['path.current', 'path.spur', 'skills.codex_visibility'].includes(id);
    expect(check?.status).toBe(advisory ? 'warning' : 'fail');
    expect(check?.blocking).toBe(!advisory);
    expect(check?.fix).toBe(fix);
    expect(value.exitCode).toBe(advisory ? 0 : 1);
  });

  it.each([
    ['repo skill', '/repo/.agents/skills/spur-board/SKILL.md'],
    ['session CODEX_HOME skill', '/codex/skills/spur-board/SKILL.md'],
  ])('accepts a configured Codex session with the %s', async (_label, visibleSkill) => {
    const value = await run(
      ['doctor', '--json'],
      ports({
        sessions: () => [
          {
            id: 'worker-1',
            project: 'worker',
            path: '/usr/bin',
            codexHome: '/codex',
            cwd: '/repo',
          },
        ],
        exists: (path) => !path.endsWith('/skills/spur-board/SKILL.md') || path === visibleSkill,
        realPath: (path) =>
          path === mainLink || path === '/repo/.agents/skills/spur-board'
            ? '/home/.codex/skills/spur-board'
            : path,
      }),
    );
    expect(value.checks.find((check) => check.id === 'skills.codex_visibility')).toMatchObject({
      status: 'pass',
      blocking: false,
      fix: null,
    });
    expect(value.checks.find((check) => check.id === 'sessions.codex_skill')).toMatchObject({
      status: 'pass',
      blocking: false,
      fix: null,
    });
  });

  it('warns about an absent Spur session without inventing a version mismatch', async () => {
    const value = await run(
      ['doctor', '--json'],
      ports({
        sessions: () => [],
        fetcher: () => Promise.reject(new Error('daemon down')),
      }),
    );
    expect(value.checks.find((check) => check.id === 'path.spur')).toMatchObject({
      status: 'warning',
      blocking: false,
      fix: 'Start a Spur session, then rerun board doctor.',
    });
    expect(value.checks.find((check) => check.id === 'skills.codex_visibility')).toEqual({
      id: 'skills.codex_visibility',
      status: 'warning',
      blocking: false,
      fix: spurFix,
    });
    expect(value.checks.find((check) => check.id === 'sessions.codex_skill')?.status).toBe('pass');
    expect(value.checks.find((check) => check.id === 'daemon.available')?.status).toBe('fail');
    expect(value.checks.find((check) => check.id === 'versions')).toMatchObject({
      status: 'pass',
      blocking: false,
      fix: null,
    });
  });

  it('keeps local fixes and hides response errors when the daemon is unavailable', async () => {
    const secret = 'never-print-this-secret';
    const fake = ports({
      fetcher: vi.fn(() => Promise.reject(new Error(secret))),
      readText(path) {
        if (path.endsWith('config.yaml')) return yaml;
        if (path.endsWith('spur-board.service'))
          return 'ExecStart="/usr/bin/node" "/app/daemon.mjs"\n';
        return stamp;
      },
    });
    const value = await run(['doctor', '--json'], fake);
    expect(value.exitCode).toBe(1);
    expect(value.checks.find((entry) => entry.id === 'daemon.available')?.fix).toBe(
      'Start or restart the user service.',
    );
    expect(value.checks.find((entry) => entry.id === 'service.installed')?.status).toBe('pass');
    expect(value.text).not.toContain(secret);

    const human = capture();
    const humanExit = await runCli(['doctor'], {
      io: human.io,
      env: { BOARD_HOME: '/board', BOARD_DAEMON_URL: 'http://127.0.0.1:4311' },
      home: '/home',
      doctor: fake,
    });
    expect(humanExit).toBe(1);
    expect(human.output()).toContain('FAIL daemon.available: Start or restart the user service.');
    expect(human.output()).not.toContain(secret);
    expect(human.errors()).not.toContain(secret);
  });

  it('renders a daemon check with an unknown check id in JSON and human output', async () => {
    const longFix = 'y'.repeat(400);
    const fake = ports({
      fetcher: (input) =>
        Promise.resolve(
          isSpur(input)
            ? Response.json([{ id: 'worker', path: '/main' }])
            : Response.json({
                version: '1.2.3',
                checks: [
                  ...remoteIds.map((id) => ({
                    id,
                    status: 'pass',
                    blocking: false,
                    fix: id === 'spur.api' ? longFix : null,
                  })),
                  {
                    id: 'future.check',
                    status: 'warning',
                    blocking: false,
                    fix: 'Do X\u001b[31m',
                    detail: 1,
                  },
                ],
              }),
        ),
    });
    const value = await run(['doctor', '--json'], fake);
    expect(value.exitCode).toBe(0);
    expect(value.checks.find((check) => check.id === 'daemon.available')?.status).toBe('pass');
    expect(value.checks.find((check) => check.id === 'future.check')).toEqual({
      id: 'future.check',
      status: 'warning',
      blocking: false,
      fix: 'Do X\u001b[31m',
    });
    expect(value.checks.find((check) => check.id === 'spur.api')?.fix).toBe(longFix);

    const human = capture();
    const humanExit = await runCli(['doctor'], {
      io: human.io,
      env: { BOARD_HOME: '/board', BOARD_DAEMON_URL: 'http://127.0.0.1:4311' },
      home: '/home',
      doctor: fake,
    });
    expect(humanExit).toBe(0);
    expect(human.output()).toContain('WARNING future.check: Do X\\u001b[31m');
    expect(human.output()).not.toContain('\u001b');
  });

  it.each(['spur.send', 'spur.version', 'web.spurUiOrigin'])(
    'warns about a known check the daemon did not report (%s)',
    async (missingId) => {
      const value = await run(
        ['doctor', '--json'],
        ports({
          fetcher: (input) =>
            Promise.resolve(
              isSpur(input)
                ? Response.json([{ id: 'worker', path: '/main' }])
                : Response.json({
                    version: '1.2.3',
                    checks: remoteIds
                      .filter((id) => id !== missingId)
                      .map((id): DoctorCheck => ({
                        id,
                        status: 'pass',
                        blocking: false,
                        fix: null,
                      })),
                  }),
            ),
        }),
      );
      expect(value.exitCode).toBe(0);
      expect(value.checks.find((check) => check.id === 'daemon.available')?.status).toBe('pass');
      expect(value.checks.filter((check) => check.id === missingId)).toEqual([
        {
          id: missingId,
          status: 'warning',
          blocking: false,
          fix: 'The daemon did not report this check. Restart the user service so the daemon runs the installed version, then rerun board doctor.',
        },
      ]);
    },
  );

  it.each([
    ['set', withReviews, 1],
    ['unset', yaml, 0],
  ] as const)(
    'expects slack.reviews_member only with slack.channels.reviews %s',
    async (_name, config, warnings) => {
      const value = await run(
        ['doctor', '--json'],
        ports({
          readText(path) {
            if (path.endsWith('config.yaml')) return config;
            return ports().readText(path);
          },
          fetcher: (input) =>
            Promise.resolve(
              isSpur(input)
                ? Response.json([{ id: 'worker', path: '/main' }])
                : Response.json({
                    version: '1.2.3',
                    checks: remoteIds.map((id): DoctorCheck => ({
                      id,
                      status: 'pass',
                      blocking: false,
                      fix: null,
                    })),
                  }),
            ),
        }),
      );
      expect(value.exitCode).toBe(0);
      expect(value.checks.filter((check) => check.id === 'slack.reviews_member')).toEqual(
        Array.from({ length: warnings }, () => ({
          id: 'slack.reviews_member',
          status: 'warning',
          blocking: false,
          fix: 'The daemon did not report this check. Restart the user service so the daemon runs the installed version, then rerun board doctor.',
        })),
      );
    },
  );

  it('treats a report with an unknown status as unavailable', async () => {
    const value = await run(
      ['doctor', '--json'],
      ports({
        fetcher: (input) =>
          Promise.resolve(
            isSpur(input)
              ? Response.json([{ id: 'worker', path: '/main' }])
              : Response.json({
                  version: '1.2.3',
                  checks: remoteIds.map((id) => ({
                    id,
                    status: id === 'spur.api' ? 'skipped' : 'pass',
                    blocking: false,
                    fix: null,
                  })),
                }),
          ),
      }),
    );
    expect(value.exitCode).toBe(1);
    expect(value.checks.find((check) => check.id === 'daemon.available')?.status).toBe('fail');
  });

  it('drops a daemon check whose id the CLI checks itself', async () => {
    const value = await run(
      ['doctor', '--json'],
      ports({
        fetcher: (input) =>
          Promise.resolve(
            isSpur(input)
              ? Response.json([{ id: 'worker', path: '/main' }])
              : Response.json({
                  version: '1.2.3',
                  checks: [
                    ...remoteIds,
                    'versions',
                    'daemon.available',
                    'http.port',
                    'spur.api',
                  ].map((id): DoctorCheck => ({
                    id,
                    status: 'fail',
                    blocking: true,
                    fix: `daemon ${id}`,
                  })),
                }),
          ),
      }),
    );
    const ids = value.checks.map((check) => check.id);
    expect(ids.length).toBe(new Set(ids).size);
    for (const id of ['versions', 'daemon.available', 'http.port']) {
      expect(value.checks.find((check) => check.id === id)?.fix).not.toBe(`daemon ${id}`);
    }
    expect(value.checks.find((check) => check.id === 'spur.api')?.fix).toBe('daemon spur.api');
  });

  it.each([
    [{ isFile: false, mode: 0o600 }, 'Make secrets.env a regular file with mode 0600.'],
    [{ isFile: true, mode: 0o644 }, 'Set secrets.env mode to 0600 with chmod 600.'],
  ])('refuses an unsafe resolved secrets file before reading it', async (info, fix) => {
    const fake = ports({
      fetcher: () => Promise.reject(new Error('daemon down')),
      secretFile: (path) => ({ path, ...info }),
      readText(path) {
        if (path.endsWith('config.yaml')) return yaml;
        if (path.endsWith('spur-board.service'))
          return 'ExecStart="/usr/bin/node" "/app/daemon.mjs"\n';
        if (path.endsWith('secrets.env')) throw new Error('unsafe file was read');
        return stamp;
      },
    });
    const value = await run(['doctor', '--json'], fake);
    expect(value.checks.find((entry) => entry.id === 'secrets')).toMatchObject({
      status: 'fail',
      blocking: true,
      fix,
    });
  });

  it.each([
    ['group or others can read it', () => ({ mode: 0o644 }), 'fail'],
    ['it is owner-only', () => ({ mode: 0o600 }), 'pass'],
    [
      'it is missing',
      () => {
        throw new Error('missing');
      },
      'pass',
    ],
  ])('checks board.sqlite is private when %s', async (_, info, status) => {
    const fake = ports({
      secretFile: (path) =>
        path === '/board/board.sqlite'
          ? { path, isFile: true, ...info() }
          : { path, isFile: true, mode: 0o600 },
    });
    const value = await run(['doctor', '--json'], fake);
    expect(value.checks.find((entry) => entry.id === 'database.private')).toEqual(
      status === 'fail'
        ? {
            id: 'database.private',
            status: 'fail',
            blocking: true,
            fix: 'Set board.sqlite mode to 0600 with chmod 600; the daemon also sets it when it starts.',
          }
        : { id: 'database.private', status: 'pass', blocking: false, fix: null },
    );
    expect(value.exitCode).toBe(status === 'fail' ? 1 : 0);
  });

  it('names the missing Slack app token in local fallback', async () => {
    const fake = ports({
      fetcher: () => Promise.reject(new Error('daemon down')),
      readText(path) {
        if (path.endsWith('config.yaml')) return yaml;
        if (path.endsWith('spur-board.service'))
          return 'ExecStart="/usr/bin/node" "/app/daemon.mjs"\n';
        if (path.endsWith('secrets.env')) return 'GITHUB_TOKEN=present\nSLACK_BOT_TOKEN=present\n';
        return stamp;
      },
    });
    const value = await run(['doctor', '--json'], fake);
    expect(value.checks.find((entry) => entry.id === 'secrets')?.fix).toContain('SLACK_APP_TOKEN');
  });

  it('decodes the quoted unit executable once', async () => {
    const seen: string[] = [];
    const fake = ports({
      readText(path) {
        if (path.endsWith('config.yaml')) return yaml;
        if (path.endsWith('spur-board.service'))
          return 'ExecStart="/usr/bin/no\\\\\\"de" "/app/daemon.mjs"\n';
        return stamp;
      },
      exists(path) {
        seen.push(path);
        return path === '/usr/bin/no\\"de';
      },
    });
    const value = await run(['doctor', '--json'], fake);
    expect(value.checks.find((entry) => entry.id === 'service.node')?.status).toBe('pass');
    expect(seen).toContain('/usr/bin/no\\"de');
  });

  const everyFile =
    'read the spur-board skill again, SKILL.md and every file in its references/ folder:';
  const stopAndWake = (
    count: string,
    ids: string,
    forVersion = ' for 1.2.3',
    readAgain = everyFile,
  ) =>
    `Stop and wake ${count} started before the spur-board skill files last changed that have no delivered reload message${forVersion}${ids}; stopping and waking restarts the agent and keeps the conversation. A session can instead ${readAgain} ~/.claude/skills/spur-board/ for Claude Code, ~/.codex/skills/spur-board/ for Codex ($CODEX_HOME/skills/spur-board/ when set); doctor keeps listing it after that.`;
  const undatedToo = 'Do the same for connected sessions whose start time is unavailable.';

  it('warns for confirmed stale sessions without failing doctor', async () => {
    const fake = ports({
      sessions: () => [
        {
          id: 'old',
          project: 'worker',
          path: '/usr/bin',
          codexHome: '/codex',
          startAt: Date.parse('2026-11-03T10:00:00.000Z'),
        },
      ],
    });
    const value = await run(['doctor', '--json'], fake);
    expect(value.exitCode).toBe(0);
    expect(value.checks.find((entry) => entry.id === 'sessions.stale')).toMatchObject({
      status: 'warning',
      blocking: false,
    });
    const fix = value.checks.find((entry) => entry.id === 'sessions.stale')?.fix;
    expect(fix).toBe(stopAndWake('1 session', ': old'));
  });

  it('lists each stale session once and counts distinct sessions', async () => {
    const entry = (id: string) => ({
      id,
      project: 'worker',
      path: '/usr/bin',
      codexHome: '/codex',
      startAt: Date.parse('2026-11-03T10:00:00.000Z'),
    });
    const fake = ports({
      sessions: () => [...Array.from({ length: 12 }, () => entry('busy')), entry('quiet')],
    });
    const value = await run(['doctor', '--json'], fake);
    const fix = value.checks.find((check) => check.id === 'sessions.stale')?.fix;
    expect(fix).toBe(stopAndWake('2 sessions', ': busy, quiet'));
  });

  const oldStart = Date.parse('2026-11-03T10:00:00.000Z');
  const session = (id: string, project: string | undefined, startAt: number | undefined) => ({
    id,
    ...(project === undefined ? {} : { project }),
    path: '/usr/bin',
    codexHome: '/codex',
    ...(startAt === undefined ? {} : { startAt }),
  });

  it('lists only stale sessions of a configured Spur project', async () => {
    const fake = ports({
      sessions: () => [
        session('other', 'maintenance', oldStart),
        session('nameless', undefined, oldStart),
        session('old', 'worker', oldStart),
      ],
    });
    const value = await run(['doctor', '--json'], fake);
    const check = value.checks.find((entry) => entry.id === 'sessions.stale');
    expect(check?.status).toBe('warning');
    expect(check?.fix).toBe(stopAndWake('1 session', ': old'));
  });

  it('passes when only sessions outside the configured projects are old or undated', async () => {
    const fake = ports({
      sessions: () => [
        session('other', 'maintenance', oldStart),
        session('undated', undefined, undefined),
      ],
    });
    const value = await run(['doctor', '--json'], fake);
    expect(value.checks.find((entry) => entry.id === 'sessions.stale')).toMatchObject({
      status: 'pass',
      fix: null,
    });
  });

  it('asks connected sessions without a start time to re-read the skill', async () => {
    const fake = ports({
      sessions: () => [session('undated', 'worker', undefined)],
    });
    const value = await run(['doctor', '--json'], fake);
    const check = value.checks.find((entry) => entry.id === 'sessions.stale');
    expect(check?.status).toBe('warning');
    expect(check?.fix).toBe(`${stopAndWake('sessions', '')} ${undatedToo}`);
  });

  const reloadsPath = '/v1/skills/reloads';
  const fresh = '2026-11-04T09:00:01.000Z';
  const reloadRecords = [
    { id: 'delivered', state: 'delivered', queuedAt: fresh },
    { id: 'failed', state: 'failed', queuedAt: fresh },
    { id: 'pending', state: 'pending', queuedAt: fresh },
    { id: 'rolled', state: 'delivered', queuedAt: '2026-11-03T12:00:00.000Z' },
    { id: 'undated-ok', state: 'delivered', queuedAt: fresh },
  ];
  function reloadFetcher(
    requests: { url: string; init: RequestInit | undefined }[],
    reply: (init: RequestInit | undefined) => Response = () =>
      Response.json({
        ok: true,
        requestId: 'req-1',
        value: { version: '1.2.3', sessions: reloadRecords },
      }),
  ): DoctorPorts['fetcher'] {
    return (input, init) => {
      if (!(input instanceof URL)) throw new Error('Expected a URL.');
      if (input.pathname === reloadsPath) {
        requests.push({ url: input.href, init });
        return Promise.resolve(reply(init));
      }
      return ports().fetcher(input, init);
    };
  }

  it('drops delivered sessions, keeps queued ones apart and lists the rest to stop and wake', async () => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    const value = await run(
      ['doctor', '--json'],
      ports({
        sessions: () => [
          session('delivered', 'worker', oldStart),
          session('failed', 'worker', oldStart),
          session('missing', 'worker', oldStart),
          session('pending', 'worker', oldStart),
          session('rolled', 'worker', oldStart),
          session('undated-ok', 'worker', undefined),
          session('fresh', 'worker', Date.parse('2026-11-04T10:00:00.000Z')),
        ],
        fetcher: reloadFetcher(requests),
      }),
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`http://127.0.0.1:4311${reloadsPath}`);
    expect(requests[0]?.init?.method).toBe('POST');
    expect(requests[0]?.init?.body).toBe(
      JSON.stringify({
        sessions: ['delivered', 'failed', 'missing', 'pending', 'rolled', 'undated-ok'],
      }),
    );
    expect(value.exitCode).toBe(0);
    expect(value.checks.find((entry) => entry.id === 'sessions.stale')).toEqual({
      id: 'sessions.stale',
      status: 'warning',
      blocking: false,
      fix: `${stopAndWake('3 sessions', ': failed, missing, rolled')} The board's reload message for 1.2.3 is still queued for 1 session: pending; rerun board doctor in a minute.`,
    });
  });

  it('passes when every stale session got the reload message after the last install', async () => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    const value = await run(
      ['doctor', '--json'],
      ports({
        sessions: () => [
          session('delivered', 'worker', oldStart),
          session('undated-ok', 'worker', undefined),
        ],
        fetcher: reloadFetcher(requests),
      }),
    );
    expect(requests).toHaveLength(1);
    expect(value.checks.find((entry) => entry.id === 'sessions.stale')).toMatchObject({
      status: 'pass',
      fix: null,
    });
  });

  it('lists every stale session to stop and wake when the reload records are unavailable', async () => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    const value = await run(
      ['doctor', '--json'],
      ports({
        sessions: () => [
          session('delivered', 'worker', oldStart),
          session('pending', 'worker', oldStart),
          session('undated-ok', 'worker', undefined),
        ],
        fetcher: reloadFetcher(requests, () =>
          Response.json({ code: 'not_found' }, { status: 404 }),
        ),
      }),
    );
    expect(requests).toHaveLength(1);
    expect(value.checks.find((entry) => entry.id === 'sessions.stale')?.fix).toBe(
      `${stopAndWake('2 sessions', ': delivered, pending')} ${undatedToo}`,
    );
  });

  it('sends no reload lookup without an install stamp and drops the version from the fix', async () => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    const value = await run(
      ['doctor', '--json'],
      ports({
        readText(path) {
          if (path.endsWith('.spur-board-install.json')) throw new Error('missing');
          return ports().readText(path);
        },
        sessions: () => [session('undated', 'worker', undefined)],
        fetcher: reloadFetcher(requests),
      }),
    );
    expect(requests).toEqual([]);
    expect(value.checks.find((entry) => entry.id === 'sessions.stale')?.fix).toBe(
      `${stopAndWake('sessions', '', '')} ${undatedToo}`,
    );
  });

  const changedStamp = (
    version: string,
    installedAt: string,
    files: Record<string, { changedAt: string; changedIn: string }>,
  ) =>
    JSON.stringify({
      version,
      installedAt,
      files: Object.fromEntries(
        Object.entries(files).map(([path, entry]) => [path, { sha256: 'a'.repeat(64), ...entry }]),
      ),
    });
  const changedPorts = (
    boardStamp: string,
    sessions: ReturnType<typeof session>[],
    fetcher: DoctorPorts['fetcher'],
  ) =>
    ports({
      readText(path) {
        if (path.endsWith('spur-board/.spur-board-install.json')) return boardStamp;
        return ports().readText(path);
      },
      sessions: () => sessions,
      fetcher,
    });
  const referenceChange = '2026-11-04T09:00:00.000Z';
  const referenceOnly = {
    'SKILL.md': { changedAt: '2026-11-02T09:00:00.000Z', changedIn: '1.2.2' },
    'references/a.md': { changedAt: referenceChange, changedIn: '1.2.3' },
  };
  const noRecords = () =>
    Response.json({ ok: true, requestId: 'r', value: { version: '1.2.3', sessions: [] } });

  it('names only the file changed after the session started', async () => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    const value = await run(
      ['doctor', '--json'],
      changedPorts(
        changedStamp('1.2.3', referenceChange, referenceOnly),
        [session('old', 'worker', Date.parse('2026-11-03T00:00:00.000Z'))],
        reloadFetcher(requests, noRecords),
      ),
    );
    expect(requests.map((request) => request.init?.body)).toEqual([
      JSON.stringify({ sessions: ['old'] }),
    ]);
    expect(value.checks.find((entry) => entry.id === 'sessions.stale')?.fix).toBe(
      stopAndWake(
        '1 session',
        ': old',
        ' for 1.2.3',
        'read these files of the spur-board skill again: references/a.md, under',
      ),
    );
  });

  it('passes a session started after the last content change despite a newer install', async () => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    const value = await run(
      ['doctor', '--json'],
      changedPorts(
        changedStamp('1.2.4', '2026-11-05T09:00:00.000Z', {
          'SKILL.md': { changedAt: '2026-11-02T09:00:00.000Z', changedIn: '1.2.2' },
        }),
        [session('started', 'worker', Date.parse('2026-11-03T00:00:00.000Z'))],
        reloadFetcher(requests, noRecords),
      ),
    );
    expect(requests).toEqual([]);
    expect(value.checks.find((entry) => entry.id === 'sessions.stale')?.status).toBe('pass');
  });

  it('asks an undated session to read every file even when the stamp lists changes', async () => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    const value = await run(
      ['doctor', '--json'],
      changedPorts(
        changedStamp('1.2.3', referenceChange, referenceOnly),
        [session('undated', 'worker', undefined)],
        reloadFetcher(requests, noRecords),
      ),
    );
    expect(value.checks.find((entry) => entry.id === 'sessions.stale')?.fix).toBe(
      `${stopAndWake('sessions', '')} ${undatedToo}`,
    );
  });

  interface StoredReload {
    version: string;
    id: string;
    state: 'delivered' | 'pending' | 'failed';
    queuedAt: string;
  }
  /**
   * A daemon over stored reload rows: without a version it answers each session's newest record
   * per state over every version; `older` answers usage to that, as a daemon before it did.
   */
  function daemonReloads(rows: readonly StoredReload[], older: boolean) {
    return (init: RequestInit | undefined): Response => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        version?: string;
        sessions: string[];
      };
      if (body.version === undefined && older) {
        return Response.json({ code: 'usage' }, { status: 400 });
      }
      const newest = new Map<string, StoredReload>();
      for (const row of rows) {
        if (!body.sessions.includes(row.id)) continue;
        if (body.version !== undefined && row.version !== body.version) continue;
        const kept = newest.get(`${row.id}:${row.state}`);
        if (kept === undefined || row.queuedAt > kept.queuedAt) {
          newest.set(`${row.id}:${row.state}`, row);
        }
      }
      return Response.json({
        ok: true,
        requestId: 'r',
        value: {
          ...(body.version === undefined ? {} : { version: body.version }),
          sessions: [...newest.values()].map(({ id, state, queuedAt }) => ({
            id,
            state,
            queuedAt,
          })),
        },
      });
    };
  }
  const missed = { version: '1.2.3', id: 's', queuedAt: '2026-11-04T09:00:01.000Z' } as const;
  const anyVersion = JSON.stringify({ sessions: ['s'] });

  it.each<{
    name: string;
    rows: StoredReload[];
    older?: boolean;
    status: 'pass' | 'warning';
    fix: string | null;
    bodies: string[];
  }>([
    {
      name: 'a catch-up delivered under an intermediate version clears it',
      rows: [
        { ...missed, state: 'failed' },
        { version: '1.2.4', id: 's', state: 'delivered', queuedAt: '2026-11-05T09:00:01.000Z' },
      ],
      status: 'pass',
      fix: null,
      bodies: [anyVersion],
    },
    {
      name: 'a delivered reload older than the content change keeps it',
      rows: [
        { version: '1.2.2', id: 's', state: 'delivered', queuedAt: '2026-11-03T12:00:00.000Z' },
      ],
      status: 'warning',
      fix: stopAndWake(
        '1 session',
        ': s',
        ' for 1.2.3',
        'read these files of the spur-board skill again: references/a.md, under',
      ),
      bodies: [anyVersion],
    },
    {
      name: 'a pending reload after the content change lists it as queued',
      rows: [
        { ...missed, state: 'failed' },
        { version: '1.2.4', id: 's', state: 'pending', queuedAt: '2026-11-05T09:00:01.000Z' },
      ],
      status: 'warning',
      fix: "The board's reload message for 1.2.3 is still queued for 1 session: s; rerun board doctor in a minute.",
      bodies: [anyVersion],
    },
    {
      name: 'an older daemon is asked per version and its newest-version delivery clears it',
      rows: [
        { version: '1.2.5', id: 's', state: 'delivered', queuedAt: '2026-11-06T09:00:01.000Z' },
      ],
      older: true,
      status: 'pass',
      fix: null,
      bodies: [
        anyVersion,
        JSON.stringify({ version: '1.2.3', sessions: ['s'] }),
        JSON.stringify({ version: '1.2.5', sessions: ['s'] }),
      ],
    },
  ])('after a content change in 1.2.3 and installs up to 1.2.5: $name', async (row) => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    const value = await run(
      ['doctor', '--json'],
      changedPorts(
        changedStamp('1.2.5', '2026-11-06T09:00:00.000Z', referenceOnly),
        [session('s', 'worker', Date.parse('2026-11-03T00:00:00.000Z'))],
        reloadFetcher(requests, daemonReloads(row.rows, row.older ?? false)),
      ),
    );
    expect(requests.map((request) => request.init?.body)).toEqual(row.bodies);
    expect(value.checks.find((entry) => entry.id === 'sessions.stale')).toMatchObject({
      status: row.status,
      fix: row.fix,
    });
  });

  it('sends no reload lookup when no session is stale or undated', async () => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    const value = await run(['doctor', '--json'], ports({ fetcher: reloadFetcher(requests) }));
    expect(requests).toEqual([]);
    expect(value.checks.find((entry) => entry.id === 'sessions.stale')?.status).toBe('pass');
  });

  type SpurEntry = { id: string; status: string; runtimeAlive?: boolean };
  /** A fake Spur: `list` answers GET /sessions; `detail` answers GET /sessions/<id>. */
  function spurSessions(
    list: SpurEntry[] | (() => Response),
    detail: Record<string, SpurEntry | number> = {},
    details: string[] = [],
  ): (input: URL) => Response | null {
    return (input) => {
      if (!isSpur(input)) return null;
      if (input.pathname === '/sessions')
        return typeof list === 'function' ? list() : Response.json(list);
      const id = /^\/sessions\/([^/]+)$/.exec(input.pathname)?.[1];
      if (id === undefined) return spurResponse(input);
      const name = decodeURIComponent(id);
      details.push(name);
      const reply = detail[name];
      return reply === undefined || typeof reply === 'number'
        ? Response.json({ error: 'status' }, { status: reply ?? 404 })
        : Response.json(reply);
    };
  }
  function withSpur(
    spur: (input: URL) => Response | null,
    requests: { url: string; init: RequestInit | undefined }[] = [],
  ): DoctorPorts['fetcher'] {
    const daemon = reloadFetcher(requests);
    return (input, init) => {
      if (!(input instanceof URL)) throw new Error('Expected a URL.');
      const reply = spur(input);
      return reply === null ? daemon(input, init) : Promise.resolve(reply);
    };
  }
  const staleFix = (value: { checks: DoctorCheck[] }) =>
    value.checks.find((entry) => entry.id === 'sessions.stale')?.fix;

  it('lists only the live session when Spur reports the other completed', async () => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    const value = await run(
      ['doctor', '--json'],
      ports({
        sessions: () => [
          session('ended-1', 'worker', oldStart),
          session('live-1', 'worker', oldStart),
        ],
        fetcher: withSpur(
          spurSessions([{ id: 'live-1', status: 'running', runtimeAlive: true }], {
            'ended-1': { id: 'ended-1', status: 'completed', runtimeAlive: false },
          }),
          requests,
        ),
      }),
    );
    expect(staleFix(value)).toBe(stopAndWake('1 session', ': live-1'));
    expect(requests).toHaveLength(1);
    expect(requests[0]?.init?.body).toBe(JSON.stringify({ sessions: ['live-1'] }));
    expect(value.text).not.toContain('ended-1');
  });

  it('leaves out killed, dead errored and unknown sessions and keeps the rest', async () => {
    const ids = ['errored-alive', 'errored-dead', 'flaky', 'gone', 'killed', 'parked', 'paused'];
    const value = await run(
      ['doctor', '--json'],
      ports({
        sessions: () => ids.map((id) => session(id, 'worker', oldStart)),
        fetcher: withSpur(
          spurSessions(
            [
              { id: 'killed', status: 'killed', runtimeAlive: false },
              { id: 'parked', status: 'stopped', runtimeAlive: false },
            ],
            {
              'errored-dead': { id: 'errored-dead', status: 'errored', runtimeAlive: false },
              'errored-alive': { id: 'errored-alive', status: 'errored', runtimeAlive: true },
              paused: { id: 'paused', status: 'paused' },
              flaky: 500,
            },
          ),
        ),
      }),
    );
    expect(staleFix(value)).toBe(
      stopAndWake('4 sessions', ': errored-alive, flaky, parked, paused'),
    );
  });

  it('checks path.spur with the PATH of a live session', async () => {
    const paths: (string | undefined)[] = [];
    const sessions = [
      { ...session('ended-1', 'worker', oldStart), path: '/ended/bin' },
      { ...session('live-1', 'worker', oldStart), path: '/live/bin' },
    ];
    const spur = spurSessions([{ id: 'live-1', status: 'running' }], {
      'ended-1': { id: 'ended-1', status: 'completed', runtimeAlive: false },
    });
    const recordRun: DoctorPorts['run'] = (command, args, env) => {
      if (command === 'board' && env !== undefined) paths.push(env['PATH']);
      return { exitCode: 0, stdout: '1.2.3\n' };
    };
    await run(
      ['doctor', '--json'],
      ports({ sessions: () => sessions, run: recordRun, fetcher: withSpur(spur) }),
    );
    expect(paths).toEqual(['/live/bin']);

    paths.length = 0;
    const onlyEnded = await run(
      ['doctor', '--json'],
      ports({ sessions: () => sessions.slice(0, 1), run: recordRun, fetcher: withSpur(spur) }),
    );
    expect(paths).toEqual([]);
    expect(onlyEnded.checks.find((entry) => entry.id === 'path.spur')).toMatchObject({
      status: 'warning',
      blocking: false,
      fix: 'Start a Spur session, then rerun board doctor.',
    });
    expect(onlyEnded.text).not.toContain('ended-1');
  });

  it('keeps every process session when Spur does not answer', async () => {
    const details: string[] = [];
    const value = await run(
      ['doctor', '--json'],
      ports({
        sessions: () => [
          session('ended-1', 'worker', oldStart),
          session('live-1', 'worker', oldStart),
        ],
        fetcher: withSpur(
          spurSessions(() => Response.json({ error: 'down' }, { status: 503 }), {}, details),
        ),
      }),
    );
    expect(staleFix(value)).toBe(stopAndWake('2 sessions', ': ended-1, live-1'));
    expect(details).toEqual([]);
  });
});

describe('board doctor Codex skill install', () => {
  const find = (checks: DoctorCheck[], id: string) => checks.find((check) => check.id === id);
  const spurConfig = (text: string): Partial<DoctorPorts> => ({
    readText: (path) => (path === '/main/spur.yaml' ? text : ports().readText(path)),
  });
  const linkTo =
    (target: string | null) =>
    (path: string): string => {
      if (path !== mainLink) return path;
      if (target === null) throw new Error('missing link');
      return target;
    };

  it('asks Spur only about its own sessions and projects, never a session provider', async () => {
    const provided = yaml
      .replace(
        'operator:\n',
        '      - name: remote\n        role: worker\n        sessionSource: provider\noperator:\n',
      )
      .concat(
        'adapters:\n  sessionSources:\n    - name: provider\n      baseUrl: http://127.0.0.1:4410\n      idPrefix: prov-\n',
      );
    const spurPaths: string[] = [];
    const value = await run(
      ['doctor', '--json'],
      ports({
        readText: (path) => (path.endsWith('config.yaml') ? provided : ports().readText(path)),
        sessions: () => [
          ...ports().sessions(),
          {
            id: 'prov-1',
            project: 'remote',
            path: '/usr/bin',
            codexHome: '/codex',
            startAt: Date.parse('2026-11-04T10:00:00.000Z'),
          },
        ],
        fetcher: (input) => {
          if (!isSpur(input) || !(input instanceof URL)) return Promise.resolve(daemonResponse());
          spurPaths.push(input.pathname);
          // An empty list makes doctor read the detail of each session it asks about.
          return Promise.resolve(
            input.pathname === '/sessions' ? Response.json([]) : spurResponse(input),
          );
        },
      }),
    );
    expect(spurPaths).toContain('/sessions/worker-1');
    expect(spurPaths).not.toContain('/sessions/prov-1');
    expect(find(value.checks, 'skills.codex_visibility')).toEqual({
      id: 'skills.codex_visibility',
      status: 'pass',
      blocking: false,
      fix: null,
    });
  });

  it('checks path.spur only against a Spur session, never a session provider process', async () => {
    const provided = yaml.concat(
      'adapters:\n  sessionSources:\n    - name: provider\n      baseUrl: http://127.0.0.1:4410\n      idPrefix: prov-\n',
    );
    const paths: (string | undefined)[] = [];
    const value = await run(
      ['doctor', '--json'],
      ports({
        readText: (path) => (path.endsWith('config.yaml') ? provided : ports().readText(path)),
        // Only a provider session runs, with board on its PATH.
        sessions: () => [{ ...ports().sessions()[0], id: 'prov-1', path: '/provider/bin' }],
        run: (command, _args, env) => {
          if (command === 'board' && env !== undefined) paths.push(env['PATH']);
          return { exitCode: 0, stdout: '1.2.3\n' };
        },
      }),
    );
    expect(paths).toEqual([]);
    expect(find(value.checks, 'path.spur')).toMatchObject({
      status: 'warning',
      fix: 'Start a Spur session, then rerun board doctor.',
    });
  });

  it('passes the install check without sessions', async () => {
    const value = await run(['doctor', '--json'], ports({ sessions: () => [] }));
    expect(find(value.checks, 'skills.codex_visibility')).toEqual({
      id: 'skills.codex_visibility',
      status: 'pass',
      blocking: false,
      fix: null,
    });
    expect(value.checks.map((check) => check.fix)).not.toContain(
      'Start a Codex session in a configured Spur project to verify skill visibility.',
    );
  });

  it.each([
    ['the link resolves outside the installed skill', linkTo('/elsewhere')],
    ['only the symlinks entry marks the project as Codex', linkTo(null)],
  ] as const)('warns about the install without sessions when %s', async (_case, realPath) => {
    const value = await run(['doctor', '--json'], ports({ sessions: () => [], realPath }));
    expect(find(value.checks, 'skills.codex_visibility')).toEqual({
      id: 'skills.codex_visibility',
      status: 'warning',
      blocking: false,
      fix: codexFix,
    });
    expect(value.exitCode).toBe(0);
  });

  it('warns about the install without sessions when the symlinks entry is missing', async () => {
    const value = await run(
      ['doctor', '--json'],
      ports({ sessions: () => [], ...spurConfig('projects:\n  worker:\n    symlinks: []\n') }),
    );
    expect(find(value.checks, 'skills.codex_visibility')).toEqual({
      id: 'skills.codex_visibility',
      status: 'warning',
      blocking: false,
      fix: codexFix,
    });
    expect(value.exitCode).toBe(0);
  });

  it('accepts a symlinks entry written with ./ and a trailing slash', async () => {
    const value = await run(
      ['doctor', '--json'],
      ports({
        sessions: () => [],
        ...spurConfig('projects:\n  worker:\n    symlinks: [./.agents/skills/spur-board/]\n'),
      }),
    );
    expect(find(value.checks, 'skills.codex_visibility')?.status).toBe('pass');
  });

  it('skips a project with no Codex signal', async () => {
    const value = await run(
      ['doctor', '--json'],
      ports({
        sessions: () => [],
        realPath: linkTo(null),
        ...spurConfig('projects:\n  worker:\n    symlinks: []\n'),
      }),
    );
    expect(find(value.checks, 'skills.codex_visibility')?.status).toBe('pass');
  });

  it('counts defaultAgent codex as a Codex signal', async () => {
    const value = await run(
      ['doctor', '--json'],
      ports({
        sessions: () => [],
        realPath: linkTo(null),
        ...spurConfig('projects:\n  worker:\n    defaultAgent: codex\n    symlinks: []\n'),
      }),
    );
    expect(find(value.checks, 'skills.codex_visibility')?.status).toBe('warning');
  });

  it.each([
    ['when set', { CODEX_HOME: '/custom-codex' }, 'pass', false],
    ['only when set', {}, 'warning', false],
  ] as const)(
    'checks the Codex copy under CODEX_HOME %s',
    async (_case, extra, status, blocking) => {
      const value = await run(
        ['doctor', '--json'],
        ports({ sessions: () => [], realPath: linkTo('/custom-codex/skills/spur-board') }),
        { BOARD_HOME: '/board', BOARD_DAEMON_URL: 'http://127.0.0.1:4311', ...extra },
      );
      expect(find(value.checks, 'skills.codex_visibility')).toMatchObject({ status, blocking });
    },
  );

  it('passes a Codex session whose agent sees the installed skill while a child process works elsewhere', async () => {
    const session = {
      id: 'sb-c07f',
      project: 'worker',
      path: '/usr/bin',
      codexHome: '/home/.spur/session-tools/sb-c07f/codex-home',
      startAt: Date.parse('2026-11-04T08:00:00.000Z'),
    };
    const value = await run(
      ['doctor', '--json'],
      ports({
        sessions: () => [
          { ...session, cwd: '/wt' },
          { ...session, cwd: '/wt/packages/web' },
        ],
        exists: (path) =>
          !path.endsWith('/skills/spur-board/SKILL.md') ||
          path === '/wt/.agents/skills/spur-board/SKILL.md',
        realPath: (path) =>
          path === mainLink || path === '/wt/.agents/skills/spur-board'
            ? '/home/.codex/skills/spur-board'
            : path,
      }),
    );
    expect(find(value.checks, 'sessions.codex_skill')).toEqual({
      id: 'sessions.codex_skill',
      status: 'pass',
      blocking: false,
      fix: null,
    });
  });

  it('warns about a Codex session whose link resolves to a stale copy', async () => {
    const value = await run(
      ['doctor', '--json'],
      ports({
        sessions: () => [
          { id: 'worker-1', project: 'worker', path: '/usr/bin', codexHome: '/codex', cwd: '/wt' },
        ],
        exists: (path) =>
          !path.endsWith('/skills/spur-board/SKILL.md') ||
          path === '/wt/.agents/skills/spur-board/SKILL.md',
        realPath: (path) =>
          path === mainLink
            ? '/home/.codex/skills/spur-board'
            : path === '/wt/.agents/skills/spur-board'
              ? '/home/old/spur-board'
              : path,
      }),
    );
    const check = find(value.checks, 'sessions.codex_skill');
    expect(check).toMatchObject({ status: 'warning', blocking: false });
    expect(check?.fix).toContain(': worker-1;');
    expect(value.exitCode).toBe(0);
  });

  it('warns about Codex sessions that cannot see the skill', async () => {
    const value = await run(
      ['doctor', '--json'],
      ports({
        sessions: () => [
          { id: 'ended-1', project: 'worker', path: '/usr/bin', codexHome: '/codex', cwd: '/old' },
          { id: 'worker-1', project: 'worker', path: '/usr/bin', codexHome: '/codex', cwd: '/old' },
          { id: 'worker-1', project: 'worker', path: '/usr/bin', codexHome: '/codex', cwd: '/old' },
        ],
        exists: (path) => !path.endsWith('/skills/spur-board/SKILL.md'),
        realPath: (path) => {
          if (path === '/old/.agents/skills/spur-board') throw new Error('missing link');
          return path === mainLink ? '/home/.codex/skills/spur-board' : path;
        },
        fetcher: (input) =>
          Promise.resolve(
            !isSpur(input)
              ? daemonResponse()
              : input instanceof URL && input.pathname === '/sessions'
                ? Response.json([
                    { id: 'ended-1', status: 'completed', runtimeAlive: false },
                    { id: 'worker-1', status: 'running', runtimeAlive: true },
                  ])
                : spurResponse(input),
          ),
      }),
    );
    expect(find(value.checks, 'skills.codex_visibility')?.status).toBe('pass');
    expect(find(value.checks, 'sessions.codex_skill')).toEqual({
      id: 'sessions.codex_skill',
      status: 'warning',
      blocking: false,
      fix: 'Start new Spur sessions to replace Codex sessions that cannot see the installed spur-board skill: worker-1; Spur links .agents/skills/spur-board only into new worktrees.',
    });
    expect(value.text).not.toContain('ended-1');
    expect(value.exitCode).toBe(0);
  });

  it('warns about an unreachable Spur with a live Codex session', async () => {
    const value = await run(
      ['doctor', '--json'],
      ports({
        exists: (path) => !path.endsWith('/skills/spur-board/SKILL.md'),
        fetcher: () => Promise.reject(new Error('spur down')),
      }),
    );
    expect(find(value.checks, 'skills.codex_visibility')).toEqual({
      id: 'skills.codex_visibility',
      status: 'warning',
      blocking: false,
      fix: spurFix,
    });
    expect(find(value.checks, 'sessions.codex_skill')?.status).toBe('pass');
  });

  it('warns about a configured Spur project that Spur does not know', async () => {
    const value = await run(
      ['doctor', '--json'],
      ports({
        fetcher: (input) =>
          Promise.resolve(
            isSpur(input) ? Response.json([{ id: 'other', path: '/other' }]) : daemonResponse(),
          ),
      }),
    );
    const check = find(value.checks, 'skills.codex_visibility');
    expect(check).toMatchObject({ status: 'warning', blocking: false });
    expect(check?.fix).toBe(
      'Correct spurProjects or projects[].spurProjects in config.yaml or register these projects in Spur: worker.',
    );
    expect(value.exitCode).toBe(0);
  });

  it.each([
    ['with a live Codex session', undefined],
    ['without sessions', () => []],
  ] as const)(
    'warns without a link when the project spur.yaml cannot be read, %s',
    async (_name, sessions) => {
      const value = await run(
        ['doctor', '--json'],
        ports({
          ...(sessions ? { sessions } : {}),
          realPath: linkTo(null),
          readText: (path) => {
            if (path.startsWith('/main/spur.')) throw new Error('unreadable');
            return ports().readText(path);
          },
        }),
      );
      expect(find(value.checks, 'skills.codex_visibility')).toMatchObject({
        status: 'warning',
        blocking: false,
      });
      expect(value.exitCode).toBe(0);
    },
  );

  it('fails when the project spur.yaml cannot be read and the link points elsewhere', async () => {
    const value = await run(
      ['doctor', '--json'],
      ports({
        sessions: () => [],
        realPath: linkTo('/elsewhere'),
        readText: (path) => {
          if (path.startsWith('/main/spur.')) throw new Error('unreadable');
          return ports().readText(path);
        },
      }),
    );
    expect(find(value.checks, 'skills.codex_visibility')).toMatchObject({
      status: 'warning',
      blocking: false,
    });
    expect(value.exitCode).toBe(0);
  });

  it('warns when the project spur.yaml cannot be read', async () => {
    const value = await run(
      ['doctor', '--json'],
      ports({
        exists: (path) => !path.endsWith('/skills/spur-board/SKILL.md'),
        readText: (path) => {
          if (path.startsWith('/main/spur.')) throw new Error('unreadable');
          return ports().readText(path);
        },
      }),
    );
    const check = find(value.checks, 'skills.codex_visibility');
    expect(check).toMatchObject({ status: 'warning', blocking: false });
    expect(check?.fix).toContain(
      "Check that projects.<id>.symlinks in each project's spur.yaml lists .agents/skills/spur-board: worker.",
    );
    expect(find(value.checks, 'sessions.codex_skill')?.status).toBe('pass');
    expect(value.exitCode).toBe(0);
  });
});

describe('http.port check', () => {
  const ssLine = (port: number, users: boolean) =>
    `State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\nLISTEN 0 511 127.0.0.1:${String(port)} 0.0.0.0:*${users ? ' users:(("spur-web",pid=4242,fd=21))' : ''}\n`;

  function probePorts(port: number, ss: string, overrides: Partial<DoctorPorts> = {}) {
    return ports({
      readText(path) {
        if (path.endsWith('config.yaml')) return `${yaml}\nhttp: { port: ${String(port)} }\n`;
        return ports().readText(path);
      },
      run: (command, args, env) =>
        command === 'ss' ? { exitCode: 0, stdout: ss } : ports().run(command, args, env),
      bind: bindLoopback,
      ...overrides,
    });
  }

  it.each([
    ['names the holder', {}, true, 'spur-web (pid 4242)'],
    ['falls back when the holder is hidden', {}, false, 'a process not visible to this user'],
    [
      'rejects a malformed instance header',
      { 'x-board-instance': 'not-a-uuid' },
      true,
      'spur-web (pid 4242)',
    ],
  ] as const)('%s', async (_name, headers, users, named) => {
    const server = await holder(headers);
    try {
      const value = await run(
        ['doctor', '--json'],
        probePorts(server.port, ssLine(server.port, users)),
      );
      expect(value.exitCode).toBe(1);
      const check = value.checks.find((entry) => entry.id === 'http.port');
      expect(check).toMatchObject({ status: 'fail', blocking: true });
      expect(check?.fix).toContain(String(server.port));
      expect(check?.fix).toContain(named);
      expect(server.paths).toEqual(['/v1/schema']);
    } finally {
      await server.close();
    }
  });

  it('does not follow a redirect to a board daemon on another port', async () => {
    const daemon = await holder({ 'x-board-instance': randomUUID() });
    const server = await holder(
      { location: `http://127.0.0.1:${String(daemon.port)}/v1/schema` },
      307,
    );
    try {
      const value = await run(
        ['doctor', '--json'],
        probePorts(server.port, ssLine(server.port, true)),
      );
      expect(value.exitCode).toBe(1);
      expect(value.checks.find((entry) => entry.id === 'http.port')).toMatchObject({
        status: 'fail',
        blocking: true,
      });
      expect(server.paths).toEqual(['/v1/schema']);
      expect(daemon.paths).toEqual([]);
    } finally {
      await server.close();
      await daemon.close();
    }
  });

  it('stops waiting for a holder that trickles headers', async () => {
    const server = await trickler();
    try {
      const value = await run(
        ['doctor', '--json'],
        probePorts(server.port, ssLine(server.port, true)),
      );
      expect(value.exitCode).toBe(1);
      expect(value.checks.find((entry) => entry.id === 'http.port')).toMatchObject({
        status: 'fail',
        blocking: true,
      });
    } finally {
      await server.close();
    }
  }, 10_000);

  it('passes when free', async () => {
    const server = await holder({});
    const port = server.port;
    await server.close();
    const value = await run(['doctor', '--json'], probePorts(port, ''));
    expect(value.exitCode).toBe(0);
    expect(value.checks.find((entry) => entry.id === 'http.port')).toEqual({
      id: 'http.port',
      status: 'pass',
      blocking: false,
      fix: null,
    });
  });

  it('passes when a board daemon holds it', async () => {
    const server = await holder({ 'x-board-instance': randomUUID() });
    try {
      const fake = probePorts(server.port, '', {
        run: (command, args, env) => {
          if (command === 'ss') throw new Error('ss is not needed for a board daemon');
          return ports().run(command, args, env);
        },
      });
      const value = await run(['doctor', '--json'], fake);
      expect(value.exitCode).toBe(0);
      expect(value.checks.find((entry) => entry.id === 'http.port')?.status).toBe('pass');
      expect(server.paths).toEqual(['/v1/schema']);
    } finally {
      await server.close();
    }
  });

  it('passes on port 0', async () => {
    const fake = probePorts(0, '', {
      bind: () => {
        throw new Error('port 0 is never probed');
      },
    });
    const value = await run(['doctor', '--json'], fake);
    expect(value.exitCode).toBe(0);
    expect(value.checks.find((entry) => entry.id === 'http.port')?.status).toBe('pass');
  });
});

it('preserves remote web.listening failure alongside the offline web configuration check', async () => {
  const value = await run(
    ['doctor', '--json'],
    ports({
      fetcher: () =>
        Promise.resolve(
          Response.json({
            version: '1.2.3',
            checks: [
              ...remoteIds.map((id): DoctorCheck => ({
                id,
                status: 'pass',
                blocking: false,
                fix: null,
              })),
              {
                id: 'web.listening',
                status: 'fail',
                blocking: true,
                fix: 'Free the configured web port and restart the daemon.',
              },
            ],
          }),
        ),
    }),
  );
  expect(value.checks.find((check) => check.id === 'web')?.status).toBe('pass');
  expect(value.checks.find((check) => check.id === 'web.listening')?.status).toBe('fail');
  expect(value.exitCode).toBe(1);
});

describe('board doctor without config.yaml', () => {
  it.each([
    ['BOARD_TOKEN', { BOARD_TOKEN: 'operator-token-value' }, 'operator-token-value'],
    ['SPUR_SESSION', { SPUR_SESSION: 'session-id-value' }, 'session-id-value'],
  ] as const)(
    'runs only the client checks against BOARD_DAEMON_URL with %s',
    async (source, credential, secret) => {
      const daemon = await fakeDaemon({ version: await clientCatalogVersion() });
      const port = new URL(daemon.url).port;
      const env = { BOARD_DAEMON_URL: daemon.url, ...credential };
      const value = await client(env);
      expect(value.exitCode).toBe(0);
      expect(value.checks.map(({ id }) => id)).toEqual(clientIds);
      expect(value.checks.every((check) => check.status === 'pass')).toBe(true);
      expect(value.checks[0]?.fix).toContain('only the client checks run');
      expect(value.checks.find((check) => check.id === 'identity')?.present).toEqual([source]);
      expect(daemon.log).toEqual(['GET /v1/schema', 'POST /v1/ops/status.get']);
      const human = await client(env, { json: false });
      expect(human.exitCode).toBe(0);
      expect(human.text.split('\n')[0]).toMatch(/^PASS config: No config\.yaml/);
      expect(human.text).toContain(`PASS identity (present: ${source})`);
      for (const output of [value.text, value.errors, human.text, human.errors]) {
        expect(output).not.toContain(secret);
        expect(output).not.toContain(port);
      }
    },
  );

  it('finds the token file upward from the working directory', async () => {
    const daemon = await fakeDaemon({ version: await clientCatalogVersion() });
    const home = folder();
    const project = join(home, 'project');
    const cwd = join(project, 'sub');
    mkdirSync(join(project, '.spur-board'), { recursive: true, mode: 0o700 });
    mkdirSync(cwd);
    writeFileSync(join(project, '.spur-board', 'token'), 'file-token-value\n', { mode: 0o600 });
    const value = await client({ BOARD_DAEMON_URL: daemon.url }, { home, cwd });
    expect(value.exitCode).toBe(0);
    expect(value.checks.find((check) => check.id === 'identity')).toEqual({
      id: 'identity',
      status: 'pass',
      blocking: false,
      fix: null,
      present: ['.spur-board/token'],
    });
    expect(daemon.headers.at(-1)?.authorization).toBe('Bearer file-token-value');
    expect(value.text).not.toContain('file-token-value');
    expect(value.errors).not.toContain('file-token-value');
  });

  it('fails daemon.available when nothing answers and leaves the rest as warnings', async () => {
    const daemon = await fakeDaemon({ version: await clientCatalogVersion() });
    await daemon.close();
    const value = await client({ BOARD_DAEMON_URL: daemon.url, BOARD_TOKEN: 'operator-token' });
    expect(value.exitCode).toBe(1);
    expect(value.checks).toEqual([
      expect.objectContaining({ id: 'config', status: 'pass' }),
      {
        id: 'daemon.available',
        status: 'fail',
        blocking: true,
        fix: expect.stringContaining('Nothing answered at BOARD_DAEMON_URL') as string,
      },
      expect.objectContaining({ id: 'versions', status: 'warning', blocking: false }),
      expect.objectContaining({ id: 'identity', status: 'warning', present: ['BOARD_TOKEN'] }),
    ]);
  });

  it('sends nothing to a plain-http address off this machine', async () => {
    const value = await client({ BOARD_DAEMON_URL: 'http://192.0.2.1:4777', BOARD_TOKEN: 'x' });
    expect(value.exitCode).toBe(1);
    expect(value.checks[1]).toEqual({
      id: 'daemon.available',
      status: 'fail',
      blocking: true,
      fix: expect.stringContaining('use http: only on a loopback host') as string,
    });
    expect(value.text).not.toContain('192.0.2.1');
  });

  // Both listeners serve /v1/schema, so a refused token or session is told the rule of each.
  const listenerRules = [
    "only the session provider's remote agent credential (sbra_...) is accepted",
    'unset SPUR_SESSION',
    'an approved token from the operator',
  ];
  const sessionSource = 'takes its sessions from this provider (sessionSource';
  /** A reachable but unhealthy daemon: wait first, change BOARD_DAEMON_URL only as the last step. */
  const waitFirst =
    /wait and rerun board doctor; then check the tunnel's far end and ask the operator whether the daemon runs; change BOARD_DAEMON_URL last/;
  const operator = ['BOARD_TOKEN', 'operator-token-value'] as const;
  /** A daemon that is starting or stopping is waited for; the address is not to be changed. */
  const wait = true;
  it.each([
    // The client reports a 503 `starting` as `daemon_unavailable`; the `starting` table rows guard
    // a future client that keeps the code.
    [
      'schema 503 starting',
      { schema: 'starting' },
      operator,
      'daemon.available',
      ['the daemon is still starting: wait until it is ready and rerun board doctor'],
      false,
    ],
    [
      'schema 503 stopping',
      { schema: 'stopping' },
      operator,
      'daemon.available',
      ['is stopping or restarting: wait for it to come back'],
      wait,
    ],
    [
      'schema not JSON',
      { broken: true },
      operator,
      'daemon.available',
      ["the answer broke off or was not a Board's", waitFirst],
      false,
    ],
    [
      'schema 429 rate_limited',
      { schema: 'rate_limited' },
      operator,
      'daemon.available',
      ['is busy (rate limited): wait a moment, then rerun board doctor'],
      wait,
    ],
    // `ssh -L` accepts the connection while the far daemon is down, then drops it.
    [
      'connection dropped after connect',
      { drop: true },
      operator,
      'daemon.available',
      ["the answer broke off or was not a Board's", waitFirst],
      false,
    ],
    [
      'forbidden operator token',
      { problem: 'forbidden' },
      operator,
      'identity',
      listenerRules,
      false,
    ],
    [
      'forbidden session',
      { problem: 'forbidden' },
      ['SPUR_SESSION', 'session-id-value'],
      'identity',
      [...listenerRules, sessionSource],
      false,
    ],
    [
      'forbidden remote agent credential',
      { problem: 'forbidden' },
      ['BOARD_TOKEN', remoteAgentCredential],
      'identity',
      ["the Board's remote agents listener", sessionSource],
      false,
    ],
    [
      'status.get stopping',
      { problem: 'stopping' },
      operator,
      'identity',
      ['wait until it is ready, then rerun board doctor'],
      wait,
    ],
    [
      'status.get starting',
      { problem: 'starting' },
      operator,
      'identity',
      ['wait until it is ready, then rerun board doctor'],
      wait,
    ],
    [
      'identity_unavailable',
      { problem: 'identity_unavailable' },
      operator,
      'identity',
      ['could not verify the identity right now'],
      false,
    ],
    [
      'status.get rate_limited',
      { problem: 'rate_limited' },
      operator,
      'identity',
      ['is busy (rate limited): wait a moment, then rerun board doctor'],
      wait,
    ],
    [
      'another refusal',
      { problem: 'not_found' },
      operator,
      'identity',
      ['The daemon did not confirm the identity'],
      false,
    ],
  ] as const)(
    'picks the %s fix from the daemon answer',
    async (_name, answer, [source, secret], id, fixes, waits) => {
      const daemon = await fakeDaemon({ version: await clientCatalogVersion() });
      if ('schema' in answer) {
        daemon.state.schemaReady = false;
        daemon.state.schemaProblem = answer.schema;
      }
      if ('broken' in answer) daemon.state.brokenSchema = true;
      if ('problem' in answer) daemon.state.problem = answer.problem;
      const dropper = createTcpServer((socket) => socket.destroy());
      await new Promise<void>((resolve) => dropper.listen(0, '127.0.0.1', resolve));
      const dropped = dropper.address();
      if (dropped === null || typeof dropped === 'string') throw new Error('no dropper port');
      const url = 'drop' in answer ? `http://127.0.0.1:${String(dropped.port)}` : daemon.url;
      const value = await client({ BOARD_DAEMON_URL: url, [source]: secret }).finally(
        () => new Promise((resolve) => dropper.close(resolve)),
      );
      expect(value.exitCode).toBe(1);
      const check = value.checks.find((item) => item.id === id);
      expect(check).toEqual({
        id,
        status: 'fail',
        blocking: true,
        fix: expect.any(String) as string,
        ...(id === 'identity' ? { present: [source] } : {}),
      });
      for (const fix of fixes) {
        if (typeof fix === 'string') expect(check?.fix).toContain(fix);
        else expect(check?.fix).toMatch(fix);
      }
      expect(check?.fix?.length).toBeLessThanOrEqual(DOCTOR_FIX_MAX);
      if (waits) {
        expect(check?.fix).not.toMatch(
          /correct the address|point it at|Point BOARD|change BOARD_DAEMON_URL|set BOARD_TOKEN|new credential|approved token/,
        );
      }
      if (id === 'identity') {
        expect(value.checks.find((item) => item.id === 'versions')?.status).toBe('pass');
        expect(daemon.log).toEqual(['GET /v1/schema', 'POST /v1/ops/status.get']);
      } else {
        expect(daemon.log).toEqual('drop' in answer ? [] : ['GET /v1/schema']);
      }
      expect(value.text).not.toContain(secret);
      expect(value.errors).not.toContain(secret);
      expect(value.text).not.toContain(new URL(url).port);
    },
  );

  it('fails versions when the catalogs differ and still checks the identity', async () => {
    const daemon = await fakeDaemon({ version: 'f'.repeat(64) });
    const value = await client({ BOARD_DAEMON_URL: daemon.url, BOARD_TOKEN: 'operator-token' });
    expect(value.exitCode).toBe(1);
    expect(value.checks.find((check) => check.id === 'versions')).toEqual({
      id: 'versions',
      status: 'fail',
      blocking: true,
      fix: expect.stringMatching(/^The daemon catalog f{12} differs from this CLI's /) as string,
    });
    expect(value.checks.find((check) => check.id === 'identity')).toMatchObject({
      status: 'pass',
      present: ['BOARD_TOKEN'],
    });
    expect(daemon.log.filter((entry) => entry === 'POST /v1/ops/status.get')).toHaveLength(1);
  });

  it.each([
    ['no credential', {}, 'set BOARD_TOKEN to the remote agent credential'],
    ['an empty BOARD_TOKEN', { BOARD_TOKEN: '' }, 'BOARD_TOKEN is set but empty'],
  ] as const)('fails identity with %s', async (_name, credential, fix) => {
    const daemon = await fakeDaemon({ version: await clientCatalogVersion() });
    const value = await client({ BOARD_DAEMON_URL: daemon.url, ...credential });
    expect(value.exitCode).toBe(1);
    expect(value.checks.map(({ id }) => id)).toEqual(clientIds);
    expect(value.checks.find((check) => check.id === 'identity')).toEqual({
      id: 'identity',
      status: 'fail',
      blocking: true,
      fix: expect.stringContaining(fix) as string,
    });
    expect(daemon.log).toEqual(['GET /v1/schema']);
  });

  it('fails config naming BOARD_DAEMON_URL without the variable or with --offline', async () => {
    const value = await client({});
    expect(value.exitCode).toBe(1);
    expect(value.checks).toEqual([
      {
        id: 'config',
        status: 'fail',
        blocking: true,
        fix: expect.stringContaining('set BOARD_DAEMON_URL') as string,
      },
    ]);
    const home = folder();
    const output = capture();
    const exitCode = await runCli(['doctor', '--offline', '--json'], {
      io: output.io,
      env: { BOARD_HOME: home, BOARD_DAEMON_URL: 'http://127.0.0.1:4311' },
      home,
      doctor: clientPorts(home),
    });
    expect(exitCode).toBe(1);
    expect(JSON.parse(output.output())).toEqual([
      expect.objectContaining({
        id: 'config',
        status: 'fail',
        fix: expect.stringContaining('do not run with --offline') as string,
      }),
    ]);
  });

  it('keeps the invalid config.yaml failure when BOARD_DAEMON_URL is set', async () => {
    const value = await run(
      ['doctor', '--json'],
      ports({ readText: (path) => (path.endsWith('config.yaml') ? '{' : ports().readText(path)) }),
    );
    expect(value.exitCode).toBe(1);
    expect(value.checks).toEqual([
      {
        id: 'config',
        status: 'fail',
        blocking: true,
        fix: 'Create or correct config.yaml using the configuration schema.',
      },
    ]);
  });
});
