import {
  parseActorId,
  turnHandedSchema,
  type ActorId,
  type Config,
  type PrEntityRef,
  type RoundStarter,
} from '@spur-board/contracts';
import { sql } from 'kysely';
import { z } from 'zod';
import { parseAddressee } from '../domain/blocks/blocks.ts';
import { turnExecutor } from '../domain/dispatch.ts';
import { parseJson, toJson } from '../store/json.ts';
import type { Row } from '../store/schema.ts';
import { isOperator, taskColumnOrchestrator } from './authorize.ts';
import { emit, parsePr, taskPr, taskUrl, type Trx } from './board-utils.ts';
import { CommandError } from './commands.ts';
import {
  acknowledgeNotification,
  closeTurnNotification,
  linkedSession,
  notificationAddressedTo,
  registerTurnNotification,
  withdrawStaleNotices,
} from './doorbells.ts';
import { clearItem, raiseItem } from './feed.ts';
import { closeTaskHold } from './holds.ts';
import { endTaskTurnWaits, endTurnWait } from './turn-waits.ts';

// A turn hands a task's column visit `(column, column_epoch)` to the column's executor. Every
// function takes `at` from the caller, so it is safe inside a scan transaction.

type Turn = Row<'turn'>;
type Handed = z.output<typeof turnHandedSchema>;
type CloseReason = NonNullable<Turn['closed_reason']>;

const handedSchema = z.array(turnHandedSchema);

export { turnExecutor };

const turnItemKey = (turnId: number) => `turn:${String(turnId)}`;
const turnRef = (turnId: number) => `T${String(turnId)}`;
export const taskProject = async (trx: Trx, id: number) =>
  (await trx.selectFrom('task').select('project').where('id', '=', id).executeTakeFirstOrThrow())
    .project;

/** A turn is open while its executor has taken it and it is not closed. */
export function isTurnOpen(turn: Pick<Turn, 'acked_at' | 'closed_at'>): boolean {
  return turn.acked_at !== null && turn.closed_at === null;
}

/** The feedback a stored turn handed over. */
export function turnHanded(turn: Pick<Turn, 'handed'>): Handed[] {
  return parseJson(handedSchema, turn.handed);
}

/** The newest notification of a turn; an operator turn has one only without Slack. */
export async function turnNotification(trx: Trx, turnId: number) {
  return trx
    .selectFrom('notification')
    .selectAll()
    .where('turn_id', '=', turnId)
    .where('kind', '=', 'turn')
    .orderBy('id', 'desc')
    .executeTakeFirst();
}

/**
 * Opens a turn for the executor of the task's current column. The unclosed turn of the same
 * visit is returned unchanged; an unclosed turn of an earlier visit is closed as moved first.
 * An agent executor gets a ringing notification, the operator one `turn` item and, without
 * Slack, a ring to its Spur session.
 */
export async function openTurn(
  trx: Trx,
  input: {
    task: Row<'task'>;
    reason: string;
    handed: readonly Handed[];
    at: Date;
    config: Config;
    /** The actor whose operation opens the turn; absent for tick and observation. */
    opener?: ActorId | undefined;
    /** What started the review round; absent for a turn that is none. */
    startedBy?: RoundStarter;
  },
): Promise<Turn> {
  const { task, reason, handed, at, config, opener, startedBy } = input;
  const unclosed = await trx
    .selectFrom('turn')
    .selectAll()
    .where('task_id', '=', task.id)
    .where('closed_at', 'is', null)
    .executeTakeFirst();
  if (unclosed?.column === task.column && unclosed.epoch === task.column_epoch) return unclosed;
  if (unclosed !== undefined) await closeTurns(trx, { taskId: task.id, reason: 'moved', at });
  const orchestrator = taskColumnOrchestrator(config, task, task.column);
  const hasLiveWorker =
    orchestrator === 'none' && (await linkedSession(trx, task.id, 'worker')) !== undefined;
  const role = turnExecutor(task.column, orchestrator, hasLiveWorker);
  const pr = await taskPr(trx, task.id);
  const snapshot =
    pr === null
      ? undefined
      : await trx
          .selectFrom('pr_snapshot')
          .select('head_sha')
          .where(sql<boolean>`lower(repo) = ${pr.repo.toLowerCase()}`)
          .where('number', '=', pr.number)
          .executeTakeFirst();
  const last = await trx
    .selectFrom('turn')
    .select((eb) => eb.fn.max('seq').as('seq'))
    .where('task_id', '=', task.id)
    .where('column', '=', task.column)
    .where('epoch', '=', task.column_epoch)
    .executeTakeFirst();
  const turn = await trx
    .insertInto('turn')
    .values({
      task_id: task.id,
      column: task.column,
      epoch: task.column_epoch,
      seq: (last?.seq ?? 0) + 1,
      role,
      reason,
      handed: toJson(handedSchema, [...handed]),
      acked_by: null,
      acked_at: null,
      closed_at: null,
      closed_reason: null,
      created_at: at.toISOString(),
      head_sha: snapshot?.head_sha.toLowerCase() ?? null,
      started_by: startedBy ?? null,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await emit(trx, 'turn_opened', task.project, task.id, turn.created_at, {
    turn: turnRef(turn.id),
    column: turn.column,
    addressee: turn.role,
    reason: turn.reason,
    ...(startedBy === undefined ? {} : { startedBy }),
  });
  if (role === 'operator') {
    await raiseItem(trx, {
      itemKey: turnItemKey(turn.id),
      kind: 'turn',
      text: `turn T${String(turn.id)} on ${task.key}: ${reason}`,
      url: taskUrl(task, config),
      taskId: task.id,
      blockId: null,
      at,
    });
  }
  await registerTurnNotification(trx, turn, at, { config, opener });
  return turn;
}

/**
 * Takes a turn for `actor`. False for a missing, closed or taken worker turn. An untaken turn
 * needs its unread notification addressed to the actor; a taken orchestrator turn may be taken
 * over by whoever its notification is now addressed to. An operator on the task's project may
 * take any open orchestrator turn, taken or not, and any turn addressed to the operator, taken or
 * not, as a takeover of its ring; anyone else gets false for an operator turn. Others get
 * `forbidden`.
 * Every take starts a new ownership episode: an unsent reminder of an earlier one is acked, so
 * `ringStillCurrent` drops its ring, and an active wait ends `closed`.
 */
export async function takeTurn(
  trx: Trx,
  input: { turnId: number; actor: ActorId; at: Date; config: Config },
): Promise<boolean> {
  const { turnId, actor, at, config } = input;
  const turn = await trx.selectFrom('turn').selectAll().where('id', '=', turnId).executeTakeFirst();
  if (turn === undefined || turn.closed_at !== null) return false;
  const project = await taskProject(trx, turn.task_id);
  const orchestrated = parseAddressee(turn.role).kind === 'orchestrator';
  const takeover = orchestrated && isOperator(actor, config, project);
  if (turn.role === 'operator') {
    if (!isOperator(actor, config, project)) return false;
    // Without Slack the operator turn rang a Spur session: any operator's take reads it.
    await acknowledgeNotification(trx, { ...input, takeover: true });
  } else if (turn.acked_at === null) {
    if (!(await acknowledgeNotification(trx, { ...input, takeover }))) return false;
  } else if (!orchestrated) {
    return false;
  } else if (!takeover) {
    const notice = await turnNotification(trx, turnId);
    if (notice === undefined || !(await notificationAddressedTo(trx, notice, actor, config))) {
      throw new CommandError('forbidden', 'Only the addressed task role can take this turn.');
    }
  }
  await endTurnWait(trx, { turn, project, outcome: 'closed', at, actor });
  await trx
    .updateTable('turn')
    .set({ acked_by: actor, acked_at: at.toISOString() })
    .where('id', '=', turnId)
    .execute();
  await trx
    .updateTable('notification')
    .set({ acked_at: at.toISOString() })
    .where('turn_id', '=', turnId)
    .where('kind', '=', 'turn_reminder')
    .where('acked_at', 'is', null)
    .where('exhausted_at', 'is', null)
    .execute();
  await emit(
    trx,
    'turn_taken',
    project,
    turn.task_id,
    at.toISOString(),
    { turn: turnRef(turnId), taker: actor },
    actor,
  );
  return true;
}

/**
 * Closes every unclosed turn of a task: its wait ends (`submitted` for a submit, else `closed`),
 * its rings stop and its items end as "condition ended".
 * The task's open hold ends with it (`closeTaskHold`), and so does a column notice of a visit that
 * is over (`withdrawStaleNotices`).
 * A ring already queued is dropped by the sender (`ringStillCurrent`). `turn_closed` names
 * `actor` when given, else `system`.
 */
export async function closeTurns(
  trx: Trx,
  input: { taskId: number; reason: CloseReason; at: Date; actor?: ActorId | undefined },
): Promise<void> {
  const { taskId, reason, at, actor } = input;
  const outcome = reason === 'submitted' ? 'submitted' : 'closed';
  await endTaskTurnWaits(trx, { taskId, outcome, at, actor });
  const closed = await trx
    .updateTable('turn')
    .set({ closed_at: at.toISOString(), closed_reason: reason })
    .where('task_id', '=', taskId)
    .where('closed_at', 'is', null)
    .returning('id')
    .execute();
  // Every column write closes turns right after it, so a column notice whose visit ended goes too.
  await withdrawStaleNotices(trx, taskId, at);
  if (closed.length === 0) return;
  const project = await taskProject(trx, taskId);
  for (const { id } of closed) {
    const closedPayload = { turn: turnRef(id), outcome: reason };
    await emit(trx, 'turn_closed', project, taskId, at.toISOString(), closedPayload, actor);
    await closeTurnNotification(trx, id, at);
    const item = await trx
      .selectFrom('operator_item')
      .select('id')
      .where('item_key', '=', turnItemKey(id))
      .where('cleared_at', 'is', null)
      .executeTakeFirst();
    if (item !== undefined) await clearItem(trx, item.id, at);
  }
  const [first] = closed;
  if (first !== undefined)
    await closeTaskHold(trx, { taskId, project, at, turn: turnRef(first.id), reason });
}

/** Reroutes a worker turn whose holder or unread recipient was demoted from worker. */
export async function rerouteDemotedWorkerTurn(
  trx: Trx,
  input: { taskId: number; sessionId: string; at: Date; config: Config },
): Promise<boolean> {
  const { taskId, sessionId, at, config } = input;
  const turn = await trx
    .selectFrom('turn')
    .selectAll()
    .where('task_id', '=', taskId)
    .where('role', '=', 'worker')
    .where('closed_at', 'is', null)
    .executeTakeFirst();
  if (turn === undefined) return false;
  if (turn.acked_by !== null) {
    const holder = parseActorId(turn.acked_by);
    if (holder?.actor !== 'agent' || holder.actorRef.session !== sessionId) return false;
  } else {
    const notice = await turnNotification(trx, turn.id);
    if (notice !== undefined && notice.recipient_session !== null) {
      if (notice.recipient_session !== sessionId) return false;
    } else if ((await linkedSession(trx, taskId, 'worker')) !== undefined) {
      // An unrung turn can already be taken by the remaining worker.
      return false;
    }
  }
  const task = await trx
    .selectFrom('task')
    .selectAll()
    .where('id', '=', taskId)
    .executeTakeFirstOrThrow();
  await closeTurns(trx, { taskId, reason: 'rerouted', at });
  const handed = await carriedFeedback(trx, turn);
  await openTurn(trx, { task, reason: turn.reason, handed, at, config });
  return true;
}

/** Close reasons of a turn whose untaken feedback goes back to a later turn. */
const recalled = new Set<Turn['closed_reason']>(['corrected', 'rerouted']);

/** Whether `left` is newer than `right` by `postedAt` instant, then by id. Compared, not subtracted. */
export function isNewer(
  left: Pick<Handed, 'postedAt' | 'id'>,
  right: Pick<Handed, 'postedAt' | 'id'>,
): boolean {
  const a = Date.parse(left.postedAt);
  const b = Date.parse(right.postedAt);
  return a !== b ? a > b : left.id > right.id;
}

/**
 * Per requested PR, the newest feedback a turn of its linked tasks handed over, acked or not,
 * closed or not. A PR with none gets no entry. `handled` leaves out a turn a correction or a
 * reroute closed before anyone took it: no executor received its feedback, so after a correction
 * it counts as unhandled again and the next Dev turn hands it over, and a reroute's replacement
 * turn handed it over too. `polled` counts every turn, so the poll cursor never moves back.
 */
export async function turnFeedbackCursors(
  db: Trx,
  prs: readonly PrEntityRef[],
  count: 'handled' | 'polled',
): Promise<{ ref: PrEntityRef; id: string; postedAt: string }[]> {
  if (prs.length === 0) return [];
  const rows = await prTurns(db, prs);
  const cursors = [];
  for (const ref of prs) {
    let best: Handed | undefined;
    for (const row of rows) {
      if (count === 'handled' && isRecalled(row)) continue;
      for (const entry of handedOn(row, ref)) {
        if (best === undefined || isNewer(entry, best)) best = entry;
      }
    }
    if (best !== undefined) cursors.push({ ref, id: best.id, postedAt: best.postedAt });
  }
  return cursors;
}

/**
 * The feedback on `ref` that the turns `turnFeedbackCursors` leaves out of `handled` handed over,
 * oldest first and once each, as the copy with the newest edit. A later poll may have dropped
 * these entries from the PR snapshot, and the poll cursor, which still counts those turns, never
 * pages back to them.
 */
export async function recalledFeedback(db: Trx, ref: PrEntityRef): Promise<Handed[]> {
  const entries: Handed[] = [];
  for (const row of await prTurns(db, [ref])) {
    if (!isRecalled(row)) continue;
    for (const entry of handedOn(row, ref)) {
      const index = entries.findIndex((old) => sameHanded(old, entry));
      if (index === -1) entries.push(entry);
      else if (isNewerEdit(entry, entries[index] as Handed)) entries[index] = entry;
    }
  }
  return (await withoutStatusComments(db, entries)).sort((left, right) =>
    isNewer(left, right) ? 1 : -1,
  );
}

/** The feedback `turn` handed over, for the turn a reroute opens in its place. */
export async function carriedFeedback(db: Trx, turn: Pick<Turn, 'handed'>): Promise<Handed[]> {
  return withoutStatusComments(db, turnHanded(turn));
}

/**
 * `entries` without those their PR's snapshot flags as a reviewer service's status comment
 * (`statusComment`): a turn may have handed one over before the flag existed. Every path that
 * hands earlier handed feedback over again reads it through here (`recalledFeedback`,
 * `carriedFeedback`). An entry whose snapshot is missing or unreadable stays.
 */
async function withoutStatusComments(db: Trx, entries: readonly Handed[]): Promise<Handed[]> {
  const flagged: Handed[] = [];
  const read = new Set<string>();
  for (const entry of entries) {
    const key = `${entry.repo.toLowerCase()}#${String(entry.number)}`;
    if (read.has(key)) continue;
    read.add(key);
    const snapshot = await db
      .selectFrom('pr_snapshot')
      .select('detail')
      .where(sql<boolean>`lower(repo) = ${entry.repo.toLowerCase()}`)
      .where('number', '=', entry.number)
      .executeTakeFirst();
    for (const fact of parsePr(snapshot?.detail)?.feedback ?? []) {
      if (fact.statusComment === true)
        flagged.push({ ...entry, kind: fact.kind, id: fact.id, postedAt: fact.postedAt });
    }
  }
  return entries.filter((entry) => !flagged.some((old) => sameHanded(old, entry)));
}

/** Whether `left` carries a newer edit than `right`. */
export function isNewerEdit(left: Pick<Handed, 'editedAt'>, right: Pick<Handed, 'editedAt'>) {
  if (left.editedAt === undefined) return false;
  return right.editedAt === undefined || Date.parse(left.editedAt) > Date.parse(right.editedAt);
}

/**
 * The edit baseline of feedback on `ref`: an entry edited after it counts as unhandled again.
 * Over the turns `turnFeedbackCursors` counts as `handled`, each copy of the entry gives its
 * `editedAt`; else, with a `url`, no bound (this version handed it unedited, so any edit counts);
 * else its turn's `created_at` (handed before entries had either). The newest copy wins. An entry
 * no turn handed gets the earliest `created_at` of the turns that handed a newer entry, or none.
 */
export async function editBaselines(db: Trx, ref: PrEntityRef): Promise<(entry: Handed) => number> {
  const turns = (await prTurns(db, [ref]))
    .filter((row) => !isRecalled(row))
    .map((row) => ({ at: Date.parse(row.created_at), entries: handedOn(row, ref) }));
  return (entry) => {
    let base: number | undefined;
    for (const { at, entries } of turns) {
      for (const copy of entries) {
        if (!sameHanded(copy, entry)) continue;
        const own =
          copy.editedAt !== undefined
            ? Date.parse(copy.editedAt)
            : copy.url !== undefined
              ? -Infinity
              : at;
        base = base === undefined ? own : Math.max(base, own);
      }
    }
    if (base !== undefined) return base;
    const newer = turns.filter(({ entries }) => entries.some((copy) => isNewer(copy, entry)));
    return Math.min(Infinity, ...newer.map(({ at }) => at));
  };
}

/** Whether two handed entries are the same feedback on the same PR. */
export function sameHanded(left: Handed, right: Handed): boolean {
  return (
    left.repo.toLowerCase() === right.repo.toLowerCase() &&
    left.number === right.number &&
    left.kind === right.kind &&
    left.id === right.id
  );
}

type PrTurn = Awaited<ReturnType<typeof prTurns>>[number];

/** The turns of the tasks linked to `prs`, with the link they were found by. */
function prTurns(db: Trx, prs: readonly PrEntityRef[]) {
  return db
    .selectFrom('turn')
    .innerJoin('link', 'link.task_id', 'turn.task_id')
    .select([
      'link.repo',
      'link.number',
      'turn.handed',
      'turn.acked_at',
      'turn.closed_reason',
      'turn.created_at',
    ])
    .where('link.entity', '=', 'pr')
    .where('link.banned', '=', 0)
    .where(
      sql<string>`lower(link.repo)`,
      'in',
      prs.map((pr) => pr.repo.toLowerCase()),
    )
    .execute();
}

/** Whether a correction or a reroute closed the turn before anyone took it. */
function isRecalled(row: PrTurn): boolean {
  return row.acked_at === null && recalled.has(row.closed_reason);
}

/** The entries on `ref` that the turn handed over, when it was found through `ref`'s link. */
function handedOn(row: PrTurn, ref: PrEntityRef): Handed[] {
  const repo = ref.repo.toLowerCase();
  if (row.repo?.toLowerCase() !== repo || row.number !== ref.number) return [];
  return turnHanded(row).filter(
    (entry) => entry.repo.toLowerCase() === repo && entry.number === ref.number,
  );
}
