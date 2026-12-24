import {
  OPERATIONS,
  configSchema,
  sessionFactsSchema,
  type ActorId,
  type Config,
  type SessionFacts,
} from '@spur-board/contracts';
import type { FastifyInstance } from 'fastify';
import { afterEach, expect, vi } from 'vitest';
import {
  createOperationRegistry,
  createRemoteAgentServer,
  remoteAgentCredential,
  toJson,
  type LiveSession,
  type Mutation,
  type RemoteAgentOptions,
  type Store,
} from '../../src/index.ts';
import { projectTarget } from '../../src/app/authorize.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { sampleRows } from '../store/sample-rows.ts';
import { openTempStore } from './store.ts';
import type { Response } from './integration.ts';

// The remote agents listener of the core tests: a provider `provider` (`prov-`) for project
// `remote` and `far` (`far-`) for `faraway`, both with agent secrets; Spur keeps `local`.

export const NOW = Date.parse('2026-11-04T08:00:00.000Z');
const PORT = 4321;
export const HOST = `127.0.0.1:${String(PORT)}`;
export const INSTANCE = 'instance-1';
/** The documented test vector: computed outside the code, with openssl. */
export const VECTOR_SECRET = 'test-vector-agent-secret-32-chars-min';
export const VECTOR = 'sbra_prov-7.worker.mrrC0WI0bBf7hC5sKMTDVhIHYlvfbrCm6EmiKqVznPA';
export const FAR_SECRET = 'far-agent-secret-with-at-least-32-chars';

export const parsed = configSchema.parse({
  adapters: {
    sessionSources: [
      { name: 'provider', baseUrl: 'http://127.0.0.1:4410', idPrefix: 'prov-' },
      { name: 'far', baseUrl: 'http://127.0.0.1:4411', idPrefix: 'far-' },
    ],
  },
  projects: [
    {
      id: 'web',
      tracker: { type: 'github-issues', repo: 'example-org/board' },
      repos: ['example-org/board'],
      operatorGithubLogin: 'octocat',
      spurProjects: [
        { name: 'remote', role: 'worker', sessionSource: 'provider' },
        { name: 'faraway', role: 'worker', sessionSource: 'far' },
        { name: 'local', role: 'worker' },
      ],
    },
  ],
  digest: { tz: 'UTC' },
});
const SECRETS = {
  SESSION_SOURCE_AGENT_SECRET_PROVIDER: VECTOR_SECRET,
  SESSION_SOURCE_AGENT_SECRET_FAR: FAR_SECRET,
};
export const credential = (id: string) => remoteAgentCredential(VECTOR_SECRET, id);
export const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

const stores: Store[] = [];
const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) await store.close();
});

function facts(id: string, spurProject: string): SessionFacts {
  return {
    id,
    spurProject,
    branch: null,
    pr: null,
    links: {},
    lifecycle: 'running',
    health: 'waiting',
    healthSince: new Date(NOW).toISOString(),
    lastActivityAt: null,
    endedAt: null,
    endReason: null,
  };
}

/** A stored session `id` of project `remote` from `provider`, live and listed unless patched. */
export async function seed(
  store: Store,
  id: string,
  patch: {
    spur_project?: string;
    source?: string;
    ended?: boolean;
    absent?: boolean;
    /** Stored facts over the running defaults; their lifecycle is also the stored state. */
    facts?: Partial<SessionFacts>;
  } = {},
) {
  const project = patch.spur_project ?? 'remote';
  const stored = { ...facts(id, project), ...patch.facts };
  const at = new Date(NOW).toISOString();
  await scanTransaction(store, parsed, (trx) =>
    trx
      .insertInto('session_snapshot')
      .values({
        ...sampleRows.session_snapshot,
        id,
        spur_project: project,
        source: patch.source ?? 'sessions:provider',
        ended_at: patch.ended === true ? at : null,
        end_reason: patch.ended === true ? 'vanished' : null,
        absent_since: patch.absent === true ? at : null,
        raw_state: stored.lifecycle,
        state: stored.lifecycle,
        finished_at: null,
        detail: toJson(sessionFactsSchema, stored),
      })
      .execute(),
  );
}

export const snapshotOf = (store: Store, id: string) =>
  store.db
    .selectFrom('session_snapshot')
    .select(['ended_at', 'end_reason', 'absent_since'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

const commentOutput = OPERATIONS.find((entry) => entry.id === 'comment.add')?.examples[0]?.output;

interface Setup {
  config?: Config;
  secrets?: Readonly<Record<string, string>>;
  lookupSession?: (id: string) => Promise<LiveSession | null>;
  limits?: Partial<Config['remoteAgents']['limits']>;
  remote?: Partial<Omit<Config['remoteAgents'], 'limits'>>;
  runOperation?: RemoteAgentOptions['runOperation'];
  /** The daemon's state as the listener reads it per request; ready, not stopping, by default. */
  ready?: () => boolean;
  stopping?: () => boolean;
}

/** The listener over a fresh store; `comment.add` records its actor and applies on `web`. */
export async function remoteApp(setup: Setup = {}) {
  const { store } = openTempStore('board-remote-agents-');
  stores.push(store);
  const base = setup.config ?? parsed;
  const config: Config = {
    ...base,
    remoteAgents: {
      ...base.remoteAgents,
      ...setup.remote,
      limits: { ...base.remoteAgents.limits, ...setup.limits },
    },
  };
  const clock = { at: NOW, now: () => clock.at };
  const actors: ActorId[] = [];
  const add: Mutation<'comment.add'> = {
    id: 'comment.add',
    resolveTargets: () => Promise.resolve([projectTarget('web')]),
    run(_trx, _input, ctx) {
      actors.push(ctx.actor);
      return Promise.resolve(commentOutput as never);
    },
  };
  const lookupSession = vi.fn(
    setup.lookupSession ??
      ((id: string) =>
        Promise.resolve<LiveSession | null>(
          id.startsWith('prov-') ? { project: 'remote', status: 'running' } : null,
        )),
  );
  const logRequest = vi.fn<RemoteAgentOptions['logRequest']>();
  const app = await createRemoteAgentServer({
    store,
    config,
    secrets: setup.secrets ?? SECRETS,
    port: PORT,
    instance: INSTANCE,
    ready: setup.ready ?? (() => true),
    ...(setup.stopping === undefined ? {} : { stopping: setup.stopping }),
    clock,
    registry: {
      ...createOperationRegistry({ config, clock, completeSince: new Map() }),
      'comment.add': add,
    },
    lookupSession,
    logRequest,
    ...(setup.runOperation === undefined ? {} : { runOperation: setup.runOperation }),
  });
  apps.push(app);
  let keys = 0;
  const call = (headers: Record<string, string | string[]>, id = 'comment.add', input?: unknown) =>
    app.inject({
      method: 'POST',
      url: `/v1/ops/${id}`,
      headers: { host: HOST, 'content-type': 'application/json', ...headers },
      payload: JSON.stringify({
        input: input ?? { task: 'PROJ-123', text: 'Target v2.' },
        key: `key-${String((keys += 1))}`,
      }),
    });
  return { app, store, call, actors, lookupSession, logRequest, clock };
}

export function expectOk(response: Response) {
  expect(response.statusCode, response.body).toBe(200);
}

export function expectRefused(response: Response, code = 'forbidden') {
  expect(response.json<{ code: string }>().code, response.body).toBe(code);
}

export const noBrowserHeaders = (response: { headers: Record<string, unknown> }) =>
  Object.keys(response.headers).filter(
    (name) => name === 'set-cookie' || name.startsWith('access-control-'),
  );
