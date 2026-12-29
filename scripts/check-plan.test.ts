import { describe, expect, it } from 'vitest';
import { runSteps, statusLine } from './check.ts';
import {
  parseCheckArgs,
  parseNameStatus,
  parseOnly,
  planCheck,
  resolveBase,
} from './check-plan.ts';

describe('resolveBase', () => {
  const facts = {
    insideWorkTree: true,
    headExists: true,
    originMainMergeBase: 'aaa',
    mainMergeBase: 'bbb',
  };

  it('runs everything outside a git work tree', () => {
    expect(resolveBase({ ...facts, insideWorkTree: false })).toEqual({
      kind: 'full',
      reason: 'not a git repository',
    });
  });

  it('runs everything on an unborn HEAD', () => {
    expect(resolveBase({ ...facts, headExists: false })).toEqual({
      kind: 'full',
      reason: 'no commits yet',
    });
  });

  it('prefers origin/main', () => {
    expect(resolveBase(facts)).toEqual({ kind: 'base', ref: 'origin/main', sha: 'aaa' });
  });

  it('falls back to main', () => {
    expect(resolveBase({ ...facts, originMainMergeBase: null })).toEqual({
      kind: 'base',
      ref: 'main',
      sha: 'bbb',
    });
  });

  it('runs everything without a base ref', () => {
    expect(resolveBase({ ...facts, originMainMergeBase: null, mainMergeBase: null })).toEqual({
      kind: 'full',
      reason: 'no base ref',
    });
  });
});

describe('parseNameStatus', () => {
  it('marks only D as deleted', () => {
    expect(parseNameStatus('M\0a.ts\0A\0b.ts\0D\0c.ts\0')).toEqual([
      { path: 'a.ts', deleted: false },
      { path: 'b.ts', deleted: false },
      { path: 'c.ts', deleted: true },
    ]);
  });

  it('reads a --no-renames rename as D plus A', () => {
    expect(parseNameStatus('D\0old.ts\0A\0new.ts\0')).toEqual([
      { path: 'old.ts', deleted: true },
      { path: 'new.ts', deleted: false },
    ]);
  });

  it('reads a rename entry with two paths', () => {
    expect(parseNameStatus('R100\0old\0new\0M\0after.ts\0')).toEqual([
      { path: 'old', deleted: true },
      { path: 'new', deleted: false },
      { path: 'after.ts', deleted: false },
    ]);
  });

  it('reads a copy entry as the new path only', () => {
    expect(parseNameStatus('C100\0src\0new\0')).toEqual([{ path: 'new', deleted: false }]);
  });

  it('keeps tabs, newlines and a trailing space in a path', () => {
    expect(parseNameStatus('M\0a b.ts \0A\0tab\tand\nnewline.ts\0')).toEqual([
      { path: 'a b.ts ', deleted: false },
      { path: 'tab\tand\nnewline.ts', deleted: false },
    ]);
  });
});

describe('planCheck', () => {
  const packageDirs = ['packages/contracts', 'packages/testkit'];
  const everything = { formatFiles: ['.'], lintFiles: ['.'], packageDirs, agents: true };

  it('runs everything with --full', () => {
    expect(planCheck({ full: true, changed: [], packageDirs })).toEqual({
      mode: 'full',
      reason: '--full',
      ...everything,
    });
  });

  it.each([
    '.gitignore',
    'pnpm-lock.yaml',
    'tsconfig.base.json',
    'scripts/check.ts',
    'packages/skills/spur-board/SKILL.md',
    'knip.json',
  ])('runs everything when %s changes', (path) => {
    expect(
      planCheck({
        full: false,
        changed: [
          { path: 'packages/contracts/src/index.ts', deleted: false },
          { path, deleted: false },
        ],
        packageDirs,
      }),
    ).toEqual({ mode: 'full', reason: `${path} changed`, ...everything });
  });

  it('checks an untracked file in a package', () => {
    const plan = planCheck({
      full: false,
      changed: [{ path: 'packages/contracts/src/new.ts', deleted: false }],
      packageDirs,
    });
    expect(plan).toMatchObject({
      mode: 'changed',
      formatFiles: ['packages/contracts/src/new.ts'],
      lintFiles: ['packages/contracts/src/new.ts'],
      packageDirs: ['packages/contracts'],
    });
  });

  it('keeps the package of a deleted file but does not lint the file', () => {
    const plan = planCheck({
      full: false,
      changed: [
        { path: 'packages/contracts/src/old.ts', deleted: true },
        { path: 'packages/contracts/src/new.ts', deleted: false },
      ],
      packageDirs,
    });
    expect(plan).toMatchObject({
      mode: 'changed',
      formatFiles: ['packages/contracts/src/new.ts'],
      lintFiles: ['packages/contracts/src/new.ts'],
      packageDirs: ['packages/contracts'],
    });
  });

  it('selects the packages/skills tests for a root Markdown change', () => {
    expect(
      planCheck({ full: false, changed: [{ path: 'README.md', deleted: false }], packageDirs }),
    ).toMatchObject({
      mode: 'changed',
      formatFiles: ['README.md'],
      lintFiles: [],
      packageDirs: [],
      tests: ['packages/skills/'],
    });
  });

  it.each([
    ['examples/minimal/README.md', false],
    ['SETUP.md', false],
    ['docs/runbook.md', false],
    ['design/README.md', false],
    ['docs/old-guide.md', true],
  ])('selects the packages/skills tests for %s (deleted: %s)', (path, deleted) => {
    const plan = planCheck({ full: false, changed: [{ path, deleted }], packageDirs });
    expect(plan).toMatchObject({ mode: 'changed', packageDirs: [], tests: ['packages/skills/'] });
  });

  it('selects no doc tests for a root Markdown change in pre-push', () => {
    const changed = [{ path: 'README.md', deleted: false }];
    expect(planCheck({ full: false, prePush: true, changed, packageDirs }).tests).toBeUndefined();
  });

  it('keeps global files in changed mode for pre-push', () => {
    expect(
      planCheck({
        full: false,
        prePush: true,
        changed: [{ path: 'scripts/check.ts', deleted: false }],
        packageDirs,
      }),
    ).toMatchObject({
      mode: 'changed',
      formatFiles: ['scripts/check.ts'],
      lintFiles: ['scripts/check.ts'],
      packageDirs,
    });
  });

  it('checks every affected package for shared config without entering full mode', () => {
    expect(
      planCheck({
        full: false,
        prePush: true,
        changed: [{ path: 'tsconfig.base.json', deleted: false }],
        packageDirs,
      }),
    ).toMatchObject({
      mode: 'changed',
      formatFiles: ['tsconfig.base.json'],
      packageDirs,
    });
  });

  it('does nothing without changes', () => {
    expect(planCheck({ full: false, changed: [], packageDirs })).toEqual({
      mode: 'none',
      reason: 'no changes',
      formatFiles: [],
      lintFiles: [],
      packageDirs: [],
      agents: false,
    });
  });

  it.each([
    '.agents/skills/a/SKILL.md',
    '.claude/agents/x.md',
    '.codex/agents/x.toml',
    '.claude/skills',
    'AGENTS.md',
    'scripts/agents.ts',
  ])('runs the agents step when %s changes', (path) => {
    expect(
      planCheck({ full: false, prePush: true, changed: [{ path, deleted: false }], packageDirs })
        .agents,
    ).toBe(true);
  });

  it('runs the agents step when an agent file is deleted', () => {
    expect(
      planCheck({
        full: false,
        prePush: true,
        changed: [{ path: '.agents/agents/old.md', deleted: true }],
        packageDirs,
      }).agents,
    ).toBe(true);
  });

  it('skips the agents step for other paths', () => {
    expect(
      planCheck({
        full: false,
        prePush: true,
        changed: [
          { path: 'README.md', deleted: false },
          { path: 'docs/AGENTS.md', deleted: false },
          { path: '.agentsx/a', deleted: false },
        ],
        packageDirs,
      }).agents,
    ).toBe(false);
  });
});

describe('parseOnly', () => {
  const unknown = (name: string) =>
    `--only: unknown step "${name}" (steps: format, lint, types, knip, agents, test, stand)`;

  it('selects the listed steps', () => {
    expect(parseOnly('test,format', true)).toEqual(new Set(['test', 'format']));
    expect(parseOnly('agents', true)).toEqual(new Set(['agents']));
    expect(parseOnly('stand', true)).toEqual(new Set(['stand']));
  });

  it('returns null when --only is absent', () => {
    expect(parseOnly(undefined, true)).toBeNull();
    expect(parseOnly(undefined, false)).toBeNull();
  });

  it('rejects an unknown step', () => {
    expect(parseOnly('format,lnt', true)).toBe(unknown('lnt'));
  });

  it('rejects an empty list or an empty name', () => {
    expect(parseOnly('', true)).toBe(unknown(''));
    expect(parseOnly('test,', true)).toBe(unknown(''));
  });

  it('rejects --only without --full', () => {
    expect(parseOnly('test', false)).toBe('--only needs --full');
  });
});

describe('parseCheckArgs', () => {
  it('runs every step without flags', () => {
    expect(parseCheckArgs([])).toEqual({ full: false, prePush: false, only: null });
  });

  it('reads --only as a separate value', () => {
    expect(parseCheckArgs(['--full', '--only', 'format,lint'])).toEqual({
      full: true,
      prePush: false,
      only: new Set(['format', 'lint']),
    });
  });

  it('reads the --only= form', () => {
    expect(parseCheckArgs(['--full', '--only=test'])).toEqual({
      full: true,
      prePush: false,
      only: new Set(['test']),
    });
  });

  it('rejects --only without --full', () => {
    expect(parseCheckArgs(['--only', 'test'])).toEqual({ error: '--only needs --full' });
  });

  it('rejects an unknown flag', () => {
    expect(parseCheckArgs(['--ful'])).toHaveProperty('error');
  });

  it('parses pre-push and rejects full or only alongside it', () => {
    expect(parseCheckArgs(['--pre-push'])).toEqual({ full: false, prePush: true, only: null });
    expect(parseCheckArgs(['--pre-push', '--full'])).toHaveProperty('error');
    expect(parseCheckArgs(['--pre-push', '--only=test'])).toHaveProperty('error');
  });
});

describe('runSteps', () => {
  const exit = (code: number) => ({
    cmd: process.execPath,
    args: ['-e', `process.exit(${String(code)})`],
  });

  it('runs every step and returns the first failing exit code', () => {
    const lines: string[] = [];
    const code = runSteps(
      [
        { name: 'a', commands: [exit(0)] },
        { name: 'b', commands: [exit(3), exit(0)] },
        { name: 'c', skip: 'nothing to do' },
        { name: 'd', commands: [exit(5)] },
      ],
      (line) => lines.push(line),
    );
    expect(code).toBe(3);
    expect(lines).toEqual([
      'check: a ok',
      'check: b FAIL (exit 3)',
      'check: c skipped (nothing to do)',
      'check: d FAIL (exit 5)',
    ]);
  });

  it('returns 127 when a command cannot start', () => {
    expect(
      runSteps([{ name: 'x', commands: [{ cmd: '/nonexistent/tool', args: [] }] }], () => {}),
    ).toBe(127);
  });

  it('passes a command env to the child over the inherited environment', () => {
    const probe = [
      "const { getHeapStatistics } = require('node:v8');",
      "const ok = process.env.CHECK_ENV_PROBE === '1' && process.env.PATH === process.env.CHECK_PARENT_PATH",
      '  && getHeapStatistics().heap_size_limit > 8e9;',
      'process.exit(ok ? 0 : 9);',
    ].join('\n');
    const command = {
      cmd: process.execPath,
      args: ['-e', probe],
      env: {
        CHECK_ENV_PROBE: '1',
        CHECK_PARENT_PATH: process.env['PATH'] ?? '',
        NODE_OPTIONS: '--max-old-space-size=8192',
      },
    };
    expect(runSteps([{ name: 'env', commands: [command] }], () => {})).toBe(0);
  });

  it('prints the final status line', () => {
    expect(statusLine(0)).toBe('CHECK PASS');
    expect(statusLine(3)).toBe('CHECK FAIL (exit 3)');
  });
});

describe('TSX check planning', () => {
  it.each([false, true])('lints and checks an isolated App.tsx change in prePush=%s', (prePush) => {
    const plan = planCheck({
      full: false,
      prePush,
      changed: [{ path: 'packages/web/src/App.tsx', deleted: false }],
      packageDirs: ['packages/web', 'packages/core'],
    });
    expect(plan.lintFiles).toEqual(['packages/web/src/App.tsx']);
    expect(plan.packageDirs).toEqual(['packages/web']);
  });
});
