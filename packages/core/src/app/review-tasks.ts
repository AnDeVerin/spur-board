import {
  repoSlugs,
  type AnyColumnId,
  type ColumnId,
  type Config,
  type PrFacts,
} from '@spur-board/contracts';
import { sql } from 'kysely';
import { modeOf } from '../domain/flows.ts';
import { archiveTask } from './archive.ts';
import { emit, taskChangeAt, type Trx } from './board-utils.ts';

// The reviews task of a pull request found for review: created on the first open read, ended
// when the pull request merges or closes, and back when it reopens. The tracker never knows it.

/**
 * The column a reviews task starts in. The store types a task's column as a dev column; this is
 * the one place a reviews column is written into it.
 */
const START: AnyColumnId = 'agent-review';
const START_COLUMN = START as ColumnId;

type Project = Config['projects'][number];

/** The reviewer request that found the PR: the flow's reviewer login or one of its teams. */
function requestedFrom(project: Project, fact: PrFacts) {
  const flow = project.flows?.reviews;
  if (flow === undefined) return undefined;
  const login = (flow.reviewerLogin ?? project.operatorGithubLogin).toLowerCase();
  const teams = new Set(flow.teams.map((team) => team.toLowerCase()));
  for (const request of fact.reviewRequests) {
    if (request.kind === undefined || request.id === undefined) continue;
    const id = request.id.toLowerCase();
    if (request.kind === 'team' ? teams.has(id) : id === login)
      return { kind: request.kind, id: request.id };
  }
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
