import { parseRef, type Config } from '@spur-board/contracts';
import type { Mutation } from './commands.ts';
import { CommandError } from './commands.ts';
import { reconcileTaskPrs } from './pr-associations.ts';
import { archiveTask } from './archive.ts';
import { sql } from 'kysely';
import {
  emit,
  projectForKey,
  reviewsProjectForKey,
  taskView,
  trackerProjectsForKey,
  taskChangeAt,
  type Trx,
} from './board-utils.ts';
import { projectTarget } from './authorize.ts';
import { authorizationTarget } from './blocks.ts';

export function canonicalKey(
  config: Config,
  key: string,
): { project: Config['projects'][number]; key: string } {
  const parsed = parseRef(key, 'task');
  if (!parsed.ok || parsed.value.kind !== 'task')
    throw new CommandError('not_found', 'Check the tracker task key.');
  const project = projectForKey(config, key);
  if (project === null)
    throw new CommandError('not_found', 'Key matches no unique project tracker.');
  if (project.tracker.type === 'github-issues' && parsed.value.form === 'github-short')
    return { project, key: `${project.tracker.repo}#${key.split('#')[1] ?? ''}` };
  return { project, key };
}

/**
 * The stored key a task key names, read as `task.get` reads it: only the short `repo#N` form needs
 * a configured project, so a task whose project left the config is still found by its full key.
 * A short key no tracker takes names the PR of a reviews task when one reviewing project's repos
 * hold its repo; a short key several trackers take stays an error.
 */
export function storedKey(config: Config, key: string): string {
  const parsed = parseRef(key, 'task');
  if (!parsed.ok || parsed.value.kind !== 'task' || parsed.value.form !== 'github-short')
    return key;
  // Only a key no tracker takes: a key several trackers take keeps the ambiguity error.
  const reviews =
    trackerProjectsForKey(config, key).length === 0 ? reviewsProjectForKey(config, key) : null;
  return reviews === null
    ? canonicalKey(config, key).key
    : `${reviews.repo}#${key.split('#')[1] ?? ''}`;
}

/** How `findTaskByKey` reads a key. */
export type KeyLookup = {
  /** The key as the caller sent it; only a full GitHub key turns on the letter-case fallback. */
  typed: string;
  /** Only tasks of these projects. */
  scope?: ReadonlySet<string> | undefined;
  /** The fallback only: only a tracker task of this project, the one `canonicalKey` resolved. */
  tracker?: Config['projects'][number] | undefined;
};

const tasksOf = (trx: Trx, { scope, tracker }: Omit<KeyLookup, 'typed'>) =>
  trx
    .selectFrom('task')
    .$if(scope !== undefined, (query) => query.where('project', 'in', [...(scope ?? [])]))
    .$if(tracker !== undefined, (query) =>
      query
        .where('project', '=', tracker?.id ?? '')
        .where('tracker_kind', '=', tracker?.tracker.type ?? 'github-issues'),
    );

/**
 * The task a stored key names. When the exact spelling misses and the caller typed a full GitHub
 * key, it names the task whose stored key differs only in letter case, read as that stored key;
 * two such stored spellings name none. A short key the caller typed never folds, so it reaches
 * only what its exact expansion reaches.
 */
export async function findTaskByKey(trx: Trx, key: string, lookup: KeyLookup) {
  const exact = await tasksOf(trx, { scope: lookup.scope })
    .selectAll()
    .where('key', '=', key)
    .executeTakeFirst();
  const parsed = parseRef(lookup.typed, 'task');
  const github = parsed.ok && parsed.value.kind === 'task' && parsed.value.form === 'github';
  if (exact !== undefined || !github) return exact;
  const spellings = await tasksOf(trx, lookup)
    .select('key')
    .distinct()
    .where(sql<boolean>`lower(key) = ${key.toLowerCase()}`)
    .limit(2)
    .execute();
  const [only] = spellings;
  if (spellings.length !== 1 || only === undefined) return undefined;
  return tasksOf(trx, lookup).selectAll().where('key', '=', only.key).executeTakeFirst();
}

/** The reviews task that holds `key` in any project, compared without case. */
const reviewsTask = (trx: Trx, key: string) =>
  trx
    .selectFrom('task')
    .selectAll()
    .where(sql<boolean>`lower(key) = ${key.toLowerCase()}`)
    .where('tracker_kind', '=', 'pr')
    .executeTakeFirst();

/**
 * The row `task.add` finds for a key and the key it stores when there is none. A GitHub Issues key
 * is stored in the `tracker.repo` spelling the poll writes, and matches a row of the project in any
 * letter case: the typed spelling first, then the tracker spelling, then the oldest row.
 */
async function addTarget(
  trx: Trx,
  project: Config['projects'][number],
  typed: string,
  key: string,
) {
  const tracker = project.tracker;
  if (tracker.type !== 'github-issues') {
    const task = await trx
      .selectFrom('task')
      .selectAll()
      .where('project', '=', project.id)
      .where('key', '=', key)
      .executeTakeFirst();
    return { task, key };
  }
  const trackerKey = `${tracker.repo}#${key.split('#')[1] ?? ''}`;
  const rows = await trx
    .selectFrom('task')
    .selectAll()
    .where('project', '=', project.id)
    .where(sql<boolean>`lower(key) = ${trackerKey.toLowerCase()}`)
    .orderBy('id')
    .execute();
  const task =
    rows.find((row) => row.key === typed) ?? rows.find((row) => row.key === trackerKey) ?? rows[0];
  return { task, key: trackerKey };
}

const REVIEWS_KEY = 'The key names a pull request on the reviews flow, not a tracker ticket.';

async function target(trx: Trx, key: string) {
  const task = await findTaskByKey(trx, key, { typed: key });
  return task === undefined
    ? [{ kind: 'missing' as const }]
    : [
        {
          kind: 'found' as const,
          value: {
            project: task.project,
            task: { id: task.id, column: task.column, flow: task.flow },
            block: null,
            workers: [],
          },
        },
      ];
}

/** Operator membership commands. `task.add` creates a pending key without tracker IO. */
export function createMembershipMutations(config: Config): {
  add: Mutation<'task.add'>;
  archive: Mutation<'task.archive'>;
} {
  return {
    add: {
      id: 'task.add',
      // An existing key is its task's target; a new key is the project its tracker resolves to,
      // where `run` creates it. An unknown or ambiguous key has no project, so only the token,
      // the board-wide operator or, without one, an operator every board project lists reach `run`,
      // which raises the key's own error. A key a reviews task holds is that task's target, in
      // any project, and `run` refuses it.
      async resolveTargets(trx, input) {
        let canonical;
        try {
          canonical = canonicalKey(config, input.task);
        } catch {
          return [];
        }
        const reviews = await reviewsTask(trx, canonical.key);
        if (reviews !== undefined) return [await authorizationTarget(trx, reviews)];
        const { task } = await addTarget(trx, canonical.project, input.task, canonical.key);
        return task === undefined
          ? [projectTarget(canonical.project.id)]
          : [await authorizationTarget(trx, task)];
      },
      async run(trx, input, ctx) {
        const canonical = canonicalKey(config, input.task);
        const { project } = canonical;
        if ((await reviewsTask(trx, canonical.key)) !== undefined)
          throw new CommandError('not_found', REVIEWS_KEY);
        const found = await addTarget(trx, project, input.task, canonical.key);
        const { key } = found;
        let task = found.task;
        if (task === undefined) {
          const inserted = await trx
            .insertInto('task')
            .values({
              project: project.id,
              tracker_kind: project.tracker.type,
              tracker_id: null,
              key,
              membership: 'active',
              archive_reason: null,
              column: 'todo',
              shadow_column: null,
              created_at: ctx.at,
              manual_include: 1,
              manual_exclude: 0,
              last_change_at: ctx.at,
              terminal_at: null,
              archive_slot_at: null,
            })
            .returningAll()
            .executeTakeFirstOrThrow();
          task = inserted;
          await emit(
            trx,
            'task_added',
            project.id,
            task.id,
            ctx.at,
            { column: task.column },
            'operator',
          );
        } else {
          if (task.archive_reason === 'done')
            throw new CommandError('task_archived', 'A Done archive is final.');
          await trx
            .updateTable('task')
            .set({
              manual_include: 1,
              manual_exclude: 0,
              membership: 'active',
              archive_reason: null,
              last_change_at: taskChangeAt(ctx.at),
            })
            .where('id', '=', task.id)
            .execute();
          // The journal is the dispatcher's trigger: a reactivation evaluates on the next tick.
          if (task.membership === 'archived')
            await emit(
              trx,
              'task_added',
              project.id,
              task.id,
              ctx.at,
              { column: task.column },
              'operator',
            );
          task = await trx
            .selectFrom('task')
            .selectAll()
            .where('id', '=', task.id)
            .executeTakeFirstOrThrow();
        }
        await reconcileTaskPrs(trx, config, task.id, ctx.at);
        const parsed = parseRef(input.task, 'task');
        const otherSpelling =
          found.task !== undefined &&
          parsed.ok &&
          parsed.value.kind === 'task' &&
          parsed.value.form === 'github' &&
          task.key !== input.task;
        return otherSpelling ? { task: taskView(task), otherSpelling } : { task: taskView(task) };
      },
    },
    archive: {
      id: 'task.archive',
      resolveTargets(trx, input) {
        return target(trx, input.task);
      },
      async run(trx, input, ctx) {
        const task = await findTaskByKey(trx, input.task, { typed: input.task });
        if (task === undefined) throw new CommandError('not_found', 'Check the task key.');
        if (task.membership === 'archived')
          throw new CommandError('task_archived', 'Task is archived.');
        await trx
          .updateTable('task')
          .set({ manual_include: 0, manual_exclude: 1 })
          .where('id', '=', task.id)
          .execute();
        await archiveTask(trx, { task, reason: 'manual', actor: ctx.actor, at: ctx.at });
        return { task: { ...taskView(task), membership: 'archived' as const } };
      },
    },
  };
}
