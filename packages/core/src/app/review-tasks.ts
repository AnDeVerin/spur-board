import {
  columnOrchestrator,
  eventPayloadSchemas,
  prSourceId,
  repoSlugs,
  REVIEWS_DONE_REASONS,
  type ActorId,
  type AnyColumnId,
  type ColumnId,
  type Config,
  type PrFacts,
  type PrState,
  type ReviewsDoneReason,
} from '@spur-board/contracts';
import { sql } from 'kysely';
import { modeOf } from '../domain/flows.ts';
import { reviewsWait } from '../domain/waits-for.ts';
import {
  ourRequests,
  reviewsPlacement,
  roundStarter,
  type ReviewsFacts,
  type ReviewsOptions,
  type ReviewsPlacement,
} from '../domain/reviews-rules.ts';
import type { Row } from '../store/schema.ts';
import { emit, taskChangeAt, taskPr, type Trx } from './board-utils.ts';
import { retireEndedTask, retireTaskBlocks } from './archive.ts';
import { enqueueReviewsLine } from './outbox.ts';
import { REVIEW_COLUMN } from './review-reports.ts';
import {
  cancellingRefusal,
  cancellingTurn,
  isCancelling,
  onDevTask,
  oursOf,
  readReviewsPr,
  reviewsRoundHeld,
  roundBlocked,
  roundFacts,
  roundRefusals,
  SHADOW_REFUSAL,
  sourceRefusal,
  tasksWithPr,
  visitTurn,
  type Refusal,
} from './review-rounds.ts';
import { writeTaskColumn } from './task-column.ts';
import { closeTurns, openTurn } from './turns.ts';

// The reviews task of a pull request found for review: created on the first open read, placed by
// the round rules, Done when the pull request merges or closes or the request to us is withdrawn,
// archived from Done by the weekly slot, and back when the rules place it out of Done again. The
// tracker never knows it.

/** The column a reviews task starts in; the store takes it as `REVIEW_COLUMN`. */
const START: AnyColumnId = 'agent-review';

type Project = Config['projects'][number];

/** The reviewer request that found the PR: the flow's reviewer login or one of its teams. */
function requestedFrom(project: Project, fact: PrFacts) {
  const ours = oursOf(project);
  return ours === undefined ? undefined : ourRequests(fact, ours)[0];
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

/** The round rules' inputs for `task` of `project`, besides its facts. */
export function placementOptions(
  project: Project,
  task: Row<'task'>,
  state: Omit<ReviewsOptions, 'roundOnNewHeadAfterApprove' | 'owner'>,
): ReviewsOptions {
  return {
    roundOnNewHeadAfterApprove: project.flows?.reviews?.roundOnNewHeadAfterApprove ?? true,
    owner: task.review_owner,
    ...state,
  };
}

/** The round rules' inputs for a task in Done, which no round runs in. */
const IN_DONE = { roundRunning: false, inDone: true } as const;

/** Whether reviews task `task` still works its PR: on the board and not in Done. */
export function reviewsTaskLive(task: Row<'task'>, project: Project): boolean {
  return task.membership !== 'archived' && workedColumn(task, project) !== 'done';
}

/**
 * Tells each dev task in `holders` of `fact`, whose PR it holds, that a review is asked of us:
 * one `review_requested` per task and PR, ever, so neither a later read nor a new request
 * repeats it. A review of ours without a pending request is no request.
 */
async function tellHolders(
  trx: Trx,
  project: Project,
  fact: PrFacts,
  at: string,
  holders: readonly Row<'task'>[],
): Promise<void> {
  const reviewer = requestedFrom(project, fact)?.id;
  if (fact.foundBy !== 'review' || fact.state !== 'open' || reviewer === undefined) return;
  for (const task of holders) {
    const told = await trx
      .selectFrom('event')
      .select('id')
      .where('task_id', '=', task.id)
      .where('kind', '=', 'review_requested')
      .where(sql<boolean>`lower(json_extract(payload, '$.repo')) = ${fact.repo.toLowerCase()}`)
      .where(sql<boolean>`json_extract(payload, '$.pr') = ${fact.number}`)
      .executeTakeFirst();
    if (told !== undefined) continue;
    await emit(trx, 'review_requested', task.project, task.id, at, {
      repo: fact.repo,
      pr: fact.number,
      reviewer,
    });
  }
}

/**
 * Keeps the reviews task of `fact`, a PR read by a source of `project`, in step with it: brings
 * back a task the board archived when the round rules, reading the PR as a task in Done, place it
 * in a column other than Done, and creates the task of an open PR selected for review. An active
 * task is left to the dispatcher, which moves it to Done when the PR ends. A task the operator
 * archived stays archived, a read without round facts brings back none, and every task stays as
 * it is while `project` has no reviews flow. `previousState` is the PR's state before this read:
 * a PR that was not open is reopened. Creation skips a PR any task links and a key any task
 * holds, so a key names one task on the board. While a dev task on the board holds the PR, no
 * task is created or brought back: the dev task is told of the request once (`tellHolders`).
 */
export async function syncReviewTask(
  trx: Trx,
  project: Project,
  fact: PrFacts,
  at: string,
  previousState: PrState | undefined,
): Promise<void> {
  // Once the flow is removed its tasks stay as they are: a read that still carries the mark,
  // by a poll or by `task --refresh`, neither ends nor brings back a task.
  const ours = oursOf(project);
  if (ours === undefined) return;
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
  if (task === undefined || !reviewsTaskLive(task, project)) {
    const holders = await tasksWithPr(trx, {
      project: project.id,
      flow: 'dev',
      repo: fact.repo,
      number: fact.number,
    });
    if (holders.length > 0) {
      await tellHolders(trx, project, fact, at, holders);
      return;
    }
  }
  if (task !== undefined) {
    if (!archivedByBoard(task) || fact.state !== 'open' || fact.foundBy !== 'review') return;
    // Judged as the dispatcher then judges it, so an unchanged read never revives a task the
    // rules keep in Done, and the dispatcher moves a revived task where it was revived to.
    const facts = await roundFacts(trx, task, fact, ours);
    if (facts === null) return;
    const { column, reason } = reviewsPlacement(facts, placementOptions(project, task, IN_DONE));
    if (column === null || column === 'done' || reason === null || reason === 'merged') return;
    // The dispatcher writes the column in the same batch: the revival journals `task_added`.
    await trx
      .updateTable('task')
      .set({
        membership: 'active',
        archive_reason: null,
        terminal_at: null,
        last_change_at: taskChangeAt(at),
        // A round queued before the archive ended with it.
        round_queued: 0,
      })
      .where('id', '=', task.id)
      .execute();
    await emit(trx, 'task_added', task.project, task.id, at, {
      column,
      repo: fact.repo,
      pr: fact.number,
      reason,
      ...(previousState !== undefined && previousState !== 'open' ? { reopened: true } : {}),
      ...(reason === 'review_due' ? { startedBy: roundStarter(facts) } : {}),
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
      column: REVIEW_COLUMN,
      shadow_column: modeOf(project, 'reviews') === 'shadow' ? REVIEW_COLUMN : null,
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

/** Whether the board archived `task` at the end of its work: not the operator, by hand. */
function archivedByBoard(task: Row<'task'>): boolean {
  return (
    task.membership === 'archived' && task.archive_reason === 'done' && task.manual_exclude === 0
  );
}

/** The column the dispatcher works a reviews task from: the shadow column in shadow mode. */
export function workedColumn(task: Row<'task'>, project: Project): AnyColumnId {
  return modeOf(project, 'reviews') === 'shadow'
    ? (task.shadow_column ?? task.column)
    : task.column;
}

/** Whether reviews task `task` is in Done: its worked column is, or the board archived it. */
function inDone(task: Row<'task'>, project: Project): boolean {
  return workedColumn(task, project) === 'done' || archivedByBoard(task);
}

/** The journal events that write a task's column or shadow column, or bring it back. */
const COLUMN_EVENTS = [
  'task_added',
  'task_moved',
  'task_shadow_moved',
  'task_manually_moved',
  'task_corrected',
  'task_mirror_moved',
] as const;

/**
 * Whether the board brought reviews task `task` back from its Done archive and no column write
 * followed: its latest column event is a revival, a `task_added` with a reason. Revival judges
 * the task as in Done, and the archived row may keep a column other than Done (a 1.9.0 archive,
 * or a shadow Done a switch to `on` cleared), so the dispatcher judges it on the same basis.
 */
async function revivedFromDone(trx: Trx, task: Row<'task'>): Promise<boolean> {
  const last = await trx
    .selectFrom('event')
    .select(['kind', 'payload'])
    .where('task_id', '=', task.id)
    .where('kind', 'in', COLUMN_EVENTS)
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (last?.kind !== 'task_added') return false;
  const parsed = eventPayloadSchemas.task_added.safeParse(JSON.parse(last.payload));
  return parsed.success && parsed.data.reason !== undefined;
}

const isDoneReason = (reason: string): reason is ReviewsDoneReason =>
  (REVIEWS_DONE_REASONS as readonly string[]).includes(reason);

/**
 * Where the round rules place `task` with `facts`. Without round facts only the end rule holds:
 * a merged or closed pull request ends the task, else it holds; so a read without round facts
 * never moves a task out of Done.
 */
function placeReviewTask(
  pr: PrFacts | null,
  facts: ReviewsFacts | null,
  options: ReviewsOptions,
): Pick<ReviewsPlacement, 'column' | 'reason' | 'roundDue'> {
  if (facts !== null) return reviewsPlacement(facts, options);
  if (pr === null || pr.state === 'open') return { column: null, reason: null, roundDue: false };
  return { column: 'done', reason: pr.state, roundDue: false };
}

/**
 * Why reviews task `task` is in Done, or undefined when it is not in Done (its worked column is
 * Done, or the board archived it). Read, never journaled: the round rules' reason when they place
 * the task in Done from its stored facts; else the reason of its last move into Done that no mode
 * switch made; else the stored PR state, merged or closed. While the reviews of ours are hidden
 * (`readReviewsPr`, `scoped`), an ended PR gives its state: nothing tells if it was reviewed. It
 * writes nothing.
 */
async function reviewsDoneReason(
  trx: Trx,
  task: Row<'task'>,
  project: Project,
  scoped = false,
): Promise<ReviewsDoneReason | undefined> {
  if (!inDone(task, project)) return undefined;
  const read = await readReviewsPr(trx, task, project, scoped);
  if (read?.hidden === true && read.pr !== null && read.pr.state !== 'open') return read.pr.state;
  if (read?.facts != null) {
    const options = placementOptions(project, task, IN_DONE);
    const { column, reason } = reviewsPlacement(read.facts, options);
    if (column === 'done' && reason !== null && isDoneReason(reason)) return reason;
  }
  const moves = await trx
    .selectFrom('event')
    .select(['kind', 'payload'])
    .where('task_id', '=', task.id)
    .where('kind', 'in', ['task_moved', 'task_shadow_moved'])
    .orderBy('id', 'desc')
    .execute();
  for (const move of moves) {
    const payload: unknown = JSON.parse(move.payload);
    const parsed =
      eventPayloadSchemas[
        move.kind === 'task_moved' ? 'task_moved' : 'task_shadow_moved'
      ].safeParse(payload);
    if (!parsed.success || parsed.data.to !== 'done') continue;
    const { reason } = parsed.data;
    if (reason !== undefined && isDoneReason(reason)) return reason;
  }
  return read?.pr?.state === 'merged' ? 'merged' : 'closed';
}

/**
 * What only task views show of a reviews task: why it ended, its unconfirmed cancellation, and the
 * pull request it is worked on (`taskPr`) when that is not the one it was created for.
 */
export async function reviewsView(trx: Trx, task: Row<'task'>, project: Project | undefined) {
  if (task.flow !== 'reviews') return {};
  const doneReason =
    project === undefined ? undefined : await reviewsDoneReason(trx, task, project);
  const cancelling = await cancellingTurn(trx, task.id);
  const pr = await taskPr(trx, task.id);
  const ref = pr === null ? null : `${pr.repo}#${String(pr.number)}`;
  return {
    ...(doneReason === undefined ? {} : { doneReason }),
    ...(cancelling === undefined ? {} : { cancelling }),
    ...(ref === null || ref.toLowerCase() === task.tracker_id ? {} : { reviewPr: ref }),
  };
}

/** Every reason `review.round` refuses reviews task `task` now, the one it names first. */
export async function reviewsRoundRefusals(
  trx: Trx,
  task: Row<'task'>,
  project: Project,
  { config, blind }: { config: Config; blind: (source: string) => boolean },
): Promise<Refusal[]> {
  const read = await readReviewsPr(trx, task, project);
  const cancelling = await cancellingTurn(trx, task.id);
  return [
    ...(cancelling === undefined ? [] : [cancellingRefusal(cancelling)]),
    ...(modeOf(project, 'reviews') === 'shadow' ? [SHADOW_REFUSAL] : []),
    ...(read !== null && blind(prSourceId(project.id, read.link.repo))
      ? [sourceRefusal(read.link.repo)]
      : []),
    ...roundRefusals(read?.facts ?? null, {
      orchestrated: columnOrchestrator(config, project.id, START) !== 'none',
      onDevTask:
        read !== null &&
        workedColumn(task, project) === 'done' &&
        (await onDevTask(trx, project, read.link)),
    }),
  ];
}

/**
 * Whether a review round of the agent is due on reviews task `task`, by the round rules or asked for
 * by the operator and still queued, when no round runs. It counts also while nothing can open its
 * turn: no orchestrator is bound, or the last round was submitted without an answer
 * (`reviewsRoundHeld`). Null means unknown: no PR link, no readable snapshot, or an open PR
 * without round facts.
 */
export async function reviewsRoundDue(
  trx: Trx,
  task: Row<'task'>,
  project: Project,
): Promise<boolean | null> {
  const read = await readReviewsPr(trx, task, project);
  if (read === null || read.pr === null) return null;
  const { pr, facts } = read;
  if (facts === null) return pr.state === 'open' ? null : false;
  if (task.round_queued === 1 && facts.state === 'open' && !facts.draft) return true;
  return placeReviewTask(pr, facts, placementOptions(project, task, { roundRunning: false }))
    .roundDue;
}

/** The feed line of a reviews task's move into Done, by its reason. */
const ENDED_LINES: Record<ReviewsDoneReason, string> = {
  merged: 'ended: merged',
  merged_before_review: 'merged before review',
  closed: 'ended: closed',
  request_withdrawn: 'ended: request withdrawn',
  skipped: 'ended: skipped: trivial change',
};

/**
 * Places reviews task `task` by the round rules. Writes nothing while `project` has no reviews
 * flow, the task has no PR link or its GitHub source is blind, or the rules hold or keep the
 * column. Done is not final: a task in Done leaves it whenever the rules place it elsewhere,
 * unless a dev task on the board holds its PR; a task the board revived from its Done archive
 * counts as in Done until a column write follows (`revivedFromDone`), so it lands where its
 * revival journaled it. In shadow mode it moves the shadow column, journaled as
 * `task_shadow_moved`, and opens no turn. In `on` mode it moves the column as a new visit, closes
 * the visit's turns and journals `task_moved`. Three things keep the task in Review, or bring it
 * there, whatever the facts of an open PR say: a running round (a taken, unclosed turn of the
 * visit), a cancelled turn of the visit whose stop is not confirmed, and a round the operator asked
 * for that nothing blocks (`roundBlocked`), queued or as its untaken turn. An untaken turn closes
 * `moved` when the round is neither due nor asked for in the visit, or the head moved. Then a due
 * or asked round in Review opens one turn for the bound orchestrator on the current head; a due one
 * waits while the visit's last round was submitted without an answer in the facts
 * (`reviewsRoundHeld`). `round_queued` is cleared when the asked turn opens, when a dev task holds
 * the PR of a task in Done, and when the rules place the task in Done, unless only a draft delays
 * the round. A task the operator reviews leaves Review also when the facts decide nothing, and
 * Author or Approved when they also hold no verdict of ours. Each column write sets `terminal_at`:
 * the time it entered Done, else null. A move into Done closes the task's open blocks with outcome
 * `archived` (`retireTaskBlocks`); any read of a merged or closed PR, in either mode, also ends its
 * rings and cancels its unsent ones (`retireEndedTask`). In `on` mode a move into Done, and a move
 * out of Approved for a round a new commit starts (`roundStarter`), each write one feed line
 * (`enqueueReviewsLine`) unless `slack.feedLines` switches it off.
 */
export async function dispatchReviewTask(
  trx: Trx,
  task: Row<'task'>,
  project: Project,
  blind: (source: string) => boolean,
  ctx: { at: Date; config: Config; actor?: ActorId | undefined },
): Promise<void> {
  if (project.flows?.reviews === undefined) return;
  const read = await readReviewsPr(trx, task, project);
  if (read === null || blind(prSourceId(project.id, read.link.repo))) return;
  const { at, config } = ctx;
  const shadow = modeOf(project, 'reviews') === 'shadow';
  const from = workedColumn(task, project);
  const open = shadow ? undefined : await visitTurn(trx, task);
  const unclosed = open?.closed_at === null ? open : undefined;
  const held = from === 'done' && (await onDevTask(trx, project, read.link));
  const orchestrated = columnOrchestrator(config, project.id, START) !== 'none';
  const holds =
    (unclosed !== undefined && unclosed.acked_at !== null) ||
    (open !== undefined && isCancelling(open));
  const wanted =
    !shadow && !holds && (task.round_queued === 1 || unclosed?.started_by === 'operator');
  const blocked = (facts: ReviewsFacts | null) =>
    roundBlocked(facts, { orchestrated, onDevTask: held }) !== null;
  const asked = wanted && !blocked(read.facts);
  // A draft alone delays the round, so it stays queued, in Done too.
  const delayed = wanted && !blocked(read.facts && { ...read.facts, draft: false });
  const { column, reason, roundDue } = placeReviewTask(
    read.pr,
    read.facts,
    placementOptions(project, task, {
      roundRunning: holds || asked,
      inDone: from === 'done' || (await revivedFromDone(trx, task)),
      inReview: from === START,
      inVerdictColumn: from === 'author' || from === 'approved',
    }),
  );
  const move =
    held || column === null || reason === null || column === from ? null : { column, reason };
  // The store types a column as a dev column; `writeTaskColumn` checks it is a reviews column.
  const to = move?.column as ColumnId;
  const terminal_at = move?.column === 'done' ? (task.terminal_at ?? at.toISOString()) : null;
  // Its open blocks end with the request. The PR's end, wherever the task is, Done included, in
  // either mode, also ends its rings, as the archive at the PR's end did before Done held the task.
  const retire = { actor: 'system', at: at.toISOString() } as const;
  if (read.pr !== null && read.pr.state !== 'open') await retireEndedTask(trx, task, retire);
  else if (move?.column === 'done') await retireTaskBlocks(trx, task, retire);
  if (task.round_queued === 1 && (asked || held || (column === 'done' && !delayed)))
    await trx.updateTable('task').set({ round_queued: 0 }).where('id', '=', task.id).execute();
  if (shadow) {
    if (move === null) return;
    await emit(trx, 'task_shadow_moved', task.project, task.id, at.toISOString(), {
      from,
      to: move.column,
      reason: move.reason,
    });
    await writeTaskColumn(trx, task, { shadow_column: to, terminal_at });
    return;
  }
  let current = task;
  if (move !== null) {
    current = await writeTaskColumn(trx, task, {
      column: to,
      column_epoch: task.column_epoch + 1,
      last_change_at: taskChangeAt(at.toISOString()),
      terminal_at,
    });
    await closeTurns(trx, { taskId: task.id, reason: 'moved', at });
    await emit(trx, 'task_moved', task.project, task.id, at.toISOString(), {
      from,
      to: move.column,
      reason: move.reason,
    });
    const byNewCommit = !asked && read.facts !== null && roundStarter(read.facts) === 'new_commit';
    const line =
      move.column === 'done' && isDoneReason(move.reason)
        ? ENDED_LINES[move.reason]
        : from === 'approved' && move.reason === 'review_due' && byNewCommit
          ? `new commit ${(read.pr?.headSha ?? '').slice(0, 7).toLowerCase()} after approval`
          : null;
    if (line !== null)
      await enqueueReviewsLine(trx, {
        task: current,
        line: move.column === 'done' ? 'reviewEnded' : 'reviewNewCommit',
        anchor: `moved:${String(task.id)}:${String(current.column_epoch)}`,
        text: line,
        config,
        at,
      });
  }
  // A turn nobody took holds nothing (trap 3), unless the operator asked for it: when the round is
  // neither due nor asked for in the same visit, a draft for one, it closes `moved`; on a new head
  // it closes `moved` too, so the round opens anew below on that head. A taken turn runs on to its
  // submit. Without round facts the rules cannot tell, so the turn stays.
  const head = read.pr?.headSha.toLowerCase();
  const untaken = move === null && read.facts !== null && unclosed?.acked_at === null;
  const headMoved =
    untaken && head !== undefined && unclosed.head_sha !== null && unclosed.head_sha !== head;
  if (untaken && ((!roundDue && !asked) || headMoved))
    await closeTurns(trx, { taskId: task.id, reason: 'moved', at });
  if (
    current.column !== REVIEW_COLUMN ||
    !(roundDue || asked) ||
    read.facts === null ||
    head === undefined ||
    !orchestrated ||
    (!asked && (await reviewsRoundHeld(trx, current, read.facts)))
  )
    return;
  await openTurn(trx, {
    task: current,
    reason: `${asked ? 'new round asked by the operator' : 'review due'} on ${head.slice(0, 7)}`,
    handed: [],
    at,
    config,
    opener: ctx.actor,
    startedBy: asked ? 'operator' : headMoved ? 'new_commit' : roundStarter(read.facts),
  });
}

/**
 * What reviews task `task` waits for, as `task.get --why` reads it, with `open` its unclosed turn;
 * `scoped` is for an integration (`readReviewsPr`).
 */
export async function reviewsTaskWait(
  trx: Trx,
  task: Row<'task'>,
  project: Project,
  open: Row<'turn'> | undefined,
  scoped = false,
) {
  const read = await readReviewsPr(trx, task, project, scoped);
  return reviewsWait({
    ref: task.key,
    archived: task.membership !== 'archived' ? null : archivedByBoard(task) ? 'board' : 'operator',
    column: workedColumn(task, project),
    doneReason: await reviewsDoneReason(trx, task, project, scoped),
    cancelling: (await cancellingTurn(trx, task.id)) ?? null,
    turn:
      open === undefined
        ? null
        : { id: `T${String(open.id)}`, column: open.column, addressee: open.role },
    held: read?.facts != null && (await reviewsRoundHeld(trx, task, read.facts)),
    head: read?.pr?.headSha.toLowerCase() ?? null,
    onDevTask: read !== null && (await onDevTask(trx, project, read.link)),
  });
}
