import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Reporter, TestCase, TestModule, TestRunEndReason, Vitest } from 'vitest/node';

/** One JSON line of the progress file. */
type ProgressEvent =
  | { event: 'start' }
  | { event: 'queued'; module: string }
  | { event: 'collected'; module: string; tests: { id: string; name: string }[] }
  | { event: 'ready'; id: string; t: number }
  | { event: 'result'; id: string; state: string }
  | { event: 'end'; reason: string };

/**
 * Appends the run's progress to the file named by `options.file` or `TEST_PROGRESS_FILE`, one
 * JSON line per event, so a step after a run cut by a time limit can name the tests that did not
 * finish (`describeProgress`). A cut gives Vitest no signal or exits it at once, so the file is
 * written as the run goes, never at its end. Without a file every hook does nothing. A write
 * error prints one stderr line and turns the reporter off; it never changes the run.
 */
export default class ProgressReporter implements Reporter {
  private file: string | undefined;

  constructor(options: { file?: string } = {}) {
    this.file = options.file ?? process.env['TEST_PROGRESS_FILE'];
  }

  onInit(vitest: Vitest): void {
    if (this.file === undefined) return;
    this.file = resolve(vitest.config.root, this.file);
    this.write(() => {
      if (this.file === undefined) return;
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, line({ event: 'start' }));
    });
  }

  onTestModuleQueued(testModule: TestModule): void {
    this.append({ event: 'queued', module: testModule.moduleId });
  }

  onTestModuleCollected(testModule: TestModule): void {
    if (this.file === undefined) return;
    // A test that `-t` or `.skip` filtered out has another mode already; it never runs.
    const tests = [...testModule.children.allTests()]
      .filter((test) => test.options.mode === 'run' || test.options.mode === 'only')
      .map((test) => ({ id: test.id, name: test.fullName }));
    this.append({ event: 'collected', module: testModule.moduleId, tests });
  }

  onTestCaseReady(testCase: TestCase): void {
    this.append({ event: 'ready', id: testCase.id, t: Date.now() });
  }

  onTestCaseResult(testCase: TestCase): void {
    this.append({ event: 'result', id: testCase.id, state: testCase.result().state });
  }

  onTestRunEnd(
    _modules: readonly TestModule[],
    _errors: readonly unknown[],
    reason: TestRunEndReason,
  ): void {
    this.append({ event: 'end', reason });
  }

  private append(event: ProgressEvent): void {
    this.write(() => {
      if (this.file !== undefined) appendFileSync(this.file, line(event));
    });
  }

  private write(action: () => void): void {
    if (this.file === undefined) return;
    try {
      action();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `progress-reporter: cannot write ${this.file}: ${message}; progress is off for this run\n`,
      );
      this.file = undefined;
    }
  }
}

function line(event: ProgressEvent): string {
  return `${JSON.stringify(event)}\n`;
}

export interface ProgressReport {
  /** True when a planned test or a queued file did not finish. */
  unfinished: boolean;
  /** The lines for the log; the last one counts the tests. */
  lines: string[];
  /** Markdown for the job summary; empty when every planned test finished. */
  summary: string;
}

/** Reads a progress file's text: which planned tests ran, are running or never started. */
export function describeProgress(text: string, now: number): ProgressReport {
  const planned = new Map<string, string>();
  const ready = new Map<string, number>();
  const results = new Map<string, string>();
  const uncollected = new Set<string>();
  for (const raw of text.split('\n')) {
    const event = parse(raw);
    if (event === undefined) continue;
    if (event.event === 'queued') uncollected.add(event.module);
    if (event.event === 'collected') {
      uncollected.delete(event.module);
      for (const test of event.tests) planned.set(test.id, test.name);
    }
    if (event.event === 'ready') ready.set(event.id, event.t);
    if (event.event === 'result') results.set(event.id, event.state);
  }
  const running: string[] = [];
  const notStarted: string[] = [];
  const count = { passed: 0, failed: 0, skipped: 0 };
  for (const [id, name] of planned) {
    const state = results.get(id);
    const started = ready.get(id);
    if (state === 'passed' || state === 'failed' || state === 'skipped') count[state] += 1;
    else if (started === undefined) notStarted.push(name);
    else running.push(`running (${String(Math.round((now - started) / 1000))}s): ${name}`);
  }
  const unfinished = running.length > 0 || notStarted.length > 0 || uncollected.size > 0;
  if (!unfinished) {
    return {
      unfinished,
      lines: [`vitest: all ${String(planned.size)} planned tests finished`],
      summary: '',
    };
  }
  const groups = new Map<string, number>();
  for (const name of notStarted) {
    const group = name.includes(' > ') ? (name.split(' > ')[0] ?? name) : '(top level)';
    groups.set(group, (groups.get(group) ?? 0) + 1);
  }
  const counts = [
    `${String(running.length)} running`,
    `${String(notStarted.length)} not started`,
    `${String(count.passed)} passed`,
    `${String(count.failed)} failed`,
    ...(count.skipped > 0 ? [`${String(count.skipped)} skipped`] : []),
    ...(uncollected.size > 0 ? [`${String(uncollected.size)} file(s) not collected`] : []),
  ];
  const lines = [
    ...running,
    ...[...groups].map(([group, n]) => `not started: ${group} - ${String(n)} tests`),
    ...[...uncollected].map((module) => `not collected: ${module}`),
    `vitest: the run did not end - ${counts.join(', ')} of ${String(planned.size)} planned`,
  ];
  const summary = [
    '### Unfinished tests',
    '',
    ...lines.map((text) => `- ${text}`),
    '',
    ...(notStarted.length > 0
      ? [
          `<details><summary>Not started (${String(notStarted.length)})</summary>`,
          '',
          ...notStarted.map((name) => `- ${name}`),
          '',
          '</details>',
          '',
        ]
      : []),
  ].join('\n');
  return { unfinished, lines, summary };
}

/** One event, or undefined for a torn or foreign line. */
function parse(raw: string): ProgressEvent | undefined {
  if (raw === '') return undefined;
  try {
    const value = JSON.parse(raw) as unknown;
    return typeof value === 'object' && value !== null && 'event' in value
      ? (value as ProgressEvent)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `node progress-reporter.ts <file>`: prints the unfinished tests of a run and appends them to
 * `$GITHUB_STEP_SUMMARY`. Exits 1 when a test did not finish, unless `STAND_OUTCOME` is
 * `cancelled`: a cancelled run is already red and its tests are expected to be unfinished.
 */
function main(): number {
  const file = process.argv[2];
  if (file === undefined) {
    console.log('usage: node packages/testkit/src/progress-reporter.ts <progress file>');
    return 2;
  }
  if (!existsSync(file)) {
    console.log(`vitest: no progress file ${file}; the run wrote no progress`);
    return 0;
  }
  const report = describeProgress(readFileSync(file, 'utf8'), Date.now());
  for (const text of report.lines) console.log(text);
  const summaryFile = process.env['GITHUB_STEP_SUMMARY'];
  if (report.summary !== '' && summaryFile !== undefined && summaryFile !== '') {
    appendFileSync(summaryFile, report.summary);
  }
  return report.unfinished && process.env['STAND_OUTCOME'] !== 'cancelled' ? 1 : 0;
}

if (import.meta.main) process.exitCode = main();
