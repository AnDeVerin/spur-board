import {
  commentGateSchema,
  formatInstant,
  isExternalAuthor,
  parseActorId,
  trackerSourceId,
  type ActorId,
  type AddresseeRole,
  type CommentWatch,
  type Config,
  type PrFacts,
  type PrFeedback,
  type TicketComments,
} from '@spur-board/contracts';
import { sql } from 'kysely';
import { HOLD_KEY, type ItemCandidate } from '../domain/fromYou.ts';
import type { Row } from '../store/schema.ts';
import { emit, type Trx } from './board-utils.ts';
import {
  applyDoorbellPolicy,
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

/** The `outcome_reason` of a watched hold that a new ticket comment ended. */
const HOLD_COMMENT_REASON = 'new comment in the ticket';
/** The `outcome_reason` of a watched hold that a person's reply in its pull request ended. */
const HOLD_PR_REPLY_REASON = 'new reply in the pull request';

/** The open watched hold of a task with its watch, newest first; undefined when it has none. */
async function openWatch(trx: Trx, taskId: number) {
  return trx
    .selectFrom('block_watch')
    .innerJoin('block', 'block.id', 'block_watch.block_id')
    .selectAll('block_watch')
    .where('block.task_id', '=', taskId)
    .where('block.type', '=', 'hold')
    .where('block.state', '=', 'open')
    .orderBy('block.id', 'desc')
    .executeTakeFirst();
}

/**
 * The comment watches of a project's open holds for its tracker poll (A11): the newest open
 * watched hold per task not archived, keyed on the ticket's stable id.
 */
export async function openWatches(
  db: Trx,
  project: Config['projects'][number],
): Promise<CommentWatch[]> {
  const rows = await db
    .selectFrom('block_watch')
    .innerJoin('block', 'block.id', 'block_watch.block_id')
    .innerJoin('task', 'task.id', 'block.task_id')
    .select(['task.id as task', 'task.tracker_id', 'task.key', 'block_watch.gate'])
    .where('block.type', '=', 'hold')
    .where('block.state', '=', 'open')
    .where('task.project', '=', project.id)
    .where('task.tracker_kind', '=', project.tracker.type)
    .where('task.membership', '!=', 'archived')
    .where('task.tracker_id', 'is not', null)
    .orderBy('block.id')
    .execute();
  const watches = new Map<number, CommentWatch>();
  const trackerId = trackerSourceId(project);
  for (const row of rows) {
    const gate = commentGateSchema.safeParse(row.gate);
    if (row.tracker_id === null || !gate.success) continue;
    watches.set(row.task, {
      ref: { kind: 'ticket', trackerId, id: row.tracker_id, key: row.key },
      gate: gate.data,
    });
  }
  return [...watches.values()];
}

/**
 * Whether `newest` is newer than the hold's baseline: a later creation time, or a different
 * entry at the same time. Any entry is new against a ticket or pull request that had none; an
 * older newest (the baseline was deleted) never is. Times compare as instants, not text.
 */
function newerComment(
  newest: { readonly id: string; readonly at: string } | null,
  baseline: { id: string | null; at: string | null },
): boolean {
  if (newest === null) return false;
  if (baseline.id === null || baseline.at === null) return true;
  const at = Date.parse(newest.at);
  const since = Date.parse(baseline.at);
  return at > since || (at === since && newest.id !== baseline.id);
}

/**
 * Ends a watched hold of `task` as `system` with outcome `reason`, and registers one
 * `hold_comment` ring to the session the held turn is with, as a released hold's notice goes. The
 * caller has stored on the watch row what ended it.
 */
async function endWatchedHold(
  trx: Trx,
  config: Config,
  task: Row<'task'>,
  blockId: number,
  reason: string,
  at: string,
): Promise<void> {
  const block = await trx
    .updateTable('block')
    .set({
      state: 'unblocked',
      outcome: 'reason',
      outcome_reason: reason,
      unblocked_by: 'system',
      unblocked_at: at,
    })
    .where('id', '=', blockId)
    .returningAll()
    .executeTakeFirstOrThrow();
  const payload = { block: `B${String(block.id)}`, outcome: 'reason' as const, reason };
  await emit(trx, 'block_unblocked', task.project, task.id, at, payload);
  await closeBlockNotification(trx, block.id, new Date(at), 'system');
  const heldTurn = await trx
    .selectFrom('turn')
    .selectAll()
    .where('task_id', '=', task.id)
    .where('role', '=', block.addressee_role)
    .where('closed_at', 'is', null)
    .executeTakeFirst();
  const session =
    heldTurn === undefined ? undefined : await heldTurnRecipient(trx, heldTurn, config);
  await applyDoorbellPolicy(
    trx,
    { kind: 'hold_comment', block, session: session?.id ?? null },
    new Date(at),
  );
}

/**
 * Applies a poll's read of a watched ticket's comments (A11) to the task's open watched hold. An
 * old newest comment only stores the gate. A newer one also stores the comment on the watch and
 * ends the hold (`endWatchedHold`). The comment text stays on the watch row: never in the journal
 * or an operator item.
 */
export async function applyCommentRead(
  trx: Trx,
  config: Config,
  task: Row<'task'>,
  comments: TicketComments,
  at: string,
): Promise<void> {
  const watch = await openWatch(trx, task.id);
  if (watch === undefined) return;
  const { newest } = comments;
  const ended =
    newest !== null && newerComment(newest, { id: watch.baseline_id, at: watch.baseline_at });
  await trx
    .updateTable('block_watch')
    .set(
      ended
        ? {
            gate: comments.gate,
            comment_id: newest.id,
            comment_author: newest.author,
            comment_at: newest.at,
            comment_url: newest.url,
            comment_excerpt: newest.excerpt,
          }
        : { gate: comments.gate },
    )
    .where('block_id', '=', watch.block_id)
    .execute();
  if (ended) await endWatchedHold(trx, config, task, watch.block_id, HOLD_COMMENT_REASON, at);
}

/** The stable key of a pull request comment or review: its kind and id. */
export function feedbackKey(entry: Pick<PrFeedback, 'kind' | 'id'>): string {
  return `${entry.kind}:${entry.id}`;
}

/** A pull request's comments and reviews, oldest first by post time (as instants), then key. */
function byPostTime(feedback: readonly PrFeedback[]): PrFeedback[] {
  return [...feedback].sort(
    (a, b) =>
      Date.parse(a.postedAt) - Date.parse(b.postedAt) ||
      (feedbackKey(a) < feedbackKey(b) ? -1 : feedbackKey(a) > feedbackKey(b) ? 1 : 0),
  );
}

/** The newest comment or review of a pull request, of any author; undefined when it has none. */
export function newestFeedback(feedback: readonly PrFeedback[]): PrFeedback | undefined {
  return byPostTime(feedback).at(-1);
}

/**
 * Applies a read of a pull request's full facts to the open holds watching it (`--watch
 * pr-comment`), matched on the stored repo in any letter case and number, of tasks not archived.
 * The oldest comment or review newer than the watch's baseline by a person (not a bot, not the
 * project's `operatorGithubLogin`, not a reviewer-service status comment) ends the hold; with
 * none, a closed or merged pull request ends it. What ended it goes on the watch row, never a
 * body; then `endWatchedHold`.
 */
export async function applyPrRead(
  trx: Trx,
  config: Config,
  fact: PrFacts,
  at: string,
): Promise<void> {
  const watches = await trx
    .selectFrom('block_pr_watch')
    .innerJoin('block', 'block.id', 'block_pr_watch.block_id')
    .innerJoin('task', 'task.id', 'block.task_id')
    .selectAll('task')
    .select([
      'block_pr_watch.block_id',
      'block_pr_watch.baseline_key',
      'block_pr_watch.baseline_at',
    ])
    .where('block.type', '=', 'hold')
    .where('block.state', '=', 'open')
    .where('task.membership', '!=', 'archived')
    .where(sql<boolean>`lower(block_pr_watch.repo) = ${fact.repo.toLowerCase()}`)
    .where('block_pr_watch.number', '=', fact.number)
    .orderBy('block.id')
    .execute();
  if (watches.length === 0) return;
  const entries = byPostTime(fact.feedback ?? []);
  for (const { block_id: blockId, baseline_key, baseline_at, ...task } of watches) {
    const project = config.projects.find((entry) => entry.id === task.project);
    if (project === undefined) continue;
    const baseline = { id: baseline_key, at: baseline_at };
    const reply = entries.find(
      (entry) =>
        isExternalAuthor(entry, project.operatorGithubLogin) &&
        entry.statusComment !== true &&
        newerComment({ id: feedbackKey(entry), at: entry.postedAt }, baseline),
    );
    if (reply === undefined && fact.state === 'open') continue;
    await trx
      .updateTable('block_pr_watch')
      .set({
        end_key: reply === undefined ? null : feedbackKey(reply),
        end_kind: reply?.kind ?? null,
        end_state: reply?.state ?? null,
        end_author: reply?.author?.login ?? null,
        end_at: reply?.postedAt ?? null,
        end_url: reply?.url ?? fact.url,
        end_pr_state: fact.state,
      })
      .where('block_id', '=', blockId)
      .execute();
    const reason = reply === undefined ? `pull request ${fact.state}` : HOLD_PR_REPLY_REASON;
    await endWatchedHold(trx, config, task, blockId, reason, at);
  }
}
