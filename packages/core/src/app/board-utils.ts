import {
  SPUR_SOURCE_ID,
  EVENT_VERSION,
  defaultBranchViewSchema,
  encodeActorId,
  eventPayloadSchemas,
  isColumnId,
  MOVE_REASONS,
  mirrorSourceId,
  parseActorId,
  parseRef,
  prFactsSchema,
  prSourceId,
  ticketFactsSchema,
  trackerSourceId,
  type ActorId,
  type AnyColumnId,
  type Config,
  type DefaultBranchView,
  type EventKind,
  type EventPayload,
  type GateReason,
  type MoveReason,
  type PrFacts,
  type ReviewsMoveReason,
  type Via,
  repoSlugs,
} from '@spur-board/contracts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { sql, type Kysely, type Selectable } from 'kysely';
import { z } from 'zod';
import { parseJson, toJson } from '../store/json.ts';
import type { EventTable, LinkTable, Tables, TaskTable, TurnTable } from '../store/schema.ts';
import { taskChangeContext } from './secrets.ts';
import { projectSources } from './session-sets.ts';

export type Trx = Kysely<Tables>;
type Task = Selectable<TaskTable>;
type Link = Selectable<LinkTable>;

/** A changed task never trusts absence evidence older than any change already accepted. */
export function taskChangeAt(at: string) {
  const { config, clock } = taskChangeContext();
  const acceptedAt = new Date(clock.now()).toISOString();
  // Each project's repos and its session projects' sources; Spur for a project the config lost.
  const scopes = config.projects.map((project) => {
    const repos = repoSlugs(project).map((repo) => prSourceId(project.id, repo));
    const ids = [...repos, ...projectSources(config, project.id)];
    return sql`(task.project = ${project.id} AND source IN (${sql.join(ids)}))`;
  });
  const known = sql.join(config.projects.map((project) => project.id));
  const gone = sql`(task.project NOT IN (${known}) AND source = ${SPUR_SOURCE_ID})`;
  const sources = sql.join([...scopes, gone], sql` OR `);
  return sql<string>`max(coalesce(last_change_at, created_at), ${at}, ${acceptedAt},
    coalesce((SELECT max(last_complete_at) FROM source_state WHERE ${sources}), ${at}))`;
}

export async function markTaskChanged(trx: Trx, taskId: number, at: string): Promise<void> {
  await trx
    .updateTable('task')
    .set({ last_change_at: taskChangeAt(at) })
    .where('id', '=', taskId)
    .execute();
}

/** A closed issue of a GitHub Issues tracker, which lists only open issues. */
export function closedIssue(project: Config['projects'][number], status: string): boolean {
  return project.tracker.type === 'github-issues' && status === 'closed';
}

/** Whether a ticket status is done: a Jira done status, or a closed GitHub Issue. */
export function ticketDone(project: Config['projects'][number], status: string): boolean {
  return project.tracker.type === 'jira'
    ? project.tracker.doneStatuses.includes(status)
    : status === 'closed';
}

/**
 * How the ticket of a task stands after its PR merged at `mergedAt`: `done`; `reopened` once the
 * ticket changed at or after the merge and is still not done, in the filter or fetched by key for
 * a hand-added task; else `unconfirmed`, since a ticket untouched since the merge only waits to be
 * moved to done, and a ticket dropped from the filter keeps a stale status. An equal time counts as
 * a change: GitHub times have one-second precision, and a merge-triggered edit of the issue in the
 * same second shows the merge time. PR facts stored by an earlier version carry no merge time: for
 * them the ticket is `open`, as it was then, once seen open one tracker interval after the PR's
 * last change; that stops the merged PR counting like `reopened`, without naming a reopen.
 */
export function mergedTicket(
  project: Config['projects'][number],
  config: Config,
  ticket: { status: string; detail: string; observed_at: string } | undefined,
  manualInclude: boolean,
  pr: { mergedAt?: string | undefined; updatedAt: string },
): 'done' | 'reopened' | 'open' | 'unconfirmed' {
  if (ticket === undefined) return 'unconfirmed';
  if (ticketDone(project, ticket.status)) return 'done';
  if (pr.mergedAt === undefined)
    return seenOpenSince(project, config, ticket, manualInclude, Date.parse(pr.updatedAt))
      ? 'open'
      : 'unconfirmed';
  let facts: { inFilter: boolean; updatedAt: string };
  try {
    const parsed = ticketFactsSchema.safeParse(JSON.parse(ticket.detail));
    if (!parsed.success) return 'unconfirmed';
    facts = parsed.data;
  } catch {
    return 'unconfirmed';
  }
  if (!(facts.inFilter || manualInclude)) return 'unconfirmed';
  return Date.parse(facts.updatedAt) >= Date.parse(pr.mergedAt) ? 'reopened' : 'unconfirmed';
}

/**
 * Whether the tracker saw the ticket still not done, in the filter or fetched by key for a
 * hand-added task, at least one tracker interval after `since`: the grace in which a close the
 * PR's merge triggers may not be polled yet.
 */
export function seenOpenSince(
  project: Config['projects'][number],
  config: Config,
  ticket: { status: string; detail: string; observed_at: string } | undefined,
  manualInclude: boolean,
  since: number,
): boolean {
  if (ticket === undefined || ticketDone(project, ticket.status)) return false;
  const parsed = (() => {
    try {
      return ticketFactsSchema.safeParse(JSON.parse(ticket.detail));
    } catch {
      return null;
    }
  })();
  if (parsed?.success !== true || !(parsed.data.inFilter || manualInclude)) return false;
  const { intervalMs } =
    project.tracker.type === 'jira' ? config.adapters.jira : config.adapters.githubIssues;
  return Date.parse(ticket.observed_at) >= since + intervalMs;
}

/**
 * Whether a PR link counts past the task's reopen floor: an open link, or a link not hidden by a
 * reopen. For a query over `link`. Written so a link without a marker counts: the negated form
 * is NULL there and would drop it.
 */
export const pastReopenFloor = sql<boolean>`(link.pr_open = 1 OR link.reopen_hidden_at IS NULL)`;

/**
 * The task's PR: the open active unbanned link past the reopen floor, else the newest active
 * unbanned one past it.
 */
export async function taskPr(
  db: Trx,
  taskId: number,
): Promise<{ repo: string; number: number; open: boolean } | null> {
  const link = await db
    .selectFrom('link')
    .select(['link.repo', 'link.number', 'link.pr_open'])
    .where('link.task_id', '=', taskId)
    .where('link.entity', '=', 'pr')
    .where('link.pr_state', '=', 'active')
    .where('link.banned', '=', 0)
    .where('link.repo', 'is not', null)
    .where('link.number', 'is not', null)
    .where(pastReopenFloor)
    .orderBy('link.pr_open', 'desc')
    .orderBy('link.id', 'desc')
    .executeTakeFirst();
  return link?.repo == null || link.number === null
    ? null
    : { repo: link.repo, number: link.number, open: link.pr_open === 1 };
}

/**
 * The merged links of one task that count, for the dispatcher and the inbox alike: the active
 * ones when any active link merged, else every one, so a merged conflict link counts like an
 * active one unless an active link merged too.
 */
export function eligibleMerges<T extends { pr_state: Link['pr_state'] }>(
  merged: readonly T[],
): T[] {
  const active = merged.filter((link) => link.pr_state === 'active');
  return active.length > 0 ? active : [...merged];
}

/** The task's unbanned PR links past the reopen floor whose PR is seen merged, of any kind. */
function mergedLinks(db: Trx, taskId: number) {
  return db
    .selectFrom('link')
    .innerJoin('pr_snapshot', (join) =>
      join
        .on(sql<boolean>`lower(pr_snapshot.repo) = lower(link.repo)`)
        .onRef('pr_snapshot.number', '=', 'link.number'),
    )
    .select(['link.id', 'link.pr_state', 'link.repo', 'link.number', 'pr_snapshot.detail'])
    .where('link.task_id', '=', taskId)
    .where('link.entity', '=', 'pr')
    .where('link.banned', '=', 0)
    .where('pr_snapshot.state', '=', 'merged')
    .where(pastReopenFloor)
    .execute();
}

/**
 * The task's newest merged PR: the newest link among its `eligibleMerges`. Completes a task whose
 * follow-up PR closed unmerged after an earlier merge, or whose redundant conflict-linked PR merged.
 */
export async function taskMergedPr(
  db: Trx,
  taskId: number,
): Promise<{ repo: string; number: number } | null> {
  let link: { id: number; repo: string | null; number: number | null } | undefined;
  for (const row of eligibleMerges(await mergedLinks(db, taskId)))
    if (link === undefined || row.id > link.id) link = row;
  return link?.repo == null || link.number === null
    ? null
    : { repo: link.repo, number: link.number };
}

/**
 * The newest merge time among the task's eligible merged PRs (those `taskMergedPr` picks from), or
 * null when none is readable. A merge after the judged PR's still holds a ticket edited before it.
 */
export async function newestMergeAt(db: Trx, taskId: number): Promise<string | null> {
  const rows = eligibleMerges(await mergedLinks(db, taskId));
  return latest(rows.map((row) => parsePr(row.detail)?.mergedAt ?? null));
}

/** The latest of some times, or null when none is given. */
export function latest(times: readonly (string | null | undefined)[]): string | null {
  let newest: string | null = null;
  for (const time of times)
    if (time != null && (newest === null || Date.parse(time) > Date.parse(newest))) newest = time;
  return newest;
}

/** A PR snapshot's facts, or null when the detail is missing or unreadable. */
export function parsePr(detail: string | undefined): PrFacts | null {
  if (detail === undefined) return null;
  try {
    const parsed = prFactsSchema.safeParse(JSON.parse(detail));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** A source's stored default-branch colour, or null when none is stored or it is unreadable. */
export function parseDefaultBranch(text: string | null | undefined): DefaultBranchView | null {
  if (text == null) return null;
  try {
    return defaultBranchViewSchema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

/** The project whose tracker or repo source wrote an observation. */
export function projectForSource(config: Config, source: string) {
  return config.projects.find(
    (project) =>
      source === trackerSourceId(project) ||
      source === mirrorSourceId(project) ||
      repoSlugs(project).some((repo) => source === prSourceId(project.id, repo)),
  );
}

/** The one project whose tracker takes `key` by its form: Jira for `ABC-1`, GitHub for `#`. */
export function projectForKey(config: Config, key: string): Config['projects'][number] | null {
  const matched = trackerProjectsForKey(config, key);
  return matched.length === 1 ? (matched[0] ?? null) : null;
}

/** Every project whose tracker takes `key` by its form; `projectForKey` wants exactly one. */
export function trackerProjectsForKey(config: Config, key: string): Config['projects'] {
  const parsed = parseRef(key, 'task');
  if (!parsed.ok || parsed.value.kind !== 'task') return [];
  const { form } = parsed.value;
  const lowerKey = key.toLowerCase();
  return config.projects.filter((project) => {
    const tracker = project.tracker;
    if (tracker.type === 'github-issues') {
      const repo = lowerKey.split('#')[0];
      const full = tracker.repo.toLowerCase();
      if (form === 'github') return repo === full;
      return form === 'github-short' && repo === full.split('/')[1];
    }
    if (form !== 'jira') return false;
    const prefix = key.split('-')[0]?.toUpperCase();
    return (
      prefix !== undefined &&
      (tracker.projectKeys.length === 0 || tracker.projectKeys.includes(prefix))
    );
  });
}

/**
 * The one project with the reviews flow whose repos hold the repo of GitHub key `key`, with that
 * repo as configured: `owner/repo#N` matches the full slug and `repo#N` the repo name, both
 * without case. Null for a Jira key, for no such project, and for a repo two of them hold.
 */
export function reviewsProjectForKey(
  config: Config,
  key: string,
): { project: Config['projects'][number]; repo: string } | null {
  const parsed = parseRef(key, 'task');
  if (!parsed.ok || parsed.value.kind !== 'task') return null;
  const { form } = parsed.value;
  if (form !== 'github' && form !== 'github-short') return null;
  const name = key.slice(0, key.lastIndexOf('#')).toLowerCase();
  const matched = config.projects.flatMap((project) =>
    project.flows?.reviews === undefined
      ? []
      : repoSlugs(project)
          .filter((repo) =>
            form === 'github'
              ? repo.toLowerCase() === name
              : repo.toLowerCase().split('/')[1] === name,
          )
          .map((repo) => ({ project, repo })),
  );
  return matched.length === 1 ? (matched[0] ?? null) : null;
}

/** The page of a task: its pull request, GitHub issue, Jira issue, or a GitHub fallback by key. */
export function taskUrl(task: Task, config: Config): string {
  if (task.tracker_kind === 'pr') return `https://github.com/${task.key.replace('#', '/pull/')}`;
  if (task.tracker_kind === 'github-issues') {
    const match = /^(.+)#(\d+)$/.exec(task.key);
    if (match?.[1] !== undefined && match[2] !== undefined)
      return `https://github.com/${match[1]}/issues/${match[2]}`;
  }
  const project = config.projects.find((p) => p.id === task.project);
  if (project?.tracker.type === 'jira') {
    return `${project.tracker.baseUrl.replace(/\/$/, '')}/browse/${task.key}`;
  }
  return `https://github.com/${task.key.replace('#', '/issues/')}`;
}

const commandKeys = new AsyncLocalStorage<string>();

/**
 * Runs fn in the scope of one command: every event `emit` writes inside it carries `key` in
 * `request_id`. The innermost scope wins. Run only `trx` work inside it. Never trigger a job or
 * start detached work (timers, unawaited promises) in the scope: async context propagates into
 * it, and a scheduler job chains its next runs from that context, so a leaked `trigger()` would
 * stamp this key on every later scheduled run, not just one.
 */
export function withCommandKey<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return commandKeys.run(key, fn);
}

const vias = new AsyncLocalStorage<Via>();

/**
 * Runs fn in the scope of one write path (`web`, `slack`, `cli` or `mcp`): every event `emit`
 * writes inside it carries it in `via`. The innermost scope wins, and it nests independently of
 * `withCommandKey`. The same rule applies: run only request work inside it, never trigger a job or
 * start detached work (timers, unawaited promises), or later scheduled runs would carry this `via`.
 */
export function withVia<T>(via: Via, fn: () => Promise<T>): Promise<T> {
  return vias.run(via, fn);
}

/**
 * The only writer of the journal; `request_id` is the key of the enclosing command and `via` the
 * write path of the enclosing `withVia` scope, each null outside one.
 */
export async function emit<K extends EventKind>(
  trx: Trx,
  kind: K,
  project: string,
  taskId: number | null,
  at: string,
  payload: EventPayload<K>,
  actor: ActorId = 'system',
): Promise<void> {
  const parsed = parseActorId(actor);
  // An integration only reads: nothing it causes is journaled in its name.
  if (parsed === null || parsed.actor === 'integration') throw new Error('Invalid journal actor');
  // Linking or unlinking work changes which absence the next complete source polls must prove.
  if (
    taskId !== null &&
    (kind === 'task_added' || kind === 'link_added' || kind === 'link_removed')
  )
    await markTaskChanged(trx, taskId, at);
  await trx
    .insertInto('event')
    .values({
      at,
      project,
      task_id: taskId,
      kind,
      actor: parsed.actor,
      actor_ref: parsed.actor === 'agent' ? JSON.stringify(parsed.actorRef) : null,
      payload: toJson(eventPayloadSchemas[kind], payload),
      v: EVENT_VERSION,
      request_id: commandKeys.getStore() ?? null,
      via: vias.getStore() ?? null,
    })
    .execute();
}

const actorRefSchema = z.strictObject({ project: z.string().min(1), session: z.string().min(1) });

/** The actor ID of a journal row. */
export function eventActor(row: Pick<Selectable<EventTable>, 'actor' | 'actor_ref'>): ActorId {
  const actorRef = row.actor_ref === null ? undefined : parseJson(actorRefSchema, row.actor_ref);
  return encodeActorId({ actor: row.actor, actorRef });
}

const MOVE_KINDS = [
  'task_moved',
  'task_shadow_moved',
  'task_corrected',
  'task_manually_moved',
  'task_mirror_moved',
] as const;

/** One column move as `task.get --why` and `task.move` show it. */
interface MoveView {
  at: string;
  kind: (typeof MOVE_KINDS)[number];
  actor: ActorId;
  from: AnyColumnId;
  to: AnyColumnId;
  reason: MoveReason | ReviewsMoveReason | 'returned' | 'corrected' | 'manual' | 'mirrored';
  gate: GateReason[];
  text: string | null;
  /** The merged PR a `merged` move was decided by, as `repo#number`, when journaled. */
  pr?: string;
}

const isMoveReason = (reason: string): reason is MoveReason =>
  (MOVE_REASONS as readonly string[]).includes(reason);

/** A journaled shadow move on dev columns with a dev reason, or null for a reviews move. */
export function devShadowMove(move: EventPayload<'task_shadow_moved'>) {
  const { from, to, reason, gate } = move;
  if (!isColumnId(from) || !isColumnId(to) || !isMoveReason(reason)) return null;
  return { from, to, reason, ...(gate === undefined ? {} : { gate }) };
}

/** A journaled move on dev columns with a dev reason or none, or null for a reviews move. */
export function devMove(move: EventPayload<'task_moved'>) {
  const { from, to, reason } = move;
  if (!isColumnId(from) || !isColumnId(to)) return null;
  if (reason !== undefined && !isMoveReason(reason)) return null;
  return { ...move, from, to, reason };
}

function moveView(row: Selectable<EventTable>): MoveView | null {
  const base = { at: row.at, actor: eventActor(row) };
  const payload: unknown = JSON.parse(row.payload);
  if (row.kind === 'task_manually_moved') {
    const parsed = eventPayloadSchemas.task_manually_moved.safeParse(payload);
    if (!parsed.success) return null;
    return {
      ...base,
      kind: row.kind,
      from: parsed.data.from,
      to: parsed.data.to,
      reason: 'manual',
      gate: [],
      text: parsed.data.reason,
    };
  }
  if (row.kind === 'task_mirror_moved') {
    const parsed = eventPayloadSchemas.task_mirror_moved.safeParse(payload);
    if (!parsed.success) return null;
    const { from, to, source } = parsed.data;
    return { ...base, kind: row.kind, from, to, reason: 'mirrored', gate: [], text: source };
  }
  if (row.kind === 'task_corrected') {
    const parsed = eventPayloadSchemas.task_corrected.safeParse(payload);
    if (!parsed.success) return null;
    const { from, to, reason } = parsed.data;
    return { ...base, kind: row.kind, from, to, reason: 'corrected', gate: [], text: reason };
  }
  if (row.kind === 'task_shadow_moved') {
    const parsed = eventPayloadSchemas.task_shadow_moved.safeParse(payload);
    if (!parsed.success) return null;
    const { from, to, reason, gate } = parsed.data;
    return { ...base, kind: row.kind, from, to, reason, gate: gate ?? [], text: null };
  }
  const parsed = eventPayloadSchemas.task_moved.safeParse(payload);
  if (!parsed.success) return null;
  const { from, to, reason, gate, block, repo, pr } = parsed.data;
  // `task.return` journals its move with the block it opened and no dispatcher reason.
  if (reason === undefined) {
    return block === undefined
      ? null
      : { ...base, kind: 'task_moved', from, to, reason: 'returned', gate: [], text: block };
  }
  return {
    ...base,
    kind: 'task_moved',
    from,
    to,
    reason,
    gate: gate ?? [],
    text: null,
    ...(repo === undefined || pr === undefined ? {} : { pr: `${repo}#${String(pr)}` }),
  };
}

/**
 * The task's column moves, oldest first: those journaled after event `after`, or the newest
 * `limit`.
 */
export async function moveViews(
  db: Trx,
  taskId: number,
  options: { after: number } | { limit: number },
): Promise<MoveView[]> {
  const query = db
    .selectFrom('event')
    .selectAll()
    .where('task_id', '=', taskId)
    .where('kind', 'in', MOVE_KINDS);
  const rows =
    'after' in options
      ? await query.where('id', '>', options.after).orderBy('id').execute()
      : (await query.orderBy('id', 'desc').limit(options.limit).execute()).reverse();
  return rows.flatMap((row) => moveView(row) ?? []);
}

/**
 * The return that opened the visit `turn` belongs to, or undefined. A `task.return` closes the
 * returned turn of the current visit and bumps the column epoch, so the visit it opens is the one
 * at the next epoch in the column it moved to. Read from ids and epochs, never from `at`: a later
 * move cannot add or remove it. The reason is the code block's current reason.
 */
export async function turnReturn(
  db: Trx,
  turn: Pick<Selectable<TurnTable>, 'task_id' | 'column' | 'epoch'>,
) {
  const previous = await db
    .selectFrom('turn')
    .select('id')
    .where('task_id', '=', turn.task_id)
    .where('epoch', '=', turn.epoch - 1)
    .execute();
  if (previous.length === 0) return undefined;
  const labels = new Set(previous.map((row) => `T${String(row.id)}`));
  const moves = await db
    .selectFrom('event')
    .select(['actor', 'actor_ref', 'payload'])
    .where('task_id', '=', turn.task_id)
    .where('kind', '=', 'task_moved')
    .orderBy('id', 'desc')
    .execute();
  for (const row of moves) {
    const parsed = eventPayloadSchemas.task_moved.safeParse(JSON.parse(row.payload));
    if (!parsed.success) continue;
    const { from, to, turn: returned, block } = parsed.data;
    if (returned === undefined || block === undefined || to !== turn.column) continue;
    if (!isColumnId(from)) continue;
    if (!labels.has(returned) || !/^B\d+$/.test(block)) continue;
    const opened = await db
      .selectFrom('block')
      .select('reason')
      .where('id', '=', Number(block.slice(1)))
      .where('task_id', '=', turn.task_id)
      .executeTakeFirst();
    if (opened === undefined) return undefined;
    return { by: eventActor(row), from, turn: returned, block, reason: opened.reason };
  }
  return undefined;
}

/**
 * The open `code` block of the return that opened `turn`'s visit while it is still addressed to
 * the turn's role (or one of `roles`), else undefined. Taking the turn reads it; the turn's
 * submit closes it.
 */
export async function openReturnBlock(
  db: Trx,
  turn: Pick<Selectable<TurnTable>, 'task_id' | 'column' | 'epoch' | 'role'>,
  roles: readonly Selectable<TurnTable>['role'][] = [turn.role],
) {
  const returned = await turnReturn(db, turn);
  if (returned === undefined) return undefined;
  return db
    .selectFrom('block')
    .selectAll()
    .where('id', '=', Number(returned.block.slice(1)))
    .where('task_id', '=', turn.task_id)
    .where('state', '=', 'open')
    .where('type', '=', 'code')
    .where('addressee_role', 'in', roles)
    .executeTakeFirst();
}

/**
 * A task as outputs show it; `flow`, and `reviewOwner` once the operator took it over, only on a
 * reviews task, so a dev task's view is unchanged.
 */
export function taskView(task: Task) {
  return {
    key: task.key,
    project: task.project,
    column: task.column,
    membership: task.membership,
    ...(task.flow === 'reviews' ? { flow: task.flow } : {}),
    ...(task.review_owner === 'operator' ? { reviewOwner: task.review_owner } : {}),
  };
}

/** A link as task.get shows it; `source` is the session source, set only for a session link. */
export function linkView(link: Link, source?: string) {
  return {
    kind: link.entity,
    ref:
      link.entity === 'pr'
        ? `${link.repo ?? ''}#${String(link.number ?? '')}`
        : link.entity === 'session'
          ? (link.session_id ?? '')
          : (link.ticket_key ?? ''),
    role: link.role,
    // Absent for a Spur session, so a client of an older release still reads it.
    ...(link.entity === 'session' && source !== undefined && source !== SPUR_SOURCE_ID
      ? { source }
      : {}),
  };
}
