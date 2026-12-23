import type { Config } from './config.ts';
import { err, ok, type Result } from './errors.ts';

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

/**
 * The headers of every call to a session source: none for Spur or `auth: none`, else the
 * source's own Bearer token. An error names the missing or short key, never its value; a
 * config entry without `auth` counts as `token`.
 */
export function sessionSourceHeaders(
  config: Pick<Config, 'adapters'>,
  sourceId: string,
  secrets: Readonly<Record<string, string>>,
): Result<Record<string, string>, string> {
  if (!sourceId.startsWith(SESSION_SOURCE_PREFIX)) return ok({});
  const name = sourceId.slice(SESSION_SOURCE_PREFIX.length);
  const entry = config.adapters.sessionSources.find((source) => source.name === name);
  if (entry === undefined || (entry.auth as string | undefined) === 'none') return ok({});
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
  return ok({ Authorization: `Bearer ${token}` });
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
