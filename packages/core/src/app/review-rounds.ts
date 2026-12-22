import {
  columnOrchestrator,
  parseActorId,
  type ActorId,
  type Config,
  type FlowId,
  type PrFacts,
  type RoundRefusal,
} from '@spur-board/contracts';
import { sql } from 'kysely';
import {
  reviewsFacts,
  roundSettled,
  type Ours,
  type ReviewsFacts,
} from '../domain/reviews-rules.ts';
import type { Row } from '../store/schema.ts';
import type { Trx } from './board-utils.ts';
import { acceptedReport, REVIEW_COLUMN, reviewsPr, taskReports } from './review-reports.ts';

// The review rounds of a reviews task as the dispatcher, the operator's actions and the inbox read
// them: the round facts of its pull request, the turn of the current visit, a cancellation the
// orchestrator has not confirmed, what keeps a round from starting, and which tasks hold the PR.

type Project = Config['projects'][number];

/** The ID of turn `turnId` as callers see it. */
export const turnRef = (turnId: number) => `T${String(turnId)}`;

/**
 * Who "us" is in `project`'s reviews flow: its reviewer login, by default the operator's, and its
 * teams; undefined without the flow.
 */
export function oursOf(project: Project): Ours | undefined {
  const flow = project.flows?.reviews;
  if (flow === undefined) return undefined;
  return { login: flow.reviewerLogin ?? project.operatorGithubLogin, teams: flow.teams };
}

/** The tasks of `flow` in `project`, not archived, that a PR link not removed ties to the PR. */
export function tasksWithPr(
  trx: Trx,
  pr: { project: string; flow: FlowId; repo: string; number: number },
): Promise<Row<'task'>[]> {
  return trx
    .selectFrom('task')
    .innerJoin('link', 'link.task_id', 'task.id')
    .selectAll('task')
    .distinct()
    .where('task.project', '=', pr.project)
    .where('task.flow', '=', pr.flow)
    .where('task.membership', '!=', 'archived')
    .where('link.entity', '=', 'pr')
    .where(sql<boolean>`lower(link.repo) = ${pr.repo.toLowerCase()}`)
    .where('link.number', '=', pr.number)
    .where('link.banned', '=', 0)
    .orderBy('task.id')
    .execute();
}

/** The tasks of the other flow that hold a PR linked to `task`, as `task.get --why` names them. */
export async function otherFlowTasks(trx: Trx, task: Row<'task'>) {
  const flow: FlowId = task.flow === 'reviews' ? 'dev' : 'reviews';
  const links = await trx
    .selectFrom('link')
    .select(['repo', 'number'])
    .where('task_id', '=', task.id)
    .where('entity', '=', 'pr')
    .where('banned', '=', 0)
    .orderBy('id')
    .execute();
  const alsoOn: { task: string; text: string }[] = [];
  for (const { repo, number } of links) {
    if (repo === null || number === null) continue;
    for (const { key } of await tasksWithPr(trx, { project: task.project, flow, repo, number }))
      alsoOn.push({
        task: key,
        text: `PR ${repo}#${String(number)} is also on the ${flow} task ${key}`,
      });
  }
  return alsoOn.length === 0 ? {} : { alsoOn };
}

/** Whether a dev task on the board holds `pr`, the PR of a reviews task of `project`. */
export async function onDevTask(
  trx: Trx,
  project: Project,
  pr: { repo: string; number: number },
): Promise<boolean> {
  const { repo, number } = pr;
  return (await tasksWithPr(trx, { project: project.id, flow: 'dev', repo, number })).length > 0;
}

/**
 * The round facts of `pr`, the pull request of reviews task `task`, with its accepted report; for
 * a task the operator reviews also with its late ones and the time of their latest take-over, its
 * latest `review_taken_over` in the journal, which is never pruned. Null when `pr` carries no round
 * facts.
 */
export async function roundFacts(
  trx: Trx,
  task: Row<'task'>,
  pr: PrFacts,
  ours: Ours,
): Promise<ReviewsFacts | null> {
  const accepted = await acceptedReport(trx, task.id);
  if (task.review_owner === 'agent') return reviewsFacts(pr, ours, accepted);
  const facts = reviewsFacts(pr, ours, accepted, await taskReports(trx, task.id));
  const taken = await trx
    .selectFrom('event')
    .select('at')
    .where('task_id', '=', task.id)
    .where('kind', '=', 'review_taken_over')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  return facts === null || taken === undefined ? facts : { ...facts, takenOverAt: taken.at };
}

/**
 * The pull request of reviews task `task`, its stored facts and their round facts (`roundFacts`);
 * null without a PR link. `pr` is null without a readable snapshot, `facts` also when it carries
 * no round facts. With `scoped`, for an integration, that is so too while the reviews of ours are
 * `hidden` (`reviewsPr`).
 */
export async function readReviewsPr(trx: Trx, task: Row<'task'>, project: Project, scoped = false) {
  const read = await reviewsPr(trx, task.id, scoped ? project : undefined);
  if (read === null) return null;
  const { pr } = read;
  const ours = oursOf(project);
  const facts: ReviewsFacts | null =
    pr === null || ours === undefined ? null : await roundFacts(trx, task, pr, ours);
  return { ...read, facts };
}

/** The newest turn of `task`'s current visit, closed or not. */
export async function visitTurn(trx: Trx, task: Row<'task'>) {
  return trx
    .selectFrom('turn')
    .selectAll()
    .where('task_id', '=', task.id)
    .where('column', '=', task.column)
    .where('epoch', '=', task.column_epoch)
    .orderBy('id', 'desc')
    .executeTakeFirst();
}

/**
 * Whether the next round of reviews task `task` waits: a turn of its current visit was submitted,
 * and `facts` show neither a review of ours since that turn opened nor a request to us since it
 * closed. A submit with no posted review thus opens no turn until a new request or a round the
 * operator asks for.
 */
export async function reviewsRoundHeld(
  trx: Trx,
  task: Row<'task'>,
  facts: ReviewsFacts,
): Promise<boolean> {
  const turn = await visitTurn(trx, task);
  if (turn?.closed_reason !== 'submitted' || turn.closed_at === null) return false;
  return !roundSettled(facts, { openedAt: turn.created_at, closedAt: turn.closed_at });
}

/** Whether `turn` was cancelled and nobody has confirmed yet that its reviewer stopped. */
export const isCancelling = (
  turn: Pick<Row<'turn'>, 'closed_reason' | 'cancel_confirmed_at'>,
): boolean => turn.closed_reason === 'cancelled' && turn.cancel_confirmed_at === null;

/**
 * The turn of task `taskId` that waits for `review.cancelled`, as its ID, wherever the task is: its
 * reviewer may still run after the task left Review.
 */
export async function cancellingTurn(trx: Trx, taskId: number): Promise<string | undefined> {
  const turn = await trx
    .selectFrom('turn')
    .select('id')
    .where('task_id', '=', taskId)
    .where('closed_reason', '=', 'cancelled')
    .where('cancel_confirmed_at', 'is', null)
    .orderBy('id', 'desc')
    .executeTakeFirst();
  return turn === undefined ? undefined : turnRef(turn.id);
}

/** One reason `review.round` refuses a task, with the hint it answers. */
export interface Refusal {
  reason: RoundRefusal;
  hint: string;
}

/** The refusal of the operator's actions while the stop of cancelled `turn` is not confirmed. */
export const cancellingRefusal = (turn: string): Refusal => ({
  reason: 'cancelling',
  hint: `Turn ${turn} is cancelled and its reviewer is not confirmed stopped; wait until the orchestrator runs \`board review cancelled ${turn}\`.`,
});

export const SHADOW_REFUSAL: Refusal = {
  reason: 'shadow',
  hint: 'The reviews flow of this project is in shadow mode, which opens no turn; set flows.reviews.mode to on and restart the daemon.',
};

export const sourceRefusal = (repo: string): Refusal => ({
  reason: 'source_unreadable',
  hint: `The GitHub source of ${repo} is blind or not read yet in this daemon run; read \`board status\` and try again after its next complete poll.`,
});

/**
 * Every reason no round can start on the pull request with round facts `facts`, the one to name
 * first; a draft counts only while the pull request is open. `onDevTask`: the task is in Done and a
 * dev task holds the pull request.
 */
export function roundRefusals(
  facts: ReviewsFacts | null,
  { orchestrated, onDevTask }: { orchestrated: boolean; onDevTask: boolean },
): Refusal[] {
  const refusals: Refusal[] = [];
  if (facts === null)
    refusals.push({
      reason: 'facts_unread',
      hint: 'The Board has not read the review facts of the pull request yet; try again after its next poll.',
    });
  else if (facts.state !== 'open')
    refusals.push({
      reason: 'pr_ended',
      hint: `The pull request is ${facts.state}; a round needs an open pull request.`,
    });
  else if (facts.draft)
    refusals.push({
      reason: 'draft',
      hint: 'The pull request is a draft; start the round once it is ready for review.',
    });
  if (!orchestrated)
    refusals.push({
      reason: 'no_orchestrator',
      hint: 'No orchestrator is bound to agent-review; set flows.reviews.orchestrator and restart the daemon.',
    });
  if (onDevTask)
    refusals.push({
      reason: 'dev_task',
      hint: 'A dev task holds the pull request, so this task stays in Done; unlink the pull request there first.',
    });
  return refusals;
}

/** The hint of the first of `roundRefusals`; null when a round can start. */
export const roundBlocked = (...args: Parameters<typeof roundRefusals>): string | null =>
  roundRefusals(...args)[0]?.hint ?? null;

/**
 * The cancelled turns the caller's Spur project must confirm, as `inbox.get` lists them: those of
 * `projects` whose `agent-review` it orchestrates, whatever the column and membership of the task.
 */
export async function inboxCancellations(
  trx: Trx,
  config: Config,
  projects: ReadonlySet<string>,
  actor: ActorId,
) {
  const caller = parseActorId(actor);
  if (caller?.actor !== 'agent') return {};
  const orchestrated = [...projects].filter(
    (id) => columnOrchestrator(config, id, REVIEW_COLUMN) === caller.actorRef.project,
  );
  if (orchestrated.length === 0) return {};
  const turns = await trx
    .selectFrom('turn')
    .innerJoin('task', 'task.id', 'turn.task_id')
    .select(['turn.id', 'turn.head_sha', 'task.key'])
    .where('task.project', 'in', orchestrated)
    .where('turn.closed_reason', '=', 'cancelled')
    .where('turn.cancel_confirmed_at', 'is', null)
    .orderBy('turn.id')
    .execute();
  if (turns.length === 0) return {};
  // The key of a reviews task is its pull request.
  return {
    cancellations: turns.map((turn) => ({
      turn: turnRef(turn.id),
      task: turn.key,
      pr: turn.key,
      head: turn.head_sha,
    })),
  };
}
