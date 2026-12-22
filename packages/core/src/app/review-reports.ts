import { prSourceId, type AnyColumnId, type ColumnId, type Config } from '@spur-board/contracts';
import type { statusOutputSchema } from '@spur-board/contracts/browser';
import { sql } from 'kysely';
import type { z } from 'zod';
import {
  namedOnlyLate,
  namesReview,
  reviewOrigin,
  withReport,
  type NamedReport,
  type OwnReview,
  type RoundReport,
} from '../domain/reviews-rules.ts';
import type { Row } from '../store/schema.ts';
import { parsePr, taskPr, type Trx } from './board-utils.ts';

// The stored review round reports (`review.report`) as the round rules and `task.get` read them,
// and how they agree with the reviews GitHub shows.

/** The `review` object of a `status.get` row. */
export type StatusReview = NonNullable<
  z.output<typeof statusOutputSchema>['tasks'][number]['review']
>;

type Project = Config['projects'][number];

const REVIEW: AnyColumnId = 'agent-review';
/**
 * The column of a review round as the store takes it: the store types the column of a task and of
 * a turn as a dev column.
 */
export const REVIEW_COLUMN = REVIEW as ColumnId;

/**
 * The pull request link of reviews task `taskId`, its stored facts, null without a readable
 * snapshot, and when the pull request was last read; null without a link.
 *
 * `ownReviews` of the facts are the reviews by the reviewer of the project that polled the pull
 * request last. With `reader`, the task's project as an integration reads it, they are left out
 * and `hidden` is set when a source of another project did: a caller must then claim nothing that
 * a missing list would only suggest.
 */
export async function reviewsPr(trx: Trx, taskId: number, reader?: Project) {
  const link = await taskPr(trx, taskId);
  if (link === null) return null;
  const snapshot = await trx
    .selectFrom('pr_snapshot')
    .select(['detail', 'observed_at', 'source'])
    .where(sql<boolean>`lower(repo) = ${link.repo.toLowerCase()}`)
    .where('number', '=', link.number)
    .executeTakeFirst();
  const pr = parsePr(snapshot?.detail);
  const hidden =
    reader !== undefined &&
    snapshot !== undefined &&
    snapshot.source !== prSourceId(reader.id, link.repo);
  if (hidden && pr !== null) delete pr.ownReviews;
  return { link, pr, observedAt: snapshot?.observed_at ?? null, hidden };
}

const roundReport = (row: Row<'review_report'>): RoundReport => ({
  verdict: row.verdict,
  reviewId: row.review_id,
  commitSha: row.reported_sha,
  at: row.reported_at,
});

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
  return row === undefined ? undefined : roundReport(row);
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

/**
 * When `turn` was first taken: its first `turn_taken` in the journal, which is never pruned. A
 * takeover rewrites `acked_at`. A turn with no such event counts from its opening.
 */
async function firstTake(trx: Trx, turn: Row<'turn'>): Promise<string> {
  const taken = await trx
    .selectFrom('event')
    .select('event.at')
    .where('event.task_id', '=', turn.task_id)
    .where('event.kind', '=', 'turn_taken')
    .where(sql<boolean>`json_extract(event.payload, '$.turn') = ${`T${String(turn.id)}`}`)
    .orderBy('event.id')
    .executeTakeFirst();
  return taken?.at ?? turn.created_at;
}

/**
 * The rounds of reviews task `taskId` as stored: its `agent-review` turns, oldest first, every
 * report, the one each turn shows (the accepted one, else its newest late one), its pull request
 * as read (`reviewsPr`, with `reader`), and whose review a review of ours is (`reviewOrigin`).
 */
export async function storedRounds(trx: Trx, taskId: number, reader?: Project) {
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
  const since = running === undefined ? null : await firstTake(trx, running);
  return {
    turns,
    rows,
    // The last row of a turn is the one shown.
    shown: new Map<number, Row<'review_report'>>(rows.map((row) => [row.turn_id, row])),
    read: await reviewsPr(trx, taskId, reader),
    originOf: (review: OwnReview) => reviewOrigin(review, reports, since),
  };
}

type StoredRounds = Awaited<ReturnType<typeof storedRounds>>;

/** The web URL of the reported review: as read, else built from its number, else null. */
function reviewUrl(reviewId: string | null, read: StoredRounds['read']) {
  if (reviewId === null || read === null) return null;
  const url = read.pr?.ownReviews?.find((review) => namesReview(reviewId, review))?.url;
  if (url !== undefined) return url;
  return /^\d+$/.test(reviewId)
    ? `https://github.com/${read.link.repo}/pull/${String(read.link.number)}#pullrequestreview-${reviewId}`
    : null;
}

/**
 * Our verdicts on GitHub the running round has not reported, the earliest first: one fact for the
 * round of `task.get` and, after its wait, for the stalled-review item. A comment is no verdict.
 */
function awaitedReviews({ read, originOf }: StoredRounds) {
  return (read?.pr?.ownReviews ?? [])
    .flatMap((review) =>
      review.state !== 'commented' && originOf(review) === 'awaited'
        ? [{ ...review, state: review.state }]
        : [],
    )
    .sort((left, right) => Date.parse(left.submittedAt) - Date.parse(right.submittedAt));
}

/** A verdict of ours as `task.get` shows it. */
const reviewView = <State extends string>(review: Omit<OwnReview, 'state'> & { state: State }) => ({
  state: review.state,
  head: review.commitSha.toLowerCase(),
  at: review.submittedAt,
  url: review.url ?? null,
});

/**
 * What `task.get` lists of reviews task `taskId`, both oldest first. `rounds`: each `agent-review`
 * turn with its accepted report, else its newest late one, and for the running one the earliest
 * review it has not reported. `boardOnly`: the report names a review GitHub does not show
 * (`unshownReports`); left out when `project` left the config. `postedAt`: when the review it names
 * was submitted, once GitHub shows it (`shownReview`). `ownReviews`: of the reviews of ours
 * in the facts, only the operator's verdicts, which no report names and no running round awaits. A
 * comment is no verdict. `missingRounds`: the numbers of the rounds whose reports the
 * `review-missing:` items name (`missingReports`), each once; left out when `project` left the
 * config. With `scoped`, for an integration, `boardOnly`, `postedAt`, `unreported`, `ownReviews` and
 * `missingRounds` are left out while the reviews of ours are hidden (`reviewsPr`).
 */
export async function taskReviews(
  trx: Trx,
  taskId: number,
  project: Project | undefined,
  complete: ReadonlyMap<string, string>,
  scoped = false,
) {
  const stored = await storedRounds(trx, taskId, scoped ? project : undefined);
  const { turns, shown, read, originOf } = stored;
  const judged = read?.hidden === true ? undefined : project;
  const unshown = judged && unshownReports(stored, judged, complete);
  const missing = judged && missingReports(stored, judged, complete);
  const [awaited] = awaitedReviews(stored);
  const rounds = turns.map((turn, index) => {
    const report = shown.get(turn.id);
    const posted = report && shownReview(report, read?.pr?.ownReviews ?? []);
    const running = turn.acked_at !== null && turn.closed_at === null;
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
              ...(report.late === 1 && turn.closed_reason === 'cancelled'
                ? { text: 'posted before the stop reached the reviewer' }
                : {}),
              at: report.reported_at,
              ...(unshown === undefined ? {} : { boardOnly: unshown.includes(report) }),
              ...(posted === undefined ? {} : { postedAt: posted.submittedAt }),
            },
      ...(running && awaited !== undefined ? { unreported: reviewView(awaited) } : {}),
    };
  });
  const ownReviews = (read?.pr?.ownReviews ?? []).flatMap((review) => {
    const { state } = review;
    if (state === 'commented' || originOf(review) !== 'operator') return [];
    return [reviewView({ ...review, state })];
  });
  const missingRounds =
    missing &&
    turns.flatMap((turn, index) =>
      missing.some((report) => report.turn_id === turn.id) ? [index + 1] : [],
    );
  return {
    rounds,
    ...(read?.hidden === true ? {} : { ownReviews }),
    ...(missingRounds === undefined ? {} : { missingRounds }),
  };
}

/**
 * Whether the review of ours submitted at `submittedAt` with `state` on the pull request of reviews
 * task `taskId` is the operator's: the stored facts carry it, no report names it and no running
 * round awaits its report. While a cancelled round is not confirmed it may still be the agent's: the
 * caller checks `cancellingTurn`.
 */
export async function isOperatorReview(
  trx: Trx,
  taskId: number,
  { state, submittedAt }: Pick<OwnReview, 'state' | 'submittedAt'>,
): Promise<boolean> {
  const { read, originOf } = await storedRounds(trx, taskId);
  const review = read?.pr?.ownReviews?.find(
    (entry) => entry.state === state && entry.submittedAt === submittedAt,
  );
  return review !== undefined && originOf(review) === 'operator';
}

/** The review of `ownReviews` that `row` names by its id, on whatever commit GitHub shows it. */
const shownReview = (
  { review_id: id }: Row<'review_report'>,
  ownReviews: readonly OwnReview[],
): OwnReview | undefined =>
  id === null ? undefined : ownReviews.find((review) => namesReview(id, review));

/**
 * The reports, late ones included, that name a review GitHub does not show; `complete` holds each
 * source's last complete poll. Only once a complete poll started at or after the report and the pull
 * request was read since: complete polls skip one already seen merged or closed. None while the
 * stored facts carry no reviews of ours.
 */
function unshownReports(
  { rows, read }: StoredRounds,
  project: Project,
  complete: ReadonlyMap<string, string>,
): Row<'review_report'>[] {
  const ownReviews = read?.pr?.ownReviews;
  if (read === null || ownReviews === undefined) return [];
  const polledAt = complete.get(prSourceId(project.id, read.link.repo));
  const readSince = (time: string) =>
    [polledAt, read.observedAt].every(
      (seen) => seen != null && Date.parse(seen) >= Date.parse(time),
    );
  return rows.filter(
    (row) =>
      row.verdict !== 'skipped' &&
      row.review_id !== null &&
      readSince(row.reported_at) &&
      shownReview(row, ownReviews) === undefined,
  );
}

/**
 * The newest taken round of `stored`, numbered as `taskReviews` numbers it, our newest verdict, and
 * whether it is on another commit than the head. A skip, a comment and a review the running round
 * awaits are no verdict. Accepted reports stand for their reviews (`withReport`, given no head) on
 * the commit they were reported for, wherever GitHub shows them: unlike placement, which takes
 * GitHub's commit when it is the head, a review GitHub carried to the head reads `headMoved` here.
 * A late report counts only as the review GitHub shows, and not at all on a task the operator
 * reviews (`namedOnlyLate`); on the agent's, one whose review GitHub does not show is given while
 * there is no other verdict. A verdict any report names is the agent's. Its findings and
 * `boardOnly` come from the report that names it, a skip only when no other does; `boardOnly`: that
 * report is unshown (`unshownReports`), which a skip never is. While the reviews of ours are hidden
 * (`reviewsPr`) only the reports give a verdict, and `boardOnly` is false.
 */
export function reviewSummary(
  stored: StoredRounds,
  owner: Row<'task'>['review_owner'],
  project: Project,
  complete: ReadonlyMap<string, string>,
): Pick<StatusReview, 'round' | 'headMoved' | 'verdict'> {
  const { turns, rows, shown, read, originOf } = stored;
  const ownReviews = read?.pr?.ownReviews ?? [];
  const names = (row: Row<'review_report'>, review: OwnReview) =>
    row.review_id !== null && namesReview(row.review_id, review);
  const verdictRows = rows.filter((row) => row.verdict !== 'skipped');
  const reports = owner === 'operator' ? rows.map(namedReport) : [];
  let reviews: readonly OwnReview[] = ownReviews.filter(
    (review) => !namedOnlyLate(review, reports),
  );
  for (const row of verdictRows.filter(({ late }) => late === 0))
    reviews = withReport(reviews, roundReport(row));
  const unshownLate = verdictRows.findLast(
    (row) =>
      owner === 'agent' &&
      row.late === 1 &&
      shown.get(row.turn_id) === row &&
      !ownReviews.some((review) => names(row, review)),
  );
  const newest =
    reviews.findLast((review) => review.state !== 'commented' && originOf(review) !== 'awaited') ??
    (unshownLate && withReport([], roundReport(unshownLate))[0]);
  const taken = turns.findLastIndex((turn) => turn.acked_at !== null) + 1;
  const round = taken === 0 ? null : taken;
  if (newest === undefined || newest.state === 'commented')
    return { round, headMoved: false, verdict: null };
  const { state } = newest;
  const head = read?.pr?.headSha.toLowerCase();
  const headMoved = head !== undefined && newest.commitSha.toLowerCase() !== head;
  // The accepted report that names it, else the newest late one; a skip only when no other names it.
  const report =
    verdictRows.findLast((row) => names(row, newest)) ?? rows.findLast((row) => names(row, newest));
  if (report === undefined) {
    const verdict = { state, by: 'operator', findings: null, boardOnly: false } as const;
    return { round, headMoved, verdict };
  }
  const { p1, p2, p3 } = report;
  const boardOnly = unshownReports(stored, project, complete).includes(report);
  return {
    round,
    headMoved,
    verdict: { state, by: 'agent', findings: { p1, p2, p3 }, boardOnly },
  };
}

/**
 * Where the reports of reviews task `taskId` of `project` and the reviews GitHub shows disagree at
 * `at`; `complete` holds each source's last complete poll. The stalled-review items read it
 * (`reviewItems`); `status.get` reads the unshown reports through `reviewSummary`.
 * - `unreported`: verdicts of ours the running round still awaits a report of (`awaitedReviews`),
 *   `waitAfterMs` or more after they were submitted; none when it is 0.
 * - `missing`: the unshown reports, one per reported id (`missingReports`); `task.get` gives
 *   their rounds as `missingRounds`.
 * Both are empty while the stored facts carry no reviews of ours.
 */
export async function reviewGaps(
  trx: Trx,
  taskId: number,
  ctx: {
    project: Project;
    at: Date;
    complete: ReadonlyMap<string, string>;
  },
): Promise<{ unreported: OwnReview[]; missing: Row<'review_report'>[] }> {
  const { project, at, complete } = ctx;
  const stored = await storedRounds(trx, taskId);
  const waitAfterMs = project.flows?.reviews?.waitAfterMs ?? 0;
  const unreported = awaitedReviews(stored).filter(
    (review) => waitAfterMs > 0 && at.getTime() - Date.parse(review.submittedAt) >= waitAfterMs,
  );
  return { unreported, missing: missingReports(stored, project, complete) };
}

/**
 * The unshown reports (`unshownReports`), one per reported id: of several reports of one id the
 * last stays, the accepted one if any. A review no read shows cannot tell that a node id and a
 * number name it alike.
 */
function missingReports(
  stored: StoredRounds,
  project: Project,
  complete: ReadonlyMap<string, string>,
): Row<'review_report'>[] {
  const unshown = unshownReports(stored, project, complete);
  return unshown.filter(
    (row, index) => !unshown.slice(index + 1).some((later) => later.review_id === row.review_id),
  );
}
