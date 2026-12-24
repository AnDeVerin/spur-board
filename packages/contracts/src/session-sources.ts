import type { Config } from './config.ts';
import { err, ok, type Result } from './errors.ts';
import { apiBaseUrl } from './urls.ts';

/** The source id of the Spur session source; the only place the board writes it as a literal. */
export const SPUR_SOURCE_ID = 'spur';

/** The prefix of the source id of every extra session source: `sessions:<name>`. */
export const SESSION_SOURCE_PREFIX = 'sessions:';

/**
 * A source the board reads sessions from: its source id, API address and poll interval; an extra
 * source also has its config name and the id prefix of its sessions.
 */
export interface SessionSource {
  id: string;
  baseUrl: string;
  intervalMs: number;
  name?: string;
  idPrefix?: string;
}

/**
 * The configured session sources, in poll order: Spur, then `adapters.sessionSources` in config
 * order. `sessionSourceForId` names the source that owns a session with no snapshot.
 */
export function sessionSources(
  config: Pick<Config, 'adapters'>,
): readonly [SessionSource, ...SessionSource[]] {
  const { baseUrl, intervalMs } = config.adapters.spur;
  return [
    { id: SPUR_SOURCE_ID, baseUrl, intervalMs },
    ...config.adapters.sessionSources.map((source) => ({
      id: `${SESSION_SOURCE_PREFIX}${source.name}`,
      baseUrl: source.baseUrl,
      intervalMs: source.intervalMs,
      name: source.name,
      idPrefix: source.idPrefix,
    })),
  ];
}

/** The configured session source with this id, or `undefined` for any other source. */
export function sessionSource(
  config: Pick<Config, 'adapters'>,
  id: string,
): SessionSource | undefined {
  return sessionSources(config).find((source) => source.id === id);
}

/** Whether a source id names a session source rather than a tracker or pull request source. */
export function isSessionSource(id: string): boolean {
  return id === SPUR_SOURCE_ID || id.startsWith(SESSION_SOURCE_PREFIX);
}

/** The source id that owns a session id: the extra source whose prefix it has, else Spur. */
export function sessionSourceForId(config: Pick<Config, 'adapters'>, sessionId: string): string {
  const extra = config.adapters.sessionSources.find((source) =>
    sessionId.startsWith(source.idPrefix),
  );
  return extra === undefined ? SPUR_SOURCE_ID : `${SESSION_SOURCE_PREFIX}${extra.name}`;
}

/** The shortest token the board sends to a session source with `auth: token`. */
export const SESSION_SOURCE_TOKEN_MIN = 32;

/** The `secrets.env` key holding a source's token: the name upper-cased, `-` as `_`. */
export function sessionSourceTokenKey(name: string): string {
  return `SESSION_SOURCE_TOKEN_${name.toUpperCase().replaceAll('-', '_')}`;
}

/** The header naming the board's release: on web responses and on every session provider call. */
export const BOARD_VERSION_HEADER = 'x-board-version';

/**
 * The headers of every call to a session source: none for Spur; for a provider, the board's
 * release in `BOARD_VERSION_HEADER` when `boardVersion` is set, plus with `auth: token` the
 * source's own Bearer token. An error names the missing or short key, never its value; a config
 * entry without `auth` counts as `token`.
 */
export function sessionSourceHeaders(
  config: Pick<Config, 'adapters'>,
  sourceId: string,
  secrets: Readonly<Record<string, string>>,
  boardVersion: string | undefined,
): Result<Record<string, string>, string> {
  if (!sourceId.startsWith(SESSION_SOURCE_PREFIX)) return ok({});
  const name = sourceId.slice(SESSION_SOURCE_PREFIX.length);
  const entry = config.adapters.sessionSources.find((source) => source.name === name);
  if (entry === undefined) return ok({});
  const version: Record<string, string> =
    boardVersion === undefined ? {} : { [BOARD_VERSION_HEADER]: boardVersion };
  if ((entry.auth as string | undefined) === 'none') return ok(version);
  const key = sessionSourceTokenKey(name);
  const token = secrets[key];
  if (token === undefined || token === '') {
    return err(`${key} is not set in secrets.env`);
  }
  if (token.length < SESSION_SOURCE_TOKEN_MIN) {
    return err(
      `${key} in secrets.env is shorter than ${String(SESSION_SOURCE_TOKEN_MIN)} characters`,
    );
  }
  // Fetch would strip outer whitespace from the header, so an echo would not match the value.
  if (/\s/.test(token)) return err(`${key} in secrets.env contains whitespace`);
  return ok({ Authorization: `Bearer ${token}`, ...version });
}

/** The first characters of every remote agent credential: `sbra_<session id>.<mac>`. */
export const REMOTE_AGENT_CREDENTIAL_PREFIX = 'sbra_';

/**
 * Whether a bearer value has the shape of a remote agent credential: the prefix, then a session
 * id and a mac split at the last `.`, both non-empty. An operator token can start with `sbra_`,
 * but it never contains a `.`.
 */
export function isRemoteAgentCredential(value: string): boolean {
  if (!value.startsWith(REMOTE_AGENT_CREDENTIAL_PREFIX)) return false;
  const rest = value.slice(REMOTE_AGENT_CREDENTIAL_PREFIX.length);
  const dot = rest.lastIndexOf('.');
  return dot > 0 && dot < rest.length - 1;
}

/** The `secrets.env` key holding a source's remote agent secret, named as its token key. */
export function sessionSourceAgentSecretKey(name: string): string {
  return `SESSION_SOURCE_AGENT_SECRET_${name.toUpperCase().replaceAll('-', '_')}`;
}

/**
 * The secret the remote agent credentials of a session provider are checked with. An error names
 * the key and why it is not usable, never its value; Spur has none.
 */
export function sessionSourceAgentSecret(
  config: Pick<Config, 'adapters'>,
  sourceId: string,
  secrets: Readonly<Record<string, string>>,
): Result<string, string> {
  if (!sourceId.startsWith(SESSION_SOURCE_PREFIX))
    return err('Spur sessions have no remote agent secret');
  const name = sourceId.slice(SESSION_SOURCE_PREFIX.length);
  if (!config.adapters.sessionSources.some((source) => source.name === name))
    return err(`session source ${name} is not configured`);
  const key = sessionSourceAgentSecretKey(name);
  const secret = secrets[key];
  if (secret === undefined || secret === '') return err(`${key} is not set in secrets.env`);
  if (secret.length < SESSION_SOURCE_TOKEN_MIN) {
    return err(
      `${key} in secrets.env is shorter than ${String(SESSION_SOURCE_TOKEN_MIN)} characters`,
    );
  }
  if (/\s/.test(secret)) return err(`${key} in secrets.env contains whitespace`);
  if (secret === secrets[sessionSourceTokenKey(name)])
    return err(`${key} in secrets.env equals ${sessionSourceTokenKey(name)}`);
  return ok(secret);
}

/** The most redirects one session provider request follows. */
export const SESSION_SOURCE_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Whether `target` is on the origin of `base` and inside its path, taken as a directory. */
function insideBase(base: URL, target: URL): boolean {
  if (target.origin !== base.origin) return false;
  const prefix = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  return target.pathname.startsWith(prefix) || target.pathname === prefix.slice(0, -1);
}

/**
 * Where a redirect of an `auth: token` source may go: inside `base`, its API base, and not inside
 * any of `refused`, the deeper API bases of other sources mounted under it on the same origin.
 */
export interface RedirectScope {
  base: URL;
  refused: readonly URL[];
}

/**
 * The redirect scope of a session source that sends a token, or undefined for Spur and for
 * `auth: none`, whose requests follow redirects as plain fetch does: they carry no secret.
 */
export function sessionSourceRedirectScope(
  config: Pick<Config, 'adapters'>,
  sourceId: string,
): RedirectScope | undefined {
  if (!sourceId.startsWith(SESSION_SOURCE_PREFIX)) return undefined;
  const name = sourceId.slice(SESSION_SOURCE_PREFIX.length);
  const entry = config.adapters.sessionSources.find((source) => source.name === name);
  if (entry === undefined || (entry.auth as string | undefined) === 'none') return undefined;
  const base = apiBaseUrl(entry.baseUrl);
  const refused = sessionSources(config)
    .filter((source) => source.id !== sourceId)
    .map((source) => apiBaseUrl(source.baseUrl))
    .filter((other) => other.pathname !== base.pathname && insideBase(base, other));
  return { base, refused };
}

/**
 * One request of an `auth: token` source within its redirect `scope`. It follows a redirect only
 * to a URL on the origin of `scope.base` and inside its path, and never into one of
 * `scope.refused`, at most `SESSION_SOURCE_MAX_REDIRECTS` hops, with fetch's method rules: a
 * 303, or a 301 or 302 on a POST, becomes a GET without the body and `Content-Type`; a 307 or 308
 * keeps the method and body. The other headers, `Authorization`, `Idempotency-Key` and
 * `x-board-version` included, go on every hop, and the final response is the answer. A target
 * outside the scope, a missing `Location` or one hop too many throws, so a token never reaches
 * another provider. The error names no URL.
 */
export async function fetchWithinBase(
  fetcher: typeof fetch,
  scope: RedirectScope,
  url: URL,
  init: RequestInit = {},
): Promise<Response> {
  const { base, refused } = scope;
  let current = url;
  let hopInit: RequestInit = init;
  for (let hop = 0; ; hop++) {
    const response = await fetcher(current, { ...hopInit, redirect: 'manual' });
    const { status } = response;
    if (!REDIRECT_STATUSES.has(status)) return response;
    await response.body?.cancel().catch(() => undefined);
    const why = (reason: string) =>
      new Error(`Session provider redirect not followed (HTTP ${String(status)}): ${reason}`);
    if (hop >= SESSION_SOURCE_MAX_REDIRECTS)
      throw why(`more than ${String(SESSION_SOURCE_MAX_REDIRECTS)} redirects`);
    const location = response.headers.get('location');
    if (location === null) throw why('no Location');
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw why('an invalid Location');
    }
    if (!insideBase(base, next) || refused.some((other) => insideBase(other, next)))
      throw why('a target outside the provider API');
    const method = (hopInit.method ?? 'GET').toUpperCase();
    if (
      (status === 303 && method !== 'GET' && method !== 'HEAD') ||
      ((status === 301 || status === 302) && method === 'POST')
    ) {
      const headers = new Headers(hopInit.headers);
      headers.delete('content-type');
      hopInit = { ...hopInit, method: 'GET', headers, body: null };
    }
    current = next;
  }
}

/**
 * The source id the sessions of a Spur project come from, read from `projects[].spurProjects`
 * and top-level `spurProjects`; `undefined` for a project no entry lists.
 */
export function projectSessionSource(
  config: Pick<Config, 'projects' | 'spurProjects'>,
  project: string,
): string | undefined {
  const entries = [
    ...config.projects.flatMap((board) => board.spurProjects),
    ...config.spurProjects,
  ].filter((entry) => entry.name === project);
  if (entries.length === 0) return undefined;
  const name = entries.find((entry) => entry.sessionSource !== undefined)?.sessionSource;
  return name === undefined ? SPUR_SOURCE_ID : `${SESSION_SOURCE_PREFIX}${name}`;
}

/**
 * Whether a session source owns a session it reports. An extra source owns ids with its prefix
 * whose project is assigned to it. Spur owns ids no extra prefix matches whose project is
 * unlisted or assigned to Spur.
 */
export function acceptsSession(
  config: Pick<Config, 'adapters' | 'projects' | 'spurProjects'>,
  sourceId: string,
  session: { id: string; project: string },
): boolean {
  if (sessionSourceForId(config, session.id) !== sourceId) return false;
  const assigned = projectSessionSource(config, session.project);
  if (sourceId === SPUR_SOURCE_ID) return assigned === undefined || assigned === SPUR_SOURCE_ID;
  return assigned === sourceId;
}

/** How operator texts name a session source: `Spur`, or `session provider <name>`. */
export function sessionSourceLabel(id: string): string {
  return id === SPUR_SOURCE_ID ? 'Spur' : `session provider ${sessionSourceName(id)}`;
}

/** The name the board shows for a session source: `Spur`, or the id without `sessions:`. */
export function sessionSourceName(id: string): string {
  if (id === SPUR_SOURCE_ID) return 'Spur';
  return id.startsWith(SESSION_SOURCE_PREFIX) ? id.slice(SESSION_SOURCE_PREFIX.length) : id;
}
