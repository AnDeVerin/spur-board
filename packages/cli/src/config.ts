import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  configSchema,
  plainHttpAllowed,
  slackConfigured,
  type Config,
} from '@spur-board/contracts';
import YAML from 'yaml';
import { CliError } from './exit-codes.ts';

export interface ClientConfig {
  address: URL;
  session: string | undefined;
  token: string | undefined;
  connectTimeoutMs: number;
  responseTimeoutMs: number;
}

const CONNECT_TIMEOUT_MS = 2_000;
const RESPONSE_TIMEOUT_MS = 30_000;

/** A relative `BOARD_HOME` counts from `cwd`; relative XDG directories are ignored. */
export function configFile(env: NodeJS.ProcessEnv, home: string, cwd = process.cwd()): string {
  const boardHome = env['BOARD_HOME'];
  if (boardHome) return join(resolve(cwd, boardHome), 'config.yaml');
  const xdg = env['XDG_CONFIG_HOME'];
  return join(xdg && isAbsolute(xdg) ? xdg : join(home, '.config'), 'spur-board', 'config.yaml');
}

/**
 * The directory of the daemon database and its lock. It mirrors `resolvePaths` in
 * packages/daemon/src/config.ts, which resolves a relative `BOARD_HOME` from the daemon's
 * working directory, here `cwd`; the CLI cannot import the daemon package.
 */
export function dataDirectory(env: NodeJS.ProcessEnv, home: string, cwd = process.cwd()): string {
  const boardHome = env['BOARD_HOME'];
  if (boardHome) return resolve(cwd, boardHome);
  const xdg = env['XDG_DATA_HOME'];
  return join(xdg && isAbsolute(xdg) ? xdg : join(home, '.local', 'share'), 'spur-board');
}

/** The parsed config.yaml, or undefined when the file is missing, unreadable or invalid. */
function readBoardConfig(env: NodeJS.ProcessEnv, home: string): Config | undefined {
  try {
    const parsed = YAML.parseDocument(readFileSync(configFile(env, home), 'utf8'));
    if (parsed.errors.length === 0) {
      const config = configSchema.safeParse(parsed.toJS());
      if (config.success) return config.data;
    }
  } catch {
    // A missing or unreadable file has no config; the caller decides what that means.
  }
  return undefined;
}

/** The http.port in config.yaml, or undefined when the file is missing or invalid. */
export function readConfiguredPort(env: NodeJS.ProcessEnv, home: string): number | undefined {
  return readBoardConfig(env, home)?.http.port;
}

/**
 * Whether config.yaml turns Slack on, or undefined when the file is missing or invalid, or when
 * BOARD_DAEMON_URL selects the daemon.
 */
export function boardSlackState(env: NodeJS.ProcessEnv, home: string): boolean | undefined {
  // The local config.yaml may not be the config of the daemon BOARD_DAEMON_URL selects.
  if (env['BOARD_DAEMON_URL']) return undefined;
  const config = readBoardConfig(env, home);
  return config && slackConfigured(config);
}

const SLACK_IDENTITY_HINT =
  'Run the command in a Spur session of a project listed in config.yaml, or run `board token create --name <name> --into <folder>` and ask the operator to approve the request in Slack.';
const SPUR_IDENTITY_HINT =
  'Run the command in a Spur session of a project listed in config.yaml, such as one whose spurProjects role is operator, or send that session the request with `spur send <session id> "<request>"`.';

export function resolveDaemonAddress(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  configuredPort?: number,
): URL {
  const rawAddress = env['BOARD_DAEMON_URL'];
  if (rawAddress === undefined) {
    const port = configuredPort ?? readConfiguredPort(env, home);
    if (port === undefined) {
      // Guessing the default port could reach another board, so nothing is sent.
      throw new CliError(
        'config',
        { environmentVariable: 'BOARD_DAEMON_URL', configPath: configFile(env, home) },
        undefined,
        'Set BOARD_DAEMON_URL to the daemon address, or make config.yaml valid and set http.port in it; `board doctor --offline` names what is wrong.',
      );
    }
    if (port === 0) {
      throw new CliError(
        'config',
        { environmentVariable: 'BOARD_DAEMON_URL', configPath: configFile(env, home) },
        undefined,
        'http.port: 0 assigns a runtime port that clients cannot discover. Set BOARD_DAEMON_URL to the daemon listening address.',
      );
    }
    return new URL(`http://127.0.0.1:${String(port)}`);
  }

  let address: URL;
  try {
    address = new URL(rawAddress);
  } catch {
    throw new CliError('config', { environmentVariable: 'BOARD_DAEMON_URL' });
  }
  if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password) {
    throw new CliError('config', { environmentVariable: 'BOARD_DAEMON_URL' });
  }
  if (!plainHttpAllowed(address)) {
    // The token or session goes in a header, so plain http may reach only this machine.
    throw new CliError(
      'config',
      { environmentVariable: 'BOARD_DAEMON_URL' },
      undefined,
      'Set BOARD_DAEMON_URL to an https: address, or use http: only on a loopback host (localhost, 127.0.0.0/8, [::1]); over plain http to any other host the token or session would travel in clear text.',
    );
  }

  return address;
}

/**
 * The token in file `name` under `<folder>/.spur-board`; undefined when absent, unsafe or empty.
 * The default is the operator token, the only one the client itself uses.
 */
export function tokenInFolder(
  folder: string,
  warn: (message: string) => void,
  name: 'token' | 'integration-token' = 'token',
): string | undefined {
  const directory = join(folder, '.spur-board');
  const file = join(directory, name);
  try {
    const owner = process.getuid?.();
    const directoryInfo = lstatSync(directory);
    if (
      !directoryInfo.isDirectory() ||
      directoryInfo.uid !== owner ||
      (directoryInfo.mode & 0o077) !== 0
    ) {
      throw new Error('unsafe token directory');
    }
    const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    let value: string;
    try {
      const fileInfo = fstatSync(descriptor);
      if (!fileInfo.isFile() || fileInfo.uid !== owner || (fileInfo.mode & 0o077) !== 0) {
        throw new Error('unsafe token file');
      }
      value = readFileSync(descriptor, 'utf8').trimEnd();
    } finally {
      closeSync(descriptor);
    }
    if (value === '') throw new Error('empty token file');
    return value;
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    warn(`Ignoring an unsafe .spur-board/${name} candidate.\n`);
    return undefined;
  }
}

/** A `.git` file or directory marks the worktree root; an unreadable entry counts as one. */
function isWorktreeRoot(folder: string): boolean {
  try {
    lstatSync(join(folder, '.git'));
    return true;
  } catch (error) {
    return !(
      error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    );
  }
}

export function findTokenFile(
  cwd: string,
  home: string,
  warn: (message: string) => void = (message) => {
    process.stderr.write(message);
  },
): string | undefined {
  const current = realpathSync(cwd);
  const boundary = realpathSync(home);
  if (current === boundary) return undefined;
  const toCurrent = relative(boundary, current);
  const outsideHome =
    toCurrent === '..' || toCurrent.startsWith(`..${sep}`) || isAbsolute(toCurrent);
  let folder = current;
  while (folder !== boundary) {
    if (outsideHome) {
      const info = statSync(folder);
      if (info.uid !== process.getuid?.() || (info.mode & 0o002) !== 0) break;
    }
    const token = tokenInFolder(folder, warn);
    if (token !== undefined) return token;
    if (isWorktreeRoot(folder)) break;
    const parent = dirname(folder);
    if (parent === folder) break;
    folder = parent;
  }
  return undefined;
}

/** Where the caller identity came from, in resolution order; never the value itself. */
export type CallerSource = 'SPUR_SESSION' | 'BOARD_TOKEN' | '.spur-board/token';

/**
 * The caller identity: `SPUR_SESSION`, else `BOARD_TOKEN` when defined, else the operator token
 * file found upward from `paths.cwd`. Throws `config` for an empty `BOARD_TOKEN` and
 * `identity_missing` when there is none.
 */
export function resolveCaller(
  env: NodeJS.ProcessEnv,
  paths: { cwd: string; home: string },
): { session: string | undefined; token: string | undefined; source: CallerSource } {
  const session = env['SPUR_SESSION'] || undefined;
  if (session) return { session, token: undefined, source: 'SPUR_SESSION' };
  const fromEnv = env['BOARD_TOKEN'] !== undefined;
  const token = fromEnv ? env['BOARD_TOKEN'] : findTokenFile(paths.cwd, paths.home);
  if (token) {
    return { session: undefined, token, source: fromEnv ? 'BOARD_TOKEN' : '.spur-board/token' };
  }
  // An explicit empty BOARD_TOKEN is a configuration mistake; no identity at all is not.
  if (env['BOARD_TOKEN'] === '') {
    throw new CliError('config', { environmentVariable: 'BOARD_TOKEN' });
  }
  // Slack state unknown (no config.yaml, or BOARD_DAEMON_URL set): the catalog hint covers both.
  const slack = boardSlackState(env, paths.home);
  const hint = slack === undefined ? undefined : slack ? SLACK_IDENTITY_HINT : SPUR_IDENTITY_HINT;
  throw new CliError('identity_missing', undefined, undefined, hint);
}

export function loadClientConfig(
  env: NodeJS.ProcessEnv = process.env,
  paths: { cwd: string; home: string } = { cwd: process.cwd(), home: homedir() },
): ClientConfig {
  const address = resolveDaemonAddress(env, paths.home);
  const { session, token } = resolveCaller(env, paths);
  return {
    address,
    session,
    token,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    responseTimeoutMs: RESPONSE_TIMEOUT_MS,
  };
}

/** Enrollment sends only a hash and works before any operator credential exists. */
export function loadEnrollmentConfig(env: NodeJS.ProcessEnv = process.env): ClientConfig {
  return {
    address: resolveDaemonAddress(env),
    session: undefined,
    token: undefined,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    responseTimeoutMs: RESPONSE_TIMEOUT_MS,
  };
}
