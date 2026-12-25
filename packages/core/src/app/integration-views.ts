import {
  eventPayloadSchemas,
  INTEGRATION_HISTORY_KINDS,
  INTEGRATION_OPERATIONS,
  integrationPrFactsSchema,
  OPERATIONS,
  prSourceId,
  repoSlugs,
  trackerSourceId,
  type Config,
  type IntegrationHistoryKind,
  type IntegrationOperationId,
  type IntegrationPrFacts,
  type PrFacts,
} from '@spur-board/contracts';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Row } from '../store/schema.ts';
import type { Trx } from './board-utils.ts';
import { historyEvents, polledChecksSummary } from './history.ts';

// What an integration reads of an operation's result. A view names the fields it keeps, so a new
// field beside them stays out. It passes some nested catalog shapes on whole (pull request facts and
// summaries, reviews, rounds, gates, waits): a field added inside one reaches integrations, unless
// `integration-schemas.ts` in contracts omits it and the view drops it. The views run in the
// transaction that read the result.

type BaseOutput<Id extends IntegrationOperationId> = z.output<
  Extract<(typeof OPERATIONS)[number], { id: Id }>['output']
>;
type View<Id extends IntegrationOperationId> = (
  trx: Trx,
  value: BaseOutput<Id>,
  config: Config,
) => Promise<z.input<(typeof INTEGRATION_OPERATIONS)[Id]['output']>>;

type TaskGet = BaseOutput<'task.get'>;
type Turn = NonNullable<TaskGet['turn']>;

const identity = ({ key, project, column }: TaskGet['task']) => ({ key, project, column });

const prFactsView = integrationPrFactsSchema.strip();
/**
 * Pull request facts, read for a task of `project`, without what follows the project that polled a
 * shared repository last. The stored feedback starts where the turns and submissions of every linked
 * task got to, so it is left out while a task of another project has a link, a banned one or an
 * archived task's included: the list can still start where that task left it. Only links decide, so
 * a list left out says nothing about what that task handled.
 */
async function integrationPrFacts(
  trx: Trx,
  facts: PrFacts,
  project: string,
): Promise<IntegrationPrFacts> {
  const view = prFactsView.parse(facts);
  const foreign = await trx
    .selectFrom('link')
    .innerJoin('task', 'task.id', 'link.task_id')
    .select('link.id')
    .where('link.entity', '=', 'pr')
    .where(sql<boolean>`lower(link.repo) = ${facts.repo.toLowerCase()}`)
    .where('link.number', '=', facts.number)
    .where('task.project', '!=', project)
    .executeTakeFirst();
  if (foreign !== undefined) {
    delete view.feedback;
    delete view.feedbackComplete;
  }
  return view;
}

/** A pull request summary without its state, which integrations do not read. */
type PrSummary = NonNullable<TaskGet['prFacts']>[number]['summary'];
function prSummaryView(summary: NonNullable<PrSummary>) {
  const view = { ...summary };
  delete view.state;
  return view;
}

const prRef = (repo: string, number: number) => `${repo.toLowerCase()}#${String(number)}`;

/** The pull requests linked to `task` now, as `prRef` names them; an unlinked one stays out. */
async function linkedPrs(trx: Trx, task: TaskGet['task']): Promise<ReadonlySet<string>> {
  const rows = await trx
    .selectFrom('link')
    .innerJoin('task', 'task.id', 'link.task_id')
    .select(['link.repo', 'link.number'])
    .where('task.key', '=', task.key)
    .where('task.project', '=', task.project)
    .where('link.entity', '=', 'pr')
    .where('link.banned', '=', 0)
    .execute();
  return new Set(
    rows.flatMap(({ repo, number }) =>
      repo === null || number === null ? [] : [prRef(repo, number)],
    ),
  );
}

const statusView: View<'status.get'> = async (trx, value, config) => {
  // `spur` and the GitHub Project mirrors are no tracker or pull request source.
  const sources = new Set(
    config.projects.flatMap((project) => [
      trackerSourceId(project),
      ...repoSlugs(project).map((repo) => prSourceId(project.id, repo)),
    ]),
  );
  const tasks = [];
  for (const task of value.tasks) {
    const prs = [];
    for (const facts of task.prs ?? [])
      prs.push(await integrationPrFacts(trx, facts, task.project));
    tasks.push({
      ...identity(task),
      turn: task.turn && { id: task.turn.id, column: task.turn.column, head: task.turn.head },
      prSummary: task.prSummary?.map(prSummaryView) ?? null,
      links: { prs: task.links.prs },
      prs: task.prs && prs,
      review: task.review,
    });
  }
  return {
    tasks,
    sources: value.sources.flatMap((view) => {
      const { source, project, observedAt, lastCompleteAt, stale, warmingUp } = view;
      return project == null || !sources.has(source)
        ? []
        : [{ source, project, observedAt, lastCompleteAt, stale, warmingUp }];
    }),
    daemon: { version: value.daemon.version },
  };
};

/** A turn without who took it, its reasons and its feedback, with the head it opened on. */
async function turnView(trx: Trx, turn: Turn) {
  const { head_sha: head } = await trx
    .selectFrom('turn')
    .select('head_sha')
    .where('id', '=', Number(turn.id.slice(1)))
    .executeTakeFirstOrThrow();
  return {
    id: turn.id,
    column: turn.column,
    addressee: turn.addressee,
    at: turn.at,
    takenAt: turn.taken?.at ?? null,
    closedAt: turn.closed?.at ?? null,
    outcome: turn.closed?.outcome ?? null,
    head,
  };
}

function submissionView(submission: NonNullable<TaskGet['submission']>) {
  const { column, sha, at, basis, from, testedOrigin, pending, voided } = submission;
  return { column, sha, at, basis, from, testedOrigin, pending, voided };
}

function whyView(why: NonNullable<TaskGet['why']>, linked: ReadonlySet<string>) {
  const { waitsFor, submittedWithoutCommit: bare } = why;
  if (waitsFor === undefined) throw new Error('task.get why has no waitsFor');
  return {
    waitsFor,
    column: why.column,
    dispatcher: why.dispatcher,
    holds: why.holds,
    pendingSubmit: why.pendingSubmit,
    submittedWithoutCommit: bare && { turn: bare.turn, at: bare.at },
    gates: why.gates,
    checksWaivedBy: why.checksWaivedBy,
    moves: why.moves.map(({ at, kind, from, to, reason, gate, pr }) => ({
      at,
      kind,
      from,
      to,
      reason,
      gate,
      // A merged move names its pull request, which may be unlinked since.
      pr: pr !== undefined && linked.has(pr.toLowerCase()) ? pr : undefined,
    })),
    alsoOn: why.alsoOn,
    waiting: why.waiting,
  };
}

const taskView: View<'task.get'> = async (trx, value) => {
  const turns = [];
  for (const turn of value.turns ?? []) turns.push(await turnView(trx, turn));
  const prFacts = [];
  for (const { repo, number, facts, summary } of value.prFacts ?? [])
    prFacts.push({
      repo,
      number,
      facts: facts && (await integrationPrFacts(trx, facts, value.task.project)),
      summary: summary && prSummaryView(summary),
    });
  return {
    task: identity(value.task),
    submission: value.submission ? submissionView(value.submission) : null,
    links: value.links
      .filter((link) => link.kind === 'pr')
      .map(({ ref, state, approvals }) => ({ ref, state, approvals })),
    prFacts: value.prFacts && prFacts,
    turn: value.turn ? await turnView(trx, value.turn) : null,
    turns: value.turns && turns,
    rounds: value.rounds,
    ownReviews: value.ownReviews,
    missingRounds: value.missingRounds,
    why: value.why && whyView(value.why, await linkedPrs(trx, value.task)),
  };
};

/** The summary of a turn row without the reason it opened with or who took it; else null. */
function turnSummary({ kind, payload }: Row<'event'>): string | null {
  if (kind === 'turn_opened') {
    const parsed = eventPayloadSchemas.turn_opened.safeParse(JSON.parse(payload));
    if (!parsed.success) return 'Turn opened';
    const { turn, column, addressee, startedBy } = parsed.data;
    return `Turn ${turn} opened in ${column} for ${addressee}${startedBy === undefined ? '' : ` (${startedBy})`}`;
  }
  if (kind === 'turn_taken') {
    const parsed = eventPayloadSchemas.turn_taken.safeParse(JSON.parse(payload));
    return parsed.success ? `Turn ${parsed.data.turn} taken` : 'Turn taken';
  }
  return null;
}

/**
 * The summary of a `review_submitted` row without the operator label: the event keeps it as the
 * reviews of the project that polled showed it, and does not say which project that was.
 */
function reviewSummary(row: Row<'event'>, tz: string): string | undefined {
  const parsed = eventPayloadSchemas.review_submitted.safeParse(JSON.parse(row.payload));
  const payload = parsed.success
    ? JSON.stringify({ ...parsed.data, operatorReview: undefined })
    : row.payload;
  return historyEvents([{ ...row, payload }], tz)[0]?.summary;
}

/** Whether an event is about a pull request, which its payload names, or about the task itself. */
const HISTORY_SUBJECT: Record<IntegrationHistoryKind, 'pr' | 'task'> = {
  checks_changed: 'pr',
  head_moved: 'pr',
  mergeable_changed: 'pr',
  pr_state_changed: 'pr',
  review_submitted: 'pr',
  review_requested: 'pr',
  external_round: 'pr',
  review_reported: 'task',
  review_round_requested: 'task',
  task_moved: 'task',
  turn_opened: 'task',
  turn_taken: 'task',
  turn_closed: 'task',
};
const namedPrSchema = z.looseObject({ repo: z.string(), pr: z.number() });

/**
 * `row` as an integration may read it, or null. The journal keeps the events of a pull request
 * after it is unlinked and takes new ones while any project polls it: they stay out, and so does
 * one that names no pull request. A move stays, without the name of an unlinked pull request.
 */
function linkedRow(
  row: Row<'event'>,
  kind: IntegrationHistoryKind,
  linked: ReadonlySet<string>,
): Row<'event'> | null {
  const named = namedPrSchema.safeParse(JSON.parse(row.payload));
  if (named.success && linked.has(prRef(named.data.repo, named.data.pr))) return row;
  if (HISTORY_SUBJECT[kind] === 'pr') return null;
  if (!named.success) return row;
  return { ...row, payload: JSON.stringify({ ...named.data, repo: undefined, pr: undefined }) };
}

/**
 * The rows are read again: the summaries of the result name sessions, free-text reasons and how the
 * project that polled a pull request counts a cancelled check or labels a review.
 */
const historyView: View<'task.history'> = async (trx, value, config) => {
  const rows = await trx
    .selectFrom('event')
    .innerJoin('task', 'task.id', 'event.task_id')
    .selectAll('event')
    .where('task.key', '=', value.task.key)
    .where('task.project', '=', value.task.project)
    .where('event.kind', 'in', INTEGRATION_HISTORY_KINDS)
    .orderBy('event.id')
    .execute();
  const linked = await linkedPrs(trx, value.task);
  const events = rows.flatMap((stored) => {
    const kind = INTEGRATION_HISTORY_KINDS.find((candidate) => candidate === stored.kind);
    const row = kind === undefined ? null : linkedRow(stored, kind, linked);
    if (kind === undefined || row === null) return [];
    const { tz } = config.digest;
    const summary =
      kind === 'checks_changed'
        ? polledChecksSummary(row.payload)
        : kind === 'review_submitted'
          ? reviewSummary(row, tz)
          : (turnSummary(row) ?? historyEvents([row], tz)[0]?.summary);
    return summary == null ? [] : [{ at: row.at, kind, summary }];
  });
  return {
    task: identity(value.task),
    events: events.sort((left, right) => Date.parse(left.at) - Date.parse(right.at)),
  };
};

const VIEWS: { [Id in IntegrationOperationId]: View<Id> } = {
  'status.get': statusView,
  'task.get': taskView,
  'task.history': historyView,
};

/** Whether the integration listener serves operation `id`. */
export function isIntegrationOperation(id: string): id is IntegrationOperationId {
  return Object.hasOwn(INTEGRATION_OPERATIONS, id);
}

/**
 * The allowlisted answer of operation `id`, checked by its own output schema; undefined for an
 * operation no integration may call.
 */
export function integrationView(
  id: string,
): ((trx: Trx, value: unknown, config: Config) => Promise<unknown>) | undefined {
  if (!isIntegrationOperation(id)) return undefined;
  const view = VIEWS[id] as (trx: Trx, value: unknown, config: Config) => Promise<unknown>;
  const { output } = INTEGRATION_OPERATIONS[id];
  return async (trx, value, config) => output.parse(await view(trx, value, config));
}
