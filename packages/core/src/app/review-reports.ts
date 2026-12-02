import type { AnyColumnId, ColumnId } from '@spur-board/contracts';
import { sql } from 'kysely';
import { namesReview, type RoundReport } from '../domain/reviews-rules.ts';
import type { Row } from '../store/schema.ts';
import { parsePr, taskPr, type Trx } from './board-utils.ts';

// The stored review round reports (`review.report`) as the round rules and `task.get` read them.

const REVIEW: AnyColumnId = 'agent-review';
/**
 * The column of a review round as the store takes it: the store types the column of a task and of
 * a turn as a dev column.
 */
export const REVIEW_COLUMN = REVIEW as ColumnId;

/**
 * The pull request link of reviews task `taskId` and its stored facts, null without a readable
 * snapshot; null without a link.
 */
export async function reviewsPr(trx: Trx, taskId: number) {
  const link = await taskPr(trx, taskId);
  if (link === null) return null;
  const snapshot = await trx
    .selectFrom('pr_snapshot')
    .select('detail')
    .where(sql<boolean>`lower(repo) = ${link.repo.toLowerCase()}`)
    .where('number', '=', link.number)
    .executeTakeFirst();
  return { link, pr: parsePr(snapshot?.detail) };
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
 * accepted report, else its newest late one.
 */
export async function taskRounds(trx: Trx, taskId: number) {
  const turns = await trx
    .selectFrom('turn')
    .selectAll()
    .where('task_id', '=', taskId)
    .where('column', '=', REVIEW_COLUMN)
    .orderBy('id')
    .execute();
  // Late reports first, then the accepted one, so the last row of a turn is the one shown.
  const rows = await trx
    .selectFrom('review_report')
    .innerJoin('turn', 'turn.id', 'review_report.turn_id')
    .selectAll('review_report')
    .where('turn.task_id', '=', taskId)
    .orderBy('review_report.late', 'desc')
    .orderBy('review_report.id')
    .execute();
  const shown = new Map<number, Row<'review_report'>>(rows.map((row) => [row.turn_id, row]));
  const read = shown.size === 0 ? null : await reviewsPr(trx, taskId);
  return turns.map((turn, index) => {
    const report = shown.get(turn.id);
    return {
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
}
