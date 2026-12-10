import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { dropRuntimeErrors } from './mutation-incremental.ts';
import { tempDir } from './test-temp-dir.ts';

function mutants(...statuses: string[]) {
  return statuses.map((status, index) => ({ id: String(index), coveredBy: ['0'], status }));
}

describe('dropRuntimeErrors', () => {
  it('drops only RuntimeError mutants and keeps every other field', () => {
    const testFiles = { 'a.test.ts': { tests: [{ id: '0', name: 'a' }], source: 'x' } };
    const report = {
      schemaVersion: '2',
      testFiles,
      files: {
        'a.ts': { source: 'a', mutants: mutants('Killed', 'RuntimeError', 'CompileError') },
        'b.ts': { source: 'b', mutants: mutants('RuntimeError', 'Survived', 'RuntimeError') },
      },
    };

    const { report: kept, dropped } = dropRuntimeErrors(report);

    expect(dropped).toBe(3);
    expect(kept).toEqual({
      schemaVersion: '2',
      testFiles,
      files: {
        'a.ts': {
          source: 'a',
          mutants: [report.files['a.ts'].mutants[0], report.files['a.ts'].mutants[2]],
        },
        'b.ts': { source: 'b', mutants: [report.files['b.ts'].mutants[1]] },
      },
    });
  });

  it.each([
    ['no files object', { files: [] }, 'missing a files object'],
    ['a file without mutants', { files: { 'a.ts': {} } }, 'a.ts has no mutants array'],
  ])('rejects a report with %s', (_case, report, problem) => {
    expect(() => dropRuntimeErrors(report)).toThrow(problem);
  });
});

describe('mutation-incremental.ts CLI', () => {
  const script = fileURLToPath(new URL('mutation-incremental.ts', import.meta.url));
  const run = (args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

  it('exits 2 without exactly one path', () => {
    expect(run([]).status).toBe(2);
    expect(run(['a.json', 'b.json']).stderr).toContain('usage:');
  });

  it('rewrites the file in place and exits 1 on an invalid one', () => {
    const dir = tempDir('mutation-incremental-');
    const path = join(dir, 'stryker-incremental.json');
    const [error, killed] = mutants('RuntimeError', 'Killed');
    writeFileSync(path, JSON.stringify({ files: { 'a.ts': { mutants: [error, killed] } } }));

    const passed = run([path]);
    expect(passed.status).toBe(0);
    expect(passed.stdout).toContain('dropped 1 RuntimeError mutants');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      files: { 'a.ts': { mutants: [killed] } },
    });

    writeFileSync(path, '{"files": 1}');
    const failed = run([path]);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('cannot rewrite');
  });
});

describe('mutation.yml incremental cache', () => {
  type Step = { name?: string; uses?: string; run?: string; with?: { path?: string } };
  const workflow = parse(
    readFileSync(new URL('../.github/workflows/mutation.yml', import.meta.url), 'utf8'),
  ) as { jobs: { mutation: { steps: Step[] } } };
  const steps = workflow.jobs.mutation.steps;

  it('drops RuntimeError mutants from the cached file after the mutation run', () => {
    const cache = steps.find((step) => step.uses?.startsWith('actions/cache@'));
    const mutation = steps.findIndex((step) => step.name === 'Mutation run');
    const drop = steps.findIndex((step) => step.run?.includes('scripts/mutation-incremental.ts'));

    expect(mutation).toBeGreaterThan(-1);
    expect(drop).toBeGreaterThan(mutation);
    expect(steps[drop]?.run).toContain(cache?.with?.path ?? 'no cache step');
  });
});
