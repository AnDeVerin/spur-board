// Two session sources at the adapter-to-core boundary: the fake Spur and the fake provider, each
// read by a real Spur adapter with the `accepts` that `startAdapters` passes, into one real core.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acceptsSession,
  batchSchema,
  configSchema,
  sessionSources,
  type Adapter,
} from '@spur-board/contracts';
import {
  createApply,
  createMembershipMutations,
  createObservationCore,
  openStore,
} from '@spur-board/core';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createSpurAdapter } from '../../adapters/src/spur/spur.ts';
import { createFakeSpur, type FakeSpur } from '../src/fake-spur.ts';

const SPUR_URL = 'http://spur.stand.invalid';
const PROVIDER_URL = 'http://provider.stand.invalid';
const PROVIDER = 'sessions:provider';
const ISSUE_URL = 'https://github.com/o/r/issues/1';
const LINKS = [{ label: 'board-worker', url: ISSUE_URL }];

const config = configSchema.parse({
  projects: [
    {
      id: 'demo',
      tracker: { type: 'github-issues', repo: 'o/r', label: 'board' },
      repos: ['o/r'],
      operatorGithubLogin: 'operator',
      spurProjects: [
        { name: 'worker', role: 'worker' },
        { name: 'remote', role: 'worker', sessionSource: 'provider' },
      ],
    },
  ],
  operator: { slack: 'operator' },
  digest: { tz: 'UTC' },
  thresholds: { staleMultiplier: 1000 },
  adapters: {
    spur: { baseUrl: SPUR_URL },
    sessionSources: [
      { name: 'provider', baseUrl: PROVIDER_URL, idPrefix: 'prov-', allowPlainHttp: true },
    ],
  },
});

let dir: string;
let now: number;
let store: ReturnType<typeof openStore>;
let fakes: Record<string, FakeSpur>;
let warnings: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'session-providers-'));
  now = Date.parse('2026-11-01T12:00:00.000Z');
  store = openStore(join(dir, 'board.sqlite'));
  fakes = {
    spur: createFakeSpur({ baseUrl: SPUR_URL, now: () => now, log: () => undefined }),
    [PROVIDER]: createFakeSpur({
      baseUrl: PROVIDER_URL,
      now: () => now,
      log: () => undefined,
      project: 'remote',
      name: 'provider',
    }),
  };
  warnings = [];
});

afterEach(async () => {
  for (const fake of Object.values(fakes)) fake.close();
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** One adapter per session source, as `startAdapters` builds them, and one core over the store. */
function board() {
  const clock = { now: () => now };
  const core = createObservationCore({ store, config, clock });
  const adapters = new Map<string, Adapter>(
    sessionSources(config).map((source) => [
      source.id,
      createSpurAdapter({
        id: source.id,
        baseUrl: source.baseUrl,
        intervalMs: source.intervalMs,
        flipSmoothingMs: config.health.flipSmoothingMs,
        now: clock.now,
        fetch: fakes[source.id]?.fetch ?? fetch,
        warn: (message) => warnings.push(message),
        accepts: (session) => acceptsSession(config, source.id, session),
      }),
    ]),
  );
  /** Polls `source` and observes its batch; a failed poll is not observed, as in the runner. */
  async function poll(source: string): Promise<'observed' | 'failed'> {
    const adapter = adapters.get(source);
    if (adapter === undefined) throw new Error(`no adapter ${source}`);
    let batch;
    try {
      batch = batchSchema.parse(
        await adapter.poll({
          ...(await core.context(source)),
          signal: new AbortController().signal,
        }),
      );
    } catch {
      return 'failed';
    }
    await core.observe(source, {
      batch,
      effectiveComplete: true,
      state: { lastCompleteAt: batch.observedAt, gone: [] },
      outcomes: [],
    });
    return 'observed';
  }
  return {
    poll,
    addTask: async () => {
      await createApply({ store, config, clock })(
        createMembershipMutations(config).add,
        { task: 'o/r#1' },
        'operator',
      );
    },
  };
}

const session = (source: string, args: Record<string, unknown>) => {
  expect(fakes[source]?.control('session', args).status).toBe(200);
};

const snapshots = async () =>
  Object.fromEntries(
    (await store.db.selectFrom('session_snapshot').select(['id', 'source']).execute()).map(
      ({ id, source }) => [id, source],
    ),
  );

const lastEventId = async () =>
  (
    await store.db
      .selectFrom('event')
      .select('id')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirstOrThrow()
  ).id;

const cursorOf = async (source: string) =>
  (
    await store.db
      .selectFrom('source_state')
      .select('cursor')
      .where('source', '=', source)
      .executeTakeFirst()
  )?.cursor;

it('keeps each session at its own source and drops the foreign ones with one warning each', async () => {
  const { poll, addTask } = board();
  await addTask();
  session('spur', { id: 'worker-1', project: 'worker', links: LINKS });
  session(PROVIDER, { id: 'prov-1', project: 'remote', links: LINKS });
  // A provider prefix listed by Spur, and a Spur project listed by the provider.
  session('spur', { id: 'prov-x', project: 'remote', links: LINKS });
  session(PROVIDER, { id: 'prov-2', project: 'worker', links: LINKS });
  for (const source of ['spur', PROVIDER]) expect(await poll(source)).toBe('observed');
  const firstPolls = await lastEventId();
  // Feed entries of the foreign sessions, then a second poll of each source.
  now += 15_000;
  session('spur', { id: 'prov-x', state: 'waiting' });
  session(PROVIDER, { id: 'prov-2', state: 'waiting' });
  session(PROVIDER, { id: 'prov-1', state: 'waiting' });
  for (const source of ['spur', PROVIDER]) expect(await poll(source)).toBe('observed');

  // Health stays smoothed; the ring hold's reported state is the provider's latest read.
  const prov1 = await store.db
    .selectFrom('session_snapshot')
    .select(['observed_at', 'detail'])
    .where('id', '=', 'prov-1')
    .executeTakeFirstOrThrow();
  expect(JSON.parse(prov1.detail)).toMatchObject({ health: 'working' });
  const reported = await store.db
    .selectFrom('meta')
    .select(['key', 'value'])
    .where('key', 'like', 'session_reported_state:%')
    .execute();
  expect(reported.map(({ key, value }) => [key, JSON.parse(value) as unknown])).toEqual([
    ['session_reported_state:prov-1', { state: 'waiting', observedAt: prov1.observed_at }],
  ]);
  const factsChanged = await store.db
    .selectFrom('event')
    .select('payload')
    .where('id', '>', firstPolls)
    .where('kind', '=', 'session_facts_changed')
    .execute();
  expect(factsChanged.filter(({ payload }) => payload.includes('prov-1'))).toEqual([]);

  expect(await snapshots()).toEqual({ 'worker-1': 'spur', 'prov-1': PROVIDER });
  const events = await store.db.selectFrom('event').select(['kind', 'payload']).execute();
  const foreign = events.filter(({ payload }) => /prov-x|prov-2/.test(payload));
  expect(foreign).toEqual([]);
  expect(
    events.some(
      ({ kind, payload }) => kind === 'session_state_changed' && payload.includes('prov-1'),
    ),
  ).toBe(true);
  expect(warnings.filter((line) => line.includes('"prov-x"'))).toEqual([
    'Dropped session "prov-x" of project "remote" at session source spur',
  ]);
  expect(warnings.filter((line) => line.includes('"prov-2"'))).toEqual([
    `Dropped session "prov-2" of project "worker" at session source ${PROVIDER}`,
  ]);
  for (const fake of Object.values(fakes)) expect(fake.violations().items).toEqual([]);
});

it('leaves the Spur cursor alone when the provider feed expires or the provider fails', async () => {
  const { poll, addTask } = board();
  await addTask();
  session('spur', { id: 'worker-1', project: 'worker', links: LINKS });
  session(PROVIDER, { id: 'prov-1', project: 'remote', links: LINKS });
  for (const source of ['spur', PROVIDER]) expect(await poll(source)).toBe('observed');
  const spurCursor = await cursorOf('spur');
  expect(spurCursor).toEqual(expect.any(String));
  const providerCursor = await cursorOf(PROVIDER);

  // 410: the provider resyncs from its latest cursor; Spur's stays.
  session(PROVIDER, { id: 'prov-1', state: 'waiting' });
  expect(fakes[PROVIDER]?.control('expire-transitions', {}).status).toBe(200);
  now += 15_000;
  expect(await poll(PROVIDER)).toBe('observed');
  expect(await poll('spur')).toBe('observed');
  expect(await cursorOf('spur')).toBe(spurCursor);
  expect(await cursorOf(PROVIDER)).not.toBe(providerCursor);

  // 5xx: the provider poll fails and moves no cursor at all.
  const expired = await cursorOf(PROVIDER);
  expect(fakes[PROVIDER]?.control('fail', { mode: '5xx' }).status).toBe(200);
  now += 15_000;
  expect(await poll(PROVIDER)).toBe('failed');
  expect(await poll('spur')).toBe('observed');
  expect(await cursorOf('spur')).toBe(spurCursor);
  expect(await cursorOf(PROVIDER)).toBe(expired);
  expect(
    (await store.db.selectFrom('session_snapshot').select('ended_at').execute()).every(
      ({ ended_at }) => ended_at === null,
    ),
  ).toBe(true);
});
