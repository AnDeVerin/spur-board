import { randomUUID } from 'node:crypto';
import {
  INTEGRATION_OPERATIONS,
  errorCodeOf,
  successEnvelopeSchema,
  type Config,
} from '@spur-board/contracts';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { CommandError } from '../app/commands.ts';
import { integrationRefused } from '../app/integration-tokens.ts';
import { isIntegrationOperation } from '../app/integration-views.ts';
import { dispatchOperation, type OperationRegistry } from '../app/operations.ts';
import type { Store } from '../store/store.ts';
import { inputBody, installOperationErrors, notReady } from './ops-route.ts';
import { guardLoopback } from './server.ts';

const OPS_ROUTE = '/v1/ops/:id';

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
}

/** One answer for a mutation, an unlisted or unknown operation and an unknown route. */
const notServed = () => new CommandError('not_found', 'This route is not available.');

/**
 * The read-only listener for external integrations; the caller owns listen and close. It serves
 * the operations of `INTEGRATION_OPERATIONS` to an integration bearer and nothing else. What it
 * does not serve is refused before identity and before the body is read, so that answer depends on
 * neither.
 */
export function createIntegrationServer(options: IntegrationOptions): FastifyInstance {
  const app = Fastify({ logger: false, genReqId: () => randomUUID(), trustProxy: false });
  const callers = new WeakMap<object, string>();

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    guardLoopback(app, options.port, request);
    if (
      request.routeOptions.url !== OPS_ROUTE ||
      !isIntegrationOperation((request.params as { id: string }).id)
    )
      throw notServed();
    if (!options.ready()) throw notReady(options);
    callers.set(request, await identify(request));
  });

  app.addHook('onResponse', (request, reply, done) => {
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

  /** The name of the accepted integration token; no other credential counts here. */
  async function identify(request: FastifyRequest): Promise<string> {
    const bearer = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
    if (bearer === undefined) throw integrationRefused();
    let token: { name: string } | null;
    try {
      token = await options.verifyToken(bearer);
    } catch {
      throw new CommandError('identity_unavailable', 'Token verification is unavailable.');
    }
    if (token === null) throw integrationRefused();
    return token.name;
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
    const value = await dispatchOperation(options, id, parsed.data, `integration:${name}`);
    return reply.send(successEnvelopeSchema.parse({ ok: true, requestId: request.id, value }));
  });

  return app;
}

/** The only supported way to bind the integration listener. */
export function listenIntegrationServer(app: FastifyInstance, port: number): Promise<string> {
  return app.listen({ host: '127.0.0.1', port });
}
