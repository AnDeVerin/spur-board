import {
  linkPrToTask,
  mergedBefore,
  prPollingKey,
  readPrPolling,
  reconcileTaskPrs,
  replacePrTicketKeys,
  savePrPolling,
} from './pr-associations.ts';
import { scanTransaction } from './secrets.ts';
import { canonical } from './commands.ts';
import {
  JIRA_PROJECT_KEY,
  REF_NUMBER,
  RESERVED_PROJECT,
  defaultBranchViewSchema,
  entityRefSchema,
  approvalRuleOf,
  isSessionSource,
  prFactsSchema,
  prSourceId,
  sessionFactsSchema,
  ticketFactsSchema,
  trackerSourceId,
  type AcceptedObservation,
  type AdapterCore,
  type Batch,
  type Config,
  type EntityRef,
  type PollContext,
  type PrEntityRef,
  type PrFacts,
  type PrReviewRule,
  type SourceCursor,
  type SessionFacts,
  type SessionTransition,
  type SourceState,
  type TicketFacts,
  repoSlugs,
  repoSettings,
} from '@spur-board/contracts';
import { z } from 'zod';
import { sql } from 'kysely';
import {
  parseJson,
  toJson,
  warnSkippedOnce,
  type WarnSkippedRow,
  type WarnSkipped,
} from '../store/json.ts';
import type { Row } from '../store/schema.ts';
import type { Store } from '../store/store.ts';
import {
  emit,
  markTaskChanged,
  parseDefaultBranch,
  closedIssue,
  pastReopenFloor,
  projectForKey,
  projectForSource,
  ticketDone,
  taskChangeAt,
  type Trx,
} from './board-utils.ts';
import { enqueueLiveAfterFirstPoll } from './doctor.ts';
import { earliestTime, FINISHED_STATES } from './doorbells.ts';
import { reconcileMembership } from './membership-rules.ts';
import { reconcileItems } from './fromYou.ts';
import {
  recordReportedState,
  sessionExpired,
  sessionSourceIds,
  vanishSession,
} from './session-sources.ts';
import {
  applyMirror,
  dispatchDoneTickets,
  dispatchJournaled,
  dispatchMergedTickets,
  dispatchSource,
  dispatchTasks,
  pollFeedbackCursors,
  voidMarksOffHead,
} from './dispatch.ts';
import { closeTurns, rerouteDemotedWorkerTurn } from './turns.ts';
import { countCancelledChecks, NO_CANCELS, sameRun } from './cancelled-checks.ts';
import { countedChecks } from '../domain/gates.ts';
import { HOLD_KEY } from '../domain/fromYou.ts';
import { recordReviewRule } from './review-rule.ts';
import { isOperatorReview } from './review-reports.ts';
import { cancellingTurn, oursOf } from './review-rounds.ts';
import { syncReviewTask, workedColumn } from './review-tasks.ts';
import { recordApprovalPairs } from './approval-watch.ts';
import { applyCommentRead, applyPrRead, openWatches } from './holds.ts';

function refKey(ref: EntityRef): string {
  switch (ref.kind) {
    case 'pr':
      return `pr:${ref.repo.toLowerCase()}#${String(ref.number)}`;
    case 'ticket':
      return `ticket:${ref.trackerId}:${ref.id ?? ref.key}`;
    case 'session':
      return `session:${ref.id}`;
  }
}

async function updateTerminal(
  trx: Trx,
  config: Config,
  taskId: number,
  at: string,
  completeSince: ReadonlyMap<string, string>,
  blind: ReadonlySet<string>,
): Promise<void> {
  const task = await trx
    .selectFrom('task')
    .selectAll()
    .where('id', '=', taskId)
    .executeTakeFirstOrThrow();
  const project = config.projects.find((entry) => entry.id === task.project);
  if (project === undefined) return;
  // A reviews task has no ticket: it is terminal while the column the dispatcher works it from
  // is Done, since it entered Done. This keeps the mark in step after a mode switch.
  if (task.flow === 'reviews') {
    const done = workedColumn(task, project) === 'done';
    await trx
      .updateTable('task')
      .set({ terminal_at: done ? (task.terminal_at ?? at) : null })
      .where('id', '=', taskId)
      .execute();
    return;
  }
  const ticket = await trx
    .selectFrom('ticket_snapshot')
    .select('status')
    .where('task_id', '=', taskId)
    .executeTakeFirst();
  const linked = await trx
    .selectFrom('link')
    .innerJoin('pr_snapshot', (join) =>
      join
        .on(sql<boolean>`lower(pr_snapshot.repo) = lower(link.repo)`)
        .onRef('pr_snapshot.number', '=', 'link.number'),
    )
    .select('pr_snapshot.state')
    .where('link.task_id', '=', taskId)
    .where('link.entity', '=', 'pr')
    .where('link.banned', '=', 0)
    .where(pastReopenFloor)
    .execute();
  const hasOpen = linked.some((pr) => pr.state === 'open');
  const merged = linked.some((pr) => pr.state === 'merged');
  const doneTicket = ticket !== undefined && ticketDone(project, ticket.status);
  // A done ticket without a merged PR trusts `!hasOpen` only once every repo polled completely,
  // unblind, since the task's last change; before that a newly opened PR may be missing from
  // pr_snapshot. Only the repos count: they are where an open PR would show.
  const githubComplete = repoSlugs(project).every((repo) => {
    const source = prSourceId(project.id, repo);
    const complete = completeSince.get(source);
    return (
      !blind.has(source) &&
      complete !== undefined &&
      complete > (task.last_change_at ?? task.created_at)
    );
  });
  // Conflict links count too: `linked` has no pr_state filter, so an open conflict PR is in hasOpen.
  // A merged PR ends the task only with its ticket done: a split task merges more than once.
  const terminal = !hasOpen && doneTicket && (merged || githubComplete);
  await trx
    .updateTable('task')
    .set({
      terminal_at: terminal
        ? (task.terminal_at ?? (merged ? at : (task.last_change_at ?? at)))
        : null,
    })
    .where('id', '=', taskId)
    .execute();
}

async function blindReason(trx: Trx, source: string): Promise<string | null> {
  const row = await trx
    .selectFrom('source_state')
    .select('blind_reason')
    .where('source', '=', source)
    .executeTakeFirst();
  return row?.blind_reason ?? null;
}

/**
 * The default-branch colour to store, or undefined to keep the stored one: a batch without a fact
 * says nothing, and the same colour on the same branch keeps the first commit, check and run and
 * only moves `confirmedAt`. A null fact (the repo set to watchDefaultBranch: false) clears it, so
 * a later watch starts a new episode.
 */
async function nextDefaultBranch(
  trx: Trx,
  source: string,
  fact: Batch['defaultBranch'] | null,
  at: string | undefined,
): Promise<string | null | undefined> {
  if (fact === null) return null;
  if (fact === undefined || at === undefined) return undefined;
  const row = await trx
    .selectFrom('source_state')
    .select('default_branch')
    .where('source', '=', source)
    .executeTakeFirst();
  const stored = parseDefaultBranch(row?.default_branch);
  if (stored?.state === fact.state && stored.branch === fact.branch)
    return toJson(defaultBranchViewSchema, { ...stored, confirmedAt: at });
  return toJson(defaultBranchViewSchema, {
    branch: fact.branch,
    state: fact.state,
    sha: fact.sha,
    since: at,
    confirmedAt: at,
    check: fact.state === 'red' ? fact.check : null,
    url: fact.state === 'red' ? fact.url : null,
  });
}

/** Whether `source` is the PR source of a repo set to `watchDefaultBranch: false`. */
function unwatchedBranch(config: Config, source: string): boolean {
  return config.projects.some((project) =>
    repoSettings(project).some(
      ({ repo, watchDefaultBranch }) =>
        !watchDefaultBranch && prSourceId(project.id, repo) === source,
    ),
  );
}

async function sourceState(
  trx: Trx,
  source: string,
  state: SourceState,
  observedAt?: string,
  cursor?: string,
  budget?: Batch['budget'],
  defaultBranch?: Batch['defaultBranch'] | null,
  projectTitle?: string,
) {
  const branch = await nextDefaultBranch(trx, source, defaultBranch, observedAt);
  await trx
    .insertInto('source_state')
    .values({
      source,
      initialized: observedAt === undefined ? 0 : 1,
      last_complete_at: state.lastCompleteAt ?? null,
      blind_reason: state.blind?.reason ?? null,
      blind_message: state.blind?.message ?? null,
      cursor: cursor ?? null,
      observed_at: observedAt ?? null,
      gone: toJson(z.array(entityRefSchema), [...state.gone]),
      budget_remaining: budget?.remaining ?? null,
      budget_limit: budget?.limit ?? null,
      budget_reset_at: budget?.resetAt ?? null,
      default_branch: branch ?? null,
      failure_code: state.failure?.code ?? null,
      failure_message: state.failure?.message ?? null,
      project_title: projectTitle ?? null,
    })
    .onConflict((oc) =>
      oc.column('source').doUpdateSet((eb) => ({
        initialized: observedAt === undefined ? eb.ref('source_state.initialized') : 1,
        // No new complete stamp does not revoke a proof already accepted by this board.
        last_complete_at: state.lastCompleteAt ?? eb.ref('source_state.last_complete_at'),
        blind_reason: state.blind?.reason ?? null,
        blind_message: state.blind?.message ?? null,
        cursor: cursor ?? eb.ref('source_state.cursor'),
        observed_at: observedAt ?? eb.ref('source_state.observed_at'),
        gone: toJson(z.array(entityRefSchema), [...state.gone]),
        // The three budget columns come from one batch together, or keep the stored budget.
        budget_remaining:
          budget === undefined ? eb.ref('source_state.budget_remaining') : budget.remaining,
        budget_limit:
          budget === undefined ? eb.ref('source_state.budget_limit') : (budget.limit ?? null),
        budget_reset_at:
          budget === undefined ? eb.ref('source_state.budget_reset_at') : budget.resetAt,
        default_branch: branch === undefined ? eb.ref('source_state.default_branch') : branch,
        // Each report states the source's failure now; none clears the stored one.
        failure_code: state.failure?.code ?? null,
        failure_message: state.failure?.message ?? null,
        project_title: projectTitle ?? eb.ref('source_state.project_title'),
      })),
    )
    .execute();
}

/**
 * A merged pending key's open blocks were raised for the same ticket: they move to the surviving
 * task with what keeps them going (comments, threads, doorbells, items and undelivered rows).
 * Closed blocks and the journal stay with the archived row as its history.
 */
async function moveOpenWork(trx: Trx, from: number, to: number): Promise<void> {
  const blocks = await trx
    .selectFrom('block')
    .select('id')
    .where('task_id', '=', from)
    .where('state', '=', 'open')
    .execute();
  if (blocks.length === 0) return;
  const ids = blocks.map((block) => block.id);
  await trx.updateTable('block').set({ task_id: to }).where('id', 'in', ids).execute();
  for (const table of ['comment', 'conversation', 'notification', 'operator_item'] as const)
    await trx.updateTable(table).set({ task_id: to }).where('block_id', 'in', ids).execute();
  // Board-derived items have no block id; their keys name the block.
  const keys = ids.flatMap((id) => [
    `operator-block:${String(id)}`,
    `block:${String(id)}`,
    `${HOLD_KEY}${String(id)}`,
  ]);
  await trx
    .updateTable('operator_item')
    .set({ task_id: to })
    .where('task_id', '=', from)
    .where('item_key', 'in', keys)
    .execute();
  const moved = await trx
    .selectFrom('operator_item')
    .select('item_key')
    .where('task_id', '=', to)
    .where((eb) => eb.or([eb('block_id', 'in', ids), eb('item_key', 'in', keys)]))
    .execute();
  const itemKeys = moved.map((item) => item.item_key);
  await trx
    .updateTable('outbox')
    .set({ payload: sql<string>`json_set(payload, '$.taskId', ${to})` })
    .where('state', 'not in', ['done', 'dead'])
    .where(sql<number>`json_extract(payload, '$.taskId')`, '=', from)
    .where((eb) =>
      eb.or([
        eb(sql<number>`json_extract(payload, '$.blockId')`, 'in', ids),
        ...(itemKeys.length === 0
          ? []
          : [eb(sql<string>`json_extract(payload, '$.itemKey')`, 'in', itemKeys)]),
      ]),
    )
    .execute();
}

/**
 * A ticket reopened: the task keeps the time (`reopened_at`, read by `pr` for a PR it links later),
 * and its PR links not seen merged or closed yet wait for their merge (`reopen_pending_at`, read
 * by `applyPendingReopen`), since GitHub may have merged one before the reopen while the board
 * still holds an open snapshot. Then `hideMergedLinks` runs.
 */
async function setReopenFloor(trx: Trx, taskId: number, at: string): Promise<void> {
  await trx.updateTable('task').set({ reopened_at: at }).where('id', '=', taskId).execute();
  const unseen = await trx
    .selectFrom('link')
    .leftJoin('pr_snapshot', (join) =>
      join
        .on(sql<boolean>`lower(pr_snapshot.repo) = lower(link.repo)`)
        .onRef('pr_snapshot.number', '=', 'link.number'),
    )
    .select('link.id')
    .where('link.task_id', '=', taskId)
    .where('link.entity', '=', 'pr')
    .where('link.banned', '=', 0)
    .where((eb) =>
      eb.or([eb('pr_snapshot.state', 'is', null), eb('pr_snapshot.state', '=', 'open')]),
    )
    .execute();
  if (unseen.length > 0) {
    await trx
      .updateTable('link')
      .set({ reopen_pending_at: at })
      .where(
        'id',
        'in',
        unseen.map((link) => link.id),
      )
      .execute();
  }
  await hideMergedLinks(trx, taskId, at);
}

/**
 * A PR link seen merged or closed after a reopen stops waiting. Its merge counts as made before
 * the reopen when the PR's `mergedAt` is before the time the board observed the reopen; a tie
 * counts the merge. Facts without `mergedAt`, stored by an earlier version, fall back to
 * `updatedAt`, never earlier than the merge, so a later edit makes the merge count. Then the reopen hides this link only: another link
 * of the task that already counts, such as a follow-up merged after the reopen, keeps counting.
 */
async function applyPendingReopen(trx: Trx, fact: PrFacts, at: string): Promise<void> {
  if (fact.state === 'open') return;
  const pending = await trx
    .selectFrom('link')
    .select(['id', 'reopen_pending_at'])
    .where('entity', '=', 'pr')
    .where(sql<boolean>`lower(repo) = ${fact.repo.toLowerCase()}`)
    .where('number', '=', fact.number)
    .where('reopen_pending_at', 'is not', null)
    .execute();
  for (const link of pending) {
    const before = mergedBefore(fact, link.reopen_pending_at);
    await trx
      .updateTable('link')
      .set({ reopen_pending_at: null, ...(before ? { reopen_hidden_at: at } : {}) })
      .where('id', '=', link.id)
      .execute();
  }
}

/**
 * A ticket reopened after a merge: the task's PR links that are closed or merged now are hidden
 * at `at`. They stay in its history, and only the other links decide its state from now on. A
 * hidden link stays hidden. Nothing without a merged PR link that still counts.
 */
async function hideMergedLinks(trx: Trx, taskId: number, at: string): Promise<void> {
  const links = await trx
    .selectFrom('link')
    .leftJoin('pr_snapshot', (join) =>
      join
        .on(sql<boolean>`lower(pr_snapshot.repo) = lower(link.repo)`)
        .onRef('pr_snapshot.number', '=', 'link.number'),
    )
    .select(['link.id', 'link.banned', 'link.pr_open', 'pr_snapshot.state'])
    .where('link.task_id', '=', taskId)
    .where('link.entity', '=', 'pr')
    .where(pastReopenFloor)
    .execute();
  if (!links.some((link) => link.banned === 0 && link.state === 'merged')) return;
  // An open link is follow-up work: it is never hidden, so its later merge counts.
  const hidden = links
    .filter((link) => link.pr_open !== 1 || link.state === 'merged')
    .map((link) => link.id);
  await trx.updateTable('link').set({ reopen_hidden_at: at }).where('id', 'in', hidden).execute();
}

/** Applies one ticket fact; the task it applied to, or undefined when it applied to none. */
async function ticket(
  trx: Trx,
  config: Config,
  fact: TicketFacts,
  at: string,
  source: string,
): Promise<Row<'task'> | undefined> {
  if (fact.trackerId !== source) throw new Error('Ticket from an unconfigured tracker');
  await trx
    .deleteFrom('source_miss')
    .where('source', '=', source)
    .where('ref_key', '=', `ticket:${source}:${fact.key}`)
    .execute();
  const project = config.projects.find((entry) => trackerSourceId(entry) === source);
  if (project === undefined) throw new Error('Ticket from an unconfigured tracker');
  let task = await trx
    .selectFrom('task')
    .selectAll()
    .where('project', '=', project.id)
    .where('tracker_kind', '=', project.tracker.type)
    .where('tracker_id', '=', fact.id)
    .executeTakeFirst();
  const pending = await trx
    .selectFrom('task')
    .selectAll()
    .where('project', '=', project.id)
    .where('key', '=', fact.key)
    .executeTakeFirst();
  const previousKey = task?.key ?? pending?.key;
  const previousMembership = task?.membership ?? pending?.membership;
  if (task !== undefined && pending !== undefined && pending.id !== task.id) {
    const oldKey = task.key;
    await trx
      .updateTable('task')
      .set({ key: `__transfer__${String(task.id)}` })
      .where('id', '=', task.id)
      .execute();
    await trx
      .updateTable('task')
      .set({
        key: oldKey,
        manual_include: 0,
        manual_exclude: 0,
        membership: 'archived',
        archive_reason: 'manual',
      })
      .where('id', '=', pending.id)
      .execute();
    await emit(trx, 'task_archived', pending.project, pending.id, at, { reason: 'manual' });
    // A turn belongs to its task's column visit, so it ends here; the surviving task gets its own.
    await closeTurns(trx, { taskId: pending.id, reason: 'archived', at: new Date(at) });
    await moveOpenWork(trx, pending.id, task.id);
    await trx
      .updateTable('task')
      .set({
        key: fact.key,
        manual_include: pending.manual_include,
        manual_exclude: pending.manual_exclude,
        membership: pending.manual_include === 1 ? 'active' : task.membership,
        archive_reason: pending.manual_include === 1 ? null : task.archive_reason,
      })
      .where('id', '=', task.id)
      .execute();
    task = await trx
      .selectFrom('task')
      .selectAll()
      .where('id', '=', task.id)
      .executeTakeFirstOrThrow();
  }
  if (task === undefined) task = pending;
  if (task?.manual_exclude === 1) return undefined;
  if (task === undefined) {
    if (!fact.inFilter || closedIssue(project, fact.status)) return undefined;
    task = await trx
      .insertInto('task')
      .values({
        project: project.id,
        tracker_kind: project.tracker.type,
        tracker_id: fact.id,
        key: fact.key,
        membership: 'active',
        archive_reason: null,
        column: 'todo',
        shadow_column: null,
        created_at: at,
        manual_include: 0,
        manual_exclude: 0,
        last_change_at: at,
        terminal_at: null,
        archive_slot_at: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await emit(trx, 'task_added', project.id, task.id, at, { column: task.column });
  } else if (task.tracker_id !== fact.id || task.key !== fact.key) {
    await trx
      .updateTable('task')
      .set({ tracker_id: fact.id, key: fact.key, last_change_at: taskChangeAt(at) })
      .where('id', '=', task.id)
      .execute();
  }
  const previous = await trx
    .selectFrom('ticket_snapshot')
    .selectAll()
    .where('task_id', '=', task.id)
    .executeTakeFirst();
  const previousFact =
    previous === undefined ? null : parseJson(ticketFactsSchema, previous.detail);
  await trx
    .insertInto('ticket_snapshot')
    .values({
      task_id: task.id,
      status: fact.status,
      assignee: fact.assignee,
      detail: toJson(ticketFactsSchema, fact),
      source,
      observed_at: at,
      last_read_at: at,
    })
    .onConflict((oc) =>
      oc.column('task_id').doUpdateSet({
        status: fact.status,
        assignee: fact.assignee,
        detail: toJson(ticketFactsSchema, fact),
        source,
        observed_at: at,
        last_read_at: at,
      }),
    )
    .execute();
  if (
    previousFact === null ||
    comparableFacts(previousFact, 'updatedAt') !== comparableFacts(fact, 'updatedAt')
  ) {
    if (previousFact?.status !== fact.status) {
      await emit(trx, 'ticket_status_changed', project.id, task.id, at, {
        from: previousFact?.status ?? null,
        to: fact.status,
      });
      if (
        previousFact !== null &&
        ticketDone(project, previousFact.status) &&
        !ticketDone(project, fact.status)
      )
        await setReopenFloor(trx, task.id, at);
    }
    await emit(trx, 'ticket_facts_changed', project.id, task.id, at, { facts: fact });
    await markTaskChanged(trx, task.id, at);
  }
  if (
    fact.inFilter &&
    (task.membership === 'out_of_filter' || task.archive_reason === 'out_of_filter')
  ) {
    await trx
      .updateTable('task')
      .set({ membership: 'active', archive_reason: null })
      .where('id', '=', task.id)
      .execute();
    if (task.membership === 'out_of_filter')
      await emit(trx, 'flag_cleared', project.id, task.id, at, { flag: 'out_of_filter' });
    else await emit(trx, 'task_added', project.id, task.id, at, { column: task.column });
  }
  if (previousKey !== fact.key || previousMembership === 'archived')
    await reconcileTaskPrs(trx, config, task.id, at);
  return task;
}

/**
 * Only these top-level refresh timestamps are immaterial to the journal. Key order is too: a
 * stored fact and a rebuilt one (a carried review mark) differ only in it.
 */
function comparableFacts(
  facts: TicketFacts | PrFacts | SessionFacts,
  timestamp: 'updatedAt' | 'lastActivityAt',
): string {
  return canonical(Object.fromEntries(Object.entries(facts).filter(([key]) => key !== timestamp)));
}

/**
 * Applies one PR fact. `scheduled` is a complete scheduled poll, the only kind that advances the
 * cancelled-check count; `reviewRule` is the full read's review rule of a github-rules source.
 * Returns true when this poll confirmed a cancelled check as red, or changed the review rule with
 * the facts unchanged: no fact event dispatches the PR's tasks then. A `checks_changed` row lists
 * the cancelled runs still in their grace window and the ones this poll confirms; a confirm of a
 * counted check's run (`countedChecks`, by name and completion time) with the checks unchanged
 * still writes one, with `from` equal to `to`.
 */
async function pr(
  trx: Trx,
  config: Config,
  observed: PrFacts,
  at: string,
  acceptedAt: string,
  source: string,
  scheduled: boolean,
  reviewRule?: PrReviewRule,
): Promise<boolean> {
  // Positive full facts supersede this source's stale absence, including demand reads.
  await trx
    .deleteFrom('source_miss')
    .where('source', '=', source)
    .where('ref_key', '=', refKey({ kind: 'pr', repo: observed.repo, number: observed.number }))
    .execute();
  const old = await trx
    .selectFrom('pr_snapshot')
    .selectAll()
    .where(sql<boolean>`lower(repo) = ${observed.repo.toLowerCase()}`)
    .where('number', '=', observed.number)
    .executeTakeFirst();
  const previous = old === undefined ? null : parseJson(prFactsSchema, old.detail);
  // A PR this source found for review stays so when a later read carries no mark (the flow was
  // removed, or a probe or reopen read it): otherwise its key would link it to a dev task.
  const fact: PrFacts =
    observed.foundBy === undefined && old?.source === source && previous?.foundBy === 'review'
      ? { ...observed, foundBy: 'review' }
      : observed;
  const mergedSeenAt =
    fact.state !== 'merged' ? null : old?.state === 'merged' ? old.merged_seen_at : acceptedAt;
  const recheckAt =
    fact.state === 'closed' ? new Date(Date.parse(at) + 6 * 60 * 60_000).toISOString() : null;
  // Preserve a legacy owner's processing/deadline before another source replaces the shared row.
  if (old !== undefined && previous !== null && old.source !== source)
    await savePrPolling(trx, old.source, previous, old.closed_recheck_at, true);
  await savePrPolling(trx, source, fact, recheckAt);
  const changed =
    previous === null ||
    comparableFacts(previous, 'updatedAt') !== comparableFacts(fact, 'updatedAt');
  await trx
    .insertInto('pr_snapshot')
    .values({
      repo: old?.repo ?? fact.repo,
      number: fact.number,
      head_sha: fact.headSha,
      head_branch: fact.headBranch,
      state: fact.state,
      draft: fact.draft ? 1 : 0,
      mergeable: fact.mergeable,
      merge_state: fact.mergeState,
      detail: toJson(prFactsSchema, fact),
      source,
      observed_at: at,
      closed_recheck_at: recheckAt,
      merged_seen_at: mergedSeenAt,
    })
    .onConflict((oc) =>
      oc.columns(['repo', 'number']).doUpdateSet({
        closed_recheck_at: recheckAt,
        merged_seen_at: mergedSeenAt,
        head_sha: fact.headSha,
        head_branch: fact.headBranch,
        state: fact.state,
        draft: fact.draft ? 1 : 0,
        mergeable: fact.mergeable,
        merge_state: fact.mergeState,
        detail: toJson(prFactsSchema, fact),
        source,
        observed_at: at,
      }),
    )
    .execute();
  await replacePrTicketKeys(trx, source, old?.repo ?? fact.repo, fact.number, fact.ticketKeys);
  if (old !== undefined && old.head_sha.toLowerCase() !== fact.headSha.toLowerCase()) {
    await voidMarksOffHead(trx, {
      repo: fact.repo,
      number: fact.number,
      head: fact.headSha,
      at,
    });
  }
  const project = projectForSource(config, source);
  if (project === undefined) return false;
  const cancels =
    project.checksGate === 'dev'
      ? NO_CANCELS
      : await countCancelledChecks(trx, source, fact, scheduled);
  const confirmed = cancels.confirmed.length > 0;
  // A confirm writes a row only for a cancelled run among the checks History and the gate count.
  const confirmRow = countedChecks(fact).some(
    (check) => check.state === 'cancelled' && cancels.confirmed.some((run) => sameRun(run, check)),
  );
  // Only a github-rules project's source keeps a review rule row; others make no call.
  const ruled =
    approvalRuleOf(project) === 'github-rules' &&
    (await recordReviewRule(trx, source, fact, reviewRule, at, project.operatorGithubLogin));
  for (const key of fact.ticketKeys) {
    const task = await trx
      .selectFrom('task')
      .selectAll()
      .where('project', '=', project.id)
      .where('key', '=', key)
      .executeTakeFirst();
    if (task === undefined || task.membership === 'archived') continue;
    await linkPrToTask(trx, task, fact, at);
  }
  const linkedPrs = await trx
    .selectFrom('link')
    .select(['id', 'task_id', 'pr_state', 'source', 'banned'])
    .where('entity', '=', 'pr')
    .where(sql<boolean>`lower(repo) = ${fact.repo.toLowerCase()}`)
    .where('number', '=', fact.number)
    .execute();
  if (fact.state === 'open' && linkedPrs.length > 0) {
    // A reopened PR counts again: its later merge or close must not fall back under the floor.
    await trx
      .updateTable('link')
      .set({ reopen_hidden_at: null })
      .where(
        'id',
        'in',
        linkedPrs.map((link) => link.id),
      )
      .where('reopen_hidden_at', 'is not', null)
      .execute();
  }
  for (const link of linkedPrs) {
    if (fact.state !== 'open' || link.banned === 1) {
      await trx
        .updateTable('link')
        .set({ pr_open: fact.state === 'open' ? 1 : 0 })
        .where('id', '=', link.id)
        .execute();
      continue;
    }
    const other = await trx
      .selectFrom('link')
      .select(['id', 'source'])
      .where('task_id', '=', link.task_id)
      .where('entity', '=', 'pr')
      .where('pr_state', '=', 'active')
      .where('pr_open', '=', 1)
      .where('banned', '=', 0)
      .where('id', '!=', link.id)
      .executeTakeFirst();
    if (other !== undefined && link.source === 'manual' && other.source !== 'manual') {
      await trx
        .updateTable('link')
        .set({ pr_state: 'conflict' })
        .where('id', '=', other.id)
        .execute();
      await trx
        .updateTable('link')
        .set({ pr_state: 'active', pr_open: 1 })
        .where('id', '=', link.id)
        .execute();
    } else if (other !== undefined) {
      await trx
        .updateTable('link')
        .set({ pr_state: 'conflict', pr_open: 1 })
        .where('id', '=', link.id)
        .execute();
    } else {
      await trx.updateTable('link').set({ pr_open: 1 }).where('id', '=', link.id).execute();
    }
  }
  await applyPendingReopen(trx, fact, at);
  // Before the early return: a PR stored before the reviews flow gets its task on its next read.
  await syncReviewTask(trx, project, fact, at, previous?.state);
  // Before the early return too: a watched pull request is checked on every read of its facts.
  await applyPrRead(trx, config, fact, at);
  if (!changed && !confirmRow) return confirmed || ruled;
  const links = await trx
    .selectFrom('link')
    .select(['task_id'])
    .where('entity', '=', 'pr')
    .where(sql<boolean>`lower(repo) = ${fact.repo.toLowerCase()}`)
    .where('number', '=', fact.number)
    .execute();
  for (const link of links) {
    const task = await trx
      .selectFrom('task')
      .selectAll()
      .where('id', '=', link.task_id)
      .executeTakeFirstOrThrow();
    if (previous?.headSha !== fact.headSha && previous !== null)
      await emit(trx, 'head_moved', task.project, task.id, at, {
        repo: fact.repo,
        pr: fact.number,
        from: previous.headSha,
        to: fact.headSha,
      });
    const from = previous === null ? null : checksJson(previous);
    if ((from !== null && from !== checksJson(fact)) || confirmRow)
      await emit(trx, 'checks_changed', task.project, task.id, at, {
        repo: fact.repo,
        pr: fact.number,
        from,
        to: checksJson(fact),
        sha: fact.headSha,
        ...(cancels.waiting.length > 0 && { waiting: cancels.waiting }),
        ...(confirmed && { confirmed: cancels.confirmed }),
      });
    if (previous !== null && previous.mergeable !== fact.mergeable)
      await emit(trx, 'mergeable_changed', task.project, task.id, at, {
        repo: fact.repo,
        pr: fact.number,
        from: previous.mergeable,
        to: fact.mergeable,
      });
    if (previous !== null && previous.state !== fact.state)
      await emit(trx, 'pr_state_changed', task.project, task.id, at, {
        repo: fact.repo,
        pr: fact.number,
        from: previous.state,
        to: fact.state,
      });
    for (const review of fact.reviews) {
      const oldReview = previous?.reviews.find((entry) => entry.reviewer === review.reviewer);
      if (
        oldReview === undefined ||
        oldReview.submittedAt !== review.submittedAt ||
        oldReview.state !== review.state
      ) {
        // A journal row cannot be corrected: while a cancellation is not confirmed, the agent's late
        // report may still name the review.
        const owner = config.projects.find((entry) => entry.id === task.project);
        const ours = owner === undefined ? undefined : oursOf(owner);
        const operatorReview =
          task.flow === 'reviews' &&
          review.reviewer.toLowerCase() === ours?.login.toLowerCase() &&
          (await cancellingTurn(trx, task.id)) === undefined &&
          (await isOperatorReview(trx, task.id, review));
        await emit(trx, 'review_submitted', task.project, task.id, at, {
          repo: fact.repo,
          pr: fact.number,
          reviewer: review.reviewer,
          state: review.state,
          ...(operatorReview ? { operatorReview } : {}),
        });
      }
    }
    if (!changed) continue;
    await emit(trx, 'pr_facts_changed', task.project, task.id, at, { facts: fact });
    await markTaskChanged(trx, task.id, at);
  }
  return confirmed;
}

const checksJson = (facts: PrFacts) => JSON.stringify([facts.checks, facts.requiredChecks]);

// The key matches in any letter case, not after a letter or digit and not before a digit,
// so WEBDEV-56 is not found in XWEBDEV-56 or WEBDEV-5698.
function branchHasKey(branch: string, key: string): boolean {
  const text = branch.toLowerCase();
  const needle = key.toLowerCase();
  for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, index + 1)) {
    if (!/[a-z0-9]/.test(text[index - 1] ?? '') && !/[0-9]/.test(text[index + needle.length] ?? ''))
      return true;
  }
  return false;
}

/** The Jira task key at the end of a session's `/browse/` link. */
const BROWSE_KEY = new RegExp(`/browse/(${JIRA_PROJECT_KEY}-${REF_NUMBER})$`);

/** Parse a published task URL without deciding whether that task is currently known. */
function sessionTaskKey(url: string): string | undefined {
  const candidate = BROWSE_KEY.exec(url)?.[1] ?? /\/issues\/([1-9]\d*)$/.exec(url)?.[1];
  return candidate === undefined
    ? undefined
    : url.includes('/issues/')
      ? `${new URL(url).pathname.split('/').slice(1, 3).join('/')}#${candidate}`
      : candidate;
}

/** Select one explicit label before resolving its task; unknown selections never fall through. */
async function resolveSessionLabels(trx: Trx, config: Config, links: SessionFacts['links']) {
  let key: string | undefined;
  let role: 'worker' | 'other' | undefined;
  for (const label of ['board-worker', 'board-other'] as const) {
    const url = links[label];
    if (url === undefined) continue;
    key = sessionTaskKey(url);
    role = label === 'board-worker' ? 'worker' : 'other';
    if (key !== undefined) break;
  }
  const project = key === undefined ? null : projectForKey(config, key);
  if (key === undefined || project === null) return { key, role, task: undefined };
  const exact = await trx.selectFrom('task').selectAll().where('key', '=', key).executeTakeFirst();
  if (exact !== undefined || project.tracker.type !== 'github-issues' || !key.includes('#'))
    return { key, role, task: exact };
  // GitHub owner and repository names ignore letter case: one project task in another spelling
  // matches, and the task keeps its stored key.
  const cased = await trx
    .selectFrom('task')
    .selectAll()
    .where('project', '=', project.id)
    .where(sql<boolean>`lower(key) = ${key.toLowerCase()}`)
    .limit(2)
    .execute();
  return { key, role, task: cased.length === 1 ? cased[0] : undefined };
}

/** History is journaled without changing snapshots, links or task change times. */
async function sessionTransition(trx: Trx, config: Config, edge: SessionTransition): Promise<void> {
  const projects = config.projects.filter((project) =>
    project.spurProjects.some((spur) => spur.name === edge.spurProject),
  );
  const { task } = await resolveSessionLabels(trx, config, edge.links);
  if (task !== undefined) {
    await emit(trx, 'session_state_changed', task.project, task.id, edge.at, {
      session: edge.session,
      from: edge.from,
      to: edge.to,
      transition: edge,
    });
  } else {
    for (const project of projects)
      await emit(trx, 'session_state_changed', project.id, null, edge.at, {
        session: edge.session,
        from: edge.from,
        to: edge.to,
        transition: edge,
      });
  }
}

async function session(
  trx: Trx,
  config: Config,
  fact: SessionFacts,
  at: string,
  source: string,
  ambiguousBranches: ReadonlySet<string>,
  feedEnabled: boolean,
  dropped: Map<string, string>,
  reportedState: SessionFacts['health'] | undefined,
): Promise<void> {
  const old = await trx
    .selectFrom('session_snapshot')
    .selectAll()
    .where('id', '=', fact.id)
    .executeTakeFirst();
  // A snapshot of a source still configured is that source's alone: another source's report of
  // the same id never rewrites or reopens it. A source no longer configured, such as a renamed
  // one, hands its sessions to the source that lists them.
  if (old !== undefined && old.source !== source && sessionSourceIds(config).includes(old.source)) {
    dropped.set(fact.id, old.source);
    return;
  }
  const previous = old === undefined ? null : parseJson(sessionFactsSchema, old.detail);
  const changed =
    previous === null ||
    comparableFacts(previous, 'lastActivityAt') !== comparableFacts(fact, 'lastActivityAt');
  // A listed session keeps endedAt null in a finished state; this is when it stopped taking rings.
  // A session relisted finished after an end or absence stopped at the earliest of those, which
  // this listing clears.
  const finishedAt = FINISHED_STATES.includes(fact.lifecycle)
    ? (earliestTime([old?.finished_at, old?.ended_at, old?.absent_since]) ?? at)
    : null;
  await trx
    .insertInto('session_snapshot')
    .values({
      id: fact.id,
      spur_project: fact.spurProject,
      branch: fact.branch,
      pr: fact.pr === null ? null : `${fact.pr.repo}#${String(fact.pr.number)}`,
      raw_state: fact.lifecycle,
      state: fact.lifecycle,
      first_seen: old?.first_seen ?? at,
      last_seen: at,
      ended_at: fact.endedAt,
      end_reason: fact.endReason,
      detail: toJson(sessionFactsSchema, fact),
      source,
      observed_at: at,
      absent_since: null,
      finished_at: finishedAt,
    })
    .onConflict((oc) =>
      oc.column('id').doUpdateSet({
        branch: fact.branch,
        pr: fact.pr === null ? null : `${fact.pr.repo}#${String(fact.pr.number)}`,
        raw_state: fact.lifecycle,
        state: fact.lifecycle,
        last_seen: at,
        ended_at: fact.endedAt,
        end_reason: fact.endReason,
        detail: toJson(sessionFactsSchema, fact),
        source,
        observed_at: at,
        absent_since: null,
        finished_at: finishedAt,
      }),
    )
    .execute();
  // Only the hold of a ring's send reads it: no event and no task change.
  if (reportedState !== undefined) await recordReportedState(trx, fact.id, reportedState, at);
  const orchestrator = config.projects.some((project) =>
    project.spurProjects.some(
      (spur) => spur.name === fact.spurProject && spur.role === 'orchestrator',
    ),
  );
  // Accepted identity also corrects links created before a project changed role, including bans.
  if (orchestrator) {
    const demoted = await trx
      .updateTable('link')
      .set({ role: 'other' })
      .where('entity', '=', 'session')
      .where('session_id', '=', fact.id)
      .where('role', '=', 'worker')
      .returning(['task_id', 'source'])
      .execute();
    const linked = await trx
      .selectFrom('link')
      .select(['task_id', 'source'])
      .where('entity', '=', 'session')
      .where('session_id', '=', fact.id)
      .where('role', '=', 'other')
      .execute();
    for (const link of linked) {
      const rerouted = await rerouteDemotedWorkerTurn(trx, {
        taskId: link.task_id,
        sessionId: fact.id,
        at: new Date(at),
        config,
      });
      if (!rerouted && !demoted.some((entry) => entry.task_id === link.task_id)) continue;
      const task = await trx
        .selectFrom('task')
        .select('project')
        .where('id', '=', link.task_id)
        .executeTakeFirstOrThrow();
      await emit(trx, 'link_added', task.project, link.task_id, at, {
        entity: 'session',
        session: fact.id,
        role: 'other',
        source: link.source,
        facts: fact,
        reason: 'Configured orchestrator sessions cannot be task workers.',
      });
    }
  }
  // Explicit ticket links are read before branch inference and keep their first role.
  const explicit = await resolveSessionLabels(trx, config, fact.links);
  let key = explicit.key;
  let role = orchestrator && explicit.role === 'worker' ? ('other' as const) : explicit.role;
  // A pr field names the worker only from the PR's head branch; otherwise the branch rules run
  // first and the PR's task is the fallback, linked as other.
  let prOnlyKey: string | undefined;
  if (key === undefined && fact.pr !== null) {
    const linked = await trx
      .selectFrom('link')
      .innerJoin('task', 'task.id', 'link.task_id')
      .leftJoin('pr_snapshot', (join) =>
        join
          .on(sql<boolean>`lower(pr_snapshot.repo) = lower(link.repo)`)
          .onRef('pr_snapshot.number', '=', 'link.number'),
      )
      .select(['task.key', 'task.project', 'pr_snapshot.head_branch'])
      .where('link.entity', '=', 'pr')
      .where(sql<boolean>`lower(link.repo) = ${fact.pr.repo.toLowerCase()}`)
      .where('link.number', '=', fact.pr.number)
      .where('link.banned', '=', 0)
      .executeTakeFirst();
    const project = config.projects.find((entry) => entry.id === linked?.project);
    if (
      linked !== undefined &&
      project?.spurProjects.some((spur) => spur.name === fact.spurProject && spur.role === 'worker')
    ) {
      if (fact.branch !== null && linked.head_branch === fact.branch) key = linked.key;
      else prOnlyKey = linked.key;
    }
  }
  if (key === undefined && fact.branch !== null) {
    const tasks = await trx
      .selectFrom('task')
      .selectAll()
      .where('membership', '!=', 'archived')
      .execute();
    const branchPrs = await trx
      .selectFrom('link')
      .innerJoin('pr_snapshot', (join) =>
        join
          .on(sql<boolean>`lower(pr_snapshot.repo) = lower(link.repo)`)
          .onRef('pr_snapshot.number', '=', 'link.number'),
      )
      .select(['link.task_id', 'pr_snapshot.head_branch'])
      .where('link.entity', '=', 'pr')
      .where('pr_snapshot.head_branch', '=', fact.branch)
      .where('link.banned', '=', 0)
      .execute();
    const matches = tasks.filter((task) => {
      const project = config.projects.find((entry) => entry.id === task.project);
      return (
        project?.spurProjects.some(
          (spur) => spur.name === fact.spurProject && spur.role === 'worker',
        ) === true &&
        ((fact.branch !== null && branchHasKey(fact.branch, task.key)) ||
          branchPrs.some((pr) => pr.task_id === task.id))
      );
    });
    if (matches.length === 1) {
      const candidate = matches[0];
      const worker =
        candidate === undefined
          ? undefined
          : await trx
              .selectFrom('link')
              .select('id')
              .where('task_id', '=', candidate.id)
              .where('entity', '=', 'session')
              .where('role', '=', 'worker')
              .where('banned', '=', 0)
              .executeTakeFirst();
      if (!ambiguousBranches.has(fact.branch) || worker !== undefined) key = candidate?.key;
    }
  }
  const fromLabel = role !== undefined;
  if (key === undefined && prOnlyKey !== undefined) {
    key = prOnlyKey;
    role = 'other';
  }
  if (key !== undefined) {
    const task =
      explicit.key !== undefined
        ? explicit.task
        : projectForKey(config, key) === null
          ? undefined
          : await trx.selectFrom('task').selectAll().where('key', '=', key).executeTakeFirst();
    if (task !== undefined) {
      const existing = await trx
        .selectFrom('link')
        .selectAll()
        .where('entity', '=', 'session')
        .where('session_id', '=', fact.id)
        .where('task_id', '=', task.id)
        .executeTakeFirst();
      if (existing === undefined) {
        const worker = await trx
          .selectFrom('link')
          .selectAll()
          .where('task_id', '=', task.id)
          .where('entity', '=', 'session')
          .where('role', '=', 'worker')
          .where('banned', '=', 0)
          .executeTakeFirst();
        const chosenRole = role ?? (worker === undefined ? 'worker' : 'other');
        await trx
          .insertInto('link')
          .values({
            task_id: task.id,
            entity: 'session',
            repo: null,
            number: null,
            pr_state: null,
            session_id: fact.id,
            role: chosenRole,
            source: fromLabel ? 'spawn_link' : 'branch',
            banned: 0,
            created_at: at,
            ticket_key: null,
            pr_open: null,
          })
          .execute();
        await emit(trx, 'link_added', task.project, task.id, at, {
          entity: 'session',
          session: fact.id,
          role: chosenRole,
          source: fromLabel ? 'spawn_link' : 'branch',
          facts: fact,
        });
      }
    }
  }
  if (!changed) return;
  const links = await trx
    .selectFrom('link')
    .select(['task_id'])
    .where('entity', '=', 'session')
    .where('session_id', '=', fact.id)
    .execute();
  for (const link of links) {
    const task = await trx
      .selectFrom('task')
      .selectAll()
      .where('id', '=', link.task_id)
      .executeTakeFirstOrThrow();
    if (!feedEnabled && previous?.lifecycle !== fact.lifecycle && previous !== null)
      await emit(trx, 'session_state_changed', task.project, task.id, at, {
        session: fact.id,
        from: previous.lifecycle,
        to: fact.lifecycle,
      });
    await emit(trx, 'session_facts_changed', task.project, task.id, at, { facts: fact });
    await markTaskChanged(trx, task.id, at);
  }
}

/**
 * The PRs of a GitHub source's repo that still have an unbanned link to a dev task that is not
 * archived, one per ref key. A PR linked only to archived tasks is not polled; restoring the
 * task brings it back on the next poll. `out_of_filter` tasks keep their PRs. A reviews task's PR
 * is read as a PR found for review, only by its own project's source while it runs the flow.
 * `withArchived` also returns the PRs linked only to archived dev tasks, which `task.add` can
 * restore without a PR read.
 */
async function linkedPrs(db: Trx, source: string, withArchived = false): Promise<PrEntityRef[]> {
  if (!source.startsWith('github:')) return [];
  const repo = source.slice(source.lastIndexOf(':') + 1);
  const links = await db
    .selectFrom('link')
    .innerJoin('task', 'task.id', 'link.task_id')
    .select(['link.repo', 'link.number'])
    .where('link.entity', '=', 'pr')
    .where(sql<boolean>`lower(link.repo) = ${repo.toLowerCase()}`)
    .where('link.banned', '=', 0)
    .$if(!withArchived, (query) => query.where('task.membership', '!=', 'archived'))
    .where('task.flow', '=', 'dev')
    .execute();
  const prs = links.flatMap((link) =>
    link.repo === null || link.number === null
      ? []
      : [{ kind: 'pr' as const, repo: link.repo, number: link.number }],
  );
  return [...new Map(prs.map((ref) => [refKey(ref), ref])).values()];
}

const heldFeedbackSchema = prFactsSchema.shape.feedback.unwrap();

/** The held comment histories of `prs` (A10); a row that does not parse is skipped. */
async function heldContinuations(
  db: Trx,
  source: string,
  prs: readonly PrEntityRef[],
): Promise<NonNullable<PollContext['continuations']>> {
  if (prs.length === 0) return [];
  const byKey = new Map(prs.map((ref) => [refKey(ref), ref]));
  const rows = await db
    .selectFrom('pr_continuation')
    .selectAll()
    .where('source', '=', source)
    .where('ref_key', 'in', [...byKey.keys()])
    .orderBy('ref_key')
    .execute();
  return rows.flatMap((row) => {
    const ref = byKey.get(row.ref_key);
    if (ref === undefined) return [];
    let feedback;
    try {
      feedback = parseJson(heldFeedbackSchema, row.feedback);
    } catch {
      return [];
    }
    // Opaque to core (A10): stored as the adapter issued it and passed back unread.
    const resume = row.resume as SourceCursor | null;
    return [{ ref, resume, feedback }];
  });
}

/** Applies a `pr` item's `continuation` (A10): omitted keeps the row, null drops it. */
async function holdContinuation(
  trx: Trx,
  source: string,
  item: Extract<Batch['items'][number], { kind: 'pr' }>,
): Promise<void> {
  if (item.continuation === undefined) return;
  const key = refKey({ kind: 'pr', repo: item.facts.repo, number: item.facts.number });
  if (item.continuation === null) {
    await trx
      .deleteFrom('pr_continuation')
      .where('source', '=', source)
      .where('ref_key', '=', key)
      .execute();
    return;
  }
  const held = {
    resume: item.continuation.resume,
    feedback: toJson(heldFeedbackSchema, item.facts.feedback ?? []),
  };
  await trx
    .insertInto('pr_continuation')
    .values({ source, ref_key: key, ...held })
    .onConflict((oc) => oc.columns(['source', 'ref_key']).doUpdateSet(held))
    .execute();
}

/** Reported cost only; shared remaining-budget changes do not measure consumption. */
async function recordUsage(
  trx: Trx,
  source: string,
  usage: Batch['usage'],
  now: number,
): Promise<void> {
  if (usage === undefined) return;
  await trx
    .deleteFrom('source_cost')
    .where('at', '<=', new Date(now - 3_600_000).toISOString())
    .execute();
  await trx
    .insertInto('source_cost')
    .values({ source, at: new Date(now).toISOString(), points: usage.points })
    .execute();
}

/** Core's adapter-facing port. Every accepted batch and its source state share one transaction. */
export function createObservationCore(deps: {
  store: Store;
  config: Config;
  clock: { now(): number };
  productVersion?: string;
  /** Logs a stored JSON row a lenient read skipped; core calls it once per row. */
  warn?: WarnSkippedRow;
  /**
   * Logs a session report dropped because another configured source owns the stored session;
   * core calls it once per source and session id. Must not throw.
   */
  warnSession?: (
    fields: { source: string; session: string; storedSource: string },
    message: string,
  ) => void;
}): AdapterCore & {
  notice(kind: 'unknown_state' | 'unknown_status', value: string): Promise<void>;
  /**
   * The `observedAt` of each source's latest effective-complete batch since this process
   * started. Unlike the persisted `source_state.last_complete_at`, it starts empty, so the
   * terminal and archive checks wait for a fresh complete poll after every restart.
   */
  completeSince: Map<string, string>;
  /**
   * When each source became usable (not blind) in this process: the `observedAt` of its first
   * non-blind observation since start or since it was last blind. A blind observation or report
   * removes it; a non-blind report and non-blind degraded spells (stale, budget wait) leave it.
   */
  healthySince: Map<string, string>;
  /** Reports a skipped malformed row; pass it to `tickBoard` so both share one dedupe set. */
  warnSkipped: WarnSkipped;
} {
  const { store, config, clock } = deps;
  const transact = <T>(fn: (trx: Trx) => Promise<T>) => scanTransaction(store, config, fn, clock);
  const completeSince = new Map<string, string>();
  const healthySince = new Map<string, string>();
  const warnSkipped = warnSkippedOnce(deps.warn);
  const warnedSessions = new Set<string>();
  function warnDropped(source: string, dropped: ReadonlyMap<string, string>): void {
    for (const [session, storedSource] of dropped) {
      const key = JSON.stringify([source, session]);
      if (warnedSessions.has(key)) continue;
      warnedSessions.add(key);
      deps.warnSession?.(
        { source, session, storedSource },
        'session report dropped: another session source owns it',
      );
    }
  }
  return {
    completeSince,
    healthySince,
    warnSkipped,
    async context(source) {
      const state = await store.db
        .selectFrom('source_state')
        .selectAll()
        .where('source', '=', source)
        .executeTakeFirst();
      const project = projectForSource(config, source);
      const tickets =
        project !== undefined && source === trackerSourceId(project)
          ? (
              await store.db
                .selectFrom('task')
                .leftJoin('ticket_snapshot', 'ticket_snapshot.task_id', 'task.id')
                .select([
                  'task.key',
                  'task.tracker_id',
                  'task.manual_include',
                  'ticket_snapshot.detail',
                ])
                .where('project', '=', project.id)
                .where('membership', '!=', 'archived')
                .execute()
            ).flatMap((task) => {
              const detail =
                task.detail === null ? null : parseJson(ticketFactsSchema, task.detail);
              const outside = detail !== null && !detail.inFilter;
              const openIssue =
                project.tracker.type === 'github-issues' &&
                detail !== null &&
                !closedIssue(project, detail.status);
              return task.manual_include === 1 || outside || openIssue
                ? [
                    {
                      kind: 'ticket' as const,
                      trackerId: source,
                      ...(task.tracker_id === null ? {} : { id: task.tracker_id }),
                      key: task.key,
                    },
                  ]
                : [];
            })
          : [];
      const linked = await linkedPrs(store.db, source);
      const snapshots = source.startsWith('github:')
        ? await store.db
            .selectFrom('pr_snapshot')
            .selectAll()
            .where(
              sql<boolean>`lower(repo) = ${source.slice(source.lastIndexOf(':') + 1).toLowerCase()}`,
            )
            .execute()
        : [];
      const pollingRows = source.startsWith('github:')
        ? await store.db
            .selectFrom('meta')
            .select(['key', 'value'])
            .where('key', 'like', `pr-poll:${source}:%`)
            .execute()
        : [];
      const polling = new Map(pollingRows.map((row) => [row.key, row.value]));
      const linkedKeys = new Set(linked.map(refKey));
      const terminalPrs: NonNullable<PollContext['terminalPrs']>[number][] = [];
      const prRechecks: PrEntityRef[] = [];
      // Open PRs this source found for review: read each poll, so a removed request or a close
      // reaches the snapshot even when discovery no longer selects the PR. Only while the project
      // runs the reviews flow: a flow-less read stamps no mark, and the PR would link by key.
      const reviewsFlow = project?.flows?.reviews !== undefined;
      const forReview: PrEntityRef[] = [];
      for (const row of snapshots) {
        let value: unknown;
        try {
          value = JSON.parse(row.detail);
        } catch {
          continue;
        }
        const parsed = prFactsSchema.safeParse(value);
        if (!parsed.success) continue;
        const ref: PrEntityRef = { kind: 'pr', repo: row.repo, number: row.number };
        if (
          reviewsFlow &&
          row.source === source &&
          parsed.data.foundBy === 'review' &&
          parsed.data.state === 'open' &&
          !linkedKeys.has(refKey(ref))
        )
          forReview.push(ref);
        if (parsed.data.state !== 'merged' && parsed.data.state !== 'closed') continue;
        const processed =
          row.source === source
            ? {
                state: parsed.data.state,
                headSha: parsed.data.headSha,
                recheckAt: row.closed_recheck_at,
              }
            : readPrPolling(polling.get(prPollingKey(source, ref)));
        if (
          processed === undefined ||
          processed.state !== parsed.data.state ||
          processed.headSha.toLowerCase() !== parsed.data.headSha.toLowerCase()
        )
          continue;
        terminalPrs.push({ ref, state: parsed.data.state === 'merged' ? 'merged' : 'closed' });
        if (
          parsed.data.state === 'closed' &&
          linkedKeys.has(refKey(ref)) &&
          (processed.recheckAt === null || Date.parse(processed.recheckAt) <= clock.now())
        )
          prRechecks.push(ref);
      }
      const terminal = new Set(terminalPrs.map(({ ref }) => refKey(ref)));
      const requested = [...linked, ...forReview].filter((ref) => !terminal.has(refKey(ref)));
      // No dev task links these, archived ones included, so no gate reads their checks and a
      // restored task cannot open a turn on reused facts: the adapter may reuse them.
      const devLinked = new Set(
        forReview.length === 0 ? [] : (await linkedPrs(store.db, source, true)).map(refKey),
      );
      const reviewOnlyPrs = forReview.filter(
        (ref) => !terminal.has(refKey(ref)) && !devLinked.has(refKey(ref)),
      );
      const sessions = isSessionSource(source)
        ? (
            await store.db
              .selectFrom('link')
              .innerJoin('session_snapshot', 'session_snapshot.id', 'link.session_id')
              .select('link.session_id')
              .where('link.entity', '=', 'session')
              .where('session_snapshot.source', '=', source)
              .where('session_snapshot.ended_at', 'is', null)
              .execute()
          ).flatMap((link) =>
            link.session_id === null ? [] : [{ kind: 'session' as const, id: link.session_id }],
          )
        : [];
      // A curator or orchestrator session may have no link, yet a ring needs to know at once when it is gone.
      const curators = config.projects.flatMap((project) =>
        project.spurProjects
          .filter((spur) => spur.role === 'curator' || spur.role === 'orchestrator')
          .map((spur) => spur.name),
      );
      if (isSessionSource(source) && curators.length > 0) {
        const rows = await store.db
          .selectFrom('session_snapshot')
          .select('id')
          .where('source', '=', source)
          .where('spur_project', 'in', curators)
          .where('ended_at', 'is', null)
          .execute();
        sessions.push(...rows.map((row) => ({ kind: 'session' as const, id: row.id })));
      }
      const misses = await store.db
        .selectFrom('source_miss')
        .selectAll()
        .where('source', '=', source)
        .execute();
      const feedbackCursors = await pollFeedbackCursors(store.db, config, linked);
      const continuations = await heldContinuations(store.db, source, linked);
      const commentWatches =
        project !== undefined && source === trackerSourceId(project)
          ? await openWatches(store.db, project)
          : [];
      return {
        terminalPrs,
        prRechecks,
        observe: {
          prs: requested,
          tickets,
          sessions: [...new Map(sessions.map((ref) => [refKey(ref), ref])).values()],
        },
        ...(state?.cursor === null || state === undefined
          ? {}
          : {
              cursor: state.cursor as NonNullable<
                Awaited<ReturnType<AdapterCore['context']>>['cursor']
              >,
            }),
        missCounts: misses.flatMap((row) => {
          const ref = parseJson(entityRefSchema, row.ref);
          return ref.kind === 'session' ? [] : [{ ref, count: row.misses }];
        }),
        ...(feedbackCursors.length === 0 ? {} : { feedbackCursors }),
        ...(continuations.length === 0 ? {} : { continuations }),
        ...(reviewOnlyPrs.length === 0 ? {} : { reviewOnlyPrs }),
        ...(commentWatches.length === 0 ? {} : { commentWatches }),
      };
    },
    async observe(source, observation: AcceptedObservation) {
      const { batch } = observation;
      // Read once: every scan pass must build the same gateway strings (`scanTransaction`).
      const now = clock.now();
      let acceptedAt: string | undefined;
      // The reports another source owns, from the pass that committed.
      const dropped = new Map<string, string>();
      await transact(async (trx) => {
        dropped.clear();
        // Acceptance starts once we hold the write lock. Keep the time across scan replays.
        acceptedAt ??= new Date(clock.now()).toISOString();
        const wasBlind = await blindReason(trx, source);
        // Capture the prior deadline before this batch replaces source_state. A fresh poll
        // may be the first event after a gap, before any tick or stale-state report.
        const previousSpur = isSessionSource(source)
          ? await trx
              .selectFrom('source_state')
              .select('last_complete_at')
              .where('source', '=', source)
              .executeTakeFirst()
          : undefined;
        // This source's own previous complete poll, not the other session sources'.
        const spurGap = sessionExpired(
          config,
          new Map(previousSpur === undefined ? [] : [[source, previousSpur]]),
          Date.parse(batch.observedAt),
          [source],
        );
        await sourceState(
          trx,
          source,
          observation.state,
          batch.observedAt,
          batch.cursor,
          batch.budget,
          unwatchedBranch(config, source) ? null : batch.defaultBranch,
          batch.mirror?.title,
        );
        await recordUsage(trx, source, batch.usage, now);
        for (const probe of batch.prProbes ?? []) {
          if (probe.status !== 'closed') continue;
          const recheckAt = new Date(Date.parse(batch.observedAt) + 6 * 60 * 60_000).toISOString();
          const row = await trx
            .selectFrom('pr_snapshot')
            .selectAll()
            .where(sql<boolean>`lower(repo) = ${probe.ref.repo.toLowerCase()}`)
            .where('number', '=', probe.ref.number)
            .where('state', '=', 'closed')
            .executeTakeFirst();
          if (row === undefined) continue;
          const saved = await trx
            .selectFrom('meta')
            .select('value')
            .where('key', '=', prPollingKey(source, probe.ref))
            .executeTakeFirst();
          const processed =
            row.source === source
              ? { ...parseJson(prFactsSchema, row.detail), state: 'closed' as const }
              : readPrPolling(saved?.value);
          if (processed !== undefined)
            await savePrPolling(
              trx,
              source,
              {
                repo: probe.ref.repo,
                number: probe.ref.number,
                state: processed.state,
                headSha: processed.headSha,
                ...(processed.ticketKeys === undefined ? {} : { ticketKeys: processed.ticketKeys }),
              },
              recheckAt,
            );
          await trx
            .updateTable('pr_snapshot')
            .set({ closed_recheck_at: recheckAt })
            .where('source', '=', source)
            .where(sql<boolean>`lower(repo) = ${probe.ref.repo.toLowerCase()}`)
            .where('number', '=', probe.ref.number)
            .where('state', '=', 'closed')
            .execute();
        }
        const project = config.projects.find((entry) => trackerSourceId(entry) === source);
        for (const outcome of observation.outcomes) {
          const ref = outcome.ref;
          const answer = batch.entities.find((entity) => refKey(entity.ref) === refKey(ref));
          const confirmedMissingAt =
            project?.tracker.type === 'github-issues' &&
            ref.kind === 'ticket' &&
            ref.trackerId === source &&
            batch.complete &&
            outcome.gone &&
            answer?.status === 'not_found'
              ? batch.observedAt
              : null;
          await trx
            .insertInto('source_miss')
            .values({
              source,
              ref_key: refKey(ref),
              ref: toJson(entityRefSchema, ref),
              misses: outcome.misses,
              gone: outcome.gone ? 1 : 0,
              outcome: answer?.status ?? null,
              confirmed_missing_at: confirmedMissingAt,
            })
            .onConflict((oc) =>
              oc.columns(['source', 'ref_key']).doUpdateSet({
                misses: outcome.misses,
                gone: outcome.gone ? 1 : 0,
                outcome: answer?.status ?? null,
                ...(answer?.status === 'ok' && { confirmed_missing_at: null }),
                ...(confirmedMissingAt !== null && {
                  confirmed_missing_at: sql<string>`max(coalesce(source_miss.confirmed_missing_at, ${confirmedMissingAt}), ${confirmedMissingAt})`,
                }),
              }),
            )
            .execute();
        }
        const branchCounts = new Map<string, number>();
        for (const item of batch.items)
          if (
            item.kind === 'session' &&
            item.facts.branch !== null &&
            item.facts.links['board-worker'] === undefined &&
            item.facts.links['board-other'] === undefined
          )
            branchCounts.set(item.facts.branch, (branchCounts.get(item.facts.branch) ?? 0) + 1);
        const ambiguous = new Set(
          [...branchCounts].filter(([, count]) => count > 1).map(([branch]) => branch),
        );
        const orderedItems = [...batch.items].sort((left, right) => {
          const rank = (item: typeof left) =>
            item.kind === 'ticket'
              ? 0
              : item.kind === 'pr'
                ? 1
                : item.facts.links['board-worker'] === undefined
                  ? 3
                  : 2;
          return rank(left) - rank(right);
        });
        // PRs whose cancelled check this poll confirmed red, or whose review rule changed: no fact
        // changed, so no event dispatches their tasks.
        const confirmedCancels: PrFacts[] = [];
        for (const item of orderedItems) {
          if (item.kind === 'ticket') {
            const task = await ticket(trx, config, item.facts, batch.observedAt, source);
            if (task !== undefined && item.comments !== undefined)
              await applyCommentRead(trx, config, task, item.comments, batch.observedAt);
          } else if (item.kind === 'pr') {
            if (
              await pr(
                trx,
                config,
                item.facts,
                batch.observedAt,
                acceptedAt,
                source,
                observation.effectiveComplete,
                item.reviewRule,
              )
            )
              confirmedCancels.push(item.facts);
            await holdContinuation(trx, source, item);
            await recordApprovalPairs(trx, item.facts, item.approvalPairs);
          } else
            await session(
              trx,
              config,
              item.facts,
              batch.observedAt,
              source,
              ambiguous,
              batch.sessionTransitions !== undefined,
              dropped,
              item.reportedState,
            );
        }
        // Reconcile current tasks before resolving the history's explicit event-time task links.
        for (const edge of batch.sessionTransitions ?? [])
          await sessionTransition(trx, config, edge);
        // A held history outlives no unbanned link to a task that is not archived: a discovered
        // PR left unlinked drops it here, and so, on purpose, does a PR whose only links are on
        // archived tasks. A restored task's PR reads its history again on the next poll.
        const linked = (await linkedPrs(trx, source)).map(refKey);
        await trx
          .deleteFrom('pr_continuation')
          .where('source', '=', source)
          .$if(linked.length > 0, (query) => query.where('ref_key', 'not in', linked))
          .execute();
        for (const entity of batch.entities) {
          if (entity.ref.kind !== 'session' || entity.status !== 'not_found') continue;
          const old = await trx
            .selectFrom('session_snapshot')
            .selectAll()
            .where('id', '=', entity.ref.id)
            .executeTakeFirst();
          // Only a session's own source ends it.
          if (old === undefined || old.ended_at !== null || old.source !== source) continue;
          await vanishSession(trx, old, batch.observedAt);
        }
        // A complete poll that omits a session starts its absence; a later listing clears it.
        if (observation.effectiveComplete)
          await trx
            .updateTable('session_snapshot')
            .set({ absent_since: batch.observedAt })
            .where('source', '=', source)
            .where('absent_since', 'is', null)
            .where('last_seen', '<', batch.observedAt)
            .execute();
        if (observation.effectiveComplete) {
          if (project !== undefined) {
            const seen = new Set(
              batch.items.flatMap((item) =>
                item.kind === 'ticket' && item.facts.inFilter ? [item.facts.id] : [],
              ),
            );
            const unresolved = new Set(
              batch.entities.flatMap((entity) =>
                entity.ref.kind === 'ticket' &&
                entity.status !== 'ok' &&
                !observation.outcomes.some(
                  (outcome) => refKey(outcome.ref) === refKey(entity.ref) && outcome.gone,
                )
                  ? [entity.ref.id ?? entity.ref.key]
                  : [],
              ),
            );
            const rows = await trx
              .selectFrom('ticket_snapshot')
              .innerJoin('task', 'task.id', 'ticket_snapshot.task_id')
              .select([
                'ticket_snapshot.task_id',
                'ticket_snapshot.detail',
                'task.tracker_id',
                'task.key',
                'task.membership',
              ])
              .where('task.project', '=', project.id)
              .where('task.manual_include', '=', 0)
              .where('task.manual_exclude', '=', 0)
              .execute();
            for (const row of rows) {
              if (project.tracker.type === 'github-issues' && row.membership === 'archived')
                continue;
              if (
                unresolved.has(row.key) ||
                (row.tracker_id !== null &&
                  (seen.has(row.tracker_id) || unresolved.has(row.tracker_id)))
              )
                continue;
              const fact = parseJson(ticketFactsSchema, row.detail);
              if (!fact.inFilter || closedIssue(project, fact.status)) continue;
              const outside = { ...fact, inFilter: false };
              await trx
                .updateTable('ticket_snapshot')
                .set({ detail: toJson(ticketFactsSchema, outside), observed_at: batch.observedAt })
                .where('task_id', '=', row.task_id)
                .execute();
              await emit(trx, 'ticket_facts_changed', project.id, row.task_id, batch.observedAt, {
                facts: outside,
              });
              await trx
                .updateTable('task')
                .set({ last_change_at: taskChangeAt(batch.observedAt) })
                .where('id', '=', row.task_id)
                .execute();
            }
          }
        }
        const currentComplete = new Map(completeSince);
        if (observation.effectiveComplete) currentComplete.set(source, batch.observedAt);
        const states = await trx
          .selectFrom('source_state')
          .select(['source', 'blind_reason'])
          .execute();
        const blind = new Set(
          states.filter((state) => state.blind_reason !== null).map((state) => state.source),
        );
        const activeTasks = await trx
          .selectFrom('task')
          .select('id')
          .where('membership', '!=', 'archived')
          .execute();
        for (const task of activeTasks)
          await updateTerminal(trx, config, task.id, batch.observedAt, currentComplete, blind);
        await reconcileMembership(trx, config, currentComplete, batch.observedAt, warnSkipped);
        const dispatchContext = {
          config,
          at: new Date(batch.observedAt),
          complete: currentComplete,
        };
        const recovered = wasBlind !== null && observation.state.blind === undefined;
        if ((observation.effectiveComplete && !completeSince.has(source)) || recovered)
          await dispatchSource(trx, source, dispatchContext);
        if (observation.effectiveComplete) await dispatchDoneTickets(trx, source, dispatchContext);
        await dispatchMergedTickets(trx, source, dispatchContext);
        const confirmedTasks: number[] = [];
        for (const fact of confirmedCancels) {
          const links = await trx
            .selectFrom('link')
            .select('task_id')
            .where('entity', '=', 'pr')
            .where(sql<boolean>`lower(repo) = ${fact.repo.toLowerCase()}`)
            .where('number', '=', fact.number)
            .execute();
          confirmedTasks.push(...links.map((link) => link.task_id));
        }
        if (confirmedTasks.length > 0) await dispatchTasks(trx, confirmedTasks, dispatchContext);
        // Only a complete read places tasks; the mirror moves are journaled for the pass below.
        if (observation.effectiveComplete && batch.mirror !== undefined)
          await applyMirror(trx, {
            source,
            readiness: batch.mirror.readiness,
            at: dispatchContext.at,
            config,
          });
        await dispatchJournaled(trx, dispatchContext);
        await reconcileItems(
          trx,
          config,
          now,
          currentComplete,
          warnSkipped,
          isSessionSource(source) &&
            observation.effectiveComplete &&
            (!completeSince.has(source) || spurGap)
            ? { source, at: Date.parse(batch.observedAt) }
            : undefined,
          healthySince,
        );
        if (deps.productVersion !== undefined)
          await enqueueLiveAfterFirstPoll(trx, {
            config,
            productVersion: deps.productVersion,
            completeSince: currentComplete,
            blind,
            at: batch.observedAt,
          });
      });
      warnDropped(source, dropped);
      if (observation.effectiveComplete) completeSince.set(source, batch.observedAt);
      if (observation.state.blind !== undefined) healthySince.delete(source);
      else if (!healthySince.has(source)) healthySince.set(source, batch.observedAt);
    },
    async reportSourceState(source, state, usage) {
      const now = clock.now();
      await transact(async (trx) => {
        const wasBlind = await blindReason(trx, source);
        await sourceState(trx, source, state);
        await recordUsage(trx, source, usage, now);
        if (wasBlind !== null && state.blind === undefined)
          await dispatchSource(trx, source, { config, at: new Date(now), complete: completeSince });
        await reconcileItems(trx, config, now, completeSince, warnSkipped, undefined, healthySince);
      });
      if (state.blind !== undefined) healthySince.delete(source);
    },
    notice(kind, value) {
      const at = new Date(clock.now()).toISOString();
      return transact(async (trx) => {
        const key = `spur-notice:${kind}:${value}`;
        const old = await trx
          .selectFrom('meta')
          .select('key')
          .where('key', '=', key)
          .executeTakeFirst();
        if (old !== undefined) return;
        await trx.insertInto('meta').values({ key, value: 'true' }).execute();
        await emit(trx, 'spur_unknown_state', RESERVED_PROJECT, null, at, { kind, value });
      });
    },
  };
}
