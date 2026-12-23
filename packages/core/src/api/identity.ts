import {
  SESSION_STATUSES,
  acceptsSession,
  actorIdSchema,
  projectSessionSource,
  sessionSourceForId,
  type ActorId,
  type Config,
} from '@spur-board/contracts';
import type { Store } from '../store/store.ts';
import { CommandError } from '../app/commands.ts';
import { sessionEnded } from '../app/comment-readers.ts';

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

function sessionActor(project: string, session: string, config: Config): ActorId {
  // Parsed first: the hints below quote the project, and a live one can be arbitrary text.
  const actor = actorIdSchema.safeParse(`agent:${project}/${session}`);
  if (!actor.success) throw new CommandError('forbidden', 'Invalid session identity.');
  // A Spur project may be listed under several board projects, with one role in each: the actor
  // names no board project, and every check that grants a right reads the role per project.
  if (!config.projects.some((entry) => entry.spurProjects.some((spur) => spur.name === project))) {
    throw new CommandError(
      'forbidden',
      `Spur project "${project}" is not listed in any spurProjects in the Board's config.yaml (not Spur's spur.yaml), and inside a Spur session a token is not used. Ask the operator to add it under projects[].spurProjects there and restart the Board daemon, or run the command outside a Spur session.`,
    );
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
