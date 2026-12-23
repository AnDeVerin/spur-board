// The session-source questions core asks: blind, complete, expired, interval and which source a
// session belongs to. Every check takes the sources it asks about; callers pass
// `sessionSourceIds(config)`.
import { sessionSource, sessionSources, type Config } from '@spur-board/contracts';
import type { Row } from '../store/schema.ts';
import type { Trx } from './board-utils.ts';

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

/** The session source of a stored session, or the first configured one when none is stored. */
export function sessionSourceOf(
  config: Pick<Config, 'adapters'>,
  row: { source?: string | null | undefined } | undefined,
): string {
  return row?.source ?? sessionSources(config)[0].id;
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
  return sessionSourceOf(config, row);
}
