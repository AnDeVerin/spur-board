import { describe, expect, it } from 'vitest';
import { readInput } from '../../src/app/dispatch.ts';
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
