import {
  formatInstant,
  parseActorId,
  type ActorId,
  type AddresseeRole,
  type Config,
} from '@spur-board/contracts';
import { sql } from 'kysely';
import { HOLD_KEY, type ItemCandidate } from '../domain/fromYou.ts';
import type { Row } from '../store/schema.ts';
import { emit, type Trx } from './board-utils.ts';
import {
  closeBlockNotification,
  liveSession,
  notificationAddressedTo,
  selectNotificationRecipient,
  sessionLink,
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

/** Every open hold with its task, oldest first; `taskIds` limits the read. */
async function readOpenHoldRows(
  db: Trx,
  taskIds?: readonly number[],
): Promise<(OpenHold & { taskId: number })[]> {
  let query = db
    .selectFrom('block')
    .select(['id', 'task_id', 'reason', 'author', 'addressee_role', 'created_at'])
    .where('type', '=', 'hold')
    .where('state', '=', 'open')
    .where('task_id', 'is not', null);
  if (taskIds !== undefined) query = query.where('task_id', 'in', [...taskIds]);
  const rows = await query.orderBy('id').execute();
  return rows.flatMap((row) =>
    row.task_id === null
      ? []
      : [
          {
            taskId: row.task_id,
            block: `B${String(row.id)}`,
            reason: row.reason,
            author: row.author,
            addressee: row.addressee_role,
            since: row.created_at,
          },
        ],
  );
}

/** The open hold of each task, newest per task; `taskIds` limits the read. */
export async function readOpenHolds(
  db: Trx,
  taskIds?: readonly number[],
): Promise<Map<number, OpenHold>> {
  const holds = new Map<number, OpenHold>();
  for (const { taskId, ...hold } of await readOpenHoldRows(db, taskIds)) holds.set(taskId, hold);
  return holds;
}

/**
 * One operator reminder per open hold of an unarchived task, once the hold has been open for
 * `thresholds.holdReminderMs`; each of two open holds a merge leaves on one task has its own. Its
 * revision counts the whole periods since the hold opened, so a closed reminder comes back at the
 * next period mark; none when the period is 0.
 */
export async function holdReminderItems(
  trx: Trx,
  config: Config,
  now: number,
  taskById: ReadonlyMap<number, Row<'task'>>,
): Promise<ItemCandidate[]> {
  const period = config.thresholds.holdReminderMs;
  if (period === 0) return [];
  const candidates: ItemCandidate[] = [];
  for (const { taskId, ...hold } of await readOpenHoldRows(trx)) {
    const task = taskById.get(taskId);
    const periods = Math.floor((now - Date.parse(hold.since)) / period);
    if (task === undefined || !(periods >= 1)) continue;
    candidates.push({
      key: `${HOLD_KEY}${hold.block.slice(1)}`,
      kind: 'board_observation',
      taskId,
      summary: `${task.key}: on hold since ${formatInstant(hold.since, config.digest.tz)} by ${hold.author}: ${hold.reason.replace(/\s+/g, ' ').trim()}`,
      hashedSummary: hold.block,
      revision: String(periods),
      factAt: hold.since,
      source: null,
      priority: 4,
    });
  }
  return candidates;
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
 * The session an open turn is with: the agent session that took it (`takenRecipient`), or for an
 * untaken turn the live session a ring of it reaches. Undefined for a turn taken by a non-agent or
 * with no snapshot, and for an untaken turn with no live recipient. The stall scan of an unheld
 * turn and, through `takenRecipient`, the quiet-turn scan share it.
 */
export async function turnRecipient(
  trx: Trx,
  turn: Pick<Row<'turn'>, 'task_id' | 'role' | 'acked_by' | 'acked_at'>,
  config: Config,
): Promise<Row<'session_snapshot'> | undefined> {
  const taken = await takenRecipient(trx, turn);
  if (taken !== undefined) return taken.session;
  if (turn.acked_at !== null) return undefined;
  return selectNotificationRecipient(
    trx,
    { task_id: turn.task_id, role: turn.role, author_session: null },
    config,
  );
}

/**
 * The session a held turn is with: for an untaken turn the session its last delivered ring
 * reached while that one is live and still addressed by the role; for a worker turn whose taker is
 * no longer a linked worker, role routing; else `turnRecipient`. A
 * notification's `recipient_session` names the next ring's target, set before that ring is sent
 * (`reconcileDoorbells`), so the delivered `doorbell` outbox row is read instead. The hold
 * silencing, the stall scan of a held turn and the hold release notice share it.
 */
export async function heldTurnRecipient(
  trx: Trx,
  turn: Pick<Row<'turn'>, 'id' | 'task_id' | 'role' | 'acked_by' | 'acked_at'>,
  config: Config,
): Promise<Row<'session_snapshot'> | undefined> {
  if (turn.acked_at === null) {
    // The newest delivered ring of the turn's ring rows (`turnNotification`); a ring's outbox key
    // starts `doorbell:<notification>:` (`enqueueDoorbell`), a range of the unique key index.
    const notices = await trx
      .selectFrom('notification')
      .selectAll()
      .where('turn_id', '=', turn.id)
      .where('kind', '=', 'turn')
      .execute();
    const delivered =
      notices.length === 0
        ? undefined
        : await trx
            .selectFrom('outbox')
            .select([
              sql`json_extract(payload, '$.notificationId')`.as('notification'),
              sql`json_extract(payload, '$.session')`.as('session'),
            ])
            .where('kind', '=', 'doorbell')
            .where('state', '=', 'done')
            .where((eb) =>
              eb.or(
                notices.map(({ id }) =>
                  eb.and([
                    eb('dedupe_key', '>=', `doorbell:${String(id)}:`),
                    eb('dedupe_key', '<', `doorbell:${String(id)};`),
                  ]),
                ),
              ),
            )
            .orderBy('id', 'desc')
            .executeTakeFirst();
    const ring = notices.find((notice) => notice.id === delivered?.notification);
    const rung =
      typeof delivered?.session === 'string'
        ? await liveSession(trx, delivered.session)
        : undefined;
    // Addressed as if it were still the ring target: a worker stays a linked worker, an
    // orchestrator in the column's project or linked.
    if (
      ring !== undefined &&
      rung !== undefined &&
      (await notificationAddressedTo(
        trx,
        { ...ring, recipient_session: rung.id },
        `agent:${rung.spur_project}/${rung.id}`,
        config,
      ))
    )
      return rung;
  } else if (turn.role === 'worker') {
    // A worker taker counts while it is still a linked worker; once unlinked, role routing,
    // which never picks an unlinked worker.
    const taken = await takenRecipient(trx, turn);
    if (
      taken !== undefined &&
      (await sessionLink(trx, turn.task_id, 'worker', taken.sessionId)) === undefined
    )
      return selectNotificationRecipient(
        trx,
        { task_id: turn.task_id, role: turn.role, author_session: null },
        config,
      );
  }
  return turnRecipient(trx, turn, config);
}

export interface SilencedTurns {
  /** Tasks whose one open turn has the role an open hold of the task is addressed to. */
  tasks: Set<number>;
  /** `taskId:sessionId` of each of those turns' recipient (`heldTurnRecipient`), taken or not. */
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
    const recipient = await heldTurnRecipient(db, row, config);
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
 * no ring. A hold has no thread and no ledger items, so this needs none of `closeOpenBlock`; its
 * `hold:` reminder clears at the next reconcile.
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
