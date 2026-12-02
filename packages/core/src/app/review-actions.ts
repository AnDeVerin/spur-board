import { prSourceId, type Config } from '@spur-board/contracts';
import { modeOf } from '../domain/flows.ts';
import type { Row } from '../store/schema.ts';
import { taskTarget } from './blocks.ts';
import { emit, taskView, type Trx } from './board-utils.ts';
import { CommandError, type CommandContext, type Mutation } from './commands.ts';
import { blindSources, dispatchTasks } from './dispatch.ts';
import { closeTurnNotification } from './doorbells.ts';
import { storedKey } from './membership.ts';
import { REVIEW_COLUMN, reviewsPr } from './review-reports.ts';
import { cancellingTurn, isCancelling, turnRef } from './review-rounds.ts';
import { reviewsRoundBlocked, workedColumn } from './review-tasks.ts';
import { taskById, turnById, turnVisitTarget } from './turn-commands.ts';
import { ringCancelledHolder } from './turn-waits.ts';
import { closeTurns } from './turns.ts';

// The operator's actions on a reviews task, `review.take` and `review.round`, and the
// orchestrator's `review.cancelled`. They write the owner, the queued round and the cancellation;
// the dispatcher pass after them alone places the task and opens turns.

const notAllowed = (hint: string) => new CommandError('review_not_allowed', hint);

/** The unclosed turn of `taskId`: at most one. */
async function unclosedTurn(trx: Trx, taskId: number): Promise<Row<'turn'> | undefined> {
  return trx
    .selectFrom('turn')
    .selectAll()
    .where('task_id', '=', taskId)
    .where('closed_at', 'is', null)
    .executeTakeFirst();
}

export function createReviewActions(deps: {
  config: Config;
  completeSince: ReadonlyMap<string, string>;
}) {
  const { config, completeSince } = deps;

  /** The refusals the operator's actions share, in order: not found, archived, flow, cancelling. */
  async function actionable(trx: Trx, input: string) {
    const key = storedKey(config, input);
    const task = await trx.selectFrom('task').selectAll().where('key', '=', key).executeTakeFirst();
    if (task === undefined) throw new CommandError('not_found', 'Check the task key.');
    if (task.membership === 'archived')
      throw new CommandError('task_archived', `Task ${key} is archived.`);
    const project = config.projects.find((entry) => entry.id === task.project);
    if (task.flow !== 'reviews' || project?.flows?.reviews === undefined)
      throw notAllowed(
        `${key} is not a task of a running reviews flow; only a review request can be taken over or get a round.`,
      );
    const cancelling = await cancellingTurn(trx, task.id);
    if (cancelling !== undefined)
      throw notAllowed(
        `Turn ${cancelling} is cancelled and its reviewer is not confirmed stopped; wait until the orchestrator runs \`board review cancelled ${cancelling}\`.`,
      );
    return { task, project };
  }

  async function settle(trx: Trx, taskId: number, ctx: CommandContext) {
    await dispatchTasks(trx, [taskId], {
      config,
      at: new Date(ctx.at),
      complete: completeSince,
      actor: ctx.actor,
    });
    return taskView(await taskById(trx, taskId));
  }

  const take: Mutation<'review.take'> = {
    id: 'review.take',
    resolveTargets: (trx, input) => taskTarget(trx, storedKey(config, input.task)),
    async run(trx, input, ctx) {
      const { task, project } = await actionable(trx, input.task);
      const at = new Date(ctx.at);
      const open = await unclosedTurn(trx, task.id);
      // In Done it counts again: it is later than the exit that ended the task.
      const ended = workedColumn(task, project) === 'done';
      if (task.review_owner === 'operator' && open === undefined && !ended)
        return { task: taskView(task), cancelled: null };
      await trx
        .updateTable('task')
        .set({ review_owner: 'operator', round_queued: 0 })
        .where('id', '=', task.id)
        .execute();
      const taken = open?.acked_at === null ? undefined : open;
      const cancelled = taken === undefined ? null : turnRef(taken.id);
      // The holder must stop its reviewer; nobody works an untaken turn, so it only moves on.
      if (taken !== undefined) {
        await closeTurns(trx, { taskId: task.id, reason: 'cancelled', at, actor: ctx.actor });
        await ringCancelledHolder(trx, taken, at);
      } else await closeTurns(trx, { taskId: task.id, reason: 'moved', at });
      await emit(
        trx,
        'review_taken_over',
        task.project,
        task.id,
        ctx.at,
        { reason: input.reason, ...(cancelled === null ? {} : { turn: cancelled }) },
        ctx.actor,
      );
      return { task: await settle(trx, task.id, ctx), cancelled };
    },
  };

  const round: Mutation<'review.round'> = {
    id: 'review.round',
    resolveTargets: (trx, input) => taskTarget(trx, storedKey(config, input.task)),
    async run(trx, input, ctx) {
      const { task, project } = await actionable(trx, input.task);
      if (modeOf(project, 'reviews') === 'shadow')
        throw notAllowed(
          'The reviews flow of this project is in shadow mode, which opens no turn; set flows.reviews.mode to on and restart the daemon.',
        );
      const pr = await reviewsPr(trx, task.id);
      const blind = await blindSources(trx, completeSince);
      if (pr !== null && blind(prSourceId(project.id, pr.link.repo)))
        throw notAllowed(
          `The GitHub source of ${pr.link.repo} is blind or not read yet in this daemon run; read \`board status\` and try again after its next complete poll.`,
        );
      const blocked = await reviewsRoundBlocked(trx, task, project, config);
      if (blocked !== null) throw notAllowed(blocked);
      const open = await unclosedTurn(trx, task.id);
      const running = open !== undefined && open.acked_at !== null;
      // An untaken turn is the round already; one round at most waits behind a running one.
      if (open !== undefined && (!running || task.round_queued === 1))
        return { task: taskView(task), turn: turnRef(open.id), queued: running };
      await trx
        .updateTable('task')
        .set({ review_owner: 'agent', round_queued: 1 })
        .where('id', '=', task.id)
        .execute();
      await emit(
        trx,
        'review_round_requested',
        task.project,
        task.id,
        ctx.at,
        { queued: running, ...(running ? { turn: turnRef(open.id) } : {}) },
        ctx.actor,
      );
      const view = await settle(trx, task.id, ctx);
      const turn = await unclosedTurn(trx, task.id);
      if (turn === undefined) throw new Error(`no review round opened on ${task.key}`);
      return { task: view, turn: turnRef(turn.id), queued: running };
    },
  };

  const cancelled: Mutation<'review.cancelled'> = {
    id: 'review.cancelled',
    resolveTargets: (trx, input) => turnVisitTarget(trx, input.turn),
    async run(trx, input, ctx) {
      const turn = await turnById(trx, input.turn);
      if (turn === undefined) throw new CommandError('not_found', 'Check the turn ID.');
      if (turn.column !== REVIEW_COLUMN || turn.closed_reason !== 'cancelled')
        throw notAllowed(
          `Turn ${input.turn} was not cancelled, so there is nothing to confirm; read your open turns with \`board inbox\`.`,
        );
      const task = await taskById(trx, turn.task_id);
      if (!isCancelling(turn)) return { task: taskView(task), turn: input.turn };
      await trx
        .updateTable('turn')
        .set({ cancel_confirmed_at: ctx.at })
        .where('id', '=', turn.id)
        .execute();
      // A stop ring not sent yet has nothing left to say.
      await closeTurnNotification(trx, turn.id, new Date(ctx.at));
      await emit(
        trx,
        'review_cancel_confirmed',
        task.project,
        task.id,
        ctx.at,
        { turn: input.turn },
        ctx.actor,
      );
      return { task: await settle(trx, task.id, ctx), turn: input.turn };
    },
  };

  return { take, round, cancelled };
}
