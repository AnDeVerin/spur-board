import {
  eventPayloadSchemas,
  type Config,
  type EventKind,
  type FlowId,
} from '@spur-board/contracts';
import type { Selectable } from 'kysely';
import type { TurnTable } from '../store/schema.ts';
import { turnReturn, type Trx } from './board-utils.ts';
import { taskReviews } from './review-reports.ts';
import { turnWaitView } from './turn-waits.ts';
import { turnHanded } from './turns.ts';

/** How many closed turns `task.get --detail` shows. */
const DETAIL_TURNS = 5;

async function taskTurnView(trx: Trx, turn: Selectable<TurnTable>) {
  const returned = await turnReturn(trx, turn);
  return {
    id: `T${String(turn.id)}`,
    column: turn.column,
    addressee: turn.role,
    at: turn.created_at,
    taken:
      turn.acked_by === null || turn.acked_at === null
        ? null
        : { by: turn.acked_by, at: turn.acked_at },
    ...turnWaitView(turn),
    handed: turnHanded(turn),
    ...(returned === undefined ? {} : { returned }),
    closed:
      turn.closed_at === null || turn.closed_reason === null
        ? null
        : { at: turn.closed_at, outcome: turn.closed_reason },
  };
}

/**
 * The turns `task.get` shows: the task's unclosed turn, and with `detail` its last closed turns,
 * newest first. A reviews task also lists its review rounds and the operator's own reviews, oldest
 * first; `project` is the task's, undefined once it left the config, and `complete` holds each
 * source's last complete poll; `scoped` is for an integration (`taskReviews`).
 */
export async function taskTurns(
  trx: Trx,
  task: { id: number; flow: FlowId },
  detail: boolean,
  project: Config['projects'][number] | undefined,
  complete: ReadonlyMap<string, string>,
  scoped = false,
) {
  const open = await trx
    .selectFrom('turn')
    .selectAll()
    .where('task_id', '=', task.id)
    .where('closed_at', 'is', null)
    .orderBy('id', 'desc')
    .executeTakeFirst();
  const turn = open === undefined ? null : await taskTurnView(trx, open);
  const reviews =
    task.flow === 'reviews' ? await taskReviews(trx, task.id, project, complete, scoped) : {};
  if (!detail) return { turn, ...reviews };
  const closed = await trx
    .selectFrom('turn')
    .selectAll()
    .where('task_id', '=', task.id)
    .where('closed_at', 'is not', null)
    .orderBy('id', 'desc')
    .limit(DETAIL_TURNS)
    .execute();
  const turns = [];
  for (const row of closed) turns.push(await taskTurnView(trx, row));
  return { turn, turns, ...reviews };
}

/**
 * The summary of a turn open, take or close: the turn, its executor, taker or outcome, and what
 * started the review round it opens.
 */
export function turnSummary(kind: EventKind, payloadText: string): string | null {
  try {
    if (kind === 'turn_opened') {
      const payload = eventPayloadSchemas[kind].safeParse(JSON.parse(payloadText));
      if (!payload.success) return null;
      const { turn, column, addressee, startedBy } = payload.data;
      const reason = payload.data.reason.replace(/\s+/g, ' ').trim();
      return `Turn ${turn} opened in ${column} for ${addressee}${reason === '' ? '' : `: ${reason}`}${startedBy === undefined ? '' : ` (${startedBy})`}`;
    }
    if (kind === 'turn_taken') {
      const payload = eventPayloadSchemas[kind].safeParse(JSON.parse(payloadText));
      return payload.success ? `Turn ${payload.data.turn} taken by ${payload.data.taker}` : null;
    }
    if (kind === 'turn_closed') {
      const payload = eventPayloadSchemas[kind].safeParse(JSON.parse(payloadText));
      return payload.success ? `Turn ${payload.data.turn} closed: ${payload.data.outcome}` : null;
    }
    return null;
  } catch {
    return null;
  }
}
