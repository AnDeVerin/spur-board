// Drops the RuntimeError mutants from a Stryker incremental file before the weekly mutation
// workflow caches it, so the next run tests them again (#1058).
import { readFileSync, writeFileSync } from 'node:fs';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The incremental report (mutation-testing-report-schema) without its `RuntimeError` mutants, and
 * how many it dropped. Stryker 10 reuses a cached status while a mutant's covering tests stay the
 * same (`mutantCanBeReused`, `@stryker-mutator/core` `dist/src/mutants/incremental-differ.js`), so
 * a run whose harness broke would hand its errors to the next run. A dropped mutant counts as
 * added there and is tested again; tests name no mutants, so `testFiles` stays as it is. Throws
 * when the report has no `files` object or a file has no `mutants` array.
 */
export function dropRuntimeErrors(report: unknown): {
  report: Record<string, unknown>;
  dropped: number;
} {
  const files = isRecord(report) ? report['files'] : undefined;
  if (!isRecord(report) || !isRecord(files)) {
    throw new Error('incremental report: missing a files object');
  }
  let dropped = 0;
  const kept: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(files)) {
    const mutants = isRecord(entry) ? entry['mutants'] : undefined;
    if (!isRecord(entry) || !Array.isArray(mutants)) {
      throw new Error(`incremental report: ${name} has no mutants array`);
    }
    const tested = mutants.filter(
      (mutant) => !(isRecord(mutant) && mutant['status'] === 'RuntimeError'),
    );
    dropped += mutants.length - tested.length;
    kept[name] = { ...entry, mutants: tested };
  }
  return { report: { ...report, files: kept }, dropped };
}

/** Rewrites the incremental file at `path` in place, indented as Stryker writes it. */
function main(args: string[]): number {
  const [path] = args;
  if (path === undefined || args.length !== 1) {
    console.error('usage: node scripts/mutation-incremental.ts <stryker-incremental.json>');
    return 2;
  }
  try {
    const { report, dropped } = dropRuntimeErrors(JSON.parse(readFileSync(path, 'utf8')));
    writeFileSync(path, JSON.stringify(report, null, 2));
    console.log(
      `mutation-incremental: dropped ${String(dropped)} RuntimeError mutants from ${path}`,
    );
    return 0;
  } catch (error) {
    console.error(`mutation-incremental: cannot rewrite ${path}`, error);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
