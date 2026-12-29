import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { buildSteps, selectPlan, type Command, type Step } from './check.ts';

interface WorkflowStep {
  run?: string;
  uses?: string;
  env?: Record<string, string>;
}

interface WorkflowJob {
  env?: Record<string, string>;
  steps?: WorkflowStep[];
}

describe('quality lint heap', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const parsed = parse(workflow) as {
    env?: Record<string, string>;
    jobs: Record<string, WorkflowJob>;
  };

  it('raises the Node heap only on the quality step that runs whole-repo lint', () => {
    const lintSteps = Object.entries(parsed.jobs).flatMap(([id, job]) =>
      (job.steps ?? [])
        .filter((step) => /pnpm check:full --only \S*\blint\b/.test(step.run ?? ''))
        .map((step) => ({ id, step })),
    );
    expect(lintSteps.map(({ id }) => id)).toEqual(['quality']);
    const lintStep = lintSteps[0]?.step;
    expect(lintStep?.env).toEqual({ NODE_OPTIONS: '--max-old-space-size=8192' });

    expect(parsed.env?.['NODE_OPTIONS']).toBeUndefined();
    for (const [id, job] of Object.entries(parsed.jobs)) {
      expect(job.env?.['NODE_OPTIONS'], id).toBeUndefined();
      for (const step of job.steps ?? []) {
        if (step === lintStep) continue;
        expect(step.env?.['NODE_OPTIONS'], `${id}: ${step.run ?? step.uses ?? ''}`).toBeUndefined();
      }
    }
  });
});

describe('local whole-repo lint heap', () => {
  const base = { kind: 'base' as const, ref: 'main', sha: 'abc' };
  const packageDirs = ['packages/cli', 'packages/skills'];
  const plan = (path: string, prePush = false) => {
    const selected = selectPlan({
      full: false,
      prePush,
      base,
      changed: [{ path, deleted: false }],
      packageDirs,
    });
    if ('error' in selected) throw new Error(selected.error);
    return selected;
  };
  const fullPlan = plan('packages/skills/spur-board/SKILL.md');
  const commands = (steps: Step[]): (Command & { step: string })[] =>
    steps.flatMap((step) =>
      'commands' in step ? step.commands.map((command) => ({ ...command, step: step.name })) : [],
    );
  const lintCommand = (nodeOptions?: string): Command | undefined =>
    commands(buildSteps(fullPlan, false, 2, [], nodeOptions)).find(({ step }) => step === 'lint');

  it('gives full-mode lint the heap of the CI quality step', () => {
    expect(fullPlan.mode).toBe('full');
    const workflow = parse(
      readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'),
    ) as { jobs: Record<string, WorkflowJob> };
    const lintStep = (workflow.jobs['quality']?.steps ?? []).find((step) =>
      /pnpm check:full --only \S*\blint\b/.test(step.run ?? ''),
    );
    expect(lintCommand()?.env).toEqual({ NODE_OPTIONS: '--max-old-space-size=8192' });
    expect(lintCommand()?.env).toEqual(lintStep?.env);
  });

  it.each([
    ['--trace-warnings', '--trace-warnings --max-old-space-size=8192'],
    ['', '--max-old-space-size=8192'],
    ['--max-old-space-size=4096 --trace-warnings', '--max-old-space-size=4096 --trace-warnings'],
    ['--max_old_space_size=4096', '--max_old_space_size=4096'],
    ['"--max-old-space-size=4096"', '"--max-old-space-size=4096"'],
    ['--max-old-space-size-percentage=50', '--max-old-space-size-percentage=50'],
    ['--max-heap-size=4096', '--max-heap-size=4096'],
    // Node 24 words: split on spaces outside double quotes, quotes dropped, `\` escapes inside.
    ['"--max-old-space-size\\=2048"', '"--max-old-space-size\\=2048"'],
    ['--max-"old-space"-size=2048', '--max-"old-space"-size=2048'],
    ['--max-old_space-size=2048', '--max-old_space-size=2048'],
    [
      '--redirect-warnings="a" --max-old-space-size=2048',
      '--redirect-warnings="a" --max-old-space-size=2048',
    ],
    [
      '--redirect-warnings="x --max-old-space-size=2048.log"',
      '--redirect-warnings="x --max-old-space-size=2048.log" --max-old-space-size=8192',
    ],
    [
      '--redirect-warnings="a \\" --max-old-space-size=2048"',
      '--redirect-warnings="a \\" --max-old-space-size=2048" --max-old-space-size=8192',
    ],
    // Node refuses to start on the space form either way.
    ['--max-old-space-size 2048', '--max-old-space-size 2048 --max-old-space-size=8192'],
    // An empty value keeps the default heap (percentage: Node refuses to start).
    ['--max-old-space-size=', '--max-old-space-size= --max-old-space-size=8192'],
    ['"--max-old-space-size="', '"--max-old-space-size=" --max-old-space-size=8192'],
    ['--max-old-space-size=""', '--max-old-space-size="" --max-old-space-size=8192'],
    ['--max-heap-size=', '--max-heap-size= --max-old-space-size=8192'],
    [
      '--max-old-space-size-percentage=',
      '--max-old-space-size-percentage= --max-old-space-size=8192',
    ],
  ])('turns caller NODE_OPTIONS %j into %j', (caller, expected) => {
    expect(lintCommand(caller)?.env).toEqual({ NODE_OPTIONS: expected });
  });

  it('sets env only on full-mode lint', () => {
    expect(
      commands(buildSteps(fullPlan, false))
        .filter((command) => command.env !== undefined)
        .map(({ step }) => step),
    ).toEqual(['lint']);
    for (const prePush of [false, true]) {
      const steps = buildSteps(plan('packages/cli/src/main.ts', prePush), prePush, 2, [], '');
      const lint = commands(steps).filter(({ step }) => step === 'lint');
      expect(lint).toHaveLength(1);
      for (const command of commands(steps)) expect(command).not.toHaveProperty('env');
    }
  });
});
