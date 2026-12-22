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
  type IntegrationOperationId,
  type IntegrationPrFacts,
  type PrFacts,
} from '@spur-board/contracts';
import type { z } from 'zod';
import type { Row } from '../store/schema.ts';
import type { Trx } from './board-utils.ts';
import { historyEvents } from './history.ts';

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
/** Pull request facts without what follows the project that polled a shared repository last. */
const integrationPrFacts = (facts: PrFacts): IntegrationPrFacts => prFactsView.parse(facts);

const statusView: View<'status.get'> = (_trx, value, config) => {
  // `spur` and the GitHub Project mirrors are no tracker or pull request source.
  const sources = new Set(
    config.projects.flatMap((project) => [
      trackerSourceId(project),
      ...repoSlugs(project).map((repo) => prSourceId(project.id, repo)),
    ]),
  );
  return Promise.resolve({
    tasks: value.tasks.map((task) => ({
      ...identity(task),
      turn: task.turn && { id: task.turn.id, column: task.turn.column, head: task.turn.head },
      prSummary: task.prSummary ?? null,
      links: { prs: task.links.prs },
      prs: task.prs?.map(integrationPrFacts),
      review: task.review,
    })),
    sources: value.sources.flatMap((view) => {
      const { source, project, observedAt, lastCompleteAt, stale, warmingUp } = view;
      return project == null || !sources.has(source)
        ? []
        : [{ source, project, observedAt, lastCompleteAt, stale, warmingUp }];
    }),
    daemon: { version: value.daemon.version },
  });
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

function whyView(why: NonNullable<TaskGet['why']>) {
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
      pr,
    })),
    alsoOn: why.alsoOn,
    waiting: why.waiting,
  };
}

const taskView: View<'task.get'> = async (trx, value) => {
  const turns = [];
  for (const turn of value.turns ?? []) turns.push(await turnView(trx, turn));
  return {
    task: identity(value.task),
    submission: value.submission ? submissionView(value.submission) : null,
    links: value.links
      .filter((link) => link.kind === 'pr')
      .map(({ ref, state, approvals }) => ({ ref, state, approvals })),
    prFacts: value.prFacts?.map(({ repo, number, facts, summary }) => ({
      repo,
      number,
      facts: facts && integrationPrFacts(facts),
      summary,
    })),
    turn: value.turn ? await turnView(trx, value.turn) : null,
    turns: value.turns && turns,
    rounds: value.rounds,
    ownReviews: value.ownReviews,
    missingRounds: value.missingRounds,
    why: value.why && whyView(value.why),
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

/** The rows are read again: the summaries of the result name sessions and free-text reasons. */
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
  const events = rows.flatMap((row) => {
    const kind = INTEGRATION_HISTORY_KINDS.find((candidate) => candidate === row.kind);
    const [event] = historyEvents([row], config.digest.tz);
    return kind === undefined || event === undefined
      ? []
      : [{ at: row.at, kind, summary: turnSummary(row) ?? event.summary }];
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
