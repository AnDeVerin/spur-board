import { describe, expect, it, vi } from 'vitest';
import {
  createApiServer,
  requestToken,
  tokenRevokeMutation,
  verifyOperatorToken,
  type Store,
} from '../../src/index.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import {
  approvedToken,
  emptyStore,
  decideToken,
  enrollIntegration,
  hashOf,
  HOST,
  integrationApp,
  integrationConfig,
  NOW,
  PORT,
  SECRET,
  seededStore,
  trackApp,
  writeCounts,
} from '../support/integration.ts';

// The agent API: it takes requests for integration tokens and never the tokens themselves.

async function agentApi(store: Store) {
  const clock = { at: Date.parse(NOW), now: () => clock.at };
  const { registry } = integrationApp(store);
  const app = trackApp(
    await createApiServer({
      store,
      config: integrationConfig,
      port: PORT,
      ready: () => true,
      clock,
      lookupSession: vi.fn(),
      verifyToken: (token) => verifyOperatorToken(store, token, new Date(clock.now()), () => {}),
      registry,
      logRequest: vi.fn(),
    }),
  );
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url,
      headers: { host: HOST, 'content-type': 'application/json', ...headers },
      payload: JSON.stringify(body),
    });
  return { post, clock };
}

describe('integration bearer', () => {
  it('is no credential of the agent API', async () => {
    const store = await seededStore();
    await approvedToken(store);
    const { post } = await agentApi(store);
    const before = await writeCounts(store);
    const authorization = `Bearer ${SECRET}`;
    const responses = [
      await post('/v1/ops/status.get', { input: {} }, { authorization }),
      await post('/v1/ops/schema.get', { input: {} }, { authorization }),
    ];
    for (const response of responses) {
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ code: 'forbidden' });
    }
    expect(await writeCounts(store)).toEqual(before);
  });
});

const OPERATOR = {
  name: 'desk',
  folder: 'workspace/desk',
  host: 'local',
  hash: hashOf('request'),
};
const INTEGRATION = { ...OPERATOR, kind: 'integration', projects: ['a'] };
const without = (body: Record<string, unknown>, key: string) =>
  Object.fromEntries(Object.entries(body).filter(([name]) => name !== key));

const HINTS = {
  name: 'Fix `name`: use 1-64 characters, each a letter, digit, ".", "_" or "-".',
  host: 'Fix `host`: use 1-253 characters with no control or format characters.',
  operator:
    'Send a JSON object with only name, folder, host and hash; for an integration token, also send kind: integration and projects.',
  integration:
    'Send a JSON object with kind integration, name, folder, host, hash, projects and optional validUntil.',
  kind: 'Fix `kind`: send integration, or leave kind out for an operator token request.',
  projects: "Fix `projects`: send one or more distinct project ids from this Board's config.yaml.",
  validUntil: 'Fix `validUntil`: send an ISO 8601 time with an offset, later than now.',
  length:
    'Request a token for fewer projects, or use a shorter folder path: the approval text must fit in one message.',
};

describe('token requests', () => {
  it.each<[string, unknown, string]>([
    ['an operator body without host', without(OPERATOR, 'host'), HINTS.host],
    ['projects without kind', { ...OPERATOR, projects: ['a'] }, HINTS.operator],
    [
      'validUntil without kind',
      { ...OPERATOR, validUntil: '2026-12-01T00:00:00Z' },
      HINTS.operator,
    ],
    ['an array', [INTEGRATION], HINTS.operator],
    ['an integration with a bad name', { ...INTEGRATION, name: 'a b' }, HINTS.name],
    ['an unknown key', { ...INTEGRATION, role: 'operator' }, HINTS.integration],
    ['no projects', without(INTEGRATION, 'projects'), HINTS.projects],
    ['empty projects', { ...INTEGRATION, projects: [] }, HINTS.projects],
    ['duplicate projects', { ...INTEGRATION, projects: ['a', 'a'] }, HINTS.projects],
    ['an unconfigured project', { ...INTEGRATION, projects: ['a', 'nope'] }, HINTS.projects],
    [
      'validUntil without an offset',
      { ...INTEGRATION, validUntil: '2026-12-01T00:00:00' },
      HINTS.validUntil,
    ],
    ['validUntil now', { ...INTEGRATION, validUntil: NOW }, HINTS.validUntil],
    [
      'validUntil in the past by its offset',
      { ...INTEGRATION, validUntil: '2026-11-04T09:00:00+02:00' },
      HINTS.validUntil,
    ],
    [
      'an approval text over one message once escaped',
      { ...INTEGRATION, folder: '&'.repeat(600) },
      HINTS.length,
    ],
    ['another kind', { ...INTEGRATION, kind: 'operator' }, HINTS.kind],
    ['a null kind', { ...OPERATOR, kind: null }, HINTS.kind],
  ])('refuses %s and writes no row', async (_case, body, hint) => {
    const store = emptyStore();
    const { post } = await agentApi(store);
    const response = await post('/v1/tokens/requests', body);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'usage', hint });
    for (const table of ['operator_token', 'integration_token', 'operator_item', 'outbox'] as const)
      expect(await store.db.selectFrom(table).select('id').execute()).toEqual([]);
  });

  it('puts each valid body in its own table', async () => {
    const store = emptyStore();
    const { post } = await agentApi(store);
    const answers = [
      await post('/v1/tokens/requests', OPERATOR),
      await post('/v1/tokens/requests', {
        ...INTEGRATION,
        name: 'watcher',
        hash: hashOf('watcher'),
        validUntil: '2026-12-01T00:00:00+01:00',
      }),
    ];
    for (const answer of answers) expect(answer.statusCode, answer.body).toBe(200);
    expect(await store.db.selectFrom('operator_token').select('name').execute()).toEqual([
      { name: 'desk' },
    ]);
    expect(
      await store.db
        .selectFrom('integration_token')
        .select(['name', 'projects', 'valid_until'])
        .execute(),
    ).toEqual([{ name: 'watcher', projects: '["a"]', valid_until: '2026-11-30T23:00:00.000Z' }]);
  });
});

describe('token status', () => {
  it('answers the state of an integration request before any sweep', async () => {
    const store = emptyStore();
    const { post, clock } = await agentApi(store);
    const status = async (secret: string) =>
      (await post('/v1/tokens/status', { hash: hashOf(secret) })).json<{
        value: { status: string };
      }>().value.status;
    await enrollIntegration(store, { validUntil: '2026-11-04T09:00:00Z' });
    await enrollIntegration(store, { name: 'asked', secret: 'asked' });
    expect(await status(SECRET)).toBe('pending');
    await decideToken(store, 'watcher');
    expect(await status(SECRET)).toBe('approved');
    clock.at = Date.parse('2026-11-04T08:15:00.000Z');
    expect(await status('asked')).toBe('expired');
    clock.at = Date.parse('2026-11-04T09:00:00.000Z');
    expect(await status(SECRET)).toBe('expired');
    await scanTransaction(store, integrationConfig, (trx) =>
      tokenRevokeMutation.run(trx, { name: 'watcher' }, { actor: 'operator', at: NOW }),
    );
    expect(await status(SECRET)).toBe('revoked');
    expect(await status('nobody')).toBe('unknown');
    await requestToken(store, integrationConfig, OPERATOR, new Date(clock.at));
    expect(await status('request')).toBe('pending');
  });
});
