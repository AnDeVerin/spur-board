import {
  isSessionSource,
  COLUMNS,
  COLUMN_IDS,
  TODO_GROUP_COLUMN_IDS,
  DISPATCHER_MODES,
  approvalRuleOf,
  isExternalAuthor,
  mirrorSourceId,
  readyMirrorOf,
  parseActorId,
  prSourceId,
  trackerSourceId,
  eventPayloadSchemas,
  type ActorId,
  type ColumnId,
  type Config,
  type DispatcherMode,
  type FlowId,
  type GateReason,
  type MarkColumnId,
  type MoveReason,
  type PrFacts,
  type ReadinessState,
  repoSlugs,
  repoSettings,
  SPUR_SOURCE_ID,
} from '@spur-board/contracts';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  describeCompletion as describeDomainCompletion,
  dispatch,
  dispatchHolds,
  mirrorPlacement,
  returnCauses,
  turnExecutor,
  turnReason,
} from '../domain/dispatch.ts';
import { flowOf, flowsOf, modeOf } from '../domain/flows.ts';
import { syncNoticeColumns } from './column-notices.ts';
import { countCycles, type GateMark } from '../domain/gates.ts';
import { parseJson, toJson } from '../store/json.ts';
import type { Row } from '../store/schema.ts';
import {
  emit,
  latest,
  mergedTicket,
  newestMergeAt,
  parsePr,
  pastReopenFloor,
  projectForSource,
  taskMergedPr,
  taskPr,
  taskChangeAt,
  ticketDone,
  type Trx,
} from './board-utils.ts';
import {
  courseCounter,
  courseKeyPrefix,
  type CourseReplay,
  cycleKeyPrefix,
  movesReplay,
  raiseCourseDue,
  replayOnce,
  shadowCourseCheck,
  uncounted,
} from './course-check.ts';
import {
  deferredCourseDue,
  raiseDeferredCourseCheck,
  recordExternalRounds,
} from './external-rounds.ts';
import { answerReturn } from './blocks.ts';
import { withUnconfirmedCancels } from './cancelled-checks.ts';
import { externalReviews } from '../domain/review-rule.ts';
import { storedReviewRule } from './review-rule.ts';
import { linkedSession } from './doorbells.ts';
import { CommandError } from './commands.ts';
import { raiseCycleLimit } from './fromYou.ts';
import { writeTaskColumn } from './task-column.ts';
import { headMismatchHint } from './submissions.ts';
import { dispatchReviewTask } from './review-tasks.ts';
import {
  carriedFeedback,
  closeTurns,
  editBaselines,
  isNewer,
  isNewerEdit,
  openTurn,
  recalledFeedback,
  sameHanded,
  turnFeedbackCursors,
} from './turns.ts';
import { readTaskSessionSources, sessionSourceOf, sessionUnseen } from './session-sources.ts';
import { projectsUsingSource, workerSources } from './session-sets.ts';

// The dispatcher applies the pure cascade of `domain/dispatch.ts` inside its caller's
// transaction. Event times and the complete-poll map come from the caller; task-change
// watermarks also sample the scan transaction's clock when accepting a relevant change.

type Task = Row<'task'>;
type Project = Config['projects'][number];
type DispatchInput = Parameters<typeof dispatch>[0];
type DispatchResult = ReturnType<typeof dispatch>;
type Handed = Parameters<typeof openTurn>[1]['handed'][number];

interface DispatchContext {
  config: Config;
  at: Date;
  /** Since when each source has had an effectively complete poll in this process. */
  complete: ReadonlyMap<string, string>;
  /** The actor whose operation runs this pass; absent for tick and observation. */
  actor?: ActorId | undefined;
}

const CURSOR_KEY = 'dispatcher_cursor';

/** Policy counterpart of readInput's mergedTicket qualification and dispatchTasks' scope. */
export function describeCompletion(project: Project) {
  const route = describeDomainCompletion();
  const done =
    project.tracker.type === 'jira'
      ? `a Jira status in ${JSON.stringify(project.tracker.doneStatuses)}`
      : 'GitHub status "closed"';
  return {
    ...route,
    text: `${route.text} A done ticket means ${done}. After a merge, a missing ticket or unconfirmed status holds dispatch. An open ticket resumes work without the merged PR only once it changed at or after the newest merge, in the tracker filter or for a manually included task; a ticket untouched since the merge stays unconfirmed, and dropped-filter evidence alone stays unconfirmed; when no merged PR has a stored merge time (facts from before the dispatcher), work resumes once the ticket, in filter or manually included, is observed open at or past the judged PR's last update plus the tracker interval. Only non-archived tasks are evaluated; eligible links must be unbanned and past the reopen floor. Missing or unreadable facts for a chosen or fallback PR hold evaluation. Cycle holds do not stop completion shortcuts. Dispatcher on applies moves; shadow computes only a shadow position.`,
  };
}

/** The `meta` key of a flow's last mode; dev keeps the key from before flows. */
const modeKey = (project: string, flow: FlowId) =>
  flow === 'dev' ? `dispatcher_mode:${project}` : `dispatcher_mode:${project}:${flow}`;
const cursorSchema = z.int().min(0);
const modeSchema = z.enum(DISPATCHER_MODES);

/** Columns whose submissions are marks: they last for their head across visits. */
const MARK_COLUMNS: readonly ColumnId[] = COLUMNS.filter((c) => c.marks).map((c) => c.id);

const isMarkColumn = (column: ColumnId): column is MarkColumnId => MARK_COLUMNS.includes(column);

/** Evidence that lasts for its head across visits. QA remains a submit. */
const HEAD_COLUMNS: readonly ColumnId[] = [...MARK_COLUMNS, 'qa'];

const indexOf = (column: ColumnId) => COLUMN_IDS.indexOf(column);

/**
 * Sets `voided_at` on the unvoided submits of `columns`. Review marks and QA submits are
 * not voided by an ordinary move; a new PR head voids them (`voidMarksOffHead`). A pending submit is never
 * voided here: it settles only when its hand-back turn opens, as confirmed, or as superseded by
 * a merge (`readPendingSubmit`), and counts as no mark until then.
 */
async function voidColumns(
  trx: Trx,
  taskId: number,
  columns: readonly ColumnId[],
  at: Date,
): Promise<void> {
  const voided = columns.filter((column) => !HEAD_COLUMNS.includes(column));
  if (voided.length === 0) return;
  await trx
    .updateTable('submission')
    .set({ voided_at: at.toISOString() })
    .where('task_id', '=', taskId)
    .where('voided_at', 'is', null)
    .where('pending_until', 'is', null)
    .where('column', 'in', voided)
    .execute();
}

/**
 * Sets `voided_at` on the unvoided Review/Product Review marks and QA submits of PR `repo#number` that are
 * not on `head`, for the PR's new head: a mark lasts only while its head stays the PR's head, so
 * a head that comes back to an earlier commit needs fresh marks. Marks made before submissions
 * recorded their PR count for the tasks linked to the PR. A pending mark is left to the
 * dispatcher, which hands it back with the new head (`readPendingSubmit`).
 */
export async function voidMarksOffHead(
  trx: Trx,
  input: { repo: string; number: number; head: string; at: string },
): Promise<void> {
  const repo = input.repo.toLowerCase();
  await trx
    .updateTable('submission')
    .set({ voided_at: input.at })
    .where('voided_at', 'is', null)
    .where('column', 'in', HEAD_COLUMNS)
    .where('pending_until', 'is', null)
    .where(sql<boolean>`lower(commit_sha) != ${input.head.toLowerCase()}`)
    .where((eb) =>
      eb.or([
        eb.and([eb(sql`lower(pr_repo)`, '=', repo), eb('pr_number', '=', input.number)]),
        eb.and([
          eb('pr_repo', 'is', null),
          eb(
            'task_id',
            'in',
            eb
              .selectFrom('link')
              .select('task_id')
              .where('entity', '=', 'pr')
              .where(sql<boolean>`lower(repo) = ${repo}`)
              .where('number', '=', input.number),
          ),
        ]),
      ]),
    )
    .execute();
}

/** Voids the submits of `to` and every column right of it, as a left move does. */
async function voidSubmits(trx: Trx, taskId: number, to: ColumnId, at: Date): Promise<void> {
  await voidColumns(
    trx,
    taskId,
    COLUMN_IDS.filter((column) => indexOf(column) >= indexOf(to)),
    at,
  );
}

/**
 * Moves a task left to `to` as a new visit: bumps `column_epoch` and `left_moves`, voids the
 * submits of `to` and right of it, closes its turns (`returned` for a `task.return` of `turn`,
 * else `moved`, named on `turn_closed` as `closedBy` when given) and journals `task_moved`. In `on` mode a counted return that reaches the
 * column's cycle limit raises its cycle-limit block; otherwise one that reaches the course check
 * of the column it counts under (`courseCounter`) raises that course check. Either holds the task, and
 * `limitReached` tells the dispatcher to stop the cascade.
 */
export async function moveLeft(
  trx: Trx,
  input: {
    task: Task;
    to: ColumnId;
    at: Date;
    actor: ActorId;
    config: Config;
    turn?: string;
    block?: string;
    reason?: MoveReason;
    gate?: readonly GateReason[];
    /** Number of review findings a return sends; journaled only when given. */
    findings?: number | undefined;
    closedBy?: ActorId | undefined;
  },
): Promise<{ task: Task; limitReached: boolean }> {
  const { task, to, at, actor, config, turn, block, reason, gate, findings, closedBy } = input;
  const moved = await writeTaskColumn(trx, task, {
    column: to,
    column_epoch: task.column_epoch + 1,
    left_moves: task.left_moves + 1,
    last_change_at: taskChangeAt(at.toISOString()),
  });
  await voidSubmits(trx, task.id, to, at);
  await closeTurns(trx, {
    taskId: task.id,
    reason: turn === undefined ? 'moved' : 'returned',
    at,
    actor: closedBy,
  });
  await emit(
    trx,
    'task_moved',
    task.project,
    task.id,
    at.toISOString(),
    {
      from: task.column,
      to,
      ...(turn === undefined ? {} : { turn }),
      ...(block === undefined ? {} : { block }),
      ...(reason === undefined ? {} : { reason }),
      ...(gate === undefined ? {} : { gate: [...gate] }),
      ...(findings === undefined ? {} : { findings }),
    },
    actor,
  );
  const project = config.projects.find((entry) => entry.id === task.project);
  const column = project?.columns.find((entry) => entry.id === task.column);
  if (
    project === undefined ||
    modeOf(project, task.flow) !== 'on' ||
    column === undefined ||
    uncounted(reason)
  )
    return { task: moved, limitReached: false };
  // The cycle limit counts returns alone. Its replay bounds the course count from above, so PR
  // history is read only for a course count that may reach its check.
  const bound = await movesReplay(trx, task.id, project);
  const cycle = countCycles(bound.cycle, task.column, Infinity).count;
  if (cycle >= column.cycleLimit) {
    await raiseCycleLimit(trx, { task: moved, column: task.column, at, config });
    return { task: moved, limitReached: true };
  }
  const course = await raiseCourseDue(trx, {
    task: moved,
    project,
    config,
    at,
    counter: courseCounter(
      {
        kind: 'return',
        column: task.column,
        causes: returnCauses(gate ?? [], block !== undefined),
      },
      project,
    ),
    bound,
  });
  return { task: moved, limitReached: course !== null };
}

/**
 * Applies a changed dispatcher mode of each flow of each project, as stored in `meta`. A first run
 * only stores the mode. A switch to `on` copies the shadow column of each task of the flow into its
 * column as a new visit; a switch to `shadow` closes the flow's unclosed turns. Turns either
 * switch closes record `mode_changed`. Either switch then clears the flow's shadow columns and
 * journals `dispatcher_mode_changed` with the flow. Tasks of other flows stay untouched. Then the
 * notify columns follow the modes and config (`syncNoticeColumns`).
 */
async function syncModes(trx: Trx, config: Config, at: Date): Promise<void> {
  for (const project of config.projects)
    for (const flow of flowsOf(project)) await syncMode(trx, project, flow, at);
  // After the moves of a switch to on, so the tasks they bring into a notify column ring nothing.
  await syncNoticeColumns(trx, config, at);
}

async function syncMode(trx: Trx, project: Project, flow: FlowId, at: Date): Promise<void> {
  const mode = modeOf(project, flow);
  const key = modeKey(project.id, flow);
  const row = await trx
    .selectFrom('meta')
    .select('value')
    .where('key', '=', key)
    .executeTakeFirst();
  const stored: DispatcherMode | undefined =
    row === undefined ? undefined : parseJson(modeSchema, row.value);
  if (stored === mode) return;
  await trx
    .insertInto('meta')
    .values({ key, value: toJson(modeSchema, mode) })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value: toJson(modeSchema, mode) }))
    .execute();
  if (stored === undefined) return;
  if (mode === 'on') {
    const tasks = await trx
      .selectFrom('task')
      .selectAll()
      .where('project', '=', project.id)
      .where('flow', '=', flow)
      .where('membership', '!=', 'archived')
      .where('shadow_column', 'is not', null)
      .whereRef('shadow_column', '!=', 'column')
      .orderBy('id')
      .execute();
    for (const task of tasks) {
      if (task.shadow_column === null) continue;
      await writeTaskColumn(trx, task, {
        column: task.shadow_column,
        column_epoch: task.column_epoch + 1,
        last_change_at: taskChangeAt(at.toISOString()),
      });
      await closeTurns(trx, { taskId: task.id, reason: 'mode_changed', at });
      await emit(trx, 'task_moved', task.project, task.id, at.toISOString(), {
        from: task.column,
        to: task.shadow_column,
        reason: 'mode_changed',
      });
    }
  } else {
    // Shadow mode hands out no turns, so a turn left from `on` must not move the real column.
    const open = await trx
      .selectFrom('turn')
      .innerJoin('task', 'task.id', 'turn.task_id')
      .select('turn.task_id')
      .distinct()
      .where('task.project', '=', project.id)
      .where('task.flow', '=', flow)
      .where('turn.closed_at', 'is', null)
      .orderBy('turn.task_id')
      .execute();
    for (const { task_id } of open)
      await closeTurns(trx, { taskId: task_id, reason: 'mode_changed', at });
  }
  await trx
    .updateTable('task')
    .set({ shadow_column: null })
    .where('project', '=', project.id)
    .where('flow', '=', flow)
    .where('shadow_column', 'is not', null)
    .execute();
  await emit(trx, 'dispatcher_mode_changed', project.id, null, at.toISOString(), {
    from: stored,
    to: mode,
    flow,
  });
}

/** Whether work on the task started: an eligible open linked PR or a live linked worker. */
async function workStartedOn(trx: Trx, taskId: number): Promise<boolean> {
  const openPr = await trx
    .selectFrom('link')
    .select('id')
    .where('task_id', '=', taskId)
    .where('entity', '=', 'pr')
    .where('banned', '=', 0)
    .where('pr_open', '=', 1)
    .where(pastReopenFloor)
    .executeTakeFirst();
  return openPr !== undefined || (await linkedSession(trx, taskId, 'worker')) !== undefined;
}

/** Put the task in a fresh visit of a Todo-group column and close its turns. */
async function placeInTodoGroup(
  trx: Trx,
  task: Task,
  project: Project | undefined,
  to: ColumnId,
  at: Date,
): Promise<void> {
  const shadow = project !== undefined && modeOf(project, task.flow) === 'shadow';
  await writeTaskColumn(trx, task, {
    column: to,
    shadow_column: task.shadow_column === null && !shadow ? null : to,
    column_epoch: task.column_epoch + 1,
    last_change_at: taskChangeAt(at.toISOString()),
  });
  await closeTurns(trx, { taskId: task.id, reason: 'moved', at });
}

/** Place idle work in a fresh real-column visit after synchronizing dispatcher mode. */
export async function manuallyMoveColumn(
  trx: Trx,
  input: { taskId: number; to: ColumnId; at: Date; actor: ActorId; reason: string; config: Config },
): Promise<{ from: ColumnId; to: ColumnId; column: ColumnId }> {
  const { taskId, to, at, actor, reason, config } = input;
  await syncModes(trx, config, at);
  const task = await trx
    .selectFrom('task')
    .selectAll()
    .where('id', '=', taskId)
    .executeTakeFirstOrThrow();
  const project = config.projects.find((entry) => entry.id === task.project);
  const enabledGroup = (id: ColumnId) =>
    TODO_GROUP_COLUMN_IDS.some((column) => column === id) &&
    project?.columns.some((column) => column.id === id && column.enabled);
  if (!enabledGroup(task.column) || !enabledGroup(to))
    throw new CommandError(
      'move_outside_todo_group',
      `Pick enabled Todo-group columns in project ${task.project}.`,
    );
  const mirror = project === undefined ? undefined : readyMirrorOf(project);
  if (mirror !== undefined && (task.column === 'ready-for-dev' || to === 'ready-for-dev'))
    throw new CommandError(
      'column_mirrored',
      `Change the status of ${task.key} in GitHub Project ${mirror.project} (${mirror.field}) instead.`,
    );
  if (await workStartedOn(trx, taskId))
    throw new CommandError(
      'work_started',
      'Resolve the open pull request or live worker before moving idle work.',
    );
  await placeInTodoGroup(trx, task, project, to, at);
  await emit(
    trx,
    'task_manually_moved',
    task.project,
    taskId,
    at.toISOString(),
    { from: task.column, to, reason },
    actor,
  );
  return { from: task.column, to, column: to };
}

/**
 * Apply a complete GitHub Project read of `source`, after synchronizing dispatcher mode: every
 * live task of the mirrored project goes where `mirrorPlacement` puts it, journaled as
 * `task_mirror_moved` by `system`. A real column move is a fresh visit that closes the task's
 * turns. A move of only the shadow column keeps the visit and the turns, and its event carries
 * `shadow: true` with the shadow positions. A task the read does not list stays put.
 */
export async function applyMirror(
  trx: Trx,
  input: {
    source: string;
    readiness: readonly { key: string; state: ReadinessState }[];
    at: Date;
    config: Config;
  },
): Promise<void> {
  const { source, at, config } = input;
  const project = config.projects.find((entry) => mirrorSourceId(entry) === source);
  if (project === undefined) return;
  await syncModes(trx, config, at);
  const readiness = new Map(input.readiness.map((entry) => [entry.key, entry.state]));
  const tasks = await trx
    .selectFrom('task')
    .selectAll()
    .where('project', '=', project.id)
    .where('membership', '!=', 'archived')
    .where('column', 'in', ['todo', 'ready-for-dev'])
    .orderBy('id')
    .execute();
  for (const task of tasks) {
    const state = readiness.get(task.key);
    if (state === undefined) continue;
    const placement = mirrorPlacement({
      column: task.column,
      shadowColumn: task.shadow_column,
      shadowMode: modeOf(project, task.flow) === 'shadow',
      workStarted: await workStartedOn(trx, task.id),
      readiness: state,
    });
    if (placement === null) continue;
    const moved = placement.column !== task.column;
    await writeTaskColumn(trx, task, {
      shadow_column: placement.shadowColumn,
      last_change_at: taskChangeAt(at.toISOString()),
      ...(moved ? { column: placement.column, column_epoch: task.column_epoch + 1 } : {}),
    });
    if (moved) await closeTurns(trx, { taskId: task.id, reason: 'moved', at });
    await emit(
      trx,
      'task_mirror_moved',
      project.id,
      task.id,
      at.toISOString(),
      moved
        ? { from: task.column, to: placement.column, source }
        : {
            from: task.shadow_column ?? task.column,
            to: placement.shadowColumn ?? placement.column,
            source,
            shadow: true,
          },
    );
  }
}

/**
 * The operator's correction of a task's column to `to`, as a new visit of `to`. It first applies
 * a pending dispatcher mode switch, so the switch cannot overwrite the correction. In `on` mode it
 * sets the column and bumps `column_epoch`, voids the submits of `to` and right of it, closes the
 * task's turns as `corrected` and journals `task_corrected`; correction into QA also voids
 * confirmed and pending QA evidence. In shadow mode it sets only the shadow
 * column. The feedback a closed untaken turn handed over counts as unhandled again
 * (`turnFeedbackCursors`), so the next Dev turn hands it over, whenever it opens. It is
 * not a dispatcher move: no `task_moved`, no `left_moves` and no cycle count. The caller settles
 * the task with a dispatcher pass after it. `from` is the column the dispatcher worked from, and
 * `eventId` the id of the `task_corrected` event.
 */
export async function correctColumn(
  trx: Trx,
  input: { taskId: number; to: ColumnId; at: Date; actor: ActorId; reason: string; config: Config },
): Promise<{ from: ColumnId; eventId: number }> {
  const { taskId, to, at, actor, reason, config } = input;
  await syncModes(trx, config, at);
  const task = await trx
    .selectFrom('task')
    .selectAll()
    .where('id', '=', taskId)
    .executeTakeFirstOrThrow();
  const project = config.projects.find((entry) => entry.id === task.project);
  const shadow = project !== undefined && modeOf(project, task.flow) === 'shadow';
  const from = task.shadow_column ?? task.column;
  await writeTaskColumn(
    trx,
    task,
    shadow
      ? { shadow_column: to, last_change_at: taskChangeAt(at.toISOString()) }
      : {
          column: to,
          column_epoch: task.column_epoch + 1,
          last_change_at: taskChangeAt(at.toISOString()),
        },
  );
  await voidSubmits(trx, task.id, to, at);
  if (to === 'qa') {
    // An explicit retest also cancels pending QA so it cannot confirm after the correction.
    await trx
      .updateTable('submission')
      .set({ voided_at: at.toISOString() })
      .where('task_id', '=', task.id)
      .where('column', '=', 'qa')
      .where('voided_at', 'is', null)
      .execute();
  }
  if (!shadow) await closeTurns(trx, { taskId: task.id, reason: 'corrected', at });
  await emit(
    trx,
    'task_corrected',
    task.project,
    task.id,
    at.toISOString(),
    { from, to, reason, shadow },
    actor,
  );
  const event = await trx
    .selectFrom('event')
    .select('id')
    .where('task_id', '=', task.id)
    .orderBy('id', 'desc')
    .executeTakeFirstOrThrow();
  return { from, eventId: event.id };
}

/**
 * The stored view of the sources, for a read outside a pass: a source is blind while it reports
 * blind, and `complete` holds each source's last complete poll. No complete-poll map of this
 * process is read: a source not polled to the end since start is not blind here.
 */
async function storedSourceView(trx: Trx) {
  const states = await trx
    .selectFrom('source_state')
    .select(['source', 'blind_reason', 'last_complete_at'])
    .execute();
  const blind = new Set(
    states.filter((state) => state.blind_reason !== null).map((state) => state.source),
  );
  const complete = new Map<string, string>();
  for (const state of states)
    if (state.last_complete_at !== null) complete.set(state.source, state.last_complete_at);
  return { blind: (source: string) => blind.has(source), complete };
}

/** A source has no fresh view while it reports blind or has had no complete poll since start. */
export async function blindSources(trx: Trx, complete: ReadonlyMap<string, string>) {
  const states = await trx.selectFrom('source_state').select(['source', 'blind_reason']).execute();
  const blind = new Set(
    states.filter((state) => state.blind_reason !== null).map((state) => state.source),
  );
  return (source: string) => blind.has(source) || !complete.has(source);
}

/** Whether the external reviewers approved: one approval, and no changes requested by one. */
function externalApproval(pr: PrFacts, agentLogin: string): boolean {
  const reviews = externalReviews(pr, agentLogin);
  return (
    reviews.some((review) => review.state === 'approved') &&
    !reviews.some((review) => review.state === 'changes_requested')
  );
}

/**
 * The external feedback nobody handled yet. An approval review is not a comment: an entry is one
 * by its own state, or, in a snapshot written before entries had one, when it matches the
 * reviewer's latest approval. An entry is handled once a turn handed it over, or an older one,
 * unless a correction or a reroute closed that turn untaken, or once a handling submission
 * (`handlingSubmits`) on this PR was made at or after it and its last edit. A review whose threads
 * the worker answered and resolved (`threadsSettled`) is also handled by a turned Dev submission
 * made at or after it and its last edit: a Dev turn lists unresolved threads live, so one posted
 * while the turn is held gets no second turn once answered. A turned submission in another
 * handling column, such as QA held by the operator, never handles it. An edit after
 * the entry's baseline (`editBaselines`) makes it unhandled again, so it is handed once per edit.
 * The entries such an untaken turn handed over come from the turn when a later poll dropped them
 * from the snapshot (`recalledFeedback`).
 * A reviewer service's status comment (`statusComment`) never counts, and neither a recall nor a
 * reroute hands one over again (`withoutStatusComments` in `turns.ts`).
 */
async function unhandledFeedback(
  trx: Trx,
  task: Task,
  project: Project,
  pr: PrFacts,
): Promise<Handed[]> {
  const approvals = pr.reviews.filter((review) => review.state === 'approved');
  const entries = (pr.feedback ?? []).filter(
    (entry) =>
      isExternalAuthor(entry, project.operatorGithubLogin) &&
      entry.statusComment !== true &&
      !(
        entry.kind === 'review' &&
        (entry.state === undefined
          ? approvals.some(
              (review) =>
                review.reviewer.toLowerCase() === entry.author?.login.toLowerCase() &&
                Date.parse(review.submittedAt) === Date.parse(entry.postedAt),
            )
          : entry.state === 'approved')
      ),
  );
  const submits = (await columnSubmits(trx, [task.id], [project])).filter((row) =>
    submittedOn(row, pr),
  );
  const newest = Math.max(
    ...submits
      .filter((row) => handlesFeedback(project, row))
      .map((row) => Date.parse(row.submitted_at)),
  );
  const newestSettled = Math.max(
    ...submits
      .filter((row) => row.column === 'dev' || handlesFeedback(project, row))
      .map((row) => Date.parse(row.submitted_at)),
  );
  const [cursor] = await turnFeedbackCursors(
    trx,
    [{ kind: 'pr', repo: pr.repo, number: pr.number }],
    'handled',
  );
  const fromSnapshot = entries.map((entry) => handedOf(pr, entry));
  const recalled = (
    await recalledFeedback(trx, { kind: 'pr', repo: pr.repo, number: pr.number })
  ).filter((entry) => !fromSnapshot.some((old) => sameHanded(old, entry)));
  const baseline = await editBaselines(trx, { kind: 'pr', repo: pr.repo, number: pr.number });
  return [...recalled, ...fromSnapshot].filter((entry) => {
    const edited = entry.editedAt === undefined ? -Infinity : Date.parse(entry.editedAt);
    const last = Math.max(Date.parse(entry.postedAt), edited);
    const cutoff = threadsSettled(entry, last, newestSettled, pr, project.operatorGithubLogin)
      ? newestSettled
      : newest;
    return (
      !(last <= cutoff) &&
      (cursor === undefined || isNewer(entry, cursor) || edited > baseline(entry))
    );
  });
}

/**
 * Whether `entry` is a review whose every inline comment sits in a thread `pr` reads resolved and
 * that `agentLogin` (the worker's account) answered in a review posted after `last`, the entry's
 * post or last edit, and at or before `settledAt`, the submit that would handle it. A comment
 * without a thread id, or in a thread the snapshot does not list, keeps it unsettled; so does a
 * later reply or edit by anyone else, which needs its own answer, and an answer posted only after
 * that submit, which the submit did not see: the next Dev submit settles it.
 */
function threadsSettled(
  entry: Handed,
  last: number,
  settledAt: number,
  pr: PrFacts,
  agentLogin: string,
): boolean {
  const comments = entry.kind === 'review' ? (entry.comments ?? []) : [];
  const answers = (pr.feedback ?? []).filter(
    (own) =>
      own.kind === 'review' &&
      own.author?.login.toLowerCase() === agentLogin.toLowerCase() &&
      Date.parse(own.postedAt) > last &&
      Date.parse(own.postedAt) <= settledAt,
  );
  return (
    comments.length > 0 &&
    comments.every(
      ({ threadId }) =>
        threadId !== undefined &&
        pr.reviewThreads.some((thread) => thread.resolved && thread.id === threadId) &&
        answers.some((own) => own.comments?.some((reply) => reply.threadId === threadId)),
    )
  );
}

/**
 * The submissions of `taskIds` that handle the external feedback posted before them on the PR
 * they were made on (`submittedOn`): those in Dev, whatever its orchestrator, or in another
 * worker column. In `on` mode only a turnless
 * (shadow) submit counts, since a turn records what it handed over: a turned submit closes its
 * turn `submitted` at the same instant in the same column visit, and a shadow submit has no turn.
 */
async function handlingSubmits(db: Trx, taskIds: readonly number[], projects: readonly Project[]) {
  return (await columnSubmits(db, taskIds, projects)).filter((row) => {
    const project = projects.find((entry) => entry.id === row.project);
    return project !== undefined && handlesFeedback(project, row);
  });
}

/**
 * The submissions of `taskIds` in a handling column (`handlingColumns`), turned or not, each with
 * whether a turn closed `submitted` with it.
 */
async function columnSubmits(db: Trx, taskIds: readonly number[], projects: readonly Project[]) {
  if (taskIds.length === 0 || projects.every((project) => handlingColumns(project).length === 0))
    return [];
  const rows = await db
    .selectFrom('submission')
    .innerJoin('task', 'task.id', 'submission.task_id')
    .select([
      'submission.task_id',
      'task.project',
      'task.flow',
      'submission.column',
      'submission.submitted_at',
      'submission.pr_repo',
      'submission.pr_number',
      sql<number>`exists (select 1 from turn where turn.task_id = submission.task_id and turn."column" = submission."column" and turn.epoch = submission.epoch and turn.closed_reason = 'submitted' and turn.closed_at = submission.submitted_at)`.as(
        'turned',
      ),
    ])
    .where('submission.task_id', 'in', taskIds)
    .execute();
  return rows.filter((row) => {
    const project = projects.find((entry) => entry.id === row.project);
    return project !== undefined && handlingColumns(project).includes(row.column);
  });
}

/** Whether a submission was checked against `pr`; one recorded without its PR is on none. */
function submittedOn(
  row: { pr_repo: string | null; pr_number: number | null },
  pr: { repo: string; number: number },
): boolean {
  return row.pr_repo?.toLowerCase() === pr.repo.toLowerCase() && row.pr_number === pr.number;
}

/** The columns whose submission handles the external feedback posted before it. */
function handlingColumns(project: Project): ColumnId[] {
  return project.columns
    .filter((column) => column.id === 'dev' || column.orchestrator === 'none')
    .map((column) => column.id);
}

/**
 * Whether a submission handles the feedback posted before it (`handlingSubmits`): it sits in a
 * handling column, and in its task flow's `on` mode only a turnless submit counts.
 */
export function handlesFeedback(
  project: Project,
  row: { flow: FlowId; column: ColumnId; turned: number },
): boolean {
  return (
    handlingColumns(project).includes(row.column) &&
    (modeOf(project, row.flow) === 'shadow' || row.turned === 0)
  );
}

/** Whether a poll confirms a task's pending submit (`dispatchPendingSubmits`): its flow is `on`. */
export function confirmsPendingSubmit(project: Project, row: { flow: FlowId }): boolean {
  return modeOf(project, row.flow) === 'on';
}

/**
 * Whether a task is out of Done for `dispatchDoneTickets`: by its shadow column, falling back to
 * the column, when its flow is in `shadow`, else by its column.
 */
export function outOfDone(
  project: Project,
  row: { flow: FlowId; column: ColumnId; shadow_column: ColumnId | null },
): boolean {
  const column =
    modeOf(project, row.flow) === 'shadow' ? (row.shadow_column ?? row.column) : row.column;
  return column !== 'done';
}

type FeedbackCursor = Awaited<ReturnType<typeof turnFeedbackCursors>>[number];

/**
 * Per requested PR, the feedback cursor for the GitHub poll: the newer of the newest entry a turn
 * handed over and the time-only cursor at its task's newest handling submission on that PR
 * (`handlingSubmits`), the cutoff of `unhandledFeedback`. No real entry has the empty id, so the
 * adapter reads back to the first comment older than that time.
 */
export async function pollFeedbackCursors(
  db: Trx,
  config: Config,
  prs: readonly FeedbackCursor['ref'][],
): Promise<FeedbackCursor[]> {
  const cursors = await turnFeedbackCursors(db, prs, 'polled');
  if (prs.length === 0) return cursors;
  const links = await db
    .selectFrom('link')
    .select(['task_id', 'repo', 'number'])
    .where('entity', '=', 'pr')
    .where('banned', '=', 0)
    .where(
      sql<string>`lower(repo)`,
      'in',
      prs.map((pr) => pr.repo.toLowerCase()),
    )
    .execute();
  const submitted = await handlingSubmits(
    db,
    [...new Set(links.map((link) => link.task_id))],
    config.projects,
  );
  const merged = [];
  for (const ref of prs) {
    let best = cursors.find(
      (cursor) =>
        cursor.ref.number === ref.number &&
        cursor.ref.repo.toLowerCase() === ref.repo.toLowerCase(),
    );
    for (const link of links) {
      if (link.repo?.toLowerCase() !== ref.repo.toLowerCase() || link.number !== ref.number)
        continue;
      for (const row of submitted) {
        if (row.task_id !== link.task_id || !submittedOn(row, ref)) continue;
        const cursor = { ref, id: '', postedAt: row.submitted_at };
        if (best === undefined || isNewer(cursor, best)) best = cursor;
      }
    }
    if (best !== undefined) merged.push(best);
  }
  return merged;
}

function handedOf(pr: PrFacts, entry: NonNullable<PrFacts['feedback']>[number]): Handed {
  return {
    repo: pr.repo,
    number: pr.number,
    kind: entry.kind,
    id: entry.id,
    postedAt: entry.postedAt,
    ...(entry.url === undefined ? {} : { url: entry.url }),
    ...(entry.editedAt === undefined ? {} : { editedAt: entry.editedAt }),
    ...(entry.comments === undefined ? {} : { comments: entry.comments }),
  };
}

/**
 * A turn submit accepted before the board could confirm its head, and what it turned into:
 * `pending` while nothing settles it, `confirmed` once a poll observed the PR at `sha` after the
 * submit, `failed` when the head moved, the PR closed, no PR appeared within the bound, or the PR
 * still showed the submit's `stale_head_sha` past the bound, and
 * `superseded` when the PR merged at another head: the merge decides the task, no turn.
 */
type PendingSubmit = {
  id: number;
  sha: string;
  /** `submitted_at + submitConfirmMs`: when an absent PR, or a head still stale, counts as final. */
  until: string;
} & (
  | { state: 'pending' }
  /** `pr`: the linked PR, copied onto a confirmed row recorded without one. */
  | { state: 'confirmed'; pr: { repo: string; number: number } }
  | { state: 'failed'; failure: string }
  /** `head`: the merged PR's head, lowercased. */
  | { state: 'superseded'; head: string }
);

/** The clock passed `until` and a complete poll of each of `repos` started at or after it. */
function pastBound(
  project: Project,
  until: string,
  input: { at: Date; complete: ReadonlyMap<string, string> },
  repos: readonly string[],
): boolean {
  const bound = Date.parse(until);
  if (input.at.getTime() < bound) return false;
  return repos.every((repo) => {
    const since = input.complete.get(prSourceId(project.id, repo));
    return since !== undefined && Date.parse(since) >= bound;
  });
}

/**
 * The newest unvoided pending submit of the task's current visit in `on` mode, settled from
 * stored facts (`settlePending`). With `carry` (no turn yet in the current visit), the task's
 * newest submission from an earlier visit counts too, but only once it failed or was superseded:
 * a left move whose
 * turn was deferred or held still hands the failure back with the turn it opens later. Such a
 * row never confirms or holds the task here.
 */
async function readPendingSubmit(
  trx: Trx,
  task: Task,
  project: Project,
  input: SettleInput & { carry: boolean },
): Promise<PendingSubmit | undefined> {
  const current = await trx
    .selectFrom('submission')
    .select(['id', 'commit_sha', 'author', 'submitted_at', 'pending_until', 'stale_head_sha'])
    .where('task_id', '=', task.id)
    .where('column', '=', task.column)
    .where('epoch', '=', task.column_epoch)
    .where('voided_at', 'is', null)
    .where('pending_until', 'is not', null)
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (current?.pending_until != null) {
    return settlePending(trx, { ...current, pending_until: current.pending_until }, project, input);
  }
  if (!input.carry) return undefined;
  const newest = await trx
    .selectFrom('submission')
    .select([
      'id',
      'commit_sha',
      'author',
      'submitted_at',
      'pending_until',
      'stale_head_sha',
      'voided_at',
    ])
    .where('task_id', '=', task.id)
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (newest?.pending_until == null || newest.voided_at !== null) return undefined;
  const settled = await settlePending(
    trx,
    { ...newest, pending_until: newest.pending_until },
    project,
    input,
  );
  return settled.state === 'failed' || settled.state === 'superseded' ? settled : undefined;
}

interface SettleInput {
  link: { repo: string; number: number } | null;
  githubBlind: boolean;
  at: Date;
  complete: ReadonlyMap<string, string>;
}

/**
 * Settles a pending submit from stored facts: the linked PR's snapshot observed at or after the
 * submit decides it, and so does a merged one observed before; a closed one observed before fails
 * it, an open one still at the row's `stale_head_sha` fails it, and no PR linked fails it, only
 * once the bound passed and a complete poll of the PR's repo, or of every project repo, started at
 * or after the bound. Nothing settles while GitHub is blind.
 */
async function settlePending(
  trx: Trx,
  row: {
    id: number;
    commit_sha: string;
    author: string;
    submitted_at: string;
    pending_until: string;
    /** The head GitHub still showed when the submit was accepted (#1012); null otherwise. */
    stale_head_sha: string | null;
  },
  project: Project,
  input: SettleInput,
): Promise<PendingSubmit> {
  const sha = row.commit_sha.toLowerCase();
  const pending: PendingSubmit = { id: row.id, sha, until: row.pending_until, state: 'pending' };
  if (input.githubBlind) return pending;
  const { link } = input;
  if (link !== null) {
    const snap = await trx
      .selectFrom('pr_snapshot')
      .select(['head_sha', 'state', 'observed_at'])
      .where(sql<boolean>`lower(repo) = ${link.repo.toLowerCase()}`)
      .where('number', '=', link.number)
      .executeTakeFirst();
    if (snap === undefined) return pending;
    // Complete polls skip a PR already seen merged or closed (#469). A merged head is final; a
    // closed PR seen before the submit may have reopened, so it fails only past the bound.
    const stale = Date.parse(snap.observed_at) < Date.parse(row.submitted_at);
    if (snap.state === 'open' && stale) return pending;
    if (snap.state === 'closed') {
      if (stale && !pastBound(project, row.pending_until, input, [link.repo])) return pending;
      return {
        ...pending,
        state: 'failed',
        failure: `PR ${link.repo}#${String(link.number)} closed`,
      };
    }
    if (snap.head_sha.toLowerCase() === sha) return { ...pending, state: 'confirmed', pr: link };
    if (snap.state === 'merged') {
      return { ...pending, state: 'superseded', head: snap.head_sha.toLowerCase() };
    }
    if (snap.head_sha.toLowerCase() === row.stale_head_sha) {
      if (!pastBound(project, row.pending_until, input, [link.repo])) return pending;
      return {
        ...pending,
        state: 'failed',
        failure: headMismatchHint(`${link.repo}#${String(link.number)}`, snap.head_sha),
      };
    }
    return {
      ...pending,
      state: 'failed',
      failure: `head moved to ${snap.head_sha.toLowerCase().slice(0, 7)}`,
    };
  }
  if (!pastBound(project, row.pending_until, input, repoSlugs(project))) return pending;
  const parsed = parseActorId(row.author);
  const session = parsed?.actor === 'agent' ? parsed.actorRef.session : undefined;
  const branch =
    session === undefined
      ? undefined
      : (
          await trx
            .selectFrom('session_snapshot')
            .select('branch')
            .where('id', '=', session)
            .executeTakeFirst()
        )?.branch;
  return {
    ...pending,
    state: 'failed',
    failure: `no PR by ${project.operatorGithubLogin} found${branch == null ? '' : ` for ${branch}`}`,
  };
}

/** Whether a reopen still needs to override the latest explicit placement. */
async function reopenNeedsDispatch(trx: Trx, taskId: number, project: Project): Promise<boolean> {
  const placement = await trx
    .selectFrom('event')
    .select(['id', 'kind'])
    .where('task_id', '=', taskId)
    .where('kind', 'in', ['task_manually_moved', 'task_mirror_moved', 'task_corrected'])
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (placement === undefined || placement.kind === 'task_corrected') return true;
  // A manual or mirror visit acknowledges older reopen facts, not their permanent PR exclusion.
  // Journal order also distinguishes a new reopen when both writes share a timestamp.
  const statuses = await trx
    .selectFrom('event')
    .select('payload')
    .where('task_id', '=', taskId)
    .where('kind', '=', 'ticket_status_changed')
    .where('id', '>', placement.id)
    .execute();
  return statuses.some((row) => {
    const status = parseJson(eventPayloadSchemas.ticket_status_changed, row.payload);
    return (
      status.from !== null && ticketDone(project, status.from) && !ticketDone(project, status.to)
    );
  });
}

const readTicketSnapshot = (trx: Trx, taskId: number) =>
  trx
    .selectFrom('ticket_snapshot')
    .select(['status', 'detail', 'observed_at'])
    .where('task_id', '=', taskId)
    .executeTakeFirst();

/**
 * The PR the dispatcher judges the task on, with the task's PR link (`taskPr`), or null when a
 * stored PR snapshot is unreadable. A merge of another link decides when the linked PR is not
 * merged: a done ticket ends the task on it whatever its other PRs are, and a follow-up closed
 * unmerged with none open, or no active PR at all beside a merged conflict link, leaves it to
 * judge. Only reads; `task.move` refuses a correction while this PR is merged.
 */
export async function judgedPr(
  trx: Trx,
  taskId: number,
  project: Project,
): Promise<{ link: Awaited<ReturnType<typeof taskPr>>; pr: PrFacts | null } | null> {
  const readPr = async (ref: { repo: string; number: number }) =>
    parsePr(
      (
        await trx
          .selectFrom('pr_snapshot')
          .select('detail')
          .where(sql<boolean>`lower(repo) = ${ref.repo.toLowerCase()}`)
          .where('number', '=', ref.number)
          .executeTakeFirst()
      )?.detail,
    );
  const link = await taskPr(trx, taskId);
  let pr: PrFacts | null = null;
  if (link !== null) {
    pr = await readPr(link);
    if (pr === null) return null;
  }
  if (pr === null || pr.state !== 'merged') {
    const merged = await taskMergedPr(trx, taskId);
    if (merged !== null) {
      const ticket = await readTicketSnapshot(trx, taskId);
      if (
        pr === null ||
        (pr.state === 'closed' && link?.open !== true) ||
        (ticket !== undefined && ticketDone(project, ticket.status))
      ) {
        pr = await readPr(merged);
        if (pr === null) return null;
      }
    }
  }
  return { link, pr };
}

/** The dispatcher input, or null when a stored snapshot is missing or unreadable. Only reads. */
export async function readInput(
  trx: Trx,
  task: Task,
  project: Project,
  mode: DispatcherMode,
  blind: (source: string) => boolean,
  config: Config,
  /** The pass time and the complete-poll map, for a pending submit's bound. */
  clock: { at: Date; complete: ReadonlyMap<string, string> },
): Promise<{
  input: DispatchInput;
  handed: Handed[];
  unclosed: Row<'turn'> | undefined;
  /** The merged PR whose ticket changed at or after the merge, not done: the task has no PR for the gates. */
  mergedOpen: { repo: string; number: number } | undefined;
  /** The merged PR the task is judged on, which a `merged` move names; absent when none. */
  mergedPr: { repo: string; number: number } | undefined;
  /** The task's PR merged and its ticket is neither done nor confirmed open: hold the task. */
  ticketUnconfirmed: boolean;
  /** The pending turn submit of the current visit (`on` mode); absent when none waits. */
  pending: PendingSubmit | undefined;
  /** The pull request the gates judge; null when the task has none for them. */
  prRef: { repo: string; number: number; state: PrFacts['state'] } | null;
} | null> {
  const judged = await judgedPr(trx, task.id, project);
  if (judged === null) return null;
  const { link } = judged;
  let { pr } = judged;
  const readTicket = () => readTicketSnapshot(trx, task.id);
  // A merged PR finishes the task only with its ticket done. A ticket changed at or after the merge and
  // still not done sends it back to work without a PR; an untouched one waits.
  let mergedOpen: { repo: string; number: number } | undefined;
  let mergedPr: { repo: string; number: number } | undefined;
  let ticketUnconfirmed = false;
  if (pr?.state === 'merged') {
    mergedPr = { repo: pr.repo, number: pr.number };
    const ticket = await readTicket();
    // A ticket edited before a later merge of another PR waits for that merge's close too; the
    // interval fallback of a PR without a stored merge time applies only when no merge has one.
    const mergedAt = latest([pr.mergedAt, await newestMergeAt(trx, task.id)]);
    const judged = mergedTicket(project, config, ticket, task.manual_include === 1, {
      ...pr,
      ...(mergedAt === null ? {} : { mergedAt }),
    });
    if (judged === 'reopened' || judged === 'open')
      mergedOpen = { repo: pr.repo, number: pr.number };
    ticketUnconfirmed = judged === 'unconfirmed';
  }
  // A merged PR that counts as no PR leaves the follow-up PR in any repo: every repo must see.
  if (mergedOpen !== undefined) pr = null;
  const repos = pr === null ? repoSlugs(project) : [pr.repo];
  const githubBlind = repos.some((repo) => blind(prSourceId(project.id, repo)));
  const sourceReady = (source: string) => {
    const complete = clock.complete.get(source);
    return (
      !blind(source) &&
      complete !== undefined &&
      complete > (task.last_change_at ?? task.created_at)
    );
  };
  const allGithubReposReady = repoSlugs(project).every((repo) =>
    sourceReady(prSourceId(project.id, repo)),
  );
  // Third row: the worker projects' sources plus those of the task's linked sessions.
  const workers = workerSources(
    config,
    project.id,
    await readTaskSessionSources(trx, config, task.id),
  );
  const waitedSource = workers.find(blind) ?? workers.find((source) => !sourceReady(source));
  // A worker set of Spur alone keeps the fixed wait text; any other set names what it waits on.
  const waitedSources = workers.every((source) => source === SPUR_SOURCE_ID)
    ? undefined
    : workers.filter((source) => !sourceReady(source));
  const ticket = await readTicket();
  const done = ticket !== undefined && ticketDone(project, ticket.status);
  const hasOpenLinkedPr =
    (await trx
      .selectFrom('link')
      .select('id')
      .where('task_id', '=', task.id)
      .where('entity', '=', 'pr')
      .where('banned', '=', 0)
      .where('pr_open', '=', 1)
      .where(pastReopenFloor)
      .executeTakeFirst()) !== undefined;
  const last =
    mode === 'shadow'
      ? undefined
      : await trx
          .selectFrom('turn')
          .selectAll()
          .where('task_id', '=', task.id)
          .where('column', '=', task.column)
          .where('epoch', '=', task.column_epoch)
          .orderBy('seq', 'desc')
          .executeTakeFirst();
  const pending =
    mode === 'on'
      ? await readPendingSubmit(trx, task, project, {
          link,
          githubBlind,
          ...clock,
          carry: last === undefined,
        })
      : undefined;
  const submissions = await trx
    .selectFrom('submission')
    .select(['id', 'column', 'commit_sha', 'pending_until'])
    .where('task_id', '=', task.id)
    .where('voided_at', 'is', null)
    .orderBy('id')
    .execute();
  // A pending submit counts only once a poll confirmed it, in this pass or an earlier one.
  const counted = submissions.filter(
    (row) =>
      row.pending_until === null || (pending?.state === 'confirmed' && row.id === pending.id),
  );
  const marks = counted.map((row): GateMark => {
    const headSha = row.commit_sha.toLowerCase();
    return isMarkColumn(row.column)
      ? { kind: 'mark', column: row.column, headSha }
      : { kind: 'submit', column: row.column, headSha };
  });
  const unhandled = pr === null ? [] : await unhandledFeedback(trx, task, project, pr);
  // A turn hands over no feedback from an incomplete history: its entries would move the cursor
  // past the unread older ones, and the next poll would stop before them.
  const handed = pr?.feedbackComplete === true ? unhandled : [];
  const column = mode === 'shadow' ? (task.shadow_column ?? task.column) : task.column;
  const unclosed = last?.closed_at === null ? last : undefined;
  const gatePr =
    pr !== null && pr.state === 'open' && project.checksGate !== 'dev'
      ? await withUnconfirmedCancels(trx, prSourceId(project.id, pr.repo), pr)
      : pr;
  // Under github-rules the review rule comes only from the project's own source row on the head.
  const reviewRule =
    gatePr !== null && approvalRuleOf(project) === 'github-rules'
      ? await storedReviewRule(
          trx,
          prSourceId(project.id, gatePr.repo),
          gatePr,
          project.operatorGithubLogin,
        )
      : undefined;
  const held =
    mode === 'on' &&
    (await trx
      .selectFrom('operator_item')
      .select('id')
      .where((eb) =>
        eb.or([
          eb('item_key', 'like', `${cycleKeyPrefix(task.id)}%`),
          eb('item_key', 'like', `${courseKeyPrefix(task.id)}%`),
        ]),
      )
      .where('cleared_at', 'is', null)
      .executeTakeFirst()) !== undefined;
  return {
    input: {
      column,
      project: {
        columns: project.columns,
        reposWithoutCi: project.reposWithoutCi,
        reposIgnoringChecks: repoSettings(project).flatMap(({ repo, ignoreChecks }) =>
          ignoreChecks ? [repo] : [],
        ),
        checksGate: project.checksGate,
      },
      facts: {
        pr: gatePr,
        externalReviewApproved: pr !== null && externalApproval(pr, project.operatorGithubLogin),
        ...(reviewRule === undefined ? {} : { reviewRule }),
        commentHistory: pr?.feedbackComplete === true ? 'complete' : 'incomplete',
        unhandledExternalComments: unhandled.length,
        unresolvedThreads:
          pr === null ? 0 : pr.reviewThreads.filter((thread) => !thread.resolved).length,
        marks,
        flow: task.flow,
      },
      reopened:
        mergedOpen === undefined &&
        ((column === 'done' && !done && task.reopened_at !== null) ||
          (await trx
            .selectFrom('link')
            .select('id')
            .where('task_id', '=', task.id)
            .where('reopen_hidden_at', 'is not', null)
            .executeTakeFirst()) !== undefined) &&
        (await reopenNeedsDispatch(trx, task.id, project)),
      ticketDone: done,
      hasOpenLinkedPr,
      allGithubReposReady,
      spurReady: workers.every(sourceReady),
      openPr: link?.open === true,
      githubBlind,
      spurBlind: sessionUnseen(blind, workers),
      ...(waitedSource === undefined ? {} : { spurBlindSource: waitedSource }),
      ...(waitedSources === undefined ? {} : { waitedSources }),
      liveWorker: (await linkedSession(trx, task.id, 'worker')) !== undefined,
      cycleHeld: held,
      submitPending: pending?.state === 'pending',
      submitFailed: pending?.state === 'failed',
      turn: {
        visit:
          last === undefined
            ? 'none'
            : unclosed !== undefined
              ? 'unclosed'
              : last.closed_reason === 'submitted'
                ? 'submitted'
                : 'none',
        open: unclosed?.acked_at != null,
        operatorUntaken: unclosed?.role === 'operator' && unclosed.acked_at === null,
        // turn.head_sha is stored lowercased; GitHub's head is not.
        headMoved:
          unclosed !== undefined &&
          unclosed.head_sha !== null &&
          pr !== null &&
          unclosed.head_sha !== pr.headSha.toLowerCase(),
      },
    },
    handed,
    unclosed,
    mergedOpen,
    mergedPr,
    ticketUnconfirmed,
    pending,
    prRef: pr === null ? null : { repo: pr.repo, number: pr.number, state: pr.state },
  };
}

async function applyShadow(
  trx: Trx,
  task: Task,
  project: Project,
  result: DispatchResult,
  at: Date,
): Promise<void> {
  const last = result.moves.at(-1);
  if (last === undefined) return;
  for (const move of result.moves) {
    if (indexOf(move.to) < indexOf(move.from)) await voidSubmits(trx, task.id, move.to, at);
    const courseCheck = await shadowCourseCheck(trx, task.id, move, project);
    await emit(trx, 'task_shadow_moved', task.project, task.id, at.toISOString(), {
      from: move.from,
      to: move.to,
      reason: move.reason,
      ...(move.gate === undefined ? {} : { gate: [...move.gate] }),
      ...(courseCheck ? { courseCheck } : {}),
    });
  }
  await writeTaskColumn(trx, task, { shadow_column: last.to });
}

async function applyOn(
  trx: Trx,
  task: Task,
  read: NonNullable<Awaited<ReturnType<typeof readInput>>>,
  result: DispatchResult,
  ctx: DispatchContext,
): Promise<void> {
  const { at, config } = ctx;
  const failed = read.pending?.state === 'failed' ? read.pending : undefined;
  // By id: ordinary invalidation skips Review/Product Review marks and QA submissions.
  const voidFailed = async () => {
    if (failed === undefined) return;
    await trx
      .updateTable('submission')
      .set({ voided_at: at.toISOString() })
      .where('id', '=', failed.id)
      .execute();
  };
  let current = task;
  for (const move of result.moves) {
    if (indexOf(move.to) < indexOf(move.from)) {
      const left = await moveLeft(trx, {
        task: current,
        to: move.to,
        at,
        actor: 'system',
        config,
        reason: move.reason,
        ...(move.gate === undefined ? {} : { gate: move.gate }),
      });
      current = left.task;
      // The failure stays deliverable until a turn hands it back (`readPendingSubmit` carry).
      if (left.limitReached) return;
      continue;
    }
    current = await writeTaskColumn(trx, current, {
      column: move.to,
      last_change_at: taskChangeAt(at.toISOString()),
    });
    await closeTurns(trx, { taskId: current.id, reason: 'moved', at });
    const merged = move.reason === 'merged' ? read.mergedPr : undefined;
    await emit(trx, 'task_moved', current.project, current.id, at.toISOString(), {
      from: move.from,
      to: move.to,
      reason: move.reason,
      ...(merged === undefined ? {} : { repo: merged.repo, pr: merged.number }),
    });
  }
  const turn = result.turn;
  if (turn === null) return;
  if (result.voids !== undefined) await voidColumns(trx, current.id, [result.voids], at);
  // An entry turn hands a failed submit back after a left move: the target column's executor.
  const handedBack = turn.kind === 'after_submit' || turn.kind === 'entry' ? failed : undefined;
  if (handedBack !== undefined) await voidFailed();
  const replaced = turn.kind === 'reroute' ? read.unclosed : undefined;
  if (replaced !== undefined) await closeTurns(trx, { taskId: current.id, reason: 'rerouted', at });
  // A reroute carries the feedback the replaced turn handed over; the cursor already counts it.
  // An entry edited since comes as the newer copy.
  const carried = replaced === undefined ? [] : await carriedFeedback(trx, replaced);
  const handed = [
    ...carried.map((old) => {
      const fresh = read.handed.find((entry) => sameHanded(old, entry));
      return fresh !== undefined && isNewerEdit(fresh, old) ? fresh : old;
    }),
    ...read.handed.filter((entry) => !carried.some((old) => sameHanded(old, entry))),
  ];
  const reason =
    read.mergedOpen === undefined || turn.kind === 'reroute'
      ? turnReason(turn, replaced?.reason)
      : `${turnReason(turn)} (PR ${read.mergedOpen.repo}#${String(read.mergedOpen.number)} merged, ticket still open)`;
  await openTurn(trx, {
    task: current,
    reason:
      handedBack === undefined
        ? reason
        : `${reason} (submit of ${handedBack.sha.slice(0, 7)}: ${handedBack.failure})`,
    handed: current.column === 'dev' ? handed : [],
    at,
    config,
    opener: ctx.actor,
  });
}

/**
 * Voids a pending submit whose PR merged at another head and journals it; it opens no turn, as
 * the merge decides the task (a ticket left open sends it back to Dev on its own).
 */
async function supersedeSubmit(
  trx: Trx,
  task: Task,
  pending: Extract<PendingSubmit, { state: 'superseded' }>,
  at: Date,
): Promise<void> {
  const row = await trx
    .updateTable('submission')
    .set({ voided_at: at.toISOString() })
    .where('id', '=', pending.id)
    .returning('column')
    .executeTakeFirstOrThrow();
  await emit(trx, 'task_submitted', task.project, task.id, at.toISOString(), {
    column: row.column,
    sha: pending.sha,
    supersededByMerge: pending.head,
  });
}

/**
 * Counts a pending submit a poll confirmed: from its receipt time, on the linked PR. The turn it
 * closed answered its visit's return, so the return's code block closes at the confirmed head.
 */
async function confirmSubmit(
  trx: Trx,
  task: Task,
  pending: Extract<PendingSubmit, { state: 'confirmed' }>,
  at: Date,
): Promise<void> {
  const row = await trx
    .updateTable('submission')
    .set((eb) => ({
      pending_until: null,
      pr_repo: eb.fn.coalesce('pr_repo', eb.val(pending.pr.repo)),
      pr_number: eb.fn.coalesce('pr_number', eb.val(pending.pr.number)),
    }))
    .where('id', '=', pending.id)
    .returning(['column', 'epoch', 'author'])
    .executeTakeFirstOrThrow();
  const turn = await trx
    .selectFrom('turn')
    .select(['task_id', 'column', 'epoch', 'role'])
    .where('task_id', '=', task.id)
    .where('column', '=', row.column)
    .where('epoch', '=', row.epoch)
    .where('acked_by', '=', row.author)
    .where('closed_reason', '=', 'submitted')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (turn !== undefined)
    await answerReturn(trx, task, turn, { actor: row.author, at: at.toISOString() }, pending.sha);
}

/**
 * How the dispatcher treats a task: not at all (archived, or of an unconfigured project), by the
 * round rules of a reviews task in either mode, or by the dev gates in the project's mode.
 */
function dispatchTarget(
  task: Task,
  config: Config,
):
  | null
  | { kind: 'reviews'; project: Project }
  | { kind: 'dev'; project: Project; mode: DispatcherMode } {
  if (task.membership === 'archived') return null;
  const project = config.projects.find((entry) => entry.id === task.project);
  if (project === undefined) return null;
  if (flowOf(task).factsReader === 'reviews-pr') return { kind: 'reviews', project };
  return { kind: 'dev', project, mode: modeOf(project, task.flow) };
}

/**
 * Re-evaluates the gates of each task and applies the cascade: in `on` mode it moves the column
 * and opens turns, in `shadow` it moves only the shadow column. Archived tasks and tasks of
 * unconfigured projects are skipped; a task with a missing or unreadable snapshot is held.
 * Returns the `on` tasks whose Dev turn for the worker session blindness alone deferred
 * (`blindDeferredDev`); the doorbell job asks the same question later
 * (`returnTurnAwaitsSessions`).
 */
export async function dispatchTasks(
  trx: Trx,
  taskIds: readonly number[],
  ctx: DispatchContext,
): Promise<ReadonlySet<number>> {
  await syncModes(trx, ctx.config, ctx.at);
  const blind = await blindSources(trx, ctx.complete);
  const deferred = new Set<number>();
  for (const id of [...new Set(taskIds)].sort((left, right) => left - right)) {
    const task = await trx.selectFrom('task').selectAll().where('id', '=', id).executeTakeFirst();
    const target = task === undefined ? null : dispatchTarget(task, ctx.config);
    if (task === undefined || target === null) continue;
    const { project } = target;
    // A reviews task follows the round rules in either mode; dev gates leave it.
    if (target.kind === 'reviews') {
      await dispatchReviewTask(trx, task, project, blind, ctx);
      continue;
    }
    const { mode } = target;
    // One replay of the task's course journal serves the recording, the dedupe and the threshold.
    const replay = replayOnce(trx, task.id, project);
    if (mode === 'on')
      await recordExternalRounds(trx, { task, project, at: ctx.at, blind, replay });
    const read = await readInput(trx, task, project, mode, blind, ctx.config, ctx);
    // `returnTurnAwaitsSessions` skips the same two reads; this pass settles a superseded submit
    // between them.
    if (read === null) continue;
    // Before the merged-ticket hold: a merge settles the submit whatever the ticket says.
    if (read.pending?.state === 'superseded')
      await supersedeSubmit(trx, task, read.pending, ctx.at);
    if (read.ticketUnconfirmed) continue;
    if (read.pending?.state === 'confirmed') await confirmSubmit(trx, task, read.pending, ctx.at);
    // The input `result` was dispatched from: a deferred course check below holds the cycle.
    let input = read.input;
    let result = dispatch(input);
    // External Review's deferred course check waits for a final decision of this pass: completion
    // and every other move go first, and a held pass (blind GitHub, a pending submit, an open
    // item) decides nothing yet. Spur blindness holds it only as it holds the Dev turn: `dispatch`
    // defers a turn of a column without an orchestrator (the worker's) while Spur is blind. Its
    // hold then opens no turn in this pass.
    const devWaitsForSpur =
      (project.columns.find((column) => column.id === 'dev')?.orchestrator ?? 'none') === 'none';
    if (
      mode === 'on' &&
      result.moves.length === 0 &&
      dispatchHolds({ ...read.input, spurBlind: devWaitsForSpur && read.input.spurBlind })
        .length === 0 &&
      (await raiseDeferredCourseCheck(trx, {
        task,
        project,
        config: ctx.config,
        at: ctx.at,
        replay,
      }))
    ) {
      input = { ...read.input, cycleHeld: true };
      result = dispatch(input);
    }
    if (mode === 'shadow') await applyShadow(trx, task, project, result, ctx.at);
    else {
      if (await blindDeferredDev(trx, { task, project, input, result, replay }))
        deferred.add(task.id);
      await applyOn(trx, task, read, result, ctx);
    }
  }
  return deferred;
}

/**
 * Whether session blindness alone kept `result`, the `on` dispatch of `input`, from opening a Dev
 * turn for the worker: the pass with every session source readable opens one, and a live worker
 * takes it. That pass raises External Review's deferred course check where it is due, which holds
 * the turn, so the check is read here without raising it (`deferredCourseDue`). A turn a blind
 * GitHub, a pending submit, a cycle limit or a course check holds back is not one, nor a turn that
 * would go to the operator.
 */
async function blindDeferredDev(
  trx: Trx,
  pass: {
    task: Row<'task'>;
    project: Config['projects'][number];
    input: DispatchInput;
    result: DispatchResult;
    replay: () => Promise<CourseReplay>;
  },
): Promise<boolean> {
  const { task, project, input, result, replay } = pass;
  if (!input.spurBlind || result.turn !== null) return false;
  const readable = { ...input, spurBlind: false };
  const opened = dispatch(readable);
  if (opened.turn?.column !== 'dev') return false;
  // `dispatch` defers only a turn of an unbound Dev, so the column has no orchestrator here.
  if (turnExecutor('dev', 'none', input.liveWorker) !== 'worker') return false;
  return !(
    opened.moves.length === 0 &&
    dispatchHolds(readable).length === 0 &&
    (await deferredCourseDue(trx, { task, project, replay }))
  );
}

/**
 * Whether the Dev turn of `task` still waits for a blind session source of the worker check
 * alone, as `dispatchTasks` decides for a pass at `at` (`blindDeferredDev`), read from the stored
 * source states without a write: the doorbell job holds a return's block ring while it does.
 */
export async function returnTurnAwaitsSessions(
  trx: Trx,
  task: Task,
  config: Config,
  at: Date,
): Promise<boolean> {
  const target = dispatchTarget(task, config);
  if (target?.kind !== 'dev' || target.mode !== 'on') return false;
  const { project } = target;
  const view = await storedSourceView(trx);
  const read = await readInput(trx, task, project, 'on', view.blind, config, {
    at,
    complete: view.complete,
  });
  // As `dispatchTasks` skips these.
  if (read === null || read.ticketUnconfirmed) return false;
  const replay = replayOnce(trx, task.id, project);
  return blindDeferredDev(trx, {
    task,
    project,
    input: read.input,
    result: dispatch(read.input),
    replay,
  });
}

/**
 * The reviews tasks, not archived, of projects with the reviews flow that share a PR with one of
 * `taskIds` in the same project. The links of `taskIds` count removed or not: a dev task that let
 * the PR go, by an unlink or an archive, releases the reviews task its hold kept in Done.
 */
async function reviewsTasksSharing(
  trx: Trx,
  config: Config,
  taskIds: readonly number[],
): Promise<number[]> {
  const projects = config.projects
    .filter((project) => project.flows?.reviews !== undefined)
    .map((project) => project.id);
  if (projects.length === 0 || taskIds.length === 0) return [];
  const rows = await trx
    .selectFrom('link as shared')
    .innerJoin('task as holder', 'holder.id', 'shared.task_id')
    .innerJoin('link as own', (join) =>
      join
        .onRef('own.number', '=', 'shared.number')
        .on(sql<boolean>`lower(own.repo) = lower(shared.repo)`),
    )
    .innerJoin('task as review', 'review.id', 'own.task_id')
    .select('review.id')
    .distinct()
    .where('holder.id', 'in', taskIds)
    .where('holder.project', 'in', projects)
    .where('holder.flow', '=', 'dev')
    .whereRef('review.project', '=', 'holder.project')
    .where('review.flow', '=', 'reviews')
    .where('review.membership', '!=', 'archived')
    .where('shared.entity', '=', 'pr')
    .where('own.entity', '=', 'pr')
    .where('own.banned', '=', 0)
    .execute();
  return rows.map((row) => row.id);
}

/**
 * Evaluates every task journaled since the stored cursor, and the reviews tasks that share a PR
 * with one (`reviewsTasksSharing`): a dev task that let the PR go no longer holds them in Done.
 * Then moves the cursor past the newest event, the dispatcher's own included. Nothing is written
 * without a new event.
 */
export async function dispatchJournaled(trx: Trx, ctx: DispatchContext): Promise<void> {
  await syncModes(trx, ctx.config, ctx.at);
  const row = await trx
    .selectFrom('meta')
    .select('value')
    .where('key', '=', CURSOR_KEY)
    .executeTakeFirst();
  const cursor = row === undefined ? 0 : parseJson(cursorSchema, row.value);
  const newest = await trx
    .selectFrom('event')
    .select((eb) => eb.fn.max('id').as('id'))
    .executeTakeFirst();
  if (newest?.id == null || newest.id <= cursor) return;
  const tasks = await trx
    .selectFrom('event')
    .select('task_id')
    .distinct()
    .where('id', '>', cursor)
    .where('task_id', 'is not', null)
    .execute();
  const ids = tasks.flatMap((task) => (task.task_id === null ? [] : [task.task_id]));
  await dispatchTasks(trx, [...ids, ...(await reviewsTasksSharing(trx, ctx.config, ids))], ctx);
  const after = await trx
    .selectFrom('event')
    .select((eb) => eb.fn.max('id').as('id'))
    .executeTakeFirstOrThrow();
  const value = toJson(cursorSchema, Math.max(after.id, newest.id));
  await trx
    .insertInto('meta')
    .values({ key: CURSOR_KEY, value })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
    .execute();
}

/**
 * Evaluates the tasks whose flow is `on` in their project and whose current visit has an unvoided
 * pending submit (`confirmsPendingSubmit`): its bound passes and a poll confirms it without a
 * journal entry. A still-pending task gets no write.
 */
export async function dispatchPendingSubmits(trx: Trx, ctx: DispatchContext): Promise<void> {
  const projects = ctx.config.projects.map((project) => project.id);
  if (projects.length === 0) return;
  const rows = await trx
    .selectFrom('task')
    .innerJoin('submission', (join) =>
      join
        .onRef('submission.task_id', '=', 'task.id')
        .onRef('submission.column', '=', 'task.column')
        .onRef('submission.epoch', '=', 'task.column_epoch'),
    )
    .select(['task.id', 'task.project', 'task.flow'])
    .distinct()
    .where('task.project', 'in', projects)
    .where('task.membership', '!=', 'archived')
    .where('submission.voided_at', 'is', null)
    .where('submission.pending_until', 'is not', null)
    .execute();
  const tasks = rows.filter((row) => {
    const project = ctx.config.projects.find((entry) => entry.id === row.project);
    return project !== undefined && confirmsPendingSubmit(project, row);
  });
  if (tasks.length === 0) return;
  await dispatchTasks(
    trx,
    tasks.map((task) => task.id),
    ctx,
  );
}

/**
 * Evaluates every non-archived task of the source's project, or for a session source of every
 * project using it (`projectsUsingSource`) plus every task linked to one of its sessions: on the
 * source's first complete poll since start and when it recovers from blindness.
 */
export async function dispatchSource(
  trx: Trx,
  source: string,
  ctx: DispatchContext,
): Promise<void> {
  const session = isSessionSource(source);
  const projects = session
    ? projectsUsingSource(ctx.config, source)
    : [projectForSource(ctx.config, source)?.id].flatMap((id) => (id === undefined ? [] : [id]));
  const tasks =
    projects.length === 0
      ? []
      : await trx
          .selectFrom('task')
          .select('id')
          .where('project', 'in', projects)
          .where('membership', '!=', 'archived')
          .execute();
  const ids = new Set(tasks.map((task) => task.id));
  if (session) for (const id of await sourceLinkedTasks(trx, ctx.config, source)) ids.add(id);
  if (ids.size === 0) return;
  await dispatchTasks(
    trx,
    [...ids].sort((a, b) => a - b),
    ctx,
  );
}

/** The non-archived tasks with an unbanned link to a session of this session source. */
async function sourceLinkedTasks(trx: Trx, config: Config, source: string): Promise<number[]> {
  const rows = await trx
    .selectFrom('link')
    .innerJoin('task', 'task.id', 'link.task_id')
    .leftJoin('session_snapshot', 'session_snapshot.id', 'link.session_id')
    .select(['link.task_id', 'link.session_id', 'session_snapshot.source'])
    .where('link.entity', '=', 'session')
    .where('link.banned', '=', 0)
    .where('task.membership', '!=', 'archived')
    .execute();
  return rows.flatMap((row) =>
    row.session_id !== null && sessionSourceOf(config, row.session_id, row) === source
      ? [row.task_id]
      : [],
  );
}

/** Unchanged complete repository and Spur polls can confirm absence after the task changed. */
export async function dispatchDoneTickets(
  trx: Trx,
  source: string,
  ctx: DispatchContext,
): Promise<void> {
  const projects = ctx.config.projects.filter(
    (entry) =>
      isSessionSource(source) ||
      repoSlugs(entry).some((repo) => prSourceId(entry.id, repo) === source),
  );
  for (const project of projects) {
    const tasks = await trx
      .selectFrom('task')
      .innerJoin('ticket_snapshot', 'ticket_snapshot.task_id', 'task.id')
      .select([
        'task.id',
        'task.flow',
        'task.column',
        'task.shadow_column',
        'ticket_snapshot.status',
      ])
      .where('task.project', '=', project.id)
      .where('task.membership', '!=', 'archived')
      .execute();
    await dispatchTasks(
      trx,
      tasks
        .filter((task) => outOfDone(project, task) && ticketDone(project, task.status))
        .map((task) => task.id),
      ctx,
    );
  }
}

/**
 * Evaluates the tasks of a tracker source's project that are out of Done and whose PR merged:
 * a poll that only refreshes an unchanged open ticket journals nothing, yet can confirm it open
 * past the merge.
 */
export async function dispatchMergedTickets(
  trx: Trx,
  source: string,
  ctx: DispatchContext,
): Promise<void> {
  const project = ctx.config.projects.find((entry) => trackerSourceId(entry) === source);
  if (project === undefined) return;
  const tasks = await trx
    .selectFrom('task')
    .innerJoin('link', 'link.task_id', 'task.id')
    .innerJoin('pr_snapshot', (join) =>
      join
        .on(sql<boolean>`lower(pr_snapshot.repo) = lower(link.repo)`)
        .onRef('pr_snapshot.number', '=', 'link.number'),
    )
    .select('task.id')
    .distinct()
    .where('task.project', '=', project.id)
    .where('task.membership', '!=', 'archived')
    .where((eb) => eb.or([eb('task.column', '!=', 'done'), eb('task.shadow_column', '!=', 'done')]))
    .where('link.entity', '=', 'pr')
    .where('link.banned', '=', 0)
    .where('pr_snapshot.state', '=', 'merged')
    .where(pastReopenFloor)
    .execute();
  await dispatchTasks(
    trx,
    tasks.map((task) => task.id),
    ctx,
  );
}
