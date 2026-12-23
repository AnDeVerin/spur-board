import type { Config } from './config.ts';

/** The source id of the Spur session source; the only place the board writes it as a literal. */
export const SPUR_SOURCE_ID = 'spur';

/** A source the board reads sessions from: its source id, API address and poll interval. */
export interface SessionSource {
  id: string;
  baseUrl: string;
  intervalMs: number;
}

/** The configured session sources, in poll order; the first one owns a session with no snapshot. */
export function sessionSources(
  config: Pick<Config, 'adapters'>,
): readonly [SessionSource, ...SessionSource[]] {
  const { baseUrl, intervalMs } = config.adapters.spur;
  return [{ id: SPUR_SOURCE_ID, baseUrl, intervalMs }];
}

/** The configured session source with this id, or `undefined` for any other source. */
export function sessionSource(
  config: Pick<Config, 'adapters'>,
  id: string,
): SessionSource | undefined {
  return sessionSources(config).find((source) => source.id === id);
}

/** Whether a source id names a session source rather than a tracker or pull request source. */
export function isSessionSource(id: string): boolean {
  return id === SPUR_SOURCE_ID;
}
