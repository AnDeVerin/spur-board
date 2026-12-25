import type { PrFacts, SessionFacts } from '@spur-board/contracts';
import { prFactsSchema, sessionFactsSchema } from '@spur-board/contracts';
import { sql, type Selectable } from 'kysely';
import { parseJson } from '../store/json.ts';
import type { LinkTable } from '../store/schema.ts';
import { emit, pastReopenFloor, projectForKey, ticketDone, type Trx } from './board-utils.ts';
import { taskTarget } from './blocks.ts';
import { CommandError, type Mutation } from './commands.ts';
import { rerouteDemotedWorkerTurn } from './turns.ts';
import { canonicalKey, findTaskByKey, storedKey, type KeyLookup } from './membership.ts';
import { tasksWithPr } from './review-rounds.ts';
import { reviewsTaskLive } from './review-tasks.ts';
import type { Config, PrPoller } from '@spur-board/contracts';
import { refreshPrs } from './pr-refresh.ts';

type Link = Selectable<LinkTable>;
type LinkInput = Parameters<Mutation<'link.add'>['run']>[1];

function prIdentity(url: string): { repo: string; number: number } {
  const parsed = new URL(url);
  const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)\/?$/.exec(parsed.pathname);
  if (parsed.hostname.toLowerCase() !== 'github.com' || match === null) {
    throw new CommandError('usage', 'Use a GitHub pull request URL.');
  }
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number))
    throw new CommandError('usage', 'Invalid pull request number.');
  return { repo: `${match[1] ?? ''}/${match[2] ?? ''}`.toLowerCase(), number };
}

function ref(input: LinkInput): string {
  if (input.mode === 'pr') {
    const pr = prIdentity(input.pr);
    return `${pr.repo}#${String(pr.number)}`;
  }
  return input.mode === 'session' ? input.session : input.ticket;
}

function ticketIdentity(config: Config, key: string): string {
  const hash = key.lastIndexOf('#');
  if (hash < 0) return key;
  const repo = key.slice(0, hash);
  if (!repo.includes('/')) return canonicalKey(config, key).key;
  const project = projectForKey(config, key);
  const canonicalRepo =
    project?.tracker.type === 'github-issues' ? project.tracker.repo : repo.toLowerCase();
  return `${canonicalRepo}${key.slice(hash)}`;
}

async function snapshot(trx: Trx, repo: string, number: number): Promise<PrFacts | null> {
  const row = await trx
    .selectFrom('pr_snapshot')
    .select('detail')
    .where(sql<boolean>`lower(repo) = ${repo.toLowerCase()}`)
    .where('number', '=', number)
    .executeTakeFirst();
  return row === undefined ? null : parseJson(prFactsSchema, row.detail);
}

async function sessionSnapshot(trx: Trx, id: string): Promise<SessionFacts | null> {
  const row = await trx
    .selectFrom('session_snapshot')
    .select('detail')
    .where('id', '=', id)
    .executeTakeFirst();
  return row === undefined ? null : parseJson(sessionFactsSchema, row.detail);
}

async function existingLink(
  trx: Trx,
  taskId: number,
  input: LinkInput,
  ticket: string | null,
): Promise<Link | undefined> {
  let query = trx.selectFrom('link').selectAll().where('task_id', '=', taskId);
  if (input.mode === 'pr') {
    const pr = prIdentity(input.pr);
    query = query
      .where('entity', '=', 'pr')
      .where(sql<boolean>`lower(repo) = ${pr.repo}`)
      .where('number', '=', pr.number);
  } else if (input.mode === 'session') {
    query = query.where('entity', '=', 'session').where('session_id', '=', input.session);
  } else {
    query = query.where('entity', '=', 'ticket').where('ticket_key', '=', ticket ?? input.ticket);
  }
  return query.executeTakeFirst();
}

async function sessionRole(trx: Trx, taskId: number): Promise<'worker' | 'other'> {
  const worker = await trx
    .selectFrom('link')
    .select('id')
    .where('task_id', '=', taskId)
    .where('entity', '=', 'session')
    .where('role', '=', 'worker')
    .where('banned', '=', 0)
    .executeTakeFirst();
  return worker === undefined ? 'worker' : 'other';
}

async function prConflict(
  trx: Trx,
  taskId: number,
  repo: string,
  number: number,
  open: boolean,
  doneTicket: boolean,
) {
  const links = await trx
    .selectFrom('link')
    .leftJoin('pr_snapshot', (join) =>
      join
        .on(sql<boolean>`lower(pr_snapshot.repo) = lower(link.repo)`)
        .onRef('pr_snapshot.number', '=', 'link.number'),
    )
    .select(['link.repo', 'link.number', 'link.pr_state', 'link.pr_open', 'pr_snapshot.state'])
    .where('link.task_id', '=', taskId)
    .where('link.entity', '=', 'pr')
    .where('link.banned', '=', 0)
    .where(pastReopenFloor)
    .execute();
  for (const link of links) {
    if (link.repo?.toLowerCase() === repo && link.number === number) continue;
    const blocking = `${link.repo ?? ''}#${String(link.number ?? '')}`;
    // A merged PR whose ticket is still open leaves room for a follow-up PR.
    if (link.state === 'merged' && doneTicket)
      throw new CommandError(
        'link_conflict',
        `${blocking} is merged; manual PR replacement is not allowed.`,
      );
    if (open && link.pr_state === 'active' && link.pr_open === 1)
      throw new CommandError('link_conflict', `${blocking} is already the open PR for this task.`);
  }
}

/**
 * Refuses a new link of an open PR that is the own PR of a live reviews task of the project other
 * than `task`: one pull request belongs to one task. An ended reviews task does not block the
 * link, nor one that holds the PR as a further link, nor any once the project's reviews flow is
 * removed: nothing would end it.
 */
async function reviewsConflict(
  trx: Trx,
  task: { id: number; project: string },
  config: Config,
  pr: { repo: string; number: number },
) {
  const project = config.projects.find((entry) => entry.id === task.project);
  if (project?.flows?.reviews === undefined) return;
  const holders = await tasksWithPr(trx, { project: project.id, flow: 'reviews', ...pr });
  const own = `${pr.repo}#${String(pr.number)}`;
  const live = holders.find(
    (holder) =>
      holder.id !== task.id && holder.tracker_id === own && reviewsTaskLive(holder, project),
  );
  if (live !== undefined)
    throw new CommandError(
      'link_conflict',
      `${own} is tracked as a review request by task ${live.key}. The link works after that task ends, or after the operator archives it: board task archive ${live.key}.`,
    );
}

/** A link takes a tracker task only: a fallback stays in the project the key resolves to. */
function linkLookup(config: Config, typed: string): [string, KeyLookup] {
  const { key, project } = canonicalKey(config, typed);
  return [key, { typed, tracker: project }];
}

const linkTask = (trx: Trx, config: Config, typed: string) =>
  findTaskByKey(trx, ...linkLookup(config, typed));

async function run(
  trx: Trx,
  input: LinkInput,
  ctx: Parameters<Mutation<'link.add'>['run']>[2],
  config: Config,
  remove: boolean,
) {
  const task = remove
    ? await findTaskByKey(trx, storedKey(config, input.task), { typed: input.task })
    : await linkTask(trx, config, input.task);
  if (task === undefined) throw new CommandError('not_found', 'Check the task key.');
  const { key } = task;
  if (task.membership === 'archived') throw new CommandError('task_archived', 'Task is archived.');
  const ticket = input.mode === 'ticket' ? ticketIdentity(config, input.ticket) : null;
  const target = ticket ?? ref(input);
  const current = await existingLink(trx, task.id, input, ticket);
  const pr = input.mode === 'pr' ? prIdentity(input.pr) : null;
  const facts = pr === null ? null : await snapshot(trx, pr.repo, pr.number);
  const open = facts?.state !== 'closed' && facts?.state !== 'merged';
  const unchanged =
    current?.banned === 0 &&
    current.source === 'manual' &&
    (input.mode !== 'pr' || current.pr_state === 'active');
  if (!remove && pr !== null) {
    // First, so its hint names the reviews task whatever else blocks the link. A link the task
    // already has is no second presence, and the read before this call may show the PR ended while
    // the reviews task still waits for the dispatcher.
    if (open && !unchanged) await reviewsConflict(trx, task, config, pr);
    const project = config.projects.find((entry) => entry.id === task.project);
    const status = await trx
      .selectFrom('ticket_snapshot')
      .select('status')
      .where('task_id', '=', task.id)
      .executeTakeFirst();
    const doneTicket =
      project !== undefined && status !== undefined && ticketDone(project, status.status);
    await prConflict(trx, task.id, pr.repo, pr.number, open, doneTicket);
  }

  if (remove) {
    // In Done too: a reopen or a new request brings the task back by this link.
    if (pr !== null && task.tracker_kind === 'pr' && task.tracker_id === target)
      throw new CommandError(
        'link_conflict',
        `${key} is a reviews task and lives by this pull request, so the link stays. To take the task off the board, archive it: board task archive ${key}.`,
      );
    if (current?.banned === 1) return { task: key, target };
    if (current === undefined) {
      await trx
        .insertInto('link')
        .values({
          task_id: task.id,
          entity: input.mode,
          repo: pr?.repo ?? null,
          number: pr?.number ?? null,
          pr_state: pr === null ? null : 'active',
          session_id: input.mode === 'session' ? input.session : null,
          role: null,
          source: 'manual',
          banned: 1,
          created_at: ctx.at,
          ticket_key: ticket,
          pr_open: pr === null ? null : open ? 1 : 0,
        })
        .execute();
    } else {
      await trx.updateTable('link').set({ banned: 1 }).where('id', '=', current.id).execute();
    }
    // The removed session no longer holds its worker turns: `quietTurns` skips them, and an unsent
    // reminder is acked here so `ringStillCurrent` drops a ring already queued to the live session.
    // Restoring the link re-arms that reminder (`registerTurnReminder`).
    if (input.mode === 'session')
      await trx
        .updateTable('notification')
        .set({ acked_at: ctx.at })
        .where('task_id', '=', task.id)
        .where('kind', '=', 'turn_reminder')
        .where('role', '=', 'worker')
        .where('author_session', '=', input.session)
        .where('acked_at', 'is', null)
        .where('exhausted_at', 'is', null)
        .execute();
    await emit(
      trx,
      'link_removed',
      task.project,
      task.id,
      ctx.at,
      input.mode === 'pr'
        ? { entity: 'pr', repo: pr?.repo ?? '', pr: pr?.number ?? 0, reason: input.reason }
        : input.mode === 'session'
          ? { entity: 'session', session: input.session, reason: input.reason }
          : { entity: 'ticket', ticket: ticket ?? input.ticket, reason: input.reason },
      ctx.actor,
    );
    return { task: key, target };
  }

  const session = input.mode === 'session' ? await sessionSnapshot(trx, input.session) : null;
  const orchestrator =
    session !== null &&
    config.projects.some((project) =>
      project.spurProjects.some(
        (spur) => spur.name === session.spurProject && spur.role === 'orchestrator',
      ),
    );
  if (
    orchestrator &&
    current !== undefined &&
    (current.role === 'worker' || current.role === 'other')
  ) {
    const demoted = current.role === 'worker';
    if (demoted)
      await trx.updateTable('link').set({ role: 'other' }).where('id', '=', current.id).execute();
    const rerouted = await rerouteDemotedWorkerTurn(trx, {
      taskId: task.id,
      sessionId: session.id,
      at: new Date(ctx.at),
      config,
    });
    if (demoted || rerouted)
      await emit(
        trx,
        'link_added',
        task.project,
        task.id,
        ctx.at,
        {
          entity: 'session',
          session: session.id,
          role: 'other',
          source: current.source,
          facts: session,
          reason: 'Configured orchestrator sessions cannot be task workers.',
        },
        ctx.actor,
      );
  }

  if (unchanged) return { task: key, target };
  const role =
    input.mode === 'session'
      ? orchestrator
        ? 'other'
        : (current?.role ?? (await sessionRole(trx, task.id)))
      : null;
  if (current === undefined) {
    await trx
      .insertInto('link')
      .values({
        task_id: task.id,
        entity: input.mode,
        repo: pr?.repo ?? null,
        number: pr?.number ?? null,
        pr_state: pr === null ? null : 'active',
        session_id: input.mode === 'session' ? input.session : null,
        role,
        source: 'manual',
        banned: 0,
        created_at: ctx.at,
        ticket_key: ticket,
        pr_open: pr === null ? null : open ? 1 : 0,
      })
      .execute();
  } else {
    await trx
      .updateTable('link')
      .set({
        source: 'manual',
        banned: 0,
        ...(input.mode === 'session' ? { role } : {}),
        ...(pr === null
          ? {}
          : { pr_state: 'active' as const, pr_open: open ? (1 as const) : (0 as const) }),
      })
      .where('id', '=', current.id)
      .execute();
  }
  await emit(
    trx,
    'link_added',
    task.project,
    task.id,
    ctx.at,
    input.mode === 'pr'
      ? {
          entity: 'pr',
          repo: pr?.repo ?? '',
          pr: pr?.number ?? 0,
          state: 'active',
          source: 'manual',
          ...(facts === null ? {} : { facts }),
          reason: input.reason,
        }
      : input.mode === 'session'
        ? {
            entity: 'session',
            session: input.session,
            role: role ?? 'other',
            source: 'manual',
            ...(session === null ? {} : { facts: session }),
            reason: input.reason,
          }
        : {
            entity: 'ticket',
            ticket: ticket ?? input.ticket,
            source: 'manual',
            reason: input.reason,
          },
    ctx.actor,
  );
  return { task: key, target };
}

export function createLinkMutations(
  config: Config,
  deps: { prPoller?: (() => PrPoller['pollPr'] | undefined) | undefined } = {},
): {
  add: Mutation<'link.add'>;
  remove: Mutation<'link.remove'>;
} {
  return {
    add: {
      id: 'link.add',
      resolveTargets: (trx, input) => taskTarget(trx, ...linkLookup(config, input.task)),
      async prepare(db, input) {
        if (input.mode !== 'pr') return;
        const task = await linkTask(db, config, input.task);
        if (task === undefined) throw new CommandError('not_found', 'Check the task key.');
        if (task.membership === 'archived')
          throw new CommandError('task_archived', 'Task is archived.');
        const pr = prIdentity(input.pr);
        await refreshPrs(config, task.project, [{ kind: 'pr', ...pr }], deps.prPoller?.());
      },
      run: (trx, input, ctx) => run(trx, input, ctx, config, false),
    },
    remove: {
      id: 'link.remove',
      // As `task.get` reads it: the key of a reviews task names no tracker ticket.
      resolveTargets: (trx, input) =>
        taskTarget(trx, storedKey(config, input.task), { typed: input.task }),
      run: (trx, input, ctx) => run(trx, input, ctx, config, true),
    },
  };
}
