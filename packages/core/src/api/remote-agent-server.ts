import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import {
  OPERATIONS,
  buildCatalogSnapshot,
  type Config,
  type OperationId,
} from '@spur-board/contracts';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { CommandError } from '../app/commands.ts';
import type { OperationRegistry } from '../app/operations.ts';
import type { Store } from '../store/store.ts';
import { identifyRemoteAgent, type LiveSession, type RemoteAgentCaller } from './identity.ts';
import {
  createIntegrationLimits,
  createRequestSlots,
  gateConnections,
  type RequestSlot,
} from './integration-limits.ts';
import { acceptedHosts, overLimit } from './integration-server.ts';
import { createOpsRoute, installOperationErrors, notReady } from './ops-route.ts';
import { guardLoopback } from './server.ts';

const OPS_ROUTE = '/v1/ops/:id';
const SCHEMA_ROUTE = '/v1/schema';
/** Short, so idle keep-alive clients do not hold the connection slots. */
const KEEP_ALIVE_MS = 5000;
/** The bind address of each remote agents server, so listen and the Host check cannot disagree. */
const binds = new WeakMap<FastifyInstance, string>();

export interface RemoteAgentOptions {
  readonly store: Store;
  readonly config: Config;
  /** The `secrets.env` values; each source's `SESSION_SOURCE_AGENT_SECRET_<NAME>` checks its macs. */
  readonly secrets: Readonly<Record<string, string>>;
  /** Checked in `Host` until the server is bound; then its real port is. */
  readonly port: number;
  /** Sent as `x-board-instance`; the daemon shares it with the agent API. */
  readonly instance: string;
  readonly ready: () => boolean;
  /** Whether the daemon is shutting down; read only when `ready()` is false. */
  readonly stopping?: () => boolean;
  readonly clock: { now(): number };
  readonly registry: OperationRegistry;
  /** Asks the session source that owns the id; null is its 404. */
  readonly lookupSession: (id: string) => Promise<LiveSession | null>;
  readonly afterOperation?: (response: ServerResponse) => void | Promise<void>;
  readonly runOperation?: <T>(id: OperationId, input: unknown, run: () => Promise<T>) => Promise<T>;
  /** `path` has no query string; `session` is set only for an accepted credential. */
  readonly logRequest: (entry: {
    requestId: string;
    method: string;
    path: string;
    status: number;
    session?: string;
  }) => void;
  /** Called once for each request answered as `unexpected`, before the reply. Must not throw. */
  readonly logError?: (entry: { requestId: string; err: unknown }) => void;
  /** Refused connections past `limits.connections`: the first, then at most once a minute. */
  readonly logConnectionLimit?: (entry: { limit: number; refused: number }) => void;
}

/** One answer for every route this listener does not serve. */
const notServed = () => new CommandError('not_found', 'This route is not available.');

function served(request: FastifyRequest): 'ops' | 'schema' | undefined {
  const route = request.routeOptions.url;
  if (route === OPS_ROUTE && request.method === 'POST') return 'ops';
  if (route === SCHEMA_ROUTE && request.method === 'GET') return 'schema';
  return undefined;
}

/**
 * The listener for agents on another machine; the caller owns listen and close. It serves the
 * catalog schema and every operation, each to the agent of the session a remote agent credential
 * proves, and nothing else. An admitted request is never cut by a timer or a limit, and close
 * waits for the operations it dispatched.
 */
export async function createRemoteAgentServer(
  options: RemoteAgentOptions,
): Promise<FastifyInstance> {
  const { limits } = options.config.remoteAgents;
  // Node checks headersTimeout and requestTimeout only this often; its 30 s default would
  // stretch both bounds.
  const checkMs = Math.min(1000, limits.headersTimeoutMs);
  const app = Fastify({
    logger: false,
    genReqId: () => randomUUID(),
    trustProxy: false,
    bodyLimit: limits.bodyBytes,
    // How long a request may take to arrive; Node never applies it to the answer.
    requestTimeout: limits.requestTimeoutMs,
    // No socket idle timer: it would cut an operation that takes long to answer.
    connectionTimeout: 0,
    keepAliveTimeout: KEEP_ALIVE_MS,
    // So close() never waits on a client that is still sending its request; the preClose hook
    // drains the dispatched operations first.
    forceCloseConnections: true,
    http: {
      headersTimeout: limits.headersTimeoutMs,
      requestTimeout: limits.requestTimeoutMs,
      connectionsCheckingInterval: checkMs,
    },
  });
  binds.set(app, options.config.remoteAgents.bind);
  const snapshot = await buildCatalogSnapshot(OPERATIONS);
  const accept = acceptedHosts(options.config.remoteAgents);
  const limiter = createIntegrationLimits(
    {
      integrationRequestsPerMinute: limits.sessionRequestsPerMinute,
      integrationConcurrent: limits.sessionConcurrent,
      sourceRequestsPerMinute: limits.addressRefusalsPerMinute,
    },
    options.clock,
  );
  const gate = gateConnections(app.server, {
    max: limits.connections,
    clock: options.clock,
    ...(options.logConnectionLimit === undefined ? {} : { onRefused: options.logConnectionLimit }),
  });
  const callers = new WeakMap<object, RemoteAgentCaller>();
  const states = new WeakMap<object, RequestSlot>();
  const slots = createRequestSlots(limiter);
  /**
   * The requests whose operation was dispatched and whose client still waits for the answer; an
   * entry goes on the answer or once the connection closes.
   */
  const dispatched = new Map<object, Promise<void>>();
  /**
   * The operations running, until each settles: a client that goes away does not end its
   * operation, so close waits for these apart from the connections.
   */
  const running = new Set<Promise<unknown>>();
  /**
   * Holds `work` in `running` until a macrotask after it settles, so the handler's next step,
   * `afterOperation`, is tracked before the operation leaves the set.
   */
  function track<T>(work: Promise<T>): Promise<T> {
    const entry = work
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => new Promise<void>((resolve) => setImmediate(resolve)));
    running.add(entry);
    void entry.then(() => running.delete(entry));
    return work;
  }
  const runOperation: NonNullable<RemoteAgentOptions['runOperation']> = (id, input, run) =>
    track(options.runOperation === undefined ? run() : options.runOperation(id, input, run));
  const { afterOperation } = options;
  const answered = new WeakMap<object, () => void>();

  /**
   * Set once close starts. With `ready()` false, the daemon's own shutdown, it makes a request not
   * dispatched by then be answered before it runs.
   */
  let draining = false;

  app.addHook('preClose', async () => {
    draining = true;
    // Fastify runs this before it closes the connections, so no answer is cut. A request that
    // was dispatched while an earlier one drained is waited for too.
    while (dispatched.size > 0 || running.size > 0)
      await Promise.all([...dispatched.values(), ...running]);
    gate.destroyLingering();
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    reply.header('x-board-instance', options.instance);
    // Before any await, so a client that goes away during the identity check leaves no slot.
    const state = slots.track(reply.raw);
    states.set(request, state);
    guardLoopback(app, options.port, request, accept);
    const route = served(request);
    if (route === undefined) throw notServed();
    if (!options.ready()) throw notReady(options);
    if (route === 'schema') return;
    const caller = await identify(request, reply, state);
    // A queued pipelined answer may never see its own close: the socket tells.
    if (state.closed || request.raw.socket.destroyed) {
      slots.release(state);
      return;
    }
    callers.set(request, caller);
  });

  // The body is in: from here the operation runs, and close waits for its answer.
  app.addHook('preHandler', async (request, reply) => {
    if (!callers.has(request)) return;
    // Once shutdown begins, by the daemon or this listener's close, no operation starts: it has
    // not run, so the client may retry it on the next daemon.
    if (draining) throw notReady({ stopping: () => true });
    if (!options.ready()) throw notReady(options);
    let done!: () => void;
    const promise = new Promise<void>((resolve) => (done = resolve));
    const { socket } = request.raw;
    // Both listeners go once the request is answered, so a keep-alive connection keeps none.
    const finish = () => {
      reply.raw.removeListener('close', finish);
      socket.removeListener('close', finish);
      dispatched.delete(request);
      done();
    };
    answered.set(request, finish);
    dispatched.set(request, promise);
    reply.raw.once('close', finish);
    socket.once('close', finish);
  });

  app.addHook('onResponse', (request, reply, done) => {
    slots.release(states.get(request));
    answered.get(request)?.();
    const session = callers.get(request)?.session;
    options.logRequest({
      requestId: request.id,
      method: request.method,
      path: request.url.split(/[?#]/, 1)[0] ?? '',
      status: reply.statusCode,
      ...(session === undefined ? {} : { session }),
    });
    done();
  });

  installOperationErrors(app, options);
  app.setNotFoundHandler(() => {
    throw notServed();
  });

  /**
   * The agent the credential proves; no other credential counts here. Once the mac proves the
   * session, the request takes one of its slots and charges its rate before any lookup, and every
   * later refusal frees the slot. A credential refused before that is charged to its client
   * address, and past that limit the answer is `rate_limited`; a proven one never is.
   */
  async function identify(
    request: FastifyRequest,
    reply: FastifyReply,
    state: RequestSlot,
  ): Promise<RemoteAgentCaller> {
    // An object: TypeScript does not see the write in the callback.
    const proven = { session: false };
    try {
      return await identifyRemoteAgent(
        options,
        {
          session: request.headers['x-board-session'],
          authorization: request.headers.authorization,
        },
        (session) => {
          proven.session = true;
          const wait = limiter.admit(session);
          if (wait !== null)
            overLimit(
              reply,
              wait,
              'Wait at least the Retry-After seconds: this session is over its request limits.',
            );
          slots.hold(state, request.raw.socket, session);
        },
      );
    } catch (error) {
      slots.release(state);
      if (!proven.session && error instanceof CommandError && error.code === 'forbidden') {
        const wait = limiter.refused(request.socket.remoteAddress ?? '');
        if (wait !== null)
          overLimit(
            reply,
            wait,
            'Wait at least the Retry-After seconds: this address sent too many refused credentials.',
          );
      }
      throw error;
    }
  }

  app.get(SCHEMA_ROUTE, async (_request, reply) => reply.send(snapshot));

  createOpsRoute(app, {
    ...options,
    runOperation,
    ...(afterOperation === undefined
      ? {}
      : { afterOperation: (response) => track(Promise.resolve(afterOperation(response))) }),
    identify: (request) => {
      const caller = callers.get(request);
      if (caller === undefined)
        return Promise.reject(new Error('Operation identity was not resolved.'));
      // Client-reported, so only the two client write paths count; anything else records none.
      const via = request.headers['x-board-via'];
      return Promise.resolve(via === 'cli' || via === 'mcp' ? { ...caller, via } : caller);
    },
  });

  return app;
}

/** The only supported way to bind the remote agents listener: on the `remoteAgents.bind` it serves. */
export function listenRemoteAgentServer(app: FastifyInstance, port: number): Promise<string> {
  const host = binds.get(app);
  if (host === undefined) throw new Error('Not a remote agents server.');
  return app.listen({ host, port });
}
