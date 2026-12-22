import { columnOrchestrator, type Config } from '@spur-board/contracts';
import { sql } from 'kysely';
import { modeOf } from '../domain/flows.ts';
import { ourRequestEvents, reviewsPlacement, roundStarter } from '../domain/reviews-rules.ts';
import type { Row } from '../store/schema.ts';
import { latest, type Trx } from './board-utils.ts';
import { blindSources } from './dispatch.ts';
import { reviewSummary, storedRounds, type StatusReview } from './review-reports.ts';
import { oursOf, readReviewsPr, reviewsRoundHeld, visitTurn } from './review-rounds.ts';
import {
  placementOptions,
  reviewsRoundRefusals,
  reviewsView,
  workedColumn,
} from './review-tasks.ts';

// What a `status.get` row carries only for a reviews task. Read from the stored facts by the rules
// the dispatcher and `task.get` use; it writes nothing.

type Project = Config['projects'][number];

/**
 * When `task` entered its worked column: the later of `enteredAt`, the last entry into its real
 * column, when that is the worked one, and in shadow mode its last shadow move there; else its
 * creation.
 */
async function workedSince(
  trx: Trx,
  task: Row<'task'>,
  project: Project,
  enteredAt: string | undefined,
): Promise<string> {
  const column = workedColumn(task, project);
  const real = column === task.column ? enteredAt : undefined;
  const shadow =
    modeOf(project, 'reviews') === 'shadow'
      ? await trx
          .selectFrom('event')
          .select('at')
          .where('task_id', '=', task.id)
          .where('kind', '=', 'task_shadow_moved')
          .where(sql<boolean>`json_extract(payload, '$.to') = ${column}`)
          .orderBy('id', 'desc')
          .executeTakeFirst()
      : undefined;
  return latest([real, shadow?.at]) ?? task.created_at;
}

/**
 * When the due round of reviews task `task` became due: the opening of its open untaken turn,
 * followed back through the visit's untaken turns a push closed and replaced at the same time.
 * With no such turn, `enteredAt` when no orchestrator is bound, else null: the next dispatch opens
 * the turn. `turns` are the task's `agent-review` turns, oldest first.
 */
function roundDueSince(
  task: Row<'task'>,
  turns: readonly Row<'turn'>[],
  ctx: { config: Config; enteredAt: string },
): string | null {
  const untaken = turns.filter(
    (turn) => turn.epoch === task.column_epoch && turn.acked_at === null,
  );
  let since = untaken.findLast((turn) => turn.closed_at === null)?.created_at;
  if (since === undefined)
    return columnOrchestrator(ctx.config, task.project, 'agent-review') === 'none'
      ? ctx.enteredAt
      : null;
  for (const turn of untaken.toReversed()) if (turn.closed_at === since) since = turn.created_at;
  return since;
}

/** Where the review of reviews task `task` stands; `ctx` as in `reviewFields`. */
async function statusReview(
  trx: Trx,
  task: Row<'task'>,
  project: Project,
  ctx: FieldsContext,
): Promise<StatusReview> {
  const on = modeOf(project, 'reviews') === 'on';
  const column = workedColumn(task, project);
  const stored = await storedRounds(trx, task.id, ctx.scoped ? project : undefined);
  const enteredAt = await workedSince(trx, task, project, ctx.enteredAt);
  const read = await readReviewsPr(trx, task, project, ctx.scoped);
  const facts = read?.facts ?? null;
  const ours = oursOf(project);
  // The requests do not follow who polled last, so they stay while the reviews are hidden.
  const requests =
    read?.hidden === true && read.pr !== null && ours !== undefined
      ? ourRequestEvents(read.pr, ours)
      : facts?.requestEvents;
  const turn = on ? await visitTurn(trx, task) : undefined;
  const open = turn?.closed_at === null ? turn : undefined;
  const roundRunning = open !== undefined && open.acked_at !== null;
  // A round the operator asked for needs no facts that make one due.
  const asked = open?.acked_at === null && open.started_by === 'operator';
  const placement =
    facts === null
      ? null
      : reviewsPlacement(
          facts,
          placementOptions(project, task, { roundRunning, inDone: column === 'done' }),
        );
  const factsDue =
    facts !== null &&
    placement?.reason === 'review_due' &&
    placement.column === column &&
    !roundRunning &&
    !(await reviewsRoundHeld(trx, task, facts))
      ? roundStarter(facts)
      : null;
  const due = factsDue ?? (asked ? 'operator' : null);
  const waitAfterMs = project.flows?.reviews?.waitAfterMs ?? 0;
  const agentDue = asked || (factsDue !== null && placement?.roundDue === true);
  const waits = on && agentDue && waitAfterMs > 0;
  const since = waits ? roundDueSince(task, stored.turns, { config: ctx.config, enteredAt }) : null;
  // Judged at the pull request's last read: while its source is blind no new wait appears.
  const seenAt = Math.min(ctx.at.getTime(), Date.parse(read?.observedAt ?? task.created_at));
  // Never scoped: `review.round` reads the row as it is, and no reason depends on a review.
  const refusals = await reviewsRoundRefusals(trx, task, project, {
    config: ctx.config,
    blind: await blindSources(trx, ctx.complete),
  });
  return {
    owner: task.review_owner,
    enteredAt,
    due,
    waitsSince: since !== null && seenAt - Date.parse(since) >= waitAfterMs ? since : null,
    ...reviewSummary(stored, task.review_owner, project, ctx.complete),
    requestedAt: requests?.find((event) => event.type === 'requested')?.at ?? null,
    reviewer: ours?.login ?? null,
    roundRefusals: refusals.map(({ reason }) => reason),
  };
}

interface FieldsContext {
  config: Config;
  /** Adds `review`. */
  detail: boolean;
  /** For an integration: hides the reviews another project's poll gave (`reviewsPr`). */
  scoped: boolean;
  at: Date;
  /** Each source's last complete poll. */
  complete: ReadonlyMap<string, string>;
  /** The last entry into the task's real column; undefined when the journal has none. */
  enteredAt: string | undefined;
}

/**
 * The fields only a reviews task has in its `status.get` row: its flow, the operator as its owner,
 * what `reviewsView` gives, and with detail where its review stands. Empty for a dev task.
 */
export async function reviewFields(trx: Trx, task: Row<'task'>, ctx: FieldsContext) {
  if (task.flow !== 'reviews') return {};
  const { flow } = task;
  const project = ctx.config.projects.find((entry) => entry.id === task.project);
  return {
    flow,
    ...(task.review_owner === 'operator' ? { reviewOwner: task.review_owner } : {}),
    ...(await reviewsView(trx, task, project)),
    ...(ctx.detail && project !== undefined
      ? { review: await statusReview(trx, task, project, ctx) }
      : {}),
  };
}
