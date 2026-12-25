// Column notices (`projects[].columns[].notify`): one system comment and one ring to the notify
// Spur project per visit of a dev-flow task to ready-for-dev or done, in dispatcher mode on. The
// ring, its reader and its withdrawal live in `doorbells.ts`; this module seeds and raises them.
import {
  columnNotice,
  type AddresseeRole,
  type ColumnId,
  type ColumnNotice,
  type Config,
} from '@spur-board/contracts';
import { z } from 'zod';
import { modeOf } from '../domain/flows.ts';
import { toJson } from '../store/json.ts';
import type { Row } from '../store/schema.ts';
import type { Trx } from './board-utils.ts';
import { insertComment } from './blocks.ts';
import { linkedSession, noticeKey, ringableSession, withdrawNotice } from './doorbells.ts';
import { readTaskSessionSources } from './session-sources.ts';
import { workerSources } from './session-sets.ts';
import { taskSubject } from './subject.ts';

/** The columns a notice can be set on. */
const NOTICE_COLUMNS = ['ready-for-dev', 'done'] as const satisfies readonly ColumnId[];

type Project = Config['projects'][number];

/** The `meta` row that marks a notify column as seen, so a config change alone rings nothing. */
const markerKey = (project: string, column: ColumnId) => `column_notice:${project}:${column}`;

/** The notice setting of a column while it rings: dispatcher mode on and `notify` set. */
function activeNotice(config: Config, project: Project, column: ColumnId): ColumnNotice | null {
  return modeOf(project, 'dev') === 'on' ? columnNotice(config, project.id, column) : null;
}

/** The role a notice to `notice.recipient` is addressed to. */
function noticeRole(notice: ColumnNotice, column: ColumnId): AddresseeRole {
  return notice.role === 'curator' ? 'curator' : `orchestrator:${column}`;
}

/** The unarchived dev-flow tasks of a project's column. */
function columnTasks(trx: Trx, project: string, column: ColumnId): Promise<Row<'task'>[]> {
  return trx
    .selectFrom('task')
    .selectAll()
    .where('project', '=', project)
    .where('flow', '=', 'dev')
    .where('membership', '!=', 'archived')
    .where('column', '=', column)
    .orderBy('id')
    .execute();
}

/** Inserts a column notice row once per key; `read` stores it acked, as a seed does. */
async function insertNotice(
  trx: Trx,
  input: {
    sourceKey: string;
    taskId: number;
    role: AddresseeRole;
    comment: Pick<Row<'comment'>, 'id' | 'revision'> | null;
    at: string;
    read: boolean;
  },
): Promise<void> {
  await trx
    .insertInto('notification')
    .values({
      source_key: input.sourceKey,
      kind: 'notice',
      task_id: input.taskId,
      block_id: null,
      turn_id: null,
      comment_id: input.comment?.id ?? null,
      revision: input.comment?.revision ?? null,
      role: input.role,
      author_session: null,
      recipient_session: null,
      next_at: input.at,
      last_outbox_id: null,
      acked_at: input.read ? input.at : null,
      exhausted_at: null,
      created_at: input.at,
    })
    .onConflict((oc) => oc.column('source_key').doNothing())
    .execute();
}

async function hasMarker(trx: Trx, key: string): Promise<boolean> {
  const row = await trx.selectFrom('meta').select('key').where('key', '=', key).executeTakeFirst();
  return row !== undefined;
}

/**
 * Keeps each notify column's marker in step with config, at the end of `syncModes`. A column that
 * starts to ring (notify set, mode on) gets an already-read notice row for every task already in
 * it, then its marker, so neither setting notify nor a mode switch to on rings those tasks; their
 * next visit does. A column that stops ringing withdraws its open notices and loses its marker.
 */
export async function syncNoticeColumns(trx: Trx, config: Config, at: Date): Promise<void> {
  const iso = at.toISOString();
  for (const project of config.projects)
    for (const column of NOTICE_COLUMNS) {
      const key = markerKey(project.id, column);
      const marked = await hasMarker(trx, key);
      const notice = activeNotice(config, project, column);
      if (notice !== null && !marked) {
        for (const task of await columnTasks(trx, project.id, column))
          await insertNotice(trx, {
            sourceKey: noticeKey(task.id, column, task.column_epoch),
            taskId: task.id,
            role: noticeRole(notice, column),
            comment: null,
            at: iso,
            read: true,
          });
        await trx
          .insertInto('meta')
          .values({ key, value: toJson(z.string(), iso) })
          .execute();
      } else if (notice === null && marked) {
        const open = await trx
          .selectFrom('notification')
          .innerJoin('task', 'task.id', 'notification.task_id')
          .selectAll('notification')
          .where('task.project', '=', project.id)
          .where('notification.kind', '=', 'notice')
          .where('notification.acked_at', 'is', null)
          .where('notification.source_key', 'like', `notice:%:${column}:%`)
          .execute();
        for (const n of open) await withdrawNotice(trx, n, at, 'system');
        await trx.deleteFrom('meta').where('key', '=', key).execute();
      }
    }
}

/** Whether a Done task has no worker left to wrap up: none linked and ringable, no worker turn. */
async function workerGone(
  trx: Trx,
  config: Config,
  task: Row<'task'>,
  unobserved: (sources: readonly string[]) => boolean,
): Promise<boolean> {
  if ((await linkedSession(trx, task.id, 'worker', ringableSession)) !== undefined) return false;
  const turn = await trx
    .selectFrom('turn')
    .select('id')
    .where('task_id', '=', task.id)
    .where('column', '=', 'done')
    .where('role', '=', 'worker')
    .where('closed_at', 'is', null)
    .executeTakeFirst();
  if (turn !== undefined) return false;
  // A missed session end must not pass for a gone worker.
  const linked = await readTaskSessionSources(trx, config, task.id);
  return !unobserved(workerSources(config, task.project, linked));
}

const NOTICE_TEXT: Record<(typeof NOTICE_COLUMNS)[number], (key: string) => string> = {
  'ready-for-dev': (key) => `Ready to start: ${key} entered ready-for-dev.`,
  done: (key) => `Done: ${key} is in done and no live worker is linked.`,
};

/**
 * Raises the notice of each visit that has none yet, in `reconcileItems` after the Done wrap-up
 * turns closed: on ready-for-dev at once, on done once its worker is gone (`workerGone`). A column
 * without a marker is not raised before `syncNoticeColumns` seeds it.
 */
export async function raiseColumnNotices(
  trx: Trx,
  config: Config,
  at: Date,
  unobserved: (sources: readonly string[]) => boolean,
): Promise<void> {
  const iso = at.toISOString();
  for (const project of config.projects)
    for (const column of NOTICE_COLUMNS) {
      const notice = activeNotice(config, project, column);
      if (notice === null || !(await hasMarker(trx, markerKey(project.id, column)))) continue;
      for (const task of await columnTasks(trx, project.id, column)) {
        const sourceKey = noticeKey(task.id, column, task.column_epoch);
        const raised = await trx
          .selectFrom('notification')
          .select('id')
          .where('source_key', '=', sourceKey)
          .executeTakeFirst();
        if (raised !== undefined) continue;
        if (column === 'done' && !(await workerGone(trx, config, task, unobserved))) continue;
        const role = noticeRole(notice, column);
        const comment = await insertComment(
          trx,
          taskSubject(task),
          null,
          NOTICE_TEXT[column](task.key),
          { actor: 'system', at: iso },
          role,
        );
        await insertNotice(trx, {
          sourceKey,
          taskId: task.id,
          role,
          comment,
          at: iso,
          read: false,
        });
      }
    }
}

/**
 * Whether the Done archive slot must wait for this task: it sits in a ringing `done` notify column
 * and its visit's notice is not raised yet (its worker may still be wrapping up) or not read.
 * Seeded and withdrawn notices are read, so they never hold the archive.
 */
export async function awaitsDoneNotice(
  trx: Trx,
  config: Config,
  task: Row<'task'>,
): Promise<boolean> {
  const project = config.projects.find((entry) => entry.id === task.project);
  if (project === undefined || task.flow !== 'dev' || task.column !== 'done') return false;
  if (activeNotice(config, project, 'done') === null) return false;
  if (!(await hasMarker(trx, markerKey(project.id, 'done')))) return false;
  const notice = await trx
    .selectFrom('notification')
    .select('acked_at')
    .where('source_key', '=', noticeKey(task.id, 'done', task.column_epoch))
    .executeTakeFirst();
  return notice === undefined || notice.acked_at === null;
}
