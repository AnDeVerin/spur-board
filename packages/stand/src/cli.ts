// `pnpm stand <command>`: a disposable board for agents and tests, one process per stand.
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resolvePaths } from '@spur-board/daemon/in-process';
import { scrubEnv } from '@spur-board/testkit';
import { z } from 'zod';
import { callLocal, DEMO_VERBS, MAX_SHIFT_MS } from './control.ts';
import { parseFakeArgs } from './fake-provider.ts';
import { parseFakeHostArgs } from './fakes/host.ts';
import {
  credentialRefusal,
  liveBoardDirs,
  proxyRefusal,
  refusal,
  shellWord,
  StandRefusedError,
} from './guards.ts';
import {
  isLive,
  isStandDir,
  watchProcess,
  liveStands,
  MANIFEST_FILE,
  prune,
  procStat,
  removeStand,
  STAND_PREFIX,
  standAt,
  type StandManifest,
} from './manifest.ts';
import {
  BOARD_CLI,
  blockedBoardCommand,
  roleEnv,
  ROLES,
  standEnv,
  TRUSTED_PATH,
  type StandRole,
} from './roles.ts';
import { foregroundStop } from './foreground.ts';
import { SCENARIOS, scenarioNames } from './scenarios/index.ts';
import {
  pickWebPort,
  retryWebPort,
  startStand,
  WAIT_CONDITIONS,
  WebPortTakenError,
} from './stand.ts';

const SELF = fileURLToPath(import.meta.url);
// Read as soon as this module runs: a parent that exits while the stand starts must still stop
// it. A parent gone before Node has loaded this module is not seen.
const STARTUP_PARENT = process.ppid;
const UP_TIMEOUT_MS = 30_000;
const DOWN_TIMEOUT_MS = 15_000;
/** Below DOWN_TIMEOUT_MS, so a hung foreground stand exits before `down` escalates to SIGKILL. */
const STOP_TIMEOUT_MS = 10_000;
const PARENT_CHECK_MS = 1_000;
const WAIT_DEFAULT_S = 30;
const WAIT_MAX_S = 600;
const FAKE_TIMEOUT_MS = 10_000;
const DEFAULT_FAKE_REPO = 'stand-org/board';
const JIRA_KEY = /^[A-Z][A-Z0-9_]*-[1-9]\d*$/;
/** A detached child's exit when its web port was taken; its `up` then picks another (EX_TEMPFAIL). */
const WEB_PORT_TAKEN_EXIT = 75;

const USAGE = `Usage: pnpm stand <command>

  up [--port N] [--web-port N] [--scenario S] [--foreground [--watch-pid PID]]
                                  start a stand, seeded with scenario S when given. The API port
                                  is 0 or a port from the live stand.portRange (default 0). When
                                  the live web.publicOrigin has {port}, the web port comes from
                                  that range, by default the first free one (the next one when
                                  another stand binds it first), and up prints the webUrl. In
                                  the foreground it stops with its parent; a launcher
                                  that may exit first passes itself:
                                  pnpm stand up --foreground --watch-pid $$
  down                            stop the stand and remove its home
  status [--json]                 show the stand and whether its API answers
  logs [--stand]                  print the daemon log (--stand: the stand process log)
  board [--as role] <args...>     run the board CLI against the stand (${ROLES.join(', ')})
  mcp [--as role]                 run the board MCP server against the stand
  wait <condition> [--timeout s]  wait for ${WAIT_CONDITIONS.join(', ')} (default ${String(WAIT_DEFAULT_S)} s)
  poll [source]                   restart every source's poll now (source is only checked to
                                  exist), then tick and pulse the outbox
  reset                           stop the daemon, restore the home and start it again with the
                                  last seeded scenario's database and fake snapshot, seeding it
                                  again when its code or a migration changed or the clock passed
                                  a pending token request's expiry, or the restored clock would
                                  reach a Done task's weekly archive slot; restored rows keep
                                  their seeded times. This drops the violation log: read it first
  reset --product-version <v>     reset, and report version v from this and later daemons of
                                  the stand, as after a board update
  clock +<n><s|m|h|d>             move the stand clock forward (never back), then tick and pulse
                                  the outbox; timers stay real. stand poll after a shift
                                  restarts the stale window
  seed <scenario>                 reset onto the scenario's config and seed it with fresh times,
                                  replacing its snapshot; then wait scenario. Scenarios: ${scenarioNames().join(', ')}
  fake slack outbox               list the messages posted to the fake Slack and any call to a
                                  Slack method it lacks
  fake slack click <n> <button> [--text <text>]
                                  press a button on outbox message n as the operator. The button
                                  answer takes --text: a thread reply, as Slack has no such button
  fake slack post --text <text>   post a new operator message in the orchestrators channel;
                                  prints its fake Slack message number, the <n> click takes
  fake spur session <id> [--state s] [--status s] [--project p] [--branch b] [--retain]
                    [--queue hold|deliver] [--stopReason r]
                                  create or update a session in the fake Spur; --queue hold keeps
                                  later sends in its Spur queue, --queue deliver empties it; a
                                  send to a session stopped with stale_timeout relaunches it
  fake spur restart               change the Spur instance id
  fake spur fail <delay|refuse|hang|5xx> [--route list|detail|send|transitions|info|all] [--ms n] [--status 5xx]
                                  fail a route until clear; delay needs --ms (1-60000)
  fake spur clear                 drop every failure rule
  fake spur inspect               print sessions, rules, requests, sends and violations
  fake provider session|restart|fail|clear|inspect|expire-transitions ...
                                  the same verbs on the fake session provider at
                                  provider.stand.invalid, whose new sessions get project
                                  stand-remote; the board polls it only in a scenario that lists
                                  it in adapters.sessionSources, such as session-provider
  fake host cpu|ram|disk <percent> [<mount>]
                                  set what the daemon samples: CPU or RAM percent used, or a disk
                                  volume's (mount / by default, a new mount adds a volume); lasts
                                  until reset or seed, which restore CPU 10, RAM 50, / at 50
  fake host inspect               print the fake host readings
  fake github fail <mode> [--times n]
                                  delay <ms>, refuse, hang, auth (401), rate-limit <seconds>,
                                  server-error [status] or clear; lasts until clear or reset, or
                                  for n requests with --times
  fake github inspect             print the GraphQL requests the fake answered
  fake github pr <n> <verb> [--repo owner/name]
                                  create [--seed '<json>'] [--author login], approve, ci-red,
                                  ci-green, merge, close, reopen, draft, ready, conflict or
                                  push <sha>; reopen requires CLOSED; draft and ready set
                                  whether the PR is a draft; create --author sets the PR author;
                                  --repo defaults to ${DEFAULT_FAKE_REPO}
  fake github pr <n> base-merge <sha> [--carry-reviews]
                                  merge the base into the PR: a new head <sha> with the old head
                                  and a base commit as parents and an unchanged diff;
                                  --carry-reviews moves the reviews on the old head to <sha>
  fake github pr <n> request-review|remove-review-request <login|org/team>
                                  add or remove a pending review request with its timeline event
                                  at the PR's new updatedAt (the stand clock, or 1 ms after the
                                  PR's last update); 409 if already requested, 404 if not
  fake github pr <n> comment [--author login] [--bot]
  fake github pr <n> review <approved|changes-requested|commented> [--author login] [--bot]
                                  [--threads n] [--inline]
                                  add a comment, or a review on the head, at the stand clock;
                                  the author defaults to stand-reviewer, or stand-bot with --bot;
                                  --threads opens n unresolved review threads with the review,
                                  whose first comments belong to the review with --inline
  fake github pr <n> resolve [--thread id]
                                  resolve the review thread id (PRRT_<n>_<i>), or every thread
  fake github pr <n> reply --thread id [--author login] [--bot]
                                  reply in the review thread id as a new commented review;
                                  the author defaults as for review
  fake github pr <n> edit <index>
                                  edit comment <index> (0 is the oldest) at the stand clock;
                                  the pull request's updatedAt stays
  fake github issue <n> <verb> [--repo owner/name]
                                  open [--title t] (create, or reopen a closed issue), close,
                                  label [name...] (replaces the labels; none clears them),
                                  milestone [title] (none clears it) or
                                  comment [--author login] [--text t] (add a comment at the
                                  stand clock, author stand-reporter by default; it moves the
                                  issue's updatedAt and comment count); --repo as for pr
  fake github issue <n> project-status <Backlog|Ready|Done|none|archived|removed>
                                  set the issue's Status in the fake GitHub Project stand-org/1;
                                  none clears it, archived archives the item, removed takes the
                                  issue out of the Project
  fake jira issue <KEY> [--status s] [--title t]
                                  create ticket KEY (at To Do), or change its status or title;
                                  statuses: To Do, Ready for Dev, In Progress, In Review, Done
  fake jira comment <KEY> [--author name] [--text t]
                                  add a comment to ticket KEY at the stand clock, author
                                  Stand Reporter by default; it moves the ticket's updated
  fake jira fail <mode> [--times n]
                                  the modes of fake github fail, for Jira alone
  violations                      print requests no fake models; exit 1 if there are any
  demo next                       run the next step of a scenario with demo steps (walkthrough):
                                  print the step, its narration and the web view to open, once
                                  the board shows it (docs/contributing/demo-walkthrough.md)
  demo status                     print the step the demo is at and the next step's title
  demo reset                      seed the scenario again with fresh times, back at step 0. This
                                  drops the violation log: read it first

Every command but up takes --home <dir> to pick one of several stands.
Exit codes: 0 ok, 1 failure, 2 usage, 3 refused.
`;

const MCP_USAGE = `Usage: pnpm stand mcp [--as ${ROLES.join('|')}] [--home <dir>]

Serve the board MCP server over stdio against the stand, as the given role
(default operator). Takes no other arguments.
`;

class UsageError extends Error {}

const SHIFT_UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** Parses `clock` arguments: exactly one `+<n><s|m|h|d>` shift, and `--home`. */
function parseClockArgs(args: string[]): { shiftMs: number; home: string | undefined } {
  // A `-5m` would reach parseArgs as an unknown option; name the real rule instead.
  if (args.some((arg) => /^-\d/.test(arg)))
    throw new UsageError('the stand clock only moves forward; pass +<n><s|m|h|d>');
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { home: { type: 'string' } },
  });
  if (positionals.length !== 1) throw new UsageError('clock takes one shift, +<n><s|m|h|d>');
  const match = /^\+([1-9]\d*)([smhd])$/.exec(positionals[0] ?? '');
  if (match === null)
    throw new UsageError(
      'clock takes a shift of +<n><s|m|h|d> with n above 0; the stand clock only moves forward',
    );
  const shiftMs = Number(match[1]) * SHIFT_UNIT_MS[match[2] as keyof typeof SHIFT_UNIT_MS];
  if (shiftMs > MAX_SHIFT_MS) throw new UsageError('clock moves at most 365 days per call');
  return { shiftMs, home: values.home };
}

const FAKE_PR_VERBS = [
  'create',
  'approve',
  'ci-red',
  'ci-green',
  'merge',
  'close',
  'reopen',
  'draft',
  'ready',
  'conflict',
  'push',
  'base-merge',
  'comment',
  'review',
  'resolve',
  'reply',
  'edit',
  'request-review',
  'remove-review-request',
];
const REVIEW_STATES = new Map([
  ['approved', 'APPROVED'],
  ['changes-requested', 'CHANGES_REQUESTED'],
  ['commented', 'COMMENTED'],
]);
const FAKE_ISSUE_VERBS = ['open', 'close', 'label', 'milestone', 'project-status', 'comment'];

const out = (text: string): void => {
  process.stdout.write(text);
};
const err = (text: string): void => {
  process.stderr.write(text);
};

function root(): string {
  return realpathSync(tmpdir());
}

function parsePort(value: string | undefined, name: string): number {
  if (value === undefined) return 0;
  if (!/^\d+$/.test(value)) throw new UsageError(`${name} must be a number, got ${value}`);
  return Number(value);
}

/** The stand a command acts on: `--home`, else the single live stand of this user. */
function target(home: string | undefined): StandManifest {
  const dir = root();
  if (home !== undefined) {
    const manifest = standAt(home, dir);
    if (manifest === undefined)
      throw new UsageError(
        `${home} is not a stand directory under ${dir} with a ${MANIFEST_FILE} naming it`,
      );
    return manifest;
  }
  const live = liveStands(dir);
  const [only] = live;
  if (only === undefined || live.length > 1)
    throw new UsageError(
      live.length === 0
        ? `No live stand under ${dir}; run pnpm stand up`
        : `Several live stands; pick one with --home:\n${live.map((m) => `  ${m.home}`).join('\n')}`,
    );
  return only;
}

function publicView(manifest: StandManifest): Record<string, unknown> {
  const {
    id,
    home,
    pid,
    daemonUrl,
    webUrl,
    integrationsUrl,
    remoteAgentsUrl,
    controlUrl,
    scenario,
  } = manifest;
  return {
    id,
    home,
    pid,
    daemonUrl,
    ...(webUrl === undefined ? {} : { webUrl }),
    ...(integrationsUrl === undefined ? {} : { integrationsUrl }),
    ...(remoteAgentsUrl === undefined ? {} : { remoteAgentsUrl }),
    controlUrl,
    ...(scenario === undefined ? {} : { scenario }),
  };
}

/**
 * Tells on stderr, keeping the JSON stdout whole, how to run a scenario's demo steps on the stand
 * at `home`: with `--home`, since another live stand makes a bare `demo next` exit 2.
 */
function demoHint(scenario: string | undefined, home: string): void {
  const steps = SCENARIOS.find(({ name }) => name === scenario)?.demo;
  if (steps !== undefined && steps.length > 0)
    err(
      `Next: pnpm stand demo next --home ${shellWord(home)} runs step 1 of ${String(steps.length)} (docs/contributing/demo-walkthrough.md).\n`,
    );
}

/** The name, after checking it is a known scenario. */
function scenarioName(value: string | undefined): string {
  const names = scenarioNames();
  if (value === undefined || !names.includes(value))
    throw new UsageError(`Unknown scenario ${value ?? '(none)'}; use one of ${names.join(', ')}`);
  return value;
}

async function control(manifest: StandManifest, route: string, body: unknown, timeoutMs: number) {
  const response = await callLocal(`${manifest.controlUrl}${route}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${manifest.controlToken}` },
    body: JSON.stringify(body),
    timeoutMs,
  });
  out(response.body.endsWith('\n') ? response.body : `${response.body}\n`);
  return response.status >= 200 && response.status < 300 ? 0 : 1;
}

/**
 * `demo next|status|reset` as text: `step <n>/<m>: <title>`, the narration, the web view to open
 * and the next step's title; `reset` adds the violations it dropped. Errors go to stderr.
 */
async function demo(manifest: StandManifest, verb: string): Promise<number> {
  const response = await callLocal(`${manifest.controlUrl}/demo`, {
    method: 'POST',
    headers: { authorization: `Bearer ${manifest.controlToken}` },
    body: JSON.stringify({ verb }),
    // next and reset wait in the control queue and may seed, as reset does.
    timeoutMs: verb === 'status' ? 5_000 : 120_000,
  });
  let body: Record<string, unknown> | undefined;
  try {
    body = JSON.parse(response.body) as Record<string, unknown>;
  } catch {
    body = undefined;
  }
  if (response.status < 200 || response.status >= 300 || body === undefined) {
    const lines =
      body === undefined
        ? [response.body.trimEnd()]
        : [body['error'], body['note']].filter((line) => typeof line === 'string');
    err(`stand demo ${verb}: ${lines.join('\n')}\n`);
    return 1;
  }
  const { step, steps, title, narration, open, next, violationsCleared } = body;
  const lines = [
    `step ${String(step)}/${String(steps)}${typeof title === 'string' ? `: ${title}` : ''}`,
  ];
  if (typeof narration === 'string') lines.push(narration);
  if (typeof open === 'string' && manifest.webUrl !== undefined)
    lines.push(`open: ${manifest.webUrl.replace(/\/$/, '')}/?open=${open}`);
  if (typeof next === 'string') lines.push(`next: ${next}`);
  if (typeof violationsCleared === 'number')
    lines.push(`violations cleared: ${String(violationsCleared)}`);
  out(`${lines.join('\n')}\n`);
  return 0;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Removes verified-dead stands under the root and says which. */
function pruneDead(): void {
  for (const { dir, result } of prune(root(), liveBoardDirs(process.env, homedir())))
    if (result === 'removed') err(`removed dead stand ${dir}\n`);
}

/**
 * The first free stand web port, or undefined with a note on stderr when the live
 * `web.publicOrigin` has no `{port}`: the stand then runs API-only.
 */
async function defaultWebPort(
  port: number,
  env: Readonly<Record<string, string | undefined>>,
): Promise<number | undefined> {
  const webPort = await pickWebPort({ port, env, osHome: homedir() });
  if (webPort === undefined)
    err(
      `No stand web URL: it needs web.publicOrigin with {port} in the live config ${resolvePaths(env, homedir()).configFile}. The stand runs API-only.\n`,
    );
  return webPort;
}

async function upForeground(options: {
  port: number;
  webPort?: number;
  /** The live BOARD_HOME of the `up` that spawned this detached child. */
  liveHome?: string;
  scenario?: string;
  home?: string;
  detached: boolean;
  watchPid?: number;
  /** The `pnpm stand` arguments as run, printed back by a credential refusal. */
  argv: readonly string[];
}) {
  // With --watch-pid the launcher names the process to outlive; else the parent seen at load.
  let parentGone: () => boolean = () => process.ppid !== STARTUP_PARENT;
  if (options.watchPid !== undefined) {
    const watch = watchProcess(options.watchPid);
    if (watch === undefined)
      throw new Error(`The watched process ${String(options.watchPid)} is already gone.`);
    parentGone = watch;
  }
  // The live BOARD_HOME reaches a detached child through argv, never its environment.
  const env = {
    ...process.env,
    ...(options.liveHome === undefined ? {} : { BOARD_HOME: options.liveHome }),
  };
  const execArgv = [...process.execArgv];
  const refused =
    proxyRefusal({ env, execArgv }) ??
    refusal({
      root: root(),
      port: options.port,
      webPort: options.webPort,
      env,
      osHome: homedir(),
      rerun: options.argv,
    });
  if (refused !== undefined) throw new StandRefusedError(refused);
  // A detached child takes the port its `up` picked, or none.
  const webPort =
    options.webPort ?? (options.detached ? undefined : await defaultWebPort(options.port, env));
  // A detached child was spawned by an `up` that already pruned.
  if (!options.detached) pruneDead();
  scrubEnv(process.env);
  // The daemon lock spawns flock by name; only trusted directories may provide it.
  process.env['PATH'] = TRUSTED_PATH;
  // This process must end: any stop arms a deadline, past which the CLI exits 1 even if startup
  // or a module stop hangs. Watching starts before startup, so a launcher that leaves while the
  // stand starts still counts. A detached child does not watch: its parent exits by design.
  const stopper = foregroundStop({
    watchParent: !options.detached,
    parentGone,
    timeoutMs: STOP_TIMEOUT_MS,
    onTimeout: () => {
      err(`The stand did not stop within ${String(STOP_TIMEOUT_MS / 1_000)} s; exiting.\n`);
    },
  });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
    process.on(signal, stopper.request);
  stopper.checkParent();
  if (!options.detached) setInterval(stopper.checkParent, PARENT_CHECK_MS).unref();
  // Installed once; a start that retries on another web port replaces the handler.
  let fatal: ((err: unknown) => void) | undefined;
  const start = (port: number | undefined) =>
    startStand({
      root: root(),
      home: options.home,
      port: options.port,
      webPort: port,
      scenario: options.scenario,
      env,
      execArgv,
      osHome: homedir(),
      registerFatal: (handler) => {
        if (fatal === undefined) {
          const onFatal = (err: unknown): void => {
            fatal?.(err);
          };
          process.on('uncaughtException', onFatal);
          process.on('unhandledRejection', onFatal);
        }
        fatal = stopper.fatal(handler);
      },
    });
  // Only a port this process picked moves; a failed start keeps a passed home, so it cannot retry.
  const starting =
    options.webPort === undefined && webPort !== undefined && options.home === undefined
      ? retryWebPort({ port: options.port, env, osHome: homedir() }, webPort, start)
      : start(webPort);
  let result: Awaited<typeof starting> | number;
  try {
    result = await Promise.race([starting, stopper.expired]);
  } catch (error) {
    // The `up` that spawned this child picked the port; this exit tells it to pick another.
    if (options.detached && error instanceof WebPortTakenError) {
      err(`${error.message}\n`);
      return WEB_PORT_TAKEN_EXIT;
    }
    throw error;
  }
  if (typeof result === 'number') return result;
  const started = result.manifest();
  out(`${JSON.stringify(publicView(started))}\n`);
  if (!options.detached) demoHint(options.scenario, started.home);
  return stopper.attach(result);
}

async function up(
  port: number,
  requestedWebPort: number | undefined,
  scenario: string | undefined,
  argv: readonly string[],
): Promise<number> {
  const dir = root();
  const refused = refusal({
    root: dir,
    port,
    webPort: requestedWebPort,
    env: process.env,
    osHome: homedir(),
    rerun: argv,
  });
  if (refused !== undefined) throw new StandRefusedError(refused);
  const webPort = requestedWebPort ?? (await defaultWebPort(port, process.env));
  pruneDead();
  const spawnOn = (web: number | undefined): Promise<number> =>
    spawnStand(dir, port, web, scenario);
  // Only a port `up` picked moves to the next free one; a requested port that is taken fails.
  return requestedWebPort === undefined && webPort !== undefined
    ? retryWebPort({ port, env: process.env, osHome: homedir() }, webPort, spawnOn)
    : spawnOn(webPort);
}

/**
 * Spawns the detached stand on a new home and waits for its manifest. Throws `WebPortTakenError`
 * when the child found `webPort` taken; any other failed start prints the log and returns 1.
 */
async function spawnStand(
  dir: string,
  port: number,
  webPort: number | undefined,
  scenario: string | undefined,
): Promise<number> {
  const liveHome = process.env['BOARD_HOME'] ?? '';
  const home = mkdtempSync(join(dir, STAND_PREFIX));
  mkdirSync(join(home, 'logs'), { mode: 0o700 });
  const logFile = join(home, 'logs', 'stand.log');
  const log = openSync(logFile, 'a', 0o600);
  const child = spawn(
    process.execPath,
    [
      SELF,
      'up',
      '--foreground',
      '--detached',
      '--home',
      home,
      '--port',
      String(port),
      ...(webPort === undefined ? [] : ['--web-port', String(webPort)]),
      ...(liveHome === '' ? [] : ['--live-home', liveHome]),
      ...(scenario === undefined ? [] : ['--scenario', scenario]),
    ],
    { detached: true, env: standEnv(process.env), stdio: ['ignore', log, log] },
  );
  let exitSeen = false;
  let exitCode: number | null = null;
  // A function, so each check after an await reads the flag anew.
  const exited = (): boolean => exitSeen;
  const exitedWith = (): number | null => exitCode;
  const exit = new Promise<void>((resolve) => {
    child.once('exit', (code) => {
      exitCode = code;
      exitSeen = true;
      resolve();
    });
  });
  child.unref();
  const deadline = Date.now() + UP_TIMEOUT_MS;
  while (Date.now() < deadline && !exited()) {
    const manifest = standAt(home, dir);
    if (manifest !== undefined) {
      out(`${JSON.stringify(publicView(manifest))}\n`);
      demoHint(scenario, manifest.home);
      return 0;
    }
    await sleep(100);
  }
  // The child exited on its own here, so its home can go at once.
  if (webPort !== undefined && exitedWith() === WEB_PORT_TAKEN_EXIT) {
    if (isStandDir(home, dir)) rmSync(home, { recursive: true, force: true });
    throw new WebPortTakenError(webPort);
  }
  err(`The stand did not start${exited() ? '' : ' in time'}. Log:\n`);
  err(`${readFileSync(logFile, 'utf8').split('\n').slice(-30).join('\n')}\n`);
  // The child may be writing to its home right now: it must be gone before the home is removed.
  const killGroup = (signal: NodeJS.Signals): void => {
    if (exited() || child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // The group is already gone.
    }
  };
  const exitWithin = async (ms: number): Promise<void> => {
    if (exited()) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const elapsed = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    });
    try {
      await Promise.race([exit, elapsed]);
    } finally {
      clearTimeout(timer);
    }
  };
  killGroup('SIGTERM');
  await exitWithin(DOWN_TIMEOUT_MS);
  killGroup('SIGKILL');
  await exitWithin(5_000);
  if (!exited()) {
    err(`Kept ${home}: the stand process ${String(child.pid)} did not exit.\n`);
    return 1;
  }
  // This invocation created the home, so it removes it; it has no manifest for removeStand.
  if (isStandDir(home, dir)) rmSync(home, { recursive: true, force: true });
  return 1;
}

async function waitGone(manifest: StandManifest, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!isLive(manifest)) return true;
    await sleep(100);
  }
  return !isLive(manifest);
}

/** Signals the stand's group (or pid) only while the pid still has the manifest's start time. */
function signalStand(manifest: StandManifest, signal: NodeJS.Signals): void {
  const stat = procStat(manifest.pid);
  if (stat?.startTime !== manifest.pidStartTime) return;
  try {
    process.kill(stat.pgrp === manifest.pid ? -manifest.pid : manifest.pid, signal);
  } catch {
    // Gone between the check and the signal.
  }
}

async function down(manifest: StandManifest): Promise<number> {
  signalStand(manifest, 'SIGTERM');
  if (!(await waitGone(manifest, DOWN_TIMEOUT_MS))) {
    signalStand(manifest, 'SIGKILL');
    await waitGone(manifest, 5_000);
  }
  const result = removeStand(manifest.home, root(), liveBoardDirs(process.env, homedir()));
  if (result !== 'removed') {
    err(`Kept ${manifest.home}: ${result.kept}\n`);
    return 1;
  }
  out(`stopped and removed ${manifest.home}\n`);
  return 0;
}

/** The size of the stand's violation log; null when its control endpoint does not say. */
async function violationCount(manifest: StandManifest): Promise<number | null> {
  try {
    const response = await callLocal(`${manifest.controlUrl}/violations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${manifest.controlToken}` },
      body: '{}',
      timeoutMs: 2_000,
    });
    if (response.status !== 200 && response.status !== 409) return null;
    return z.object({ total: z.number() }).parse(JSON.parse(response.body)).total;
  } catch {
    return null;
  }
}

async function status(manifest: StandManifest, json: boolean): Promise<number> {
  let apiReady = false;
  try {
    const response = await callLocal(`${manifest.daemonUrl}/v1/schema`, {
      method: 'GET',
      timeoutMs: 2_000,
    });
    apiReady = response.status === 200;
  } catch {
    apiReady = false;
  }
  const view = {
    ...publicView(manifest),
    alive: isLive(manifest),
    apiReady,
    violations: await violationCount(manifest),
  };
  out(
    json
      ? `${JSON.stringify(view)}\n`
      : `${Object.entries(view)
          // An object (the scenario) prints as JSON; null prints as null either way.
          .map(
            ([key, value]) =>
              `${key}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`,
          )
          .join('\n')}\n`,
  );
  return 0;
}

function role(value: string | undefined): StandRole {
  if (value === undefined) return 'operator';
  if (!(ROLES as readonly string[]).includes(value))
    throw new UsageError(`--as must be one of ${ROLES.join(', ')}`);
  return value as StandRole;
}

/** Splits the stand's own leading `--home` and `--as` from the arguments passed through. */
function leading(args: readonly string[]): { home?: string; as?: string; rest: string[] } {
  const result: { home?: string; as?: string; rest: string[] } = { rest: [] };
  let i = 0;
  for (; i < args.length; i += 2) {
    const name = args[i];
    if (name !== '--home' && name !== '--as') break;
    const value = args[i + 1];
    if (value === undefined) throw new UsageError(`${name} needs a value`);
    if (name === '--home') result.home = value;
    else result.as = value;
  }
  result.rest = args.slice(i);
  return result;
}

function runBoard(manifest: StandManifest, as: StandRole, args: string[]): Promise<number> {
  const child = spawn(process.execPath, [BOARD_CLI, ...args], {
    env: roleEnv(manifest, as, process.env),
    stdio: 'inherit',
  });
  return new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      resolve(code ?? (signal === null ? 1 : 128));
    });
  });
}

function wholeNumber(value: string | undefined, name: string): number {
  if (value === undefined || !/^\d+$/.test(value))
    throw new UsageError(`${name} must be a whole number, got ${value ?? 'nothing'}`);
  return Number(value);
}

function failureBody(args: readonly string[]): Record<string, unknown> {
  const [mode, value, ...extra] = args;
  const arity = (count: number): void => {
    if (extra.length > 0 || (count === 0 && value !== undefined))
      throw new UsageError(`fail ${mode ?? ''} takes ${String(count)} value(s)`);
  };
  switch (mode) {
    case 'delay':
      arity(1);
      return { mode, ms: wholeNumber(value, 'delay') };
    case 'rate-limit':
      arity(1);
      return { mode, seconds: wholeNumber(value, 'rate-limit') };
    case 'server-error':
      arity(1);
      return value === undefined ? { mode } : { mode, status: wholeNumber(value, 'status') };
    case 'refuse':
    case 'hang':
    case 'auth':
    case 'clear':
      arity(0);
      return { mode };
    case undefined:
    default:
      throw new UsageError(
        'fail needs delay <ms>, refuse, hang, auth, rate-limit <seconds>, server-error [status] or clear',
      );
  }
}

function seedOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageError('--seed must be JSON');
  }
}

function prBody(
  args: readonly string[],
  values: {
    repo?: string | undefined;
    seed?: string | undefined;
    author?: string | undefined;
    bot?: boolean | undefined;
    threads?: string | undefined;
    thread?: string | undefined;
    inline?: boolean | undefined;
    'carry-reviews'?: boolean | undefined;
  },
): Record<string, unknown> {
  const [number, verb, value, ...extra] = args;
  if (number === undefined || !/^[1-9]\d*$/.test(number))
    throw new UsageError('pr needs a pull request number');
  if (verb === undefined) throw new UsageError('pr needs a verb');
  if (!FAKE_PR_VERBS.includes(verb))
    throw new UsageError(`pr verb must be one of ${FAKE_PR_VERBS.join(', ')}`);
  const request = verb === 'request-review' || verb === 'remove-review-request';
  const sha = verb === 'push' || verb === 'base-merge';
  const takesValue = sha || verb === 'review' || verb === 'edit' || request;
  if (extra.length > 0 || takesValue !== (value !== undefined))
    throw new UsageError(
      sha
        ? `${verb} needs one sha`
        : verb === 'review'
          ? `review needs one state: ${[...REVIEW_STATES.keys()].join(', ')}`
          : verb === 'edit'
            ? 'edit needs one comment index'
            : request
              ? `${verb} needs one reviewer: a login or org/team`
              : `${verb} takes no value`,
    );
  if (verb === 'edit' && !/^(0|[1-9]\d*)$/.test(value ?? ''))
    throw new UsageError('edit needs a comment index: 0 or a positive integer');
  const state = verb === 'review' && value !== undefined ? REVIEW_STATES.get(value) : undefined;
  if (verb === 'review' && state === undefined)
    throw new UsageError(`review state must be one of ${[...REVIEW_STATES.keys()].join(', ')}`);
  if (values.seed !== undefined && verb !== 'create')
    throw new UsageError('--seed goes only with create');
  const feedback = verb === 'comment' || verb === 'review' || verb === 'reply';
  if (!feedback && values.bot !== undefined)
    throw new UsageError('--bot goes only with comment, review or reply');
  if (!feedback && verb !== 'create' && values.author !== undefined)
    throw new UsageError('--author goes only with create, comment, review or reply');
  // `create --author` sets the PR author in the seed.
  const prAuthor = verb === 'create' ? values.author : undefined;
  let seed = values.seed === undefined ? undefined : seedOf(values.seed);
  if (prAuthor !== undefined) {
    if (seed !== undefined && (typeof seed !== 'object' || seed === null || Array.isArray(seed)))
      throw new UsageError('--seed must be a JSON object with --author');
    if (seed !== undefined && 'author' in seed)
      throw new UsageError('--author and a seeded author do not go together');
    seed = { ...seed, author: { login: prAuthor } };
  }
  const author = verb === 'create' ? undefined : values.author;
  if (values.threads !== undefined && verb !== 'review')
    throw new UsageError('--threads goes only with review');
  if (values.threads !== undefined && !/^(0|[1-9]\d*)$/.test(values.threads))
    throw new UsageError(`--threads must be a whole number, got ${values.threads}`);
  if (values.thread !== undefined && verb !== 'resolve' && verb !== 'reply')
    throw new UsageError('--thread goes only with resolve or reply');
  if (values.thread === undefined && verb === 'reply') throw new UsageError('reply needs --thread');
  if (values.inline !== undefined && verb !== 'review')
    throw new UsageError('--inline goes only with review');
  if (values['carry-reviews'] !== undefined && verb !== 'base-merge')
    throw new UsageError('--carry-reviews goes only with base-merge');
  return {
    system: 'github',
    verb,
    args: {
      repo: values.repo ?? DEFAULT_FAKE_REPO,
      number: Number(number),
      ...(sha ? { sha: value } : {}),
      ...(values['carry-reviews'] === true ? { carryReviews: true } : {}),
      ...(verb === 'edit' ? { index: Number(value) } : {}),
      ...(request ? { reviewer: value } : {}),
      ...(state === undefined ? {} : { state }),
      ...(author === undefined ? {} : { author }),
      ...(values.bot === true ? { bot: true } : {}),
      ...(values.threads === undefined ? {} : { threads: Number(values.threads) }),
      ...(values.inline === true ? { inline: true } : {}),
      ...(values.thread === undefined ? {} : { thread: values.thread }),
      ...(seed === undefined ? {} : { seed }),
    },
  };
}

function issueBody(
  args: readonly string[],
  values: {
    repo?: string | undefined;
    title?: string | undefined;
    author?: string | undefined;
    text?: string | undefined;
  },
): Record<string, unknown> {
  const [number, verb, ...names] = args;
  if (number === undefined || !/^[1-9]\d*$/.test(number))
    throw new UsageError('issue needs an issue number');
  if (verb === undefined) throw new UsageError('issue needs a verb');
  if (!FAKE_ISSUE_VERBS.includes(verb))
    throw new UsageError(`issue verb must be one of ${FAKE_ISSUE_VERBS.join(', ')}`);
  if (values.title !== undefined && verb !== 'open')
    throw new UsageError('--title goes only with open');
  if ((values.author !== undefined || values.text !== undefined) && verb !== 'comment')
    throw new UsageError('--author and --text go only with comment');
  const target = { repo: values.repo ?? DEFAULT_FAKE_REPO, number: Number(number) };
  const body = (extra: Record<string, unknown> = {}) => ({
    system: 'github',
    verb: `issue-${verb}`,
    args: { ...target, ...extra },
  });
  if (verb === 'label') return body({ labels: names });
  if (verb === 'milestone') {
    if (names.length > 1) throw new UsageError('milestone takes at most one title');
    return body({ milestone: names[0] ?? null });
  }
  if (verb === 'project-status') {
    const [status] = names;
    if (status === undefined || names.length > 1)
      throw new UsageError('project-status takes exactly one status');
    return body({ status });
  }
  if (names.length > 0) throw new UsageError(`${verb} takes no value`);
  if (verb === 'comment')
    return body({
      ...(values.author === undefined ? {} : { author: values.author }),
      ...(values.text === undefined ? {} : { body: values.text }),
    });
  return body(values.title === undefined ? {} : { title: values.title });
}

function jiraIssueBody(
  verb: 'issue' | 'comment',
  args: readonly string[],
  values: {
    status?: string | undefined;
    title?: string | undefined;
    author?: string | undefined;
    text?: string | undefined;
  },
): Record<string, unknown> {
  const [key, ...extra] = args;
  if (key === undefined || !JIRA_KEY.test(key) || extra.length > 0)
    throw new UsageError(`jira ${verb} needs one key such as STAND-1`);
  if (verb === 'comment')
    return {
      system: 'jira',
      verb: 'comment',
      args: {
        key,
        ...(values.author === undefined ? {} : { author: values.author }),
        ...(values.text === undefined ? {} : { text: values.text }),
      },
    };
  return {
    system: 'jira',
    verb: 'issue',
    args: {
      key,
      ...(values.status === undefined ? {} : { status: values.status }),
      ...(values.title === undefined ? {} : { title: values.title }),
    },
  };
}

/** Maps the arguments of `stand fake github` and `stand fake jira` to a `/fake` control body. */
export function fakeBody(
  positionals: readonly string[],
  values: {
    repo?: string | undefined;
    seed?: string | undefined;
    title?: string | undefined;
    status?: string | undefined;
    author?: string | undefined;
    text?: string | undefined;
    bot?: boolean | undefined;
    threads?: string | undefined;
    thread?: string | undefined;
    inline?: boolean | undefined;
    times?: string | undefined;
    'carry-reviews'?: boolean | undefined;
  },
): Record<string, unknown> {
  const [first, kind, ...rest] = positionals;
  const fail = (first === 'github' || first === 'jira') && kind === 'fail';
  if (values.times !== undefined && (!fail || rest[0] === 'clear'))
    throw new UsageError('--times goes only with fake github|jira fail <mode> other than clear');
  const pr = first === 'github' && kind === 'pr';
  const issue = first === 'github' && kind === 'issue';
  const jiraIssue = first === 'jira' && kind === 'issue';
  const jiraComment = first === 'jira' && kind === 'comment';
  // A comment verb of an issue or a Jira ticket; its own body builder checks the verb.
  const commentVerb = issue || jiraComment;
  if (!pr && !issue && values.repo !== undefined)
    throw new UsageError('--repo goes only with fake github pr or issue');
  if (!pr && values.seed !== undefined)
    throw new UsageError('--seed goes only with fake github pr');
  if (!pr && values.bot !== undefined) throw new UsageError('--bot goes only with fake github pr');
  if (!pr && !commentVerb && values.author !== undefined)
    throw new UsageError('--author goes only with fake github pr or a comment verb');
  if (!commentVerb && values.text !== undefined)
    throw new UsageError(
      '--text goes only with fake github issue <n> comment or fake jira comment',
    );
  if (
    !pr &&
    (values.threads !== undefined || values.thread !== undefined || values.inline !== undefined)
  )
    throw new UsageError('--threads, --thread and --inline go only with fake github pr');
  if (!pr && values['carry-reviews'] !== undefined)
    throw new UsageError('--carry-reviews goes only with fake github pr');
  if (!issue && !jiraIssue && values.title !== undefined)
    throw new UsageError('--title goes only with fake github issue or fake jira issue');
  if (!jiraIssue && values.status !== undefined)
    throw new UsageError('--status goes only with fake jira issue');
  if (pr) return prBody(rest, values);
  if (issue) return issueBody(rest, values);
  if (jiraIssue) return jiraIssueBody('issue', rest, values);
  if (jiraComment) return jiraIssueBody('comment', rest, values);
  if (fail) {
    const args = failureBody(rest);
    if (values.times === undefined) return { system: first, verb: 'fail', args };
    if (!/^[1-9]\d*$/.test(values.times))
      throw new UsageError(`--times must be a positive whole number, got ${values.times}`);
    return { system: first, verb: 'fail', args: { ...args, times: Number(values.times) } };
  }
  if (first === 'github' && kind === 'inspect') {
    if (rest.length > 0) throw new UsageError('fake github inspect takes no arguments');
    return { system: 'github', verb: 'inspect', args: {} };
  }
  if (first === 'jira')
    throw new UsageError('fake jira needs fail <mode>, issue <KEY> or comment <KEY>');
  throw new UsageError('fake github needs fail <mode>, inspect, pr <n> <verb> or issue <n> <verb>');
}

/**
 * `fake slack outbox`, `fake slack click <n> <button> [--text <text>]` and
 * `fake slack post --text <text>`.
 */
function fakeSlack(home: string | undefined, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { home: { type: 'string' }, text: { type: 'string' } },
  });
  const manifest = (): StandManifest => target(values.home ?? home);
  const [verb, ...rest] = positionals;
  if (verb === 'outbox') {
    if (rest.length > 0 || values.text !== undefined)
      throw new UsageError('fake slack outbox takes no arguments');
    return control(manifest(), '/fake/slack/outbox', {}, 10_000);
  }
  if (verb === 'post') {
    if (rest.length > 0 || values.text === undefined)
      throw new UsageError('fake slack post needs --text and no other argument');
    // Queued behind a reset, so it gets the same bound as one.
    return control(manifest(), '/fake/slack/post', { text: values.text }, 120_000);
  }
  if (verb !== 'click') throw new UsageError('fake slack needs outbox, click or post');
  const [message, button, ...extra] = rest;
  if (
    message === undefined ||
    !/^[1-9]\d*$/.test(message) ||
    button === undefined ||
    extra.length > 0
  )
    throw new UsageError('fake slack click needs a message number and a button');
  // Queued behind a reset, so it gets the same bound as one.
  return control(
    manifest(),
    '/fake/slack/click',
    {
      message: Number(message),
      button,
      ...(values.text === undefined ? {} : { text: values.text }),
    },
    120_000,
  );
}

async function main(argv: string[]): Promise<number | undefined> {
  const [command, ...args] = argv;
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    (command === undefined ? err : out)(USAGE);
    return command === undefined ? 2 : 0;
  }
  if (command === 'board' || command === 'mcp') {
    const parsed = leading(args);
    if (
      command === 'mcp' &&
      parsed.rest.length === 1 &&
      ['--help', '-h'].includes(parsed.rest[0] ?? '')
    ) {
      out(MCP_USAGE);
      return 0;
    }
    const manifest = target(parsed.home);
    const as = role(parsed.as);
    if (command === 'mcp') {
      if (parsed.rest.length > 0) throw new UsageError('mcp takes no arguments');
      return runBoard(manifest, as, ['mcp']);
    }
    if (parsed.rest.length === 0) throw new UsageError('board needs a command');
    const blocked = blockedBoardCommand(parsed.rest);
    if (blocked !== undefined) throw new UsageError(blocked);
    return runBoard(manifest, as, parsed.rest);
  }
  if (command === 'fake') {
    const parsed = leading(args);
    if (parsed.as !== undefined) throw new UsageError('fake does not take --as');
    if (parsed.rest[0] === 'slack') return fakeSlack(parsed.home, parsed.rest.slice(1));
    if (parsed.rest[0] === 'github' || parsed.rest[0] === 'jira') {
      const { values, positionals } = parseArgs({
        args: parsed.rest,
        allowPositionals: true,
        options: {
          home: { type: 'string' },
          repo: { type: 'string' },
          seed: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'string' },
          author: { type: 'string' },
          text: { type: 'string' },
          bot: { type: 'boolean' },
          threads: { type: 'string' },
          thread: { type: 'string' },
          inline: { type: 'boolean' },
          times: { type: 'string' },
          'carry-reviews': { type: 'boolean' },
        },
      });
      const body = fakeBody(positionals, values);
      return control(target(values.home ?? parsed.home), '/fake', body, FAKE_TIMEOUT_MS);
    }
    if (parsed.rest[0] === 'host') {
      const host = parseFakeHostArgs(parsed.rest);
      if (!host.ok) throw new UsageError(host.error);
      const { home, ...body } = host.value;
      return control(target(home ?? parsed.home), '/fake', body, FAKE_TIMEOUT_MS);
    }
    const fake = parseFakeArgs(parsed.rest);
    if (!fake.ok) throw new UsageError(fake.error);
    const { home, ...body } = fake.value;
    return control(target(home ?? parsed.home), '/fake', body, 120_000);
  }
  if (command === 'clock') {
    // Checked before any call, so a bad shift exits 2 without touching the stand.
    const { shiftMs, home } = parseClockArgs(args);
    return control(target(home), '/clock', { shiftMs }, 120_000);
  }
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      home: { type: 'string' },
      port: { type: 'string' },
      'web-port': { type: 'string' },
      foreground: { type: 'boolean' },
      detached: { type: 'boolean' },
      'live-home': { type: 'string' },
      json: { type: 'boolean' },
      stand: { type: 'boolean' },
      timeout: { type: 'string' },
      'watch-pid': { type: 'string' },
      scenario: { type: 'string' },
      'product-version': { type: 'string' },
    },
  });
  if (command !== 'up' && values.scenario !== undefined)
    throw new UsageError('--scenario goes only with up; seed takes the name itself');
  const productVersion = values['product-version'];
  if (command !== 'reset' && productVersion !== undefined)
    throw new UsageError('--product-version goes only with reset');
  switch (command) {
    case 'up': {
      const port = parsePort(values.port, '--port');
      const rawWebPort = values['web-port'];
      const webPort = rawWebPort === undefined ? undefined : parsePort(rawWebPort, '--web-port');
      const liveHome = values['live-home'];
      const scenario = values.scenario === undefined ? undefined : scenarioName(values.scenario);
      if (!values.foreground) {
        if (
          values.home !== undefined ||
          values.detached ||
          values['watch-pid'] !== undefined ||
          liveHome !== undefined
        )
          throw new UsageError(
            'up takes --home, --detached, --watch-pid and --live-home only with --foreground',
          );
        return up(port, webPort, scenario, argv);
      }
      if (liveHome !== undefined && !values.detached)
        throw new UsageError('--live-home goes only with --detached');
      if (liveHome === '') throw new UsageError('--live-home needs a path');
      const watch = values['watch-pid'];
      if (watch !== undefined && (!/^[1-9]\d*$/.test(watch) || values.detached))
        throw new UsageError('--watch-pid takes a process id and only goes with --foreground');
      return upForeground({
        ...(watch === undefined ? {} : { watchPid: Number(watch) }),
        port,
        ...(webPort === undefined ? {} : { webPort }),
        ...(liveHome === undefined ? {} : { liveHome }),
        ...(scenario === undefined ? {} : { scenario }),
        ...(values.home === undefined ? {} : { home: values.home }),
        detached: values.detached ?? false,
        argv,
      }).then(exitAfterFlush, (error: unknown): undefined => {
        exitAfterFlush(reportFailure(error));
      });
    }
    case 'down':
      return down(target(values.home));
    case 'status':
      return status(target(values.home), values.json ?? false);
    case 'logs': {
      const manifest = target(values.home);
      const file = join(manifest.home, 'logs', values.stand ? 'stand.log' : 'daemon.log');
      if (existsSync(file)) out(readFileSync(file, 'utf8'));
      return 0;
    }
    case 'wait': {
      const [condition, ...extra] = positionals;
      if (condition === undefined || extra.length > 0)
        throw new UsageError('wait needs one condition');
      const seconds = values.timeout === undefined ? WAIT_DEFAULT_S : Number(values.timeout);
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > WAIT_MAX_S)
        throw new UsageError(`--timeout is seconds from 0 to ${String(WAIT_MAX_S)}`);
      return control(
        target(values.home),
        '/wait',
        { condition, timeoutMs: seconds * 1_000 },
        seconds * 1_000 + 5_000,
      );
    }
    case 'poll': {
      if (positionals.length > 1) throw new UsageError('poll takes at most one source');
      const [source] = positionals;
      return control(target(values.home), '/poll', source === undefined ? {} : { source }, 120_000);
    }
    case 'reset':
      return control(
        target(values.home),
        '/reset',
        productVersion === undefined ? {} : { version: productVersion },
        120_000,
      );
    case 'seed': {
      const [name, ...extra] = positionals;
      if (extra.length > 0) throw new UsageError('seed takes one scenario');
      // Checked before any call, so an unknown name exits 2 without touching the stand.
      const scenario = scenarioName(name);
      return control(target(values.home), '/seed', { scenario }, 120_000);
    }
    case 'demo': {
      const [verb, ...extra] = positionals;
      // Checked before any call, so an unknown verb exits 2 without touching the stand.
      if (
        verb === undefined ||
        !(DEMO_VERBS as readonly string[]).includes(verb) ||
        extra.length > 0
      )
        throw new UsageError(`demo takes one of ${DEMO_VERBS.join(', ')}`);
      // The same credential guard as up, so a demo shell cannot carry real tokens past it.
      const refused = credentialRefusal(process.env, argv);
      if (refused !== undefined) throw new StandRefusedError(refused);
      return demo(target(values.home), verb);
    }
    case 'violations':
      if (positionals.length > 0) throw new UsageError('violations takes no arguments');
      return control(target(values.home), '/violations', {}, 5_000);
    default:
      throw new UsageError(`Unknown command ${command}`);
  }
}

/** Forces foreground shutdown after flushing, even when an expired stop leaves work pending. */
function exitAfterFlush(code: number): undefined {
  let pending = 2;
  const done = (): void => {
    pending -= 1;
    if (pending === 0) process.exit(code);
  };
  process.stdout.write('', done);
  process.stderr.write('', done);
}

function reportFailure(error: unknown): number {
  if (error instanceof StandRefusedError) {
    err(`stand refused (${error.reason}): ${error.message}\n`);
    return 3;
  }
  if (
    error instanceof UsageError ||
    (error instanceof TypeError &&
      'code' in error &&
      String(error.code).startsWith('ERR_PARSE_ARGS'))
  ) {
    err(`${error.message}\nRun pnpm stand help for the commands.\n`);
    return 2;
  }
  err(`stand: ${error instanceof Error ? error.message : String(error)}\n`);
  return 1;
}

if (import.meta.main) {
  // Let one-shot commands drain their output and avoid Node's forced shutdown path.
  const code = await main(process.argv.slice(2)).catch(reportFailure);
  if (code !== undefined) process.exitCode = code;
}
