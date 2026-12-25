import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TestCase, TestModule, Vitest } from 'vitest/node';
import ProgressReporter, { describeProgress } from '../src/progress-reporter.ts';

const repository = resolve(import.meta.dirname, '../../..');
const reader = join(repository, 'packages/testkit/src/progress-reporter.ts');

function write(root: string, name: string, content: string): void {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** The test's env without `STAND_OUTCOME`, which changes the reader's exit code. */
function withoutOutcome(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env['STAND_OUTCOME'];
  return env;
}

const jsonl = (...events: object[]): string => events.map((e) => `${JSON.stringify(e)}\n`).join('');

const collected = {
  event: 'collected',
  module: '/repo/a.test.ts',
  tests: [
    { id: 't1', name: 'kept > passes' },
    { id: 't2', name: 'kept > waits' },
    { id: 't3', name: 'kept > after' },
    { id: 't4', name: 'top' },
  ],
};

describe('describeProgress', () => {
  it('names the running test and groups the not started ones, skipping a torn last line', () => {
    const text =
      jsonl(
        { event: 'start' },
        { event: 'queued', module: '/repo/a.test.ts' },
        collected,
        { event: 'ready', id: 't1', t: 1_000 },
        { event: 'result', id: 't1', state: 'passed' },
        { event: 'ready', id: 't2', t: 2_000 },
      ) + '{"event":"res';
    const report = describeProgress(text, 47_400);
    expect(report.unfinished).toBe(true);
    expect(report.lines).toEqual([
      'running (45s): kept > waits',
      'not started: kept - 1 tests',
      'not started: (top level) - 1 tests',
      'vitest: the run did not end - 1 running, 2 not started, 1 passed, 0 failed of 4 planned',
    ]);
    expect(report.summary).toContain('- running (45s): kept > waits\n');
    expect(report.summary).toContain('<details><summary>Not started (2)</summary>');
    expect(report.summary).toContain('- kept > after\n');
  });

  it('counts a queued file that was never collected as unfinished', () => {
    const report = describeProgress(jsonl({ event: 'queued', module: '/repo/b.test.ts' }), 0);
    expect(report.unfinished).toBe(true);
    expect(report.lines).toContain('not collected: /repo/b.test.ts');
    expect(report.lines.at(-1)).toContain('1 file(s) not collected of 0 planned');
  });

  it('reports a run whose planned tests all finished', () => {
    const results = ['t1', 't2', 't3', 't4'].map((id, i) => ({
      event: 'result',
      id,
      state: ['passed', 'failed', 'skipped', 'passed'][i],
    }));
    const report = describeProgress(jsonl(collected, ...results, { event: 'end' }), 0);
    expect(report).toEqual({
      unfinished: false,
      lines: ['vitest: all 4 planned tests finished'],
      summary: '',
    });
  });
});

describe('progress-reporter.ts CLI', () => {
  const run = (file: string, env: Record<string, string> = {}) => {
    const root = mkdtempSync(join(tmpdir(), 'progress-cli-'));
    try {
      const summary = join(root, 'summary.md');
      const inherited = withoutOutcome();
      const result = spawnSync(process.execPath, [reader, file], {
        cwd: root,
        env: { ...inherited, GITHUB_STEP_SUMMARY: summary, ...env },
        encoding: 'utf8',
      });
      return { ...result, summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '' };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it('notes a missing file and exits 0', () => {
    const result = run(join(tmpdir(), 'no-such-progress.jsonl'));
    expect(result.stdout).toContain('the run wrote no progress');
    expect(result.status).toBe(0);
  });

  it('lists the unfinished tests of a cancelled run and exits 0', () => {
    const root = mkdtempSync(join(tmpdir(), 'progress-file-'));
    try {
      write(root, 'p.jsonl', jsonl(collected));
      const result = run(join(root, 'p.jsonl'), { STAND_OUTCOME: 'cancelled' });
      expect(result.stdout).toContain('not started: kept - 3 tests');
      expect(result.summary).toContain('- top');
      expect(result.status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ProgressReporter', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  const vitest = (root: string) => ({ config: { root } }) as unknown as Vitest;
  const test = { id: 't', fullName: 'a > b', options: { mode: 'run' } };
  const module = {
    moduleId: '/repo/a.test.ts',
    children: {
      *allTests() {
        yield test;
        yield { id: 's', fullName: 'other', options: { mode: 'skip' } };
      },
    },
  } as unknown as TestModule;
  const testCase = { ...test, result: () => ({ state: 'passed' }) } as unknown as TestCase;
  const drive = (reporter: ProgressReporter, root: string): void => {
    reporter.onInit(vitest(root));
    reporter.onTestModuleQueued(module);
    reporter.onTestModuleCollected(module);
    reporter.onTestCaseReady(testCase);
    reporter.onTestCaseResult(testCase);
    reporter.onTestRunEnd([], [], 'passed');
  };

  it('creates the missing parent directory of a relative file', () => {
    const root = mkdtempSync(join(tmpdir(), 'progress-reporter-'));
    try {
      drive(new ProgressReporter({ file: 'reports/p.jsonl' }), root);
      const lines = readFileSync(join(root, 'reports/p.jsonl'), 'utf8').trim().split('\n');
      expect(JSON.parse(lines[0] ?? '')).toEqual({ event: 'start' });
      expect(lines.map((l) => (JSON.parse(l) as { event: string }).event)).toEqual([
        'start',
        'queued',
        'collected',
        'ready',
        'result',
        'end',
      ]);
      expect(lines[2]).toContain('"tests":[{"id":"t","name":"a > b"}]');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('prints one stderr line on a write error and then stays silent', () => {
    const root = mkdtempSync(join(tmpdir(), 'progress-reporter-'));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      writeFileSync(join(root, 'plain'), '');
      expect(() => {
        drive(new ProgressReporter({ file: join(root, 'plain/p.jsonl') }), root);
      }).not.toThrow();
      expect(stderr.mock.calls.map(([text]) => String(text))).toEqual([
        expect.stringMatching(/^progress-reporter: cannot write .*progress is off for this run\n$/),
      ]);
      expect(readdirSync(root)).toEqual(['plain']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does nothing without a file', () => {
    const root = mkdtempSync(join(tmpdir(), 'progress-reporter-'));
    vi.stubEnv('TEST_PROGRESS_FILE', undefined);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      drive(new ProgressReporter(), root);
      expect(readdirSync(root)).toEqual([]);
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

interface Collected {
  event: string;
  id?: string;
  tests?: { id: string; name: string }[];
}

/** Whether the progress file records that the test named `name` started. */
function started(file: string, name: string): boolean {
  if (!existsSync(file)) return false;
  const events = readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.endsWith('}'))
    .map((l) => JSON.parse(l) as Collected);
  const id = events.flatMap((e) => e.tests ?? []).find((t) => t.name === name)?.id;
  return id !== undefined && events.some((e) => e.event === 'ready' && e.id === id);
}

describe('SIGKILL to a test run', () => {
  it('leaves a progress file that names the running and not started tests', async () => {
    const root = mkdtempSync(join(tmpdir(), 'progress-reporter-'));
    try {
      write(root, 'package.json', '{"type":"module"}');
      cpSync(join(repository, 'vitest.config.ts'), join(root, 'vitest.config.ts'));
      cpSync(join(repository, 'packages/testkit/src'), join(root, 'packages/testkit/src'), {
        recursive: true,
      });
      symlinkSync(join(repository, 'node_modules'), join(root, 'node_modules'), 'dir');
      // The global setup builds web assets with packages/web's vite; a stub keeps it instant.
      write(
        root,
        'packages/web/node_modules/vite/bin/vite.js',
        `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const outDir = process.argv[process.argv.indexOf('--outDir') + 1];
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'index.html'), 'assets');
`,
      );
      write(
        root,
        'packages/cli/test/cut.test.ts',
        `
import { describe, it } from 'vitest';
describe('kept', () => {
  it('passes', () => {});
  it('waits', async () => {
    await new Promise((done) => setTimeout(done, 30_000));
  }, 60_000);
  it('after', () => {});
});
describe('other', () => {
  it('is filtered out', () => {});
});
`,
      );
      const progress = join(root, 'reports/progress.jsonl');
      const inherited = withoutOutcome();
      const vitestRun = spawn(
        process.execPath,
        [
          join(repository, 'node_modules/vitest/vitest.mjs'),
          'run',
          '--project',
          'unit',
          '-t',
          '^kept > ',
        ],
        {
          cwd: root,
          detached: true,
          env: {
            ...inherited,
            GITHUB_ACTIONS: 'false',
            TEST_PROGRESS_FILE: 'reports/progress.jsonl',
          },
          stdio: 'ignore',
        },
      );
      const pid = vitestRun.pid;
      if (pid === undefined) throw new Error('vitest did not start');
      try {
        await vi.waitFor(
          () => {
            expect(started(progress, 'kept > waits')).toBe(true);
          },
          { timeout: 20_000, interval: 50 },
        );
      } finally {
        process.kill(-pid, 'SIGKILL');
      }
      const summary = join(root, 'summary.md');
      const result = spawnSync(process.execPath, [reader, 'reports/progress.jsonl'], {
        cwd: root,
        env: { ...inherited, GITHUB_STEP_SUMMARY: summary },
        encoding: 'utf8',
      });
      expect(result.stdout).toMatch(/^running \(\d+s\): kept > waits$/m);
      expect(result.stdout).toContain('not started: kept - 1 tests\n');
      expect(result.stdout).toContain('1 running, 1 not started, 1 passed, 0 failed of 3 planned');
      expect(result.stdout).not.toContain('other');
      expect(readFileSync(summary, 'utf8')).toContain('- kept > after\n');
      expect(result.status).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
