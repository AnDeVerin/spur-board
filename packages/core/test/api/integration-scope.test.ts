import { configSchema, mirrorSourceId } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import type { Store } from '../../src/index.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { sampleRows } from '../store/sample-rows.ts';
import {
  approvedToken,
  DEV_KEY,
  emptyStore,
  enrollIntegration,
  decideToken,
  expectSameAnswer,
  FOREIGN,
  FOREIGN_KEY,
  FOREIGN_SOURCE,
  HOLD_BLOCK,
  integrationApp,
  integrationConfig,
  NOTE,
  OWN_MIRROR,
  PRIVATE,
  REVIEWS_KEY,
  scoped,
  seededStore,
  writeCounts,
  type Response,
  valueOf,
} from '../support/integration.ts';

/** Every call whose answer could show something: both tasks through each operation. */
const READS: [string, Record<string, unknown>][] = [
  ['status.get', {}],
  ['status.get', { detail: true }],
  ['status.get', { project: 'a' }],
  ['status.get', { project: 'a', detail: true }],
  ...[DEV_KEY, REVIEWS_KEY].flatMap((task): [string, Record<string, unknown>][] => [
    ['task.get', { task }],
    ['task.get', { task, why: true, detail: true }],
    ['task.get', { task, why: true, detail: true, includePrFacts: true }],
    ['task.history', { task }],
  ]),
];

const FORBIDDEN_TEXT = [
  'agent:',
  ...Object.values(PRIVATE),
  FOREIGN.key,
  'b-tracker',
  FOREIGN_SOURCE,
  FOREIGN.title,
  String(FOREIGN.pr),
  String(FOREIGN.unlinkedPr),
  'unlinked in the shared repository',
  '"spur"',
  OWN_MIRROR,
  '"project":"b"',
  '"host"',
  '"services"',
  '"transport"',
  '"bindings"',
];

function keysOf(entry: unknown): string[] {
  if (Array.isArray(entry)) return entry.flatMap(keysOf);
  if (typeof entry !== 'object' || entry === null) return [];
  return Object.entries(entry).flatMap(([key, child]) => [key, ...keysOf(child)]);
}

/** Fails when the fixture lost a row the leak search depends on. */
async function expectPrivateRows(store: Store) {
  expect(integrationConfig.projects.map(mirrorSourceId)).toEqual([OWN_MIRROR, undefined]);
  const { db } = store;
  const shared = await db
    .selectFrom('pr_snapshot')
    .select(['source', 'detail'])
    .where('repo', '=', 'o/shared')
    .where('number', '=', 7)
    .executeTakeFirstOrThrow();
  expect(shared.source).toBe(FOREIGN_SOURCE);
  expect(JSON.parse(shared.detail)).toMatchObject({
    ticketKeys: [FOREIGN_KEY],
    foundBy: 'author',
    requestEvents: [],
    ownReviews: [],
  });
  const turns = await db
    .selectFrom('turn')
    .selectAll()
    .where('task_id', '=', 1)
    .orderBy('id')
    .execute();
  expect(turns).toMatchObject([
    { reason: PRIVATE.closed, closed_reason: 'returned' },
    {
      reason: PRIVATE.opened,
      acked_by: `agent:pool/${PRIVATE.taker}`,
      wait_reason: PRIVATE.wait,
      closed_at: null,
    },
  ]);
  expect(
    await db.selectFrom('block').select(['id', 'type', 'state', 'reason']).orderBy('id').execute(),
  ).toEqual([
    { id: HOLD_BLOCK, type: 'hold', state: 'open', reason: PRIVATE.hold },
    { id: 9002, type: 'code', state: 'unblocked', reason: PRIVATE.returned },
  ]);
  expect(await db.selectFrom('submission').select('basis_reason').execute()).toEqual([
    { basis_reason: PRIVATE.submission },
  ]);
  const events = await db.selectFrom('event').select(['kind', 'payload']).execute();
  const payloads = events.map((event) => `${event.kind} ${event.payload}`);
  for (const [kind, text] of [
    ['task_manually_moved', PRIVATE.manual],
    ['task_moved', PRIVATE.returnBlock],
    ['turn_opened', PRIVATE.opened],
    ['turn_taken', PRIVATE.taker],
    ['block_opened', PRIVATE.holdBlock],
  ] as const)
    expect(
      payloads.some((entry) => entry.startsWith(kind) && entry.includes(text)),
      kind,
    ).toBe(true);
  expect(await db.selectFrom('session_snapshot').select('id').orderBy('id').execute()).toEqual([
    { id: PRIVATE.taker },
    { id: PRIVATE.unlinkedSession },
  ]);
  for (const number of [FOREIGN.pr, FOREIGN.unlinkedPr])
    expect(
      await db.selectFrom('pr_snapshot').select('number').where('number', '=', number).execute(),
    ).toHaveLength(1);
  expect(
    await db.selectFrom('review_report').select(['review_id', 'note']).orderBy('id').execute(),
  ).toEqual([
    { review_id: 'PRR_round', note: NOTE },
    { review_id: 'PRR_gone', note: null },
  ]);
}

describe('scope', () => {
  it('answers without a word of another project, a session, a block or a given reason', async () => {
    const { store, call } = await scoped();
    await expectPrivateRows(store);
    for (const [id, input] of READS) {
      const response = await call(id, input);
      expect(response.statusCode).toBe(200);
      for (const text of FORBIDDEN_TEXT)
        expect(response.body, `${id} ${JSON.stringify(input)}`).not.toContain(text);
    }
  });

  it('keeps out of pull request facts what follows the project that polled last', async () => {
    const { call } = await scoped();
    const { tasks } = valueOf(await call('status.get', { detail: true })) as {
      tasks: { prs: unknown[] }[];
    };
    const prs = tasks.flatMap((task) => task.prs);
    expect(prs).toHaveLength(2);
    for (const task of [DEV_KEY, REVIEWS_KEY]) {
      const { prFacts } = valueOf(await call('task.get', { task, includePrFacts: true })) as {
        prFacts: { facts: unknown }[];
      };
      expect(prFacts).toHaveLength(1);
      expect(prFacts[0]?.facts).not.toBeNull();
      prs.push(...prFacts);
    }
    for (const key of ['ticketKeys', 'foundBy', 'requestEvents', 'ownReviews'])
      expect(keysOf(prs)).not.toContain(key);
    // The reviews task's own list stays: it is a listed field of `task.get`.
    expect(valueOf(await call('task.get', { task: REVIEWS_KEY }))).toMatchObject({
      ownReviews: [{ url: 'https://github.com/o/own/pull/5#pullrequestreview-3' }],
    });
  });

  it('lists a pull request not observed yet with null facts and leaves a banned one out', async () => {
    const { store, call } = await scoped();
    await scanTransaction(store, integrationConfig, (trx) =>
      trx
        .insertInto('link')
        .values([
          // A task has one active link, so the second one is in conflict.
          {
            ...sampleRows.link,
            id: 11,
            task_id: 1,
            repo: 'o/own',
            number: 6,
            pr_state: 'conflict',
          },
          { ...sampleRows.link, id: 12, task_id: 1, repo: 'o/shared', number: 80_808, banned: 1 },
        ])
        .execute(),
    );
    const response = await call('task.get', { task: DEV_KEY, includePrFacts: true });
    expect(valueOf(response)).toMatchObject({
      prFacts: [{ number: 7 }, { repo: 'o/own', number: 6, facts: null, summary: null }],
    });
    expect(response.body).not.toContain(String(FOREIGN.pr));
  });

  it('gives the same rows with the project named and left out', async () => {
    const { call } = await scoped();
    expect(valueOf(await call('status.get', { project: 'a' }))).toEqual(
      valueOf(await call('status.get', {})),
    );
  });

  it('limits the tasks to the named project while the sources cover every one of the token', async () => {
    const store = await seededStore();
    await approvedToken(store, { projects: ['a', 'b'] });
    const { call } = integrationApp(store);
    const answer = valueOf(await call('status.get', { project: 'b' })) as {
      tasks: { key: string }[];
      sources: { project: string }[];
    };
    expect(answer.tasks.map((task) => task.key)).toEqual([FOREIGN_KEY]);
    expect(new Set(answer.sources.map((source) => source.project))).toEqual(new Set(['a', 'b']));
  });

  it('reads the task of its own project when another project has the same key', async () => {
    const store = await seededStore();
    await scanTransaction(store, integrationConfig, (trx) =>
      trx
        .insertInto('task')
        .values({
          ...sampleRows.task,
          id: 9,
          project: 'b',
          key: DEV_KEY,
          tracker_id: '9',
          column: 'done',
        })
        .execute(),
    );
    await approvedToken(store);
    await approvedToken(store, { name: 'other', secret: 'other-secret', projects: ['b'] });
    const { call } = integrationApp(store);
    const other = { authorization: 'Bearer other-secret' };
    for (const id of ['task.get', 'task.history']) {
      expect(valueOf(await call(id, { task: DEV_KEY }))).toMatchObject({
        task: { project: 'a', column: 'dev' },
      });
      expect(valueOf(await call(id, { task: DEV_KEY }, other))).toMatchObject({
        task: { project: 'b', column: 'done' },
      });
    }
    expect(valueOf(await call('task.history', { task: DEV_KEY }, other))).toMatchObject({
      events: [],
    });
  });
});

const ABSENT_KEY = 'o/a-tracker#404';

describe('foreign equals absent', () => {
  it.each(['task.get', 'task.history'])('%s answers one not_found for every key', async (id) => {
    const { store, call } = await scoped();
    const before = await writeCounts(store);
    const responses: Response[] = [];
    // A foreign task, an absent one, short keys of a foreign and an unconfigured repository, and
    // a number no task of an in-scope repository has.
    for (const task of [
      FOREIGN_KEY,
      ABSENT_KEY,
      'b-tracker#1',
      'nowhere#1',
      'a-tracker#404',
      'o/shared#80808',
    ])
      responses.push(await call(id, { task }));
    expect(responses[0]?.statusCode).toBe(404);
    expect(responses[0]?.json()).toMatchObject({ code: 'not_found', hint: 'Check the target ID.' });
    expectSameAnswer(responses);
    expect(await writeCounts(store)).toEqual(before);
    // The keys are told apart for a token of the other project, so the case is not vacuous.
    await approvedToken(store, { name: 'other', secret: 'other-secret', projects: ['b'] });
    const other = { authorization: 'Bearer other-secret' };
    expect((await call(id, { task: 'b-tracker#1' }, other)).statusCode).toBe(200);
  });

  it('reads a short key against its own projects only', async () => {
    // Another project tracks a repository of the same short name: over both, the key is ambiguous.
    const [a, b] = integrationConfig.projects;
    const config = configSchema.parse({
      ...integrationConfig,
      projects: [
        a,
        { ...b, tracker: { type: 'github-issues', repo: 'elsewhere/a-tracker', milestone: 'M1' } },
      ],
    });
    const store = await seededStore();
    await approvedToken(store);
    const { call } = integrationApp(store, { config });
    expect(valueOf(await call('task.get', { task: 'a-tracker#1' }))).toMatchObject({
      task: { key: DEV_KEY, project: 'a' },
    });
    expectSameAnswer([
      await call('task.get', { task: 'elsewhere/a-tracker#1' }),
      await call('task.get', { task: 'a-tracker#404' }),
    ]);
  });

  it('status.get answers one not_found for a foreign and an unknown project', async () => {
    const { store, call } = await scoped();
    const before = await writeCounts(store);
    const responses = [
      await call('status.get', { project: 'b' }),
      await call('status.get', { project: 'nope' }),
      await call('task.get', { task: ABSENT_KEY }),
    ];
    expect(responses[0]?.statusCode).toBe(404);
    expectSameAnswer(responses);
    expect(await writeCounts(store)).toEqual(before);
  });
});

describe('config drift', () => {
  const only = (id: string) =>
    configSchema.parse({
      ...integrationConfig,
      projects: integrationConfig.projects.filter((project) => project.id === id),
    });

  it('ignores a listed project that left the config', async () => {
    const store = await seededStore();
    await approvedToken(store, { projects: ['a', 'b'] });
    await approvedToken(store, { name: 'narrow', secret: 'narrow-secret' });
    const { call } = integrationApp(store, { config: only('a') });
    for (const [id, input] of READS)
      expect(valueOf(await call(id, input))).toEqual(
        valueOf(await call(id, input, { authorization: 'Bearer narrow-secret' })),
      );
    expectSameAnswer([
      await call('task.get', { task: FOREIGN_KEY }),
      await call('task.get', { task: ABSENT_KEY }),
    ]);
  });

  it('answers like an unknown project when every listed project left the config', async () => {
    const store = await seededStore();
    await approvedToken(store);
    const { call } = integrationApp(store, { config: only('b') });
    const responses = [
      await call('status.get', {}),
      await call('status.get', { project: 'nope' }),
      await call('status.get', { project: 'b' }),
      await call('task.get', { task: DEV_KEY }),
      await call('task.history', { task: DEV_KEY }),
      await call('task.get', { task: ABSENT_KEY }),
    ];
    expect(responses[0]?.statusCode).toBe(404);
    expectSameAnswer(responses);
  });

  it('answers with no tasks for a project without any', async () => {
    const store = emptyStore();
    await enrollIntegration(store);
    await decideToken(store, 'watcher');
    const { call } = integrationApp(store);
    expect(valueOf(await call('status.get', {}))).toMatchObject({ tasks: [] });
  });
});
