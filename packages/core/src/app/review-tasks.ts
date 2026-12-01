import {
  prSourceId,
  repoSlugs,
  type AnyColumnId,
  type ColumnId,
  type Config,
  type PrFacts,
} from '@spur-board/contracts';
import { sql } from 'kysely';
import { modeOf } from '../domain/flows.ts';
import { isOurs, reviewsFacts, reviewsPlacement, type Ours } from '../domain/reviews-rules.ts';
import type { Row } from '../store/schema.ts';
import { archiveTask } from './archive.ts';
import { emit, parsePr, taskChangeAt, taskPr, type Trx } from './board-utils.ts';
import { writeTaskColumn } from './task-column.ts';

// The reviews task of a pull request found for review: created on the first open read, ended
// when the pull request merges or closes, and back when it reopens. The tracker never knows it.

/**
 * The column a reviews task starts in. The store types a task's column as a dev column; this is
 * the one place a reviews column is written into it.
 */
const START: AnyColumnId = 'agent-review';
const START_COLUMN = START as ColumnId;

type Project = Config['projects'][number];

/**
 * Who "us" is in `project`'s reviews flow: its reviewer login, by default the operator's, and its
 * teams; undefined without the flow.
 */
function oursOf(project: Project): Ours | undefined {
  const flow = project.flows?.reviews;
  if (flow === undefined) return undefined;
  return { login: flow.reviewerLogin ?? project.operatorGithubLogin, teams: flow.teams };
}

/** The reviewer request that found the PR: the flow's reviewer login or one of its teams. */
function requestedFrom(project: Project, fact: PrFacts) {
  const ours = oursOf(project);
  if (ours === undefined) return undefined;
  for (const { kind, id } of fact.reviewRequests)
    if (kind !== undefined && id !== undefined && isOurs({ kind, id }, ours)) return { kind, id };
  return undefined;
}

/**
 * Whether `fact` shows the PR selected for review by `project`, as discovery's `selectPr` does: a
 * pending request to the reviewer or one of its teams, or a review by the reviewer. `foundBy`
 * alone is no evidence: the adapter marks every PR by another author it reads, the on-demand read
 * of `board link --pr` included.
 */
function selectedForReview(project: Project, fact: PrFacts): boolean {
  return requestedFrom(project, fact) !== undefined || (fact.ownReviews?.length ?? 0) > 0;
}

/**
 * Keeps the reviews task of `fact`, a PR read by a source of `project`, in step with it: ends an
 * active task when the PR is merged or closed, brings back a task the board ended when the PR is
 * open and found for review again, and creates the task of an open PR selected for review. A task
 * the operator archived stays archived, and every task stays as it is while `project` has no
 * reviews flow. Creation skips a PR any task links and a key any task
 * holds, so a key names one task on the board.
 */
export async function syncReviewTask(
  trx: Trx,
  project: Project,
  fact: PrFacts,
  at: string,
): Promise<void> {
  // Once the flow is removed its tasks stay as they are: a read that still carries the mark,
  // by a poll or by `task --refresh`, neither ends nor brings back a task.
  if (project.flows?.reviews === undefined) return;
  const number = String(fact.number);
  // Stable across discoveries: the store keeps one task per (project, tracker kind, tracker id).
  const trackerId = `${fact.repo.toLowerCase()}#${number}`;
  const task = await trx
    .selectFrom('task')
    .selectAll()
    .where('project', '=', project.id)
    .where('tracker_kind', '=', 'pr')
    .where('tracker_id', '=', trackerId)
    .executeTakeFirst();
  if (task !== undefined) {
    if (task.membership !== 'archived') {
      // The column stays: a reviews task never enters Done, it leaves the board.
      if (fact.state !== 'open')
        await archiveTask(trx, { task, reason: 'done', actor: 'system', at });
      return;
    }
    if (
      task.archive_reason !== 'done' ||
      task.manual_exclude === 1 ||
      fact.state !== 'open' ||
      fact.foundBy !== 'review'
    )
      return;
    await trx
      .updateTable('task')
      .set({ membership: 'active', archive_reason: null, last_change_at: taskChangeAt(at) })
      .where('id', '=', task.id)
      .execute();
    await emit(trx, 'task_added', task.project, task.id, at, {
      column: task.column,
      repo: fact.repo,
      pr: fact.number,
      reopened: true,
    });
    return;
  }
  if (fact.foundBy !== 'review' || fact.state !== 'open' || !selectedForReview(project, fact))
    return;
  const linked = await trx
    .selectFrom('link')
    .select('id')
    .where('entity', '=', 'pr')
    .where(sql<boolean>`lower(repo) = ${fact.repo.toLowerCase()}`)
    .where('number', '=', fact.number)
    .where('banned', '=', 0)
    .executeTakeFirst();
  if (linked !== undefined) return;
  const repo =
    repoSlugs(project).find((slug) => slug.toLowerCase() === fact.repo.toLowerCase()) ?? fact.repo;
  const key = `${repo}#${number}`;
  const held = await trx
    .selectFrom('task')
    .select('id')
    .where(sql<boolean>`lower(key) = ${key.toLowerCase()}`)
    .executeTakeFirst();
  if (held !== undefined) return;
  const inserted = await trx
    .insertInto('task')
    .values({
      project: project.id,
      tracker_kind: 'pr',
      tracker_id: trackerId,
      key,
      flow: 'reviews',
      membership: 'active',
      archive_reason: null,
      column: START_COLUMN,
      shadow_column: modeOf(project, 'reviews') === 'shadow' ? START_COLUMN : null,
      created_at: at,
      manual_include: 0,
      manual_exclude: 0,
      last_change_at: at,
      terminal_at: null,
      archive_slot_at: null,
    })
    .returning(['id'])
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('link')
    .values({
      task_id: inserted.id,
      entity: 'pr',
      repo: fact.repo,
      number: fact.number,
      pr_state: 'active',
      session_id: null,
      role: null,
      source: 'review',
      banned: 0,
      created_at: at,
      ticket_key: null,
      pr_open: 1,
      reopen_hidden_at: null,
    })
    .execute();
  const from = requestedFrom(project, fact);
  await emit(trx, 'task_added', project.id, inserted.id, at, {
    column: START,
    repo: fact.repo,
    pr: fact.number,
    foundBy: 'review',
    ...(from === undefined ? {} : { requestedFrom: from }),
  });
  await emit(trx, 'link_added', project.id, inserted.id, at, {
    entity: 'pr',
    repo: fact.repo,
    pr: fact.number,
    state: 'active',
    source: 'review',
    facts: fact,
  });
}

/**
 * Moves the shadow column of reviews task `task` where the round rules place it, journaled as
 * `task_shadow_moved`. Writes nothing while `project` has no reviews flow, the task has no PR
 * link or a readable snapshot of it, its GitHub source is blind, the read carries no round facts,
 * the rules hold, the column is unchanged, or the PR is merged or closed: the sync ends that task
 * before the dispatcher sees it. A withdrawn request moves the shadow column to Done and archives
 * nothing. No turn opens: the agent owns every task and no round runs yet.
 */
export async function shadowReviewTask(
  trx: Trx,
  task: Row<'task'>,
  project: Project,
  blind: (source: string) => boolean,
  at: Date,
): Promise<void> {
  const ours = oursOf(project);
  const flow = project.flows?.reviews;
  if (ours === undefined || flow === undefined) return;
  const link = await taskPr(trx, task.id);
  if (link === null || blind(prSourceId(project.id, link.repo))) return;
  const snapshot = await trx
    .selectFrom('pr_snapshot')
    .select('detail')
    .where(sql<boolean>`lower(repo) = ${link.repo.toLowerCase()}`)
    .where('number', '=', link.number)
    .executeTakeFirst();
  const pr = parsePr(snapshot?.detail);
  const facts = pr === null ? null : reviewsFacts(pr, ours);
  if (facts === null) return;
  const placement = reviewsPlacement(facts, {
    roundOnNewHeadAfterApprove: flow.roundOnNewHeadAfterApprove,
    owner: 'agent',
    roundRunning: false,
  });
  const { column: to, reason } = placement;
  const from: AnyColumnId = task.shadow_column ?? task.column;
  if (to === null || reason === null || reason === 'merged' || reason === 'closed' || to === from)
    return;
  await emit(trx, 'task_shadow_moved', task.project, task.id, at.toISOString(), {
    from,
    to,
    reason,
  });
  // The store types a column as a dev column; `writeTaskColumn` checks it is a reviews column.
  await writeTaskColumn(trx, task, { shadow_column: to as ColumnId });
}
