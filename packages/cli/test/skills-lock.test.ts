import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli, type CliIo } from '../src/cli.ts';
import type { InstallLockTimings } from '../src/install-lock.ts';
import { installSkills } from '../src/skills.ts';
import { skillPackage } from './support/skill-package.ts';

/**
 * Child install: argv is the absolute path of skills.ts and a JSON setup. It prints `started`
 * right before installSkills and `holding` on its first copy. With `gate`, every copy then waits
 * for that file asynchronously, so the lock heartbeat keeps running. It prints the number of
 * changed copies at the end.
 */
const HOLDER = `
import { access, cp } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
const [skillsPath, raw] = process.argv.slice(1);
const setup = JSON.parse(raw);
const { installSkills } = await import(skillsPath);
let first = true;
process.stdout.write('started\\n');
const { results } = await installSkills({
  home: setup.home,
  packageRoot: setup.packageRoot,
  env: {},
  lock: setup.lock,
  copySkill: async (source, destination) => {
    if (first) {
      first = false;
      process.stdout.write('holding\\n');
    }
    await cp(source, destination, { recursive: true });
    while (setup.gate) {
      try {
        await access(setup.gate);
        break;
      } catch {
        await sleep(20);
      }
    }
  },
});
process.stdout.write(String(results.filter((result) => result.changed).length) + '\\n');
`;

const temporaryDirectories: string[] = [];
const children: ChildProcess[] = [];
const agents = ['.claude', '.codex'] as const;
const names = ['spur-board', 'spur-board-setup'] as const;

beforeEach(() => {
  vi.stubEnv('CODEX_HOME', '');
  vi.stubEnv('XDG_STATE_HOME', '');
});

afterEach(async () => {
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((done) => child.once('exit', done));
      child.kill('SIGKILL');
      await exited;
    }),
  );
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true })));
  vi.unstubAllEnvs();
});

function stateDir(home: string): string {
  return join(home, '.local', 'state', 'spur-board');
}

interface Holder {
  child: ChildProcess;
  line: (text: string) => Promise<void>;
  exit: Promise<{ code: number | null; stdout: string; stderr: string }>;
}

function startHolder(
  root: string,
  setup: { home: string; packageRoot: string; gate?: string; lock?: Partial<InstallLockTimings> },
): Holder {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      HOLDER,
      fileURLToPath(new URL('../src/skills.ts', import.meta.url)),
      JSON.stringify(setup),
    ],
    { env: { PATH: join(root, 'no-bin'), TMPDIR: tmpdir() }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  children.push(child);
  let stdout = '';
  let stderr = '';
  const waiters: { text: string; done: () => void }[] = [];
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
    for (const waiter of waiters.filter(({ text }) => stdout.split('\n').includes(text)))
      waiter.done();
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const exit = new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
    child.once('close', (code) => {
      done({ code, stdout, stderr });
    });
  });
  const line = (text: string) =>
    new Promise<void>((done, fail) => {
      if (stdout.split('\n').includes(text)) done();
      else waiters.push({ text, done });
      void exit.then((result) => {
        fail(new Error(`holder exited before ${text}: ${JSON.stringify(result)}`));
      });
    });
  return { child, line, exit };
}

async function lockLeftovers(home: string): Promise<string[]> {
  return (await readdir(stateDir(home))).filter((name) => name !== 'skills-install.lock');
}

async function expectCleanCopies(home: string): Promise<void> {
  for (const agent of agents) {
    expect((await readdir(join(home, agent, 'skills'))).sort()).toEqual([...names].sort());
    for (const name of names) {
      expect((await readdir(join(home, agent, 'skills', name))).sort()).toEqual([
        '.spur-board-install.json',
        'SKILL.md',
      ]);
    }
  }
}

function changed(install: { results: { changed: boolean }[] }): number {
  return install.results.filter((result) => result.changed).length;
}

describe('skills install lock', () => {
  it('installs and updates without flock on PATH', async () => {
    const { root, home, packageRoot } = await skillPackage(
      'board-skills-lock-',
      temporaryDirectories,
    );
    const empty = join(root, 'no-bin');
    await mkdir(empty);
    vi.stubEnv('PATH', empty);
    const run = async () => {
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
      const code = await runCli(['skills', 'install'], {
        env: {},
        io,
        setup: { home, packageRoot },
      });
      return { code, ...output };
    };

    for (const version of ['1.2.3', '2.0.0']) {
      await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ version }));
      const { code, stdout, stderr } = await run();
      expect(stderr).toBe('');
      expect(code).toBe(0);
      const results = JSON.parse(stdout) as { changed: boolean }[];
      expect(results.filter((result) => result.changed)).toHaveLength(4);
    }
  });

  it('a second process waits while the first holds the lock', async () => {
    const { root, home, packageRoot } = await skillPackage(
      'board-skills-lock-',
      temporaryDirectories,
    );
    const gate = join(root, 'gate');
    const first = startHolder(root, { home, packageRoot, gate });
    await first.line('holding');
    const second = startHolder(root, { home, packageRoot });
    await second.line('started');
    await new Promise((done) => setTimeout(done, 300));
    expect(second.child.exitCode).toBeNull();

    await writeFile(gate, '');
    const [a, b] = await Promise.all([first.exit, second.exit]);
    expect(a).toMatchObject({ code: 0, stdout: 'started\nholding\n4\n' });
    expect(b).toMatchObject({ code: 0, stdout: 'started\n0\n' });
    await expectCleanCopies(home);
    expect(await lockLeftovers(home)).toEqual([]);
  });

  it('takes the lock after a killed install once its marker is stale', async () => {
    const { root, home, packageRoot } = await skillPackage(
      'board-skills-lock-',
      temporaryDirectories,
    );
    const holder = startHolder(root, { home, packageRoot, gate: join(root, 'never') });
    await holder.line('holding');
    expect(await lockLeftovers(home)).toEqual(['skills-install.lock.held']);
    const exited = new Promise((done) => holder.child.once('exit', done));
    holder.child.kill('SIGKILL');
    await exited;

    const t0 = performance.now();
    const install = await installSkills({
      home,
      packageRoot,
      env: {},
      lock: { staleMs: 500, heartbeatMs: 50, pollMs: 20, waitMs: 10_000 },
    });
    const elapsed = performance.now() - t0;

    expect(changed(install)).toBe(4);
    expect(elapsed).toBeGreaterThanOrEqual(500);
    expect(await lockLeftovers(home)).toEqual([]);
    expect((await stat(join(stateDir(home), 'skills-install.lock'))).isFile()).toBe(true);
    await expectCleanCopies(home);
  });

  it('a stale marker, two waiters: one breaks it and one installs', async () => {
    const { home, packageRoot } = await skillPackage('board-skills-lock-', temporaryDirectories);
    await mkdir(stateDir(home), { recursive: true });
    await writeFile(
      join(stateDir(home), 'skills-install.lock.held'),
      '00000000-0000-4000-8000-000000000000 000000000007\n',
    );
    const options = {
      home,
      packageRoot,
      env: {},
      lock: { staleMs: 300, heartbeatMs: 50, pollMs: 10 },
    };

    const installs = await Promise.all([installSkills(options), installSkills(options)]);

    expect(installs.map(changed).sort()).toEqual([0, 4]);
    expect(await lockLeftovers(home)).toEqual([]);
    await expectCleanCopies(home);
  });

  it('gives up on a live holder whose heartbeat advances', async () => {
    const { root, home, packageRoot } = await skillPackage(
      'board-skills-lock-',
      temporaryDirectories,
    );
    const holder = startHolder(root, {
      home,
      packageRoot,
      gate: join(root, 'never'),
      lock: { heartbeatMs: 50 },
    });
    await holder.line('holding');

    await expect(
      installSkills({
        home,
        packageRoot,
        env: {},
        lock: { staleMs: 1000, heartbeatMs: 50, pollMs: 20, waitMs: 2500 },
      }),
    ).rejects.toThrow(/Could not lock skill installation/);

    expect(holder.child.exitCode).toBeNull();
    expect(existsSync(join(stateDir(home), 'skills-install.lock.held'))).toBe(true);
  });

  it('rejects lock timings that let a waiter break a live holder', async () => {
    const { home, packageRoot } = await skillPackage('board-skills-lock-', temporaryDirectories);
    for (const lock of [{ staleMs: 300, pollMs: 10 }, { heartbeatMs: 0 }]) {
      const install = installSkills({ home, packageRoot, env: {}, lock });
      await expect(install).rejects.toThrow(RangeError);
      await expect(install).rejects.toThrow(/heartbeatMs \* 2 \+ pollMs <= staleMs/);
      expect(existsSync(join(stateDir(home), 'skills-install.lock'))).toBe(false);
      expect(existsSync(join(stateDir(home), 'skills-install.lock.held'))).toBe(false);
      expect(existsSync(join(home, '.claude', 'skills', 'spur-board'))).toBe(false);
      expect(existsSync(join(home, '.codex', 'skills', 'spur-board'))).toBe(false);
    }

    const install = await installSkills({
      home,
      packageRoot,
      env: {},
      lock: { heartbeatMs: 50, pollMs: 10, staleMs: 110 },
    });
    expect(changed(install)).toBe(4);
  });
});
