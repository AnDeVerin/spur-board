import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildSteps,
  packageSmokeCommands,
  parsePushRefs,
  prePushWorkers,
  pushRanges,
  selectPlan,
  STAND_SHARD_1,
  standShardArgs,
} from './check.ts';

const packageDirs = ['packages/cli', 'packages/daemon'];
const base = { kind: 'base' as const, ref: 'main', sha: 'abc' };

describe('pushed ref ranges', () => {
  const head = 'a'.repeat(40);
  const previous = 'b'.repeat(40);
  const zero = '0'.repeat(40);

  it('uses the remote old object for an existing ref', () => {
    const refs = parsePushRefs(`refs/heads/feature ${head} refs/heads/feature ${previous}\n`);
    if ('error' in refs) throw new Error(refs.error);
    expect(pushRanges(refs, head, base)).toEqual([{ from: previous, to: head }]);
  });

  it('keeps a comparison range for every ref in a multi-ref push', () => {
    const otherPrevious = 'c'.repeat(40);
    const refs = parsePushRefs(
      `refs/heads/first ${head} refs/heads/first ${previous}\n` +
        `refs/heads/second ${head} refs/heads/second ${otherPrevious}\n`,
    );
    if ('error' in refs) throw new Error(refs.error);
    expect(pushRanges(refs, head, base)).toEqual([
      { from: previous, to: head },
      { from: otherPrevious, to: head },
    ]);
  });

  it('uses the main merge base for a new remote ref', () => {
    const refs = parsePushRefs(`refs/heads/feature ${head} refs/heads/feature ${zero}\n`);
    if ('error' in refs) throw new Error(refs.error);
    expect(pushRanges(refs, head, base)).toEqual([{ from: 'abc', to: head }]);
  });

  it('checks each pushed ref and refuses another branch outside the checkout', () => {
    const refs = parsePushRefs(
      `refs/heads/current ${head} refs/heads/current ${previous}\n` +
        `refs/heads/other ${'c'.repeat(40)} refs/heads/other ${previous}\n`,
    );
    if ('error' in refs) throw new Error(refs.error);
    expect(pushRanges(refs, head, base)).toEqual({
      error:
        'pre-push: refs/heads/other is not checked out at HEAD; check out the ref before pushing it',
    });
  });

  it('skips a deletion because it pushes no new code', () => {
    const refs = parsePushRefs(`(delete) ${zero} refs/heads/old ${previous}\n`);
    if ('error' in refs) throw new Error(refs.error);
    expect(pushRanges(refs, head, base)).toEqual([]);
  });

  it('requires a base for a new ref and rejects malformed input', () => {
    const refs = parsePushRefs(`refs/heads/feature ${head} refs/heads/feature ${zero}\n`);
    if ('error' in refs) throw new Error(refs.error);
    expect(pushRanges(refs, head, { kind: 'full', reason: 'no base ref' })).toEqual({
      error: 'pre-push: no base ref; create or update a local main or origin/main ref, then retry',
    });
    expect(parsePushRefs('')).toHaveProperty('error');
    expect(parsePushRefs('bad line\n')).toHaveProperty('error');
  });
});

describe('pre-push selection', () => {
  it('keeps a root documentation change in changed mode without package checks', () => {
    const plan = selectPlan({
      full: false,
      prePush: true,
      base,
      changed: [{ path: 'README.md', deleted: false }],
      packageDirs,
    });
    expect(plan).toMatchObject({ mode: 'changed', packageDirs: [] });
    if ('error' in plan) throw new Error(plan.error);
    const steps = buildSteps(plan, true);
    expect(steps.map((step) => step.name)).toEqual([
      'format',
      'lint',
      'types',
      'knip',
      'agents',
      'test',
      'stand',
    ]);
    expect(steps.filter((step) => 'commands' in step).map((step) => step.name)).toEqual(['format']);
  });

  it('checks all affected packages for a shared config change without full mode', () => {
    const plan = selectPlan({
      full: false,
      prePush: true,
      base,
      changed: [{ path: 'tsconfig.base.json', deleted: false }],
      packageDirs,
    });
    if ('error' in plan) throw new Error(plan.error);
    expect(plan).toMatchObject({ mode: 'changed', packageDirs });
    const steps = buildSteps(plan, true);
    const types = steps.find((step) => step.name === 'types');
    if (!types || !('commands' in types)) throw new Error('missing type checks');
    expect(types.commands).toHaveLength(packageDirs.length);
    const tests = steps.find((step) => step.name === 'test');
    if (!tests || !('commands' in tests)) throw new Error('missing unit tests');
    expect(tests.commands[0]?.args).toEqual([
      'run',
      '--passWithNoTests',
      '--maxWorkers',
      '2',
      '--project',
      'unit',
      'packages/cli/',
      'packages/daemon/',
    ]);
  });

  it('selects only a directly changed package and unit tests with two workers', () => {
    const plan = selectPlan({
      full: false,
      prePush: true,
      base,
      changed: [{ path: 'packages/cli/src/main.ts', deleted: false }],
      packageDirs,
    });
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.packageDirs).toEqual(['packages/cli']);
    const steps = buildSteps(plan, true);
    const commands = steps.flatMap((step) => ('commands' in step ? step.commands : []));
    expect(commands.find((command) => command.cmd.endsWith('/vitest'))?.args).toEqual([
      'run',
      '--passWithNoTests',
      '--maxWorkers',
      '2',
      '--project',
      'unit',
      'packages/cli/',
    ]);
    expect(commands.map((command) => command.args.join(' ')).join(' ')).not.toMatch(
      /startup|integration|process|package-smoke|knip/,
    );
    expect(commands.filter((command) => command.cmd.endsWith('/tsc'))).toHaveLength(1);
  });

  it('does not format deleted files but checks their package', () => {
    const plan = selectPlan({
      full: false,
      prePush: true,
      base,
      changed: [{ path: 'packages/daemon/src/old.ts', deleted: true }],
      packageDirs,
    });
    expect(plan).toMatchObject({
      formatFiles: [],
      lintFiles: [],
      packageDirs: ['packages/daemon'],
    });
  });

  it('fails with recovery guidance when there is no base', () => {
    expect(
      selectPlan({
        full: false,
        prePush: true,
        base: { kind: 'full', reason: 'no base ref' },
        changed: [],
        packageDirs,
      }),
    ).toEqual({
      error: 'pre-push: no base ref; create or update a local main or origin/main ref, then retry',
    });
  });

  it('validates the worker override', () => {
    expect(prePushWorkers(undefined)).toBe(2);
    expect(prePushWorkers('3')).toBe(3);
    for (const invalid of ['0', '-1', '1.5', 'nope', '9007199254740992'])
      expect(prePushWorkers(invalid)).toHaveProperty('error');
    const plan = selectPlan({
      full: false,
      prePush: true,
      base,
      changed: [{ path: 'packages/daemon/src/main.ts', deleted: false }],
      packageDirs,
    });
    if ('error' in plan) throw new Error(plan.error);
    const tests = buildSteps(plan, true, 3).find((step) => step.name === 'test');
    if (!tests || !('commands' in tests)) throw new Error('missing test commands');
    expect(tests.commands[0]?.args).toContain('3');
  });
});

describe('ordinary and full process selection', () => {
  it('runs daemon process tests once for a daemon-only change', () => {
    const plan = selectPlan({
      full: false,
      prePush: false,
      base,
      changed: [{ path: 'packages/daemon/src/main.ts', deleted: false }],
      packageDirs,
    });
    if ('error' in plan) throw new Error(plan.error);
    const tests = buildSteps(plan, false).find((step) => step.name === 'test');
    if (!tests || !('commands' in tests)) throw new Error('missing test commands');
    expect(tests.commands[0]?.args).toEqual([
      'run',
      '--passWithNoTests',
      '--project',
      'unit',
      '--project',
      'integration',
      '--project',
      'process',
      'packages/daemon/',
    ]);
    expect(tests.commands).toHaveLength(1);
  });

  it('runs all projects once for a global hook change and a full check', () => {
    for (const changed of [[{ path: 'scripts/hooks.ts', deleted: false }], []]) {
      const plan = selectPlan({
        full: changed.length === 0,
        prePush: false,
        base,
        changed,
        packageDirs,
      });
      if ('error' in plan) throw new Error(plan.error);
      expect(plan.mode).toBe('full');
      const tests = buildSteps(plan, false).find((step) => step.name === 'test');
      if (!tests || !('commands' in tests)) throw new Error('missing test commands');
      expect(tests.commands[0]?.args).toEqual([
        'run',
        '--project',
        'unit',
        '--project',
        'integration',
        '--project',
        'process',
      ]);
      expect(tests.commands.filter((command) => command.args.includes('--project'))).toHaveLength(
        2,
      );
      expect(tests.commands[1]?.args).toContain('startup');
    }
  });

  const generatedFileTests = [
    'scripts/gen-docs.test.ts',
    'packages/skills/test/skill-sync.test.ts',
  ];
  const contractsDirs = ['packages/cli', 'packages/contracts', 'packages/daemon'];

  function firstTestArgs(changedPaths: string[], prePush: boolean, dirs = contractsDirs) {
    const plan = selectPlan({
      full: false,
      prePush,
      base,
      changed: changedPaths.map((path) => ({ path, deleted: false })),
      packageDirs: dirs,
    });
    if ('error' in plan) throw new Error(plan.error);
    const tests = buildSteps(plan, prePush).find((step) => step.name === 'test');
    if (!tests || !('commands' in tests)) throw new Error('missing test commands');
    return { plan, args: tests.commands[0]?.args ?? [] };
  }

  it('runs the generated-file tests for a contracts-only change', () => {
    const { plan, args } = firstTestArgs(['packages/contracts/src/config.ts'], false);
    expect(plan.packageDirs).toEqual(['packages/contracts']);
    expect(args).toEqual([
      'run',
      '--passWithNoTests',
      '--project',
      'unit',
      '--project',
      'integration',
      '--project',
      'process',
      'packages/contracts/',
      ...generatedFileTests,
    ]);
  });

  it('runs the packages/skills tests for a root Markdown change', () => {
    const { plan, args } = firstTestArgs(['README.md'], false, []);
    expect(plan.packageDirs).toEqual([]);
    expect(args).toContain('packages/skills/');
  });

  it('lists each generated-file test once when cli and contracts are affected', () => {
    const { plan, args } = firstTestArgs(
      ['packages/contracts/src/config.ts', 'packages/cli/src/cli.ts'],
      false,
    );
    expect(plan.packageDirs).toEqual(['packages/cli', 'packages/contracts']);
    for (const file of generatedFileTests) {
      expect(args.filter((arg) => arg === file)).toHaveLength(1);
    }
  });

  it('leaves the generated-file tests out of the pre-push run', () => {
    const { args } = firstTestArgs(['packages/contracts/src/config.ts'], true);
    for (const file of generatedFileTests) expect(args).not.toContain(file);
  });

  it('names only generated-file tests that exist', () => {
    const { args } = firstTestArgs(['packages/contracts/src/config.ts'], false);
    const files = args.filter((arg) => arg.endsWith('.test.ts'));
    expect(files).not.toHaveLength(0);
    for (const file of files) expect(existsSync(new URL(`../${file}`, import.meta.url))).toBe(true);
  });
});

describe('agents step', () => {
  const lintStep = {
    name: 'agents',
    commands: [{ cmd: 'node', args: ['scripts/agents.ts', 'lint'] }],
  };
  const stepFor = (full: boolean, prePush: boolean, path: string) => {
    const plan = selectPlan({
      full,
      prePush,
      base,
      changed: full ? [] : [{ path, deleted: false }],
      packageDirs,
    });
    if ('error' in plan) throw new Error(plan.error);
    return buildSteps(plan, prePush).find((step) => step.name === 'agents');
  };

  it('runs node scripts/agents.ts lint in changed, pre-push and full mode', () => {
    expect(stepFor(false, false, '.agents/x.md')).toEqual(lintStep);
    expect(stepFor(false, true, '.agents/x.md')).toEqual(lintStep);
    expect(stepFor(true, false, '')).toEqual(lintStep);
    expect(stepFor(false, false, 'README.md')).toEqual({
      name: 'agents',
      skip: 'no agent files changed',
    });
    expect(stepFor(false, true, 'README.md')).toEqual({
      name: 'agents',
      skip: 'no agent files changed',
    });
  });

  it('runs every check step exactly once across the CI jobs', () => {
    const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const lists = [...workflow.matchAll(/pnpm check:full --only (\S+)/g)].map(
      (match) => match[1] ?? '',
    );
    expect(lists.flatMap((list) => list.split(',')).sort()).toEqual([
      'agents',
      'format',
      'knip',
      'lint',
      'stand',
      'test',
      'types',
    ]);
    expect(workflow).not.toMatch(/check:full(?! --only)/);
    expect(workflow).not.toContain('lint:agents');
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { scripts: Record<string, string> };
    expect(manifest.scripts['lint:agents']).toBe('node scripts/agents.ts lint');
    const step = stepFor(true, false, '');
    const command = step && 'commands' in step ? step.commands[0] : undefined;
    expect([command?.cmd, ...(command?.args ?? [])].join(' ')).toBe(
      manifest.scripts['lint:agents'],
    );
  });
});

describe('stand step', () => {
  const standDirs = ['packages/cli', 'packages/stand'];
  const stepFor = (full: boolean, prePush: boolean, path: string) => {
    const plan = selectPlan({
      full,
      prePush,
      base,
      changed: full ? [] : [{ path, deleted: false }],
      packageDirs: standDirs,
    });
    if ('error' in plan) throw new Error(plan.error);
    const steps = buildSteps(plan, prePush);
    expect(steps.at(-1)?.name).toBe('stand');
    return steps.at(-1);
  };
  const runStep = {
    name: 'stand',
    commands: [
      {
        cmd: expect.stringMatching(/\/node_modules\/\.bin\/vitest$/) as unknown,
        args: ['run', '--project', 'stand'],
      },
    ],
  };

  it('runs the stand project last in full mode', () => {
    expect(stepFor(true, false, '')).toEqual(runStep);
  });

  it('runs in changed mode only when packages/stand is affected', () => {
    expect(stepFor(false, false, 'packages/stand/src/stand.ts')).toEqual(runStep);
    expect(stepFor(false, false, 'packages/cli/src/main.ts')).toEqual({
      name: 'stand',
      skip: 'packages/stand not affected',
    });
  });

  it('skips in pre-push', () => {
    expect(stepFor(false, true, 'packages/stand/src/stand.ts')).toEqual({
      name: 'stand',
      skip: 'pre-push runs unit tests only',
    });
  });

  it('appends the shard arguments to the stand command', () => {
    const plan = selectPlan({ full: true, prePush: false, base, changed: [], packageDirs });
    if ('error' in plan) throw new Error(plan.error);
    const shard = standShardArgs('1');
    if ('error' in shard) throw new Error(shard.error);
    const step = buildSteps(plan, false, 2, shard).at(-1);
    expect(step && 'commands' in step ? step.commands[0]?.args : undefined).toEqual([
      'run',
      '--project',
      'stand',
      ...shard,
    ]);
  });
});

describe('stand shards', () => {
  const patternOf = (value: string): RegExp => {
    const args = standShardArgs(value);
    if ('error' in args || args[1] === undefined) throw new Error(`no pattern for ${value}`);
    return new RegExp(args[1]);
  };

  it('runs every stand test when STAND_SHARD is unset', () => {
    expect(standShardArgs(undefined)).toEqual([]);
  });

  it('gives shard 1 its describes and shard 2 the complement', () => {
    const names = `(${STAND_SHARD_1.join('|')}) > `;
    expect(standShardArgs('1')).toEqual(['-t', `^${names}`]);
    expect(standShardArgs('2')).toEqual(['-t', `^(?!${names})`]);
  });

  it('rejects any other value', () => {
    for (const value of ['', '0', '3', ' 1', 'one']) {
      expect(standShardArgs(value)).toEqual({ error: 'STAND_SHARD must be 1 or 2' });
    }
  });

  it('puts each full test name in exactly one shard', () => {
    const [first, second] = [patternOf('1'), patternOf('2')];
    const samples = [
      'snapshots > reaches a state after a restore-reset',
      'each scenario > seeds',
      'walkthrough scenario > demo next',
      'dispatcher scenarios > two session sources > provider blind',
      'curator scenarios > asks',
      'a top-level test',
      'snapshots',
      'snapshots-x > a',
      'each scenarios > a',
    ];
    const inFirst = samples.filter((name) => first.test(name));
    expect(inFirst).toEqual(samples.slice(0, 3));
    for (const name of samples) expect(first.test(name)).not.toBe(second.test(name));
  });

  it('names only top-level describes of the stand file', () => {
    const source = readFileSync(
      new URL('../packages/stand/test/scenarios.integration.test.ts', import.meta.url),
      'utf8',
    );
    for (const name of STAND_SHARD_1) {
      expect(source.split('\n')).toContain(`describe('${name}', () => {`);
    }
  });

  it('exits 2 for an invalid STAND_SHARD before running a step', () => {
    const result = spawnSync(process.execPath, ['scripts/check.ts', '--full', '--only', 'stand'], {
      cwd: new URL('..', import.meta.url),
      env: { ...process.env, STAND_SHARD: '3' },
      encoding: 'utf8',
    });
    expect(result.stdout).toContain('check: STAND_SHARD must be 1 or 2\n');
    expect(result.stdout).not.toContain('check: stand');
    expect(result.status).toBe(2);
  });
});

describe('package smoke selection', () => {
  it('runs for an affected CLI package', () => {
    expect(packageSmokeCommands('changed', ['packages/cli'])).toEqual([
      { cmd: 'node', args: ['scripts/package-smoke.ts'] },
    ]);
  });

  it('does not run for a full check', () => {
    expect(packageSmokeCommands('full', [])).toEqual([]);
  });

  it('does not run for unrelated packages', () => {
    expect(packageSmokeCommands('changed', ['packages/core'])).toEqual([]);
  });
});
