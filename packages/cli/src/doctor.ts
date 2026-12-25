import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { BlockList, isIPv6 } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import {
  actorIdSchema,
  apiBaseUrl,
  projectSessionSource,
  sessionSourceForId,
  SPUR_SOURCE_ID,
  configSchema,
  DEFAULT_STAND_PORT_RANGE,
  DOCTOR_FIX_MAX,
  isRemoteAgentCredential,
  resolveWebOrigin,
  remoteDoctorReportSchema,
  requiredSecretKeys,
  SKILL_RELOAD_NAMED_MAX,
  SLACK_OFF_FIX,
  SLACK_PARTLY_FIX,
  slackConfigured,
  type ErrorCode,
  sortSkillFiles,
  successEnvelopeSchema,
  type Config,
  type DoctorCheck as DaemonCheck,
} from '@spur-board/contracts';
import YAML from 'yaml';
import { z } from 'zod';
import { fetchDaemonVersion } from './client.ts';
import {
  configFile,
  dataDirectory,
  loadEnrollmentConfig,
  resolveCaller,
  resolveDaemonAddress,
  type ClientConfig,
} from './config.ts';
import { CliError } from './exit-codes.ts';
import { bindLoopback, checkHttpPort } from './port.ts';
import { stampFilesSchema } from './skills.ts';
import { escapeTerminalControls } from './terminal.ts';
import { cliPackageVersion, compareCatalogs, mismatchAdvice, releaseOf } from './version.ts';

export interface DoctorCheck extends DaemonCheck {
  present?: string[];
}

interface SessionProcess {
  id: string;
  project?: string;
  path: string;
  codexHome?: string;
  cwd?: string;
  startAt?: number;
}

export interface DoctorPorts {
  readText(path: string): string;
  secretFile(path: string): { path: string; isFile: boolean; mode: number };
  listDir(path: string): string[];
  exists(path: string): boolean;
  realPath(path: string): string;
  run(
    command: string,
    args: readonly string[],
    env?: NodeJS.ProcessEnv,
  ): {
    exitCode: number;
    stdout: string;
  };
  sessions(): SessionProcess[];
  fetcher: typeof fetch;
  productVersion(): string;
  bind(port: number): Promise<string | null>;
  /** The folder the operator token file is searched upward from. */
  cwd(): string;
}

function systemRun(command: string, args: readonly string[], env?: NodeJS.ProcessEnv) {
  const result = spawnSync(command, [...args], {
    encoding: 'utf8',
    timeout: 5_000,
    ...(env === undefined ? {} : { env }),
  });
  return { exitCode: result.status ?? 1, stdout: result.stdout };
}

function environmentOf(pid: string): Record<string, string> | null {
  try {
    const content = readFileSync(`/proc/${pid}/environ`, 'utf8');
    return Object.fromEntries(
      content
        .split('\0')
        .filter(Boolean)
        .map((entry) => {
          const split = entry.indexOf('=');
          return [entry.slice(0, split), entry.slice(split + 1)];
        }),
    );
  } catch {
    return null;
  }
}

function liveSessions(): SessionProcess[] {
  const sessions: SessionProcess[] = [];
  let pids: string[];
  try {
    pids = readdirSync('/proc').filter((entry) => /^\d+$/.test(entry));
  } catch {
    return sessions;
  }
  for (const pid of pids) {
    const env = environmentOf(pid);
    if (!env?.['SPUR_SESSION'] || !env['PATH']) continue;
    const started = systemRun('ps', ['-o', 'etimes=', '-p', pid]);
    const elapsedSeconds = Number(started.stdout.trim());
    const startAt =
      started.exitCode === 0 && Number.isFinite(elapsedSeconds) && elapsedSeconds >= 0
        ? Date.now() - elapsedSeconds * 1000
        : NaN;
    let cwd: string | undefined;
    try {
      cwd = readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      // The session can still be checked through its CODEX_HOME.
    }
    sessions.push({
      id: env['SPUR_SESSION'],
      ...(env['SPUR_PROJECT'] ? { project: env['SPUR_PROJECT'] } : {}),
      path: env['PATH'],
      ...(env['CODEX_HOME'] ? { codexHome: env['CODEX_HOME'] } : {}),
      ...(cwd ? { cwd } : {}),
      ...(Number.isFinite(startAt) ? { startAt } : {}),
    });
  }
  return sessions;
}

const defaultPorts: DoctorPorts = {
  readText: (path) => readFileSync(path, 'utf8'),
  secretFile: (path) => {
    const resolved = realpathSync(path);
    const stat = statSync(resolved);
    return { path: resolved, isFile: stat.isFile(), mode: stat.mode & 0o777 };
  },
  listDir: readdirSync,
  exists: existsSync,
  realPath: (path) => realpathSync(path),
  run: systemRun,
  sessions: liveSessions,
  fetcher: fetch,
  productVersion: () => {
    const value: unknown = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );
    if (
      value &&
      typeof value === 'object' &&
      'version' in value &&
      typeof value.version === 'string'
    )
      return value.version;
    throw new Error('Invalid package version');
  },
  bind: bindLoopback,
  cwd: () => process.cwd(),
};

function result(id: string, ok: boolean, fix: string): DoctorCheck {
  return { id, status: ok ? 'pass' : 'fail', blocking: !ok, fix: ok ? null : fix };
}

function warning(id: string, fix: string): DoctorCheck {
  return { id, status: 'warning', blocking: false, fix };
}

function subnets(entries: readonly (readonly [string, number])[]): BlockList {
  const list = new BlockList();
  for (const [network, prefix] of entries)
    list.addSubnet(network, prefix, isIPv6(network) ? 'ipv6' : 'ipv4');
  return list;
}

const LOOPBACK = subnets([
  ['127.0.0.0', 8],
  ['::1', 128],
]);
const UNSPECIFIED = subnets([
  ['0.0.0.0', 32],
  ['::', 128],
]);
/** Loopback, private, tailnet (100.64/10, CGNAT) and link-local ranges. */
const NOT_PUBLIC = subnets([
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['100.64.0.0', 10],
  ['169.254.0.0', 16],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
]);

function loopbackOrigin(origin: string): boolean {
  const host = new URL(origin).hostname.replace(/^\[(.*)\]$/, '$1');
  if (host === 'localhost') return true;
  if (!/^[\d.]+$/.test(host) && !host.includes(':')) return false;
  return LOOPBACK.check(host, host.includes(':') ? 'ipv6' : 'ipv4');
}

/**
 * Warns about a remote agents listener on any address but loopback, from config alone: every
 * operation runs there with a session's grants, so only a tunnel or a forward should reach it.
 */
function remoteAgentsBindCheck(config: Config): DoctorCheck {
  const id = 'remoteAgents.bind';
  const { bind, port } = config.remoteAgents;
  if (port === undefined || LOOPBACK.check(bind, isIPv6(bind) ? 'ipv6' : 'ipv4'))
    return result(id, true, '');
  return warning(
    id,
    `remoteAgents.bind ${bind} is not loopback, and the remote agents listener serves every operation over plain HTTP. Bind 127.0.0.1 and reach it through an SSH tunnel or a forward on the same port, or bind the address of one trusted network only.`,
  );
}

/** Warns about an integration listener reachable beyond one trusted network, from config alone. */
function integrationsBindCheck(config: Config, webOrigin: string | undefined): DoctorCheck {
  const id = 'integrations.bind';
  const { bind } = config.integrations;
  if (config.integrations.port === undefined) return result(id, true, '');
  const family = isIPv6(bind) ? 'ipv6' : 'ipv4';
  if (UNSPECIFIED.check(bind, family))
    return warning(
      id,
      `integrations.bind ${bind} serves every network of this host over plain HTTP. Bind the address of one trusted network, such as the host's tailnet address.`,
    );
  if (!NOT_PUBLIC.check(bind, family))
    return warning(
      id,
      `integrations.bind ${bind} is a public address, and the listener serves plain HTTP. Bind a loopback, private or tailnet address.`,
    );
  if (!LOOPBACK.check(bind, family) && webOrigin !== undefined && !loopbackOrigin(webOrigin))
    return warning(
      id,
      `integrations.bind ${bind} is a network address while the web console, which has no login, is published at ${webOrigin}. Keep the console off the integrations network or turn web off.`,
    );
  return result(id, true, '');
}

function unitFile(env: NodeJS.ProcessEnv, home: string): string {
  const xdg = env['XDG_CONFIG_HOME'];
  return join(
    xdg && isAbsolute(xdg) ? xdg : join(home, '.config'),
    'systemd',
    'user',
    'spur-board.service',
  );
}

/** Fails when group or others can access `board.sqlite`; a missing database passes. */
function databasePrivate(path: string, ports: DoctorPorts): DoctorCheck {
  let mode: number;
  try {
    // Not a secret file, but it needs the same resolve and stat.
    mode = ports.secretFile(path).mode;
  } catch {
    return result('database.private', true, '');
  }
  return result(
    'database.private',
    (mode & 0o077) === 0,
    'Set board.sqlite mode to 0600 with chmod 600; the daemon also sets it when it starts.',
  );
}

function localSecrets(config: Config, path: string, ports: DoctorPorts): DoctorCheck {
  let file: ReturnType<DoctorPorts['secretFile']>;
  try {
    file = ports.secretFile(path);
  } catch {
    let candidate: string | undefined;
    try {
      candidate = ports.listDir(dirname(path)).find((name) => {
        if (name === 'secrets.env' || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.env$/.test(name)) return false;
        try {
          return ports.secretFile(join(dirname(path), name)).isFile;
        } catch {
          return false;
        }
      });
    } catch {
      // The missing file is still actionable if its directory cannot be read.
    }
    const fix = candidate
      ? `Create secrets.env with mode 0600; rename ${candidate} to secrets.env if it contains the intended tokens.`
      : 'Create secrets.env as a regular file with mode 0600.';
    return { ...result('secrets', false, fix), present: [] };
  }
  if (!file.isFile)
    return result('secrets', false, 'Make secrets.env a regular file with mode 0600.');
  if (file.mode !== 0o600)
    return result('secrets', false, 'Set secrets.env mode to 0600 with chmod 600.');
  let names: Record<string, string | undefined>;
  try {
    names = parseEnv(ports.readText(file.path));
  } catch {
    names = {};
  }
  const required = requiredSecretKeys(config);
  const missing = required.filter((name) => !names[name]);
  return {
    ...result(
      'secrets',
      missing.length === 0,
      `Add ${missing.join(', ')} to the private secrets.env file.`,
    ),
    present: required.filter((name) => Boolean(names[name])),
  };
}

interface InstallStamp {
  version: string;
  installedAt: number;
  /** Each installed file's last change; null for a stamp written before files were recorded. */
  files: Record<string, { changedAt: number; changedIn: string }> | null;
}

function stamp(ports: DoctorPorts, path: string): InstallStamp | null {
  try {
    const value: unknown = JSON.parse(ports.readText(path));
    if (
      value &&
      typeof value === 'object' &&
      'version' in value &&
      typeof value.version === 'string' &&
      'installedAt' in value &&
      typeof value.installedAt === 'string'
    ) {
      const installedAt = Date.parse(value.installedAt);
      const parsed = stampFilesSchema.safeParse('files' in value ? value.files : undefined);
      const files = parsed.success
        ? Object.fromEntries(
            Object.entries(parsed.data).map(([path, entry]) => [
              path,
              { changedAt: Date.parse(entry.changedAt), changedIn: entry.changedIn },
            ]),
          )
        : null;
      if (Number.isFinite(installedAt)) return { version: value.version, installedAt, files };
    }
  } catch {
    // A missing or invalid stamp is a failed version check.
  }
  return null;
}

/** When a stamp's newest file content arrived and in which version; the install without files. */
function contentChange(entry: InstallStamp): { at: number; version: string } {
  let newest = { at: -Infinity, version: entry.version };
  for (const file of Object.values(entry.files ?? {})) {
    if (file.changedAt > newest.at) newest = { at: file.changedAt, version: file.changedIn };
  }
  return Number.isFinite(newest.at) ? newest : { at: entry.installedAt, version: entry.version };
}

function nodeFromUnit(unit: string): string | null {
  const match = /^ExecStart=(.*)$/m.exec(unit);
  const line = match?.[1];
  if (!line?.startsWith('"')) return null;
  let path = '';
  for (let index = 1; index < line.length; index++) {
    const char = line[index];
    if (char === '"') return line[index + 1] === ' ' ? path : null;
    if (char === '\\') {
      const escaped = line[++index];
      if (escaped !== '\\' && escaped !== '"') return null;
      path += escaped;
    } else if (char === '%') {
      if (line[++index] !== '%') return null;
      path += '%';
    } else {
      if (char === undefined) return null;
      path += char;
    }
  }
  return null;
}

const remoteBaseIds = [
  'web.spurUiOrigin',
  'secrets',
  'jira.credentials',
  'github.credentials',
  'link.rules',
  'spur.api',
  'spur.send',
  'spur.version',
  'operator.path',
  'operator.tokens',
  'curator.sessions',
  'orchestrator.sessions',
] as const;
const remoteSlackIds = [
  'slack.auth',
  'slack.orchestrators_member',
  'slack.feed_member',
  'slack.command',
] as const;
/** The daemon checks this version expects; `slack.reviews_member` only with a reviews channel. */
function remoteIdSet(slackConfigured: boolean, reviews: boolean): string[] {
  if (!slackConfigured) return [...remoteBaseIds, 'slack.configured'];
  const slack: string[] = [...remoteSlackIds];
  if (reviews) slack.splice(slack.indexOf('slack.feed_member') + 1, 0, 'slack.reviews_member');
  return [...remoteBaseIds, ...slack];
}

const unreportedFix =
  'The daemon did not report this check. Restart the user service so the daemon runs the installed version, then rerun board doctor.';

/**
 * The daemon's checks to show: any id it sends, except one the CLI checks itself or sent twice,
 * plus a warning for each check this version expects but the daemon left out.
 */
function remoteMerge(
  remote: readonly DoctorCheck[],
  localIds: ReadonlySet<string>,
  slackConfigured: boolean,
  reviews: boolean,
): DoctorCheck[] {
  const reported = new Set(remote.map((check) => check.id));
  const slack = reported.has('slack.configured')
    ? false
    : remoteSlackIds.some((id) => reported.has(id)) || slackConfigured;
  const seen = new Set(localIds);
  const shown = remote.filter((check) => {
    if (seen.has(check.id)) return false;
    seen.add(check.id);
    return true;
  });
  return [
    ...shown,
    ...remoteIdSet(slack, reviews)
      .filter((id) => id !== 'secrets' && !reported.has(id))
      .map((id) => warning(id, unreportedFix)),
  ];
}

function safeIds(values: readonly string[]): string[] {
  return values.filter((id) => /^[a-zA-Z0-9_-]+$/.test(id)).slice(0, 10);
}

function listing(ids: readonly string[]): string {
  return ids.length ? `: ${ids.join(', ')}` : '';
}

function sessionCount(ids: readonly string[]): string {
  return ids.length === 0
    ? 'sessions'
    : `${String(ids.length)} session${ids.length === 1 ? '' : 's'}`;
}

/** Session ids safe to send to the daemon or Spur: valid actor ids, deduped, sorted, capped. */
function lookupIds(ids: readonly string[]): string[] {
  return [
    ...new Set(
      ids.filter(
        (id) => id.length <= 128 && actorIdSchema.safeParse(`agent:project/${id}`).success,
      ),
    ),
  ]
    .sort()
    .slice(0, 200);
}

const spurSession = z.object({
  id: z.string(),
  status: z.string(),
  runtimeAlive: z.unknown().optional(),
});
type SpurSession = z.infer<typeof spurSession>;

function hasEnded(session: SpurSession): boolean {
  return (
    session.status === 'completed' ||
    session.status === 'killed' ||
    (session.status === 'errored' && session.runtimeAlive === false)
  );
}

/** One session's Spur detail: 'gone' on 404, null when the answer cannot be trusted. */
async function spurSessionDetail(
  id: string,
  base: URL,
  ports: DoctorPorts,
): Promise<SpurSession | 'gone' | null> {
  try {
    const response = await ports.fetcher(new URL(`sessions/${encodeURIComponent(id)}`, base), {
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 404) return 'gone';
    if (response.status !== 200) return null;
    const parsed = spurSession.safeParse(await response.json());
    return parsed.success && parsed.data.id === id ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Process sessions Spur reports as ended: completed, killed, errored with no running agent, or
 * unknown to Spur. Without a readable session list every session counts as live, and a session
 * whose detail cannot be read stays live; ids that fail validation are never sent.
 */
async function endedSessions(
  ids: readonly string[],
  baseUrl: string,
  ports: DoctorPorts,
): Promise<Set<string>> {
  const ended = new Set<string>();
  const queried = lookupIds(ids);
  if (queried.length === 0) return ended;
  const base = apiBaseUrl(baseUrl);
  let listed: SpurSession[];
  try {
    const response = await ports.fetcher(new URL('sessions', base), {
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return ended;
    const parsed = z.array(spurSession).safeParse(await response.json());
    if (!parsed.success) return ended;
    listed = parsed.data;
  } catch {
    return ended;
  }
  const known = new Map(listed.map((session) => [session.id, session]));
  await Promise.all(
    queried.map(async (id) => {
      const session = known.get(id) ?? (await spurSessionDetail(id, base, ports));
      if (session === 'gone' || (session !== null && hasEnded(session))) ended.add(id);
    }),
  );
  return ended;
}

/** Reload states that count for the last content change: delivered or pending, queued after it. */
type ReloadState = 'delivered' | 'pending';

const reloadRecords = z.object({
  sessions: z.array(
    z.object({
      id: z.string(),
      state: z.enum(['delivered', 'pending', 'failed']),
      queuedAt: z.string().nullable(),
    }),
  ),
});

/**
 * The daemon's reload records of the named sessions over every version, so a catch-up delivered
 * under a version between two installs still counts. A daemon that needs a version answers
 * usage; it is then asked once for each of `versions`. Ids travel in the body, never the URL. A
 * record queued before `since`, the last content change, does not count, as after a rollback to
 * a version installed earlier; a delivered record beats a pending one. An unreachable daemon
 * yields no records.
 */
async function reloadStates(
  ids: readonly string[],
  versions: readonly string[],
  since: number,
  address: () => URL,
  ports: DoctorPorts,
): Promise<Map<string, ReloadState>> {
  const states = new Map<string, ReloadState>();
  const sessions = lookupIds(ids);
  if (sessions.length === 0) return states;
  const lookup = async (version?: string) => {
    try {
      const response = await ports.fetcher(new URL('/v1/skills/reloads', address()), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(version === undefined ? { sessions } : { version, sessions }),
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status !== 200) return response.status;
      const envelope = successEnvelopeSchema.safeParse(await response.json());
      return reloadRecords.safeParse(envelope.data?.value).data?.sessions ?? [];
    } catch {
      // Without records every stale session is listed under stop and wake.
      return [];
    }
  };
  const records = [];
  const every = await lookup();
  if (every === 400) {
    for (const version of new Set(versions)) {
      const found = await lookup(version);
      if (typeof found !== 'number') records.push(...found);
    }
  } else if (typeof every !== 'number') records.push(...every);
  for (const record of records) {
    const queuedAt = record.queuedAt === null ? Number.NaN : Date.parse(record.queuedAt);
    if (
      record.state !== 'failed' &&
      sessions.includes(record.id) &&
      Number.isFinite(queuedAt) &&
      queuedAt >= since &&
      states.get(record.id) !== 'delivered'
    ) {
      states.set(record.id, record.state);
    }
  }
  return states;
}

/**
 * What an unreached session should read again: the files changed after the earliest unreached
 * start, or every file when a start or a file change time is unknown or the list is long.
 */
function staleReadAgain(
  stamps: readonly InstallStamp[],
  unreached: readonly string[],
  sessions: readonly { id: string; startAt?: number }[],
  unknownStarts: boolean,
): string {
  const every =
    'read the spur-board skill again, SKILL.md and every file in its references/ folder:';
  const starts = sessions.flatMap((session) =>
    session.startAt !== undefined && unreached.includes(session.id) ? [session.startAt] : [],
  );
  if (unknownStarts || starts.length === 0) return every;
  const since = Math.min(...starts);
  const names = new Set<string>();
  for (const entry of stamps) {
    if (entry.files === null) return every;
    for (const [path, file] of Object.entries(entry.files)) {
      if (file.changedAt > since) names.add(path);
    }
  }
  if (names.size === 0 || names.size > SKILL_RELOAD_NAMED_MAX) return every;
  return `read these files of the spur-board skill again: ${sortSkillFiles(names).join(', ')}, under`;
}

const skillLink = '.agents/skills/spur-board';
const codexVisibilityFix =
  "Add .agents/skills/spur-board to the Spur project's symlinks in its config and start a new session.";
const spurProjectList = z.array(z.object({ id: z.string(), path: z.string() }));
const spurProjectConfig = z.object({
  symlinks: z.array(z.string()).optional(),
  defaultAgent: z.string().optional(),
});

/** Spur's own project list is the only source of each project's main checkout path. */
async function spurProjectPaths(
  baseUrl: string,
  ports: DoctorPorts,
): Promise<Map<string, string> | null> {
  try {
    const response = await ports.fetcher(new URL('projects', apiBaseUrl(baseUrl)), {
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
    const parsed = spurProjectList.safeParse(await response.json());
    return parsed.success
      ? new Map(parsed.data.map((project) => [project.id, project.path]))
      : null;
  } catch {
    return null;
  }
}

function spurProjectEntry(
  ports: DoctorPorts,
  path: string,
  id: string,
): { symlinks: string[]; defaultAgent?: string } | null {
  for (const file of ['spur.yaml', 'spur.yml']) {
    let value: unknown;
    try {
      value = YAML.parse(ports.readText(join(path, file)));
    } catch {
      continue;
    }
    if (!value || typeof value !== 'object' || !('projects' in value)) continue;
    const projects = value.projects;
    if (!projects || typeof projects !== 'object' || !Object.hasOwn(projects, id)) continue;
    const parsed = spurProjectConfig.safeParse((projects as Record<string, unknown>)[id]);
    if (!parsed.success) continue;
    return {
      symlinks: (parsed.data.symlinks ?? []).map((entry) =>
        entry.replace(/^\.\//, '').replace(/\/+$/, ''),
      ),
      ...(parsed.data.defaultAgent === undefined ? {} : { defaultAgent: parsed.data.defaultAgent }),
    };
  }
  return null;
}

function isMissingFile(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}

const CLIENT_MODE_FIX =
  "No config.yaml, so only the client checks run, against BOARD_DAEMON_URL; run board doctor on the Board's machine for the daemon, adapter and provider checks.";
const CLIENT_RETRY_FIX =
  'Reach the daemon at BOARD_DAEMON_URL, then rerun board doctor to complete this check.';
const UNCONFIRMED_FIX = 'The daemon did not confirm the identity; rerun board doctor.';

/**
 * Both listeners serve `/v1/schema`, so a refusal fix states the rule of each. A live session is
 * refused too when its project takes its sessions from another source. Each fix stays within
 * `DOCTOR_FIX_MAX`.
 */
const LISTENER_RULE =
  "At the remote agents listener only the session provider's remote agent credential (sbra_...) is accepted: unset SPUR_SESSION, set BOARD_TOKEN.";

/** The fix for a caller the daemon refused; it names where the caller came from, never its value. */
function refusedFix(caller: ReturnType<typeof resolveCaller>): string {
  if (caller.source === 'SPUR_SESSION')
    return `Refused SPUR_SESSION. ${LISTENER_RULE} At the Board's API: an approved token from the operator; ask them if the project takes its sessions from this provider (sessionSource).`;
  if (caller.token !== undefined && isRemoteAgentCredential(caller.token))
    return "The daemon refused the remote agent credential in BOARD_TOKEN: it works only at the Board's remote agents listener while its session is live. Point BOARD_DAEMON_URL there, or ask the operator for a new credential and whether the project takes its sessions from this provider (sessionSource).";
  return `The daemon refused the token from ${caller.source}. ${LISTENER_RULE} At the Board's API use an approved token from the operator or a live session of a configured project.`;
}

const BUSY_FIX =
  'The daemon at BOARD_DAEMON_URL is busy (rate limited): wait a moment, then rerun board doctor.';

/**
 * The `daemon.available` fix per error of `GET /v1/schema`. The client reports a 503 `starting`
 * as `daemon_unavailable`, so that text covers a starting daemon too; the `starting` row guards a
 * future client that keeps the code. Behind `ssh -L` the local end accepts the connection while
 * the far daemon is down, and the client reports the dropped request as `outcome_unknown`, as it
 * does a body that is not JSON.
 */
const REACH_FIXES: Partial<Record<ErrorCode, string>> = {
  daemon_unavailable:
    "Nothing answered at BOARD_DAEMON_URL, or the daemon is still starting: wait until it is ready and rerun board doctor; if nothing answers then, start the tunnel to the Board's port or correct the address.",
  starting:
    'The daemon at BOARD_DAEMON_URL is still starting: wait until it is ready, then rerun board doctor.',
  outcome_unknown:
    "The connection to BOARD_DAEMON_URL opened, then the answer broke off or was not a Board's: wait and rerun board doctor; then check the tunnel's far end and ask the operator whether the daemon runs; change BOARD_DAEMON_URL last, only if it points at another service.",
  rate_limited: BUSY_FIX,
  stopping:
    'The daemon at BOARD_DAEMON_URL is stopping or restarting: wait for it to come back, then rerun board doctor.',
};
const NOT_A_BOARD_FIX =
  "The service at BOARD_DAEMON_URL did not answer as a Board daemon: point it at the Board's API or its remote agents listener.";

const IDENTITY_WAIT_FIX =
  'The daemon stopped answering, or is starting or restarting: wait until it is ready, then rerun board doctor.';
/** The `identity` fix per error of `status.get`, other than `forbidden`. */
const IDENTITY_FIXES: Partial<Record<ErrorCode, string>> = {
  daemon_unavailable: IDENTITY_WAIT_FIX,
  starting: IDENTITY_WAIT_FIX,
  stopping: IDENTITY_WAIT_FIX,
  identity_unavailable: 'The daemon could not verify the identity right now; rerun board doctor.',
  rate_limited: BUSY_FIX,
};

function fixFor(fixes: Partial<Record<ErrorCode, string>>, error: unknown, fallback: string) {
  return (error instanceof CliError ? fixes[error.code] : undefined) ?? fallback;
}

/**
 * The checks of a machine with no config.yaml that reaches a Board at BOARD_DAEMON_URL: the
 * daemon answers, its catalog matches this CLI's, and it accepts the caller. Fix texts never hold
 * the address, the credential or text from the daemon.
 */
async function clientChecks(
  env: NodeJS.ProcessEnv,
  home: string,
  ports: DoctorPorts,
): Promise<DoctorCheck[]> {
  let base: ClientConfig | undefined;
  let reachFix =
    "Set BOARD_DAEMON_URL to the Board's http: or https: address, such as http://127.0.0.1:<port> at your end of the tunnel.";
  try {
    base = loadEnrollmentConfig(env);
  } catch (error) {
    if (error instanceof CliError && error.hint !== undefined) reachFix = error.hint;
  }
  let caller: ReturnType<typeof resolveCaller> | undefined;
  let identityFix =
    'The CLI could not read the identity on this machine; check the current folder and BOARD_TOKEN, then rerun board doctor.';
  try {
    caller = resolveCaller(env, { cwd: ports.cwd(), home });
  } catch (error) {
    if (error instanceof CliError && error.code === 'identity_missing')
      identityFix =
        'No identity: set BOARD_TOKEN to the remote agent credential (sbra_...) or an approved token, or run in a Spur session that sets SPUR_SESSION.';
    if (error instanceof CliError && error.code === 'config')
      identityFix =
        'BOARD_TOKEN is set but empty: set it to the remote agent credential or an approved token, or unset it.';
  }
  let verdict: Awaited<ReturnType<typeof compareCatalogs>> | undefined;
  if (base !== undefined) {
    try {
      verdict = await compareCatalogs(base);
    } catch (error) {
      reachFix = fixFor(REACH_FIXES, error, NOT_A_BOARD_FIX);
    }
  }
  let release: string | null = null;
  let identity: DoctorCheck;
  if (caller === undefined) {
    identity = result('identity', false, identityFix);
  } else if (base === undefined || verdict === undefined) {
    identity = { ...warning('identity', CLIENT_RETRY_FIX), present: [caller.source] };
  } else {
    try {
      release = await fetchDaemonVersion({ ...base, session: caller.session, token: caller.token });
      identity = { ...result('identity', true, ''), present: [caller.source] };
    } catch (error) {
      const fix =
        error instanceof CliError && error.code === 'forbidden'
          ? refusedFix(caller)
          : fixFor(IDENTITY_FIXES, error, UNCONFIRMED_FIX);
      identity = { ...result('identity', false, fix), present: [caller.source] };
    }
  }
  let versions: DoctorCheck;
  if (verdict === undefined) versions = warning('versions', CLIENT_RETRY_FIX);
  else if (verdict.matches) versions = result('versions', true, '');
  else {
    const advice = mismatchAdvice(verdict, releaseOf(cliPackageVersion()), releaseOf(release));
    versions = result('versions', false, `${advice.charAt(0).toUpperCase()}${advice.slice(1)}`);
  }
  return [
    { id: 'config', status: 'pass', blocking: false, fix: CLIENT_MODE_FIX },
    result('daemon.available', verdict !== undefined, reachFix),
    versions,
    identity,
  ];
}

/** Local preflight remains useful even when the daemon is stopped. */
export async function runDoctor(
  options: {
    env?: NodeJS.ProcessEnv;
    home?: string;
    offline?: boolean;
    ports?: Partial<DoctorPorts>;
  } = {},
): Promise<DoctorCheck[]> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const ports = { ...defaultPorts, ...options.ports };
  const checks: DoctorCheck[] = [];
  let config: Config;
  try {
    const parsed = YAML.parseDocument(ports.readText(configFile(env, home)));
    if (parsed.errors.length > 0) throw new Error('Invalid YAML');
    const validated = configSchema.safeParse(parsed.toJS());
    if (!validated.success) {
      const issue = validated.error.issues[0];
      const path = issue?.path.map(String).join('.') || 'root';
      const fix = `Correct ${path} in config.yaml using the configuration schema`;
      // The issue message names what to change, as for two entries of one Spur project that
      // disagree; a fix over the report's limit keeps the path alone.
      const detailed = issue === undefined ? '' : `${fix}: ${issue.message}`;
      checks.push(
        result(
          'config',
          false,
          detailed !== '' && detailed.length <= DOCTOR_FIX_MAX ? detailed : `${fix}.`,
        ),
      );
      return checks;
    }
    config = validated.data;
    checks.push(result('config', true, 'Correct config.yaml.'));
  } catch (error) {
    const missing = isMissingFile(error);
    if (missing && env['BOARD_DAEMON_URL'] && !options.offline) {
      return clientChecks(env, home, ports);
    }
    checks.push(
      result(
        'config',
        false,
        !missing
          ? 'Create or correct config.yaml using the configuration schema.'
          : env['BOARD_DAEMON_URL']
            ? 'No config.yaml: create it using the configuration schema; the client checks against BOARD_DAEMON_URL do not run with --offline, so rerun board doctor without it.'
            : "No config.yaml: create it using the configuration schema, or on a machine that only runs the client set BOARD_DAEMON_URL to the Board's address to run the client checks.",
      ),
    );
    return checks;
  }
  const webOrigin = resolveWebOrigin(config.web);
  checks.push({
    ...result('web', true, ''),
    present: webOrigin === undefined ? ['off'] : ['on', webOrigin],
  });
  const range = config.stand.portRange ?? DEFAULT_STAND_PORT_RANGE;
  const collisions = [
    ['http.port', config.http.port],
    ['web.port', config.web.port],
  ] as const;
  const overlaps = collisions
    .filter(([, port]) => port !== undefined && port >= range.min && port <= range.max)
    .map(([field, port]) => `${field} ${String(port)}`);
  checks.push(
    overlaps.length === 0
      ? result('stand.port_range', true, '')
      : warning(
          'stand.port_range',
          `Implicit stand port range ${String(range.min)}..${String(range.max)} overlaps ${overlaps.join(', ')}. Set a nonoverlapping stand.portRange. The stand refuses the overlapping ports.`,
        ),
  );
  checks.push(integrationsBindCheck(config, webOrigin));
  checks.push(remoteAgentsBindCheck(config));
  // From config.yaml: the running daemon reads the key at start (`board config get` shows its value).
  checks.push({
    ...result('projects.checksGate', true, ''),
    present: config.projects.map((project) => `${project.id}=${project.checksGate}`),
  });
  if (options.offline) return checks;

  const unitPath = unitFile(env, home);
  let unit: string | null = null;
  try {
    unit = ports.readText(unitPath);
  } catch {
    // Missing unit is reported by the installed check.
  }
  checks.push(result('service.installed', unit !== null, 'Run board service install.'));
  const node = unit === null ? null : nodeFromUnit(unit);
  checks.push(
    result(
      'service.node',
      node !== null && ports.exists(node),
      'Reinstall the service with a valid Node executable path.',
    ),
  );
  checks.push(
    result(
      'service.running',
      ports.run('systemctl', ['--user', 'is-active', 'spur-board.service']).exitCode === 0,
      'Start or restart the user service and inspect its journal.',
    ),
  );
  checks.push(
    result(
      'flock',
      ports.run('flock', ['--version']).exitCode === 0,
      'Install flock from util-linux.',
    ),
  );
  const currentBoard = ports.run('board', ['--version']);
  checks.push(
    currentBoard.exitCode === 0
      ? result('path.current', true, '')
      : warning('path.current', 'Install board into the current PATH.'),
  );

  // Only Spur sessions count: another source's session is neither asked about nor checked.
  const processes = ports
    .sessions()
    .filter((session) => sessionSourceForId(config, session.id) === SPUR_SOURCE_ID);
  const ended = await endedSessions(
    processes.map((session) => session.id),
    config.adapters.spur.baseUrl,
    ports,
  );
  // Every session check reads only sessions Spur does not report as ended.
  const sessions = processes.filter((session) => !ended.has(session.id));
  const live = sessions[0];
  const spurBoard =
    live === undefined ? null : ports.run('board', ['--version'], { HOME: home, PATH: live.path });
  checks.push(
    live === undefined
      ? warning('path.spur', 'Start a Spur session, then rerun board doctor.')
      : spurBoard?.exitCode === 0
        ? result('path.spur', true, '')
        : warning('path.spur', 'Install board into the live Spur session PATH.'),
  );
  // Projects whose sessions come from another session source are not registered in Spur.
  const configured = new Set(
    config.projects
      .flatMap((project) => project.spurProjects.map((spur) => spur.name))
      .filter((name) => projectSessionSource(config, name) === SPUR_SOURCE_ID),
  );
  const codexSessions = sessions.filter(
    (session) => session.codexHome && session.project && configured.has(session.project),
  );
  const projectPaths =
    configured.size === 0 ? null : await spurProjectPaths(config.adapters.spur.baseUrl, ports);
  const states = new Map<string, 'ok' | 'broken' | 'unknown'>();
  const missing: string[] = [];
  const installed = new Set<string>();
  if (projectPaths !== null) {
    // Mirrors the copies installIntoHome writes in skills.ts.
    const codexHome = env['CODEX_HOME'];
    for (const copy of [
      join(home, '.claude', 'skills', 'spur-board'),
      codexHome
        ? join(resolve(codexHome), 'skills', 'spur-board')
        : join(home, '.codex', 'skills', 'spur-board'),
    ]) {
      try {
        installed.add(ports.realPath(copy));
      } catch {
        // A missing copy cannot be a link target.
      }
    }
    for (const name of configured) {
      const path = projectPaths.get(name);
      if (path === undefined) {
        missing.push(name);
        continue;
      }
      const entry = spurProjectEntry(ports, path, name);
      let linkReal: string | null = null;
      try {
        linkReal = ports.realPath(join(path, skillLink));
      } catch {
        // A missing link is a broken install when the project is used by Codex.
      }
      const listed = entry?.symlinks.includes(skillLink) ?? false;
      const used =
        codexSessions.some((session) => session.project === name) ||
        entry?.defaultAgent === 'codex' ||
        listed ||
        linkReal !== null;
      // Without a readable entry only a link to a foreign target is a certain break; deciding a
      // missing link by the live sessions would make the result depend on which ones run.
      const foreignLink = linkReal !== null && !installed.has(linkReal);
      states.set(
        name,
        entry === null
          ? foreignLink
            ? 'broken'
            : 'unknown'
          : used && (linkReal === null || foreignLink || !listed)
            ? 'broken'
            : 'ok',
      );
    }
  }
  const unknown = [...states].filter(([, state]) => state === 'unknown').map(([name]) => name);
  checks.push(
    configured.size === 0
      ? result('skills.codex_visibility', true, codexVisibilityFix)
      : projectPaths === null
        ? warning(
            'skills.codex_visibility',
            'Start Spur or correct adapters.spur.baseUrl in config.yaml, then rerun board doctor to check the Codex skill install.',
          )
        : [...states.values()].includes('broken')
          ? warning('skills.codex_visibility', codexVisibilityFix)
          : missing.length > 0 || unknown.length > 0
            ? warning(
                'skills.codex_visibility',
                [
                  ...(missing.length > 0
                    ? [
                        `Correct spurProjects or projects[].spurProjects in config.yaml or register these projects in Spur${listing(safeIds(missing))}.`,
                      ]
                    : []),
                  ...(unknown.length > 0
                    ? [
                        `Check that projects.<id>.symlinks in each project's spur.yaml lists .agents/skills/spur-board${listing(safeIds(unknown))}.`,
                      ]
                    : []),
                ].join(' '),
              )
            : result('skills.codex_visibility', true, codexVisibilityFix),
  );
  // One session runs many processes (children inherit SPUR_SESSION), each in its own cwd: the
  // session sees the skill when any of them works where the link resolves to an installed copy.
  const seesSkill = (session: SessionProcess): boolean => {
    if (
      session.codexHome !== undefined &&
      ports.exists(join(session.codexHome, 'skills', 'spur-board', 'SKILL.md'))
    )
      return true;
    if (session.cwd === undefined || !ports.exists(join(session.cwd, skillLink, 'SKILL.md')))
      return false;
    try {
      return installed.has(ports.realPath(join(session.cwd, skillLink)));
    } catch {
      return false;
    }
  };
  const seeing = new Set(codexSessions.filter(seesSkill).map((session) => session.id));
  const oldSessions = codexSessions.filter(
    (session) =>
      session.project !== undefined &&
      states.get(session.project) === 'ok' &&
      !seeing.has(session.id),
  );
  checks.push(
    oldSessions.length > 0
      ? warning(
          'sessions.codex_skill',
          `Start new Spur sessions to replace Codex sessions that cannot see the installed spur-board skill${listing(safeIds([...new Set(oldSessions.map((session) => session.id))]))}; Spur links .agents/skills/spur-board only into new worktrees.`,
        )
      : result('sessions.codex_skill', true, 'Start new Spur sessions.'),
  );

  const version = ports.productVersion();
  const stamps = ['.claude', '.codex'].flatMap((agent) =>
    ['spur-board', 'spur-board-setup'].map((skill) =>
      stamp(ports, join(home, agent, 'skills', skill, '.spur-board-install.json')),
    ),
  );
  // Only the spur-board skill is named in reload messages; the setup skill never is.
  const boardStamps = ['.claude', '.codex'].flatMap((agent) => {
    const entry = stamp(
      ports,
      join(home, agent, 'skills', 'spur-board', '.spur-board-install.json'),
    );
    return entry === null ? [] : [entry];
  });
  const newest = boardStamps.reduce<InstallStamp | null>(
    (latest, entry) => (latest === null || entry.installedAt > latest.installedAt ? entry : latest),
    null,
  );
  const content = boardStamps.reduce<{ at: number; version: string } | null>((latest, entry) => {
    const change = contentChange(entry);
    return latest === null || change.at > latest.at ? change : latest;
  }, null);
  const latestChange = content?.at ?? -Infinity;
  // Only sessions of a configured Spur project read the board skill.
  const connected = sessions.filter(
    (session) => session.project !== undefined && configured.has(session.project),
  );
  // Spur lists one entry per pane or process, so one session can appear several times.
  const staleSessions = [
    ...new Set(
      connected
        .filter((session) => session.startAt !== undefined && session.startAt < latestChange)
        .map((session) => session.id),
    ),
  ];
  const undatedSessions = [
    ...new Set(
      connected.filter((session) => session.startAt === undefined).map((session) => session.id),
    ),
  ];
  const listed = [...new Set([...staleSessions, ...undatedSessions])];
  const reloads =
    newest === null || content === null
      ? new Map<string, ReloadState>()
      : await reloadStates(
          listed,
          [content.version, newest.version],
          content.at,
          () => resolveDaemonAddress(env, home, config.http.port),
          ports,
        );
  const unreached = staleSessions.filter((id) => reloads.get(id) === undefined);
  const unknownStarts = undatedSessions.some((id) => reloads.get(id) === undefined);
  const pending = listed.filter((id) => reloads.get(id) === 'pending');
  const forVersion = content === null ? '' : ` for ${content.version}`;
  const readAgain = staleReadAgain(boardStamps, unreached, connected, unknownStarts);
  checks.push(
    unreached.length > 0 || unknownStarts || pending.length > 0
      ? warning(
          'sessions.stale',
          [
            ...(unreached.length > 0 || unknownStarts
              ? [
                  `Stop and wake ${sessionCount(unreached)} started before the spur-board skill files last changed that have no delivered reload message${forVersion}${listing(safeIds(unreached))}; stopping and waking restarts the agent and keeps the conversation. A session can instead ${readAgain} ~/.claude/skills/spur-board/ for Claude Code, ~/.codex/skills/spur-board/ for Codex ($CODEX_HOME/skills/spur-board/ when set); doctor keeps listing it after that.${unknownStarts ? ' Do the same for connected sessions whose start time is unavailable.' : ''}`,
                ]
              : []),
            ...(pending.length > 0
              ? [
                  `The board's reload message${forVersion} is still queued for ${sessionCount(pending)}${listing(safeIds(pending))}; rerun board doctor in a minute.`,
                ]
              : []),
          ].join(' '),
        )
      : result('sessions.stale', true, 'Ask older sessions to re-read the spur-board skill.'),
  );

  // The probe uses the port the daemon listens on, never the client's BOARD_DAEMON_URL.
  const portFix = await checkHttpPort(config.http.port, {
    bind: ports.bind,
    run: (command, args) => Promise.resolve(ports.run(command, args)),
  });
  checks.push(result('http.port', portFix === null, portFix ?? ''));
  checks.push(databasePrivate(join(dataDirectory(env, home), 'board.sqlite'), ports));

  let remote: { version: string; checks: DoctorCheck[] } | null = null;
  try {
    const address = resolveDaemonAddress(env, home, config.http.port);
    const response = await ports.fetcher(new URL('/v1/doctor', address), {
      signal: AbortSignal.timeout(8_000),
    });
    if (response.ok) {
      const parsed = remoteDoctorReportSchema.safeParse(await response.json());
      if (parsed.success) remote = parsed.data;
    }
  } catch {
    // A stopped daemon is itself one actionable failure; local checks remain visible.
  }
  checks.push(result('daemon.available', remote !== null, 'Start or restart the user service.'));
  const secrets = localSecrets(config, join(dirname(configFile(env, home)), 'secrets.env'), ports);
  const daemonSecrets = remote?.checks.find((check) => check.id === 'secrets');
  checks.push(
    secrets.status === 'pass' && daemonSecrets?.status === 'fail'
      ? {
          ...secrets,
          status: 'fail',
          blocking: true,
          fix:
            daemonSecrets.fix ??
            'Add the missing required keys to secrets.env and restart the daemon.',
        }
      : secrets,
  );
  const slackOn = slackConfigured(config);
  const reviewsChannel = config.slack.channels.reviews !== undefined;
  if (remote === null) {
    checks.push(
      ...remoteIdSet(slackOn, reviewsChannel)
        .filter((id) => id !== 'secrets')
        .map((id): DoctorCheck => {
          if (id !== 'slack.configured')
            return warning(id, 'Start the daemon, then rerun board doctor to complete this check.');
          return config.operator?.slack === undefined
            ? { id, status: 'pass', blocking: false, fix: SLACK_OFF_FIX }
            : warning(id, SLACK_PARTLY_FIX);
        }),
    );
  } else {
    const localIds = new Set([...checks.map((check) => check.id), 'versions']);
    checks.push(...remoteMerge(remote.checks, localIds, slackOn, reviewsChannel));
  }
  const availableVersions = [
    ...(currentBoard.exitCode === 0 ? [currentBoard.stdout.trim()] : []),
    ...(spurBoard?.exitCode === 0 ? [spurBoard.stdout.trim()] : []),
    ...stamps.flatMap((entry) => (entry === null ? [] : [entry.version])),
  ];
  checks.push(
    remote !== null && remote.version !== version
      ? result(
          'versions',
          false,
          'Install matching CLI and skills versions, then restart the daemon.',
        )
      : availableVersions.every((available) => available === version)
        ? result('versions', true, '')
        : warning('versions', 'Install matching CLI and skills versions, then restart the daemon.'),
  );
  return checks;
}

export function renderDoctor(checks: readonly DoctorCheck[], json: boolean): string {
  if (json) return JSON.stringify(checks);
  return checks
    .map((check) => {
      const present =
        check.present === undefined ? '' : ` (present: ${check.present.join(', ') || 'none'})`;
      const fix = check.fix === null ? '' : `: ${check.fix}`;
      return escapeTerminalControls(`${check.status.toUpperCase()} ${check.id}${present}${fix}`);
    })
    .join('\n');
}
