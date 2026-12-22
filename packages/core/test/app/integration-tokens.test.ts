import type { ActorId } from '@spur-board/contracts';
import { describe, expect, it, vi } from 'vitest';
import { verifyIntegrationToken, verifyOperatorToken } from '../../src/index.ts';
import type { Store } from '../../src/index.ts';
import { emit } from '../../src/app/board-utils.ts';
import { tokenCardBody } from '../../src/app/feed.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { effectiveStatus } from '../../src/app/token-rows.ts';
import {
  decideTokenInTransaction,
  expirePendingTokens,
  postTokenList,
  purgeEndedTokenRequests,
  tokenAttention,
  tokenListQuery,
  tokenRevokeMutation,
  tokenStatusByHash,
} from '../../src/app/tokens.ts';
import {
  approvedToken,
  decideToken,
  emptyStore,
  enrollIntegration,
  enrollOperator,
  hashOf,
  integrationConfig,
  NOW,
  SECRET,
  tokenEvents,
} from '../support/integration.ts';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const at = (offsetMs = 0) => new Date(Date.parse(NOW) + offsetMs);
const iso = (offsetMs = 0) => at(offsetMs).toISOString();
const fail = (error: unknown) => {
  throw error;
};
const taken = (name: string) => ({
  code: 'usage',
  hint: `Token name ${name} is taken; choose another name (see \`board token list\`).`,
});

const revoke = (store: Store, name: string, when = at()) =>
  scanTransaction(store, integrationConfig, (trx) =>
    tokenRevokeMutation.run(trx, { name }, { actor: 'operator', at: when.toISOString() }),
  );

const list = (store: Store, when = at()) =>
  scanTransaction(store, integrationConfig, (trx) =>
    tokenListQuery({ now: () => when.getTime() }).run(trx, {}, 'operator'),
  );

const namesIn = async (store: Store, table: 'operator_token' | 'integration_token') =>
  (await store.db.selectFrom(table).select('name').orderBy('id').execute()).map((row) => row.name);

const itemOf = async (store: Store, table: 'operator_token' | 'integration_token', name: string) =>
  (
    await store.db
      .selectFrom(table)
      .select('item_id')
      .where('name', '=', name)
      .executeTakeFirstOrThrow()
  ).item_id;

const payloadOf = async (store: Store, dedupeKey: string) =>
  JSON.parse(
    (
      await store.db
        .selectFrom('outbox')
        .select('payload')
        .where('dedupe_key', '=', dedupeKey)
        .executeTakeFirstOrThrow()
    ).payload,
  ) as Record<string, unknown>;

describe('journal guard', () => {
  it('never writes an integration as the actor of an event', async () => {
    const store = emptyStore();
    const actor: ActorId = 'integration:watcher';
    await expect(
      scanTransaction(store, integrationConfig, (trx) =>
        emit(trx, 'token_expired', 'board', null, NOW, { name: 'x' }, actor),
      ),
    ).rejects.toThrow('Invalid journal actor');
    expect(await store.db.selectFrom('event').select('id').execute()).toEqual([]);
  });
});

describe('issuance', () => {
  it('asks for approval naming the kind, the projects and the expiry', async () => {
    const store = emptyStore();
    expect(
      await enrollIntegration(store, {
        projects: ['b', 'a'],
        validUntil: '2026-11-05T10:00:00+02:00',
      }),
    ).toEqual({ name: 'watcher', status: 'pending', expiresAt: iso(15 * MINUTE_MS) });
    const row = await store.db
      .selectFrom('integration_token')
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      hash: hashOf(SECRET),
      status: 'pending',
      projects: '["b","a"]',
      valid_until: '2026-11-05T08:00:00.000Z',
    });
    const item = await store.db
      .selectFrom('operator_item')
      .select('text')
      .executeTakeFirstOrThrow();
    expect(item.text).toBe(
      `Approve read-only integration token watcher for projects b, a (request ${hashOf(SECRET).slice(0, 10)}) for workspace/watcher on local, valid until 2026-11-05 08:00, requested 2026-11-04 08:00?`,
    );
    expect(await verifyIntegrationToken(store, SECRET, at(), fail)).toBeNull();
    expect(await store.db.selectFrom('operator_token').select('id').execute()).toEqual([]);
  });

  it('turns the approved line into a card with the projects and journals each step', async () => {
    const store = emptyStore();
    await enrollIntegration(store, { projects: ['a', 'b'] });
    expect(await decideToken(store, 'watcher')).toEqual({ name: 'watcher', status: 'approved' });
    expect(await verifyIntegrationToken(store, SECRET, at(), fail)).toEqual({ name: 'watcher' });
    expect(await verifyOperatorToken(store, SECRET, at(), fail)).toBeNull();
    const item = await itemOf(store, 'integration_token', 'watcher');
    const card = await payloadOf(store, `feed.line.edit:token-card:${String(item)}`);
    expect(card).toMatchObject({
      text: 'Integration token watcher (read-only): a, b',
      tokenCard: { name: 'watcher', kind: 'integration', projects: 'a, b' },
      actions: [
        {
          id: `token:${String(item)}:revoke`,
          confirm: 'Revoke integration token watcher? Calls with it fail at once.',
        },
      ],
    });
    const body = tokenCardBody(
      card['tokenCard'] as Parameters<typeof tokenCardBody>[0],
      integrationConfig,
    );
    expect(body[0]).toEqual({
      kind: 'paragraph',
      children: [{ kind: 'text', text: 'Integration token watcher (read-only): a, b' }],
    });
    await revoke(store, 'watcher');
    expect(await verifyIntegrationToken(store, SECRET, at(), fail)).toBeNull();
    const payload = { name: 'watcher', kind: 'integration', projects: ['a', 'b'] };
    expect(await tokenEvents(store)).toEqual([
      { kind: 'token_requested', actor: 'system', payload },
      { kind: 'token_approved', actor: 'operator', payload },
      { kind: 'token_revoked', actor: 'operator', payload },
    ]);
    const persisted = JSON.stringify([
      await store.db.selectFrom('event').selectAll().execute(),
      await store.db.selectFrom('outbox').selectAll().execute(),
      await store.db.selectFrom('integration_token').selectAll().execute(),
    ]);
    expect(persisted).not.toContain(SECRET);
  });

  it('denies a request and keeps operator events and cards without a kind', async () => {
    const store = emptyStore();
    await enrollIntegration(store);
    expect(await decideToken(store, 'watcher', 'deny')).toMatchObject({ status: 'denied' });
    await enrollOperator(store);
    await decideToken(store, 'desk');
    expect((await tokenEvents(store)).slice(1)).toEqual([
      {
        kind: 'token_denied',
        actor: 'operator',
        payload: { name: 'watcher', kind: 'integration', projects: ['a'] },
      },
      { kind: 'token_requested', actor: 'system', payload: { name: 'desk' } },
      { kind: 'token_approved', actor: 'operator', payload: { name: 'desk' } },
    ]);
    const item = await itemOf(store, 'operator_token', 'desk');
    const card = await payloadOf(store, `feed.line.edit:token-card:${String(item)}`);
    expect(card['text']).toBe('Operator token desk');
    expect(card['tokenCard']).not.toHaveProperty('kind');
    expect(card['tokenCard']).not.toHaveProperty('projects');
  });

  it('cannot approve a request after its validUntil', async () => {
    const store = emptyStore();
    expect(await enrollIntegration(store, { validUntil: iso(5 * MINUTE_MS) })).toMatchObject({
      expiresAt: iso(5 * MINUTE_MS),
    });
    expect(await decideToken(store, 'watcher', 'approve', at(5 * MINUTE_MS))).toMatchObject({
      status: 'expired',
    });
  });
});

describe('expiry', () => {
  it('counts a passed validUntil before any sweep', () => {
    const row = { status: 'approved' as const, expires_at: iso(), valid_until: iso(MINUTE_MS) };
    expect(effectiveStatus(row, at(MINUTE_MS - 1))).toBe('approved');
    expect(effectiveStatus(row, at(MINUTE_MS))).toBe('expired');
    expect(effectiveStatus({ ...row, valid_until: null }, at(DAY_MS))).toBe('approved');
    expect(effectiveStatus({ ...row, status: 'revoked' }, at(DAY_MS))).toBe('revoked');
  });

  it('sweeps a pending request and an ended token once, and leaves the others', async () => {
    const store = emptyStore();
    await approvedToken(store, { name: 'ended', secret: 'ended', validUntil: iso(DAY_MS) });
    await approvedToken(store, { name: 'endless', secret: 'endless' });
    await approvedToken(store, { name: 'later', secret: 'later', validUntil: iso(2 * DAY_MS) });
    await enrollIntegration(store, { name: 'asked', secret: 'asked' });
    expect(await expirePendingTokens(store, integrationConfig, at(DAY_MS))).toBe(2);
    expect(await expirePendingTokens(store, integrationConfig, at(DAY_MS))).toBe(0);
    const { tokens } = await list(store, at(DAY_MS));
    expect(tokens.map(({ name, status }) => [name, status])).toEqual([
      ['ended', 'expired'],
      ['endless', 'approved'],
      ['later', 'approved'],
      ['asked', 'expired'],
    ]);
    expect((await tokenEvents(store)).filter(({ kind }) => kind === 'token_expired')).toEqual(
      ['ended', 'asked'].map((name) => ({
        kind: 'token_expired',
        actor: 'system',
        payload: { name, kind: 'integration', projects: ['a'] },
      })),
    );
    // The name of the token that worked stays taken past the purge; the other request is gone.
    await purgeEndedTokenRequests(store, at(30 * DAY_MS));
    expect(await namesIn(store, 'integration_token')).toEqual(['ended', 'endless', 'later']);
    await expect(
      enrollIntegration(store, { name: 'ended', secret: 'next' }, at(30 * DAY_MS)),
    ).rejects.toMatchObject(taken('ended'));
    await expect(enrollOperator(store, 'ended', 'next', at(30 * DAY_MS))).rejects.toMatchObject(
      taken('ended'),
    );
  });
});

describe('token list', () => {
  it('lists both kinds in creation order, only integrations with a kind', async () => {
    const store = emptyStore();
    await enrollIntegration(store, { name: 'first', secret: 'one', projects: ['b', 'a'] });
    await enrollOperator(store, 'second', 'two', at(1));
    await enrollIntegration(
      store,
      { name: 'third', secret: 'three', validUntil: '2026-11-05T10:00:00+02:00' },
      at(2),
    );
    const common = { status: 'pending', approvedAt: null, lastUsedAt: null };
    expect(await list(store)).toEqual({
      tokens: [
        {
          ...common,
          name: 'first',
          kind: 'integration',
          projects: ['b', 'a'],
          folder: 'workspace/first',
          createdAt: iso(),
        },
        { ...common, name: 'second', folder: 'workspace/second', createdAt: iso(1) },
        {
          ...common,
          name: 'third',
          kind: 'integration',
          projects: ['a'],
          validUntil: '2026-11-05T08:00:00.000Z',
          folder: 'workspace/third',
          createdAt: iso(2),
        },
      ],
    });
  });

  it('posts active tokens of both kinds under one title', async () => {
    const store = emptyStore();
    await approvedToken(store, { projects: ['a', 'b'] });
    await approvedToken(store, { name: 'ended', secret: 'ended', validUntil: iso(1) });
    await enrollOperator(store, 'desk', 'operator-secret', at(2));
    expect(
      await scanTransaction(store, integrationConfig, (trx) =>
        postTokenList(trx, { key: 'k', at: at(3) }),
      ),
    ).toBe(2);
    const line = await payloadOf(store, 'feed.line:token-list:k');
    expect(line).toMatchObject({
      title: 'Tokens',
      text: 'watcher (integration: a, b) (approved), workspace/watcher\ndesk (pending), workspace/desk',
    });
    expect(line['actions']).toHaveLength(2);
  });
});

describe('names and cap', () => {
  it('keeps a pending or used name out of the other table', async () => {
    const store = emptyStore();
    await enrollOperator(store);
    await enrollIntegration(store);
    for (const decided of [false, true]) {
      if (decided) for (const name of ['desk', 'watcher']) await decideToken(store, name);
      await expect(enrollIntegration(store, { name: 'desk', secret: 'new' })).rejects.toMatchObject(
        taken('desk'),
      );
      await expect(enrollOperator(store, 'watcher', 'new')).rejects.toMatchObject(taken('watcher'));
    }
    for (const name of ['desk', 'watcher']) await revoke(store, name);
    await expect(enrollIntegration(store, { name: 'desk', secret: 'new' })).rejects.toMatchObject(
      taken('desk'),
    );
    await expect(enrollOperator(store, 'watcher', 'new')).rejects.toMatchObject(taken('watcher'));
    expect(await namesIn(store, 'operator_token')).toEqual(['desk']);
    expect(await namesIn(store, 'integration_token')).toEqual(['watcher']);
  });

  it.each(['denied', 'expired'])(
    'moves the name of a %s request to the other kind',
    async (end) => {
      const store = emptyStore();
      await enrollOperator(store);
      await enrollIntegration(store);
      const later = at(15 * MINUTE_MS);
      if (end === 'denied')
        for (const name of ['desk', 'watcher']) await decideToken(store, name, 'deny');
      else expect(await expirePendingTokens(store, integrationConfig, later)).toBe(2);
      await enrollIntegration(store, { name: 'desk', secret: 'new-1' }, later);
      await enrollOperator(store, 'watcher', 'new-2', later);
      expect(await namesIn(store, 'operator_token')).toEqual(['watcher']);
      expect(await namesIn(store, 'integration_token')).toEqual(['desk']);
    },
  );

  it.each([
    { old: 'operator_token', next: 'integration_token' },
    { old: 'integration_token', next: 'operator_token' },
  ] as const)(
    'lapses an unswept request in $old, so its button cannot approve the new hash',
    async ({ old, next }) => {
      const store = emptyStore();
      const enroll = (table: typeof old, secret: string, when: Date) =>
        table === 'operator_token'
          ? enrollOperator(store, 'desk', secret, when)
          : enrollIntegration(store, { name: 'desk', secret }, when);
      await enroll(old, 'old-secret', at());
      const oldItem = await itemOf(store, old, 'desk');
      const later = at(15 * MINUTE_MS);
      await enroll(next, 'new-secret', later);

      expect((await tokenEvents(store)).map(({ kind }) => kind)).toEqual([
        'token_requested',
        'token_expired',
        'token_requested',
      ]);
      expect(await namesIn(store, old)).toEqual([]);
      const newItem = await itemOf(store, next, 'desk');
      expect(newItem).not.toBe(oldItem);
      expect(
        await store.db
          .selectFrom('operator_item')
          .select(['id', 'cleared_at'])
          .orderBy('id')
          .execute(),
      ).toEqual([
        { id: oldItem, cleared_at: later.toISOString() },
        { id: newItem, cleared_at: null },
      ]);
      await expect(
        scanTransaction(store, integrationConfig, (trx) =>
          decideTokenInTransaction(trx, oldItem, 'approve', later),
        ),
      ).rejects.toMatchObject({ code: 'not_found' });
      expect(await tokenStatusByHash(store, hashOf('new-secret'), later)).toBe('pending');
      expect(await tokenStatusByHash(store, hashOf('old-secret'), later)).toBe('unknown');
    },
  );

  it.each([
    { held: 'operator_token', next: 'integration_token' },
    { held: 'integration_token', next: 'operator_token' },
  ] as const)('refuses for $next a hash $held holds, in any state', async ({ held, next }) => {
    const store = emptyStore();
    const enroll = (table: typeof held, name: string) =>
      table === 'operator_token'
        ? enrollOperator(store, name, 'one-secret')
        : enrollIntegration(store, { name, secret: 'one-secret' });
    await enroll(held, 'first');
    const refused = async () => {
      const events = await tokenEvents(store);
      await expect(enroll(next, 'second')).rejects.toMatchObject({
        code: 'usage',
        hint: 'Fix `hash`: another token already uses it; send the hash of a new secret.',
      });
      expect(await namesIn(store, next)).toEqual([]);
      expect(await tokenEvents(store)).toEqual(events);
    };
    await refused();
    await decideToken(store, 'first');
    await refused();
    const accepted = [
      await verifyOperatorToken(store, 'one-secret', at(), fail),
      await verifyIntegrationToken(store, 'one-secret', at(), fail),
    ];
    expect(accepted.filter((token) => token !== null)).toEqual([{ name: 'first' }]);
    await revoke(store, 'first');
    await refused();
  });

  it.each(['operator', 'integration'] as const)(
    'takes the same %s request again once it was denied',
    async (kind) => {
      const store = emptyStore();
      const enroll = () => (kind === 'operator' ? enrollOperator(store) : enrollIntegration(store));
      const name = kind === 'operator' ? 'desk' : 'watcher';
      const first = await enroll();
      await expect(enroll()).rejects.toMatchObject(taken(name));
      await decideToken(store, name, 'deny');
      expect(await enroll()).toEqual(first);
      await decideToken(store, name);
      const secret = kind === 'operator' ? 'operator-secret' : SECRET;
      expect(await tokenStatusByHash(store, hashOf(secret), at())).toBe('approved');
    },
  );

  it('moves a denied request to the other kind with its hash', async () => {
    const store = emptyStore();
    await enrollOperator(store, 'desk', 'one-secret');
    await decideToken(store, 'desk', 'deny');
    await enrollIntegration(store, { name: 'desk', secret: 'one-secret' });
    expect(await namesIn(store, 'operator_token')).toEqual([]);
    expect(await namesIn(store, 'integration_token')).toEqual(['desk']);
  });

  it('counts the pending requests of both kinds together', async () => {
    const store = emptyStore();
    for (let n = 0; n < 5; n += 1) {
      await enrollOperator(store, `op-${String(n)}`, `op-${String(n)}`);
      await enrollIntegration(store, { name: `in-${String(n)}`, secret: `in-${String(n)}` });
    }
    const full = { code: 'usage', hint: 'Too many token requests are awaiting approval.' };
    await expect(enrollOperator(store, 'more', 'more')).rejects.toMatchObject(full);
    await expect(enrollIntegration(store, { name: 'more', secret: 'more' })).rejects.toMatchObject(
      full,
    );
    await decideToken(store, 'op-0', 'deny');
    await enrollIntegration(store, { name: 'more', secret: 'more' });
  });
});

describe('revoke', () => {
  it('posts one line for each kind when both rows have the same id', async () => {
    const store = emptyStore();
    await enrollOperator(store);
    await decideToken(store, 'desk');
    await approvedToken(store);
    for (const table of ['operator_token', 'integration_token'] as const)
      expect(await store.db.selectFrom(table).select('id').execute()).toEqual([{ id: 1 }]);
    await revoke(store, 'desk');
    await revoke(store, 'watcher');
    await revoke(store, 'watcher');
    const lines = await store.db
      .selectFrom('outbox')
      .select('dedupe_key')
      .where('dedupe_key', 'like', 'feed.line:token-revoked:%')
      .orderBy('id')
      .execute();
    expect(lines.map((line) => line.dedupe_key)).toEqual([
      'feed.line:token-revoked:1',
      'feed.line:token-revoked:integration:1',
    ]);
    const item = await itemOf(store, 'integration_token', 'watcher');
    expect(
      await payloadOf(store, `feed.line.edit:token-card:${String(item)}:revoked`),
    ).toMatchObject({ tokenCard: { kind: 'integration', projects: 'a', revoked: { at: NOW } } });
  });
});

describe('last use', () => {
  const lastUse = async (store: Store) =>
    (
      await store.db
        .selectFrom('integration_token')
        .select('last_used_at')
        .executeTakeFirstOrThrow()
    ).last_used_at;

  it('writes the first use and then at most one per five minutes', async () => {
    const store = emptyStore();
    await approvedToken(store);
    for (const [minutes, stored] of [
      [0, 0],
      [4, 0],
      [5, 5],
    ] as const) {
      await verifyIntegrationToken(store, SECRET, at(minutes * MINUTE_MS), fail);
      expect(await lastUse(store)).toBe(iso(stored * MINUTE_MS));
    }
  });

  it('accepts the call when the write fails', async () => {
    const store = emptyStore();
    await approvedToken(store);
    const broken = { ...store, transaction: () => Promise.reject(new Error('locked')) };
    const onUseError = vi.fn();
    expect(await verifyIntegrationToken(broken, SECRET, at(), onUseError)).toEqual({
      name: 'watcher',
    });
    expect(onUseError).toHaveBeenCalledOnce();
    expect(await lastUse(store)).toBeNull();
  });
});

describe('attention', () => {
  it('names an unused integration token, never an ended one, and probes no file for it', async () => {
    const store = emptyStore();
    await approvedToken(store, { name: 'idle', secret: 'idle' });
    await approvedToken(store, { name: 'ended', secret: 'ended', validUntil: iso(DAY_MS) });
    await approvedToken(store, { name: 'revoked', secret: 'revoked' });
    await revoke(store, 'revoked');
    await enrollOperator(store);
    await decideToken(store, 'desk');
    const probe = vi.fn(() => Promise.resolve(false));
    expect(await tokenAttention(store, at(20 * DAY_MS), 14, probe)).toEqual({
      fileMissing: ['desk'],
      unused: ['idle'],
    });
    expect(probe.mock.calls).toEqual([[{ folder: 'workspace/desk', host: 'local' }]]);
  });
});
