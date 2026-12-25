import type { ActorId, ArchiveReason } from '@spur-board/contracts';
import type { Row } from '../store/schema.ts';
import { RECONCILED_KINDS } from '../domain/fromYou.ts';
import { emit, taskChangeAt, type Trx } from './board-utils.ts';
import { closeOpenBlock } from './blocks.ts';
import {
  closeTaskHoldCommentNotifications,
  closeTaskNoticeNotifications,
  closeTaskNotifications,
} from './doorbells.ts';
import { clearItem } from './feed.ts';
import { taskSubject } from './subject.ts';
import { closeTurns } from './turns.ts';

/**
 * Closes the open blocks of `task` with outcome `archived`, as an archive does; a reviews task
 * entering Done or read with its PR ended closes them the same way.
 */
export async function retireTaskBlocks(
  trx: Trx,
  task: Row<'task'>,
  ctx: { actor: ActorId; at: string },
): Promise<void> {
  const blocks = await trx
    .selectFrom('block')
    .selectAll()
    .where('task_id', '=', task.id)
    .where('state', '=', 'open')
    .orderBy('id')
    .execute();
  for (const block of blocks)
    await closeOpenBlock(trx, taskSubject(task), block, ctx, 'archived', null);
}

/**
 * Takes a task off the board in the caller's transaction: closes its open blocks with outcome
 * `archived` and its unclosed turns, clears its board-derived items, ends its hold comment rings
 * and their items, withdraws its column notices, cancels its unsent doorbells and journals `task_archived`. Callers set their own extra columns (manual flags, the Done slot).
 */
export async function archiveTask(
  trx: Trx,
  input: { task: Row<'task'>; reason: ArchiveReason; actor: ActorId; at: string },
): Promise<void> {
  const { task, reason, actor, at } = input;
  await retireTaskBlocks(trx, task, { actor, at });
  await closeTurns(trx, { taskId: task.id, reason: 'archived', at: new Date(at) });
  // A ledger item was cleared with its block above, without a dismissal; the other
  // state-derived items have a null block_id, and the next reconcile would clear them anyway.
  const items = await trx
    .selectFrom('operator_item')
    .select('id')
    .where('kind', 'in', RECONCILED_KINDS)
    .where('task_id', '=', task.id)
    .where('cleared_at', 'is', null)
    .orderBy('id')
    .execute();
  for (const item of items) await clearItem(trx, item.id, new Date(at), actor);
  // A watched hold closed on a comment keeps its ring and item; the archive ends them too.
  await closeTaskHoldCommentNotifications(trx, task.id, new Date(at), actor);
  // The visit of a column notice ends with the archive; a restore rings none again.
  await closeTaskNoticeNotifications(trx, task.id, new Date(at), actor);
  await cancelTaskRings(trx, task);
  await trx
    .updateTable('task')
    .set({ membership: 'archived', archive_reason: reason, last_change_at: taskChangeAt(at) })
    .where('id', '=', task.id)
    .execute();
  await emit(trx, 'task_archived', task.project, task.id, at, { reason }, actor);
}

/**
 * Ends what a reviews task's merged or closed PR leaves behind without taking the task off the
 * board: closes its open blocks (`retireTaskBlocks`), ends the ring series of its notifications,
 * an unread answer included, and cancels its unsent doorbells as an archive does. A second call
 * writes nothing.
 */
export async function retireEndedTask(
  trx: Trx,
  task: Row<'task'>,
  ctx: { actor: ActorId; at: string },
): Promise<void> {
  await retireTaskBlocks(trx, task, ctx);
  await closeTaskNotifications(trx, task.id, new Date(ctx.at));
  await cancelTaskRings(trx, task);
}

/** Cancels the unsent doorbells of `task`'s notifications and comments. */
async function cancelTaskRings(trx: Trx, task: Row<'task'>): Promise<void> {
  const comments = await trx
    .selectFrom('comment')
    .select('id')
    .where('task_id', '=', task.id)
    .execute();
  // A ring is cancelled even when uncertain: a repeated ring for an archived task or an ended PR
  // is not worth sending. A claimed ring is the sender's; it drops one that has not started
  // (`ringTask`).
  await trx
    .updateTable('outbox')
    .set({ state: 'dead', last_error: 'superseded' })
    .where('kind', '=', 'doorbell')
    .where('state', 'in', ['pending', 'post_failed'])
    .where((eb) =>
      eb.or([
        eb(
          'id',
          'in',
          eb
            .selectFrom('notification')
            .select('last_outbox_id')
            .where('task_id', '=', task.id)
            .where('last_outbox_id', 'is not', null),
        ),
        ...comments.map((comment) =>
          eb('dedupe_key', 'like', `doorbell:comment:${String(comment.id)}:%`),
        ),
      ]),
    )
    .execute();
}
