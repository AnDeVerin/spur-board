import type { ActorId, AddresseeRole } from '@spur-board/contracts';
import { emit, type Trx } from './board-utils.ts';
import { closeBlockNotification } from './doorbells.ts';

// A hold is an open block of type `hold`: the task waits for an answer from outside the Board.
// It silences the idle-turn signals of an open turn whose role is the hold's addressee. Not to be
// confused with `hold-blocks.ts`, the blocks of the cycle-limit and course-check items.

export interface OpenHold {
  block: string;
  reason: string;
  author: ActorId;
  addressee: AddresseeRole;
  since: string;
}

/** The open hold of each task, newest per task; `taskIds` limits the read. */
export async function readOpenHolds(
  db: Trx,
  taskIds?: readonly number[],
): Promise<Map<number, OpenHold>> {
  if (taskIds?.length === 0) return new Map();
  let query = db
    .selectFrom('block')
    .select(['id', 'task_id', 'reason', 'author', 'addressee_role', 'created_at'])
    .where('type', '=', 'hold')
    .where('state', '=', 'open')
    .where('task_id', 'is not', null);
  if (taskIds !== undefined) query = query.where('task_id', 'in', [...taskIds]);
  const rows = await query.orderBy('id').execute();
  const holds = new Map<number, OpenHold>();
  for (const row of rows) {
    if (row.task_id === null) continue;
    holds.set(row.task_id, {
      block: `B${String(row.id)}`,
      reason: row.reason,
      author: row.author,
      addressee: row.addressee_role,
      since: row.created_at,
    });
  }
  return holds;
}

/** The tasks whose open turn has the role an open hold of the task is addressed to. */
export async function silencedTasks(db: Trx): Promise<Set<number>> {
  const rows = await db
    .selectFrom('block')
    .innerJoin('turn', (join) =>
      join
        .onRef('turn.task_id', '=', 'block.task_id')
        .onRef('turn.role', '=', 'block.addressee_role'),
    )
    .select('turn.task_id')
    .where('block.type', '=', 'hold')
    .where('block.state', '=', 'open')
    .where('turn.closed_at', 'is', null)
    .execute();
  return new Set(rows.map((row) => row.task_id));
}

/** The task's open hold row, or undefined; the newest when a merge left two. */
export async function openHoldBlock(trx: Trx, taskId: number) {
  return trx
    .selectFrom('block')
    .selectAll()
    .where('task_id', '=', taskId)
    .where('type', '=', 'hold')
    .where('state', '=', 'open')
    .orderBy('id', 'desc')
    .executeTakeFirst();
}

/**
 * Closes the task's open holds when one of its turns closes: outcome `reason`, by `system`, with
 * no ring. A hold has no thread and no items, so this needs none of `closeOpenBlock`.
 */
export async function closeTaskHold(
  trx: Trx,
  input: { taskId: number; project: string; at: Date; turn: string; reason: string },
): Promise<void> {
  const { taskId, project, at, turn, reason } = input;
  const outcomeReason = `turn ${turn} closed: ${reason}`;
  const closed = await trx
    .updateTable('block')
    .set({
      state: 'unblocked',
      outcome: 'reason',
      outcome_reason: outcomeReason,
      unblocked_by: 'system',
      unblocked_at: at.toISOString(),
    })
    .where('task_id', '=', taskId)
    .where('type', '=', 'hold')
    .where('state', '=', 'open')
    .returning('id')
    .execute();
  for (const { id } of closed) {
    const payload = { block: `B${String(id)}`, outcome: 'reason' as const, reason: outcomeReason };
    await emit(trx, 'block_unblocked', project, taskId, at.toISOString(), payload);
    await closeBlockNotification(trx, id, at, 'system');
  }
}
