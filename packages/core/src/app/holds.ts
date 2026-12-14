import { parseActorId, type ActorId, type AddresseeRole, type Config } from '@spur-board/contracts';
import type { Row } from '../store/schema.ts';
import { emit, type Trx } from './board-utils.ts';
import {
  closeBlockNotification,
  liveSession,
  notificationAddressedTo,
  selectNotificationRecipient,
} from './doorbells.ts';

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

/**
 * The agent session that took a turn: its id and its snapshot, undefined when it has none.
 * Undefined for an untaken turn or one taken by a non-agent. `turnRecipient` and the quiet-turn
 * scan share it.
 */
export async function takenRecipient(
  trx: Trx,
  turn: Pick<Row<'turn'>, 'acked_by'>,
): Promise<{ sessionId: string; session: Row<'session_snapshot'> | undefined } | undefined> {
  const holder = turn.acked_by === null ? null : parseActorId(turn.acked_by);
  if (holder?.actor !== 'agent') return undefined;
  const sessionId = holder.actorRef.session;
  const session = await trx
    .selectFrom('session_snapshot')
    .selectAll()
    .where('id', '=', sessionId)
    .executeTakeFirst();
  return { sessionId, session };
}

/**
 * The session an open turn is with: the agent session that took it (`takenRecipient`); for an
 * untaken turn the session its last ring reached while that one is live and still addressed by
 * the role, else the live session a ring of it reaches now. Undefined for a turn taken by a
 * non-agent or with no snapshot, and for an untaken turn with no live recipient. The stall scan,
 * the hold silencing, the hold release notice and, through `takenRecipient`, the quiet-turn scan
 * share it.
 */
export async function turnRecipient(
  trx: Trx,
  turn: Pick<Row<'turn'>, 'id' | 'task_id' | 'role' | 'acked_by' | 'acked_at'>,
  config: Config,
): Promise<Row<'session_snapshot'> | undefined> {
  const taken = await takenRecipient(trx, turn);
  if (taken !== undefined) return taken.session;
  if (turn.acked_at !== null) return undefined;
  // The newest ring row of the turn (`turnNotification`, which imports this module).
  const notice = await trx
    .selectFrom('notification')
    .selectAll()
    .where('turn_id', '=', turn.id)
    .where('kind', '=', 'turn')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  const rung =
    notice?.recipient_session == null
      ? undefined
      : await liveSession(trx, notice.recipient_session);
  if (
    notice !== undefined &&
    rung !== undefined &&
    (await notificationAddressedTo(trx, notice, `agent:${rung.spur_project}/${rung.id}`, config))
  )
    return rung;
  return selectNotificationRecipient(
    trx,
    { task_id: turn.task_id, role: turn.role, author_session: null },
    config,
  );
}

export interface SilencedTurns {
  /** Tasks whose one open turn has the role an open hold of the task is addressed to. */
  tasks: Set<number>;
  /** `taskId:sessionId` of each of those turns' recipient (`turnRecipient`), taken or not. */
  executors: Set<string>;
}

/** The open turns an open hold of their task silences, and the sessions those turns are with. */
export async function silencedTurns(db: Trx, config: Config): Promise<SilencedTurns> {
  const rows = await db
    .selectFrom('block')
    .innerJoin('turn', (join) =>
      join
        .onRef('turn.task_id', '=', 'block.task_id')
        .onRef('turn.role', '=', 'block.addressee_role'),
    )
    .select(['turn.id', 'turn.task_id', 'turn.role', 'turn.acked_by', 'turn.acked_at'])
    .where('block.type', '=', 'hold')
    .where('block.state', '=', 'open')
    .where('turn.closed_at', 'is', null)
    .execute();
  const executors = new Set<string>();
  for (const row of rows) {
    const recipient = await turnRecipient(db, row, config);
    if (recipient !== undefined) executors.add(`${String(row.task_id)}:${recipient.id}`);
  }
  return { tasks: new Set(rows.map((row) => row.task_id)), executors };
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
