import type { Config, PrPoller } from '@spur-board/contracts';
import { modeOf } from '../domain/flows.ts';
import type { Row } from '../store/schema.ts';
import { emit, taskView, type Trx } from './board-utils.ts';
import { CommandError, type Mutation } from './commands.ts';
import { dispatchTasks } from './dispatch.ts';
import { enqueueReviewsLine } from './outbox.ts';
import { REVIEW_COLUMN, reviewsPr } from './review-reports.ts';
import { pollTaskPr, type SubmitPrepared } from './submissions.ts';
import { current, taskById, turnById, turnVisitTarget } from './turn-commands.ts';
import { closeTurns } from './turns.ts';

type Report = Mutation<'review.report', SubmitPrepared>;
type Input = Parameters<Report['run']>[1];

/** The rule the report breaks, as a per-call hint; undefined for a consistent one. */
function contradiction({ verdict, reviewId, p1, p2, p3 }: Input): string | undefined {
  if (verdict === 'skipped')
    return p1 + p2 + p3 > 0 ? 'A skipped report needs p1, p2 and p3 all 0.' : undefined;
  if (reviewId === undefined)
    return `A report with verdict ${verdict} needs the id of the review on GitHub.`;
  if (verdict === 'approve')
    return p1 + p2 > 0 ? 'An approve report needs p1 0 and p2 0.' : undefined;
  return p1 + p2 === 0 ? 'A request_changes report needs p1 or p2 above 0.' : undefined;
}

/** The reports of `turn` that say the same as `input`, whatever their idempotency key. */
async function sameReports(trx: Trx, turn: Row<'turn'>, input: Input) {
  const rows = await trx
    .selectFrom('review_report')
    .selectAll()
    .where('turn_id', '=', turn.id)
    .execute();
  return rows.filter(
    (row) =>
      row.reported_sha === input.sha &&
      row.verdict === input.verdict &&
      row.review_id === (input.reviewId ?? null) &&
      row.p1 === input.p1 &&
      row.p2 === input.p2 &&
      row.p3 === input.p3 &&
      row.note === (input.note ?? null),
  );
}

/**
 * The number of the round `turn` opened: its place among the task's `agent-review` turns, oldest
 * first, as `taskReviews` numbers `rounds[]`.
 */
async function roundOf(trx: Trx, turn: Row<'turn'>): Promise<number> {
  const { count } = await trx
    .selectFrom('turn')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('task_id', '=', turn.task_id)
    .where('column', '=', REVIEW_COLUMN)
    .where('id', '<=', turn.id)
    .executeTakeFirstOrThrow();
  return count;
}

/**
 * The feed line of a stored report: `Review (<round>) on <sha7>: <verdict>.`, with the counts
 * above 0 in brackets before the period and ` Late report.` after it for a late one.
 */
function reportLine(line: {
  round: number;
  sha: string;
  verdict: string;
  p1: number;
  p2: number;
  p3: number;
  late: boolean;
}): string {
  const counts = (
    [
      ['P1', line.p1],
      ['P2', line.p2],
      ['P3', line.p3],
    ] as const
  )
    .filter(([, count]) => count > 0)
    .map(([name, count]) => `${name} ${String(count)}`);
  const found = counts.length > 0 ? ` (${counts.join(', ')})` : '';
  const head = `Review (${String(line.round)}) on ${line.sha.slice(0, 7)}: ${line.verdict}${found}.`;
  return line.late ? `${head} Late report.` : head;
}

/**
 * `review.report`: the session that took an `agent-review` turn reports its round. A consistent
 * report of the holder is always stored, never refused for what changed since: a throw would roll
 * it back. It is accepted only while the turn is open in the current visit, the flow runs, the task
 * is not archived and the sha is the board's head of the pull request; then the turn closes
 * `submitted` and the round rules place the task with it. Any other is late and moves nothing. The
 * same content again adds nothing, unless the stored one is late and this one is accepted. Each
 * stored report writes one feed line, late or not, without its note or the turn id (`reportLine`),
 * unless `slack.feedLines.reviewReport` is false.
 */
export function createReviewReportMutation(deps: {
  config: Config;
  /** Read at call time: the adapter runner starts after the registry and may be absent. */
  prPoller?: (() => PrPoller['pollPr'] | undefined) | undefined;
  completeSince: ReadonlyMap<string, string>;
}): Report {
  const { config, prPoller, completeSince } = deps;
  return {
    id: 'review.report',
    resolveTargets: (trx, input) => turnVisitTarget(trx, input.turn),
    // Refreshes the stored head for the holder of an open turn. A failed poll refuses nothing: the
    // stored head then decides.
    async prepare(db, input, actor) {
      const turn = await turnById(db, input.turn);
      if (
        turn?.acked_by !== actor ||
        turn.column !== REVIEW_COLUMN ||
        contradiction(input) !== undefined
      )
        return { kind: 'skipped' };
      const task = await taskById(db, turn.task_id);
      if (task.membership === 'archived' || !current(turn, task)) return { kind: 'skipped' };
      return pollTaskPr(db, task, prPoller?.());
    },
    async run(trx, input, ctx) {
      const turn = await turnById(trx, input.turn);
      if (turn === undefined) throw new CommandError('not_found', 'Check the turn ID.');
      if (turn.column !== REVIEW_COLUMN)
        throw new CommandError(
          'report_invalid',
          `Turn ${input.turn} is a ${turn.column} turn; submit or return it instead.`,
        );
      if (turn.acked_by !== ctx.actor)
        throw new CommandError(
          'not_turn_taker',
          turn.acked_by !== null
            ? `Turn ${input.turn} was taken by another session; only that session can report it.`
            : turn.closed_at === null
              ? `Take turn ${input.turn} with \`board inbox ack ${input.turn}\` first.`
              : `Turn ${input.turn} closed before anyone took it; read your open turns with \`board inbox\`.`,
        );
      const broken = contradiction(input);
      if (broken !== undefined) throw new CommandError('report_invalid', broken);
      const task = await taskById(trx, turn.task_id);
      const head = (await reviewsPr(trx, task.id))?.pr?.headSha.toLowerCase() ?? null;
      const result = async (late: boolean) => ({
        task: taskView(await taskById(trx, task.id)),
        turn: input.turn,
        sha: input.sha,
        verdict: input.verdict,
        late,
        closed: (await turnById(trx, input.turn))?.closed_at !== null,
        head,
      });
      const same = await sameReports(trx, turn, input);
      if (same.some((row) => row.late === 0)) return result(false);
      const project = config.projects.find((entry) => entry.id === task.project);
      const accepted =
        current(turn, task) &&
        task.membership !== 'archived' &&
        project !== undefined &&
        modeOf(project, 'reviews') === 'on' &&
        head === input.sha;
      if (!accepted && same.length > 0) return result(true);
      const report = await trx
        .insertInto('review_report')
        .values({
          turn_id: turn.id,
          verdict: input.verdict,
          review_id: input.reviewId ?? null,
          p1: input.p1,
          p2: input.p2,
          p3: input.p3,
          note: input.note ?? null,
          reported_sha: input.sha,
          late: accepted ? 0 : 1,
          author: ctx.actor,
          reported_at: ctx.at,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const at = new Date(ctx.at);
      if (accepted) await closeTurns(trx, { taskId: task.id, reason: 'submitted', at });
      const { turn: id, sha, verdict, p1, p2, p3, reviewId, note } = input;
      await emit(
        trx,
        'review_reported',
        task.project,
        task.id,
        ctx.at,
        {
          turn: id,
          sha,
          verdict,
          p1,
          p2,
          p3,
          late: !accepted,
          ...(reviewId === undefined ? {} : { reviewId }),
          ...(note === undefined ? {} : { note }),
        },
        ctx.actor,
      );
      await enqueueReviewsLine(trx, {
        task,
        line: 'reviewReport',
        anchor: `report:${String(report.id)}`,
        text: reportLine({
          round: await roundOf(trx, turn),
          sha,
          verdict,
          p1,
          p2,
          p3,
          late: !accepted,
        }),
        config,
        at,
      });
      if (accepted)
        await dispatchTasks(trx, [task.id], {
          config,
          at,
          complete: completeSince,
          actor: ctx.actor,
        });
      return result(!accepted);
    },
  };
}
