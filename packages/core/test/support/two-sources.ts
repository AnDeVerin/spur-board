// A two-project board for the per-source session reads: `demo` (repo and tracker o/r, worker
// project `worker`) and `remote` (o/x, worker project `far`), driven through the observation
// core, the registry, the tick, the doorbell job and a recording sender.
import {
  configSchema,
  prSourceId,
  trackerSourceId,
  type ActorId,
  type Config,
  type PrFacts,
  type SessionFacts,
  type TicketFacts,
} from '@spur-board/contracts';
import { afterEach } from 'vitest';
import {
  createApply,
  createObservationCore,
  createOperationRegistry,
  createQuery,
  createSender,
  reconcileDueDoorbells,
  tickBoard,
  type Store,
} from '../../src/index.ts';
import { SLACK_ON } from './config.ts';
import { openTempStore } from './store.ts';

export const BASE = Date.parse('2026-11-04T08:00:00.000Z');
/** The task of `demo` and the task of `remote`. */
export const DEMO = 'o/r#9';
export const REMOTE = 'o/x#5';
const REPOS = { demo: 'o/r', remote: 'o/x' } as const;
type ProjectId = keyof typeof REPOS;

export interface BoardOptions {
  /** Extra session sources, by name, with their poll interval (1 min by default). */
  sources?: readonly { name: string; intervalMs?: number }[];
  /** The session source of `remote`'s worker project `far`; Spur when unset. */
  remote?: string;
  /** `far` is `remote`'s curator, not a worker: `remote` lists no worker project. */
  remoteCurator?: boolean;
  /** `remote` also lists the Spur worker project `near`. */
  remoteSpurWorker?: boolean;
  /** Gives `demo` the reviews flow in mode on, with no orchestrator. */
  reviews?: boolean;
  /** `health.hostLoad.sessions`. */
  hostLoad?: number;
}

/** The board config. Spur polls every 10 minutes, so a slow step keeps it fresh. */
export function boardConfig(options: BoardOptions = {}): Config {
  return configSchema.parse({
    adapters: {
      spur: { intervalMs: 600_000 },
      sessionSources: (options.sources ?? []).map((source) => ({
        name: source.name,
        baseUrl: 'http://127.0.0.1:4410',
        idPrefix: `${source.name}-`,
        intervalMs: source.intervalMs ?? 60_000,
      })),
    },
    projects: [
      {
        id: 'demo',
        tracker: { type: 'github-issues', repo: REPOS.demo, label: 'board' },
        repos: [REPOS.demo],
        operatorGithubLogin: 'agent-bot',
        spurProjects: [{ name: 'worker', role: 'worker' }],
        dispatcher: { mode: 'on' },
        ...(options.reviews === true ? { flows: { reviews: { mode: 'on' } } } : {}),
      },
      {
        id: 'remote',
        tracker: { type: 'github-issues', repo: REPOS.remote, label: 'board' },
        repos: [REPOS.remote],
        operatorGithubLogin: 'agent-bot',
        spurProjects: [
          {
            name: 'far',
            role: options.remoteCurator === true ? 'curator' : 'worker',
            ...(options.remote === undefined ? {} : { sessionSource: options.remote }),
          },
          ...(options.remoteSpurWorker === true ? [{ name: 'near', role: 'worker' }] : []),
        ],
        dispatcher: { mode: 'on' },
      },
    ],
    operator: { slack: 'operator' },
    slack: SLACK_ON,
    digest: { tz: 'UTC' },
    ...(options.hostLoad === undefined
      ? {}
      : { health: { hostLoad: { sessions: options.hostLoad } } }),
  });
}

const projectOf = (key: string): ProjectId => (key.startsWith('o/x#') ? 'remote' : 'demo');
const issueUrl = (key: string) => `https://github.com/${key.replace('#', '/issues/')}`;

function ticketFacts(key: string, status = 'open', inFilter = true): TicketFacts {
  return {
    trackerId: `github-issues:${projectOf(key)}:${REPOS[projectOf(key)]}`,
    id: `node-${key}`,
    key,
    title: 'A ticket',
    status,
    assignee: null,
    sprint: null,
    labels: ['board'],
    inFilter,
    url: issueUrl(key),
    updatedAt: new Date(BASE).toISOString(),
  };
}

/** PR `number` of `repo` at head A, open, linked to `ticket` by its key. */
export function prFacts(
  repo: string,
  number: number,
  ticket: string,
  patch: Partial<PrFacts> = {},
): PrFacts {
  return {
    repo,
    number,
    url: `https://github.com/${repo}/pull/${String(number)}`,
    title: `${ticket} work`,
    author: 'agent-bot',
    headSha: 'a'.repeat(40),
    headBranch: `work-${String(number)}`,
    state: 'open',
    draft: false,
    mergeable: 'mergeable',
    mergeState: 'clean',
    requiredChecks: [],
    checks: [],
    reviews: [],
    reviewThreads: [],
    reviewRequests: [],
    ticketKeys: [ticket],
    updatedAt: new Date(BASE).toISOString(),
    feedback: [],
    feedbackComplete: true,
    ...patch,
  };
}

/** A running session of `spurProject` at `health`, linked as worker to `task` when given. */
export function session(
  id: string,
  spurProject: string,
  task?: string,
  patch: Partial<SessionFacts> = {},
): SessionFacts {
  return {
    id,
    spurProject,
    branch: null,
    pr: null,
    links: task === undefined ? {} : { 'board-worker': issueUrl(task) },
    lifecycle: 'running',
    health: 'waiting',
    healthSince: new Date(BASE).toISOString(),
    lastActivityAt: null,
    endedAt: null,
    endReason: null,
    ...patch,
  };
}

const stores: Store[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

export type Board = ReturnType<typeof twoSources>;

/** A board on `config`; the clock moves one second per step. */
export function twoSources(config: Config) {
  let now = BASE;
  const clock = { now: () => now };
  const { store } = openTempStore('board-session-sets-');
  stores.push(store);
  const core = createObservationCore({ store, config, clock });
  const registry = createOperationRegistry({
    config,
    clock,
    completeSince: core.completeSince,
    healthySince: core.healthySince,
  });
  const apply = createApply({ store, clock, config });
  const query = createQuery({ store, clock, config });
  const sent: [session: string, text: string][] = [];
  const sender = createSender({
    store,
    config,
    spur: {
      send(session, text) {
        sent.push([session, text]);
        return Promise.resolve();
      },
    },
    now: () => new Date(now),
  });
  let keys = 0;
  const step = () => {
    now += 1_000;
    return new Date(now).toISOString();
  };
  const observe = async (
    source: string,
    items: Parameters<typeof core.observe>[1]['batch']['items'],
    entities: Parameters<typeof core.observe>[1]['batch']['entities'] = [],
  ) => {
    const observedAt = step();
    await core.observe(source, {
      batch: { source, observedAt, complete: true, items, entities },
      effectiveComplete: true,
      state: { lastCompleteAt: observedAt, gone: [] },
      outcomes: [],
    });
  };
  const project = (id: ProjectId) => {
    const found = config.projects.find((entry) => entry.id === id);
    if (found === undefined) throw new Error(`no project ${id}`);
    return found;
  };
  const board = {
    store,
    config,
    core,
    sent,
    now: () => now,
    at: () => new Date(now).toISOString(),
    wait(ms: number) {
      now += ms;
    },
    /** A complete tracker poll of the task's project that lists `tickets`. */
    tickets: (id: ProjectId, tickets: readonly TicketFacts[]) =>
      observe(
        trackerSourceId(project(id)),
        tickets.map((facts) => ({ kind: 'ticket' as const, facts })),
      ),
    ticket: (key: string, status = 'open', inFilter = true) =>
      board.tickets(projectOf(key), [ticketFacts(key, status, inFilter)]),
    /** A complete poll of the project's repo that lists `prs`. */
    github: (id: ProjectId, prs: readonly PrFacts[] = []) =>
      observe(
        prSourceId(id, REPOS[id]),
        prs.map((facts) => ({ kind: 'pr' as const, facts })),
      ),
    /**
     * A complete poll of a session source that lists `sessions`; `reported` gives the named
     * sessions the state the poll read before smoothing, as a session provider sends it.
     */
    sessions: (
      source: string,
      sessions: readonly SessionFacts[],
      entities: Parameters<typeof core.observe>[1]['batch']['entities'] = [],
      reported: Readonly<Record<string, SessionFacts['health']>> = {},
    ) =>
      observe(
        source,
        sessions.map((facts) => {
          const reportedState = reported[facts.id];
          return {
            kind: 'session' as const,
            facts,
            ...(reportedState === undefined ? {} : { reportedState }),
          };
        }),
        entities,
      ),
    /** The runner reports the source stale. */
    blind: (source: string) => {
      step();
      return core.reportSourceState(source, {
        blind: { reason: 'stale', message: 'No complete observation' },
        gone: [],
      });
    },
    /** The runner reports the source readable again. */
    recover: (source: string) => {
      step();
      return core.reportSourceState(source, { gone: [] });
    },
    tick: () => {
      step();
      return tickBoard({
        store,
        config,
        clock,
        completeSince: core.completeSince,
        healthySince: core.healthySince,
      });
    },
    /** The doorbell job, then one sender tick. */
    ring: async () => {
      step();
      await reconcileDueDoorbells(store, config, new Date(now));
      await sender.tick();
    },
    link: (task: string, sessionId: string) => {
      step();
      return apply(
        registry['link.add'],
        { mode: 'session', task, session: sessionId, reason: 'The worker started first.' },
        'operator',
        `key-${String(++keys)}`,
      );
    },
    ack: (actor: ActorId, id: string) => {
      step();
      return apply(registry['inbox.ack'], { entries: [{ id }] }, actor, `key-${String(++keys)}`);
    },
    why: async (task: string) => {
      const result = await query(registry['task.get'], { task, why: true }, 'operator');
      if (result.why === undefined) throw new Error('task.get returned no why');
      return result.why;
    },
    task: (key: string) =>
      store.db.selectFrom('task').selectAll().where('key', '=', key).executeTakeFirstOrThrow(),
    /** The task's unclosed turn as column, role and id, or null. */
    openTurn: async (key: string) => {
      const turn = await store.db
        .selectFrom('turn')
        .innerJoin('task', 'task.id', 'turn.task_id')
        .select(['turn.id', 'turn.column', 'turn.role'])
        .where('task.key', '=', key)
        .where('turn.closed_at', 'is', null)
        .executeTakeFirst();
      return turn === undefined ? null : { ...turn, id: `T${String(turn.id)}` };
    },
    /** The open operator items, by key, with their source. */
    items: () =>
      store.db
        .selectFrom('operator_item')
        .select(['item_key', 'source'])
        .where('cleared_at', 'is', null)
        .orderBy('item_key')
        .execute(),
    meta: async (key: string) =>
      (await store.db.selectFrom('meta').select('value').where('key', '=', key).executeTakeFirst())
        ?.value,
  };
  return board;
}
