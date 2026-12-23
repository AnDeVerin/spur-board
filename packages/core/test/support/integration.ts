import { createHash } from 'node:crypto';
import { type PrPoller } from '@spur-board/contracts';
import type { FastifyInstance } from 'fastify';
import { afterEach, expect, vi } from 'vitest';
import {
  createIntegrationServer,
  createOperationRegistry,
  requestToken,
  verifyIntegrationToken,
  type IntegrationOptions,
  type Store,
} from '../../src/index.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { decideTokenInTransaction } from '../../src/app/tokens.ts';
import { openTempStore } from './store.ts';
import {
  FOREIGN_SOURCE,
  HOST,
  integrationConfig,
  NOW,
  OWN_MIRROR,
  OWN_SOURCE,
  OWN_TRACKER,
  PORT,
  SHARED_SOURCE,
} from './integration-fixture.ts';
import { seedBoard } from './integration-rows.ts';

export * from './integration-fixture.ts';

// The store, tokens and listener of the integration tests, and how they compare two refusals.

const stores: Store[] = [];
const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) await store.close();
});

export function trackApp(app: FastifyInstance): FastifyInstance {
  apps.push(app);
  return app;
}

export function emptyStore(): Store {
  const { store } = openTempStore('integration-');
  stores.push(store);
  return store;
}

/** A store with both projects' tasks. */
export async function seededStore(): Promise<Store> {
  const store = emptyStore();
  await store.transaction(seedBoard);
  return store;
}

export const hashOf = (secret: string) => createHash('sha256').update(secret).digest('hex');

/** Requests an integration token as the enrolling host does. */
export function enrollIntegration(
  store: Store,
  patch: { name?: string; secret?: string; projects?: string[]; validUntil?: string } = {},
  at = new Date(NOW),
  config = integrationConfig,
) {
  const { name = 'watcher', secret = SECRET, projects = ['a'], validUntil } = patch;
  return requestToken(
    store,
    config,
    {
      kind: 'integration',
      name,
      folder: `workspace/${name}`,
      host: 'local',
      hash: hashOf(secret),
      projects,
      ...(validUntil === undefined ? {} : { validUntil }),
    },
    at,
  );
}

export const SECRET = 'integration-secret-value';

/** Requests an operator token as the enrolling host does. */
export const enrollOperator = (
  store: Store,
  name = 'desk',
  secret = 'operator-secret',
  when = new Date(NOW),
) =>
  requestToken(
    store,
    integrationConfig,
    { name, folder: `workspace/${name}`, host: 'local', hash: hashOf(secret) },
    when,
  );

/** The journal events of tokens, oldest first. */
export const tokenEvents = async (store: Store) =>
  (
    await store.db
      .selectFrom('event')
      .select(['kind', 'actor', 'payload'])
      .where('kind', 'like', 'token_%')
      .orderBy('id')
      .execute()
  ).map(({ kind, actor, payload }) => ({ kind, actor, payload: JSON.parse(payload) as unknown }));

/** Presses Approve or Deny on the request of token `name`. */
export async function decideToken(
  store: Store,
  name: string,
  decision: 'approve' | 'deny' = 'approve',
  at = new Date(NOW),
) {
  const item = await store.db
    .selectFrom('operator_item')
    .select('id')
    .where('item_key', '=', `token:${name}`)
    .orderBy('id', 'desc')
    .executeTakeFirstOrThrow();
  return scanTransaction(store, integrationConfig, (trx) =>
    decideTokenInTransaction(trx, item.id, decision, at),
  );
}

export async function approvedToken(
  store: Store,
  patch: Parameters<typeof enrollIntegration>[1] = {},
  config = integrationConfig,
) {
  await enrollIntegration(store, patch, new Date(NOW), config);
  await decideToken(store, patch.name ?? 'watcher');
}

/** The integration listener over `store`, its clock at `clock.at`. */
export function integrationApp(
  store: Store,
  options: Partial<
    Pick<IntegrationOptions, 'config' | 'ready' | 'stopping' | 'verifyToken' | 'logConnectionLimit'>
  > = {},
) {
  const clock = { at: Date.parse(NOW), now: () => clock.at };
  const config = options.config ?? integrationConfig;
  const pollPr = vi.fn<PrPoller['pollPr']>(() => Promise.reject(new Error('polled')));
  const logRequest = vi.fn<IntegrationOptions['logRequest']>();
  const logError = vi.fn<NonNullable<IntegrationOptions['logError']>>();
  const completeSince = new Map(
    ['spur', OWN_TRACKER, OWN_MIRROR, SHARED_SOURCE, FOREIGN_SOURCE, OWN_SOURCE].map((source) => [
      source,
      '2026-11-04T07:58:00.000Z',
    ]),
  );
  const registry = createOperationRegistry({
    config,
    clock,
    completeSince,
    prPoller: () => pollPr,
    productVersion: '9.9.9',
  });
  const app = trackApp(
    createIntegrationServer({
      store,
      port: PORT,
      ready: () => true,
      clock,
      registry,
      verifyToken: (token) =>
        verifyIntegrationToken(store, token, new Date(clock.now()), (error) => {
          throw error;
        }),
      logRequest,
      logError,
      ...options,
      config,
    }),
  );
  const call = (id: string, input: unknown, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: `/v1/ops/${id}`,
      headers: {
        host: HOST,
        'content-type': 'application/json',
        authorization: `Bearer ${SECRET}`,
        ...headers,
      },
      payload: JSON.stringify({ input }),
    });
  return { app, call, clock, registry, pollPr, logRequest, logError };
}

export type Response = Awaited<ReturnType<FastifyInstance['inject']>>;

/** The seeded board behind the listener, with an approved token for project `a`. */
export async function scoped() {
  const store = await seededStore();
  await approvedToken(store);
  return { store, ...integrationApp(store) };
}

/** The value of a successful answer. */
export function valueOf(response: Response): unknown {
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ value: unknown }>().value;
}

/** A refusal with its own request id, which must be its only occurrence, replaced. */
function withoutRequestId(response: Response) {
  const id = String(response.headers['x-request-id']);
  expect(response.body.split(id)).toHaveLength(2);
  return {
    status: response.statusCode,
    type: response.headers['content-type'],
    body: response.body.replace(id, 'REQUEST_ID'),
  };
}

/** Asserts that `responses` are one answer: only the request id, always another, tells them apart. */
export function expectSameAnswer(responses: readonly Response[]): void {
  const [first, ...rest] = responses;
  if (first === undefined || rest.length === 0) throw new Error('nothing to compare');
  for (const other of rest) {
    expect(withoutRequestId(other)).toEqual(withoutRequestId(first));
    const [left, right] = [first, other].map((entry) => entry.json<Record<string, unknown>>());
    expect({ ...right, requestId: null }).toEqual({ ...left, requestId: null });
    expect(right?.['requestId']).not.toBe(left?.['requestId']);
  }
}

/** Row counts of every table a refused call could write to. */
export async function writeCounts(store: Store) {
  const count = async (table: 'event' | 'command' | 'outbox') =>
    (
      await store.db
        .selectFrom(table)
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .execute()
    )[0]?.n;
  return {
    event: await count('event'),
    command: await count('command'),
    outbox: await count('outbox'),
  };
}
