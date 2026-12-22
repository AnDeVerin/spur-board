import type { PrFacts } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { createQuery, type Store } from '../../src/index.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { sampleRows } from '../store/sample-rows.ts';
import {
  approvedToken,
  DEV_KEY,
  FOREIGN_SOURCE,
  HEAD,
  integrationApp,
  integrationConfig as config,
  seededStore,
  SHARED_PR,
  SHARED_SOURCE,
  valueOf,
} from '../support/integration.ts';

// The feedback list of o/shared#7 starts where the turns and submissions of every task linked to it
// got to. The token reads project `a`, whose dev task holds the pull request; task 3 is of `b`.

const FEEDBACK: NonNullable<PrFacts['feedback']> = [
  {
    kind: 'comment',
    id: 'IC_1',
    author: { login: 'commenter', type: 'user' },
    postedAt: '2026-11-04T07:12:00.000Z',
  },
];
const HANDED = [
  {
    repo: 'o/shared',
    number: 7,
    kind: 'comment',
    id: 'IC_0',
    postedAt: '2026-11-04T06:00:00.000Z',
  },
];

type Facts = Pick<PrFacts, 'number' | 'feedback' | 'feedbackComplete'>;
interface Status {
  tasks: { key: string; prs?: Facts[] | undefined }[];
}
interface Task {
  prFacts?: { facts: Facts | null }[] | undefined;
}

/** The stored facts, polled last by `source`. */
const poll = (store: Store, source: string, feedbackComplete = true) =>
  store.db
    .updateTable('pr_snapshot')
    .set({
      source,
      detail: JSON.stringify({ ...SHARED_PR, feedback: FEEDBACK, feedbackComplete }),
    })
    .where('repo', '=', 'o/shared')
    .where('number', '=', 7)
    .execute();

/** Links task `taskId` to the pull request, its repository in other letters. */
const link = (store: Store, taskId: number, patch: { banned?: 0 | 1 } = {}) =>
  scanTransaction(store, config, (trx) =>
    trx
      .insertInto('link')
      .values({
        ...sampleRows.link,
        id: 11,
        task_id: taskId,
        repo: 'O/Shared',
        number: 7,
        pr_state: 'conflict',
        ...patch,
      })
      .execute(),
  );

async function board() {
  const store = await seededStore();
  await approvedToken(store);
  await poll(store, SHARED_SOURCE);
  const { call, clock, registry } = integrationApp(store);
  const query = createQuery({ store, clock, config });
  /** Both fields as `status.get` and `task.get` give them; a field left out has no key. */
  const fields = (status: Status, task: Task) =>
    [
      status.tasks.find(({ key }) => key === DEV_KEY)?.prs?.[0],
      task.prFacts?.[0]?.facts ?? undefined,
    ].map((facts) => {
      expect(facts?.number).toBe(7);
      return Object.fromEntries(
        Object.entries(facts ?? {}).filter(([key]) => key.startsWith('feedback')),
      );
    });
  const taskInput = { task: DEV_KEY, includePrFacts: true };
  const integration = async () =>
    fields(
      valueOf(await call('status.get', { detail: true })) as Status,
      valueOf(await call('task.get', taskInput)) as Task,
    );
  const operator = async () =>
    fields(
      await query(registry['status.get'], { detail: true }, 'operator'),
      await query(registry['task.get'], taskInput, 'operator'),
    );
  return { store, integration, operator };
}

const both = (feedbackComplete = true) => {
  const fields = { feedback: FEEDBACK, feedbackComplete };
  return [fields, fields];
};
const NEITHER = [{}, {}];

describe('feedback of a pull request', () => {
  it('is kept while only tasks of its own project are linked', async () => {
    const { store, integration } = await board();
    expect(await integration()).toEqual(both());
    // Who polled last does not matter, nor does a second task of the project.
    await poll(store, FOREIGN_SOURCE, false);
    await link(store, 2);
    expect(await integration()).toEqual(both(false));
  });

  it.each<[string, (store: Store) => Promise<unknown>]>([
    ['a linked task', (store) => link(store, 3)],
    ['a banned link', (store) => link(store, 3, { banned: 1 })],
    [
      'an archived task',
      async (store) => {
        await link(store, 3);
        await store.db
          .updateTable('task')
          .set({ membership: 'archived', archive_reason: 'manual' })
          .where('id', '=', 3)
          .execute();
      },
    ],
  ])('is left out for %s of another project', async (_name, setup) => {
    const { store, integration, operator } = await board();
    await setup(store);
    expect(await integration()).toEqual(NEITHER);
    // A turn of the other task hands feedback over: the answer stays the same, whoever polls.
    await store.db
      .insertInto('turn')
      .values({
        ...sampleRows.turn,
        id: 9,
        task_id: 3,
        column: 'dev',
        epoch: 1,
        seq: 1,
        head_sha: HEAD,
        handed: JSON.stringify(HANDED),
      })
      .execute();
    for (const source of [SHARED_SOURCE, FOREIGN_SOURCE])
      for (const complete of [true, false]) {
        await poll(store, source, complete);
        expect(await integration()).toEqual(NEITHER);
        expect(await operator()).toEqual(both(complete));
      }
  });
});
