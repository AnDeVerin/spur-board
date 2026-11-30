import { assertFlowColumn } from '../domain/flows.ts';
import type { Row, RowUpdate } from '../store/schema.ts';
import type { taskChangeAt, Trx } from './board-utils.ts';

/**
 * The fields of a column write; `last_change_at` takes the `taskChangeAt` expression. `position`
 * is left out: the migration 0029 triggers own it.
 */
type ColumnWrite = Omit<RowUpdate<'task'>, 'id' | 'flow' | 'position' | 'last_change_at'> & {
  last_change_at?: ReturnType<typeof taskChangeAt>;
};

/**
 * The only path that UPDATEs a task's `column`, or sets its `shadow_column` to a column; the
 * mode-change reset of `shadow_column` to null in `dispatch.ts` skips it, since a null needs no
 * flow check. It refuses a column outside the task's flow before the update, so a refused write
 * leaves the row unchanged.
 *
 * A task's first column on insert does not pass through here: `membership.ts` and `observe.ts`
 * insert with `column: 'todo'`, valid today only because the DB default flow is `dev`. A future
 * flow that creates tasks must check its initial column itself.
 *
 * Returns the row as of the update, before the AFTER UPDATE trigger `task_position_update`
 * (migration 0029) renumbers `position`: after a column move the returned `position` is the
 * task's position in its old column. Re-select the row when the new position is needed.
 */
export async function writeTaskColumn(
  trx: Trx,
  task: Pick<Row<'task'>, 'id' | 'flow'>,
  set: ColumnWrite,
): Promise<Row<'task'>> {
  if (set.column !== undefined) assertFlowColumn(task.flow, set.column);
  if (set.shadow_column !== undefined && set.shadow_column !== null)
    assertFlowColumn(task.flow, set.shadow_column);
  return trx
    .updateTable('task')
    .set(set)
    .where('id', '=', task.id)
    .returningAll()
    .executeTakeFirstOrThrow();
}
