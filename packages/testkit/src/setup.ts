import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inject } from 'vitest';
import { DIRS } from './global-setup.ts';
import { installNetworkGuard } from './network.ts';

/** The parent's pid and executable name; never its arguments, which can carry secrets. */
function parentProcess(): string {
  const pid = String(process.ppid);
  try {
    return `${pid} ${readFileSync(`/proc/${pid}/comm`, 'utf8').trim()}`;
  } catch {
    return pid;
  }
}

/**
 * A runner can hand workers an env without the harness dirs (its own TMPDIR or HOME). Pin them
 * back to this run's root so every temp dir a test makes stays under it.
 */
function pinRunDirs(): void {
  const root = inject('harnessRoot') as string | undefined;
  if (root === undefined) {
    // Vitest marks a global setup done before it runs, so a long-lived Vitest (watch mode, each
    // Stryker test runner) never retries one that threw: its first run's error is the cause.
    throw new Error(
      'run tests through the root vitest config; global setup did not provide harnessRoot ' +
        '(in a long-lived Vitest, an earlier run of its global setup failed; see that error)',
    );
  }
  const previousTmp = process.env['TMPDIR'];
  let changed = false;
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('XDG_') && !(name in DIRS)) Reflect.deleteProperty(process.env, name);
  }
  for (const [name, sub] of Object.entries(DIRS)) {
    const dir = join(root, sub);
    if (process.env[name] !== dir) {
      changed = true;
      process.env[name] = dir;
    }
  }
  if (changed) {
    // Straight to stderr: the default reporter hides console output of passing files.
    process.stderr.write(
      `testkit: re-pinned HOME, TMPDIR and XDG_* to ${root} (TMPDIR was ${String(previousTmp)}, ` +
        `STRYKER_MUTATOR_WORKER=${String(process.env['STRYKER_MUTATOR_WORKER'])}, ` +
        `parent: ${parentProcess()})\n`,
    );
  }
}

pinRunDirs();
installNetworkGuard();
