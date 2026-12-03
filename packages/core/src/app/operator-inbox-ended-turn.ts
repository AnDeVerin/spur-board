import { parseActorId, type Config } from '@spur-board/contracts';
import type { Row } from '../store/schema.ts';
import { taskColumnOrchestrator } from './authorize.ts';
import type { Trx } from './board-utils.ts';

// The turns the `ended-turn:` items of the operator inbox name.

type Item = Row<'operator_item'>;

export const ENDED_TURN_KEY = 'ended-turn:';

/** The turn id an `ended-turn:<turnId>:<session>` key names. */
export const endedTurnId = (key: string) => Number(key.slice(ENDED_TURN_KEY.length).split(':')[0]);

/** An operator or reviews turn an `ended-turn:` item names; `spur` is a reviews turn's taker. */
export interface EndedTurn {
  ref: string;
  spur?: string;
}

/**
 * The operator and reviews (`orchestrator:agent-review`) turns that `ended-turn:` items name, by
 * id: one batched read. A reviews turn names the Spur project bound to `agent-review`, else the
 * ended holder's.
 */
export async function endedTurns(
  trx: Trx,
  items: readonly Item[],
  config: Config,
): Promise<Map<number, EndedTurn>> {
  const ids = items.flatMap((item) =>
    item.item_key.startsWith(ENDED_TURN_KEY) ? [endedTurnId(item.item_key)] : [],
  );
  if (ids.length === 0) return new Map();
  const rows = await trx
    .selectFrom('turn')
    .innerJoin('task', 'task.id', 'turn.task_id')
    .select(['turn.id', 'turn.role', 'turn.acked_by', 'task.project', 'task.flow'])
    .where('turn.id', 'in', ids)
    .where((eb) =>
      eb.or([
        eb('turn.role', '=', 'operator'),
        eb.and([
          eb('task.flow', '=', 'reviews'),
          eb('turn.role', '=', 'orchestrator:agent-review'),
        ]),
      ]),
    )
    .execute();
  return new Map(
    rows.map((row) => {
      const ref = `T${String(row.id)}`;
      if (row.role === 'operator') return [row.id, { ref }];
      const bound = taskColumnOrchestrator(config, row, 'agent-review');
      const holder = row.acked_by === null ? null : parseActorId(row.acked_by);
      const own = holder?.actor === 'agent' ? holder.actorRef.project : 'its Spur project';
      return [row.id, { ref, spur: bound === 'none' ? own : bound }];
    }),
  );
}
