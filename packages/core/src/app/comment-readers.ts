import {
  actorIdSchema,
  columnOrchestrator,
  parseActorId,
  type ActorId,
  type Comment as CommentOutput,
  type Config,
} from '@spur-board/contracts';
import type { Selectable } from 'kysely';
import type { CommentTable, SessionSnapshotTable, TaskTable } from '../store/schema.ts';
import { isOperator } from './authorize.ts';
import { reviewsAddressee } from './block-thread.ts';
import type { Trx } from './board-utils.ts';
import { notificationAddressedTo } from './doorbells.ts';

// Who reads a task comment without a block. `inbox.get`, the `unreadBy` of `task.get` and the
// operator token's `inbox.ack` all ask here, so a mark and an inbox cannot disagree.

type Task = Selectable<TaskTable>;
type Comment = Selectable<CommentTable>;
type Snapshot = Pick<
  Selectable<SessionSnapshotTable>,
  'id' | 'spur_project' | 'ended_at' | 'raw_state' | 'state'
>;
type ReaderName = NonNullable<CommentOutput['unreadBy']>[number];

/** `session` is set on a session reader; `operator` and the orchestrator are read by a role. */
interface CommentReader {
  readonly name: ReaderName;
  readonly session?: string;
}

/** The roles `reviewsAddressee` can address a comment on a reviews task to. */
const REVIEWS_READERS = ['operator', 'orchestrator:agent-review'] as const;

/** Whether the board refuses every call of a session as ended (`identifyCaller`). */
export function sessionEnded(
  snapshot: Pick<Snapshot, 'ended_at' | 'raw_state' | 'state'>,
): boolean {
  return (
    snapshot.ended_at !== null ||
    [snapshot.raw_state, snapshot.state].some(
      (state) => state === 'completed' || state === 'killed',
    )
  );
}

/**
 * The session `id` as a reader on `project`, or null when its `inbox.get` can never list the task:
 * it cannot call the board, or the project does not list its Spur project. A session the board has
 * no snapshot of names no Spur project, so it reads as `worker`.
 */
function sessionReader(
  project: Config['projects'][number],
  id: string,
  snapshot: Snapshot | undefined,
): CommentReader | null {
  const name = actorIdSchema.safeParse(`agent:${snapshot?.spur_project ?? 'unknown'}/${id}`);
  if (!name.success) return null;
  if (snapshot === undefined) return { name: 'worker', session: id };
  return !sessionEnded(snapshot) &&
    project.spurProjects.some((spur) => spur.name === snapshot.spur_project)
    ? { name: name.data, session: id }
    : null;
}

/**
 * The readers each comment without a block is addressed to, by comment ID: the linked workers of
 * a dev task, and on an active reviews task its orchestrator or the operator. The author is none
 * of them, except by a ring: a course note is also read by the session its unread ring goes to.
 * A column notice's comment is read only by the session its unread ring goes to.
 */
async function addressedReaders(
  trx: Trx,
  config: Config,
  tasks: readonly Task[],
  comments: readonly Comment[],
): Promise<ReadonlyMap<number, readonly CommentReader[]>> {
  const result = new Map<number, CommentReader[]>();
  const configured = tasks.flatMap((task) => {
    const project = config.projects.find((entry) => entry.id === task.project);
    return project === undefined ? [] : [{ task, project }];
  });
  if (configured.length === 0 || comments.length === 0) return result;
  const taskIds = configured.map(({ task }) => task.id);
  const links = await trx
    .selectFrom('link')
    .select(['task_id', 'session_id'])
    .where('task_id', 'in', taskIds)
    .where('entity', '=', 'session')
    .where('role', '=', 'worker')
    .where('banned', '=', 0)
    .orderBy('id')
    .execute();
  // Newest first: a comment's first notice decides, as it does for `acknowledgeNotification`.
  const notices = await trx
    .selectFrom('notification')
    .selectAll()
    .where('task_id', 'in', taskIds)
    .where('kind', 'in', ['answer', 'notice'])
    .where('acked_at', 'is', null)
    .orderBy('id', 'desc')
    .execute();
  // A column notice's comment, read or not, is never the linked workers' to read.
  const noticed = new Set(
    (
      await trx
        .selectFrom('notification')
        .select('comment_id')
        .where('task_id', 'in', taskIds)
        .where('kind', '=', 'notice')
        .where('comment_id', 'is not', null)
        .execute()
    ).map((row) => row.comment_id),
  );
  const ids = [
    ...links.map((link) => link.session_id),
    ...notices.map((notice) => notice.recipient_session),
  ].filter((id) => id !== null);
  const snapshots = new Map(
    ids.length === 0
      ? []
      : (
          await trx
            .selectFrom('session_snapshot')
            .select(['id', 'spur_project', 'ended_at', 'raw_state', 'state'])
            .where('id', 'in', [...new Set(ids)])
            .execute()
        ).map((row) => [row.id, row]),
  );
  const byTask = new Map(
    configured.map(({ task, project }) => [task.id, { task, project, linked: new Set<string>() }]),
  );
  for (const link of links)
    if (link.session_id !== null) byTask.get(link.task_id)?.linked.add(link.session_id);
  const newest = new Map<number, (typeof notices)[number]>();
  for (const notice of notices)
    if (notice.comment_id !== null && !newest.has(notice.comment_id))
      newest.set(notice.comment_id, notice);
  for (const comment of comments) {
    const on = comment.task_id === null ? undefined : byTask.get(comment.task_id);
    if (on === undefined || comment.block_id !== null) continue;
    const { task, project, linked } = on;
    const readers: CommentReader[] = [];
    const notice = newest.get(comment.id);
    const rung = notice?.recipient_session ?? null;
    if (noticed.has(comment.id)) {
      // Only the session its ring went to reads it; none before the first ring.
      const reader = rung === null ? null : sessionReader(project, rung, snapshots.get(rung));
      const actor = actorIdSchema.safeParse(reader?.name);
      if (
        notice !== undefined &&
        reader !== null &&
        actor.success &&
        (await notificationAddressedTo(trx, notice, actor.data, config))
      )
        readers.push(reader);
      result.set(comment.id, readers);
      continue;
    }
    const author = parseActorId(comment.author);
    for (const id of rung === null ? linked : new Set([...linked, rung])) {
      const reader = sessionReader(project, id, snapshots.get(id));
      if (reader === null) continue;
      const own = author?.actor === 'agent' && author.actorRef.session === id;
      // A course note's ring is matched by session ID only, so any Spur project name will do.
      if (
        (task.flow !== 'reviews' && linked.has(id) && !own) ||
        (notice !== undefined &&
          (await notificationAddressedTo(trx, notice, `agent:worker/${id}`, config)))
      )
        readers.push(reader);
    }
    if (task.flow === 'reviews' && task.membership === 'active') {
      const role = reviewsAddressee(config, task, 'worker', comment.author);
      if (role !== 'operator' || !isOperator(comment.author, config, task.project))
        readers.push({ name: role });
    }
    result.set(comment.id, readers);
  }
  return result;
}

/** Whether `actor` is `reader` on `project`. Sessions match by ID, as their links do. */
function readsAs(config: Config, project: string, reader: CommentReader, actor: ActorId): boolean {
  if (reader.name === 'operator') return isOperator(actor, config, project);
  const parsed = parseActorId(actor);
  if (parsed?.actor !== 'agent') return false;
  return reader.session === undefined
    ? parsed.actorRef.project === columnOrchestrator(config, project, 'agent-review')
    : parsed.actorRef.session === reader.session;
}

/** Whether `actor` can read comments on reviews tasks of `project` by its role there. */
function readsReviews(config: Config, project: string, actor: ActorId): boolean {
  return REVIEWS_READERS.some((name) => readsAs(config, project, { name }, actor));
}

/**
 * The `unreadBy` of each comment without a block on `task`, by comment ID: empty once the current
 * revision is acknowledged, whoever did it. A comment that waits for nobody has no entry.
 */
export async function unreadBy(
  trx: Trx,
  config: Config,
  task: Task,
  comments: readonly Comment[],
): Promise<ReadonlyMap<number, ReaderName[]>> {
  const own = comments.filter((comment) => comment.block_id === null);
  const unread = own.filter((comment) => comment.acked_revision !== comment.revision);
  const addressed = await addressedReaders(trx, config, [task], unread);
  return new Map(
    own.flatMap((comment): [number, ReaderName[]][] => {
      if (comment.acked_revision === comment.revision) return [[comment.id, []]];
      const names = new Set((addressed.get(comment.id) ?? []).map((reader) => reader.name));
      return names.size === 0 ? [] : [[comment.id, [...names]]];
    }),
  );
}

/** The comments without a block on tasks of `projects` that `actor` has unread, oldest first. */
export async function unreadComments(
  trx: Trx,
  config: Config,
  projects: ReadonlySet<string>,
  actor: ActorId,
): Promise<{ comment: Comment; task: Task }[]> {
  if (projects.size === 0) return [];
  const parsed = parseActorId(actor);
  const session = parsed?.actor === 'agent' ? parsed.actorRef.session : null;
  const reviewing = [...projects].filter((id) => readsReviews(config, id, actor));
  // Only tasks that can have a reader in `actor`, so a worker never loads the comments of reviews
  // tasks; `addressedReaders` then decides per comment.
  const tasks = await trx
    .selectFrom('task')
    .selectAll()
    .where('project', 'in', [...projects])
    .where((eb) =>
      eb.or([
        eb.and([
          eb('project', 'in', reviewing),
          eb('flow', '=', 'reviews'),
          eb('membership', '=', 'active'),
        ]),
        eb.and([
          eb('flow', '!=', 'reviews'),
          eb(
            'id',
            'in',
            eb
              .selectFrom('link')
              .select('task_id')
              .where('entity', '=', 'session')
              .where('role', '=', 'worker')
              .where('banned', '=', 0)
              .where('session_id', '=', session),
          ),
        ]),
        eb(
          'id',
          'in',
          eb
            .selectFrom('notification')
            .innerJoin('comment', 'comment.id', 'notification.comment_id')
            .select('comment.task_id')
            .where('notification.kind', 'in', ['answer', 'notice'])
            .where('notification.acked_at', 'is', null)
            .where('notification.recipient_session', '=', session)
            .where('comment.block_id', 'is', null),
        ),
      ]),
    )
    .execute();
  if (tasks.length === 0) return [];
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const comments = await trx
    .selectFrom('comment')
    .selectAll()
    .where('task_id', 'in', [...byId.keys()])
    .where('block_id', 'is', null)
    .where((eb) =>
      eb.or([eb('acked_revision', 'is', null), eb('acked_revision', '!=', eb.ref('revision'))]),
    )
    .orderBy('id')
    .execute();
  const addressed = await addressedReaders(trx, config, tasks, comments);
  return comments.flatMap((comment) => {
    const task = comment.task_id === null ? undefined : byId.get(comment.task_id);
    const readers = addressed.get(comment.id) ?? [];
    return task !== undefined &&
      readers.some((reader) => readsAs(config, task.project, reader, actor))
      ? [{ comment, task }]
      : [];
  });
}

/** Whether `comment` is addressed to the operator, read or not: the token may ack only those. */
export async function addressedToOperator(
  trx: Trx,
  config: Config,
  task: Task,
  comment: Comment,
): Promise<boolean> {
  const addressed = await addressedReaders(trx, config, [task], [comment]);
  return (addressed.get(comment.id) ?? []).some((reader) => reader.name === 'operator');
}
