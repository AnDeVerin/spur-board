import { scanTransaction } from '../../src/app/secrets.ts';
import { RESERVED_PROJECT, configSchema } from '@spur-board/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createApply,
  createBlockMutations,
  createMembershipMutations,
  createObservationCore,
  getStatus,
  OUTBOX_KINDS,
  retireSessionSources,
  tickBoard,
  type Store,
} from '../../src/index.ts';
import { sampleRows } from '../store/sample-rows.ts';
import { dismissItem, raiseItem } from '../../src/app/feed.ts';
import { raiseCycleLimit, reconcileItems } from '../../src/app/fromYou.ts';
import { enqueueFeedLine } from '../../src/app/outbox.ts';
import { openTempStore } from '../support/store.ts';
import {
  CONVERSATION_AT,
  conversationConfig,
  conversationStore,
  liveSession,
  startConversation,
} from '../support/conversation.ts';
import { SLACK_ON } from '../support/config.ts';

const base = Date.parse('2026-11-04T12:00:00.000Z');
let now = base;
const clock = { now: () => now };
const config = configSchema.parse({
  projects: [
    {
      id: 'board',
      tracker: { type: 'github-issues', repo: 'o/r', label: 'board' },
      repos: ['o/r'],
      operatorGithubLogin: 'operator',
    },
  ],
  operator: { slack: 'operator' },
  slack: SLACK_ON,
  digest: { tz: 'UTC' },
  adapters: { github: { intervalMs: 60_000 }, githubIssues: { intervalMs: 90_000 } },
});
const source = 'github-issues:board:o/r';
const stores: Store[] = [];
function setup(warn?: Parameters<typeof createObservationCore>[0]['warn']) {
  const store = openTempStore('board-items-').store;
  stores.push(store);
  const core = createObservationCore({
    store,
    config,
    clock,
    ...(warn === undefined ? {} : { warn }),
  });
  return {
    store,
    core,
    status: () => getStatus({ store, config, clock, completeSince: core.completeSince }),
  };
}
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  now = base;
});

it('marks a fact stale only after the strict multiplier boundary, and while blind', async () => {
  const { store, core, status } = setup();
  await createApply({ store, config, clock })(
    createMembershipMutations(config).add,
    { task: 'o/r#9' },
    'operator',
  );
  const ref = (await core.context(source)).observe.tickets[0];
  if (ref === undefined) throw new Error('Missing ticket request');
  const at = new Date(now).toISOString();
  await core.observe(source, {
    batch: {
      source,
      observedAt: at,
      complete: true,
      items: [],
      entities: [{ ref, status: 'not_found' }],
    },
    effectiveComplete: true,
    state: { lastCompleteAt: at, gone: [] },
    outcomes: [{ ref, misses: 3, gone: true }],
  });
  now += 270_000;
  expect((await status()).items[0]?.unconfirmed).toBe(false);
  now += 1;
  expect((await status()).items[0]?.unconfirmed).toBe(true);
  now = base + 1_000;
  await core.reportSourceState(source, {
    lastCompleteAt: at,
    blind: { reason: 'auth', message: 'Access rejected' },
    gone: [],
  });
  expect((await status()).items.find((item) => item.key.startsWith('lookup:'))?.unconfirmed).toBe(
    true,
  );
  now += 1_000;
  const recovered = new Date(now).toISOString();
  await core.observe(source, {
    batch: {
      source,
      observedAt: recovered,
      complete: true,
      items: [],
      entities: [{ ref, status: 'not_found' }],
    },
    effectiveComplete: true,
    state: { lastCompleteAt: recovered, gone: [] },
    outcomes: [{ ref, misses: 4, gone: true }],
  });
  expect((await status()).items.some((item) => item.key.startsWith('source:'))).toBe(false);
});

type EntityRef = Parameters<
  ReturnType<typeof setup>['core']['observe']
>[1]['outcomes'][number]['ref'];

/** One complete poll of `observedSource` that answers `ref` with `status` after `misses`. */
async function observeMiss(
  core: ReturnType<typeof setup>['core'],
  observedSource: string,
  ref: EntityRef,
  status: 'not_found' | 'no_access',
  misses: number,
) {
  const at = new Date(now).toISOString();
  await core.observe(observedSource, {
    batch: {
      source: observedSource,
      observedAt: at,
      complete: true,
      items: [],
      entities: [{ ref, status }],
    },
    effectiveComplete: true,
    state: { lastCompleteAt: at, gone: [] },
    outcomes: [{ ref, misses, gone: misses >= 3 }],
  });
}

it('raises a ticket lookup item only once the runner marks it gone and clears it on the first successful lookup', async () => {
  const { store, core, status } = setup();
  await createApply({ store, config, clock })(
    createMembershipMutations(config).add,
    { task: 'o/r#9' },
    'operator',
  );
  const ref = (await core.context(source)).observe.tickets[0];
  if (ref === undefined) throw new Error('Missing ticket request');
  const lookup = async () => (await status()).items.find((item) => item.key.startsWith('lookup:'));
  for (const misses of [1, 2]) {
    await observeMiss(core, source, ref, 'no_access', misses);
    expect(await lookup()).toBeUndefined();
    now += 1_000;
  }
  await observeMiss(core, source, ref, 'no_access', 3);
  const gone = await lookup();
  expect(gone?.summary).toContain('no_access');
  expect(gone?.unconfirmed).toBe(true);
  now += 1_000;
  const later = new Date(now).toISOString();
  await core.observe(source, {
    batch: {
      source,
      observedAt: later,
      complete: true,
      items: [
        {
          kind: 'ticket',
          facts: {
            trackerId: source,
            id: 'node-9',
            key: 'o/r#9',
            title: 'Ticket',
            status: 'open',
            assignee: null,
            sprint: null,
            labels: [],
            inFilter: false,
            url: 'https://github.com/o/r/issues/9',
            updatedAt: later,
          },
        },
      ],
      entities: [{ ref, status: 'ok' }],
    },
    effectiveComplete: true,
    state: { lastCompleteAt: later, gone: [] },
    outcomes: [{ ref, misses: 0, gone: false }],
  });
  expect(await lookup()).toBeUndefined();
});

it('raises a filter ticket lookup item only once the runner marks it gone', async () => {
  const { core, status } = setup();
  const at = new Date(now).toISOString();
  await core.observe(source, {
    batch: {
      source,
      observedAt: at,
      complete: true,
      items: [
        {
          kind: 'ticket',
          facts: {
            trackerId: source,
            id: 'node-9',
            key: 'o/r#9',
            title: 'Ticket',
            status: 'open',
            assignee: null,
            sprint: null,
            labels: ['board'],
            inFilter: true,
            url: 'https://github.com/o/r/issues/9',
            updatedAt: at,
          },
        },
      ],
      entities: [],
    },
    effectiveComplete: true,
    state: { lastCompleteAt: at, gone: [] },
    outcomes: [],
  });
  const ref = (await core.context(source)).observe.tickets[0];
  if (ref === undefined) throw new Error('Missing ticket request');
  const lookup = async () => (await status()).items.find((item) => item.key.startsWith('lookup:'));
  for (const misses of [1, 2]) {
    now += 1_000;
    await observeMiss(core, source, ref, 'not_found', misses);
    expect(await lookup()).toBeUndefined();
  }
  now += 1_000;
  await observeMiss(core, source, ref, 'not_found', 3);
  expect((await lookup())?.summary).toContain('o/r#9: tracker returned not_found');
});

it('raises a linked PR item only once the runner marks it gone', async () => {
  const { store, core, status } = setup();
  await createApply({ store, config, clock })(
    createMembershipMutations(config).add,
    { task: 'o/r#9' },
    'operator',
  );
  const task = await store.db.selectFrom('task').select('id').executeTakeFirstOrThrow();
  await scanTransaction(store, config, (trx) =>
    trx
      .insertInto('link')
      .values({ ...sampleRows.link, task_id: task.id, repo: 'o/r', number: 5 })
      .execute(),
  );
  const prSource = 'github:board:o/r';
  const ref = { kind: 'pr' as const, repo: 'o/r', number: 5 };
  const key = `pr-outcome:${String(task.id)}:o/r#5`;
  const item = async () => (await status()).items.find((entry) => entry.key === key);
  await observeMiss(core, prSource, ref, 'not_found', 1);
  expect(await item()).toBeUndefined();
  now += 1_000;
  await observeMiss(core, prSource, ref, 'no_access', 2);
  expect(await item()).toBeUndefined();
  now += 1_000;
  await observeMiss(core, prSource, ref, 'not_found', 3);
  expect((await item())?.summary).toContain('o/r#9: linked pull request not_found');
  now += 1_000;
  const later = new Date(now).toISOString();
  await core.observe(prSource, {
    batch: {
      source: prSource,
      observedAt: later,
      complete: true,
      items: [],
      entities: [{ ref, status: 'ok' }],
    },
    effectiveComplete: true,
    state: { lastCompleteAt: later, gone: [] },
    outcomes: [{ ref, misses: 0, gone: false }],
  });
  expect(await item()).toBeUndefined();
});

it('keeps a stale tracker source quiet and raises auth blindness', async () => {
  const { store, core, status } = setup();
  const lines = () =>
    store.db.selectFrom('outbox').select('id').where('kind', '=', 'feed.line').execute();
  const stale = { reason: 'stale', message: 'No complete observation' } as const;
  await core.reportSourceState(source, { blind: stale, gone: [] });
  let current = await status();
  expect(current.items.some((item) => item.key === `source:${source}`)).toBe(false);
  expect(current.sources.find((entry) => entry.source === source)?.blindReason).toBe('stale');
  expect(await lines()).toEqual([]);

  now += 1_000;
  await core.reportSourceState(source, {
    blind: { reason: 'auth', message: 'Access rejected' },
    gone: [],
  });
  const auth = await store.db
    .selectFrom('operator_item')
    .select(['priority', 'line_outbox_id'])
    .where('item_key', '=', `source:${source}`)
    .where('cleared_at', 'is', null)
    .executeTakeFirstOrThrow();
  expect(auth.priority).toBe(2);
  expect(auth.line_outbox_id).not.toBeNull();

  now += 1_000;
  await core.reportSourceState('spur', { blind: stale, gone: [] });
  current = await status();
  expect(current.items.some((item) => item.key === 'source:spur')).toBe(true);
  expect(current.spurUnavailable).toBe('Spur unavailable: No complete observation');
  const spur = await store.db
    .selectFrom('operator_item')
    .select('line_outbox_id')
    .where('item_key', '=', 'source:spur')
    .executeTakeFirstOrThrow();
  expect(spur.line_outbox_id).not.toBeNull();
});

it('raises a stale extra session source as a board item, not as Spur unavailable', async () => {
  const provided = configSchema.parse({
    ...config,
    adapters: {
      ...config.adapters,
      sessionSources: [{ name: 'provider', baseUrl: 'http://127.0.0.1:4410', idPrefix: 'prov-' }],
    },
  });
  const store = openTempStore('board-items-').store;
  stores.push(store);
  const core = createObservationCore({ store, config: provided, clock });
  const stale = { reason: 'stale', message: 'No complete observation' } as const;
  await core.reportSourceState('sessions:provider', { blind: stale, gone: [] });
  const current = await getStatus({
    store,
    config: provided,
    clock,
    completeSince: core.completeSince,
  });
  expect(current.items.some((item) => item.key === 'source:sessions:provider')).toBe(true);
  expect(current.spurUnavailable).toBeNull();
});

it('keeps one session source item over identical auth retries and re-raises on a change', async () => {
  const provided = configSchema.parse({
    ...config,
    adapters: {
      ...config.adapters,
      sessionSources: [{ name: 'provider', baseUrl: 'http://127.0.0.1:4410', idPrefix: 'prov-' }],
    },
  });
  const store = openTempStore('board-items-').store;
  stores.push(store);
  const core = createObservationCore({ store, config: provided, clock });
  const provider = 'sessions:provider';
  const authText = 'HTTP 401 on sessions/transitions page 1';
  const staleText = 'No complete observation in 3 poll intervals';
  const auth = { blind: { reason: 'auth', message: authText }, gone: [] } as const;
  const tick = () =>
    tickBoard({ store, config: provided, clock, completeSince: core.completeSince });
  const rows = () =>
    store.db
      .selectFrom('operator_item')
      .select(['raise_no', 'text', 'cleared_at'])
      .where('item_key', '=', `source:${provider}`)
      .orderBy('raise_no')
      .execute();
  const outbox = (kind: string) =>
    store.db.selectFrom('outbox').select('id').where('kind', '=', kind).execute();

  for (let retry = 0; retry < 3; retry += 1) {
    now += 10_000;
    await core.reportSourceState(provider, auth);
    await tick();
  }
  expect(await rows()).toEqual([
    { raise_no: 1, text: `${provider}: ${authText}`, cleared_at: null },
  ]);
  expect(await outbox('feed.line')).toHaveLength(1);
  expect(await outbox('feed.line.edit')).toHaveLength(0);

  now += 10_000;
  await core.reportSourceState(provider, {
    blind: { reason: 'stale', message: staleText },
    gone: [],
  });
  let current = await rows();
  expect(current.map((row) => [row.raise_no, row.text, row.cleared_at === null])).toEqual([
    [1, `${provider}: ${authText}`, false],
    [2, `${provider}: ${staleText}`, true],
  ]);
  expect(await outbox('feed.line.edit')).toHaveLength(1);

  now += 10_000;
  await core.reportSourceState(provider, { gone: [] });
  current = await rows();
  expect(current.every((row) => row.cleared_at !== null)).toBe(true);

  now += 10_000;
  await core.reportSourceState(provider, auth);
  current = await rows();
  expect(current.map((row) => [row.raise_no, row.cleared_at === null])).toEqual([
    [1, false],
    [2, false],
    [3, true],
  ]);
  expect(current[2]?.text).toBe(`${provider}: ${authText}`);
  expect(current[2]?.text).not.toMatch(/ms/);
});

// A closed session source item ends after a complete poll that started after it was closed; a
// closed tracker item stays closed until its text changes. Steps after the dismissal and three
// identical retries: `complete` is a complete poll, `completeStale` one still reported stale,
// `startedBefore` one that started before the dismissal, `removed` the source leaving config and
// coming back with the same failure, and `bare` a report with no new complete poll (a tracker's
// incomplete batch whose reads failed, or a restart whose first poll failed without blinding).
// `dismissed` is the blind of the closed item: `auth` (HTTP 401) or, for session sources only,
// `stale` (no complete observation); the last report after the step repeats that blind, so a
// `stale` row with `bare` is a restart during a stale outage whose stale deadline passes again.
// A tracker blind with `stale` opens no item.
it.each([
  { blindSource: 'spur', dismissed: 'auth', step: 'complete', ends: true },
  { blindSource: 'sessions:provider', dismissed: 'auth', step: 'complete', ends: true },
  { blindSource: 'spur', dismissed: 'auth', step: 'completeStale', ends: true },
  { blindSource: 'sessions:provider', dismissed: 'auth', step: 'completeStale', ends: true },
  { blindSource: 'sessions:provider', dismissed: 'auth', step: 'startedBefore', ends: false },
  { blindSource: 'sessions:provider', dismissed: 'auth', step: 'removed', ends: false },
  { blindSource: 'spur', dismissed: 'auth', step: 'bare', ends: false },
  { blindSource: 'sessions:provider', dismissed: 'auth', step: 'bare', ends: false },
  { blindSource: 'github-issues:board:o/r', dismissed: 'auth', step: 'bare', ends: false },
  { blindSource: 'github:board:o/r', dismissed: 'auth', step: 'bare', ends: false },
  { blindSource: 'jira:board', dismissed: 'auth', step: 'bare', ends: false },
  { blindSource: 'github-issues:board:o/r', dismissed: 'auth', step: 'complete', ends: false },
  { blindSource: 'github:board:o/r', dismissed: 'auth', step: 'complete', ends: false },
  { blindSource: 'jira:board', dismissed: 'auth', step: 'complete', ends: false },
  { blindSource: 'spur', dismissed: 'stale', step: 'bare', ends: false },
  { blindSource: 'sessions:provider', dismissed: 'stale', step: 'bare', ends: false },
  { blindSource: 'spur', dismissed: 'stale', step: 'complete', ends: true },
  { blindSource: 'sessions:provider', dismissed: 'stale', step: 'complete', ends: true },
] as const)(
  'keeps a dismissed $blindSource $dismissed item hidden while blind; after $step it ends: $ends',
  async ({ blindSource, dismissed, step, ends }) => {
    const provided = configSchema.parse({
      ...config,
      adapters: {
        ...config.adapters,
        sessionSources: [{ name: 'provider', baseUrl: 'http://127.0.0.1:4410', idPrefix: 'prov-' }],
      },
    });
    const store = openTempStore('board-items-').store;
    stores.push(store);
    const core = createObservationCore({ store, config: provided, clock });
    const key = `source:${blindSource}`;
    const auth = { blind: { reason: 'auth', message: 'HTTP 401' }, gone: [] } as const;
    const staleText = 'No complete observation in 3 poll intervals';
    const stale = { blind: { reason: 'stale', message: staleText }, gone: [] } as const;
    const blind = dismissed === 'auth' ? auth : stale;
    const tick = () =>
      tickBoard({ store, config: provided, clock, completeSince: core.completeSince });
    const rows = () =>
      store.db
        .selectFrom('operator_item')
        .selectAll()
        .where('item_key', '=', key)
        .orderBy('raise_no')
        .execute();
    const lines = () =>
      store.db.selectFrom('outbox').select('id').where('kind', '=', 'feed.line').execute();
    const dismissal = () =>
      store.db.selectFrom('dismissal').select('item_key').where('item_key', '=', key).execute();
    const poll = (startedAt: number, blind?: { reason: 'stale'; message: string }) => {
      const observedAt = new Date(now).toISOString();
      const lastCompleteAt = new Date(startedAt).toISOString();
      return core.observe(blindSource, {
        batch: { source: blindSource, observedAt, complete: true, items: [], entities: [] },
        effectiveComplete: true,
        state: { lastCompleteAt, ...(blind === undefined ? {} : { blind }), gone: [] },
        outcomes: [],
      });
    };

    now += 10_000;
    await core.reportSourceState(blindSource, blind);
    const [raised] = await rows();
    if (raised === undefined) throw new Error('Missing source item');
    const dismissedAt = now;
    await scanTransaction(store, provided, (trx) =>
      dismissItem(trx, raised, 'operator', new Date(now)),
    );
    for (let retry = 0; retry < 3; retry += 1) {
      now += 10_000;
      await core.reportSourceState(blindSource, blind);
      await tick();
    }
    expect((await rows()).map((row) => [row.raise_no, row.cleared_at === null])).toEqual([
      [1, false],
    ]);
    expect(await lines()).toHaveLength(1);
    expect(await dismissal()).toHaveLength(1);

    now += 10_000;
    if (step === 'complete') await poll(now - 1_000);
    if (step === 'completeStale') await poll(now - 1_000, { reason: 'stale', message: staleText });
    if (step === 'startedBefore') await poll(dismissedAt - 1);
    if (step === 'removed') {
      await retireSessionSources(store, config, clock);
      expect(
        await store.db
          .selectFrom('source_state')
          .select('source')
          .where('source', '=', blindSource)
          .execute(),
      ).toHaveLength(0);
    }
    if (step === 'bare') await core.reportSourceState(blindSource, { gone: [] });
    await tick();
    expect(await dismissal()).toHaveLength(ends ? 0 : 1);

    now += 10_000;
    await core.reportSourceState(blindSource, blind);
    await tick();
    const after = await rows();
    // One new raise of the same failure when the dismissal ended, after a stale item if any.
    const raises = ends ? (step === 'completeStale' ? 3 : 2) : 1;
    expect(after).toHaveLength(raises);
    expect(after.filter((row) => row.cleared_at === null).map((row) => row.raise_no)).toEqual(
      ends ? [raises] : [],
    );
    expect(after.at(-1)?.text).toBe(ends ? `${blindSource}: ${blind.blind.message}` : raised.text);
    expect(await lines()).toHaveLength(raises);
  },
);

it('keeps a dismissed item hidden until the outcome fingerprint changes', async () => {
  const { store, core, status } = setup();
  await createApply({ store, config, clock })(
    createMembershipMutations(config).add,
    { task: 'o/r#9' },
    'operator',
  );
  await scanTransaction(store, config, (trx) =>
    raiseItem(trx, {
      itemKey: 'existing-operator-item',
      kind: 'inbound_gap',
      text: 'Existing item',
      url: 'https://example.test/item',
      taskId: null,
      blockId: null,
      at: new Date(now),
    }),
  );
  const ref = (await core.context(source)).observe.tickets[0];
  if (ref === undefined) throw new Error('Missing ticket request');
  const observeOutcome = async (outcome: 'not_found' | 'no_access') => {
    const at = new Date(now).toISOString();
    await core.observe(source, {
      batch: {
        source,
        observedAt: at,
        complete: true,
        items: [],
        entities: [{ ref, status: outcome }],
      },
      effectiveComplete: true,
      state: { lastCompleteAt: at, gone: [] },
      outcomes: [{ ref, misses: 3, gone: true }],
    });
  };
  await observeOutcome('not_found');
  const item = await store.db
    .selectFrom('operator_item')
    .selectAll()
    .where('item_key', 'like', 'lookup:%')
    .executeTakeFirstOrThrow();
  expect(item.id).toBe(2);
  expect(
    await store.db.selectFrom('outbox').select('kind').where('kind', '=', 'feed.line').execute(),
  ).toHaveLength(2);
  const itemFingerprint = item.fingerprint;
  if (itemFingerprint === null) throw new Error('Observation item needs a fingerprint');
  await scanTransaction(store, config, async (trx) => {
    await trx
      .insertInto('dismissal')
      .values({
        item_key: item.item_key,
        fingerprint: itemFingerprint,
        dismissed_by: 'operator',
        dismissed_at: new Date(now).toISOString(),
      })
      .execute();
  });
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  expect((await status()).items.some((entry) => entry.key === item.item_key)).toBe(false);
  now += 1_000;
  await observeOutcome('not_found');
  expect((await status()).items.some((entry) => entry.key === item.item_key)).toBe(false);
  now += 1_000;
  await observeOutcome('no_access');
  expect((await status()).items.some((entry) => entry.key === item.item_key)).toBe(true);
  expect(
    (
      await store.db
        .selectFrom('operator_item')
        .select('id')
        .where('item_key', '=', item.item_key)
        .where('cleared_at', 'is', null)
        .executeTakeFirst()
    )?.id,
  ).not.toBe(item.id);
  expect(
    await store.db
      .selectFrom('event')
      .select('kind')
      .where('kind', '=', 'from_you_raised')
      .execute(),
  ).toHaveLength(3);
});

it('orders operator blocks, delivery failures, then blind sources', async () => {
  const { store, core, status } = setup();
  await createApply({ store, config, clock })(
    createMembershipMutations(config).add,
    { task: 'o/r#9' },
    'operator',
  );
  const task = await store.db.selectFrom('task').select('id').executeTakeFirstOrThrow();
  await scanTransaction(store, config, async (trx) => {
    await trx
      .insertInto('block')
      .values({
        ...sampleRows.block,
        task_id: task.id,
        state: 'open',
        author: 'agent:board/worker',
        addressee_role: 'operator',
        created_at: new Date(now).toISOString(),
      })
      .execute();
    await trx
      .insertInto('outbox')
      .values({ ...sampleRows.outbox, state: 'post_failed' })
      .execute();
  });
  await core.reportSourceState(source, {
    blind: { reason: 'auth', message: 'Access rejected' },
    gone: [],
  });
  const keys = (await status()).items.map((item) => item.key);
  expect(keys.slice(0, 3).map((key) => key.split(':')[0])).toEqual([
    'operator-block',
    'delivery',
    'source',
  ]);
});

it('clears a Jira authentication item on the first good poll', async () => {
  const jiraConfig = configSchema.parse({
    projects: [
      {
        id: 'jira-board',
        tracker: {
          type: 'jira',
          baseUrl: 'https://jira.example.test',
          jql: 'project = PROJ',
          doneStatuses: ['Done'],
          readyStatuses: ['Ready'],
          projectKeys: ['PROJ'],
        },
        repos: ['o/r'],
        operatorGithubLogin: 'operator',
      },
    ],
    operator: { slack: 'operator' },
    slack: SLACK_ON,
    digest: { tz: 'UTC' },
  });
  const store = openTempStore('board-jira-auth-').store;
  stores.push(store);
  const core = createObservationCore({ store, config: jiraConfig, clock });
  await core.reportSourceState('jira:jira-board', {
    blind: { reason: 'auth', message: 'Authentication rejected' },
    gone: [],
  });
  const status = () =>
    getStatus({ store, config: jiraConfig, clock, completeSince: core.completeSince });
  expect((await status()).items.some((item) => item.key.startsWith('source:jira:jira-board'))).toBe(
    true,
  );
  const at = new Date(now).toISOString();
  await core.observe('jira:jira-board', {
    batch: { source: 'jira:jira-board', observedAt: at, complete: true, items: [], entities: [] },
    effectiveComplete: true,
    state: { lastCompleteAt: at, gone: [] },
    outcomes: [],
  });
  expect((await status()).items.some((item) => item.key.startsWith('source:jira:jira-board'))).toBe(
    false,
  );
});

it('posts and clears a feed line for a taskless source item', async () => {
  const { store, core, status } = setup();
  await core.reportSourceState(source, {
    blind: { reason: 'auth', message: 'Access rejected' },
    gone: [],
  });
  const item = (await status()).items.find((entry) => entry.key === `source:${source}`);
  expect(item?.task).toBeNull();
  const line = await store.db
    .selectFrom('outbox')
    .selectAll()
    .where('kind', '=', 'feed.line')
    .executeTakeFirst();
  expect(line).toBeDefined();
  expect(JSON.parse(line?.payload ?? '{}')).toMatchObject({
    key: 'spur-board',
    itemId: Number(item?.id.slice(1)),
  });
  await core.reportSourceState(source, { gone: [] });
  expect((await status()).items.some((entry) => entry.key === `source:${source}`)).toBe(false);
  const edit = await store.db
    .selectFrom('outbox')
    .selectAll()
    .where('kind', '=', 'feed.line.edit')
    .executeTakeFirst();
  expect(edit?.parent_outbox_id).toBe(line?.id);
  expect(JSON.parse(edit?.payload ?? '{}')).toMatchObject({
    key: 'spur-board',
    itemKey: `source:${source}`,
  });
  expect(
    await store.db
      .selectFrom('event')
      .select(['kind', 'project', 'task_id'])
      .where('kind', 'in', ['from_you_raised', 'from_you_cleared'])
      .orderBy('id')
      .execute(),
  ).toEqual([
    { kind: 'from_you_raised', project: RESERVED_PROJECT, task_id: null },
    { kind: 'from_you_cleared', project: RESERVED_PROJECT, task_id: null },
  ]);
});

it('raises a failed delivery item of every outbox kind with no feed line', async () => {
  const { store, core, status } = setup();
  const lineId = OUTBOX_KINDS.indexOf('feed.line') + 1;
  await scanTransaction(store, config, async (trx) => {
    for (const [index, kind] of OUTBOX_KINDS.entries())
      await trx
        .insertInto('outbox')
        .values({
          ...sampleRows.outbox,
          id: index + 1,
          kind,
          dedupe_key: `failed:${String(index + 1)}`,
          state: 'post_failed',
          parent_outbox_id: kind === 'feed.line.edit' ? lineId : null,
        })
        .execute();
  });
  const keys = OUTBOX_KINDS.map((_kind, index) => `delivery:${String(index + 1)}`);
  for (const ticks of [1, 2]) {
    for (let tick = 0; tick < ticks; tick++) {
      now += 1_000;
      await tickBoard({ store, config, clock, completeSince: core.completeSince });
    }
    expect((await status()).items.map((item) => item.key)).toEqual(keys);
    expect(
      await store.db
        .selectFrom('operator_item')
        .select(['item_key', 'kind', 'line_outbox_id'])
        .orderBy('item_key')
        .execute(),
    ).toEqual(keys.map((key) => ({ item_key: key, kind: 'post_failed', line_outbox_id: null })));
    expect(
      await store.db.selectFrom('outbox').select('id').where('kind', '=', 'feed.line').execute(),
    ).toEqual([{ id: lineId }]);
  }
});

it('skips a source miss of another shape and keeps the tick committed', async () => {
  const { store, core } = setup();
  await scanTransaction(store, config, async (trx) => {
    await trx.insertInto('source_state').values(sampleRows.source_state).execute();
    await trx
      .insertInto('source_miss')
      .values({ ...sampleRows.source_miss, ref: '{"kind":"pr","repo":"o/r"}', gone: 1 })
      .execute();
    await trx
      .insertInto('outbox')
      .values({ ...sampleRows.outbox, kind: 'conversation.reply', state: 'post_failed' })
      .execute();
  });
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  expect(await store.db.selectFrom('operator_item').select(['item_key', 'kind']).execute()).toEqual(
    [{ item_key: 'delivery:1', kind: 'post_failed' }],
  );
});

it('warns once about a skipped source miss across ticks and keeps them committed', async () => {
  const warn = vi.fn();
  const { store, core } = setup(warn);
  await scanTransaction(store, config, async (trx) => {
    await trx.insertInto('source_state').values(sampleRows.source_state).execute();
    await trx
      .insertInto('source_miss')
      .values({ ...sampleRows.source_miss, ref: '{"kind":"pr","repo":"x/y"}', gone: 1 })
      .execute();
    await trx
      .insertInto('outbox')
      .values({ ...sampleRows.outbox, kind: 'conversation.reply', state: 'post_failed' })
      .execute();
  });
  for (let tick = 0; tick < 2; tick++) {
    now += 1_000;
    await tickBoard({
      store,
      config,
      clock,
      completeSince: core.completeSince,
      warnSkipped: core.warnSkipped,
    });
  }
  expect(await store.db.selectFrom('operator_item').select(['item_key', 'kind']).execute()).toEqual(
    [{ item_key: 'delivery:1', kind: 'post_failed' }],
  );
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    {
      table: 'source_miss',
      column: 'ref',
      row: 'github pr:x/y#7',
      issues: [expect.objectContaining({ path: 'number' })],
    },
    expect.any(String),
  );
});

it('keeps the tick committed when warn throws on a skipped source miss', async () => {
  const warn = vi.fn(() => {
    throw new Error('log destination failed');
  });
  const { store, core } = setup(warn);
  await scanTransaction(store, config, async (trx) => {
    await trx.insertInto('source_state').values(sampleRows.source_state).execute();
    await trx
      .insertInto('source_miss')
      .values({ ...sampleRows.source_miss, ref: '{"kind":"pr","repo":"x/y"}', gone: 1 })
      .execute();
    await trx
      .insertInto('outbox')
      .values({ ...sampleRows.outbox, kind: 'conversation.reply', state: 'post_failed' })
      .execute();
  });
  for (let tick = 0; tick < 2; tick++) {
    now += 1_000;
    await tickBoard({
      store,
      config,
      clock,
      completeSince: core.completeSince,
      warnSkipped: core.warnSkipped,
    });
  }
  expect(await store.db.selectFrom('operator_item').select(['item_key', 'kind']).execute()).toEqual(
    [{ item_key: 'delivery:1', kind: 'post_failed' }],
  );
  expect(warn).toHaveBeenCalledTimes(2);
});

it('re-raises a pre-upgrade delivery item under post_failed', async () => {
  const { store, core } = setup();
  await scanTransaction(store, config, (trx) =>
    trx
      .insertInto('outbox')
      .values({ ...sampleRows.outbox, kind: 'conversation.reply', state: 'post_failed' })
      .execute(),
  );
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  // Before this kind existed, a failed post was a board observation with a feed line.
  const old = await store.db
    .selectFrom('operator_item')
    .selectAll()
    .where('item_key', '=', 'delivery:1')
    .executeTakeFirstOrThrow();
  const oldLine = await scanTransaction(store, config, (trx) =>
    enqueueFeedLine(trx, {
      itemId: old.id,
      itemKey: old.item_key,
      raise: old.raise_no,
      key: 'spur-board',
      text: old.text,
      title: `spur-board: ${old.text}`,
      url: old.url,
      taskId: null,
      at: new Date(now),
    }),
  );
  await scanTransaction(store, config, (trx) =>
    trx
      .updateTable('operator_item')
      .set({ kind: 'board_observation', line_outbox_id: oldLine })
      .where('id', '=', old.id)
      .execute(),
  );
  now += 1_000;
  await tickBoard({ store, config, clock, completeSince: core.completeSince });
  const items = await store.db
    .selectFrom('operator_item')
    .select(['id', 'kind', 'raise_no', 'cleared_at', 'line_outbox_id'])
    .where('item_key', '=', 'delivery:1')
    .orderBy('raise_no')
    .execute();
  expect(items).toEqual([
    {
      id: old.id,
      kind: 'board_observation',
      raise_no: 1,
      cleared_at: new Date(now).toISOString(),
      line_outbox_id: oldLine,
    },
    {
      id: expect.any(Number) as number,
      kind: 'post_failed',
      raise_no: 2,
      cleared_at: null,
      line_outbox_id: null,
    },
  ]);
  expect(
    await store.db
      .selectFrom('outbox')
      .select('parent_outbox_id')
      .where('kind', '=', 'feed.line.edit')
      .execute(),
  ).toEqual([{ parent_outbox_id: oldLine }]);
});

describe('cycle limit', () => {
  it('raiseCycleLimit opens one block until the operator resets it', async () => {
    const { store } = setup();
    const apply = createApply({ store, config, clock });
    await apply(createMembershipMutations(config).add, { task: 'o/r#9' }, 'operator');
    const task = await store.db.selectFrom('task').selectAll().executeTakeFirstOrThrow();
    const raise = () =>
      scanTransaction(store, config, (trx) =>
        raiseCycleLimit(trx, { task, column: task.column, at: new Date(now), config }),
      );
    const counts = async () => ({
      blocks: (
        await store.db.selectFrom('block').select(['id', 'author', 'addressee_role']).execute()
      ).map((block) => [block.author, block.addressee_role]),
      active: (
        await store.db
          .selectFrom('operator_item')
          .select('kind')
          .where('cleared_at', 'is', null)
          .execute()
      ).map((item) => item.kind),
      opens: (
        await store.db
          .selectFrom('outbox')
          .select('id')
          .where('kind', '=', 'conversation.open')
          .execute()
      ).length,
      lines: (
        await store.db.selectFrom('outbox').select('id').where('kind', '=', 'feed.line').execute()
      ).length,
    });
    const first = await raise();
    const once = {
      blocks: [['system', 'operator']],
      active: ['cycle_limit'],
      opens: 1,
      lines: 0,
    };
    expect(await counts()).toEqual(once);
    expect(first.item_key).toBe(`cycle-limit:${String(task.id)}:${task.column}`);
    const block = await store.db.selectFrom('block').selectAll().executeTakeFirstOrThrow();
    expect(first.block_id).toBe(block.id);
    expect(block.type).toBe('needs_input');
    now += 1_000;
    expect((await raise()).id).toBe(first.id);
    expect(await counts()).toEqual(once);

    now += 1_000;
    await apply(
      createBlockMutations(config).unblock,
      { mode: 'reason', block: `B${String(block.id)}`, reason: 'Reset.' },
      'operator',
    );
    expect((await counts()).active).toEqual([]);
    now += 1_000;
    const second = await raise();
    expect(second.id).not.toBe(first.id);
    expect(second.raise_no).toBe(2);
    expect(second.block_id).not.toBe(block.id);
    expect(
      await store.db.selectFrom('block').select('state').where('id', '=', block.id).execute(),
    ).toEqual([{ state: 'unblocked' }]);
    expect(await counts()).toEqual({
      blocks: [
        ['system', 'operator'],
        ['system', 'operator'],
      ],
      active: ['cycle_limit'],
      opens: 2,
      lines: 0,
    });
  });
});

it('lists an operator conversation waiting for a live session in status items, with no feed line', async () => {
  const board = conversationConfig();
  const { store } = await conversationStore();
  stores.push(store);
  await startConversation(store, board, '@cur hello');
  await startConversation(store, board, '@qa o/r#101 status?', 2);
  await liveSession(store, 'qa-1', 'qa');
  const opened = Date.parse(CONVERSATION_AT);
  const reconcile = () =>
    scanTransaction(store, board, (trx) => reconcileItems(trx, board, opened, { has: () => true }));
  await reconcile();
  const status = await getStatus({
    store,
    config: board,
    clock: { now: () => opened },
    completeSince: new Map(),
  });
  expect(status.items).toEqual([
    expect.objectContaining({
      task: null,
      summary: 'proj (project): message to @cur waits for a live cur session',
    }),
  ]);
  expect(await store.db.selectFrom('operator_item').select('kind').execute()).toEqual([
    { kind: 'conversation_waiting' },
  ]);
  expect(await store.db.selectFrom('outbox').select('kind').execute()).not.toContainEqual({
    kind: 'feed.line',
  });

  await liveSession(store, 'cur-1', 'cur');
  await reconcile();
  expect(
    await store.db.selectFrom('operator_item').select('cleared_at').executeTakeFirstOrThrow(),
  ).not.toEqual({ cleared_at: null });
});

describe('default branch item', () => {
  const prSource = 'github:board:o/r';
  const key = `default-branch:${prSource}`;
  const runUrl = 'https://github.com/o/r/actions/runs/1';
  const redFact = (sha: string, url: string | null = runUrl) =>
    ({ state: 'red', branch: 'main', sha, check: 'build', url }) as const;
  const greenFact = (sha: string) => ({ state: 'green', branch: 'main', sha }) as const;
  const first = 'a'.repeat(40);
  const second = 'b'.repeat(40);

  async function observeBranch(
    core: ReturnType<typeof setup>['core'],
    defaultBranch?: ReturnType<typeof redFact> | ReturnType<typeof greenFact>,
  ) {
    const at = new Date(now).toISOString();
    await core.observe(prSource, {
      batch: {
        source: prSource,
        observedAt: at,
        complete: true,
        items: [],
        entities: [],
        ...(defaultBranch === undefined ? {} : { defaultBranch }),
      },
      effectiveComplete: true,
      state: { lastCompleteAt: at, gone: [] },
      outcomes: [],
    });
    return at;
  }
  const openItems = (store: Store) =>
    store.db
      .selectFrom('operator_item')
      .selectAll()
      .where('item_key', '=', key)
      .where('cleared_at', 'is', null)
      .execute();
  const events = (store: Store, kind: string) =>
    store.db
      .selectFrom('event')
      .select('kind')
      .where('kind', '=', kind)
      .execute()
      .then((rows) => rows.length);
  const outbox = (store: Store, kind: string) =>
    store.db.selectFrom('outbox').selectAll().where('kind', '=', kind).execute();

  const optedOut = configSchema.parse({
    ...config,
    projects: config.projects.map((project) => ({
      ...project,
      repos: [{ repo: 'o/r', watchDefaultBranch: false }],
    })),
  });

  it('raises no item for a repo with watchDefaultBranch false, and clears one raised before', async () => {
    const fresh = openTempStore('board-items-').store;
    stores.push(fresh);
    const quiet = createObservationCore({ store: fresh, config: optedOut, clock });
    await observeBranch(quiet, redFact(first));
    expect(await openItems(fresh)).toEqual([]);

    const { store, core } = setup();
    await observeBranch(core, redFact(first));
    expect(await openItems(store)).toHaveLength(1);
    now += 60_000;
    const switched = createObservationCore({ store, config: optedOut, clock });
    await observeBranch(switched);
    expect(await openItems(store)).toEqual([]);
  });

  it.each([
    ['opting out clears the stored colour', false, false, null, 0],
    [
      'a fresh red after opting back in raises a new item past the old dismissal',
      true,
      true,
      'red',
      1,
    ],
    ['opting back in without a fresh fact raises nothing', true, false, null, 0],
  ] as const)('%s', async (_name, rewatch, fresh, stored, open) => {
    const { store, core } = setup();
    await observeBranch(core, redFact(first));
    const [raised] = await openItems(store);
    if (raised?.fingerprint == null) throw new Error('Missing item');
    await store.db
      .insertInto('dismissal')
      .values({
        item_key: key,
        fingerprint: raised.fingerprint,
        dismissed_by: 'operator',
        dismissed_at: new Date(now).toISOString(),
      })
      .execute();
    now += 60_000;
    await observeBranch(createObservationCore({ store, config: optedOut, clock }));
    if (rewatch) {
      now += 60_000;
      const watched = createObservationCore({ store, config, clock });
      await observeBranch(watched, fresh ? redFact(first) : undefined);
    }
    const row = await store.db
      .selectFrom('source_state')
      .select('default_branch')
      .where('source', '=', prSource)
      .executeTakeFirstOrThrow();
    expect(
      row.default_branch === null
        ? null
        : (JSON.parse(row.default_branch) as { state: string }).state,
    ).toBe(stored);
    expect(await openItems(store)).toHaveLength(open);
  });

  it('raises one failure item for a red head and keeps it while the branch stays red', async () => {
    const { store, core } = setup();
    await observeBranch(core, redFact(first));
    now += 60_000;
    await observeBranch(core, redFact(second, 'https://github.com/o/r/actions/runs/2'));
    now += 60_000;
    await observeBranch(core);
    const items = await openItems(store);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'board_observation',
      task_id: null,
      url: runUrl,
      text: `o/r: main is red since ${first.slice(0, 7)} (build): fix main before merging more (run ${runUrl})`,
    });
    expect(await events(store, 'from_you_raised')).toBe(1);
    const lines = await outbox(store, 'feed.line');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]?.payload ?? '{}')).toMatchObject({ url: runUrl, itemKey: key });
  });

  it('refreshes the fact time on each red read of one episode, not on a poll without one', async () => {
    const { store, core, status } = setup();
    const raisedAt = await observeBranch(core, redFact(first));
    const [raised] = await openItems(store);
    now += 5 * 60_000;
    const confirmedAt = await observeBranch(core, redFact(second));
    const items = await openItems(store);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: raised?.id,
      fingerprint: raised?.fingerprint,
      fact_at: confirmedAt,
      text: `o/r: main is red since ${first.slice(0, 7)} (build): fix main before merging more (run ${runUrl})`,
    });
    expect(await events(store, 'from_you_raised')).toBe(1);
    expect(await outbox(store, 'feed.line')).toHaveLength(1);
    expect((await status()).items.find((item) => item.key === key)).toMatchObject({
      factAt: confirmedAt,
      unconfirmed: false,
    });
    expect(
      (await status()).sources.find((entry) => entry.source === prSource)?.defaultBranch,
    ).toMatchObject({ since: raisedAt, confirmedAt });
    now += 60_000;
    await observeBranch(core);
    expect((await openItems(store))[0]?.fact_at).toBe(confirmedAt);
  });

  it('clears the item on a green head and raises anew on a later red', async () => {
    const { store, core } = setup();
    await observeBranch(core, redFact(first));
    const [raised] = await openItems(store);
    if (raised?.fingerprint == null) throw new Error('Missing item');
    await store.db
      .insertInto('dismissal')
      .values({
        item_key: key,
        fingerprint: raised.fingerprint,
        dismissed_by: 'operator',
        dismissed_at: new Date(now).toISOString(),
      })
      .execute();
    now += 60_000;
    await observeBranch(core, greenFact(second));
    expect(await openItems(store)).toEqual([]);
    expect(
      await store.db
        .selectFrom('operator_item')
        .select('cleared_at')
        .where('id', '=', raised.id)
        .executeTakeFirst(),
    ).toMatchObject({ cleared_at: expect.any(String) as string });
    expect(await events(store, 'from_you_cleared')).toBe(1);
    expect(await outbox(store, 'feed.line.edit')).toHaveLength(1);
    now += 60_000;
    await observeBranch(core, redFact(second, null));
    const again = await openItems(store);
    expect(again).toHaveLength(1);
    expect(again[0]?.text).toBe(
      `o/r: main is red since ${second.slice(0, 7)} (build): fix main before merging more`,
    );
    expect(again[0]?.url).toBe('https://github.com');
    expect(await events(store, 'from_you_raised')).toBe(2);
  });

  it('holds the fact through reportSourceState and a blind source', async () => {
    const { store, core, status } = setup();
    await observeBranch(core, redFact(first));
    const before = (await status()).sources.find((entry) => entry.source === prSource);
    now += 60_000;
    await core.reportSourceState(prSource, {
      blind: { reason: 'auth', message: 'Access rejected' },
      gone: [],
    });
    now += 60_000;
    await core.reportSourceState(prSource, { gone: [] });
    expect((await status()).sources.find((entry) => entry.source === prSource)).toMatchObject({
      defaultBranch: before?.defaultBranch,
    });
    expect(await openItems(store)).toHaveLength(1);
    // The default-branch item once, plus the auth item of the blind source.
    expect(await events(store, 'from_you_raised')).toBe(2);
  });

  it('status.get shows the stored fact on the github source', async () => {
    const { core, status } = setup();
    const view = async (id: string) =>
      (await status()).sources.find((entry) => entry.source === id);
    expect(await view(prSource)).toMatchObject({ defaultBranch: null });
    expect(await view(source)).not.toHaveProperty('defaultBranch');
    const at = await observeBranch(core, redFact(first));
    expect((await view(prSource))?.defaultBranch).toEqual({
      ...redFact(first),
      since: at,
      confirmedAt: at,
    });
    expect((await status()).items.find((item) => item.key === key)).toBeDefined();
    now += 60_000;
    const green = await observeBranch(core, greenFact(second));
    expect((await view(prSource))?.defaultBranch).toEqual({
      ...greenFact(second),
      since: green,
      confirmedAt: green,
      check: null,
      url: null,
    });
    expect(await view(source)).not.toHaveProperty('defaultBranch');
  });
});
