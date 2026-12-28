import { COLUMN_IDS, GATE_REASONS, prSourceId, type Config } from '@spur-board/contracts';
import { sql } from 'kysely';
import { returnCauses } from '../domain/dispatch.ts';
import { modeOf } from '../domain/flows.ts';
import { countCycles } from '../domain/gates.ts';
import type { Row } from '../store/schema.ts';
import { emit, type Trx } from './board-utils.ts';
import {
  courseCounter,
  type CourseReplay,
  EXTERNAL_CAUSES,
  EXTERNAL_COUNTER,
  externalColumn,
  externalRound,
  externalReviewer,
  prFacts,
  raiseCourseDue,
  roundsSince,
} from './course-check.ts';
import { readStatusColumnEntries } from './status-views.ts';

// The Dev half of External Review's course count: the external change requests on new PR heads
// while the task is in Dev (`external_round`), recorded on each dispatcher pass.

type Task = Row<'task'>;
type Project = Config['projects'][number];

/**
 * While the task is in Dev with the dispatcher on and External Review's course check on, records
 * one `external_round` for each external change request on the open PR that came after the task
 * entered Dev, on a head not yet counted under External Review: by an earlier round or by a
 * return counted there, resets ignored, and not while the PR's GitHub source is `blind` (no
 * complete poll since the start, or blind).
 */
export async function recordExternalRounds(
  trx: Trx,
  input: {
    task: Task;
    project: Project;
    at: Date;
    blind: (source: string) => boolean;
    replay: () => Promise<CourseReplay>;
  },
): Promise<void> {
  const { task, project, at, blind } = input;
  if (!counting(task, project)) return;
  const pr = await prFacts(trx, task.id);
  const requests =
    pr?.state === 'open'
      ? pr.reviews.filter(
          (review) =>
            review.state === 'changes_requested' &&
            externalReviewer(pr, project.operatorGithubLogin, review.reviewer),
        )
      : [];
  if (pr === null || requests.length === 0 || blind(prSourceId(project.id, pr.repo))) return;
  // The Dev-entry cutoff first: a request older than the visit needs no PR history.
  const [entry] = await readStatusColumnEntries(trx, new Set([task.project]), task.id);
  const entered = Date.parse(entry?.at ?? task.created_at);
  const after = requests
    .filter((review) => Date.parse(review.submittedAt) > entered)
    .sort(
      (left, right) =>
        Date.parse(left.submittedAt) - Date.parse(right.submittedAt) ||
        left.reviewer.localeCompare(right.reviewer),
    );
  if (after.length === 0) return;
  const replay = await input.replay();
  const counted = replay.externalHeads;
  for (const review of after) {
    const head = review.commitSha.toLowerCase();
    if (counted.has(head)) continue;
    counted.add(head);
    await emit(trx, 'external_round', task.project, task.id, at.toISOString(), {
      repo: pr.repo,
      pr: pr.number,
      head,
      reviewer: review.reviewer,
    });
    // The newest journal entry: the replay this pass reuses ends with it.
    replay.course.push(externalRound({ reviewer: review.reviewer, head }, project));
  }
}

/** The columns a return from External Review can go to: every column left of it. */
const LEFT_OF_EXTERNAL = COLUMN_IDS.slice(0, COLUMN_IDS.indexOf(EXTERNAL_COUNTER));

/** Gate reasons that give a return a cause its cycle limit counts (`countCycles`). */
const COUNTED_GATE = GATE_REASONS.filter(
  (reason) =>
    countCycles(
      returnCauses([reason], false).map((cause) => ({
        kind: 'return' as const,
        column: EXTERNAL_COUNTER,
        causes: [cause] as const,
      })),
      EXTERNAL_COUNTER,
      Infinity,
    ).count > 0,
);

/**
 * Whether the task's journal may hold a round External Review's counter takes (`courseCounter`):
 * an `external_round`, a move whose gate holds an external cause (`EXTERNAL_CAUSES`) from any
 * column, or a left move from External Review with a counted cause: its executor's (a block) or a
 * counted gate reason (`COUNTED_GATE`). A push-only return (`no_submit_on_head`) counts nowhere
 * and matches nothing. A superset of the counted entries: a move it lets through only costs a
 * replay, and none it drops can count. Without one the deferred raise reads no PR history. One
 * row at most, through the event task index.
 */
export async function mayCount(trx: Trx, taskId: number): Promise<boolean> {
  const row = await trx
    .selectFrom('event')
    .select('id')
    .where('task_id', '=', taskId)
    .where(
      sql<boolean>`(kind = 'external_round' or (kind = 'task_moved' and (exists (select 1 from json_each(event.payload, '$.gate') where value in (select value from json_each(${JSON.stringify(EXTERNAL_CAUSES)}))) or (json_extract(payload, '$.from') = ${EXTERNAL_COUNTER} and json_extract(payload, '$.to') in (select value from json_each(${JSON.stringify(LEFT_OF_EXTERNAL)})) and (json_extract(payload, '$.block') is not null or exists (select 1 from json_each(event.payload, '$.gate') where value in (select value from json_each(${JSON.stringify(COUNTED_GATE)}))))))))`,
    )
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/** Whether External Review counts the task's Dev rounds: dispatcher on, in Dev, its check on. */
function counting(task: Task, project: Project): boolean {
  const external = externalColumn(project);
  return (
    modeOf(project, task.flow) === 'on' &&
    task.column === 'dev' &&
    external !== undefined &&
    external.courseCheck > 0
  );
}

/**
 * Raises External Review's course check of a task in Dev once its rounds since the last check
 * reach its `courseCheck`, returns alone included: a check a return reached while another item
 * held the task. The dispatcher calls it only in a pass that leaves the task unheld in Dev, after
 * its decision, so completion and every other move go first. Returns whether it raised.
 */
export async function raiseDeferredCourseCheck(
  trx: Trx,
  input: {
    task: Task;
    project: Project;
    config: Config;
    at: Date;
    replay: () => Promise<CourseReplay>;
  },
): Promise<boolean> {
  const { task, project, config, at } = input;
  if (!(await deferredCourseDue(trx, input))) return false;
  const counter = courseCounter({ kind: 'external_round' }, project);
  const replay = await input.replay();
  return (await raiseCourseDue(trx, { task, project, config, at, counter, replay })) !== null;
}

/**
 * Whether External Review's course check of a task in Dev is due, read without raising it:
 * `raiseDeferredCourseCheck` raises it in a dispatcher pass that leaves the task unheld in Dev.
 */
export async function deferredCourseDue(
  trx: Trx,
  input: { task: Task; project: Project; replay: () => Promise<CourseReplay> },
): Promise<boolean> {
  const { task, project } = input;
  if (!counting(task, project) || !(await mayCount(trx, task.id))) return false;
  const counter = courseCounter({ kind: 'external_round' }, project);
  const threshold = project.columns.find((column) => column.id === counter)?.courseCheck ?? 0;
  return threshold > 0 && roundsSince((await input.replay()).course, counter).length >= threshold;
}
