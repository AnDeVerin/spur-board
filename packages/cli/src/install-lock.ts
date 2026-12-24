import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, rename, rm, unlink, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export interface InstallLockTimings {
  /** How long a waiter tries before it gives up. */
  waitMs: number;
  /** How long a marker must stay unchanged before a waiter treats its holder as dead. */
  staleMs: number;
  /** How often the holder rewrites its marker. */
  heartbeatMs: number;
  /** How often a waiter looks at the marker. */
  pollMs: number;
}

// A waiter breaks a marker only after it stayed unchanged for staleMs, so the rule
// heartbeatMs * 2 + pollMs <= staleMs keeps a live holder safe. The holder and the waiter can be
// different releases during an update: a change to heartbeatMs or staleMs must keep the rule
// against the previous release's values too. The rule is checked only against this process's own
// timings: tests that spawn a holder give it a heartbeatMs that fits the waiter's staleMs, or
// kill it before the waiter starts.
const defaults: InstallLockTimings = {
  waitMs: 30_000,
  staleMs: 10_000,
  heartbeatMs: 2_000,
  pollMs: 100,
};

/** `<uuid> <12-digit counter>\n`: a fixed length, so a heartbeat overwrites it in place. */
function record(token: string, counter: number): Buffer {
  return Buffer.from(`${token} ${String(counter).padStart(12, '0')}\n`);
}

function code(error: unknown): unknown {
  return (error as NodeJS.ErrnoException).code;
}

function checkTimings(timings: InstallLockTimings): void {
  const { waitMs, staleMs, heartbeatMs, pollMs } = timings;
  const positive = [waitMs, staleMs, heartbeatMs, pollMs].every(
    (value) => Number.isFinite(value) && value > 0,
  );
  if (!positive || heartbeatMs * 2 + pollMs > staleMs) {
    throw new RangeError(
      'Invalid install lock timings: need heartbeatMs * 2 + pollMs <= staleMs and every value > 0 ' +
        `(heartbeatMs ${String(heartbeatMs)}, pollMs ${String(pollMs)}, ` +
        `staleMs ${String(staleMs)}, waitMs ${String(waitMs)}).`,
    );
  }
}

/** Identity and content of a marker: a new marker never matches an older one. */
async function fingerprint(path: string): Promise<string | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (code(error) === 'ENOENT') return undefined;
    if (code(error) === 'ELOOP')
      throw new Error(`Skill install lock is not a regular file: ${path}`);
    throw error;
  }
  try {
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile()) throw new Error(`Skill install lock is not a regular file: ${path}`);
    const content = await handle.readFile('utf8');
    return `${String(stats.dev)}:${String(stats.ino)}:${content}`;
  } finally {
    await handle.close();
  }
}

/** Returns the marker's handle when this call published it, undefined when the marker exists. */
async function acquire(stateDir: string, marker: string, token: string) {
  // The marker is published by link from a fully written temp, so its path never holds an empty
  // or partial record. The random token makes inode reuse harmless to the break check.
  const temporary = join(stateDir, `skills-install.lock.new-${randomUUID()}`);
  const handle = await open(
    temporary,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const first = record(token, 0);
    await handle.write(first, 0, first.length, 0);
    await link(temporary, marker);
  } catch (error) {
    await handle.close();
    await rm(temporary, { force: true });
    if (code(error) === 'EEXIST') return undefined;
    throw new Error(`Could not lock skill installation: ${(error as Error).message}`);
  }
  await rm(temporary, { force: true });
  return handle;
}

/**
 * Moves a marker that stayed unchanged for staleMs out of the way.
 *
 * Two fresh installs never get here: they meet only at the atomic link. Two holders exist only
 * when (a) a holder stalled longer than staleMs (SIGSTOP, a debugger) is broken and then resumes,
 * or (b) two waiters break one stale marker: B1 removes it and A acquires, B2's rename moves A's
 * marker, and inside B2's restore window a third install C links its own, so B2's restore fails
 * with EEXIST while A still runs. The holder does not notice that its lock was taken. If A
 * releases inside B2's window, B2 links A's marker back with no heartbeat; the next install then
 * treats it as stale after staleMs.
 */
async function breakMarker(marker: string, observed: string): Promise<void> {
  const trash = `${marker}.stale-${randomUUID()}`;
  try {
    await rename(marker, trash);
  } catch (error) {
    if (code(error) === 'ENOENT') return;
    throw error;
  }
  try {
    if ((await fingerprint(trash)) !== observed) {
      // A live or newer marker moved: put it back, never over another one.
      await link(trash, marker).catch((error: unknown) => {
        if (code(error) !== 'EEXIST') throw error;
      });
    }
  } finally {
    await rm(trash, { force: true });
  }
}

/** Runs action while this process holds the skill install lock for home. */
export async function withInstallLock<T>(
  home: string,
  env: NodeJS.ProcessEnv,
  action: () => Promise<T>,
  timings: Partial<InstallLockTimings> = {},
): Promise<T> {
  const { waitMs, staleMs, heartbeatMs, pollMs } = { ...defaults, ...timings };
  checkTimings({ waitMs, staleMs, heartbeatMs, pollMs });
  const configured = env['XDG_STATE_HOME'];
  const stateHome =
    configured && isAbsolute(configured) ? configured : join(home, '.local', 'state');
  const stateDir = join(stateHome, 'spur-board');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  // The persistent lock file stays a regular file; a planted symlink still fails here.
  await (
    await open(
      join(stateDir, 'skills-install.lock'),
      constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
      0o600,
    )
  ).close();
  const marker = join(stateDir, 'skills-install.lock.held');
  const token = randomUUID();
  const start = performance.now();
  let seen: { print: string; since: number } | undefined;
  while (performance.now() - start < waitMs) {
    const handle = await acquire(stateDir, marker, token);
    if (handle) return holdWhile(handle, marker, token, heartbeatMs, action);
    const print = await fingerprint(marker);
    if (print === undefined) continue;
    const now = performance.now();
    if (seen?.print !== print) seen = { print, since: now };
    else if (now - seen.since >= staleMs) {
      await breakMarker(marker, print);
      seen = undefined;
      continue;
    }
    await sleep(pollMs);
  }
  throw new Error(
    `Could not lock skill installation: another install still holds ${marker} after ${String(waitMs / 1000)} s.`,
  );
}

async function holdWhile<T>(
  handle: FileHandle,
  marker: string,
  token: string,
  heartbeatMs: number,
  action: () => Promise<T>,
): Promise<T> {
  let counter = 0;
  let pending: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    counter += 1;
    const next = record(token, counter);
    pending = pending.then(() => handle.write(next, 0, next.length, 0)).catch(() => undefined);
  }, heartbeatMs);
  timer.unref();
  try {
    return await action();
  } finally {
    clearInterval(timer);
    await pending;
    try {
      const own = await handle.stat({ bigint: true });
      const current = await lstat(marker, { bigint: true }).catch(() => undefined);
      if (current?.dev === own.dev && current.ino === own.ino) await unlink(marker);
    } finally {
      await handle.close();
    }
  }
}
