import { assertFlowColumn } from '../domain/flows.ts';
import type { Row, RowUpdate } from '../store/schema.ts';
import type { taskChangeAt, Trx } from './board-utils.ts';

/** The fields of a column write; `last_change_at` takes the `taskChangeAt` expression. */
type ColumnWrite = Omit<RowUpdate<'task'>, 'id' | 'flow' | 'last_change_at'> & {
  last_change_at?: ReturnType<typeof taskChangeAt>;
};

/**
 * The only writer that sets a task's `column` or `shadow_column` to a column: it refuses a column
 * outside the task's flow before the update, so a refused write leaves the row unchanged. Returns
 * the updated row.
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
