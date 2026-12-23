import { randomUUID } from 'node:crypto';
import { isIPv6, type Socket } from 'node:net';
import {
  INTEGRATION_OPERATIONS,
  errorCodeOf,
  successEnvelopeSchema,
  type Config,
} from '@spur-board/contracts';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { CommandError } from '../app/commands.ts';
import { integrationRefused } from '../app/integration-tokens.ts';
import { isIntegrationOperation } from '../app/integration-views.ts';
import { dispatchOperation, type OperationRegistry } from '../app/operations.ts';
import type { Store } from '../store/store.ts';
import { createIntegrationLimits, gateConnections } from './integration-limits.ts';
import { inputBody, installOperationErrors, notReady } from './ops-route.ts';
import { guardLoopback } from './server.ts';

const OPS_ROUTE = '/v1/ops/:id';
/** Short, so idle keep-alive clients do not hold the connection slots. */
const KEEP_ALIVE_MS = 5000;
/** The bind address of each integration server, so listen and the Host check cannot disagree. */
const binds = new WeakMap<FastifyInstance, string>();

export interface IntegrationOptions {
  readonly store: Store;
  readonly config: Config;
  /** Checked in `Host` until the server is bound; then its real port is. */
  readonly port: number;
  readonly ready: () => boolean;
  /** Whether the daemon is shutting down; read only when `ready()` is false. */
  readonly stopping?: () => boolean;
  readonly clock: { now(): number };
  readonly registry: OperationRegistry;
  /** The accepted integration token of a bearer value, else null (`verifyIntegrationToken`). */
  readonly verifyToken: (token: string) => Promise<{ name: string } | null>;
  /** `path` has no query string; `tokenName` is set only for an accepted token. */
  readonly logRequest: (entry: {
    requestId: string;
    method: string;
    path: string;
    status: number;
    tokenName?: string;
  }) => void;
  /** Called once for each request answered as `unexpected`, before the reply. Must not throw. */
  readonly logError?: (entry: { requestId: string; err: unknown }) => void;
  /** Refused connections past `limits.connections`: the first, then at most once a minute. */
  readonly logConnectionLimit?: (entry: { limit: number; refused: number }) => void;
}

/** Per request: whether its connection closed, and the token whose slot it holds. */
interface RequestState {
  closed: boolean;
  slot: string | undefined;
  /** The connection the request came on, once it holds a slot. */
  socket?: Socket;
}

/** One answer for a mutation, an unlisted or unknown operation and an unknown route. */
const notServed = () => new CommandError('not_found', 'This route is not available.');

/** A 429 that also ends the connection, so a client held at a limit frees its connection slot. */
function overLimit(reply: FastifyReply, seconds: number, hint: string): never {
  reply.header('retry-after', String(seconds));
  reply.header('connection', 'close');
  throw new CommandError('rate_limited', hint);
}

/**
 * Rejects when `work` has not settled within `ms`, so the route answers `unexpected`; the work
 * itself runs on. The deadline lives on this route only: Fastify's `handlerTimeout` would cut
 * streaming replies when set on the server, and on a route it stops once a request body is read.
 */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`The operation did not answer within ${String(ms)} ms.`));
    }, ms);
  });
  return Promise.race([work, late]).finally(() => {
    clearTimeout(timer);
  });
}

/** The Host names served, without the port: the bind address as a URL prints it, then `hosts`. */
function acceptedHosts(config: Config): string[] {
  const { bind, hosts = [] } = config.integrations;
  const literal = isIPv6(bind) ? `[${bind}]` : bind;
  return [new URL(`http://${literal}`).hostname, ...hosts.map((host) => host.toLowerCase())];
}

/**
 * The read-only listener for external integrations; the caller owns listen and close. It serves
 * the operations of `INTEGRATION_OPERATIONS` to an integration bearer and nothing else. What it
 * does not serve is refused before identity and before the body is read, so that answer depends on
 * neither.
 */
export function createIntegrationServer(options: IntegrationOptions): FastifyInstance {
  const { limits } = options.config.integrations;
  // Node checks headersTimeout and requestTimeout only this often; its 30 s default would
  // stretch both bounds.
  const checkMs = Math.min(1000, limits.headersTimeoutMs);
  const app = Fastify({
    logger: false,
    genReqId: () => randomUUID(),
    trustProxy: false,
    bodyLimit: limits.bodyBytes,
    requestTimeout: limits.requestTimeoutMs,
    // Past Node's 408 for a stalled body and the operation deadline, which answer first.
    connectionTimeout: limits.requestTimeoutMs + 2 * checkMs,
    keepAliveTimeout: KEEP_ALIVE_MS,
    // So close() never waits on a client that is still sending its request.
    forceCloseConnections: true,
    http: {
      headersTimeout: limits.headersTimeoutMs,
      // Here too: Node checks headersTimeout against it at construction, before Fastify sets it.
      requestTimeout: limits.requestTimeoutMs,
      connectionsCheckingInterval: checkMs,
    },
  });
  binds.set(app, options.config.integrations.bind);
  const accept = acceptedHosts(options.config);
  const limiter = createIntegrationLimits(limits, options.clock);
  const gate = gateConnections(app.server, {
    max: limits.connections,
    clock: options.clock,
    ...(options.logConnectionLimit === undefined ? {} : { onRefused: options.logConnectionLimit }),
  });
  const callers = new WeakMap<object, string>();
  const states = new WeakMap<object, RequestState>();
  /**
   * The admitted requests of each connection. A pipelined answer still queued behind another one
   * emits neither `finish` nor `close` when the connection goes away, so the socket's own `close`
   * releases them; one listener per socket, however many requests it carries.
   */
  const open = new WeakMap<Socket, Set<RequestState>>();

  function hold(socket: Socket, state: RequestState): void {
    let held = open.get(socket);
    if (held === undefined) {
      const created = new Set<RequestState>();
      held = created;
      open.set(socket, created);
      socket.once('close', () => {
        for (const entry of created) release(entry);
      });
    }
    held.add(state);
    state.socket = socket;
  }

  /** Frees the request's slot once, whether it was answered or its client went away first. */
  function release(state: RequestState | undefined): void {
    if (state?.slot === undefined) return;
    limiter.release(state.slot);
    state.slot = undefined;
    if (state.socket !== undefined) open.get(state.socket)?.delete(state);
  }

  app.addHook('preClose', (done) => {
    gate.destroyLingering();
    done();
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    // Before any await, so a client that goes away during the bearer check leaves no slot.
    const state: RequestState = { closed: false, slot: undefined };
    states.set(request, state);
    reply.raw.once('close', () => {
      state.closed = true;
      release(state);
    });
    guardLoopback(app, options.port, request, accept);
    if (
      request.routeOptions.url !== OPS_ROUTE ||
      !isIntegrationOperation((request.params as { id: string }).id)
    )
      throw notServed();
    if (!options.ready()) throw notReady(options);
    const name = await identify(request, reply);
    // A queued pipelined answer may never see its own close: the socket tells.
    if (state.closed || request.raw.socket.destroyed) return;
    const wait = limiter.admit(name);
    if (wait !== null)
      overLimit(
        reply,
        wait,
        'Wait at least the Retry-After seconds: this token is over its request limits.',
      );
    state.slot = name;
    hold(request.raw.socket, state);
    callers.set(request, name);
  });

  app.addHook('onResponse', (request, reply, done) => {
    release(states.get(request));
    const tokenName = callers.get(request);
    options.logRequest({
      requestId: request.id,
      method: request.method,
      path: request.url.split(/[?#]/, 1)[0] ?? '',
      status: reply.statusCode,
      ...(tokenName === undefined ? {} : { tokenName }),
    });
    done();
  });

  installOperationErrors(app, options);
  app.setNotFoundHandler(() => {
    throw notServed();
  });

  /**
   * The name of the accepted integration token; no other credential counts here. A refused bearer
   * is charged to its source address, and past that limit the answer is `rate_limited`.
   */
  async function identify(request: FastifyRequest, reply: FastifyReply): Promise<string> {
    const bearer = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
    let token: { name: string } | null = null;
    if (bearer !== undefined) {
      try {
        token = await options.verifyToken(bearer);
      } catch {
        throw new CommandError('identity_unavailable', 'Token verification is unavailable.');
      }
    }
    if (token !== null) return token.name;
    const wait = limiter.refused(request.socket.remoteAddress ?? '');
    if (wait !== null)
      overLimit(
        reply,
        wait,
        'Wait at least the Retry-After seconds: this address sent too many refused bearers.',
      );
    throw integrationRefused();
  }

  app.post<{ Params: { id: string } }>(OPS_ROUTE, async (request, reply) => {
    const name = callers.get(request);
    const { id } = request.params;
    if (name === undefined || !isIntegrationOperation(id)) throw notServed();
    const { input } = inputBody(request.body);
    // Before the key is read, so the answer says nothing about the task.
    if (
      id === 'task.get' &&
      typeof input === 'object' &&
      input !== null &&
      Object.hasOwn(input, 'refresh')
    )
      throw new CommandError(
        'usage',
        'Remove refresh: this listener serves stored facts and never reads GitHub.',
      );
    const parsed = INTEGRATION_OPERATIONS[id].input.safeParse(input);
    if (!parsed.success)
      throw new CommandError(errorCodeOf(parsed.error), 'Fix the operation input.');
    const value = await withDeadline(
      dispatchOperation(options, id, parsed.data, `integration:${name}`),
      limits.requestTimeoutMs,
    );
    return reply.send(successEnvelopeSchema.parse({ ok: true, requestId: request.id, value }));
  });

  return app;
}

/** The only supported way to bind the integration listener: on the `integrations.bind` it serves. */
export function listenIntegrationServer(app: FastifyInstance, port: number): Promise<string> {
  const host = binds.get(app);
  if (host === undefined) throw new Error('Not an integration server.');
  return app.listen({ host, port });
}
