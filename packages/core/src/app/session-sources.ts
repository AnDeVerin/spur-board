// The session-source questions core asks: blind, complete, expired, interval and which source a
// session belongs to. Every check takes the sources it asks about; callers pass the set of what
// they check (`session-sets.ts`).
import {
  acceptsSession,
  sessionFactsSchema,
  sessionSource,
  isSessionSource,
  sessionSourceForId,
  sessionSources,
  type Config,
  type SessionFacts,
} from '@spur-board/contracts';
import { z } from 'zod';
import { parseJson, toJson } from '../store/json.ts';
import type { Row } from '../store/schema.ts';
import type { Store } from '../store/store.ts';
import { emit, markTaskChanged, type Trx } from './board-utils.ts';
import { scanTransaction } from './secrets.ts';
import { configuredSources, sessionMetaKey } from './session-sets.ts';

type SourceState = Pick<Row<'source_state'>, 'blind_reason' | 'last_complete_at' | 'observed_at'>;
type SourceStates = ReadonlyMap<string, SourceState>;

/** The ids of the configured session sources, in poll order. */
export function sessionSourceIds(config: Pick<Config, 'adapters'>): readonly string[] {
  return sessionSources(config).map((source) => source.id);
}

/** The poll interval of a session source; `undefined` for any other source. */
export function sessionInterval(config: Pick<Config, 'adapters'>, source: string) {
  return sessionSource(config, source)?.intervalMs;
}

/**
 * Meaning 1: the state of the first session source that reports a blind reason, so its stored
 * session facts may not hold; `undefined` while none does.
 */
export function blindSessionSource<State extends Pick<Row<'source_state'>, 'blind_reason'>>(
  states: ReadonlyMap<string, State>,
  sources: readonly string[],
): State | undefined {
  for (const source of sources) {
    const state = states.get(source);
    if (state !== undefined && state.blind_reason !== null) return state;
  }
  return undefined;
}

/** Meaning 1, read from `source_state`. */
export async function readSessionBlind(trx: Trx, sources: readonly string[]): Promise<boolean> {
  if (sources.length === 0) return false;
  const rows = await trx
    .selectFrom('source_state')
    .select(['source', 'blind_reason'])
    .where('source', 'in', sources)
    .execute();
  return blindSessionSource(new Map(rows.map((row) => [row.source, row])), sources) !== undefined;
}

const reportedStateSchema = z.strictObject({
  state: sessionFactsSchema.shape.health,
  observedAt: z.iso.datetime(),
});

const reportedStateKey = (sessionId: string) => `session_reported_state:${sessionId}`;

/**
 * Keeps the state a session provider's poll read for the session before smoothing, bound to the
 * poll's `observedAt`. Only the ring hold reads it (`readReportedState`); it journals nothing.
 */
export async function recordReportedState(
  trx: Trx,
  sessionId: string,
  state: SessionFacts['health'],
  observedAt: string,
): Promise<void> {
  const value = toJson(reportedStateSchema, { state, observedAt });
  await trx
    .insertInto('meta')
    .values({ key: reportedStateKey(sessionId), value })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
    .execute();
}

/**
 * The state the session's provider read in the poll that wrote its snapshot; `undefined` when no
 * row is kept, the row does not parse, or it is from another poll than `session.observed_at`.
 */
export async function readReportedState(
  trx: Trx,
  session: Pick<Row<'session_snapshot'>, 'id' | 'observed_at'>,
): Promise<SessionFacts['health'] | undefined> {
  const row = await trx
    .selectFrom('meta')
    .select('value')
    .where('key', '=', reportedStateKey(session.id))
    .executeTakeFirst();
  if (row === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(row.value);
  } catch {
    return undefined;
  }
  const parsed = reportedStateSchema.safeParse(value);
  return parsed.success && parsed.data.observedAt === session.observed_at
    ? parsed.data.state
    : undefined;
}

/** Meaning 2: a session source is blind or has had no complete poll since start (`blindSources`). */
export function sessionUnseen(
  blind: (source: string) => boolean,
  sources: readonly string[],
): boolean {
  return sources.some(blind);
}

/** Every session source has had a complete poll since start. */
export function sessionComplete(
  complete: { has(source: string): boolean },
  sources: readonly string[],
): boolean {
  return sources.every((source) => complete.has(source));
}

/**
 * A session source's last complete poll is older than its interval times `staleMultiplier` at
 * `at`; strictly past the bound, and never for a source with no complete poll yet.
 */
export function sessionExpired(
  config: Pick<Config, 'adapters' | 'thresholds'>,
  lastComplete: ReadonlyMap<string, Pick<Row<'source_state'>, 'last_complete_at'>>,
  at: number,
  sources: readonly string[],
): boolean {
  return sources.some((source) => {
    const last = lastComplete.get(source)?.last_complete_at;
    const interval = sessionInterval(config, source);
    return (
      last != null &&
      interval !== undefined &&
      at > Date.parse(last) + interval * config.thresholds.staleMultiplier
    );
  });
}

/** Meaning 3: a session source is blind, not complete since start, or expired at `now`. */
export function sessionUnobserved(
  config: Pick<Config, 'adapters' | 'thresholds'>,
  states: SourceStates,
  complete: boolean,
  now: number,
  sources: readonly string[],
): boolean {
  return (
    blindSessionSource(states, sources) !== undefined ||
    !complete ||
    sessionExpired(config, states, now, sources)
  );
}

/** The oldest poll and complete-poll times over the session sources; null when any lacks one. */
export function sessionTimes(
  states: SourceStates,
  sources: readonly string[],
): { observedAt: string | null; lastCompleteAt: string | null } {
  const oldest = (pick: (state: SourceState) => string | null) => {
    let chosen: string | null = null;
    for (const source of sources) {
      const state = states.get(source);
      const value = state === undefined ? null : pick(state);
      if (value === null) return null;
      if (chosen === null || Date.parse(value) < Date.parse(chosen)) chosen = value;
    }
    return chosen;
  };
  return {
    observedAt: oldest((state) => state.observed_at),
    lastCompleteAt: oldest((state) => state.last_complete_at),
  };
}

/**
 * The session source of a session: the stored one, else the source that owns its id
 * (`sessionSourceForId`). A stored source always wins, even one the config no longer lists.
 */
export function sessionSourceOf(
  config: Pick<Config, 'adapters'>,
  sessionId: string,
  row: { source?: string | null | undefined } | undefined,
): string {
  return row?.source ?? sessionSourceForId(config, sessionId);
}

/** The session source of the session with this id, read from `session_snapshot`. */
export async function readSessionSource(
  db: Trx,
  config: Pick<Config, 'adapters'>,
  sessionId: string,
): Promise<string> {
  const row = await db
    .selectFrom('session_snapshot')
    .select('source')
    .where('id', '=', sessionId)
    .executeTakeFirst();
  return sessionSourceOf(config, sessionId, row);
}

/**
 * The configured session sources of a task's unbanned session links (`sessionSourceOf`), in poll
 * order: a stored source the config no longer lists is left out, as no read can wait on it.
 */
export async function readTaskSessionSources(
  trx: Trx,
  config: Pick<Config, 'adapters'>,
  taskId: number,
): Promise<string[]> {
  const rows = await trx
    .selectFrom('link')
    .leftJoin('session_snapshot', 'session_snapshot.id', 'link.session_id')
    .select(['link.session_id', 'session_snapshot.source'])
    .where('link.task_id', '=', taskId)
    .where('link.entity', '=', 'session')
    .where('link.banned', '=', 0)
    .execute();
  return configuredSources(
    config,
    rows.flatMap((row) =>
      row.session_id === null ? [] : [sessionSourceOf(config, row.session_id, row)],
    ),
  );
}

/** Whether any configured session source has a running host-load episode in `meta`. */
export async function readHostLoad(db: Trx, config: Pick<Config, 'adapters'>): Promise<boolean> {
  const keys = sessionSourceIds(config).map((source) =>
    sessionMetaKey('host_load_episode', source),
  );
  const rows = await db.selectFrom('meta').select('value').where('key', 'in', keys).execute();
  return rows.some((row) => row.value !== 'null');
}

/**
 * End an unended stored session as `vanished` at `at`, and journal the end on each linked task:
 * the lifecycle did not change, so only the facts row journals it. `end` names another reason
 * and the terminal lifecycle a provider reported, as its detail answer does on a poll.
 */
export async function vanishSession(
  trx: Trx,
  old: Row<'session_snapshot'>,
  at: string,
  end?: { reason: 'complete' | 'kill'; lifecycle: 'completed' | 'killed' },
): Promise<void> {
  const { stopReason, ...fact } = parseJson(sessionFactsSchema, old.detail);
  const reason: 'complete' | 'kill' | 'vanished' = end?.reason ?? 'vanished';
  const lifecycle = end?.lifecycle ?? fact.lifecycle;
  // A stop reason belongs to the stopped lifecycle only (`sessionFactsSchema`).
  const ended = {
    ...fact,
    lifecycle,
    ...(stopReason !== undefined && lifecycle === 'stopped' ? { stopReason } : {}),
    endedAt: at,
    endReason: reason,
  };
  await trx
    .updateTable('session_snapshot')
    .set({
      ended_at: at,
      end_reason: reason,
      ...(end === undefined ? {} : { raw_state: end.lifecycle, state: end.lifecycle }),
      detail: toJson(sessionFactsSchema, ended),
      observed_at: at,
    })
    .where('id', '=', old.id)
    .execute();
  const links = await trx
    .selectFrom('link')
    .select(['task_id'])
    .where('entity', '=', 'session')
    .where('session_id', '=', old.id)
    .execute();
  for (const link of links) {
    const task = await trx
      .selectFrom('task')
      .selectAll()
      .where('id', '=', link.task_id)
      .executeTakeFirstOrThrow();
    await markTaskChanged(trx, task.id, at);
    await emit(trx, 'session_facts_changed', task.project, task.id, at, { facts: ended });
  }
}

/**
 * Retire the session sources the config no longer lists, and the sessions their source no longer
 * owns: end each unended session whose stored source is unconfigured, or no longer owns its id
 * and project (`acceptsSession`, such as a project moved to another source), as `vanished`, and
 * delete the retired sources' `source_state` rows. Runs at start, before the first tick and poll.
 */
export async function retireSessionSources(
  store: Store,
  config: Config,
  clock: { now(): number },
): Promise<void> {
  const known = sessionSourceIds(config);
  const at = new Date(clock.now()).toISOString();
  await scanTransaction(
    store,
    config,
    async (trx) => {
      const sessions = await trx
        .selectFrom('session_snapshot')
        .selectAll()
        .where('ended_at', 'is', null)
        .execute();
      for (const old of sessions) {
        const owned =
          known.includes(old.source) &&
          acceptsSession(config, old.source, { id: old.id, project: old.spur_project });
        if (!owned) await vanishSession(trx, old, at);
      }
      const states = await trx.selectFrom('source_state').select('source').execute();
      const retired = states.map((row) => row.source).filter(isRetired);
      if (retired.length > 0)
        await trx.deleteFrom('source_state').where('source', 'in', retired).execute();
    },
    clock,
  );
  function isRetired(source: string): boolean {
    return isSessionSource(source) && !known.includes(source);
  }
}
