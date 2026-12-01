import {
  prSourceId,
  trackerSourceId,
  type ColumnId,
  type Config,
  type DispatcherMode,
} from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import {
  confirmsPendingSubmit,
  dispatchDoneTickets,
  dispatchPendingSubmits,
  handlesFeedback,
  outOfDone,
  readInput,
} from '../../src/app/dispatch.ts';
import type { Trx } from '../../src/app/board-utils.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { writeTaskColumn } from '../../src/app/task-column.ts';
import type { Store } from '../../src/index.ts';
import { testConfig } from '../support/config.ts';
import { openTempStore } from '../support/store.ts';
import { sampleRows } from '../store/sample-rows.ts';

const project = testConfig.projects[0];
if (project === undefined) throw new Error('missing project');

/** A store with a dev task (id 1, in Dev) and a reviews task (id 2, in Done), neither linked. */
async function seeded(): Promise<Store> {
  const { store } = openTempStore('task-flow-');
  await store.transaction(async (trx) => {
    await trx
      .insertInto('task')
      .values([
        {
          ...sampleRows.task,
          id: 1,
          key: 'o/r#1',
          tracker_id: '1',
          membership: 'active',
          archive_reason: null,
          column: 'dev',
          shadow_column: null,
          reopened_at: null,
          flow: 'dev',
        },
        {
          ...sampleRows.task,
          id: 2,
          key: 'o/r#2',
          tracker_id: '2',
          membership: 'active',
          archive_reason: null,
          column: 'done',
          shadow_column: null,
          reopened_at: null,
          flow: 'reviews',
        },
      ])
      .execute();
  });
  return store;
}

const taskRow = (store: Store, id: number) =>
  store.db.selectFrom('task').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

describe('writeTaskColumn', () => {
  it.each([
    ['column', { column: 'dev' }],
    ['shadow_column', { shadow_column: 'dev' }],
  ] as const)('refuses a %s outside the task flow and leaves the row', async (_field, set) => {
    const store = await seeded();
    const before = await taskRow(store, 2);
    // Read the row inside the transaction: a rejected transaction rolls back, which would hide an
    // update made before the refusal.
    const after = await store.transaction(async (trx) => {
      await expect(writeTaskColumn(trx, before, set)).rejects.toThrow(/not in the reviews flow/);
      return trx.selectFrom('task').selectAll().where('id', '=', 2).executeTakeFirstOrThrow();
    });
    expect(after).toEqual(before);
  });

  it('writes a column of the task flow', async () => {
    const store = await seeded();
    const reviews = await taskRow(store, 2);
    await expect(
      store.transaction((trx) =>
        writeTaskColumn(trx, reviews, { column: 'done', shadow_column: null }),
      ),
    ).resolves.toMatchObject({ id: 2, column: 'done', shadow_column: null, flow: 'reviews' });
    const dev = await taskRow(store, 1);
    const written = await store.transaction((trx) =>
      writeTaskColumn(trx, dev, { column: 'review' }),
    );
    expect(written).toEqual({ ...dev, column: 'review' });
  });

  // Task 1 sits first in Dev; the test adds task 3 first in Review and task 4 second in Dev.
  it.each([
    ['into a column that holds a task', 1, { column: 'review' }, 1, 2],
    ['into an empty column', 4, { column: 'todo' }, 2, 1],
    ['without a column change', 4, { shadow_column: 'review' }, 2, 2],
  ] as const)(
    'returns the position before the trigger renumbers it, moving %s',
    async (_case, id, set, returned, stored) => {
      const store = await seeded();
      await store.transaction((trx) =>
        trx
          .insertInto('task')
          .values(
            (
              [
                [3, 'review'],
                [4, 'dev'],
              ] as const
            ).map(([taskId, column]) => ({
              ...sampleRows.task,
              id: taskId,
              key: `o/r#${String(taskId)}`,
              tracker_id: String(taskId),
              membership: 'active' as const,
              archive_reason: null,
              column,
              shadow_column: null,
              reopened_at: null,
              flow: 'dev' as const,
            })),
          )
          .execute(),
      );
      const task = await taskRow(store, id);
      const written = await store.transaction((trx) => writeTaskColumn(trx, task, set));
      expect(written.position).toBe(returned);
      expect((await taskRow(store, id)).position).toBe(stored);
    },
  );

  it('does not take a position', async () => {
    const store = await seeded();
    const dev = await taskRow(store, 1);
    await store.transaction((trx) =>
      // @ts-expect-error -- the migration 0029 triggers own position
      writeTaskColumn(trx, dev, { column: 'review', position: 5 }),
    );
    expect((await taskRow(store, 1)).position).toBe(1);
  });
});

describe('readInput', () => {
  it('puts the task flow into the gate facts', async () => {
    const store = await seeded();
    const at = new Date('2026-11-04T08:00:00.000Z');
    const flows = await store.transaction(async (trx) => {
      const read = async (id: number) => {
        const task = await trx
          .selectFrom('task')
          .selectAll()
          .where('id', '=', id)
          .executeTakeFirstOrThrow();
        const input = await readInput(trx, task, project, 'on', () => false, testConfig, {
          at,
          complete: new Map(),
        });
        return input?.input.facts.flow;
      };
      return [await read(1), await read(2)];
    });
    expect(flows).toEqual(['dev', 'reviews']);
  });
});

describe('project-wide selections', () => {
  // `agent-review` is a reviews column the store row does not type yet.
  const agentReview = 'agent-review' as ColumnId;
  const reviews = (mode: DispatcherMode) => ({
    mode,
    teams: [],
    waitAfterMs: 900_000,
    cancelAfterMs: 300_000,
    roundOnNewHeadAfterApprove: true,
    verdictLevel: 'auto' as const,
  });
  const modes = (dev: DispatcherMode, reviewsMode: DispatcherMode) => ({
    ...project,
    dispatcher: { ...project.dispatcher, mode: dev },
    flows: { reviews: reviews(reviewsMode) },
  });
  const pairs = [
    ['dev on / reviews shadow', 'on', 'shadow'],
    ['dev shadow / reviews on', 'shadow', 'on'],
  ] as const;
  const flowIn = (mode: DispatcherMode, dev: DispatcherMode) =>
    dev === mode ? ('dev' as const) : ('reviews' as const);

  it.each(pairs)('decides each row by its own flow mode: %s', (_pair, devMode, reviewsMode) => {
    const modal = modes(devMode, reviewsMode);
    const shadowFlow = flowIn('shadow', devMode);
    const onFlow = flowIn('on', devMode);
    const row = { column: 'dev' as const, shadow_column: 'done' as const, turned: 1 };
    expect(outOfDone(modal, { ...row, flow: shadowFlow })).toBe(false);
    expect(outOfDone(modal, { ...row, flow: onFlow })).toBe(true);
    expect(confirmsPendingSubmit(modal, { flow: shadowFlow })).toBe(false);
    expect(confirmsPendingSubmit(modal, { flow: onFlow })).toBe(true);
    expect(handlesFeedback(modal, { ...row, flow: shadowFlow })).toBe(true);
    expect(handlesFeedback(modal, { ...row, flow: onFlow })).toBe(false);
  });

  it.each(pairs)(
    'moves only the dev task with a done ticket, by the dev mode: %s',
    async (_pair, devMode, reviewsMode) => {
      const { store } = openTempStore('task-selections-');
      const modal = modes(devMode, reviewsMode);
      const config: Config = { ...testConfig, projects: [modal] };
      const created = '2026-11-04T07:00:00.000Z';
      const at = new Date('2026-11-04T08:00:00.000Z');
      const since = '2026-11-04T07:30:00.000Z';
      const tasks = (trx: Trx) => trx.selectFrom('task').selectAll().orderBy('id').execute();
      // The reviews task's rows: events, turns, blocks and doorbells; and every outbox row.
      const counts = async (trx: Trx) => ({
        events: await trx.selectFrom('event').selectAll().where('task_id', '=', 2).execute(),
        turns: await trx.selectFrom('turn').selectAll().where('task_id', '=', 2).execute(),
        blocks: await trx.selectFrom('block').selectAll().where('task_id', '=', 2).execute(),
        notifications: await trx
          .selectFrom('notification')
          .selectAll()
          .where('task_id', '=', 2)
          .execute(),
        outbox: await trx.selectFrom('outbox').selectAll().execute(),
      });
      const { before, after, beforeCounts, afterCounts, devEvents } = await scanTransaction(
        store,
        config,
        async (trx) => {
          const base = {
            ...sampleRows.task,
            membership: 'active' as const,
            archive_reason: null,
            reopened_at: null,
            created_at: created,
            last_change_at: created,
            terminal_at: null,
            archive_slot_at: null,
            left_moves: 0,
            merged_past_gate: 0 as const,
          };
          await trx
            .insertInto('task')
            .values([
              {
                ...base,
                id: 1,
                key: 'o/r#1',
                tracker_id: '1',
                column: 'dev',
                shadow_column: devMode === 'shadow' ? 'dev' : null,
                flow: 'dev',
              },
              {
                ...base,
                id: 2,
                key: 'o/r#12',
                tracker_kind: 'pr' as never,
                tracker_id: 'o/r#12',
                column: agentReview,
                shadow_column: reviewsMode === 'shadow' ? agentReview : null,
                flow: 'reviews',
              },
            ])
            .execute();
          await trx
            .insertInto('ticket_snapshot')
            .values({ ...sampleRows.ticket_snapshot, task_id: 1, status: 'closed' })
            .execute();
          await trx
            .insertInto('submission')
            .values({
              ...sampleRows.submission,
              task_id: 2,
              column: agentReview,
              epoch: 2,
              submitted_at: created,
              pending_until: created,
              pr_repo: null,
              pr_number: null,
            })
            .execute();
          const beforeTasks = await tasks(trx);
          const beforeCounted = await counts(trx);
          const complete = new Map(
            [prSourceId(modal.id, 'o/r'), trackerSourceId(modal), 'spur'].map((source) => [
              source,
              since,
            ]),
          );
          const ctx = { config, at, complete };
          await dispatchDoneTickets(trx, 'spur', ctx);
          await dispatchPendingSubmits(trx, ctx);
          return {
            before: beforeTasks,
            after: await tasks(trx),
            beforeCounts: beforeCounted,
            afterCounts: await counts(trx),
            devEvents: (
              await trx.selectFrom('event').select('kind').where('task_id', '=', 1).execute()
            ).map((event) => event.kind),
          };
        },
        { now: () => at.getTime() },
      );
      // The reviews task: no event, turn, block, doorbell, move or shadow move.
      expect(after[1]).toEqual(before[1]);
      expect(afterCounts).toEqual(beforeCounts);
      // The dev task: a real move with dev `on`, a shadow move with dev `shadow`.
      expect(after[0]).toMatchObject(
        devMode === 'on'
          ? { column: 'done', shadow_column: null }
          : { column: 'dev', shadow_column: 'done' },
      );
      expect(devEvents).toContain(devMode === 'on' ? 'task_moved' : 'task_shadow_moved');
    },
  );
});
