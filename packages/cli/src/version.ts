import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { OPERATIONS, buildCatalogSnapshot } from '@spur-board/contracts';
import { z } from 'zod';
import { fetchCatalogVersion, fetchDaemonVersion } from './client.ts';
import type { ClientConfig } from './config.ts';

interface CatalogVerdict {
  clientVersion: string;
  serverVersion: string;
  matches: boolean;
}

/** Holds one verdict per daemon address and instance; `undefined` verdicts are never kept. */
interface VerdictCache {
  check(
    address: URL,
    instance: string,
    run: () => Promise<CatalogVerdict | undefined>,
  ): Promise<CatalogVerdict | undefined>;
}

const MAX_ENTRIES = 16;

let clientVersion: Promise<string> | undefined;

/** The catalog version this client was built with; the snapshot is built once per process. */
export function clientCatalogVersion(): Promise<string> {
  if (clientVersion === undefined) {
    const pending = buildCatalogSnapshot(OPERATIONS).then((snapshot) => snapshot.version);
    clientVersion = pending;
    pending.catch(() => {
      if (clientVersion === pending) clientVersion = undefined;
    });
  }
  return clientVersion;
}

/** The CLI package version, or `undefined` when its manifest cannot be read. */
export function cliPackageVersion(): string | undefined {
  try {
    const manifest: unknown = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );
    const version = (manifest as { version?: unknown } | null)?.version;
    return typeof version === 'string' && version ? version : undefined;
  } catch {
    return undefined;
  }
}

/** Compares the client catalog with the daemon's; rejects when the daemon cannot answer. */
export async function compareCatalogs(
  config: ClientConfig,
): Promise<CatalogVerdict & { instance: string | undefined }> {
  const [clientVersion, served] = await Promise.all([
    clientCatalogVersion(),
    fetchCatalogVersion(config),
  ]);
  return {
    clientVersion,
    serverVersion: served.version,
    matches: clientVersion === served.version,
    instance: served.instance,
  };
}

/** A release version such as `2.2.0` or `2.2.0-rc.1`. */
export const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** Orders two versions by their numeric core only; a pre-release tag is ignored. */
export function compareCore(left: string, right: string): number {
  const parts = (version: string) => version.split(/[-+]/)[0]?.split('.').map(Number) ?? [];
  const [a, b] = [parts(left), parts(right)];
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The value when it is a release version, otherwise `null` (`unknown`, `dev`, missing). */
export function releaseOf(value: string | null | undefined): string | null {
  return typeof value === 'string' && VERSION.test(value) ? value : null;
}

export type UpdateSide = 'client' | 'daemon' | 'both';

/**
 * The side to update. Matching catalogs need no update unless both releases are known and
 * differ; differing catalogs always need one, and name both when the older side is unknown.
 */
function updateSide(
  match: boolean,
  client: string | null,
  daemon: string | null,
): UpdateSide | null {
  if (client === null || daemon === null || client === daemon) return match ? null : 'both';
  const order = compareCore(client, daemon);
  return order < 0 ? 'client' : order > 0 ? 'daemon' : 'both';
}

const daemonSteps =
  "update the daemon with `board update` on the Board's machine, or `board service restart` there if its package is already updated; ask the operator if that machine is not yours";

function sideAdvice(
  side: UpdateSide,
  client: string | null,
  daemon: string | null,
  retry: boolean,
): string {
  const install = `\`npm i -g spur-board@${daemon ?? '<release>'}\``;
  switch (side) {
    case 'client':
      return `This CLI (${client ?? 'unknown'}) is older than the daemon (${daemon ?? 'unknown'}): update this CLI, such as with ${install}${retry ? ', then retry' : ''}.`;
    case 'daemon':
      return `The daemon (${daemon ?? 'unknown'}) is older than this CLI (${client ?? 'unknown'}): ${daemonSteps}.`;
    case 'both':
      return `Which side is older is unknown (this CLI ${client ?? 'unknown'}, the daemon ${daemon ?? 'unknown'}): update the older one; either update this CLI, such as with ${install}, or ${daemonSteps}.`;
  }
}

/** The one-line stderr warning for differing catalogs; releases must have passed `releaseOf`. */
export function mismatchWarning(
  verdict: CatalogVerdict,
  client: string | null,
  daemon: string | null,
): string {
  return `warning: the daemon catalog ${verdict.serverVersion.slice(0, 12)} differs from this CLI's ${verdict.clientVersion.slice(0, 12)}. ${sideAdvice(updateSide(false, client, daemon) ?? 'both', client, daemon, true)}`;
}

/** The one-line stderr notice for matching catalogs on different known releases. */
export function releaseNotice(client: string, daemon: string, side: UpdateSide): string {
  return `notice: this CLI runs ${client} and the daemon ${daemon}; their catalogs match, so commands work, but the skill text can differ. ${sideAdvice(side, client, daemon, false)}`;
}

/** What `board version` prints: both sides' releases and catalogs, and what to update. */
export async function versionReport(config: ClientConfig) {
  const verdict = await compareCatalogs(config);
  const daemon = releaseOf(await fetchDaemonVersion(config));
  const client = releaseOf(cliPackageVersion());
  return {
    verdict,
    report: {
      client: { version: client, catalog: verdict.clientVersion },
      daemon: { version: daemon, catalog: verdict.serverVersion },
      match: verdict.matches,
      sameRelease: client === null || daemon === null ? null : client === daemon,
      update: updateSide(verdict.matches, client, daemon),
    },
  };
}

/**
 * Compares the client catalog with the daemon instance's catalog once per cache entry. Any
 * failure returns `undefined`, so the caller carries on unchanged.
 */
export function checkCatalog(
  config: ClientConfig,
  instance: string,
  cache: VerdictCache,
): Promise<CatalogVerdict | undefined> {
  return cache.check(config.address, instance, () =>
    compareCatalogs(config).catch(() => undefined),
  );
}

/** In-process cache that shares an in-flight check between overlapping callers. */
export function memoryVerdictCache() {
  const entries = new Map<string, Promise<CatalogVerdict | undefined>>();
  const keyOf = (address: URL, instance: string) => `${address.href} ${instance}`;
  return {
    check(
      address: URL,
      instance: string,
      run: () => Promise<CatalogVerdict | undefined>,
    ): Promise<CatalogVerdict | undefined> {
      const key = keyOf(address, instance);
      const held = entries.get(key);
      if (held !== undefined) return held;
      const pending = run();
      entries.set(key, pending);
      void pending.then((verdict) => {
        if (verdict === undefined && entries.get(key) === pending) entries.delete(key);
      });
      return pending;
    },
    remember(address: URL, instance: string, verdict: CatalogVerdict): void {
      entries.set(keyOf(address, instance), Promise.resolve(verdict));
    },
  };
}

const fileEntrySchema = z.object({
  cliPackageVersion: z.string(),
  address: z.string(),
  instance: z.string(),
  clientVersion: z.string(),
  serverVersion: z.string(),
});
type FileEntry = z.output<typeof fileEntrySchema>;

/** The file's entries; a missing, old or corrupt file has none. */
function readEntries<T>(path: string, entry: z.ZodType<T>): T[] {
  try {
    const parsed = z
      .object({ entries: z.array(entry) })
      .safeParse(JSON.parse(readFileSync(path, 'utf8')));
    return parsed.success ? parsed.data.entries : [];
  } catch {
    return [];
  }
}

/** Replaces the file atomically; `false` when it cannot be written. */
function writeEntries(path: string, entries: unknown[]): boolean {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, `${JSON.stringify({ entries })}\n`, { mode: 0o600 });
    renameSync(temporary, path);
    return true;
  } catch {
    try {
      unlinkSync(temporary);
    } catch {
      // Nothing was written.
    }
    return false;
  }
}

/** Verdicts kept across CLI invocations, keyed by CLI package version, address and instance. */
export function fileVerdictCache(path: string, cliVersion: string): VerdictCache {
  return {
    async check(address, instance, run) {
      const matchesKey = (entry: FileEntry) =>
        entry.cliPackageVersion === cliVersion &&
        entry.address === address.href &&
        entry.instance === instance;
      const held = readEntries(path, fileEntrySchema).find(matchesKey);
      if (held !== undefined) {
        return {
          clientVersion: held.clientVersion,
          serverVersion: held.serverVersion,
          matches: held.clientVersion === held.serverVersion,
        };
      }
      const verdict = await run();
      if (verdict !== undefined) {
        const entry = {
          cliPackageVersion: cliVersion,
          address: address.href,
          instance,
          clientVersion: verdict.clientVersion,
          serverVersion: verdict.serverVersion,
        };
        const kept = readEntries(path, fileEntrySchema).filter((item) => !matchesKey(item));
        writeEntries(path, [...kept, entry].slice(-MAX_ENTRIES));
      }
      return verdict;
    },
  };
}

const releaseEntrySchema = z.object({
  address: z.string(),
  instance: z.string(),
  release: z.string().nullable(),
  /** Set while one invocation reads the release: when it reserved the entry, in epoch ms. */
  pendingSince: z.number().optional(),
});

/** How long the catalog-mismatch warning waits for the daemon release. */
const RELEASE_DEADLINE_MS = 2_000;

/**
 * Age after which a reservation counts as left by a process that died. Above the worst-case
 * read: the 2 s connect timeout plus `RELEASE_DEADLINE_MS`.
 */
const RESERVATION_STALE_MS = 10_000;

/**
 * The daemon release for the catalog-mismatch warning, read at most once per daemon address and
 * instance and kept in the file at `path`, failures included as `null`. Before the read the entry
 * is reserved in that file; an invocation that finds a live reservation reads nothing and returns
 * `null`. When the file cannot be written it reads nothing and returns `null`, so a stale client
 * never adds a request per command.
 */
export async function mismatchRelease(
  config: ClientConfig,
  instance: string,
  path: string,
): Promise<string | null> {
  const matchesKey = (entry: { address: string; instance: string }) =>
    entry.address === config.address.href && entry.instance === instance;
  const entries = readEntries(path, releaseEntrySchema);
  const held = entries.find(matchesKey);
  const now = Date.now();
  if (held !== undefined) {
    if (held.pendingSince === undefined) return held.release;
    // Another invocation is reading it; a reservation past the limit was left by a dead one.
    const age = now - held.pendingSince;
    if (age >= 0 && age < RESERVATION_STALE_MS) return null;
  }
  const others = entries.filter((entry) => !matchesKey(entry));
  const reservation = { address: config.address.href, instance, release: null, pendingSince: now };
  if (!writeEntries(path, [...others, reservation].slice(-MAX_ENTRIES))) return null;
  const release = await fetchDaemonVersion({
    ...config,
    responseTimeoutMs: Math.min(config.responseTimeoutMs, RELEASE_DEADLINE_MS),
  }).catch(() => null);
  const kept = readEntries(path, releaseEntrySchema).filter((entry) => !matchesKey(entry));
  writeEntries(
    path,
    [...kept, { address: config.address.href, instance, release }].slice(-MAX_ENTRIES),
  );
  return release;
}
