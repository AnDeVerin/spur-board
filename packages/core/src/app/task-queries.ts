import {
  parseActorId,
  PR_STATES,
  TASK_HOLDS,
  type ActorId,
  type Config,
} from '@spur-board/contracts';
import { sql, type Selectable } from 'kysely';
import { dispatchHolds } from '../domain/dispatch.ts';
import { flowOf, modeOf } from '../domain/flows.ts';
import { evaluateGate, explainGates, HOLD_ONLY, type HoldOnlyReason } from '../domain/gates.ts';
import { gateWaitsFor, waitsFor } from '../domain/waits-for.ts';
import type { TaskTable } from '../store/schema.ts';
import { authorize, isOperator, projectTarget } from './authorize.ts';
import {
  authorizationTarget,
  answeredVia,
  answeredViaColumn,
  blockTarget,
  blockView,
  commentView,
  subjectTarget,
  taskBlockViews,
  withoutBlockOpenings,
} from './blocks.ts';
import { approvalViews, type ApprovalView } from './approval-watch.ts';
import { linkView, moveViews, parsePr, taskView, type Trx } from './board-utils.ts';
import { CommandError } from './commands.ts';
import { holdBlocks } from './hold-blocks.ts';
import { readOpenHolds } from './holds.ts';
import { unreadBy, unreadComments } from './comment-readers.ts';
import { blindSources, readInput } from './dispatch.ts';
import { notificationAddressedTo } from './doorbells.ts';
import { historyEvents } from './history.ts';
import { storedKey } from './membership.ts';
import { latestSubmissions } from './submissions.ts';
import { linkedPrFacts } from './status-views.ts';
import { inboxCancellations, otherFlowTasks } from './review-rounds.ts';
import { reviewsTaskWait, reviewsView } from './review-tasks.ts';
import { submittedWithoutCommit } from './submit-without-commit.ts';
import type { Query } from './queries.ts';
import { blockSubject, rowSubject, taskSubject } from './subject.ts';
import { taskTurns } from './task-turns.ts';
import { sessionLinkSources, taskSessions } from './task-sessions.ts';
import { turnView } from './turn-view.ts';
import { turnNotification } from './turns.ts';

type Task = Selectable<TaskTable>;

/** How many of the last moves `task.get --why` shows. */
const WHY_MOVES = 5;

/** The fact each hold-only gate reason waits for, as `--why` names it. */
const WAITING_FOR: Record<HoldOnlyReason, string> = {
  checks_pending: 'waiting for CI',
  mergeable_unknown: 'waiting for GitHub to compute mergeability',
  comment_history_incomplete: 'waiting for the board to read the full PR comment history',
  merge_state_unknown: 'GitHub has not computed the merge state yet',
  review_rule_unreadable: 'the GitHub review rule for the base branch could not be read',
};

/** The review rule waits of `approvalRule: github-rules` that are not hold-only, as `--why` names them. */
const RULE_WAITS = {
  review_rule_blocked: 'merge blocked by the GitHub review rule',
  changes_requested: 'changes requested',
} as const;

/** The projects `actor` sees; `scope` is an integration caller's, and only it has one. */
export function visibleProjects(
  config: Config,
  actor: ActorId,
  scope?: ReadonlySet<string>,
): ReadonlySet<string> {
  if (scope !== undefined) return scope;
  return new Set(
    config.projects
      .filter(
        (project) =>
          authorize([{ grant: 'operator' }, { grant: 'project-agent' }], actor, {
            config,
            target: projectTarget(project.id),
          }).status === 'allowed',
      )
      .map((project) => project.id),
  );
}

export function projectTargets(
  config: Config,
  project: string | undefined,
  actor: ActorId,
  scope?: ReadonlySet<string>,
) {
  if (project !== undefined) {
    return config.projects.some((entry) => entry.id === project)
      ? [projectTarget(project)]
      : [{ kind: 'missing' as const }];
  }
  const visible = visibleProjects(config, actor, scope);
  const projects = config.projects.filter((entry) => visible.has(entry.id));
  return projects.length === 0
    ? [{ kind: 'missing' as const }]
    : projects.map((entry) => projectTarget(entry.id));
}

/** The task with this key; with `scope`, of those projects: two may track one repository. */
const findTask = (trx: Trx, key: string, scope?: ReadonlySet<string>) =>
  trx
    .selectFrom('task')
    .selectAll()
    .where('key', '=', key)
    .$if(scope !== undefined, (query) => query.where('project', 'in', [...(scope ?? [])]))
    .executeTakeFirst();

async function taskByKey(trx: Trx, key: string, scope?: ReadonlySet<string>) {
  const task = await findTask(trx, key, scope);
  if (task === undefined) throw new CommandError('not_found', 'Check the task key.');
  return task;
}

import { refreshPrs } from './pr-refresh.ts';
import type { PrPoller } from '@spur-board/contracts';

export function createTaskQueries(deps: {
  prPoller?: (() => PrPoller['pollPr'] | undefined) | undefined;
  config: Config;
  clock: { now(): number };
  completeSince: ReadonlyMap<string, string>;
}) {
  const { config, clock, completeSince } = deps;
  /** With `scope`, a short key is read against those projects only, so no other one shows. */
  const taskKey = (key: string, scope?: ReadonlySet<string>) =>
    storedKey(
      scope === undefined
        ? config
        : { ...config, projects: config.projects.filter((project) => scope.has(project.id)) },
      key,
    );
  const keyTargets = async (trx: Trx, key: string, scope?: ReadonlySet<string>) => [
    await authorizationTarget(trx, await findTask(trx, taskKey(key, scope), scope)),
  ];
  /**
   * Why the task is where it is, read as the next dispatcher pass will see it: from the column it
   * works from (the shadow column, which only shadow mode sets) and with the configured mode. It
   * only reads; a pending mode switch is left to the dispatcher. `scoped`, for an integration, keeps
   * block IDs, given reasons and what another project's poll gave out of `waitsFor`.
   */
  async function why(trx: Trx, task: Task, scoped: boolean) {
    const column = task.shadow_column ?? task.column;
    const open = await trx
      .selectFrom('turn')
      .selectAll()
      .where('task_id', '=', task.id)
      .where('closed_at', 'is', null)
      .orderBy('id', 'desc')
      .executeTakeFirst();
    const project = config.projects.find((entry) => entry.id === task.project);
    const withoutCommit = await submittedWithoutCommit(trx, task);
    const hold = (await readOpenHolds(trx, [task.id])).get(task.id);
    // An open hold holds no dispatcher; it shows in every branch.
    const onHold = hold === undefined ? [] : (['on_hold'] as const);
    const shared = {
      ...(hold === undefined ? {} : { hold }),
      column,
      turn: open === undefined ? null : await turnView(trx, open, task, project),
      moves: await moveViews(trx, task.id, { limit: WHY_MOVES }),
      ...(withoutCommit === undefined ? {} : { submittedWithoutCommit: withoutCommit }),
      ...(await otherFlowTasks(trx, task)),
    };
    if (project === undefined)
      return {
        waitsFor: waitsFor({ project: null }, config.digest.tz),
        ...shared,
        dispatcher: null,
        holds: [...onHold],
        gates: [],
        checksWaivedBy: null,
      };
    const mode = modeOf(project, task.flow);
    const archived = task.membership === 'archived';
    // A flow without the dev facts reader has no dev gates: its task waits for its pull request,
    // which its key names.
    if (flowOf(task).factsReader !== 'task-pr')
      return {
        waitsFor: await reviewsTaskWait(trx, task, project, open, scoped),
        ...shared,
        dispatcher: mode,
        holds: [...onHold],
        gates: [],
        checksWaivedBy: null,
      };
    const read = await readInput(
      trx,
      { ...task, column },
      project,
      mode,
      await blindSources(trx, completeSince),
      config,
      { at: new Date(clock.now()), complete: completeSince },
    );
    if (read === null) {
      return {
        waitsFor: waitsFor({ project, archived, gate: null }, config.digest.tz),
        ...shared,
        dispatcher: mode,
        holds: ['pr_snapshot_missing' as const, ...onHold],
        gates: [],
        checksWaivedBy: null,
      };
    }
    const { facts } = read.input;
    const { gates, checksWaivedBy } = explainGates(facts, read.input.project);
    const gate = evaluateGate(column, facts, read.input.project);
    const head = facts.pr?.headSha.toLowerCase();
    const { checksGate } = project;
    // Under a checksGate right of Dev, running checks name the gate and red checks are listed too.
    // The review rule waits name no head: GitHub's answer is about the PR as a whole.
    const waitText = (reason: HoldOnlyReason, sha: string) =>
      reason === 'checks_pending' && checksGate !== 'dev'
        ? `checks running, exit from ${checksGate} waits for green`
        : reason === 'merge_state_unknown' || reason === 'review_rule_unreadable'
          ? WAITING_FOR[reason]
          : `${WAITING_FOR[reason]} on ${sha}`;
    const awaited = [...(facts.reviewRule?.awaiting ?? [])];
    const waiting =
      gate.ok || head === undefined
        ? []
        : gate.reasons.flatMap((reason) =>
            HOLD_ONLY.has(reason)
              ? [{ reason, head, text: waitText(reason as HoldOnlyReason, head) }]
              : reason === 'checks_red' && checksGate !== 'dev'
                ? [{ reason, head, text: 'checks red' }]
                : reason === 'awaiting_required_reviewers'
                  ? // The gate gives this reason only with an awaited reviewer, from these facts.
                    [
                      {
                        reason,
                        head,
                        text: `awaiting required reviewers: ${awaited.join(', ')}`,
                        reviewers: awaited,
                      },
                    ]
                  : Object.hasOwn(RULE_WAITS, reason)
                    ? [{ reason, head, text: RULE_WAITS[reason as keyof typeof RULE_WAITS] }]
                    : [],
          );
    const holds = [
      ...dispatchHolds(read.input),
      ...(read.ticketUnconfirmed ? ['ticket_unconfirmed' as const] : []),
      ...onHold,
    ].sort((left, right) => TASK_HOLDS.indexOf(left) - TASK_HOLDS.indexOf(right));
    const held = holds.includes('cycle_limit') ? await holdBlocks(trx, task.id) : [];
    const pending = read.pending?.state === 'pending' ? read.pending : undefined;
    const ladder = {
      ...shared,
      project: read.input.project,
      archived,
      gate,
      holds,
      heldBlocks: held,
      pendingSha: pending?.sha,
      waiting,
      pr: read.prRef,
      flow: task.flow,
      work: read.input,
      turn: shared.turn && {
        ...shared.turn,
        byOperator:
          shared.turn.taken !== null && isOperator(shared.turn.taken.by, config, task.project),
      },
    };
    return {
      waitsFor: waitsFor(ladder, config.digest.tz, { plain: scoped }),
      ...shared,
      dispatcher: mode,
      holds,
      ...(held.length === 0 ? {} : { heldBy: held.map((block) => block.id) }),
      ...(pending === undefined
        ? {}
        : {
            pendingSubmit: {
              sha: pending.sha,
              until: pending.until,
              text: `submit pending confirmation of ${pending.sha.slice(0, 7)}`,
            },
          }),
      gates: gates.map((entry) => {
        const text = gateWaitsFor(entry, ladder);
        return text === undefined ? entry : { ...entry, waitsFor: text };
      }),
      checksWaivedBy,
      ...(waiting.length === 0 ? {} : { waiting }),
    };
  }
  const get: Query<'task.get'> = {
    id: 'task.get',
    resolveTargets: (trx, input, _actor, scope) => keyTargets(trx, input.task, scope),
    async prepare(db, input) {
      if (input.refresh !== true) return;
      const task = await taskByKey(db, taskKey(input.task));
      const links = await db
        .selectFrom('link')
        .select(['repo', 'number'])
        .where('task_id', '=', task.id)
        .where('entity', '=', 'pr')
        .where('banned', '=', 0)
        .execute();
      await refreshPrs(
        config,
        task.project,
        links.flatMap((link) =>
          link.repo === null || link.number === null
            ? []
            : [{ kind: 'pr' as const, repo: link.repo, number: link.number }],
        ),
        deps.prPoller?.(),
      );
    },
    async run(trx, input, _actor, scope) {
      const task = await taskByKey(trx, taskKey(input.task, scope), scope);
      const [blocks, comments, links] = await Promise.all([
        taskBlockViews(trx, task),
        trx
          .selectFrom('comment')
          .selectAll()
          .where('task_id', '=', task.id)
          .orderBy('id')
          .execute(),
        trx
          .selectFrom('link')
          .leftJoin('pr_snapshot', (join) =>
            join
              .on(sql<boolean>`lower(pr_snapshot.repo) = lower(link.repo)`)
              .onRef('pr_snapshot.number', '=', 'link.number'),
          )
          .selectAll('link')
          .select(['pr_snapshot.state', 'pr_snapshot.detail'])
          .where('link.task_id', '=', task.id)
          .where('link.banned', '=', 0)
          .orderBy('link.id')
          .execute(),
      ]);
      const scoped = scope !== undefined;
      const project = config.projects.find((entry) => entry.id === task.project);
      const watch = project?.approvalWatch;
      const approvals = new Map<number, ApprovalView[]>();
      for (const link of links) {
        const fact = link.entity === 'pr' ? parsePr(link.detail ?? undefined) : null;
        if (fact === null) continue;
        const views = await approvalViews(trx, fact, watch);
        if (views.length > 0) approvals.set(link.id, views);
      }
      const subject = taskSubject(task);
      const readers = await unreadBy(trx, config, task, comments);
      const prFacts = [];
      if (input.includePrFacts === true) {
        const states = await trx.selectFrom('source_state').selectAll().execute();
        const sources = new Map(states.map((row) => [row.source, row]));
        const reader = scoped ? task.project : undefined;
        for (const { entity, repo, number } of links) {
          if (entity !== 'pr' || repo === null || number === null) continue;
          const deps = { config, clock, sources, approvalWatch: watch, reader };
          const pr = await linkedPrFacts(trx, { repo, number }, deps);
          prFacts.push({ repo, number, facts: pr?.facts ?? null, summary: pr?.summary ?? null });
        }
      }
      const sources = await sessionLinkSources(trx, config, task.id);
      return {
        sessions: await taskSessions(trx, task.id),
        submission: (await latestSubmissions(trx, [task])).get(task.id) ?? null,
        task: { ...taskView(task), ...(await reviewsView(trx, task, project)) },
        ...(await taskTurns(trx, task, input.detail === true, project, completeSince, scoped)),
        links: links.map(({ state, ...link }) => {
          const observed = PR_STATES.find((value) => value === state);
          const views = approvals.get(link.id);
          return {
            ...linkView(link, sources.get(link.id)),
            ...(observed === undefined ? {} : { state: observed }),
            ...(views === undefined ? {} : { approvals: views }),
          };
        }),
        ...(input.includePrFacts === true ? { prFacts } : {}),
        blocks,
        comments: withoutBlockOpenings(comments, blocks).map((comment) =>
          commentView(comment, subject, readers.get(comment.id)),
        ),
        ...(input.why === true ? { why: await why(trx, task, scoped) } : {}),
      };
    },
  };
  const history: Query<'task.history'> = {
    id: 'task.history',
    resolveTargets: (trx, input, _actor, scope) => keyTargets(trx, input.task, scope),
    async run(trx, input, _actor, scope) {
      const task = await taskByKey(trx, taskKey(input.task, scope), scope);
      const rows = await trx
        .selectFrom('event')
        .selectAll()
        .where('task_id', '=', task.id)
        .orderBy('id')
        .execute();
      return { task: taskView(task), events: historyEvents(rows, config.digest.tz) };
    },
  };
  /**
   * Unclosed agent turns the caller may take or has taken: an untaken one addressed to it, one it
   * took, and a taken orchestrator turn it may take over. At most one per task.
   */
  async function inboxTurns(trx: Trx, projects: ReadonlySet<string>, actor: ActorId) {
    if (parseActorId(actor)?.actor !== 'agent' || projects.size === 0) return [];
    const rows = await trx
      .selectFrom('turn')
      .innerJoin('task', 'task.id', 'turn.task_id')
      .selectAll('turn')
      .select(['task.key', 'task.project'])
      .where('task.project', 'in', [...projects])
      .where('turn.closed_at', 'is', null)
      .where('turn.role', '!=', 'operator')
      .orderBy('turn.id')
      .execute();
    const turns = [];
    for (const turn of rows) {
      if (turn.acked_by !== actor) {
        const notice = await turnNotification(trx, turn.id);
        const mayTake =
          turn.acked_at === null
            ? notice?.acked_at === null
            : turn.role.startsWith('orchestrator:');
        if (
          notice === undefined ||
          !mayTake ||
          !(await notificationAddressedTo(trx, notice, actor, config))
        )
          continue;
      }
      const project = config.projects.find((entry) => entry.id === turn.project);
      turns.push(await turnView(trx, turn, { id: turn.task_id, key: turn.key }, project));
    }
    return turns;
  }

  const inbox: Query<'inbox.get'> = {
    id: 'inbox.get',
    resolveTargets(_trx, input, actor) {
      return Promise.resolve(projectTargets(config, input.project, actor));
    },
    async run(trx, input, actor) {
      const projects =
        input.project === undefined ? visibleProjects(config, actor) : new Set([input.project]);
      const notices = await trx
        .selectFrom('notification')
        .selectAll()
        .where('kind', '=', 'answer')
        .where('acked_at', 'is', null)
        .orderBy('id', 'desc')
        .execute();
      const comments = (await unreadComments(trx, config, projects, actor)).map(
        ({ comment, task }) => commentView(comment, taskSubject(task)),
      );
      const seen = new Set<number>();
      for (const notice of notices) {
        if (notice.comment_id === null || seen.has(notice.comment_id)) continue;
        const subject = await rowSubject(trx, notice);
        if (!projects.has(subject.project)) continue;
        seen.add(notice.comment_id);
        if (!(await notificationAddressedTo(trx, notice, actor, config))) continue;
        const comment = await trx
          .selectFrom('comment')
          .selectAll()
          .where('id', '=', notice.comment_id)
          .executeTakeFirst();
        // `unreadComments` lists a comment without a block, which only a course note's notice names.
        if (
          comment === undefined ||
          comment.block_id === null ||
          comment.acked_revision === comment.revision
        )
          continue;
        comments.push(commentView(comment, subject));
      }
      comments.sort((left, right) => Number(left.id.slice(1)) - Number(right.id.slice(1)));
      const rows = await trx
        .selectFrom('block')
        .selectAll()
        .where('state', '=', 'open')
        .orderBy('id')
        .execute();
      const blocks = [];
      for (const block of rows) {
        const subject = await blockSubject(trx, block);
        if (!projects.has(subject.project)) continue;
        const target = await subjectTarget(trx, subject, block);
        if (
          authorize([{ grant: 'block-addressee' }], actor, { config, target }).status !== 'allowed'
        )
          continue;
        blocks.push(blockView(block, subject));
      }
      const cancelled = await inboxCancellations(trx, config, projects, actor);
      return { comments, blocks, turns: await inboxTurns(trx, projects, actor), ...cancelled };
    },
  };
  const block: Query<'block.get'> = {
    id: 'block.get',
    resolveTargets: (trx, input) => blockTarget(trx, input.block),
    async run(trx, input) {
      const row = await trx
        .selectFrom('block')
        .selectAll()
        .select(answeredViaColumn)
        .where('id', '=', Number(input.block.slice(1)))
        .executeTakeFirst();
      if (row === undefined) throw new CommandError('not_found', 'Check the block ID.');
      const { answered_via, ...stored } = row;
      const subject = await blockSubject(trx, stored);
      const view = { ...blockView(stored, subject), answeredVia: answeredVia(answered_via) };
      const comments = await trx
        .selectFrom('comment')
        .selectAll()
        .where('block_id', '=', stored.id)
        .orderBy('id')
        .execute();
      return {
        block: view,
        project: subject.project,
        comments: withoutBlockOpenings(comments, [view]).map((comment) =>
          commentView(comment, subject),
        ),
      };
    },
  };
  return { get, history, inbox, block };
}
