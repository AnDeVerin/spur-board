import {
  prSourceId,
  type AnyColumnId,
  type ColumnId,
  type Config,
  type PrFacts,
} from '@spur-board/contracts';
import { sql } from 'kysely';
import {
  namesReview,
  reviewOrigin,
  type NamedReport,
  type RoundReport,
} from '../domain/reviews-rules.ts';
import type { Row } from '../store/schema.ts';
import { parsePr, taskPr, type Trx } from './board-utils.ts';

// The stored review round reports (`review.report`) as the round rules and `task.get` read them,
// and how they agree with the reviews GitHub shows.

const REVIEW: AnyColumnId = 'agent-review';
/**
 * The column of a review round as the store takes it: the store types the column of a task and of
 * a turn as a dev column.
 */
export const REVIEW_COLUMN = REVIEW as ColumnId;

/**
 * The pull request link of reviews task `taskId`, its stored facts, null without a readable
 * snapshot, and when the pull request was last read; null without a link.
 */
export async function reviewsPr(trx: Trx, taskId: number) {
  const link = await taskPr(trx, taskId);
  if (link === null) return null;
  const snapshot = await trx
    .selectFrom('pr_snapshot')
    .select(['detail', 'observed_at'])
    .where(sql<boolean>`lower(repo) = ${link.repo.toLowerCase()}`)
    .where('number', '=', link.number)
    .executeTakeFirst();
  return { link, pr: parsePr(snapshot?.detail), observedAt: snapshot?.observed_at ?? null };
}

/** The newest accepted report of the task, which the round rules read; a late one never counts. */
export async function acceptedReport(trx: Trx, taskId: number): Promise<RoundReport | undefined> {
  const row = await trx
    .selectFrom('review_report')
    .innerJoin('turn', 'turn.id', 'review_report.turn_id')
    .selectAll('review_report')
    .where('turn.task_id', '=', taskId)
    .where('review_report.late', '=', 0)
    .orderBy('review_report.id', 'desc')
    .executeTakeFirst();
  if (row === undefined) return undefined;
  return {
    verdict: row.verdict,
    reviewId: row.review_id,
    commitSha: row.reported_sha,
    at: row.reported_at,
  };
}

/** Every report of the task, the accepted one of a turn after its late ones. */
async function reportRows(trx: Trx, taskId: number): Promise<Row<'review_report'>[]> {
  return trx
    .selectFrom('review_report')
    .innerJoin('turn', 'turn.id', 'review_report.turn_id')
    .selectAll('review_report')
    .where('turn.task_id', '=', taskId)
    .orderBy('review_report.late', 'desc')
    .orderBy('review_report.id')
    .execute();
}

const namedReport = (row: Row<'review_report'>): NamedReport => ({
  reviewId: row.review_id,
  late: row.late === 1,
});

/** The reviews the task's reports name, late ones included. */
export async function taskReports(trx: Trx, taskId: number): Promise<NamedReport[]> {
  return (await reportRows(trx, taskId)).map(namedReport);
}

type OwnReview = NonNullable<PrFacts['ownReviews']>[number];

/**
 * The rounds of reviews task `taskId` as stored: its `agent-review` turns, oldest first, the
 * report each shows (the accepted one, else its newest late one), its pull request as read, and
 * whose review a review of ours is (`reviewOrigin`).
 */
async function storedRounds(trx: Trx, taskId: number) {
  const turns = await trx
    .selectFrom('turn')
    .selectAll()
    .where('task_id', '=', taskId)
    .where('column', '=', REVIEW_COLUMN)
    .orderBy('id')
    .execute();
  const rows = await reportRows(trx, taskId);
  const reports = rows.map(namedReport);
  const running = turns.find((turn) => turn.acked_at !== null && turn.closed_at === null);
  return {
    turns,
    // The last row of a turn is the one shown.
    shown: new Map<number, Row<'review_report'>>(rows.map((row) => [row.turn_id, row])),
    read: await reviewsPr(trx, taskId),
    originOf: (review: OwnReview) => reviewOrigin(review, reports, running?.created_at ?? null),
  };
}

/** The web URL of the reported review: as read, else built from its number, else null. */
function reviewUrl(reviewId: string | null, read: Awaited<ReturnType<typeof reviewsPr>>) {
  if (reviewId === null || read === null) return null;
  const url = read.pr?.ownReviews?.find((review) => namesReview(reviewId, review))?.url;
  if (url !== undefined) return url;
  return /^\d+$/.test(reviewId)
    ? `https://github.com/${read.link.repo}/pull/${String(read.link.number)}#pullrequestreview-${reviewId}`
    : null;
}

/**
 * The review rounds of reviews task `taskId`, oldest first: each `agent-review` turn with its
 * accepted report, else its newest late one, and between them each verdict of the operator, a
 * review of ours no report names and no running round awaits. A comment is no verdict.
 */
export async function taskRounds(trx: Trx, taskId: number) {
  const { turns, shown, read, originOf } = await storedRounds(trx, taskId);
  const rounds = turns.map((turn, index) => {
    const report = shown.get(turn.id);
    return {
      kind: 'round' as const,
      number: index + 1,
      turn: `T${String(turn.id)}`,
      head: turn.head_sha,
      startedBy: turn.started_by,
      startedAt: turn.created_at,
      endedAt: turn.closed_at,
      outcome: turn.closed_reason,
      report:
        report === undefined
          ? null
          : {
              verdict: report.verdict,
              sha: report.reported_sha,
              p1: report.p1,
              p2: report.p2,
              p3: report.p3,
              note: report.note,
              reviewId: report.review_id,
              url: reviewUrl(report.review_id, read),
              late: report.late === 1,
              at: report.reported_at,
            },
    };
  });
  const own = (read?.pr?.ownReviews ?? []).flatMap((review) => {
    const { state, commitSha, submittedAt, url } = review;
    if (state === 'commented' || originOf(review) !== 'operator') return [];
    const head = commitSha.toLowerCase();
    return [{ kind: 'own_review' as const, state, head, at: submittedAt, url: url ?? null }];
  });
  const time = (entry: (typeof rounds)[number] | (typeof own)[number]) =>
    Date.parse(entry.kind === 'round' ? entry.startedAt : entry.at);
  return [...rounds, ...own].sort((a, b) => time(a) - time(b));
}

/**
 * Where the reports of reviews task `taskId` of `project` and the reviews GitHub shows disagree at
 * `at`; `complete` holds each source's last complete poll. The operator items of #962 read it;
 * nothing does yet.
 * - `unreported`: verdicts of ours the running round still awaits a report of, `waitAfterMs` or
 *   more after they were submitted; none when it is 0.
 * - `missing`: the shown report of a round that names a review GitHub does not show on the
 *   reported commit. Only once a complete poll started at or after the report and the pull
 *   request was read since: complete polls skip one already seen merged or closed.
 * Both are empty while the stored facts carry no reviews of ours.
 */
export async function reviewGaps(
  trx: Trx,
  taskId: number,
  ctx: {
    project: Config['projects'][number];
    at: Date;
    complete: ReadonlyMap<string, string>;
  },
): Promise<{ unreported: OwnReview[]; missing: Row<'review_report'>[] }> {
  const { project, at, complete } = ctx;
  const { shown, read, originOf } = await storedRounds(trx, taskId);
  const ownReviews = read?.pr?.ownReviews;
  if (read === null || ownReviews === undefined) return { unreported: [], missing: [] };
  const waitAfterMs = project.flows?.reviews?.waitAfterMs ?? 0;
  const unreported = ownReviews.filter(
    (review) =>
      waitAfterMs > 0 &&
      review.state !== 'commented' &&
      originOf(review) === 'awaited' &&
      at.getTime() - Date.parse(review.submittedAt) >= waitAfterMs,
  );
  const polledAt = complete.get(prSourceId(project.id, read.link.repo));
  const readSince = (time: string) =>
    [polledAt, read.observedAt].every(
      (seen) => seen != null && Date.parse(seen) >= Date.parse(time),
    );
  const missing = [...shown.values()].filter(
    ({ verdict, review_id: id, reported_sha: sha, reported_at: reportedAt }) =>
      verdict !== 'skipped' &&
      id !== null &&
      readSince(reportedAt) &&
      !ownReviews.some(
        (review) => namesReview(id, review) && review.commitSha.toLowerCase() === sha,
      ),
  );
  return { unreported, missing };
}
