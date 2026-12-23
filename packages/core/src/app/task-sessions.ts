import { sessionFactsSchema, type Config } from '@spur-board/contracts';
import { parseJson } from '../store/json.ts';
import type { Trx } from './board-utils.ts';
import { sessionSourceOf } from './session-sources.ts';
import { sourceField } from './status-views.ts';

/**
 * The session source of each session link of a task, by link id, in one query: the stored source,
 * else the source that owns the id (`sessionSourceOf`).
 */
export async function sessionLinkSources(
  trx: Trx,
  config: Pick<Config, 'adapters'>,
  taskId: number,
): Promise<ReadonlyMap<number, string>> {
  const rows = await trx
    .selectFrom('link')
    .leftJoin('session_snapshot', 'session_snapshot.id', 'link.session_id')
    .select(['link.id', 'link.session_id', 'session_snapshot.source'])
    .where('link.task_id', '=', taskId)
    .where('link.entity', '=', 'session')
    .execute();
  return new Map(
    rows.flatMap((row) =>
      row.session_id === null ? [] : [[row.id, sessionSourceOf(config, row.session_id, row)]],
    ),
  );
}

/** Current facts of the effective session links that task.get exposes. */
export async function taskSessions(trx: Trx, taskId: number) {
  const sessions = await trx
    .selectFrom('link')
    .innerJoin('session_snapshot', 'session_snapshot.id', 'link.session_id')
    .select(['session_snapshot.detail', 'session_snapshot.source'])
    .where('link.task_id', '=', taskId)
    .where('link.entity', '=', 'session')
    .where('link.banned', '=', 0)
    .orderBy('link.id')
    .execute();
  return sessions.map((row) => {
    const facts = parseJson(sessionFactsSchema, row.detail);
    return {
      ...facts,
      ...sourceField(row.source),
      links: Object.entries(facts.links).map(([label, url]) => ({ label, url })),
    };
  });
}
