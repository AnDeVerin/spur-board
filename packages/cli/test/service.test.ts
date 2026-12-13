import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_HTTP_PORT, ERRORS } from '@spur-board/contracts';
import { runCli, type CliIo } from '../src/cli.ts';
import { bindLoopback } from '../src/port.ts';
import { holder } from './http-holder.ts';
import {
  installService,
  renderUserUnit,
  restartService,
  runCommand,
  servicePaths,
  statusService,
  stopService,
  uninstallService,
  type CommandResult,
  type CommandRunner,
  type ServiceOptions,
} from '../src/service.ts';

const temporaryDirectories: string[] = [];

const systemdAnalyzeMissing =
  (spawnSync('systemd-analyze', ['--version']).error as NodeJS.ErrnoException | undefined)?.code ===
  'ENOENT';

async function systemdVerifyFindings(unitFile: string, contents: string): Promise<string[]> {
  await writeFile(unitFile, contents);
  const result = spawnSync('systemd-analyze', ['verify', '--man=no', unitFile], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  return `${result.stdout}\n${result.stderr}`
    .split('\n')
    .filter((line) => line.startsWith(`${unitFile}:`) || line.startsWith('spur-board.service:'));
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true })));
});

function fakeRunner(
  active = false,
  ss = '',
): {
  calls: { command: string; args: string[] }[];
  run: CommandRunner;
} {
  const calls: { command: string; args: string[] }[] = [];
  const run: CommandRunner = (command, args) => {
    calls.push({ command, args: [...args] });
    let result: CommandResult = { exitCode: 0, stdout: '', stderr: '' };
    if (args.includes('is-active')) {
      result = active
        ? { exitCode: 0, stdout: 'active\n', stderr: '' }
        : { exitCode: 3, stdout: 'inactive\n', stderr: '' };
    }
    if (args.includes('is-enabled')) result = { exitCode: 1, stdout: 'disabled\n', stderr: '' };
    if (command === 'loginctl') result = { exitCode: 0, stdout: 'no\n', stderr: '' };
    if (command === 'ss') result = { exitCode: 0, stdout: ss, stderr: '' };
    return Promise.resolve(result);
  };
  return { calls, run };
}

async function fixture(
  active = false,
  ss = '',
): Promise<{
  root: string;
  options: ServiceOptions;
  paths: ReturnType<typeof servicePaths>;
  calls: { command: string; args: string[] }[];
}> {
  const root = await mkdtemp(join(tmpdir(), 'board-service-'));
  temporaryDirectories.push(root);
  const home = join(root, 'home');
  const nodePath = join(root, 'node binary');
  const daemonEntry = join(root, 'package with spaces', 'daemon.ts');
  const env = {
    BOARD_HOME: join(root, 'board config'),
    XDG_CONFIG_HOME: join(root, 'xdg config'),
  };
  await mkdir(home);
  await mkdir(join(root, 'package with spaces'));
  await mkdir(env.BOARD_HOME);
  await writeFile(nodePath, 'node', { mode: 0o700 });
  await writeFile(daemonEntry, 'daemon');
  await writeFile(join(env.BOARD_HOME, 'secrets.env'), 'BOARD_TOKEN=secret\n', { mode: 0o600 });
  const fake = fakeRunner(active, ss);
  const options: ServiceOptions = {
    home,
    env,
    nodePath,
    daemonEntry,
    username: 'operator',
    runner: fake.run,
    bind: () => Promise.resolve(null),
  };
  return { root, options, paths: servicePaths(options), calls: fake.calls };
}

const startFailure =
  'Job for spur-board.service failed because the control process exited with error code.';

function failingStartRunner(
  target: 'enable' | 'restart',
  activeBeforeFailure = false,
): { calls: { command: string; args: string[] }[]; run: CommandRunner } {
  const calls: { command: string; args: string[] }[] = [];
  let failed = false;
  const run: CommandRunner = (command, args) => {
    calls.push({ command, args: [...args] });
    if (args.includes(target)) {
      failed = true;
      return Promise.resolve({ exitCode: 1, stdout: '', stderr: `${startFailure}\n` });
    }
    if (args.includes('is-active')) {
      return Promise.resolve(
        !failed && activeBeforeFailure
          ? { exitCode: 0, stdout: 'active\n', stderr: '' }
          : { exitCode: 3, stdout: 'activating\n', stderr: '' },
      );
    }
    if (args.includes('is-enabled')) {
      return Promise.resolve({ exitCode: 0, stdout: 'enabled\n', stderr: '' });
    }
    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
  };
  return { calls, run };
}

async function runService(
  args: string[],
  options: ServiceOptions & { packageRoot?: string },
): Promise<{ exit: number; stdout: string; stderr: string }> {
  const output = { stdout: '', stderr: '' };
  const io: CliIo = {
    isTTY: false,
    stdout: (text) => {
      output.stdout += text;
    },
    stderr: (text) => {
      output.stderr += text;
    },
  };
  const exit = await runCli(args, { env: options.env ?? {}, io, setup: options });
  return { exit, ...output };
}

const systemctl = (...args: string[]) => ({ command: 'systemctl', args: ['--user', ...args] });

/** A schema-valid config.yaml, so install reads this port instead of the default. */
async function writeConfig(options: ServiceOptions, port: number): Promise<void> {
  const boardHome = options.env?.['BOARD_HOME'];
  if (boardHome === undefined) throw new Error('fixture has no BOARD_HOME');
  await writeFile(
    join(boardHome, 'config.yaml'),
    `projects:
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
digest:
  tz: UTC
http: { port: ${String(port)} }
`,
  );
}

describe('service', () => {
  it('preserves a separate CA environment drop-in across repeated installs', async () => {
    const { options, paths } = await fixture();
    const directory = `${paths.unitFile}.d`;
    const file = join(directory, 'ca.conf');
    const contents =
      '[Service]\nEnvironment="NODE_EXTRA_CA_CERTS=/certificates/private-root.pem"\n';
    await mkdir(directory, { recursive: true });
    await writeFile(file, contents);
    await installService(options);
    expect(await readFile(file, 'utf8')).toBe(contents);
    await installService(options);
    expect(await readFile(file, 'utf8')).toBe(contents);
  });
  it('dispatches lifecycle commands without daemon config through a fake runner', async () => {
    const { options, paths, calls } = await fixture();
    const output = { stdout: '', stderr: '' };
    const io: CliIo = {
      isTTY: false,
      stdout: (text) => {
        output.stdout += text;
      },
      stderr: (text) => {
        output.stderr += text;
      },
    };
    const cli = (args: string[]) =>
      runCli(['service', ...args], {
        env: options.env ?? {},
        io,
        setup: options,
      });

    expect(await cli(['install'])).toBe(0);
    expect(JSON.parse(output.stdout)).toEqual({ unitFile: paths.unitFile, changed: true });
    const unit = await readFile(paths.unitFile, 'utf8');
    expect(unit).toBe(renderUserUnit(paths));
    expect(unit).toContain(`Environment="BOARD_HOME=${dirname(paths.secretsFile)}"`);
    await rm(paths.daemonEntry);
    await rm(paths.secretsFile);
    output.stdout = '';
    expect(await cli(['status'])).toBe(0);
    expect(JSON.parse(output.stdout)).toEqual({
      unit: 'spur-board.service',
      active: 'inactive',
      enabled: 'disabled',
      lingering: false,
    });
    expect(await cli(['restart'])).toBe(0);
    expect(await cli(['uninstall'])).toBe(0);
    expect(output.stderr).toBe('');
    expect(calls.some((call) => call.command === 'loginctl')).toBe(true);
    expect(calls.every((call) => !call.args.includes('enable-linger'))).toBe(true);
    await expect(stat(paths.unitFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports a missing daemon entry before CLI service install has side effects', async () => {
    const { options, paths, calls } = await fixture();
    await rm(paths.daemonEntry);
    const output = { stdout: '', stderr: '' };
    const io: CliIo = {
      isTTY: false,
      stdout: (text) => {
        output.stdout += text;
      },
      stderr: (text) => {
        output.stderr += text;
      },
    };
    expect(
      await runCli(['service', 'install'], { env: options.env ?? {}, io, setup: options }),
    ).toBe(4);
    expect(output.stdout).toBe('');
    expect(output.stderr).toContain('daemon entry is missing or unreadable');
    expect(output.stderr).toContain('error: config:');
    expect(output.stderr).toContain('side effects: none');
    expect(output.stderr).not.toContain('service_start_failed');
    expect(calls).toEqual([]);
    await expect(stat(paths.unitFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports a failed enable --now as a service start failure with the unit applied', async () => {
    const { options, paths } = await fixture();
    const fake = failingStartRunner('enable');
    const result = await runService(['--json', 'service', 'install'], {
      ...options,
      runner: fake.run,
    });

    expect(result.exit).toBe(4);
    expect(result.stdout).toBe('');
    const { error } = JSON.parse(result.stderr) as {
      error: {
        code: string;
        message: string;
        hint: string;
        recovery: { sideEffects: string; action: string };
      };
    };
    expect(error.code).toBe('service_start_failed');
    expect(error.message).toBe(ERRORS.service_start_failed.message);
    expect(error.recovery.sideEffects).toBe('applied');
    expect(error.recovery.action).toContain('journalctl --user -u spur-board.service');
    expect(error.hint).toContain(paths.unitFile);
    expect(error.hint).toContain('enabled');
    expect(error.hint).toContain('activating');
    expect(error.hint).toContain(startFailure);
    expect(error.hint).toContain('journalctl --user -u spur-board.service -n 100');
    expect(await readFile(paths.unitFile, 'utf8')).toBe(renderUserUnit(paths));
    expect(fake.calls).toEqual([
      systemctl('daemon-reload'),
      systemctl('enable', '--now', 'spur-board.service'),
      systemctl('is-active', 'spur-board.service'),
      systemctl('is-enabled', 'spur-board.service'),
    ]);
  });

  it('prints a failed enable --now as applied in the human form', async () => {
    const { options } = await fixture();
    const fake = failingStartRunner('enable');
    const result = await runService(['service', 'install'], { ...options, runner: fake.run });

    expect(result.exit).toBe(4);
    expect(result.stderr).toContain('error: service_start_failed:');
    expect(result.stderr).toContain('side effects: applied');
    expect(result.stderr).not.toContain('error: config:');
    expect(result.stderr).not.toContain('side effects: none');
  });

  it('reports a failed restart after a unit change as a service start failure', async () => {
    const { options, paths } = await fixture();
    await mkdir(dirname(paths.unitFile), { recursive: true });
    await writeFile(paths.unitFile, 'old unit\n');
    const fake = failingStartRunner('restart', true);
    const result = await runService(['--json', 'service', 'install'], {
      ...options,
      runner: fake.run,
    });

    expect(result.exit).toBe(4);
    const { error } = JSON.parse(result.stderr) as {
      error: { code: string; hint: string; recovery: { sideEffects: string } };
    };
    expect(error.code).toBe('service_start_failed');
    expect(error.recovery.sideEffects).toBe('applied');
    expect(error.hint).toContain(paths.unitFile);
    expect(error.hint).toContain('activating');
    expect(error.hint).toContain('enabled');
    expect(fake.calls).toEqual([
      systemctl('daemon-reload'),
      systemctl('is-active', 'spur-board.service'),
      systemctl('enable', '--now', 'spur-board.service'),
      systemctl('restart', 'spur-board.service'),
      systemctl('is-active', 'spur-board.service'),
      systemctl('is-enabled', 'spur-board.service'),
    ]);
  });

  it('reports a failed board service restart as a service start failure', async () => {
    const { options, paths } = await fixture();
    await mkdir(dirname(paths.unitFile), { recursive: true });
    await writeFile(paths.unitFile, renderUserUnit(paths));
    const fake = failingStartRunner('restart');
    const result = await runService(['--json', 'service', 'restart'], {
      ...options,
      runner: fake.run,
    });

    expect(result.exit).toBe(4);
    const { error } = JSON.parse(result.stderr) as {
      error: { code: string; hint: string; recovery: { sideEffects: string } };
    };
    expect(error.code).toBe('service_start_failed');
    expect(error.recovery.sideEffects).toBe('applied');
    expect(error.hint).toContain(startFailure);
    expect(fake.calls).toEqual([
      systemctl('restart', 'spur-board.service'),
      systemctl('is-active', 'spur-board.service'),
      systemctl('is-enabled', 'spur-board.service'),
    ]);
  });

  it('keeps the start failure when the state read-back cannot run', async () => {
    const { options } = await fixture();
    const fake = failingStartRunner('enable');
    const runner: CommandRunner = (command, args) =>
      args.includes('is-active') || args.includes('is-enabled')
        ? Promise.reject(new Error('spawn systemctl EAGAIN'))
        : fake.run(command, args);
    const result = await runService(['--json', 'service', 'install'], { ...options, runner });

    expect(result.exit).toBe(4);
    const { error } = JSON.parse(result.stderr) as {
      error: { code: string; hint: string; recovery: { sideEffects: string } };
    };
    expect(error.code).toBe('service_start_failed');
    expect(error.recovery.sideEffects).toBe('applied');
    expect(error.hint).toContain('is unknown; the service is unknown');
    expect(error.hint).toContain(startFailure);
  });

  it('stops the service through systemctl and throws when the stop fails', async () => {
    const { options, calls } = await fixture();
    await stopService(options);
    expect(calls).toEqual([systemctl('stop', 'spur-board.service')]);

    const failing: CommandRunner = () =>
      Promise.resolve({ exitCode: 1, stdout: '', stderr: 'Failed to stop spur-board.service\n' });
    await expect(stopService({ ...options, runner: failing })).rejects.toThrow(
      'systemctl --user stop spur-board.service failed: Failed to stop spur-board.service',
    );
  });

  it('runs a command with the given environment instead of the inherited one', async () => {
    const result = await runCommand(
      process.execPath,
      ['-p', 'process.env.BOARD_PROBE ?? "unset"'],
      { env: { BOARD_PROBE: 'given' } },
    );
    expect(result).toEqual({ exitCode: 0, stdout: 'given\n', stderr: '' });
    const inherited = await runCommand(process.execPath, [
      '-p',
      'process.env.BOARD_PROBE ?? "unset"',
    ]);
    expect(inherited.stdout).toBe('unset\n');
  });

  it('kills a child that outlives its timeout and reports it as timed out', async () => {
    const result = await runCommand(
      process.execPath,
      ['-e', 'process.stdout.write("started"); setTimeout(() => {}, 20000)'],
      { timeoutMs: 300 },
    );
    expect(result).toMatchObject({ exitCode: 1, stdout: 'started', timedOut: true });
    const quick = await runCommand(process.execPath, ['-p', '1'], { timeoutMs: 10_000 });
    expect(quick).toEqual({ exitCode: 0, stdout: '1\n', stderr: '' });
  });

  it('sends SIGKILL to a timed-out child that ignores SIGTERM', async () => {
    const result = await runCommand(
      process.execPath,
      [
        '-e',
        'process.on("SIGTERM", () => process.stdout.write("term")); process.stdout.write("ready"); setTimeout(() => {}, 20000)',
      ],
      { timeoutMs: 500 },
    );
    expect(result).toMatchObject({ exitCode: 1, stdout: 'readyterm', timedOut: true });
  });

  it('gives the child the lock fd as fd 3, the same open file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'board-run-'));
    const fd = openSync(join(dir, 'update.lock'), 'a');
    try {
      const result = await runCommand(
        process.execPath,
        ['-p', 'require("node:fs").fstatSync(3).ino'],
        { lockFd: fd },
      );
      expect(result.stdout.trim()).toBe(String(fstatSync(fd).ino));
    } finally {
      closeSync(fd);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports a restart without an installed unit as missing, with no side effects', async () => {
    const { options, paths, calls } = await fixture();
    const result = await runService(['service', 'restart'], options);

    expect(result.exit).toBe(4);
    expect(result.stderr).toContain('error: config:');
    expect(result.stderr).toContain(`Unit file ${paths.unitFile} is not installed`);
    expect(result.stderr).toContain('`board service install`');
    expect(result.stderr).toContain('side effects: none');
    expect(result.stderr).not.toContain('service_start_failed');
    expect(calls).toEqual([]);
  });

  it('renders an exact systemd user unit with absolute paths and stop timeout', () => {
    const unit = renderUserUnit({
      nodePath: '/home/user name/bin/node',
      daemonEntry: '/opt/spur board/daemon.ts',
      secretsFile: '/home/user name/.config/spur board/secrets.env',
      unitFile: '/home/user name/.config/systemd/user/spur-board.service',
      environment: ['BOARD_HOME=/home/user name/.config/spur board'],
    });
    expect(unit).not.toContain('network-online.target');
    expect(unit).not.toMatch(/^EnvironmentFile=/m);
    expect(unit).toMatchInlineSnapshot(`
      "[Unit]
      Description=spur-board daemon

      [Service]
      ExecStart="/home/user name/bin/node" "/opt/spur board/daemon.ts"
      Environment="BOARD_HOME=/home/user name/.config/spur board"
      Type=notify
      NotifyAccess=all
      WatchdogSec=180000ms
      Restart=on-failure
      RestartSec=5s
      TimeoutStopSec=15s
      UMask=0077

      [Install]
      WantedBy=default.target
      "
    `);
  });

  it.skipIf(systemdAnalyzeMissing)(
    'passes systemd-analyze verify for paths with spaces',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'board-service-verify-'));
      temporaryDirectories.push(root);
      await mkdir(join(root, 'node bin'));
      await mkdir(join(root, 'unit dir'));
      const nodePath = join(root, 'node bin', 'node');
      await symlink(process.execPath, nodePath);
      const boardHome = join(root, 'board config');
      const unitFile = join(root, 'unit dir', 'spur-board.service');
      const unit = renderUserUnit({
        nodePath,
        daemonEntry: join(root, 'package with spaces', 'daemon.ts'),
        secretsFile: join(boardHome, 'secrets.env'),
        unitFile,
        environment: [`BOARD_HOME=${boardHome}`],
      });
      expect(await systemdVerifyFindings(unitFile, unit)).toEqual([]);

      const environmentLine = `Environment="BOARD_HOME=${boardHome}"\n`;
      expect(unit).toContain(environmentLine);
      const control = unit.replace(
        environmentLine,
        `${environmentLine}EnvironmentFile="${join(boardHome, 'secrets.env')}"\n`,
      );
      expect((await systemdVerifyFindings(unitFile, control)).length).toBeGreaterThan(0);
    },
  );

  it('installs once, reloads only when the unit changes, and starts through the fake runner', async () => {
    const { options, paths, calls } = await fixture();
    expect(await installService(options)).toEqual({ unitFile: paths.unitFile, changed: true });
    expect(await readFile(paths.unitFile, 'utf8')).toBe(renderUserUnit(paths));
    expect(calls).toEqual([
      { command: 'systemctl', args: ['--user', 'daemon-reload'] },
      { command: 'systemctl', args: ['--user', 'enable', '--now', 'spur-board.service'] },
    ]);
    calls.length = 0;
    expect(await installService(options)).toEqual({ unitFile: paths.unitFile, changed: false });
    expect(calls).toEqual([
      { command: 'systemctl', args: ['--user', 'enable', '--now', 'spur-board.service'] },
    ]);
  });

  it('passes the chosen XDG config and data paths to the daemon', async () => {
    const { root, options } = await fixture();
    const configHome = join(root, 'alternate config');
    const dataHome = join(root, 'alternate data');
    const env = { XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: dataHome };
    const custom = { ...options, env };
    const paths = servicePaths(custom);
    await mkdir(join(configHome, 'spur-board'), { recursive: true });
    await writeFile(paths.secretsFile, 'BOARD_TOKEN=secret\n', { mode: 0o600 });

    await installService(custom);
    const unit = await readFile(paths.unitFile, 'utf8');
    expect(unit).toContain(`Environment="XDG_CONFIG_HOME=${configHome}"`);
    expect(unit).toContain(`Environment="XDG_DATA_HOME=${dataHome}"`);
    expect(unit).not.toContain('Environment="BOARD_HOME=');
  });

  it('resolves default unit and secrets paths under the harness root, not the real home', () => {
    // The harness points TMPDIR at <root>/tmp (packages/testkit/src/global-setup.ts).
    const root = `${dirname(tmpdir())}/`;
    expect(root).toMatch(/\/spur-board-test-[^/]+\/$/);
    // The real paths servicePaths gives for the passwd home with no XDG or BOARD_HOME override.
    // A home-prefix check would fail when the outer TMPDIR sits under the home.
    const realConfig = join(userInfo().homedir, '.config');
    const paths = servicePaths();
    for (const path of [paths.unitFile, paths.secretsFile]) {
      expect(path.startsWith(root), path).toBe(true);
    }
    expect(paths.unitFile).not.toBe(join(realConfig, 'systemd', 'user', 'spur-board.service'));
    expect(paths.secretsFile).not.toBe(join(realConfig, 'spur-board', 'secrets.env'));
  });

  it('restarts an already active service after changing its unit', async () => {
    const { options, paths, calls } = await fixture(true);
    await mkdir(dirname(paths.unitFile), { recursive: true });
    await writeFile(paths.unitFile, 'old unit\n');

    expect(await installService(options)).toEqual({ unitFile: paths.unitFile, changed: true });
    expect(calls).toEqual([
      { command: 'systemctl', args: ['--user', 'daemon-reload'] },
      { command: 'systemctl', args: ['--user', 'is-active', 'spur-board.service'] },
      { command: 'systemctl', args: ['--user', 'enable', '--now', 'spur-board.service'] },
      { command: 'systemctl', args: ['--user', 'restart', 'spur-board.service'] },
    ]);
  });

  it('rejects missing, directory-valued, and unreadable daemon entries before side effects', async () => {
    for (const kind of ['missing', 'directory', 'unreadable'] as const) {
      const { options, paths, calls } = await fixture();
      if (kind === 'missing') await rm(paths.daemonEntry);
      if (kind === 'directory') {
        await rm(paths.daemonEntry);
        await mkdir(paths.daemonEntry);
      }
      if (kind === 'unreadable') await chmod(paths.daemonEntry, 0o000);
      await expect(installService(options)).rejects.toThrow(
        'daemon entry is missing or unreadable',
      );
      await expect(stat(paths.unitFile)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(calls).toEqual([]);
    }
  });

  it('rejects a readable but non-executable Node file before service changes', async () => {
    const { options, paths, calls } = await fixture();
    await chmod(paths.nodePath, 0o600);
    await expect(installService(options)).rejects.toThrow(
      'Node executable is missing, unreadable, or not executable',
    );
    await expect(stat(paths.unitFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(calls).toEqual([]);
  });

  it('requires a mode 0600 secrets file before writing or starting', async () => {
    const { options, paths, calls } = await fixture();
    await chmod(paths.secretsFile, 0o620);
    await expect(installService(options)).rejects.toThrow('Secrets file must exist');
    await expect(stat(paths.unitFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(calls).toEqual([]);
  });

  it('reports state and lingering, then restarts and uninstalls after install files disappear', async () => {
    const { options, paths, calls } = await fixture();
    await installService(options);
    calls.length = 0;
    await rm(paths.daemonEntry);
    await rm(paths.secretsFile);

    expect(await statusService(options)).toEqual({
      active: 'inactive',
      enabled: 'disabled',
      lingering: false,
    });
    await restartService(options);
    expect(await uninstallService(options)).toEqual({ changed: true });
    expect(calls).toEqual([
      { command: 'systemctl', args: ['--user', 'is-active', 'spur-board.service'] },
      { command: 'systemctl', args: ['--user', 'is-enabled', 'spur-board.service'] },
      {
        command: 'loginctl',
        args: ['show-user', 'operator', '--property=Linger', '--value'],
      },
      { command: 'systemctl', args: ['--user', 'restart', 'spur-board.service'] },
      { command: 'systemctl', args: ['--user', 'disable', '--now', 'spur-board.service'] },
      { command: 'systemctl', args: ['--user', 'daemon-reload'] },
    ]);
    expect(calls.every((call) => !call.args.includes('enable-linger'))).toBe(true);
    await expect(stat(paths.unitFile)).rejects.toMatchObject({ code: 'ENOENT' });
    calls.length = 0;
    expect(await uninstallService(options)).toEqual({ changed: false });
    expect(calls).toEqual([]);
  });

  it('stops before enabling the unit when http.port is held', async () => {
    const server = await holder({});
    try {
      const ss = `LISTEN 0 511 127.0.0.1:${String(server.port)} 0.0.0.0:* users:(("spur-web",pid=4242,fd=21))\n`;
      const { options, paths, calls } = await fixture(false, ss);
      await writeConfig(options, server.port);
      const output = { stdout: '', stderr: '' };
      const io: CliIo = {
        isTTY: false,
        stdout: (text) => {
          output.stdout += text;
        },
        stderr: (text) => {
          output.stderr += text;
        },
      };
      expect(
        await runCli(['service', 'install'], {
          env: options.env ?? {},
          io,
          setup: { ...options, bind: bindLoopback },
        }),
      ).toBe(4);
      expect(output.stdout).toBe('');
      expect(output.stderr).toContain(`Port ${String(server.port)} (http.port)`);
      expect(output.stderr).toContain('spur-web (pid 4242)');
      expect(calls).toEqual([
        { command: 'ss', args: ['-ltnp', `sport = :${String(server.port)}`] },
      ]);
      await expect(stat(paths.unitFile)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await server.close();
    }
  });

  it('proceeds when a board daemon holds http.port', async () => {
    const server = await holder({ 'x-board-instance': randomUUID() });
    try {
      const { options, paths, calls } = await fixture();
      await writeConfig(options, server.port);
      expect(await installService({ ...options, bind: bindLoopback })).toEqual({
        unitFile: paths.unitFile,
        changed: true,
      });
      expect(calls).toEqual([
        { command: 'systemctl', args: ['--user', 'daemon-reload'] },
        { command: 'systemctl', args: ['--user', 'enable', '--now', 'spur-board.service'] },
      ]);
    } finally {
      await server.close();
    }
  });

  it('skips the probe for http.port 0', async () => {
    const { options, paths } = await fixture();
    await writeConfig(options, 0);
    const bind = () => Promise.reject(new Error('port 0 is never probed'));
    expect(await installService({ ...options, bind })).toEqual({
      unitFile: paths.unitFile,
      changed: true,
    });
  });

  it.each([undefined, 'http: ['])(
    'probes the default port when config.yaml is missing or invalid (%s)',
    async (text) => {
      const { options, paths } = await fixture();
      const boardHome = options.env?.['BOARD_HOME'];
      if (boardHome === undefined) throw new Error('fixture has no BOARD_HOME');
      if (text !== undefined) await writeFile(join(boardHome, 'config.yaml'), text);
      const ports: number[] = [];
      const bind = (port: number) => {
        ports.push(port);
        return Promise.resolve(null);
      };
      expect(await installService({ ...options, bind })).toEqual({
        unitFile: paths.unitFile,
        changed: true,
      });
      expect(ports).toEqual([DEFAULT_HTTP_PORT]);
    },
  );
});

/**
 * Writes the update state an updater leaves before its `service install` child, and a package
 * root whose `package.json` holds `running`; returns that root. `state` null writes no file, a
 * string writes it as is.
 */
async function updateInProgress(
  root: string,
  options: ServiceOptions,
  state: { status?: string; from?: string; to?: string } | string | null,
  running: string,
): Promise<string> {
  const boardHome = options.env?.['BOARD_HOME'];
  if (boardHome === undefined) throw new Error('fixture has no BOARD_HOME');
  const packageRoot = join(root, 'package');
  await mkdir(packageRoot);
  await writeFile(
    join(packageRoot, 'package.json'),
    JSON.stringify({ name: 'spur-board', version: running }),
  );
  if (state === null) return packageRoot;
  const updateDir = join(boardHome, 'update');
  await mkdir(updateDir);
  const full = {
    schema: 1,
    status: 'in-progress',
    from: '1.30.0',
    to: '1.35.0',
    startedAt: '2026-12-01T10:00:00.000Z',
    finishedAt: null,
    prefix: join(root, 'prefix'),
    packageRoot,
    snapshot: join(updateDir, 'package-1.30.0'),
    dbFile: join(boardHome, 'board.sqlite'),
    dbBackup: join(updateDir, 'db', 'board-1.30.0.sqlite'),
    reason: null,
    ...(typeof state === 'string' ? {} : state),
  };
  await writeFile(
    join(updateDir, 'state.json'),
    typeof state === 'string' ? state : JSON.stringify(full),
  );
  return packageRoot;
}

describe('service install during an update', () => {
  it('refuses service install during an update from a release older than 1.34.0', async () => {
    const { root, options, paths, calls } = await fixture();
    const packageRoot = await updateInProgress(root, options, {}, '1.35.0');
    const result = await runService(['--json', 'service', 'install'], { ...options, packageRoot });

    expect(result.exit).toBe(4);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim().split('\n')).toHaveLength(1);
    const { error } = JSON.parse(result.stderr) as {
      error: { code: string; message: string; hint: string; recovery: { sideEffects: string } };
    };
    expect(error.code).toBe('update_source_too_old');
    expect(error.message).toBe(ERRORS.update_source_too_old.message);
    expect(error.recovery.sideEffects).toBe('none');
    expect(error.hint).toMatch(/^[\x20-\x7e]+$/);
    expect(error.hint).toContain('from 1.30.0 to 1.35.0');
    expect(error.hint).toContain('older than 1.34.0');
    expect(error.hint).toContain('rollback keeps no copy');
    expect(error.hint).toContain('Run `board update 1.34.0` first, then `board update 1.35.0`.');
    expect(error.hint).toContain(
      'run `board rollback` first, which prints what a rollback loses before it changes anything, and run `board rollback --yes` only after reading that.',
    );
    expect(error.hint).toContain(
      'Before you update again, move any database copy the rollback names out of update/db/, which the older updater empties.',
    );
    expect(calls).toEqual([]);
    await expect(stat(paths.unitFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['1.34.0', '1.35.0'])(
    'installs when an updater of %s runs it as a child, and keeps the marker out of the unit',
    async (marker) => {
      const { root, options, paths, calls } = await fixture();
      const packageRoot = await updateInProgress(root, options, {}, '1.35.0');
      const env = { ...options.env, BOARD_UPDATER_CHILD: marker };
      const result = await runService(['--json', 'service', 'install'], {
        ...options,
        env,
        packageRoot,
      });

      expect(result.exit, result.stderr).toBe(0);
      expect(calls).toEqual([
        systemctl('daemon-reload'),
        systemctl('enable', '--now', 'spur-board.service'),
      ]);
      expect(await readFile(paths.unitFile, 'utf8')).not.toContain('BOARD_UPDATER_CHILD');
    },
  );

  it.each([
    ['below the minimum', '1.33.0'],
    ['empty', ''],
    ['the old fixed value', '1'],
    ['not a version', 'yes'],
  ])('refuses when the updater marker is %s', async (_, marker) => {
    const { root, options, paths, calls } = await fixture();
    const packageRoot = await updateInProgress(root, options, {}, '1.35.0');
    const env = { ...options.env, BOARD_UPDATER_CHILD: marker };
    const result = await runService(['--json', 'service', 'install'], {
      ...options,
      env,
      packageRoot,
    });

    expect(result.exit).toBe(4);
    expect((JSON.parse(result.stderr) as { error: { code: string } }).error.code).toBe(
      'update_source_too_old',
    );
    expect(calls).toEqual([]);
    await expect(stat(paths.unitFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['from 1.34.0', { from: '1.34.0' }, '1.35.0'],
    ['from 1.35.0', { from: '1.35.0', to: '1.36.0' }, '1.36.0'],
    ['missing', null, '1.35.0'],
    ['for 1.36.0 while 1.35.0 runs', { to: '1.36.0' }, '1.35.0'],
    ['succeeded', { status: 'succeeded' }, '1.35.0'],
    ['rolled-back', { status: 'rolled-back' }, '1.35.0'],
    ['rollback-failed', { status: 'rollback-failed' }, '1.35.0'],
    ['to 1.34.0', { to: '1.34.0' }, '1.34.0'],
    ['corrupt', '{"status":"in-progress",', '1.35.0'],
  ] as const)('installs as before when the update state is %s', async (_, state, running) => {
    const { root, options, paths, calls } = await fixture();
    const packageRoot = await updateInProgress(root, options, state, running);
    const result = await runService(['--json', 'service', 'install'], { ...options, packageRoot });

    expect(result.exit, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({ unitFile: paths.unitFile, changed: true });
    expect(calls).toEqual([
      systemctl('daemon-reload'),
      systemctl('enable', '--now', 'spur-board.service'),
    ]);
  });
});
