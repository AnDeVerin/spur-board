import { formatInstant, parseActorId, prSourceId, type Config } from '@spur-board/contracts';
import type { Selectable } from 'kysely';
import { modeOf } from '../domain/flows.ts';
import {
  REVIEW_CANCEL_KEY,
  REVIEW_MISSING_KEY,
  REVIEW_UNREPORTED_KEY,
  REVIEW_WAIT_KEY,
  type ItemCandidate,
} from '../domain/fromYou.ts';
import type { ReviewsFacts } from '../domain/reviews-rules.ts';
import type { Row, TaskTable } from '../store/schema.ts';
import type { Trx } from './board-utils.ts';
import { REVIEW_COLUMN, reviewGaps } from './review-reports.ts';
import { readReviewsPr, turnRef, visitTurn } from './review-rounds.ts';
import { reviewsRoundDue } from './review-tasks.ts';
import { readStatusColumnEntries, sourceInterval } from './status-views.ts';
import { configuredSources, recipientSources } from './session-sets.ts';
import { readSessionSource } from './session-sources.ts';

// The operator items of stalled reviews tasks: a due round nobody started, a review of ours without
// a report, a report without a review and an unconfirmed cancellation. A condition that ended gives
// nothing, so its item clears. One that stands but may not be raised now, or cannot be judged on
// the facts at hand, is held: an open item stays and none is raised. The fingerprint of each
// (`hashedSummary`) names only its episode, so a closed item stays closed through it.

const iso = (time: number | string) => new Date(time).toISOString();

/** What the sources let the items conclude at `now`. */
function sourceClock(
  config: Config,
  now: number,
  sourceById: ReadonlyMap<string, Row<'source_state'>>,
  healthySince: ReadonlyMap<string, string> | undefined,
) {
  /** The last complete poll of `source`, or null while it is blind, stale or never complete. */
  const completeAt = (source: string): string | null => {
    const state = sourceById.get(source);
    const at = state?.blind_reason === null ? state.last_complete_at : null;
    const stale = config.thresholds.staleMultiplier * sourceInterval(config, source);
    return at !== null && now - Date.parse(at) <= stale ? at : null;
  };
  /**
   * Whether a wait since `start` lasted `threshold` as every source saw it: each completed a poll
   * at or after the deadline. A source that was blind, or a restarted daemon, counts anew from its
   * first usable read, so blind time never raises an item.
   */
  const waited = (sources: readonly string[], start: string, threshold: number): boolean => {
    const healthy =
      healthySince === undefined ? [] : sources.map((source) => healthySince.get(source));
    const floors = healthy.map((at) => (at === undefined ? Infinity : Date.parse(at)));
    const deadline = Math.max(Date.parse(start), ...floors) + threshold;
    return sources.every((source) => {
      const at = completeAt(source);
      return at !== null && Date.parse(at) >= deadline;
    });
  };
  const minutes = (start: string) => String(Math.floor((now - Date.parse(start)) / 60_000));
  return { completeAt, waited, minutes };
}

/**
 * Since when the untaken turn `turn` waits. A new head closes an untaken turn and opens the next at
 * the same time, so the wait goes back through those.
 */
async function untakenSince(trx: Trx, turn: Row<'turn'>): Promise<string> {
  const earlier = await trx
    .selectFrom('turn')
    .select(['acked_at', 'closed_reason', 'closed_at', 'created_at'])
    .where('task_id', '=', turn.task_id)
    .where('column', '=', turn.column)
    .where('epoch', '=', turn.epoch)
    .where('id', '<', turn.id)
    .orderBy('id', 'desc')
    .execute();
  let since = turn.created_at;
  for (const previous of earlier) {
    if (
      previous.acked_at !== null ||
      previous.closed_reason !== 'moved' ||
      previous.closed_at !== since
    )
      break;
    since = previous.created_at;
  }
  return iso(since);
}

/**
 * Since when a round is due on `task` with no turn open: the latest of its entry into the column,
 * the end of the visit's last turn and the latest request to us.
 */
async function dueSince(
  trx: Trx,
  task: Row<'task'>,
  facts: ReviewsFacts | null | undefined,
  last: Row<'turn'> | undefined,
): Promise<string> {
  const [entry] = await readStatusColumnEntries(trx, new Set([task.project]), task.id);
  const times = [
    entry?.at ?? task.created_at,
    last?.closed_at ?? null,
    ...(facts?.requestEvents ?? [])
      .filter((event) => event.type === 'requested')
      .map((event) => event.at),
  ];
  return iso(Math.max(...times.flatMap((at) => (at === null ? [] : [Date.parse(at)]))));
}

/**
 * The items of the reviews tasks in `tasks` whose project runs the reviews flow `on`. `healthySince`
 * holds when each source became usable in this process; without it no wait starts anew.
 */
export async function reviewItems(
  trx: Trx,
  config: Config,
  now: number,
  tasks: readonly Selectable<TaskTable>[],
  sourceById: ReadonlyMap<string, Row<'source_state'>>,
  healthySince?: ReadonlyMap<string, string>,
): Promise<{ candidates: ItemCandidate[]; held: string[] }> {
  const candidates: ItemCandidate[] = [];
  const held: string[] = [];
  const clock = sourceClock(config, now, sourceById, healthySince);
  const reviews = tasks.filter((task) => task.flow === 'reviews');
  if (reviews.length === 0) return { candidates, held };
  const open = await trx
    .selectFrom('operator_item')
    .select('item_key')
    .where((eb) =>
      eb.or([
        eb('item_key', 'like', `${REVIEW_WAIT_KEY}%`),
        eb('item_key', 'like', `${REVIEW_MISSING_KEY}%`),
      ]),
    )
    .where('cleared_at', 'is', null)
    .execute();
  const holdOpen = (prefix: string) => {
    held.push(...open.map((item) => item.item_key).filter((key) => key.startsWith(prefix)));
  };
  const put = (raise: boolean, item: Omit<ItemCandidate, 'kind' | 'priority'>) => {
    if (raise) candidates.push({ ...item, kind: 'board_observation', priority: 4 });
    else held.push(item.key);
  };
  for (const task of reviews) {
    const project = config.projects.find((entry) => entry.id === task.project);
    const flow = project?.flows?.reviews;
    if (project === undefined || flow === undefined || modeOf(project, 'reviews') !== 'on')
      continue;
    const { waitAfterMs, cancelAfterMs } = flow;
    const read = await readReviewsPr(trx, task, project);
    const source = read === null ? null : prSourceId(project.id, read.link.repo);
    const factAt = source === null ? null : clock.completeAt(source);
    // A ring goes through the reviewer's session source, so a round nobody took needs both it and
    // the PR source.
    const reviewer = recipientSources(config, flow.orchestrator ?? 'none');
    const waited = (start: string, threshold: number) =>
      source !== null && clock.waited([source, ...reviewer], start, threshold);
    const turn = await visitTurn(trx, task);
    const unclosed = turn?.closed_at === null ? turn : undefined;
    const running = unclosed !== undefined && unclosed.acked_at !== null ? unclosed : undefined;
    const cancelled = await trx
      .selectFrom('turn')
      .select(['id', 'closed_at', 'acked_by'])
      .where('task_id', '=', task.id)
      .where('closed_reason', '=', 'cancelled')
      .where('cancel_confirmed_at', 'is', null)
      .orderBy('id')
      .execute();

    if (
      waitAfterMs > 0 &&
      task.column === REVIEW_COLUMN &&
      running === undefined &&
      cancelled.length === 0
    ) {
      const prefix = `${REVIEW_WAIT_KEY}${String(task.id)}:`;
      const due = unclosed !== undefined || (await reviewsRoundDue(trx, task, project));
      if (due === null) holdOpen(prefix);
      else if (due) {
        const since =
          unclosed === undefined
            ? await dueSince(trx, task, read?.facts, turn)
            : await untakenSince(trx, unclosed);
        const none =
          unclosed === undefined ? 'none has started' : `nobody has taken ${turnRef(unclosed.id)}`;
        put(waited(since, waitAfterMs), {
          key: `${prefix}${since}`,
          taskId: task.id,
          summary: `${task.key}: a review round is due and ${none} for ${clock.minutes(since)} min, since ${formatInstant(since, config.digest.tz)}`,
          hashedSummary: `${task.key}: a review round is due since ${since}`,
          factAt,
          source,
        });
      }
    }

    const known = read?.pr?.ownReviews !== undefined;
    const gaps = await reviewGaps(trx, task.id, {
      project,
      at: new Date(now),
      complete: new Map(source === null || factAt === null ? [] : [[source, factAt]]),
    });

    if (running !== undefined && waitAfterMs > 0) {
      const key = `${REVIEW_UNREPORTED_KEY}${String(task.id)}:${String(running.id)}`;
      const [first] = gaps.unreported;
      if (!known) held.push(key);
      else if (first !== undefined && source !== null) {
        const { submittedAt, commitSha, state } = first;
        put(clock.waited([source], submittedAt, waitAfterMs), {
          key,
          taskId: task.id,
          summary: `${task.key}: our review on ${commitSha.slice(0, 7).toLowerCase()} (${state.replaceAll('_', ' ')}, ${formatInstant(submittedAt, config.digest.tz)}) has no report from ${turnRef(running.id)} for ${clock.minutes(submittedAt)} min`,
          hashedSummary: `${task.key}: a review of ${turnRef(running.id)} has no report`,
          factAt,
          source,
        });
      }
    }

    // The gaps wait for a complete poll after the report themselves: no timer runs here.
    const missing = `${REVIEW_MISSING_KEY}${String(task.id)}:`;
    if (!known || factAt === null) holdOpen(missing);
    else
      for (const report of gaps.missing) {
        const { reported_sha: sha, review_id: id } = report;
        put(true, {
          key: `${missing}${sha}:${String(id)}`,
          taskId: task.id,
          summary: `${task.key}: ${turnRef(report.turn_id)} reported review ${String(id)} on ${sha.slice(0, 7)}, which GitHub does not show on the PR`,
          hashedSummary: `${task.key}: reported review ${String(id)} on ${sha} is not on GitHub`,
          factAt,
          source,
        });
      }

    for (const { id, closed_at: closedAt, acked_by: ackedBy } of cancelled) {
      if (closedAt === null) continue;
      // The stop ring goes to the session that held the turn: its own source must have read
      // after the deadline, whatever source the current orchestrator uses. A holder of a source
      // the config no longer lists, or no agent holder, falls back to the orchestrator's.
      const holder = ackedBy === null ? null : parseActorId(ackedBy);
      const own =
        holder?.actor === 'agent'
          ? configuredSources(config, [
              await readSessionSource(trx, config, holder.actorRef.session),
            ])
          : [];
      const stopped = own.length > 0 ? own : reviewer;
      put(source !== null && clock.waited([source, ...stopped], closedAt, cancelAfterMs), {
        key: `${REVIEW_CANCEL_KEY}${String(task.id)}:${String(id)}`,
        taskId: task.id,
        summary: `${task.key}: ${turnRef(id)} was cancelled ${clock.minutes(closedAt)} min ago and its reviewer is not confirmed stopped`,
        hashedSummary: `${task.key}: the cancellation of ${turnRef(id)} is not confirmed`,
        factAt: closedAt,
        source: null,
      });
    }
  }
  return { candidates, held };
}
