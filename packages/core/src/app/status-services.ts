import { isSessionSource, BOARD_TICK_MS, SPUR_SOURCE_ID } from '@spur-board/contracts';
import type { statusOutputSchema } from '@spur-board/contracts/browser';
import type { Kysely } from 'kysely';
import type { z } from 'zod';
import type { Tables } from '../store/schema.ts';
import type { ConnectionRecord } from './transport-connection.ts';

type StatusOutput = z.output<typeof statusOutputSchema>;
type SourceView = StatusOutput['sources'][number];
type ServiceRow = StatusOutput['services'][number];

/** The daemon row is degraded after this long without a completed board tick. */
const DAEMON_STALL_MS = 2 * BOARD_TICK_MS;

/** Service of each source id prefix; sources with any other prefix get no services row. */
const SOURCE_SERVICES: Readonly<Record<string, string>> = {
  github: 'github',
  'github-issues': 'github',
  'github-project': 'github-project',
  jira: 'jira',
};

/**
 * The service row a source counts toward: the Spur service for Spur, none for another session
 * source (it shows in `sources[]` only), else by id prefix.
 */
function serviceOf(source: string): string | undefined {
  if (source === SPUR_SOURCE_ID) return 'spur';
  return isSessionSource(source) ? undefined : SOURCE_SERVICES[source.split(':')[0] ?? ''];
}

const STATE_RANK = { healthy: 0, degraded: 1, failing: 2 } as const;

/** The latest or oldest of `values`, or null when any is null. */
function pickTime(values: readonly (string | null)[], pick: 'latest' | 'oldest'): string | null {
  let chosen: string | null = null;
  for (const value of values) {
    if (value === null) return null;
    if (chosen === null || Date.parse(value) > Date.parse(chosen) === (pick === 'latest'))
      chosen = value;
  }
  return chosen;
}

/**
 * One source's health: failing when blind or when its last poll failed with a code, degraded
 * while not fully usable, else healthy. `config.get` reads a mirror's health through it too.
 */
export function sourceHealth(source: SourceView): Pick<ServiceRow, 'state' | 'reason'> {
  if (source.blindReason !== null) {
    const message = source.message === null ? '' : `: ${source.message}`;
    return {
      state: 'failing',
      reason: `${source.source} blind (${source.blindReason})${message}`,
    };
  }
  // A coded failure froze a github-project mirror; it outranks a budget wait.
  if (source.failure != null)
    return {
      state: 'failing',
      reason: `${source.source} failing (${source.failure.code}): ${source.failure.message}`,
    };
  const degraded = (reason: string) => ({ state: 'degraded' as const, reason });
  // A source the runner holds back from its regular polls because GitHub or Jira throttled it
  // (a budget under the reserve or a throttled response) names the wait first: while held back it
  // does not poll, so it cannot complete, warm up or turn fresh. The reason names no time; see
  // policy.ts and runner.ts for the timing.
  if (source.waitsForBudget) return degraded(`${source.source} waits for its rate budget`);
  // The runner does not reload lastCompleteAt, so a restarted source can read null while it
  // completed in an earlier run: name it warming up until its first complete poll.
  if (source.lastCompleteAt === null)
    return degraded(`${source.source} ${source.warmingUp ? 'warming up' : 'never completed'}`);
  if (source.stale) return degraded(`${source.source} stale`);
  if (source.warmingUp) return degraded(`${source.source} warming up`);
  return { state: 'healthy', reason: null };
}

/**
 * A gateway's last good time: the read time while this daemon run's connection is up, even when
 * a delivery failure makes its row failing; its drop time while this run's connection is down;
 * before this run has connection state, the stored record of an earlier run (its last connect or
 * drop); null when it was never up.
 */
function gatewayLastGoodAt(
  live: ConnectionRecord | undefined,
  stored: ConnectionRecord | undefined,
  now: number,
): string | null {
  if (live !== undefined) return live.state === 'up' ? new Date(now).toISOString() : live.at;
  return stored?.at ?? null;
}

/**
 * One health row per service: the daemon, each gateway (board-wide), then github,
 * github-project, spur and jira rolled up from the given sources only.
 */
export function services(input: {
  now: number;
  daemon: StatusOutput['daemon'];
  transport: StatusOutput['transport'];
  /** End of the last recorded outage of each gateway: its newest cleared transport item. */
  outageEnds: ReadonlyMap<string, string>;
  /** Each gateway's last stored connection event (`transport-connection.ts`). */
  connections: ReadonlyMap<string, ConnectionRecord>;
  /** Each gateway's connection state in this daemon run (`Sender.liveConnections`). */
  liveConnections: ReadonlyMap<string, ConnectionRecord>;
  sources: readonly SourceView[];
}): ServiceRow[] {
  const { now, daemon } = input;
  const lastTick = daemon.lastDispatchAt ?? daemon.startedAt;
  const stalled = now - Date.parse(lastTick) > DAEMON_STALL_MS;
  const rows: ServiceRow[] = [
    {
      service: 'daemon',
      state: stalled ? 'degraded' : 'healthy',
      since: stalled ? null : daemon.startedAt,
      lastGoodAt: daemon.lastDispatchAt,
      reason: stalled ? `no board tick completed since ${lastTick}` : null,
    },
  ];
  for (const gateway of input.transport) {
    const ended = input.outageEnds.get(gateway.gateway);
    const lastGoodAt = gatewayLastGoodAt(
      input.liveConnections.get(gateway.gateway),
      input.connections.get(gateway.gateway),
      now,
    );
    rows.push(
      gateway.state === 'down'
        ? {
            service: gateway.gateway,
            state: 'failing',
            since: gateway.since,
            lastGoodAt,
            reason: gateway.reason,
          }
        : {
            service: gateway.gateway,
            state: 'healthy',
            since:
              ended !== undefined && Date.parse(ended) > Date.parse(daemon.startedAt)
                ? ended
                : daemon.startedAt,
            lastGoodAt,
            reason: null,
          },
    );
  }
  for (const service of ['github', 'github-project', 'spur', 'jira']) {
    const members = input.sources.filter((source) => serviceOf(source.source) === service);
    if (members.length === 0) continue;
    const health = members.map(sourceHealth);
    const worst = health.reduce((a, b) => (STATE_RANK[b.state] > STATE_RANK[a.state] ? b : a));
    rows.push({
      service,
      state: worst.state,
      since:
        worst.state === 'healthy'
          ? pickTime(
              members.map((source) => source.healthySince),
              'latest',
            )
          : null,
      lastGoodAt: pickTime(
        members.map((source) => source.observedAt),
        'oldest',
      ),
      reason: worst.reason,
    });
  }
  return rows;
}

/** End of each gateway's last recorded outage: the clear time of its newest transport item. */
export async function readOutageEnds(db: Kysely<Tables>): Promise<Map<string, string>> {
  const items = await db
    .selectFrom('operator_item')
    .select(['item_key', 'cleared_at'])
    .where('item_key', 'like', 'transport:%')
    .orderBy('raise_no')
    .execute();
  // The newest raise of each gateway's item wins: its clear ends the last recorded outage.
  const outageEnds = new Map<string, string>();
  for (const item of items) {
    const gateway = item.item_key.slice('transport:'.length);
    if (item.cleared_at === null) outageEnds.delete(gateway);
    else outageEnds.set(gateway, item.cleared_at);
  }
  return outageEnds;
}
