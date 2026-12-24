import { configSchema, type SessionFacts } from '@spur-board/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  projectSources,
  projectsUsingSource,
  recipientSources,
  scopeSessionSources,
  sessionMetaKey,
  spurProjectSource,
  workerSources,
} from '../../src/app/session-sets.ts';
import {
  blindSessionSource,
  readHostLoad,
  readSessionSource,
  readTaskSessionSources,
  retireSessionSources,
  sessionComplete,
  sessionExpired,
  sessionInterval,
  sessionSourceIds,
  sessionTimes,
  sessionUnobserved,
  sessionUnseen,
} from '../../src/app/session-sources.ts';
import {
  createApply,
  createMembershipMutations,
  createObservationCore,
  tickBoard,
  type Store,
} from '../../src/index.ts';
import { sampleRows } from '../store/sample-rows.ts';
import { testConfig } from '../support/config.ts';
import { openTempStore } from '../support/store.ts';

const stores: Store[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

const last = '2026-11-04T08:00:00.000Z';
const bound =
  Date.parse(last) + testConfig.adapters.spur.intervalMs * testConfig.thresholds.staleMultiplier;
const state = (blind_reason: string | null, last_complete_at: string | null = last) => ({
  blind_reason,
  last_complete_at,
  observed_at: last_complete_at,
});

const providerEntry = { name: 'provider', baseUrl: 'http://127.0.0.1:4410', idPrefix: 'prov-' };
const provided = configSchema.parse({
  ...testConfig,
  adapters: { sessionSources: [providerEntry] },
});

describe('session sources', () => {
  it('lists the one configured session source', () => {
    expect(sessionSourceIds(testConfig)).toEqual(['spur']);
  });

  it('meaning 1: blind only with a blind reason', () => {
    const sources = ['spur'];
    expect(blindSessionSource(new Map([['spur', state('stale')]]), sources)).toBeDefined();
    expect(blindSessionSource(new Map([['spur', state(null)]]), sources)).toBeUndefined();
    expect(blindSessionSource(new Map(), sources)).toBeUndefined();
    expect(blindSessionSource(new Map([['other', state('auth')]]), sources)).toBeUndefined();
  });

  it('meaning 1: returns the state of the first blind session source', () => {
    const auth = { ...state('auth'), blind_message: 'Access rejected' as string | null };
    const stale = { ...state('stale'), blind_message: null };
    const states = new Map<string, typeof auth>([
      ['spur', { ...state(null), blind_message: null }],
      ['other', auth],
      ['third', stale],
    ]);
    expect(blindSessionSource(states, ['spur', 'other', 'third'])).toBe(auth);
    expect(blindSessionSource(states, ['third', 'other'])).toBe(stale);
  });

  it('meaning 2: also unseen for a source with no complete poll since start', () => {
    const complete = new Map([['spur', last]]);
    const blind = (source: string) => !complete.has(source);
    expect(sessionUnseen(blind, ['spur'])).toBe(false);
    expect(sessionUnseen(blind, ['spur', 'other'])).toBe(true);
  });

  it('meaning 3: also unobserved when not complete or expired', () => {
    const states = new Map([['spur', state(null)]]);
    expect(sessionUnobserved(testConfig, states, true, bound, ['spur'])).toBe(false);
    expect(sessionUnobserved(testConfig, states, false, bound, ['spur'])).toBe(true);
    expect(sessionUnobserved(testConfig, states, true, bound + 1, ['spur'])).toBe(true);
    expect(
      sessionUnobserved(testConfig, new Map([['spur', state('stale')]]), true, bound, ['spur']),
    ).toBe(true);
  });

  it('expires strictly past the interval bound', () => {
    const states = new Map([['spur', state(null)]]);
    expect(sessionExpired(testConfig, states, bound, ['spur'])).toBe(false);
    expect(sessionExpired(testConfig, states, bound + 1, ['spur'])).toBe(true);
    expect(
      sessionExpired(testConfig, new Map([['spur', state(null, null)]]), bound + 1, ['spur']),
    ).toBe(false);
  });

  it('is complete only when every source is', () => {
    expect(sessionComplete(new Map([['spur', last]]), ['spur'])).toBe(true);
    expect(sessionComplete(new Map([['spur', last]]), ['spur', 'other'])).toBe(false);
    expect(
      sessionComplete(
        new Map([
          ['spur', last],
          ['other', last],
        ]),
        ['spur', 'other'],
      ),
    ).toBe(true);
  });

  it('reads the interval of a session source only', () => {
    expect(sessionInterval(testConfig, 'spur')).toBe(testConfig.adapters.spur.intervalMs);
    expect(sessionInterval(testConfig, 'github:p:o/r')).toBeUndefined();
  });

  it('takes the oldest times, null when a source has none', () => {
    const later = '2026-11-04T09:00:00.000Z';
    const states = new Map([
      ['spur', state(null)],
      ['other', state(null, later)],
    ]);
    expect(sessionTimes(states, ['spur', 'other'])).toEqual({
      observedAt: last,
      lastCompleteAt: last,
    });
    expect(sessionTimes(states, ['spur', 'missing'])).toEqual({
      observedAt: null,
      lastCompleteAt: null,
    });
  });

  it("reads a session's stored source, else the source that owns its id", async () => {
    const { store } = openTempStore('board-session-sources-');
    stores.push(store);
    await store.db
      .insertInto('session_snapshot')
      .values([
        { ...sampleRows.session_snapshot, id: 'sess-other', source: 'other' },
        { ...sampleRows.session_snapshot, id: 'prov-gone', source: 'sessions:gone' },
      ])
      .execute();
    expect(await readSessionSource(store.db, testConfig, 'sess-other')).toBe('other');
    expect(await readSessionSource(store.db, testConfig, 'sess-unknown')).toBe('spur');
    expect(await readSessionSource(store.db, provided, 'prov-9')).toBe('sessions:provider');
    expect(await readSessionSource(store.db, provided, 'worker-1')).toBe('spur');
    // A stored source wins, even one the config no longer lists.
    expect(await readSessionSource(store.db, provided, 'prov-gone')).toBe('sessions:gone');
  });

  it('retires a removed source: its sessions end vanished and no item names it', async () => {
    const { store } = openTempStore('board-session-sources-');
    stores.push(store);
    const clock = { now: () => Date.parse(last) };
    const before = configSchema.parse({
      ...testConfig,
      adapters: { sessionSources: [{ ...providerEntry, name: 'gone', idPrefix: 'gone-' }] },
      projects: testConfig.projects.map((project) => ({
        ...project,
        spurProjects: [{ name: 'web', role: 'worker', sessionSource: 'gone' }],
      })),
    });
    const core = createObservationCore({ store, config: before, clock });
    await createApply({ store, config: before, clock })(
      createMembershipMutations(before).add,
      { task: 'o/r#9' },
      'operator',
    );
    const facts: SessionFacts = {
      id: 'gone-1',
      spurProject: 'web',
      branch: null,
      pr: null,
      links: { 'board-worker': 'https://github.com/o/r/issues/9' },
      lifecycle: 'running',
      health: 'working',
      healthSince: last,
      lastActivityAt: null,
      endedAt: null,
      endReason: null,
    };
    await core.observe('sessions:gone', {
      batch: {
        source: 'sessions:gone',
        observedAt: last,
        complete: true,
        items: [{ kind: 'session', facts }],
        entities: [],
      },
      effectiveComplete: true,
      state: { lastCompleteAt: last, gone: [] },
      outcomes: [],
    });
    await core.reportSourceState('sessions:gone', {
      lastCompleteAt: last,
      blind: { reason: 'auth', message: 'Access rejected' },
      gone: [],
    });
    const openItems = () =>
      store.db
        .selectFrom('operator_item')
        .select('item_key')
        .where('item_key', '=', 'source:sessions:gone')
        .where('cleared_at', 'is', null)
        .execute();
    expect(await openItems()).toHaveLength(1);
    const events = () =>
      store.db.selectFrom('event').select('kind').where('kind', '=', 'session_facts_changed');
    const eventsBefore = (await events().execute()).length;

    await retireSessionSources(store, testConfig, clock);
    const row = await store.db
      .selectFrom('session_snapshot')
      .selectAll()
      .where('id', '=', 'gone-1')
      .executeTakeFirstOrThrow();
    expect([row.ended_at, row.end_reason]).toEqual([last, 'vanished']);
    expect((await events().execute()).length).toBe(eventsBefore + 1);
    expect(
      await store.db
        .selectFrom('source_state')
        .select('source')
        .where('source', '=', 'sessions:gone')
        .execute(),
    ).toEqual([]);
    await tickBoard({ store, config: testConfig, clock, completeSince: new Map() });
    expect(await openItems()).toEqual([]);
  });

  it('ends at start the sessions of a project moved to another source, and no other', async () => {
    const { store } = openTempStore('board-session-sources-');
    stores.push(store);
    const unended = { ended_at: null, end_reason: null, absent_since: null };
    const row = (id: string, spurProject: string) => ({
      ...sampleRows.session_snapshot,
      ...unended,
      id,
      spur_project: spurProject,
      detail: JSON.stringify({
        id,
        spurProject,
        branch: null,
        pr: null,
        links: {},
        lifecycle: 'running',
        health: 'working',
        healthSince: last,
        lastActivityAt: null,
        endedAt: null,
        endReason: null,
      }),
    });
    // `web` moves to the provider: its old Spur session is no longer Spur's; `other` stays.
    await store.db
      .insertInto('session_snapshot')
      .values([row('web-1', 'web'), row('other-1', 'other')])
      .execute();
    const moved = configSchema.parse({
      ...provided,
      projects: provided.projects.map((project) => ({
        ...project,
        spurProjects: [{ name: 'web', role: 'worker', sessionSource: 'provider' }],
      })),
    });
    await retireSessionSources(store, moved, { now: () => Date.parse(last) });
    const rows = await store.db
      .selectFrom('session_snapshot')
      .select(['id', 'end_reason'])
      .orderBy('id')
      .execute();
    expect(rows).toEqual([
      { id: 'other-1', end_reason: null },
      { id: 'web-1', end_reason: 'vanished' },
    ]);
  });
});

describe('a session stored under another source', () => {
  const unended = { ended_at: null, end_reason: null, absent_since: null };
  const facts = (id: string): SessionFacts => ({
    id,
    spurProject: 'web',
    branch: null,
    pr: null,
    links: {},
    lifecycle: 'running',
    health: 'working',
    healthSince: last,
    lastActivityAt: null,
    endedAt: null,
    endReason: null,
  });
  /** `web` takes its sessions from `name`, whose prefix `web-` owns the id `web-1`. */
  const onSource = (name: string) =>
    configSchema.parse({
      ...testConfig,
      adapters: { sessionSources: [{ ...providerEntry, name, idPrefix: 'web-' }] },
      projects: testConfig.projects.map((project) => ({
        ...project,
        spurProjects: [{ name: 'web', role: 'worker', sessionSource: name }],
      })),
    });
  const report = (source: string, at: string) => ({
    batch: {
      source,
      observedAt: at,
      complete: true,
      items: [{ kind: 'session' as const, facts: facts('web-1') }],
      entities: [],
    },
    effectiveComplete: true,
    state: { lastCompleteAt: at, gone: [] },
    outcomes: [],
  });

  async function stored(source: string) {
    const { store } = openTempStore('board-session-sources-');
    stores.push(store);
    await store.db
      .insertInto('session_snapshot')
      .values({
        ...sampleRows.session_snapshot,
        ...unended,
        id: 'web-1',
        spur_project: 'web',
        source,
        detail: JSON.stringify(facts('web-1')),
      })
      .execute();
    return store;
  }
  const row = (store: Store) =>
    store.db
      .selectFrom('session_snapshot')
      .select(['source', 'ended_at', 'end_reason'])
      .where('id', '=', 'web-1')
      .executeTakeFirstOrThrow();

  it('does not reopen a session ended under another source', async () => {
    const store = await stored('spur');
    const moved = onSource('provider');
    const clock = { now: () => Date.parse(last) };
    await retireSessionSources(store, moved, clock);
    const ended = await row(store);
    expect(ended).toEqual({ source: 'spur', ended_at: last, end_reason: 'vanished' });
    const warnSession = vi.fn();
    const core = createObservationCore({ store, config: moved, clock, warnSession });
    await core.observe(
      'sessions:provider',
      report('sessions:provider', '2026-11-04T08:01:00.000Z'),
    );
    await core.observe(
      'sessions:provider',
      report('sessions:provider', '2026-11-04T08:02:00.000Z'),
    );
    expect(await row(store)).toEqual(ended);
    expect(warnSession).toHaveBeenCalledExactlyOnceWith(
      { source: 'sessions:provider', session: 'web-1', storedSource: 'spur' },
      expect.any(String),
    );
  });

  it("revives a renamed source's vanished session", async () => {
    const store = await stored('sessions:old');
    const renamed = onSource('new');
    const clock = { now: () => Date.parse(last) };
    await retireSessionSources(store, renamed, clock);
    expect(await row(store)).toMatchObject({ source: 'sessions:old', end_reason: 'vanished' });
    const warnSession = vi.fn();
    const core = createObservationCore({ store, config: renamed, clock, warnSession });
    await core.observe('sessions:new', report('sessions:new', '2026-11-04T08:01:00.000Z'));
    expect(await row(store)).toEqual({ source: 'sessions:new', ended_at: null, end_reason: null });
    expect(warnSession).not.toHaveBeenCalled();
  });
});

describe('session source sets', () => {
  // `proj` works with Spur project `web` and provider project `remote`; `other` only with Spur's
  // `local`, and its curator `cur` is on the provider.
  const sets = configSchema.parse({
    ...testConfig,
    adapters: {
      sessionSources: [providerEntry, { ...providerEntry, name: 'idle', idPrefix: 'i-' }],
    },
    projects: [
      {
        ...testConfig.projects[0],
        spurProjects: [
          { name: 'web', role: 'worker' },
          { name: 'remote', role: 'worker', sessionSource: 'provider' },
        ],
      },
      {
        ...testConfig.projects[0],
        id: 'other',
        tracker: { type: 'github-issues', repo: 'o/other', milestone: 'M1' },
        repos: ['o/other'],
        spurProjects: [
          { name: 'local', role: 'worker' },
          { name: 'cur', role: 'curator', sessionSource: 'provider' },
        ],
      },
    ],
  });

  it('resolves Spur for an unlisted Spur project and the provider for an assigned one', () => {
    expect(spurProjectSource(sets, 'remote')).toBe('sessions:provider');
    expect(spurProjectSource(sets, 'web')).toBe('spur');
    expect(spurProjectSource(sets, 'unlisted')).toBe('spur');
  });

  it("asks a recipient's own source, and Spur for none and the operator", () => {
    expect(recipientSources(sets, 'cur')).toEqual(['sessions:provider']);
    expect(recipientSources(sets, 'web')).toEqual(['spur']);
    expect(recipientSources(sets, 'none')).toEqual(['spur']);
    expect(recipientSources(sets, 'operator')).toEqual(['spur']);
  });

  it("asks the worker projects' sources plus the linked sessions', configured only", () => {
    expect(workerSources(sets, 'proj', [])).toEqual(['spur', 'sessions:provider']);
    expect(workerSources(sets, 'other', [])).toEqual(['spur']);
    expect(workerSources(sets, 'other', ['sessions:provider', 'sessions:gone'])).toEqual([
      'spur',
      'sessions:provider',
    ]);
    // A project that left the config, or a set of unconfigured sources only, falls back to Spur.
    expect(workerSources(sets, 'gone', ['sessions:gone'])).toEqual(['spur']);
  });

  it('asks every source a project lists, and never a source no project uses', () => {
    expect(projectSources(sets, 'proj')).toEqual(['spur', 'sessions:provider']);
    expect(projectSources(sets, 'other')).toEqual(['spur', 'sessions:provider']);
    expect(scopeSessionSources(sets, [{ id: 'proj' }])).toEqual(['spur', 'sessions:provider']);
    expect(scopeSessionSources(sets)).toEqual(['spur', 'sessions:provider', 'sessions:idle']);
    expect(scopeSessionSources(testConfig, [{ id: 'proj' }])).toEqual(['spur']);
  });

  it('projectsUsingSource lists only the projects whose session projects use the source', () => {
    expect(projectsUsingSource(sets, 'sessions:provider')).toEqual(['proj', 'other']);
    expect(projectsUsingSource(sets, 'sessions:idle')).toEqual([]);
    expect(projectsUsingSource(sets, 'spur')).toEqual(['proj', 'other']);
  });

  it("keeps Spur's meta keys and suffixes another source's", () => {
    expect(sessionMetaKey('host_load_episode', 'spur')).toBe('host_load_episode');
    expect(sessionMetaKey('host_load_episode', 'sessions:provider')).toBe(
      'host_load_episode:sessions:provider',
    );
  });

  it("reads a task's linked session sources and any configured source's host-load episode", async () => {
    const { store } = openTempStore('board-session-sources-');
    stores.push(store);
    await store.db.insertInto('task').values(sampleRows.task).execute();
    await store.db
      .insertInto('session_snapshot')
      .values({ ...sampleRows.session_snapshot, id: 'prov-1', source: 'sessions:provider' })
      .execute();
    const link = {
      ...sampleRows.link,
      entity: 'session' as const,
      repo: null,
      number: null,
      role: 'worker' as const,
    };
    await store.db
      .insertInto('link')
      .values([
        { ...link, id: 1, session_id: 'prov-1' },
        { ...link, id: 2, session_id: 'worker-1' },
        { ...link, id: 3, session_id: 'prov-9', banned: 1 },
      ])
      .execute();
    // Configured sources only, in poll order.
    expect(await readTaskSessionSources(store.db, provided, 1)).toEqual([
      'spur',
      'sessions:provider',
    ]);
    expect(await readTaskSessionSources(store.db, testConfig, 1)).toEqual(['spur']);
    expect(await readHostLoad(store.db, provided)).toBe(false);
    await store.db
      .insertInto('meta')
      .values([
        { key: 'host_load_episode', value: 'null' },
        { key: 'host_load_episode:sessions:gone', value: '{"startedAt":1}' },
      ])
      .execute();
    expect(await readHostLoad(store.db, provided)).toBe(false);
    await store.db
      .insertInto('meta')
      .values({ key: 'host_load_episode:sessions:provider', value: '{"startedAt":1}' })
      .execute();
    expect(await readHostLoad(store.db, provided)).toBe(true);
  });
});
