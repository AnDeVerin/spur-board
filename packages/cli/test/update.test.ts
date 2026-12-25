import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.ts';
import { dataDirectory } from '../src/config.ts';
import {
  renderUserUnit,
  runCommand,
  servicePaths,
  type CommandResult,
  type ServicePaths,
} from '../src/service.ts';
import type { UpdatePorts, UpdateRunner } from '../src/update.ts';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ok = (stdout = ''): CommandResult => ({ exitCode: 0, stdout, stderr: '' });
const fail = (exitCode: number, stderr: string): CommandResult => ({
  exitCode,
  stdout: '',
  stderr,
});

interface Check {
  id: string;
  status: string;
  blocking: boolean;
  fix: string | null;
}
const pass = (id: string): Check => ({ id, status: 'pass', blocking: false, fix: null });
const blocking = (id: string): Check => ({ id, status: 'fail', blocking: true, fix: `fix ${id}` });
const staleFix =
  'Ask 1 session started before the last skill install to re-read the spur-board skill (SKILL.md and references/): s1.';
const baseChecks: Check[] = [
  pass('daemon.available'),
  { id: 'sessions.stale', status: 'warning', blocking: false, fix: staleFix },
];
const doctorResult = (checks: Check[]): CommandResult => ({
  exitCode: checks.some((check) => check.blocking) ? 1 : 0,
  stdout: JSON.stringify(checks),
  stderr: '',
});

interface Behaviour {
  show: () => CommandResult;
  environ: (pid: number) => string;
  /** The working directory of a process, as `/proc/<pid>/cwd` links to it. */
  cwd: (pid: number) => string;
  /** The `/proc/<pid>/status` text of a process. */
  status: (pid: number) => string;
  view: () => CommandResult;
  dryRun: () => CommandResult;
  /** `npm pack` of the target, by the run's number from 1. */
  pack: (run: number) => CommandResult;
  install: () => CommandResult;
  doctor: (run: number) => CommandResult;
  stop: () => CommandResult;
  flock: () => CommandResult;
  copy: (args: string[]) => CommandResult;
  /** `env` is the environment the updater gave the child. */
  serviceInstall: (run: number, env?: NodeJS.ProcessEnv) => CommandResult | Promise<CommandResult>;
  skills: (run: number) => CommandResult;
}

interface Entry {
  path: string;
  kind: 'file' | 'dir' | 'link';
  mode: number;
  content: string;
}

/** Every entry under a dir: kind, permission bits, and file bytes or link target. */
function tree(root: string): Entry[] {
  const entries: Entry[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const info = lstatSync(path);
      const entry = { path: relative(root, path), mode: info.mode & 0o777 };
      if (info.isSymbolicLink())
        entries.push({ ...entry, kind: 'link', content: readlinkSync(path) });
      else if (info.isDirectory()) {
        entries.push({ ...entry, kind: 'dir', content: '' });
        walk(path);
      } else entries.push({ ...entry, kind: 'file', content: readFileSync(path, 'base64') });
    }
  };
  walk(root);
  return entries;
}

function label(command: string, args: readonly string[]): string {
  if (command === 'npm') {
    if (args[0] === 'view') return 'npm view';
    if (args[0] === 'pack') return 'npm pack';
    return args.includes('--dry-run') ? 'npm dry-run' : 'npm install';
  }
  if (command === 'systemctl') {
    if (args.includes('stop')) return 'stop';
    return args.includes('show') ? 'show' : `systemctl ${args.join(' ')}`;
  }
  if (command === 'flock') return 'flock';
  if (args[1] === 'copy-database') return 'copy-database';
  if (args.includes('doctor')) return 'doctor';
  if (args.includes('service')) return 'service install';
  if (args.includes('skills')) return 'skills install';
  return `${command} ${args.join(' ')}`;
}

/** `systemctl --user show` output for a running unit, in the format of systemd 249. */
function showOutput(paths: ServicePaths, mainPid = '4242'): string {
  return [
    `MainPID=${mainPid}`,
    `ExecStart={ path=${paths.nodePath} ; argv[]=${paths.nodePath} ${paths.daemonEntry} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=${mainPid} ; code=(null) ; status=0/0 }`,
    '',
  ].join('\n');
}

/** A `/proc/<pid>/status` text for a process with real uid `uid` and effective uid `euid`. */
function statusText(uid: number, euid = uid): string {
  return `Name:\tnode\nUmask:\t0077\nState:\tS (sleeping)\nPid:\t4242\nUid:\t${String(uid)}\t${String(euid)}\t${String(euid)}\t${String(euid)}\nGid:\t100\t100\t100\t100\n`;
}

/** A `/proc/<pid>/environ` text: NUL-separated entries. */
function environText(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([name, value]) => `${name}=${value}\0`)
    .join('');
}

async function stand() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'board-update-')));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const home = join(root, 'home');
  const prefix = join(root, 'prefix');
  const packageRoot = join(prefix, 'lib', 'node_modules', 'spur-board');
  const boardHome = join(root, 'board');
  mkdirSync(home);
  mkdirSync(boardHome);
  mkdirSync(join(packageRoot, 'dist', 'migrations'), { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), '{"name":"spur-board","version":"1.0.0"}\n');
  writeFileSync(join(packageRoot, 'dist', 'bin.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });
  writeFileSync(join(packageRoot, 'dist', 'daemon.mjs'), 'export {};\n');
  writeFileSync(join(packageRoot, 'dist', 'migrations', '0001_init.sql'), 'SELECT 1;\n');
  writeFileSync(join(packageRoot, 'dist', 'migrations', '0002_more.sql'), 'SELECT 2;\n');
  symlinkSync('bin.mjs', join(packageRoot, 'dist', 'board'));

  const daemon = {
    ready: true,
    instance: randomUUID(),
    health: 'done' as 'done' | 'pending' | 'missing',
  };
  const server = createServer((request, response) => {
    const headers = { 'content-type': 'application/json', 'x-board-instance': daemon.instance };
    if (request.url === '/v1/health' && daemon.health === 'missing') {
      response.writeHead(404, headers).end('{}');
    } else if (!daemon.ready) {
      response.writeHead(503, headers).end('{}');
    } else if (request.url === '/v1/health') {
      response
        .writeHead(200, headers)
        .end(JSON.stringify({ firstPollDone: daemon.health === 'done' }));
    } else response.writeHead(200, headers).end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  );
  const port = (server.address() as AddressInfo).port;
  const env: NodeJS.ProcessEnv = {
    BOARD_HOME: boardHome,
    BOARD_DAEMON_URL: `http://127.0.0.1:${String(port)}`,
    PATH: '/usr/bin',
  };
  const unitPaths = servicePaths({
    env,
    home,
    nodePath: process.execPath,
    daemonEntry: join(packageRoot, 'dist', 'daemon.mjs'),
  });
  mkdirSync(dirname(unitPaths.unitFile), { recursive: true });
  writeFileSync(unitPaths.unitFile, renderUserUnit(unitPaths));

  const updateDir = join(boardHome, 'update');
  const stateFile = join(updateDir, 'state.json');
  const dbFile = join(boardHome, 'board.sqlite');
  writeFileSync(dbFile, 'row before update\n');
  const backup = join(updateDir, 'db', 'board-1.0.0.sqlite');
  /** The recovery copy a rollback of the 1.1.0 update started at the stand clock keeps. */
  const recovery = join(updateDir, 'db', 'board-1.1.0.20261109T100000000Z.recovery.sqlite');
  const bin = join(packageRoot, 'dist', 'bin.mjs');
  /** The from-version binary in the snapshot, which runs before the package is restored. */
  const snapshotBin = join(updateDir, 'package-1.0.0', 'dist', 'bin.mjs');
  const events: string[] = [];
  const calls: {
    label: string;
    args: string[];
    env: NodeJS.ProcessEnv | undefined;
    lockFd: number | undefined;
    timeoutMs: number | undefined;
  }[] = [];
  const counts = { doctor: 0, pack: 0, service: 0, skills: 0 };
  const backupDirs: { exists: boolean; directory: boolean; mode: number; state: string }[] = [];
  const clock = { t: Date.parse('2026-11-09T10:00:00.000Z') };
  const environPids: number[] = [];
  const cwdPids: number[] = [];

  const behaviour: Behaviour = {
    show: () => ok(showOutput(unitPaths)),
    environ: () => environText({ BOARD_HOME: boardHome, HOME: home, PATH: '/usr/bin' }),
    cwd: () => home,
    status: () => statusText(process.getuid?.() ?? 0),
    view: () => ok('"1.1.0"\n'),
    dryRun: () => ok(),
    pack: () => ok('spur-board-1.1.0.tgz\n'),
    install: () => {
      writeFileSync(join(packageRoot, 'package.json'), '{"name":"spur-board","version":"1.1.0"}\n');
      return ok();
    },
    doctor: () => doctorResult(baseChecks),
    stop: () => {
      daemon.ready = false;
      return ok();
    },
    flock: () => ok(),
    copy: (args) => {
      const target = args[3] ?? '';
      if (dirname(target) === dirname(backup)) {
        const exists = existsSync(dirname(target));
        backupDirs.push({
          exists,
          directory: exists && statSync(dirname(target)).isDirectory(),
          mode: exists ? statSync(dirname(target)).mode & 0o777 : 0,
          state: existsSync(stateFile)
            ? (JSON.parse(readFileSync(stateFile, 'utf8')) as { status: string }).status
            : 'none',
        });
      }
      if (!existsSync(dirname(target))) return fail(1, `no directory for ${target}\n`);
      const source = args[2] ?? '';
      writeFileSync(target, existsSync(source) ? readFileSync(source) : `copy of ${source}\n`);
      return ok();
    },
    serviceInstall: () => {
      daemon.instance = randomUUID();
      daemon.ready = true;
      return ok('{"unitFile":"unit","changed":false}\n');
    },
    skills: () => ok('[]\n'),
  };

  const respond = (
    name: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv | undefined,
  ): CommandResult | Promise<CommandResult> => {
    switch (name) {
      case 'show':
        return behaviour.show();
      case 'npm view':
        return behaviour.view();
      case 'npm dry-run':
        return behaviour.dryRun();
      case 'npm pack':
        return behaviour.pack((counts.pack += 1));
      case 'npm install':
        return behaviour.install();
      case 'stop':
        return behaviour.stop();
      case 'flock':
        return behaviour.flock();
      case 'copy-database':
        return behaviour.copy([...args]);
      case 'doctor':
        return behaviour.doctor((counts.doctor += 1));
      case 'service install':
        return behaviour.serviceInstall((counts.service += 1), env);
      case 'skills install':
        return behaviour.skills((counts.skills += 1));
      default:
        return fail(127, `unexpected ${name}`);
    }
  };
  /** Awaited before each runner call answers, so a test can act while a run is in flight. */
  const hooks: { beforeCall?: (name: string) => Promise<void> } = {};
  const runner: UpdateRunner = async (command, args, options) => {
    // The update lock is real, so runs in one process exclude each other as in two.
    if (command === 'flock' && args.at(-1) === '3') return runCommand(command, args, options);
    const name = label(command, args);
    calls.push({
      label: name,
      args: [...args],
      env: options?.env,
      lockFd: options?.lockFd,
      timeoutMs: options?.timeoutMs,
    });
    events.push(name);
    await hooks.beforeCall?.(name);
    return respond(name, args, options?.env);
  };

  const ports: Partial<UpdatePorts> = {
    runner,
    packageRoot,
    stdinIsTTY: false,
    confirm: () => Promise.resolve(false),
    readyTimeoutMs: 5_000,
    firstPollTimeoutMs: 4_000,
    lockWaitMs: 2_000,
    doctorRecheckMs: 6_000,
    readEnviron: (pid) => {
      environPids.push(pid);
      return behaviour.environ(pid);
    },
    readCwd: (pid) => {
      cwdPids.push(pid);
      return behaviour.cwd(pid);
    },
    readStatus: (pid) => behaviour.status(pid),
    now: () => clock.t,
    sleep: async (ms) => {
      events.push(`sleep ${String(ms)}`);
      clock.t += ms;
      await new Promise((resolve) => setImmediate(resolve));
    },
  };

  /** The HOME this shell passes to the CLI; a test may make it relative. */
  const shell = { home };
  const run = async (args: string[], isTTY = false) => {
    const output = { stdout: '', stderr: '' };
    const exit = await runCli(args, {
      env,
      home: shell.home,
      update: ports,
      io: {
        isTTY,
        stdout: (text) => {
          output.stdout += text;
        },
        stderr: (text) => {
          output.stderr += text;
        },
      },
    });
    return { exit, ...output };
  };

  const state = () =>
    JSON.parse(readFileSync(stateFile, 'utf8')) as {
      status: string;
      dbBackup: string | null;
      startedAt: string;
      reason: string | null;
    };

  return {
    root,
    home,
    prefix,
    packageRoot,
    env,
    unitPaths,
    updateDir,
    stateFile,
    dbFile,
    backup,
    recovery,
    bin,
    snapshotBin,
    daemon,
    behaviour,
    calls,
    events,
    counts,
    clock,
    backupDirs,
    environPids,
    cwdPids,
    hooks,
    ports,
    shell,
    run,
    state,
    labels: () => calls.map((call) => call.label),
  };
}

type Stand = Awaited<ReturnType<typeof stand>>;

/** The children that run the package's own `bin.mjs`, in the order of an update. */
const PACKAGE_CHILDREN = ['doctor', 'copy-database', 'service install', 'skills install', 'doctor'];

/** HOME and BOARD_HOME each package child got in its env. */
function packageChildEnvs(s: Stand) {
  return s.calls
    .filter((call) => PACKAGE_CHILDREN.includes(call.label))
    .map((call) => ({
      label: call.label,
      HOME: call.env?.['HOME'],
      BOARD_HOME: call.env?.['BOARD_HOME'],
    }));
}

/**
 * Runs `board update` with the real update lock and canned answers, given the paths of cli.ts
 * and service.ts and a JSON setup. Its npm install is a real child that records its PID in the
 * marker file and then waits to be killed.
 */
const KILLED_UPDATE = `
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
const [cliPath, servicePath, raw] = process.argv.slice(1);
const { runCli } = await import(cliPath);
const { runCommand } = await import(servicePath);
const setup = JSON.parse(raw);
const server = createServer((request, response) => {
  response.writeHead(200, { 'x-board-instance': 'killed-update' }).end('{}');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const env = { ...setup.env, BOARD_DAEMON_URL: 'http://127.0.0.1:' + server.address().port };
const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' });
// The PID goes to a sibling file renamed into place, so a reader sees all of it or no marker.
const hold = 'const fs = require("node:fs"); fs.writeFileSync(' +
  JSON.stringify(setup.marker + '.tmp') + ', String(process.pid)); fs.renameSync(' +
  JSON.stringify(setup.marker + '.tmp') + ', ' + JSON.stringify(setup.marker) +
  '); setInterval(() => {}, 1000);';
const runner = async (command, args, options) => {
  if (command === 'flock') return runCommand(command, args, options);
  if (command === 'systemctl') return ok(args.includes('show') ? setup.show : '');
  if (command === 'npm') {
    if (args[0] === 'view') return ok('"1.1.0"');
    if (args.includes('--dry-run') || args[0] === 'pack') return ok();
    return runCommand(process.execPath, ['-e', hold], options);
  }
  if (args[1] === 'copy-database') {
    writeFileSync(args[3], 'copy');
    return ok();
  }
  return ok(args.includes('doctor') ? '[]' : '{}');
};
await runCli(['--json', 'update'], {
  env,
  home: setup.home,
  update: {
    runner,
    packageRoot: setup.packageRoot,
    readEnviron: () => setup.environ,
    readCwd: () => setup.home,
    readStatus: () => setup.status,
  },
  io: { isTTY: false, stdout: () => {}, stderr: (text) => process.stderr.write(text) },
});
`;

/** npm's stderr when the registry lists a version but its CDN does not serve the tarball yet. */
const TARBALL_404 = [
  'npm error code E404',
  'npm error 404 Not Found - GET https://registry.npmjs.org/spur-board/-/spur-board-1.1.0.tgz',
  '',
].join('\n');

function errorOf(stderr: string): { code: string; hint: string } {
  const line = stderr
    .split('\n')
    .reverse()
    .find((text) => text.startsWith('{'));
  return (JSON.parse(line ?? '{}') as { error: { code: string; hint: string } }).error;
}

function addMigration(s: Stand) {
  writeFileSync(join(s.packageRoot, 'dist', 'migrations', '0003_new.sql'), 'SELECT 3;\n');
}

/** The migration files this release ships, as `pnpm package:build` copies them. */
const REAL_MIGRATIONS = fileURLToPath(new URL('../../core/src/store/migrations/', import.meta.url));
/** Added so a rollback across the release that adds session `stopReason` restores the backup. */
const STOP_REASON_MARKER = '0038_session_stop_reason.sql';

/** Fills the package's `dist/migrations` with the real files, `except` left out. */
function realMigrations(s: Stand, except?: string) {
  const dir = join(s.packageRoot, 'dist', 'migrations');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  for (const name of readdirSync(REAL_MIGRATIONS).filter((file) => file.endsWith('.sql'))) {
    if (name !== except) {
      writeFileSync(join(dir, name), readFileSync(join(REAL_MIGRATIONS, name)));
    }
  }
}

/**
 * A stand on the release before the marker that updates to this one: the installed package
 * has every real migration but the marker, and the install brings this release's files.
 */
async function acrossStopReasonMarker() {
  const s = await stand();
  realMigrations(s, STOP_REASON_MARKER);
  const install = s.behaviour.install;
  s.behaviour.install = () => {
    realMigrations(s);
    return install();
  };
  return s;
}

/**
 * Makes the stand's `service install` child number `run` the real `runCli` in-process, with the
 * env the updater gave it and its own systemctl runner; returns every call that runner saw.
 * `olderUpdater` drops `BOARD_UPDATER_CHILD`, the updater's own version, as an updater older
 * than 1.34.0 never sets it.
 */
function realServiceInstall(s: Stand, run: number, olderUpdater = false): string[][] {
  const childCalls: string[][] = [];
  const service = s.behaviour.serviceInstall;
  s.behaviour.serviceInstall = async (count, given) => {
    if (count !== run) return service(count, given);
    const env = { ...given };
    if (olderUpdater) delete env['BOARD_UPDATER_CHILD'];
    const output = { stdout: '', stderr: '' };
    const exitCode = await runCli(['--json', 'service', 'install'], {
      env,
      io: {
        isTTY: false,
        stdout: (text) => {
          output.stdout += text;
        },
        stderr: (text) => {
          output.stderr += text;
        },
      },
      setup: {
        home: env['HOME'] ?? '',
        packageRoot: s.packageRoot,
        nodePath: process.execPath,
        daemonEntry: join(s.packageRoot, 'dist', 'daemon.mjs'),
        runner: (command, args) => {
          childCalls.push([command, ...args]);
          return Promise.resolve(ok());
        },
        bind: () => Promise.resolve(null),
      },
    });
    if (exitCode === 0) {
      s.daemon.instance = randomUUID();
      s.daemon.ready = true;
    }
    return { exitCode, ...output };
  };
  return childCalls;
}

describe('board update', () => {
  it('U0: update and rollback refuse a plain-http non-loopback BOARD_DAEMON_URL before the lock', async () => {
    const s = await stand();
    s.env['BOARD_DAEMON_URL'] = 'http://192.0.2.1:4777';
    for (const args of [
      ['--json', 'update'],
      ['--json', 'rollback', '--yes'],
    ]) {
      const result = await s.run(args);
      expect(result.exit, result.stderr).toBe(4);
      expect(errorOf(result.stderr).code).toBe('config');
      expect(errorOf(result.stderr).hint).toContain('loopback');
      expect(result.stderr).not.toContain('192.0.2.1');
    }
    expect(s.labels()).toEqual([]);
    expect(existsSync(s.updateDir)).toBe(false);
  });

  it('U1: runs preflight, snapshot, stop, lock wait, backup, install and checks, in order', async () => {
    const s = await stand();
    const original = tree(s.packageRoot);
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(0);
    expect(s.labels()).toEqual([
      'show',
      'npm view',
      'npm dry-run',
      'npm pack',
      'doctor',
      'stop',
      'flock',
      'copy-database',
      'npm install',
      'service install',
      'skills install',
      'doctor',
    ]);
    const pack = s.calls.find((call) => call.label === 'npm pack');
    const packDir = pack?.args[3] ?? '';
    expect(pack?.args).toEqual(['pack', 'spur-board@1.1.0', '--pack-destination', packDir]);
    expect(packDir).toContain('board-update-pack-');
    expect(existsSync(packDir)).toBe(false);
    expect(pack?.env?.['PATH']).toBe(`${dirname(process.execPath)}:/usr/bin`);
    expect(pack?.lockFd).toBeUndefined();
    expect(pack?.timeoutMs).toBe(600_000);
    expect(result.stderr).toContain('update: tarball check\n');
    expect(s.calls[0]?.args).toEqual([
      '--user',
      'show',
      'spur-board.service',
      '--property=MainPID,ExecStart',
    ]);
    expect(s.environPids).toEqual([4242]);
    expect(s.cwdPids).toEqual([4242]);
    expect(s.calls.find((call) => call.label === 'copy-database')?.args).toEqual([
      s.bin,
      'copy-database',
      s.dbFile,
      s.backup,
    ]);
    expect(s.backupDirs).toEqual([{ exists: true, directory: true, mode: 0o700, state: 'none' }]);
    const install = s.calls.find((call) => call.label === 'npm install');
    expect(install?.args).toEqual([
      'install',
      '-g',
      '--engine-strict',
      '--prefix',
      s.prefix,
      '--no-audit',
      '--no-fund',
      'spur-board@1.1.0',
    ]);
    expect(install?.env?.['PATH']).toBe(`${dirname(process.execPath)}:/usr/bin`);
    expect(s.calls.find((call) => call.label === 'doctor')?.args).toEqual([
      s.bin,
      '--json',
      'doctor',
    ]);
    expect(s.state()).toMatchObject({ status: 'succeeded', dbBackup: s.backup });
    expect(tree(join(s.updateDir, 'package-1.0.0'))).toEqual(original);
    expect(JSON.parse(result.stdout)).toEqual({
      from: '1.0.0',
      to: '1.1.0',
      changed: true,
      unitChanged: false,
      database: { backup: s.backup, schemaChanged: false },
      firstPoll: 'done',
      operator: [
        'Restart agent sessions that run `board mcp` so the MCP server loads the new catalog.',
        staleFix,
      ],
    });
    expect(result.stderr).toContain('update: stop\n');
  });

  it('U1b: accepts a doctor exit 1 with a check that blocks before and after', async () => {
    const s = await stand();
    s.behaviour.doctor = () => doctorResult([...baseChecks, blocking('github.credentials')]);
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(0);
    expect(s.counts.doctor).toBe(2);
    expect(s.state().status).toBe('succeeded');
    expect(s.labels().filter((name) => name === 'stop')).toHaveLength(1);
  });

  it('U1h: gives only the board mcp line when no Spur session is stale', async () => {
    const s = await stand();
    s.behaviour.doctor = () => doctorResult([pass('daemon.available'), pass('sessions.stale')]);
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(0);
    expect((JSON.parse(result.stdout) as { operator: string[] }).operator).toEqual([
      'Restart agent sessions that run `board mcp` so the MCP server loads the new catalog.',
    ]);
  });

  it('U1c: accepts a daemon environment with other entries and values holding =', async () => {
    const s = await stand();
    s.behaviour.environ = () =>
      environText({
        OTHER: 'a=b',
        NODE_EXTRA_CA_CERTS: '/certificates/private-root.pem',
        HOME: '/elsewhere',
        BOARD_HOME: s.env['BOARD_HOME'] ?? '',
        XDG_DATA_HOME: '/data',
      });
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(0);
  });

  it("U1d: resolves a relative daemon BOARD_HOME against the daemon's working directory", async () => {
    const s = await stand();
    const boardHome = s.env['BOARD_HOME'] ?? '';
    s.behaviour.environ = () => environText({ BOARD_HOME: basename(boardHome), HOME: s.home });
    s.behaviour.cwd = () => dirname(boardHome);
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(0);
  });

  it('U1e: ignores relative XDG directories in the daemon environment, as the daemon does', async () => {
    const s = await stand();
    delete s.env['BOARD_HOME'];
    const paths = servicePaths({ ...s.unitPaths, env: s.env, home: s.home });
    writeFileSync(s.unitPaths.unitFile, renderUserUnit({ ...s.unitPaths, ...paths }));
    s.behaviour.environ = () =>
      environText({ HOME: s.home, XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'data' });
    s.behaviour.cwd = () => '/srv';
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(0);
  });

  it('U1f: a relative shell HOME gives absolute data paths to every step', async () => {
    const s = await stand();
    delete s.env['BOARD_HOME'];
    const paths = servicePaths({ ...s.unitPaths, env: s.env, home: s.home });
    writeFileSync(s.unitPaths.unitFile, renderUserUnit({ ...s.unitPaths, ...paths }));
    s.behaviour.environ = () => environText({ HOME: s.home });
    const dataDir = join(s.home, '.local', 'share', 'spur-board');
    s.shell.home = relative(process.cwd(), s.home);
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(0);
    const backup = join(dataDir, 'update', 'db', 'board-1.0.0.sqlite');
    expect(s.calls.find((call) => call.label === 'copy-database')?.args.slice(1)).toEqual([
      'copy-database',
      join(dataDir, 'board.sqlite'),
      backup,
    ]);
    expect(s.calls.find((call) => call.label === 'flock')?.args).toContain(
      join(dataDir, 'board.lock'),
    );
    const state = JSON.parse(readFileSync(join(dataDir, 'update', 'state.json'), 'utf8')) as {
      dbFile: string;
      dbBackup: string;
      snapshot: string;
    };
    expect(state.dbFile).toBe(join(dataDir, 'board.sqlite'));
    expect(state.dbBackup).toBe(backup);
    expect(state.snapshot).toBe(join(dataDir, 'update', 'package-1.0.0'));
    expect(packageChildEnvs(s)).toEqual(
      PACKAGE_CHILDREN.map((label) => ({ label, HOME: s.home, BOARD_HOME: undefined })),
    );
  });

  it('U1g: a relative shell BOARD_HOME gives package children an absolute one', async () => {
    const s = await stand();
    const boardHome = s.env['BOARD_HOME'] ?? '';
    s.env['BOARD_HOME'] = relative(process.cwd(), boardHome);
    s.shell.home = relative(process.cwd(), s.home);
    expect((await s.run(['--json', 'update'])).exit).toBe(0);
    addMigration(s);
    const result = await s.run(['--json', 'rollback', '--yes']);

    expect(result.exit, result.stderr).toBe(0);
    expect(
      s.calls.filter((call) => call.label === 'copy-database').map((call) => call.args[3]),
    ).toEqual([s.backup, s.recovery, s.dbFile]);
    const envs = packageChildEnvs(s);
    expect(new Set(envs.map((entry) => entry.label))).toEqual(new Set(PACKAGE_CHILDREN));
    expect(envs.filter((entry) => entry.HOME !== s.home || entry.BOARD_HOME !== boardHome)).toEqual(
      [],
    );
  });

  it('U2: prints changed false and runs only npm view when the target is installed', async () => {
    const s = await stand();
    s.behaviour.view = () => ok('"1.0.0"\n');
    const result = await s.run(['--json', 'update']);

    expect(result.exit).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ from: '1.0.0', to: '1.0.0', changed: false });
    expect(s.labels()).toEqual(['show', 'npm view']);
  });

  const refusals: [string, number, (s: Stand) => void, string?][] = [
    [
      'a non-global layout',
      4,
      (s) => {
        const other = join(s.root, 'checkout', 'cli');
        mkdirSync(other, { recursive: true });
        s.ports.packageRoot = other;
      },
      'not a global npm install',
    ],
    [
      'a missing unit',
      4,
      (s) => {
        rmSync(s.unitPaths.unitFile);
      },
      '`board service install`',
    ],
    [
      'a unit with another Node',
      4,
      (s) => {
        writeFileSync(
          s.unitPaths.unitFile,
          renderUserUnit({ ...s.unitPaths, nodePath: '/opt/other/node' }),
        );
      },
      'ExecStart="/opt/other/node"',
    ],
    [
      'a unit BOARD_HOME the shell does not have',
      4,
      (s) => {
        writeFileSync(
          s.unitPaths.unitFile,
          renderUserUnit({ ...s.unitPaths, environment: ['BOARD_HOME=/other'] }),
        );
        delete s.env['BOARD_HOME'];
      },
      'Environment="BOARD_HOME=/other"',
    ],
    [
      'a running service whose drop-in sets another BOARD_HOME',
      4,
      (s) => {
        s.behaviour.environ = () => environText({ BOARD_HOME: '/other', HOME: s.home });
      },
      'service (PID 4242) uses the data directory /other but this shell gives',
    ],
    [
      'a running service whose UnsetEnvironment removes BOARD_HOME',
      4,
      (s) => {
        s.behaviour.environ = () => environText({ HOME: s.home });
      },
      '/home/.local/share/spur-board but this shell gives',
    ],
    [
      'a running service whose HOME differs without BOARD_HOME',
      4,
      (s) => {
        delete s.env['BOARD_HOME'];
        const paths = servicePaths({ ...s.unitPaths, env: s.env, home: s.home });
        writeFileSync(s.unitPaths.unitFile, renderUserUnit({ ...s.unitPaths, ...paths }));
        s.behaviour.environ = () => environText({ HOME: '/elsewhere' });
      },
      'uses the data directory /elsewhere/.local/share/spur-board but this shell gives',
    ],
    [
      'a running service without HOME, whose passwd home differs from this shell',
      4,
      (s) => {
        delete s.env['BOARD_HOME'];
        const paths = servicePaths({ ...s.unitPaths, env: s.env, home: s.home });
        writeFileSync(s.unitPaths.unitFile, renderUserUnit({ ...s.unitPaths, ...paths }));
        s.behaviour.environ = () => environText({ PATH: '/usr/bin' });
      },
      `uses the data directory ${join(userInfo().homedir, '.local', 'share', 'spur-board')} but this shell gives`,
    ],
    [
      'a running service with a relative BOARD_HOME in another working directory',
      4,
      (s) => {
        s.behaviour.environ = () => environText({ BOARD_HOME: 'board', HOME: s.home });
        s.behaviour.cwd = () => '/srv';
      },
      'uses the data directory /srv/board but this shell gives',
    ],
    [
      'a main process whose working directory cannot be read',
      4,
      (s) => {
        s.behaviour.cwd = () => {
          throw new Error('EACCES: permission denied');
        };
      },
      'Cannot read the working directory of the service',
    ],
    [
      "a main process of another user, as from root's user manager with User=",
      4,
      (s) => {
        s.behaviour.status = () => statusText((process.getuid?.() ?? 0) + 1);
      },
      `runs as uid ${String((process.getuid?.() ?? 0) + 1)} with effective uid ${String((process.getuid?.() ?? 0) + 1)} but this shell runs as uid ${String(process.getuid?.() ?? 0)}`,
    ],
    [
      'a main process of this real uid that runs as another effective uid',
      4,
      (s) => {
        s.behaviour.status = () =>
          statusText(process.getuid?.() ?? 0, (process.geteuid?.() ?? 0) + 1);
      },
      `effective uid ${String((process.geteuid?.() ?? 0) + 1)} but this shell runs as uid ${String(process.getuid?.() ?? 0)} with effective uid ${String(process.geteuid?.() ?? 0)}`,
    ],
    [
      'a main process whose status cannot be read',
      4,
      (s) => {
        s.behaviour.status = () => {
          throw new Error('EACCES: permission denied');
        };
      },
      'Cannot read the status of the service',
    ],
    [
      'a main process status with no Uid line',
      4,
      (s) => {
        s.behaviour.status = () => 'Name:\tnode\n';
      },
      'Cannot read the status of the service',
    ],
    [
      'a running service whose drop-in starts another Node',
      4,
      (s) => {
        s.behaviour.show = () => ok(showOutput({ ...s.unitPaths, nodePath: '/opt/other/node' }));
      },
      'ExecStart /opt/other/node',
    ],
    [
      'a service with no main process',
      4,
      (s) => {
        s.behaviour.show = () => ok(showOutput(s.unitPaths, '0'));
      },
      'no main process (MainPID=0)',
    ],
    [
      'a main process whose environment cannot be read',
      4,
      (s) => {
        s.behaviour.environ = () => {
          throw new Error('EACCES: permission denied');
        };
      },
      'Cannot read the environment of the service',
    ],
    [
      'a failed systemctl show',
      4,
      (s) => {
        s.behaviour.show = () => fail(1, 'Failed to connect to bus\n');
      },
      'Failed to connect to bus',
    ],
    [
      'a daemon that is not ready',
      4,
      (s) => {
        s.daemon.ready = false;
      },
      'HTTP 503',
    ],
    [
      'an empty npm view',
      2,
      (s) => {
        s.behaviour.view = () => ok('');
      },
      'no published version',
    ],
    [
      'an older target',
      2,
      (s) => {
        s.behaviour.view = () => ok('"0.9.0"');
      },
      '`board rollback`',
    ],
    [
      'an EBADENGINE dry run',
      4,
      (s) => {
        s.behaviour.dryRun = () => fail(1, 'npm error code EBADENGINE\n');
      },
      'EBADENGINE',
    ],
    [
      'a tarball that fails its integrity check',
      4,
      (s) => {
        s.behaviour.pack = () => fail(1, 'npm error code EINTEGRITY\nnpm error sha512 mismatch\n');
      },
      'EINTEGRITY',
    ],
    [
      'a tarball still 404 after the wait',
      4,
      (s) => {
        s.behaviour.pack = () => fail(1, TARBALL_404);
      },
      'within 10 min',
    ],
    [
      'a pre-update doctor exit 2',
      4,
      (s) => {
        s.behaviour.doctor = () => fail(2, 'doctor crashed\n');
      },
      'doctor crashed',
    ],
  ];

  it.each(refusals)('U3: refuses %s before any change', async (_name, exit, arrange, hint) => {
    const s = await stand();
    arrange(s);
    const result = await s.run(['--json', 'update']);

    expect(result.exit).toBe(exit);
    expect(errorOf(result.stderr).hint).toContain(hint);
    // The update dir of the env the arrangement left, which may have no BOARD_HOME.
    const updateDir = join(dataDirectory(s.env, s.home), 'update');
    expect(existsSync(join(updateDir, 'state.json'))).toBe(false);
    expect(readdirSync(updateDir)).toEqual(['update.lock']);
    expect(s.labels()).not.toContain('stop');
    expect(s.labels()).not.toContain('npm install');
  });

  it('U3: refuses while an earlier update is in progress, leaving its state', async () => {
    const s = await stand();
    mkdirSync(s.updateDir, { recursive: true });
    const earlier = {
      schema: 1,
      status: 'in-progress',
      from: '0.9.0',
      to: '1.0.0',
      startedAt: '2026-11-01T00:00:00.000Z',
      finishedAt: null,
      prefix: s.prefix,
      packageRoot: s.packageRoot,
      snapshot: join(s.updateDir, 'package-0.9.0'),
      dbFile: s.dbFile,
      dbBackup: null,
      reason: null,
    };
    writeFileSync(s.stateFile, JSON.stringify(earlier));
    const result = await s.run(['--json', 'update']);

    expect(result.exit).toBe(4);
    expect(errorOf(result.stderr).hint).toContain('`board rollback --yes`');
    expect(JSON.parse(readFileSync(s.stateFile, 'utf8'))).toEqual(earlier);
    expect(readdirSync(s.updateDir).sort()).toEqual(['state.json', 'update.lock']);
    expect(s.labels()).toEqual([]);
  });

  it('U3b: a failed snapshot writes no state and stops nothing', async () => {
    const s = await stand();
    writeFileSync(join(s.packageRoot, 'dist', 'unreadable.mjs'), '', { mode: 0o000 });
    const result = await s.run(['--json', 'update']);

    expect(result.exit).toBe(4);
    expect(errorOf(result.stderr)).toMatchObject({ code: 'config' });
    expect(errorOf(result.stderr).hint).toContain('Could not snapshot the package');
    expect(existsSync(s.stateFile)).toBe(false);
    expect(readdirSync(s.updateDir)).toEqual(['update.lock']);
    expect(s.labels()).not.toContain('stop');
  });

  const triggers: [string, string, boolean, (s: Stand) => void][] = [
    [
      '(a) npm install fails',
      'npm install',
      false,
      (s) => {
        s.behaviour.install = () => fail(1, 'npm error network\n');
      },
    ],
    [
      "(a') npm install removes the package dir, then fails",
      'npm install',
      true,
      (s) => {
        s.behaviour.install = () => {
          rmSync(s.packageRoot, { recursive: true });
          return fail(1, 'npm error EACCES\n');
        };
      },
    ],
    [
      '(b) the new schema fails to start',
      'service install',
      true,
      (s) => {
        const install = s.behaviour.install;
        s.behaviour.install = () => {
          addMigration(s);
          return install();
        };
        const service = s.behaviour.serviceInstall;
        s.behaviour.serviceInstall = (run) =>
          run === 1
            ? fail(
                4,
                '{"error":{"code":"service_start_failed","hint":"Unit file is enabled; the service is failed."}}\n',
              )
            : service(run);
      },
    ],
    [
      "(b') the install removes the migrations",
      'service install',
      true,
      (s) => {
        const install = s.behaviour.install;
        s.behaviour.install = () => {
          rmSync(join(s.packageRoot, 'dist', 'migrations'), { recursive: true });
          return install();
        };
        const service = s.behaviour.serviceInstall;
        s.behaviour.serviceInstall = (run) => (run === 1 ? fail(4, 'start failed') : service(run));
      },
    ],
    [
      '(c) the instance does not change',
      'readiness',
      false,
      (s) => {
        const service = s.behaviour.serviceInstall;
        s.behaviour.serviceInstall = (run) => {
          if (run !== 1) return service(run);
          s.daemon.ready = true;
          return ok('{"changed":false}');
        };
      },
    ],
    [
      '(d) skills install fails',
      'skills install',
      false,
      (s) => {
        s.behaviour.skills = (run) => (run === 1 ? fail(4, 'skills failed') : ok('[]'));
      },
    ],
    [
      '(e) the doctor child crashes',
      'doctor',
      false,
      (s) => {
        s.behaviour.doctor = (run) => (run === 2 ? fail(2, 'crash') : doctorResult(baseChecks));
      },
    ],
    [
      '(f) a check blocks in both doctor runs',
      'newly blocking checks: x',
      false,
      (s) => {
        s.behaviour.doctor = (run) =>
          doctorResult(run === 1 ? baseChecks : [...baseChecks, blocking('x')]);
      },
    ],
  ];

  it.each(triggers)('U4: rolls back when %s', async (name, step, restored, arrange) => {
    const s = await stand();
    const original = tree(s.packageRoot);
    arrange(s);
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(4);
    const error = errorOf(result.stderr);
    expect(error.code).toBe('update_rolled_back');
    expect(error.hint).toContain(step);
    expect(error.hint).toContain(restored ? 'restored from the backup' : 'database was kept');
    expect(s.state().status).toBe('rolled-back');
    expect(tree(s.packageRoot)).toEqual(original);
    const labels = s.labels();
    const afterRollbackLock = labels.slice(labels.lastIndexOf('flock') + 1);
    expect(labels.lastIndexOf('flock')).toBeGreaterThan(labels.indexOf('npm install'));
    expect(afterRollbackLock).toEqual(
      restored
        ? ['copy-database', 'copy-database', 'service install', 'skills install']
        : ['service install', 'skills install'],
    );
    if (restored) {
      // Without the installed package, the from-version binary in the snapshot makes the copy.
      const recoveryBin = name.startsWith("(a')") ? s.snapshotBin : s.bin;
      expect(s.calls.at(-4)?.args).toEqual([recoveryBin, 'copy-database', s.dbFile, s.recovery]);
      expect(s.calls.at(-3)?.args).toEqual([s.bin, 'copy-database', s.backup, s.dbFile]);
      expect(error.hint).toContain(
        `The database as it was before the rollback is in ${s.recovery}: any changes made after the update are in it, not in the restored database. The Board does not merge it back.`,
      );
    } else {
      expect(error.hint).not.toContain('.recovery.sqlite');
      expect(readdirSync(dirname(s.backup))).toEqual(['board-1.0.0.sqlite']);
    }
    expect(readdirSync(dirname(s.packageRoot))).toEqual(['spur-board']);
  });

  it('U4: a failed update across the session stopReason marker migration restores the database', async () => {
    const s = await acrossStopReasonMarker();
    const original = tree(s.packageRoot);
    const service = s.behaviour.serviceInstall;
    s.behaviour.serviceInstall = (run) => (run === 1 ? fail(4, 'start failed') : service(run));
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(4);
    expect(errorOf(result.stderr).hint).toContain('restored from the backup');
    expect(s.calls.at(-3)?.args).toEqual([s.bin, 'copy-database', s.backup, s.dbFile]);
    expect(tree(s.packageRoot)).toEqual(original);
  });

  it('U4: refuses an update from a release older than 1.34.0 at the new service install', async () => {
    const s = await stand();
    const original = tree(s.packageRoot);
    s.behaviour.view = () => ok('"1.35.0"\n');
    s.behaviour.pack = () => ok('spur-board-1.35.0.tgz\n');
    s.behaviour.install = () => {
      writeFileSync(
        join(s.packageRoot, 'package.json'),
        '{"name":"spur-board","version":"1.35.0"}\n',
      );
      return ok();
    };
    const childCalls = realServiceInstall(s, 1, true);
    const markers: (string | undefined)[] = [];
    const install = s.behaviour.serviceInstall;
    s.behaviour.serviceInstall = (count, given) => {
      markers.push(given?.['BOARD_UPDATER_CHILD']);
      return install(count, given);
    };
    const result = await s.run(['--json', 'update', '1.35.0']);

    expect(result.exit, result.stderr).toBe(4);
    const error = errorOf(result.stderr);
    expect(error.code).toBe('update_rolled_back');
    expect(error.hint).toContain('service install');
    expect(error.hint).toContain('update_source_too_old');
    expect(error.hint).toContain('`board update 1.34.0`');
    expect(error.hint).toContain('`board update 1.35.0`');
    expect(s.state().status).toBe('rolled-back');
    expect(tree(s.packageRoot)).toEqual(original);
    expect(s.counts.service).toBe(2);
    // The marker is the updater's version read before npm put 1.35.0 in place, on the new
    // package's install and the restore's alike, so a later minimum cannot be bypassed by it.
    expect(markers).toEqual(['1.0.0', '1.0.0']);
    expect(childCalls).toEqual([]);
  });

  it('U4: a check that blocks in only one doctor run does not roll back', async () => {
    const s = await stand();
    const before = [...baseChecks, blocking('github.credentials')];
    s.behaviour.doctor = (run) => doctorResult(run === 2 ? [...before, blocking('x')] : before);
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(0);
    expect(s.counts.doctor).toBe(3);
    const tail = s.events.filter((name) => name === 'doctor' || name === 'sleep 6000');
    expect(tail).toEqual(['doctor', 'doctor', 'sleep 6000', 'doctor']);
    expect(s.state().status).toBe('succeeded');
  });

  it('U4: a new UI warning succeeds without recheck or rollback', async () => {
    const s = await stand();
    s.behaviour.doctor = (run) =>
      doctorResult(
        run === 1
          ? baseChecks
          : [
              ...baseChecks,
              {
                id: 'web.spurUiOrigin',
                status: 'warning',
                blocking: false,
                fix: 'Start the Spur UI.',
              },
            ],
      );
    const result = await s.run(['--json', 'update']);
    expect(result.exit, result.stderr).toBe(0);
    expect(s.counts.doctor).toBe(2);
    expect(s.events.filter((name) => name === 'doctor' || name === 'sleep 6000')).toEqual([
      'doctor',
      'doctor',
    ]);
    expect(s.state().status).toBe('succeeded');
  });

  it('U5: a first poll that never completes rolls back', async () => {
    const s = await stand();
    const original = tree(s.packageRoot);
    s.daemon.health = 'pending';
    s.ports.firstPollTimeoutMs = 2_000;
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(4);
    const error = errorOf(result.stderr);
    expect(error.code).toBe('update_rolled_back');
    expect(error.hint).toContain('failed at first poll');
    expect(error.hint).toContain('within 2 s');
    expect(s.state()).toMatchObject({ status: 'rolled-back' });
    expect(s.state().reason).toMatch(/^first poll: /);
    expect(tree(s.packageRoot)).toEqual(original);
    expect(s.counts.doctor).toBe(1);
  });

  it('U5: a daemon without /v1/health reports the first poll as unsupported', async () => {
    const s = await stand();
    s.daemon.health = 'missing';
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(0);
    expect((JSON.parse(result.stdout) as { firstPoll: string }).firstPoll).toBe('unsupported');
  });

  it('U6: a failed package restore ends rollback-failed and stays recoverable', async () => {
    const s = await stand();
    const original = tree(s.packageRoot);
    const snapshotManifest = join(s.updateDir, 'package-1.0.0', 'package.json');
    let manifestMode = 0;
    s.behaviour.install = () => {
      manifestMode = statSync(snapshotManifest).mode & 0o777;
      chmodSync(snapshotManifest, 0o000);
      return fail(1, 'npm error\n');
    };
    const result = await s.run(['--json', 'update']);

    expect(result.exit).toBe(4);
    const error = errorOf(result.stderr);
    expect(error.code).toBe('rollback_failed');
    expect(error.hint).toContain('package restore');
    expect(s.state().status).toBe('rollback-failed');
    expect(tree(s.packageRoot)).toEqual(original);
    expect(readdirSync(dirname(s.packageRoot))).toEqual(['spur-board']);

    chmodSync(snapshotManifest, manifestMode);
    const again = await s.run(['--json', 'rollback', '--yes']);
    expect(again.exit, again.stderr).toBe(0);
    expect(s.state().status).toBe('rolled-back');
    expect(tree(s.packageRoot)).toEqual(original);
  });

  it('U6: a failed database restore after the package restore still restores it on retry', async () => {
    const s = await stand();
    const original = tree(s.packageRoot);
    const install = s.behaviour.install;
    s.behaviour.install = () => {
      addMigration(s);
      return install();
    };
    const service = s.behaviour.serviceInstall;
    s.behaviour.serviceInstall = (run) => (run === 1 ? fail(4, 'start failed') : service(run));
    const copy = s.behaviour.copy;
    let restores = 0;
    s.behaviour.copy = (args) => {
      if (args[3] !== s.dbFile) return copy(args);
      restores += 1;
      return restores === 1 ? fail(1, 'disk full\n') : ok();
    };
    const result = await s.run(['--json', 'update']);

    expect(result.exit).toBe(4);
    const error = errorOf(result.stderr);
    expect(error.code).toBe('rollback_failed');
    expect(error.hint).toContain('database restore');
    expect(error.hint).toContain(`The database as it was before the rollback is in ${s.recovery}.`);
    expect(s.state()).toMatchObject({ status: 'rollback-failed', restoreDatabase: true });
    expect(tree(s.packageRoot)).toEqual(original);
    expect(readFileSync(s.recovery, 'utf8')).toBe('row before update\n');

    // A retry keeps the first copy, even though the live database changed since.
    writeFileSync(s.dbFile, 'changed\n');
    const before = s.calls.length;
    const again = await s.run(['--json', 'rollback', '--yes']);
    expect(again.exit, again.stderr).toBe(0);
    expect(again.stderr).toContain('database recovery copy kept from the earlier attempt');
    expect(JSON.parse(again.stdout)).toMatchObject({ database: 'restored', recovery: s.recovery });
    const restoreCalls = s.calls.slice(before).filter((call) => call.label === 'copy-database');
    expect(restoreCalls.map((call) => call.args)).toEqual([
      [s.bin, 'copy-database', s.backup, s.dbFile],
    ]);
    expect(readFileSync(s.recovery, 'utf8')).toBe('row before update\n');
    expect(s.state().status).toBe('rolled-back');
    expect(tree(s.packageRoot)).toEqual(original);
  });

  const aborts: [string, string, (s: Stand) => void][] = [
    [
      '(a) the stop fails',
      'stop',
      (s) => {
        s.behaviour.stop = () => fail(1, 'Failed to stop\n');
      },
    ],
    [
      '(b) the lock stays held',
      'lock wait',
      (s) => {
        s.ports.lockWaitMs = 1_000;
        writeFileSync(join(dirname(s.dbFile), 'board.lock'), '4242\n');
        s.behaviour.flock = () => fail(75, '');
      },
    ],
    [
      '(c) the database backup fails',
      'database backup',
      (s) => {
        s.behaviour.copy = () => fail(75, 'Database lock held by PID 4242.\n');
      },
    ],
  ];

  it.each(aborts)('U7: aborts without changes when %s', async (_name, step, arrange) => {
    const s = await stand();
    const original = tree(s.packageRoot);
    arrange(s);
    const result = await s.run(['--json', 'update']);

    expect(result.exit).toBe(4);
    const error = errorOf(result.stderr);
    expect(error.code).toBe('update_rolled_back');
    expect(error.hint).toContain(`stopped at ${step}`);
    expect(error.hint).toContain('were not changed');
    if (step === 'lock wait') expect(error.hint).toContain('4242');
    expect(existsSync(s.stateFile)).toBe(false);
    expect(readdirSync(s.updateDir).filter((name) => name !== 'db')).toEqual(['update.lock']);
    expect(existsSync(s.backup)).toBe(false);
    expect(tree(s.packageRoot)).toEqual(original);
    const labels = s.labels();
    expect(labels).not.toContain('npm install');
    expect(labels.filter((name) => name === 'service install')).toHaveLength(1);
    expect(labels.indexOf('service install')).toBeGreaterThan(labels.indexOf('stop'));
    expect(s.calls.find((call) => call.label === 'service install')?.args).toEqual([
      s.bin,
      '--json',
      'service',
      'install',
    ]);

    s.behaviour.view = () => ok('"1.0.0"');
    const next = await s.run(['--json', 'update']);
    expect(next.exit, next.stderr).toBe(0);
    expect(JSON.parse(next.stdout)).toMatchObject({ changed: false });
  });

  it('U7: a flock error other than a held lock aborts at once without blaming a holder', async () => {
    const s = await stand();
    const original = tree(s.packageRoot);
    s.ports.lockWaitMs = 20_000;
    writeFileSync(join(dirname(s.dbFile), 'board.lock'), '4242\n');
    s.behaviour.flock = () => fail(1, 'flock: cannot open lock file: Permission denied\n');
    const result = await s.run(['--json', 'update']);

    expect(result.exit).toBe(4);
    const error = errorOf(result.stderr);
    expect(error.code).toBe('update_rolled_back');
    expect(error.hint).toContain('stopped at lock wait');
    expect(error.hint).toContain('exit 1');
    expect(error.hint).toContain('cannot open lock file: Permission denied');
    expect(error.hint).not.toContain('held');
    expect(error.hint).not.toContain('4242');
    expect(s.labels().filter((name) => name === 'flock')).toHaveLength(1);
    expect(s.events).not.toContain('sleep 500');
    expect(existsSync(s.stateFile)).toBe(false);
    expect(readdirSync(s.updateDir).filter((name) => name !== 'db')).toEqual(['update.lock']);
    expect(existsSync(s.backup)).toBe(false);
    expect(tree(s.packageRoot)).toEqual(original);
    expect(s.labels()).not.toContain('npm install');
  });
  it('U8: a second update or rollback during an update refuses and changes nothing', async () => {
    const s = await stand();
    const lock = join(s.updateDir, 'update.lock');
    type Run = Awaited<ReturnType<Stand['run']>>;
    const seen: { runs: Run[]; calls: number; lock: string } = { runs: [], calls: -1, lock: '' };
    let started = false;
    s.hooks.beforeCall = async (name) => {
      if (name !== 'doctor' || started) return;
      started = true;
      const calls = s.calls.length;
      seen.lock = readFileSync(lock, 'utf8');
      seen.runs.push(await s.run(['--json', 'update']));
      seen.runs.push(await s.run(['--json', 'rollback', '--yes']));
      seen.calls = s.calls.length - calls;
    };
    const first = await s.run(['--json', 'update']);

    expect(first.exit, first.stderr).toBe(0);
    expect(seen.lock).toBe(`${String(process.pid)}\n`);
    expect(seen.runs).toHaveLength(2);
    for (const second of seen.runs) {
      expect(second.exit).toBe(4);
      const error = errorOf(second.stderr);
      expect(error.code).toBe('config');
      expect(error.hint).toContain(
        `holds the update lock ${lock} (taken by PID ${String(process.pid)})`,
      );
    }
    expect(seen.calls).toBe(0);
    expect(s.labels().filter((name) => name === 'stop')).toHaveLength(1);
    expect(s.state().status).toBe('succeeded');
    // The file stays; only the flock on it is released.
    expect(existsSync(lock)).toBe(true);
    expect(spawnSync('flock', ['-n', '-E', '75', lock, 'true']).status).toBe(0);
  });

  it('U8: refuses while another holder has the update lock', async () => {
    const s = await stand();
    const lock = join(s.updateDir, 'update.lock');
    mkdirSync(s.updateDir, { recursive: true });
    writeFileSync(lock, '1\n');
    // A second open of the file, locked as the update locks its own: another holder.
    const fd = openSync(lock, 'a');
    cleanups.push(() => {
      closeSync(fd);
    });
    expect((await runCommand('flock', ['-n', '-E', '75', '3'], { lockFd: fd })).exitCode).toBe(0);
    const result = await s.run(['--json', 'update']);

    expect(result.exit).toBe(4);
    expect(errorOf(result.stderr).hint).toContain(`holds the update lock ${lock} (taken by PID 1)`);
    expect(readFileSync(lock, 'utf8')).toBe('1\n');
    expect(s.labels()).toEqual([]);
  });

  it('U8: a lock file whose process no longer runs does not block', async () => {
    const s = await stand();
    const lock = join(s.updateDir, 'update.lock');
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    mkdirSync(s.updateDir, { recursive: true });
    writeFileSync(lock, `${String(gone)}\n`);
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(0);
    expect(readFileSync(lock, 'utf8')).toBe(`${String(process.pid)}\n`);
  });

  it('U8: passes the update lock only to the children that change the install or service', async () => {
    const s = await stand();
    expect((await s.run(['--json', 'update'])).exit).toBe(0);
    const before = s.calls.length;
    expect((await s.run(['--json', 'rollback', '--yes'])).exit).toBe(0);

    const holders = (calls: typeof s.calls) =>
      calls.filter((call) => call.lockFd !== undefined).map((call) => call.label);
    // The stop too: an orphaned stop must not take down the daemon a retry has started.
    expect(holders(s.calls.slice(0, before))).toEqual([
      'stop',
      'copy-database',
      'npm install',
      'service install',
      'skills install',
    ]);
    expect(holders(s.calls.slice(before))).toEqual(['stop', 'service install', 'skills install']);
  });

  it('U8: a killed update keeps rollback out while its npm install still runs', async () => {
    const s = await stand();
    const marker = join(s.root, 'npm-install.pid');
    // A real update in its own process: its npm install is a child that outlives a SIGKILL of
    // the update, as npm would when only the CLI dies.
    const parent = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        KILLED_UPDATE,
        fileURLToPath(new URL('../src/cli.ts', import.meta.url)),
        fileURLToPath(new URL('../src/service.ts', import.meta.url)),
        JSON.stringify({
          env: { BOARD_HOME: s.env['BOARD_HOME'], PATH: s.env['PATH'] },
          home: s.home,
          packageRoot: s.packageRoot,
          show: showOutput(s.unitPaths),
          environ: s.behaviour.environ(4242),
          status: s.behaviour.status(4242),
          marker,
        }),
      ],
      {
        env: { PATH: process.env['PATH'] ?? '/usr/bin', TMPDIR: tmpdir() },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    let parentErr = '';
    parent.stderr.setEncoding('utf8').on('data', (text: string) => {
      parentErr += text;
    });
    const parentExit = new Promise((resolve) => parent.once('exit', resolve));
    cleanups.push(async () => {
      parent.kill('SIGKILL');
      await parentExit;
    });
    const installPid = await vi.waitFor(
      () => {
        expect(parent.exitCode, parentErr).toBeNull();
        // The install renames a complete marker into place. Check it anyway: an empty or
        // partial marker would be a wrong PID, and an empty one is PID 0, which
        // process.kill(0) turns into a signal to this whole process group (#884).
        const text = readFileSync(marker, 'utf8');
        expect(text).toMatch(/^[1-9]\d*$/);
        return Number(text);
      },
      { timeout: 20_000, interval: 50 },
    );
    let installGone = false;
    cleanups.push(() => {
      // Once the install is seen gone, its PID may belong to another process.
      if (installGone) return;
      try {
        process.kill(installPid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    });
    parent.kill('SIGKILL');
    await parentExit;
    expect(s.state().status).toBe('in-progress');

    const refused = await s.run(['--json', 'rollback', '--yes']);
    expect(refused.exit).toBe(4);
    expect(errorOf(refused.stderr).hint).toContain(join(s.updateDir, 'update.lock'));
    expect(s.labels()).toEqual([]);
    expect(s.state().status).toBe('in-progress');

    process.kill(installPid, 'SIGTERM');
    await vi.waitFor(
      () => {
        expect(existsSync(`/proc/${String(installPid)}`)).toBe(false);
      },
      { timeout: 10_000, interval: 50 },
    );
    installGone = true;
    const back = await s.run(['--json', 'rollback', '--yes']);
    expect(back.exit, back.stderr).toBe(0);
    expect(s.state().status).toBe('rolled-back');
  });

  it('U10: waits for a listed tarball that 404s, then updates', async () => {
    const s = await stand();
    s.behaviour.pack = (run) => (run <= 2 ? fail(1, TARBALL_404) : ok());
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(0);
    expect(s.events.slice(s.events.indexOf('npm dry-run'), s.events.indexOf('stop') + 1)).toEqual([
      'npm dry-run',
      'npm pack',
      'sleep 5000',
      'npm pack',
      'sleep 10000',
      'npm pack',
      'doctor',
      'stop',
    ]);
    expect(result.stderr.match(/^update: tarball wait: /gm)).toHaveLength(2);
    expect(result.stderr).toContain(
      'update: tarball wait: spur-board@1.1.0 is listed but its tarball is not served yet (E404); retrying in 5 s, waited 0 s of 10 min\n',
    );
    expect(s.state()).toMatchObject({ status: 'succeeded', to: '1.1.0' });
  });

  it('U10: gives up a tarball 404 at the 600 s bound with nothing changed', async () => {
    const s = await stand();
    s.behaviour.pack = () => fail(1, TARBALL_404);
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(4);
    const error = errorOf(result.stderr);
    expect(error.code).toBe('config');
    expect(error.hint).toContain('within 10 min');
    expect(error.hint).toContain('the service was not stopped');
    // Attempts at 0, 5, 15, 35 s and every 30 s from 65 to 575 s; a wait from 575 s would end
    // at 605 s, past the bound, so the 22nd 404 refuses.
    const packs = s.calls.filter((call) => call.label === 'npm pack');
    const starts = [
      0,
      5_000,
      15_000,
      35_000,
      ...Array.from({ length: 18 }, (_, k) => 65_000 + k * 30_000),
    ];
    expect(packs.map((call) => call.timeoutMs)).toEqual(starts.map((t) => 600_000 - t));
    const sleeps = s.events.filter((event) => event.startsWith('sleep '));
    expect(sleeps).toEqual([
      'sleep 5000',
      'sleep 10000',
      'sleep 20000',
      ...Array<string>(18).fill('sleep 30000'),
    ]);
    expect(sleeps.reduce((sum, event) => sum + Number(event.slice(6)), 0)).toBe(575_000);
    expect(s.labels()).not.toContain('doctor');
    expect(s.labels()).not.toContain('stop');
    expect(s.labels()).not.toContain('npm install');
    expect(existsSync(s.stateFile)).toBe(false);
    expect(readdirSync(s.updateDir)).toEqual(['update.lock']);
    const dirs = new Set(s.calls.filter((call) => call.label === 'npm pack').map((c) => c.args[3]));
    expect(dirs.size).toBe(1);
    expect(existsSync([...dirs][0] ?? '')).toBe(false);
  });

  it.each([
    ['is killed at the bound', (): CommandResult => ({ ...fail(1, ''), timedOut: true })],
    ['succeeds only after the bound', undefined],
  ])('U10: a pack that %s refuses at the bound with nothing changed', async (_name, last) => {
    const s = await stand();
    s.behaviour.pack = (run) => {
      if (run <= 2) return fail(1, TARBALL_404);
      if (last !== undefined) return last();
      s.clock.t += 600_000;
      return ok();
    };
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(4);
    const error = errorOf(result.stderr);
    expect(error.code).toBe('config');
    expect(error.hint).toContain('within 10 min');
    expect(error.hint).toContain('the service was not stopped');
    const packs = s.calls.filter((call) => call.label === 'npm pack');
    expect(packs.map((call) => call.timeoutMs)).toEqual([600_000, 595_000, 585_000]);
    expect(s.labels()).not.toContain('doctor');
    expect(s.labels()).not.toContain('stop');
    expect(existsSync(s.stateFile)).toBe(false);
    expect(readdirSync(s.updateDir)).toEqual(['update.lock']);
  });

  it('U10: an integrity failure or an EBADENGINE dry run refuses without a wait', async () => {
    const s = await stand();
    s.behaviour.pack = () => fail(1, 'npm error code EINTEGRITY\n');
    expect((await s.run(['--json', 'update'])).exit).toBe(4);
    expect(s.labels().filter((label) => label === 'npm pack')).toHaveLength(1);
    expect(s.events.some((event) => event.startsWith('sleep '))).toBe(false);

    const t = await stand();
    t.behaviour.dryRun = () => fail(1, 'npm error code EBADENGINE\n');
    expect((await t.run(['--json', 'update'])).exit).toBe(4);
    expect(t.labels()).not.toContain('npm pack');
    expect(t.events.some((event) => event.startsWith('sleep '))).toBe(false);
  });

  it('U9: an abort keeps the last successful update, so rollback still returns to it', async () => {
    const s = await stand();
    const original = tree(s.packageRoot);
    const install = s.behaviour.install;
    s.behaviour.install = () => {
      addMigration(s);
      return install();
    };
    const first = await s.run(['--json', 'update']);
    expect(first.exit, first.stderr).toBe(0);
    const stateBytes = readFileSync(s.stateFile);
    const installed = tree(s.packageRoot);

    s.behaviour.view = () => ok('"1.2.0"');
    const stop = s.behaviour.stop;
    s.behaviour.stop = () => fail(1, 'Failed to stop\n');
    const aborted = await s.run(['--json', 'update']);

    expect(aborted.exit).toBe(4);
    expect(errorOf(aborted.stderr).code).toBe('update_rolled_back');
    expect(readFileSync(s.stateFile)).toEqual(stateBytes);
    expect(readdirSync(s.updateDir).sort()).toEqual([
      'db',
      'package-1.0.0',
      'state.json',
      'update.lock',
    ]);
    expect(readdirSync(join(s.updateDir, 'db'))).toEqual(['board-1.0.0.sqlite']);
    expect(tree(join(s.updateDir, 'package-1.0.0'))).toEqual(original);
    expect(tree(s.packageRoot)).toEqual(installed);

    s.behaviour.stop = stop;
    const before = s.calls.length;
    const back = await s.run(['--json', 'rollback', '--yes']);
    expect(back.exit, back.stderr).toBe(0);
    expect(JSON.parse(back.stdout)).toMatchObject({
      from: '1.1.0',
      to: '1.0.0',
      database: 'restored',
    });
    const restores = s.calls.slice(before).filter((call) => call.label === 'copy-database');
    expect(restores.map((call) => call.args)).toEqual([
      [s.bin, 'copy-database', s.dbFile, s.recovery],
      [s.bin, 'copy-database', s.backup, s.dbFile],
    ]);
    expect(tree(s.packageRoot)).toEqual(original);
  });

  it('U9: a later successful update replaces the previous snapshot and backup', async () => {
    const s = await stand();
    expect((await s.run(['--json', 'update'])).exit).toBe(0);
    s.behaviour.view = () => ok('"1.2.0"');
    const second = await s.run(['--json', 'update']);

    expect(second.exit, second.stderr).toBe(0);
    const backup = join(s.updateDir, 'db', 'board-1.1.0.sqlite');
    expect(s.state()).toMatchObject({ status: 'succeeded', from: '1.1.0', dbBackup: backup });
    expect(readdirSync(s.updateDir).sort()).toEqual([
      'db',
      'package-1.1.0',
      'state.json',
      'update.lock',
    ]);
    expect(readdirSync(join(s.updateDir, 'db'))).toEqual(['board-1.1.0.sqlite']);
  });

  it('U9: a failed later update keeps the recovery copy and a successful one removes it', async () => {
    const s = await stand();
    const install = s.behaviour.install;
    s.behaviour.install = () => {
      addMigration(s);
      return install();
    };
    expect((await s.run(['--json', 'update'])).exit).toBe(0);
    const back = await s.run(['--json', 'rollback', '--yes']);
    expect(back.exit, back.stderr).toBe(0);
    const withCopy = ['board-1.0.0.sqlite', basename(s.recovery)];
    expect(readdirSync(join(s.updateDir, 'db')).sort()).toEqual(withCopy);

    s.clock.t += 60_000;
    s.behaviour.install = () => fail(1, 'npm error\n');
    const failed = await s.run(['--json', 'update']);
    expect(failed.exit).toBe(4);
    expect(errorOf(failed.stderr).code).toBe('update_rolled_back');
    expect(readdirSync(join(s.updateDir, 'db')).sort()).toEqual(withCopy);

    s.clock.t += 60_000;
    s.behaviour.install = install;
    const again = await s.run(['--json', 'update']);
    expect(again.exit, again.stderr).toBe(0);
    expect(readdirSync(join(s.updateDir, 'db'))).toEqual(['board-1.0.0.sqlite']);
  });

  it('U9: an update dir that cannot be listed skips the cleanup and still updates', async () => {
    const s = await stand();
    mkdirSync(s.updateDir, { recursive: true });
    // Write and search only: known names open, but readdir fails with EACCES.
    chmodSync(s.updateDir, 0o300);
    cleanups.push(() => {
      chmodSync(s.updateDir, 0o700);
    });
    const result = await s.run(['--json', 'update']);

    expect(result.exit, result.stderr).toBe(0);
    expect(result.stderr).toContain('update: cleanup skipped');
    expect(s.state()).toMatchObject({ status: 'succeeded', from: '1.0.0', to: '1.1.0' });
    expect(s.labels()).toContain('skills install');
  });
});

describe('board rollback', () => {
  async function updated(schemaChange: boolean) {
    const s = await stand();
    const original = tree(s.packageRoot);
    if (schemaChange) {
      const install = s.behaviour.install;
      s.behaviour.install = () => {
        addMigration(s);
        return install();
      };
    }
    const result = await s.run(['--json', 'update']);
    expect(result.exit, result.stderr).toBe(0);
    const before = s.calls.length;
    return {
      s,
      original,
      after: () => s.labels().slice(before),
      callsAfter: () => s.calls.slice(before),
    };
  }

  it('R1: refuses without a recorded update, after a rollback, and without consent', async () => {
    const empty = await stand();
    const none = await empty.run(['--json', 'rollback', '--yes']);
    expect(none.exit).toBe(4);
    expect(errorOf(none.stderr).hint).toContain('No update to roll back');
    expect(empty.labels()).toEqual([]);

    const { s, after } = await updated(false);
    const unattended = await s.run(['--json', 'rollback']);
    expect(unattended.exit).toBe(2);
    expect(errorOf(unattended.stderr).hint).toContain('--yes');
    expect(after()).toEqual([]);

    s.ports.stdinIsTTY = true;
    s.ports.confirm = () => Promise.resolve(false);
    const declined = await s.run(['--json', 'rollback'], true);
    expect(declined.exit).toBe(0);
    expect(JSON.parse(declined.stdout)).toEqual({ from: '1.1.0', to: '1.0.0', rolledBack: false });
    expect(after()).toEqual([]);

    expect((await s.run(['--json', 'rollback', '--yes'])).exit).toBe(0);
    const twice = await s.run(['--json', 'rollback', '--yes']);
    expect(twice.exit).toBe(4);
    expect(errorOf(twice.stderr).hint).toContain('No update to roll back');
  });

  it('R2: restores the database when the schema changed', async () => {
    const { s, original, after, callsAfter } = await updated(true);
    const result = await s.run(['--json', 'rollback', '--yes']);

    expect(result.exit, result.stderr).toBe(0);
    expect(after()).toEqual([
      'stop',
      'flock',
      'copy-database',
      'copy-database',
      'service install',
      'skills install',
    ]);
    expect(callsAfter()[2]?.args).toEqual([s.bin, 'copy-database', s.dbFile, s.recovery]);
    expect(callsAfter()[3]?.args).toEqual([s.bin, 'copy-database', s.backup, s.dbFile]);
    expect(tree(s.packageRoot)).toEqual(original);
    const output = JSON.parse(result.stdout) as {
      database: string;
      lost: string;
      operator: string[];
    };
    expect(output).toMatchObject({ from: '1.1.0', to: '1.0.0', database: 'restored' });
    expect(output.operator[0]).toBe(
      'Restart agent sessions that run `board mcp` so the MCP server loads the new catalog.',
    );
    expect(output.lost).toBe(
      `Board changes and journal events recorded after ${s.state().startedAt}.`,
    );
    expect(s.state().status).toBe('rolled-back');
  });

  it('R2: restores the database on a rollback across the session stopReason marker migration', async () => {
    const s = await acrossStopReasonMarker();
    const original = tree(s.packageRoot);
    expect((await s.run(['--json', 'update'])).exit).toBe(0);
    const before = s.calls.length;
    const result = await s.run(['--json', 'rollback', '--yes']);

    expect(result.exit, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ database: 'restored' });
    expect(s.calls.slice(before).map((call) => call.args)).toContainEqual([
      s.bin,
      'copy-database',
      s.backup,
      s.dbFile,
    ]);
    expect(tree(s.packageRoot)).toEqual(original);
  });

  it('R2: keeps the database when the schema did not change', async () => {
    const { s, original, after } = await updated(false);
    const result = await s.run(['--json', 'rollback', '--yes']);

    expect(result.exit, result.stderr).toBe(0);
    expect(after()).toEqual(['stop', 'flock', 'service install', 'skills install']);
    expect(tree(s.packageRoot)).toEqual(original);
    const output = JSON.parse(result.stdout) as {
      database: string;
      lost: string;
      recovery: string | null;
      operator: string[];
    };
    expect(output.database).toBe('kept');
    expect(output.lost).toMatch(/^Nothing/);
    expect(output.recovery).toBeNull();
    expect(output.operator).toHaveLength(1);
    expect(result.stderr).not.toContain('.recovery.sqlite');
    expect(readdirSync(dirname(s.backup))).toEqual(['board-1.0.0.sqlite']);
  });

  it.each([
    { what: 'block type hold', file: /^\d{4}_block_hold\.sql$/ },
    { what: 'the hold comment watch', file: /^\d{4}_block_watch\.sql$/ },
    { what: 'the hold pull request watch', file: /^\d{4}_block_pr_watch\.sql$/ },
    { what: 'integration tokens', file: /^\d{4}_integration_token\.sql$/ },
    { what: 'the stale live head submission', file: /^\d{4}_submission_stale_head\.sql$/ },
    { what: 'the column notice', file: /^\d{4}_notification_notice\.sql$/ },
  ])('R2: restores the database when leaving the release that added $what', async ({ file }) => {
    // The real migrations of this package. The release before the change has the ones before
    // its migration; without that migration both counts match and the database stays.
    const source = fileURLToPath(new URL('../../core/src/store/migrations/', import.meta.url));
    const real = readdirSync(source)
      .filter((name) => name.endsWith('.sql'))
      .sort();
    const marker = real.findIndex((name) => file.test(name));
    expect(marker).toBeGreaterThan(0);
    const s = await stand();
    const dist = join(s.packageRoot, 'dist', 'migrations');
    const ship = (names: string[]) => {
      rmSync(dist, { recursive: true });
      mkdirSync(dist);
      for (const name of names) writeFileSync(join(dist, name), readFileSync(join(source, name)));
    };
    ship(real.slice(0, marker));
    const install = s.behaviour.install;
    s.behaviour.install = () => {
      ship(real);
      return install();
    };
    expect((await s.run(['--json', 'update'])).exit).toBe(0);

    const result = await s.run(['--json', 'rollback', '--yes']);
    expect(result.exit, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ database: 'restored', recovery: s.recovery });
    expect(s.calls.at(-3)?.args).toEqual([s.bin, 'copy-database', s.backup, s.dbFile]);
  });

  it('R3: states what is lost before asking and before any change', async () => {
    const { s, after } = await updated(true);
    let seen = { stderr: '', calls: -1 };
    s.ports.stdinIsTTY = true;
    const output = { stderr: '' };
    s.ports.confirm = () => {
      seen = { stderr: output.stderr, calls: after().length };
      return Promise.resolve(true);
    };
    const exit = await runCli(['--json', 'rollback'], {
      env: s.env,
      home: s.home,
      update: s.ports,
      io: {
        isTTY: true,
        stdout: () => {},
        stderr: (text) => {
          output.stderr += text;
        },
      },
    });

    expect(exit).toBe(0);
    expect(seen.calls).toBe(0);
    expect(seen.stderr).toContain('Lost: Board changes and journal events recorded after');
  });

  it('R4: a held lock changes nothing and restarts the current package', async () => {
    const { s, after } = await updated(true);
    const installed = tree(s.packageRoot);
    const stateBytes = readFileSync(s.stateFile);
    s.ports.lockWaitMs = 1_000;
    writeFileSync(join(dirname(s.dbFile), 'board.lock'), '4242\n');
    s.behaviour.flock = () => fail(75, '');
    const result = await s.run(['--json', 'rollback', '--yes']);

    expect(result.exit).toBe(4);
    const error = errorOf(result.stderr);
    expect(error.code).toBe('config');
    expect(error.hint).toContain('lock wait');
    expect(error.hint).toContain('4242');
    expect(readFileSync(s.stateFile)).toEqual(stateBytes);
    expect(tree(s.packageRoot)).toEqual(installed);
    expect(after().filter((name) => name !== 'flock')).toEqual(['stop', 'service install']);
  });

  it('R4: a held lock on a stale update from a release older than 1.34.0 restarts the new package', async () => {
    const s = await stand();
    s.behaviour.view = () => ok('"1.35.0"\n');
    s.behaviour.pack = () => ok('spur-board-1.35.0.tgz\n');
    s.behaviour.install = () => {
      writeFileSync(
        join(s.packageRoot, 'package.json'),
        '{"name":"spur-board","version":"1.35.0"}\n',
      );
      return ok();
    };
    expect((await s.run(['--json', 'update', '1.35.0'])).exit).toBe(0);
    // An update whose updater died after npm replaced the package leaves the record in progress.
    writeFileSync(
      s.stateFile,
      JSON.stringify({ ...s.state(), status: 'in-progress', finishedAt: null, reason: null }),
    );
    writeFileSync(join(dirname(s.dbFile), 'secrets.env'), '', { mode: 0o600 });
    const childCalls = realServiceInstall(s, 2);
    const markers: (string | undefined)[] = [];
    const install = s.behaviour.serviceInstall;
    s.behaviour.serviceInstall = (count, given) => {
      markers.push(given?.['BOARD_UPDATER_CHILD']);
      return install(count, given);
    };
    s.ports.lockWaitMs = 1_000;
    writeFileSync(join(dirname(s.dbFile), 'board.lock'), '4242\n');
    s.behaviour.flock = () => fail(75, '');
    const result = await s.run(['--json', 'rollback', '--yes']);

    expect(result.exit).toBe(4);
    const error = errorOf(result.stderr);
    expect(error.code).toBe('config');
    expect(error.hint).toContain('lock wait');
    expect(error.hint).not.toContain('update_source_too_old');
    expect(error.hint).not.toContain('did not start again');
    expect(s.counts.service).toBe(2);
    // The rollback runs as the installed 1.35.0, so its child carries that version.
    expect(markers).toEqual(['1.35.0']);
    expect(childCalls).toContainEqual([
      'systemctl',
      '--user',
      'enable',
      '--now',
      'spur-board.service',
    ]);
    expect(readFileSync(s.unitPaths.unitFile, 'utf8')).not.toContain('BOARD_UPDATER_CHILD');
    expect(s.state().status).toBe('in-progress');
  });

  it('R5: keeps the live database in a recovery copy before the restore', async () => {
    const { s, callsAfter } = await updated(true);
    writeFileSync(s.dbFile, 'row after update\n');
    const result = await s.run(['--json', 'rollback', '--yes']);

    expect(result.exit, result.stderr).toBe(0);
    expect(callsAfter()[2]?.args).toEqual([s.bin, 'copy-database', s.dbFile, s.recovery]);
    expect(callsAfter()[2]?.lockFd).toBeTypeOf('number');
    expect(callsAfter()[3]?.args).toEqual([s.bin, 'copy-database', s.backup, s.dbFile]);
    expect(dirname(s.recovery)).toBe(dirname(s.backup));
    expect(readFileSync(s.recovery, 'utf8')).toBe('row after update\n');
    expect(readFileSync(s.dbFile, 'utf8')).toBe('row before update\n');
    expect(s.backupDirs.at(-1)).toMatchObject({ exists: true, directory: true, mode: 0o700 });
    expect(result.stderr).toContain(`A copy of the current database is kept in ${s.recovery}.`);
    const output = JSON.parse(result.stdout) as { recovery: string | null; operator: string[] };
    expect(output.recovery).toBe(s.recovery);
    expect(output.operator).toEqual([
      'Restart agent sessions that run `board mcp` so the MCP server loads the new catalog.',
      `The database as it was before the rollback is in ${s.recovery}: any changes made after the update are in it, not in the restored database. The Board does not merge it back.`,
    ]);
  });

  it('R6: a failed recovery copy stops the rollback before the package and database restore', async () => {
    const { s, original, callsAfter } = await updated(true);
    const installed = tree(s.packageRoot);
    const copy = s.behaviour.copy;
    let failing = true;
    s.behaviour.copy = (args) =>
      args[3] === s.recovery && failing ? fail(1, 'disk full\n') : copy(args);
    const result = await s.run(['--json', 'rollback', '--yes']);

    expect(result.exit).toBe(4);
    // The installed binary failed, then the snapshot one.
    expect(
      callsAfter()
        .filter((call) => call.args[3] === s.recovery)
        .map((call) => call.args[0]),
    ).toEqual([s.bin, s.snapshotBin]);
    const error = errorOf(result.stderr);
    expect(error.code).toBe('rollback_failed');
    expect(error.hint).toContain('failed at database recovery copy');
    expect(error.hint).toContain('disk full');
    expect(error.hint).not.toContain('.recovery.sqlite');
    expect(callsAfter().filter((call) => call.args[3] === s.dbFile)).toEqual([]);
    expect(s.state().status).toBe('rollback-failed');
    expect(existsSync(s.recovery)).toBe(false);
    // The installed package, whose CLI makes the copy, stays for the retry.
    expect(tree(s.packageRoot)).toEqual(installed);

    failing = false;
    const again = await s.run(['--json', 'rollback', '--yes']);
    expect(again.exit, again.stderr).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({ database: 'restored', recovery: s.recovery });
    expect(readFileSync(s.recovery, 'utf8')).toBe('row before update\n');
    expect(tree(s.packageRoot)).toEqual(original);
  });

  interface RecoveryCase {
    arrange: (s: Stand) => void;
    consent: (s: Stand) => string;
    /** The operator line and update_rolled_back sentence; null when no copy is named. */
    note: ((s: Stand) => string) | null;
    /** The rollback_failed sentence; null when no copy is named. */
    failed: ((s: Stand) => string) | null;
  }
  const recoveryCases: [string, RecoveryCase][] = [
    [
      'a fresh copy',
      {
        arrange: () => {},
        consent: (s) => `A copy of the current database is kept in ${s.recovery}.`,
        note: (s) =>
          `The database as it was before the rollback is in ${s.recovery}: any changes made after the update are in it, not in the restored database. The Board does not merge it back.`,
        failed: (s) => `The database as it was before the rollback is in ${s.recovery}.`,
      },
    ],
    [
      'a copy reused from an earlier attempt',
      {
        arrange: (s) => {
          writeFileSync(s.recovery, 'row from the earlier attempt\n');
        },
        consent: (s) =>
          `The copy from the earlier rollback attempt stays in ${s.recovery}; changes made after that attempt are not in it, and this rollback discards them.`,
        note: (s) =>
          `The copy from the earlier rollback attempt is in ${s.recovery}: changes made after the update and before that attempt are in it, not in the restored database; changes made after that attempt are not in it. The Board does not merge it back.`,
        failed: (s) =>
          `The copy from the earlier rollback attempt is in ${s.recovery}; changes made after that attempt are not in it.`,
      },
    ],
    [
      'no database to copy',
      {
        arrange: (s) => {
          rmSync(s.dbFile);
        },
        consent: (s) => `There is no database at ${s.dbFile} to copy.`,
        note: null,
        failed: null,
      },
    ],
  ];

  it.each(recoveryCases)(
    'R8: every message names the recovery copy as it is with %s',
    async (_name, expected) => {
      const others = recoveryCases.filter(([, other]) => other !== expected);
      const named = (
        text: string,
        s: Stand,
        pick: (c: RecoveryCase) => ((s: Stand) => string) | null,
      ) => {
        const own = pick(expected);
        if (own === null) expect(text).not.toContain('.recovery.sqlite');
        else expect(text).toContain(own(s));
        for (const [, other] of others) {
          const wrong = pick(other);
          if (wrong !== null && wrong(s) !== own?.(s)) expect(text).not.toContain(wrong(s));
        }
      };

      // board rollback: the consent text, then the result and its operator lines.
      const { s, after } = await updated(true);
      expected.arrange(s);
      const asked = await s.run(['--json', 'rollback']);
      expect(asked.exit).toBe(2);
      expect(asked.stderr).toContain('Lost: Board changes and journal events recorded after');
      named(asked.stderr, s, (c) => c.consent);
      expect(after()).toEqual([]);
      const done = await s.run(['--json', 'rollback', '--yes']);
      expect(done.exit, done.stderr).toBe(0);
      const output = JSON.parse(done.stdout) as { recovery: string | null; operator: string[] };
      expect(output.recovery).toBe(expected.note === null ? null : s.recovery);
      named(output.operator.join('\n'), s, (c) => c.note);

      // A rollback that fails after the copy step: the rollback_failed hint.
      const broken = await updated(true);
      expected.arrange(broken.s);
      broken.s.behaviour.skills = () => fail(4, 'skills failed\n');
      const failed = await broken.s.run(['--json', 'rollback', '--yes']);
      expect(failed.exit).toBe(4);
      expect(errorOf(failed.stderr).code).toBe('rollback_failed');
      named(errorOf(failed.stderr).hint, broken.s, (c) => c.failed);

      // The automatic rollback of a failed update: the update_rolled_back hint.
      const auto = await stand();
      const install = auto.behaviour.install;
      auto.behaviour.install = () => {
        addMigration(auto);
        expected.arrange(auto);
        return install();
      };
      const service = auto.behaviour.serviceInstall;
      auto.behaviour.serviceInstall = (run) => (run === 1 ? fail(4, 'start failed') : service(run));
      const rolled = await auto.run(['--json', 'update']);
      expect(rolled.exit).toBe(4);
      expect(errorOf(rolled.stderr).code).toBe('update_rolled_back');
      named(errorOf(rolled.stderr).hint, auto, (c) => c.note);
    },
  );

  const binaryCases: [string, (s: Stand) => void, (s: Stand) => string[]][] = [
    ['the installed binary is present', () => {}, (s) => [s.bin]],
    [
      'the installed binary is missing',
      (s) => {
        rmSync(s.bin);
      },
      (s) => [s.snapshotBin],
    ],
    [
      'the installed binary fails',
      (s) => {
        const copy = s.behaviour.copy;
        s.behaviour.copy = (args) =>
          args[0] === s.bin && args[3] === s.recovery ? fail(1, 'cannot load\n') : copy(args);
      },
      (s) => [s.bin, s.snapshotBin],
    ],
  ];

  it.each(binaryCases)('R9: the recovery copy runs when %s', async (_name, arrange, bins) => {
    const { s, original, callsAfter } = await updated(true);
    writeFileSync(s.dbFile, 'row after update\n');
    arrange(s);
    const result = await s.run(['--json', 'rollback', '--yes']);

    expect(result.exit, result.stderr).toBe(0);
    const copies = callsAfter().filter((call) => call.args[3] === s.recovery);
    expect(copies.map((call) => call.args[0])).toEqual(bins(s));
    expect(readFileSync(s.recovery, 'utf8')).toBe('row after update\n');
    expect(readFileSync(s.dbFile, 'utf8')).toBe('row before update\n');
    expect(tree(s.packageRoot)).toEqual(original);
  });

  it('R7: restores without a recovery copy when there is no live database', async () => {
    const { s, after, callsAfter } = await updated(true);
    rmSync(s.dbFile);
    const result = await s.run(['--json', 'rollback', '--yes']);

    expect(result.exit, result.stderr).toBe(0);
    expect(after().filter((name) => name === 'copy-database')).toHaveLength(1);
    expect(callsAfter()[2]?.args).toEqual([s.bin, 'copy-database', s.backup, s.dbFile]);
    expect(result.stderr).toContain(`database recovery copy skipped: no database at ${s.dbFile}`);
    const output = JSON.parse(result.stdout) as { database: string; recovery: string | null };
    expect(output).toMatchObject({ database: 'restored', recovery: null });
    expect(existsSync(s.recovery)).toBe(false);
  });
});
