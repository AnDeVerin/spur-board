import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  REMOTE_AGENT_CREDENTIAL_PREFIX,
  SESSION_STATUSES,
  SPUR_SOURCE_ID,
  acceptsSession,
  actorIdSchema,
  projectSessionSource,
  sessionSourceAgentSecret,
  sessionSourceForId,
  type ActorId,
  type Config,
} from '@spur-board/contracts';
import type { Store } from '../store/store.ts';
import { CommandError } from '../app/commands.ts';
import { sessionEnded } from '../app/comment-readers.ts';
import { scanTransaction } from '../app/secrets.ts';
import { vanishSession } from '../app/session-sources.ts';

/** A normalized response from the live session-detail endpoint. A null result means 404. */
export interface LiveSession {
  readonly project: string;
  readonly status: string;
}

export interface IdentityPorts {
  readonly store: Store;
  readonly config: Config;
  readonly lookupSession: (id: string) => Promise<LiveSession | null>;
  readonly verifyToken: (token: string) => Promise<{ name: string } | null>;
}

export interface IdentifiedCaller {
  readonly actor: ActorId;
  readonly tokenName?: string;
  /** The write path the agent API accepted from `x-board-via`; absent otherwise. */
  readonly via?: 'cli' | 'mcp';
}

const spurSessionUnlisted = (project: string) =>
  `Spur project "${project}" is not listed in any spurProjects in the Board's config.yaml (not Spur's spur.yaml), and inside a Spur session a token is not used. Ask the operator to add it under projects[].spurProjects there and restart the Board daemon, or run the command outside a Spur session.`;

function sessionActor(
  project: string,
  session: string,
  config: Config,
  unlisted: (project: string) => string = spurSessionUnlisted,
): ActorId {
  // Parsed first: the hints below quote the project, and a live one can be arbitrary text.
  const actor = actorIdSchema.safeParse(`agent:${project}/${session}`);
  if (!actor.success) throw new CommandError('forbidden', 'Invalid session identity.');
  // A Spur project may be listed under several board projects, with one role in each: the actor
  // names no board project, and every check that grants a right reads the role per project.
  if (!config.projects.some((entry) => entry.spurProjects.some((spur) => spur.name === project))) {
    throw new CommandError('forbidden', unlisted(project));
  }
  return actor.data;
}

/** Resolve the caller at the HTTP boundary; a session header always outranks a token. */
export async function identifyCaller(
  ports: IdentityPorts,
  headers: { session: string | undefined; authorization: string | undefined },
): Promise<IdentifiedCaller> {
  const { session, authorization } = headers;
  if (session !== undefined) {
    if (!actorIdSchema.safeParse(`agent:project/${session}`).success) {
      throw new CommandError('forbidden', 'Invalid session identity.');
    }
    const snapshot = await ports.store.db
      .selectFrom('session_snapshot')
      .select(['spur_project', 'ended_at', 'raw_state', 'state', 'source'])
      .where('id', '=', session)
      .executeTakeFirst();
    if (snapshot !== undefined) {
      if (sessionEnded(snapshot)) throw new CommandError('forbidden', 'The session has ended.');
      // A session whose project moved to another source no longer belongs to its source.
      const project = snapshot.spur_project;
      if (!acceptsSession(ports.config, snapshot.source, { id: session, project })) {
        throw new CommandError(
          'forbidden',
          `Session ${session} comes from session source ${snapshot.source}, which no longer takes the sessions of Spur project "${project}".`,
        );
      }
      return { actor: sessionActor(snapshot.spur_project, session, ports.config) };
    }
    let live: LiveSession | null;
    try {
      live = await ports.lookupSession(session);
    } catch {
      throw new CommandError('identity_unavailable', 'Session identity is unavailable.');
    }
    if (live === null) throw new CommandError('forbidden', 'Unknown session.');
    if (
      typeof live !== 'object' ||
      typeof live.project !== 'string' ||
      typeof live.status !== 'string' ||
      !SESSION_STATUSES.some((status) => status === live.status)
    ) {
      throw new CommandError('identity_unavailable', 'Invalid session response.');
    }
    if (live.status === 'completed' || live.status === 'killed') {
      throw new CommandError('forbidden', 'The session has ended.');
    }
    // The source that owns the id answered; its project must take its sessions from that source.
    const assigned = projectSessionSource(ports.config, live.project);
    const owner = sessionSourceForId(ports.config, session);
    if (assigned !== undefined && assigned !== owner) {
      throw new CommandError(
        'forbidden',
        `Session ${session} comes from session source ${owner}, but Spur project "${live.project}" takes its sessions from ${assigned}.`,
      );
    }
    return { actor: sessionActor(live.project, session, ports.config) };
  }
  const bearer = authorization?.match(/^Bearer (\S+)$/i)?.[1];
  if (bearer !== undefined) {
    try {
      const token = await ports.verifyToken(bearer);
      if (token !== null) return { actor: 'operator', tokenName: token.name };
    } catch {
      throw new CommandError('identity_unavailable', 'Token verification is unavailable.');
    }
  }
  throw new CommandError('forbidden', 'A session or accepted token is required.');
}

/** Actor-only form used where audit metadata is unnecessary. */
export async function identify(
  ports: IdentityPorts,
  headers: { session: string | undefined; authorization: string | undefined },
): Promise<ActorId> {
  return (await identifyCaller(ports, headers)).actor;
}

/** The mac of a remote agent credential: HMAC-SHA256 of the session id, unpadded base64url. */
function remoteAgentMac(secret: string, id: string): string {
  return createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(Buffer.from(id, 'utf8'))
    .digest('base64url');
}

/** The credential a session provider gives the session `id`: `sbra_<id>.<mac>`. */
export function remoteAgentCredential(secret: string, id: string): string {
  return `${REMOTE_AGENT_CREDENTIAL_PREFIX}${id}.${remoteAgentMac(secret, id)}`;
}

export interface RemoteAgentPorts {
  readonly store: Store;
  readonly config: Config;
  readonly secrets: Readonly<Record<string, string>>;
  readonly clock: { now(): number };
  /** Asks the source that owns the id; null is its 404. */
  readonly lookupSession: (id: string) => Promise<LiveSession | null>;
}

export interface RemoteAgentCaller extends IdentifiedCaller {
  /** The verified session id: the key of its limits and of its request logs. */
  readonly session: string;
}

const MAC = /^[A-Za-z0-9_-]{43}$/;

/**
 * The one answer to every credential that does not prove a session the board can know: malformed,
 * padded, a prefix no source with a secret owns, a wrong mac, or a 404 for a never-seen id.
 */
const remoteRefused = () =>
  new CommandError(
    'forbidden',
    'Send the remote agent credential your session provider gave this session, as BOARD_TOKEN.',
  );

const remoteEnded = () => new CommandError('forbidden', 'The session has ended.');

const remoteUnlisted = (project: string) =>
  `Session project "${project}" has no role in any Board project; ask the operator to list it under projects[].spurProjects.`;

/** The session id of a well-formed credential whose mac its source's secret proves, else null. */
function verifiedSession(
  ports: Pick<RemoteAgentPorts, 'config' | 'secrets'>,
  bearer: string,
): { id: string; source: string } | null {
  if (!bearer.startsWith(REMOTE_AGENT_CREDENTIAL_PREFIX)) return null;
  const rest = bearer.slice(REMOTE_AGENT_CREDENTIAL_PREFIX.length);
  const dot = rest.lastIndexOf('.');
  if (dot <= 0) return null;
  const id = rest.slice(0, dot);
  const mac = rest.slice(dot + 1);
  if (!MAC.test(mac) || !actorIdSchema.safeParse(`agent:project/${id}`).success) return null;
  const source = sessionSourceForId(ports.config, id);
  if (source === SPUR_SOURCE_ID) return null;
  const secret = sessionSourceAgentSecret(ports.config, source, ports.secrets);
  if (!secret.ok) return null;
  const expected = Buffer.from(remoteAgentMac(secret.value, id), 'utf8');
  const given = Buffer.from(mac, 'utf8');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return { id, source };
}

/** A lookup whose answer is checked: null for a 404, else a live session; anything else throws. */
async function lookedUp(ports: RemoteAgentPorts, id: string): Promise<LiveSession | null> {
  const live = await ports.lookupSession(id);
  if (live === null) return null;
  if (
    typeof live !== 'object' ||
    typeof live.project !== 'string' ||
    typeof live.status !== 'string' ||
    !SESSION_STATUSES.some((status) => status === live.status)
  )
    throw new Error('Invalid session response.');
  return live;
}

const liveEnded = (live: LiveSession) => live.status === 'completed' || live.status === 'killed';

/**
 * Resolve a caller of the remote agents listener from its credential only: the agent of the
 * session the mac proves, as `x-board-session` would name it locally. A session header is
 * refused, and no other credential counts here. `admit` runs once the mac proves the session id,
 * before any read or lookup; it throws to refuse the request.
 */
export async function identifyRemoteAgent(
  ports: RemoteAgentPorts,
  headers: { session: string | string[] | undefined; authorization: string | undefined },
  admit: (session: string) => void = () => undefined,
): Promise<RemoteAgentCaller> {
  if (headers.session !== undefined)
    throw new CommandError(
      'forbidden',
      'This listener takes no session header: unset SPUR_SESSION and send only BOARD_TOKEN.',
    );
  const bearer = headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
  const verified = bearer === undefined ? null : verifiedSession(ports, bearer);
  if (verified === null) throw remoteRefused();
  const { id, source } = verified;
  admit(id);
  const snapshot = await ports.store.db
    .selectFrom('session_snapshot')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst();
  let project: string;
  if (snapshot !== undefined) {
    project = snapshot.spur_project;
    if (snapshot.source !== source)
      throw new CommandError(
        'forbidden',
        `Session ${id} is stored under session source ${snapshot.source}, not ${source}.`,
      );
    if (sessionEnded(snapshot)) throw remoteEnded();
    if (!acceptsSession(ports.config, source, { id, project }))
      throw new CommandError(
        'forbidden',
        `Session ${id} comes from session source ${source}, which no longer takes the sessions of Spur project "${project}".`,
      );
    // Missing from the source's last complete listing: ask whether it still runs.
    if (snapshot.absent_since !== null) {
      let live: LiveSession | null | undefined;
      try {
        live = await lookedUp(ports, id);
      } catch {
        // A seen session stays usable while its source cannot answer.
        live = undefined;
      }
      if (live === null) {
        await endConfirmed(ports, id, source);
        throw remoteEnded();
      }
      if (live !== undefined && liveEnded(live)) {
        await endConfirmed(
          ports,
          id,
          source,
          live.status === 'completed'
            ? { reason: 'complete', lifecycle: 'completed' }
            : { reason: 'kill', lifecycle: 'killed' },
        );
        throw remoteEnded();
      }
    }
  } else {
    let live: LiveSession | null;
    try {
      live = await lookedUp(ports, id);
    } catch {
      throw new CommandError('identity_unavailable', 'Session identity is unavailable.');
    }
    if (live === null) throw remoteRefused();
    if (liveEnded(live)) throw remoteEnded();
    if (projectSessionSource(ports.config, live.project) !== source)
      throw new CommandError(
        'forbidden',
        `Session ${id} comes from session source ${source}, but Spur project "${live.project}" does not take its sessions from it.`,
      );
    project = live.project;
  }
  return { actor: sessionActor(project, id, ports.config, remoteUnlisted), session: id };
}

/**
 * Ends a session its source confirmed gone (a 404, as vanished) or ended (`end`), only if the
 * row, read again in the write transaction, is still unended, still absent and still from that
 * source: a listing in between wins.
 */
async function endConfirmed(
  ports: RemoteAgentPorts,
  id: string,
  source: string,
  end?: Parameters<typeof vanishSession>[3],
): Promise<void> {
  const at = new Date(ports.clock.now()).toISOString();
  await scanTransaction(
    ports.store,
    ports.config,
    async (trx) => {
      const row = await trx
        .selectFrom('session_snapshot')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (
        row === undefined ||
        row.ended_at !== null ||
        row.absent_since === null ||
        row.source !== source
      )
        return;
      await vanishSession(trx, row, at, end);
    },
    ports.clock,
  );
}
