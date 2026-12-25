import {
  configSchema,
  type ActorId,
  type Batch,
  type ColumnId,
  type Config,
  type PrFacts,
  type SessionFacts,
  type TicketFacts,
} from '@spur-board/contracts';
import {
  createApply,
  createObservationCore,
  createOperationRegistry,
  createQuery,
  reconcileDueDoorbells,
  tickBoard,
} from '../../src/index.ts';
import { recordRingDelivery } from '../../src/app/doorbells.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { SLACK_ON } from './config.ts';
import { openTempStore } from './store.ts';

// A board for column notices: one github-issues project in dispatcher mode on, with a worker, a
// curator `cur` and an orchestrator `orch`, driven by complete polls; the clock moves a minute
// per step.

export const KEY = 'o/r#9';
const TRACKER = 'github-issues:proj:o/r';
const GITHUB = 'github:proj:o/r';
const MIRROR = 'github-project:proj:acme/7';
export const WORKER: ActorId = 'agent:worker/worker-1';
export const CUR: ActorId = 'agent:cur/cur-1';
const BASE = Date.parse('2026-11-04T08:00:00.000Z');

export interface NoticeOptions {
  readonly mode?: 'on' | 'shadow';
  /** The `notify` of ready-for-dev and done; unset leaves the key out. */
  readonly ready?: string;
  readonly done?: string;
  /** ready-for-dev mirrors a GitHub Project, so only the mirror moves tasks in and out. */
  readonly mirror?: boolean;
  readonly noRecipientAfterMs?: number;
}

function noticeConfig(options: NoticeOptions = {}): Config {
  const ready = {
    id: 'ready-for-dev',
    ...(options.ready === undefined ? {} : { notify: options.ready }),
    ...(options.mirror === true
      ? { source: { type: 'tracker', project: 'acme/7', field: 'Status', value: 'Ready' } }
      : {}),
    ...(options.ready !== undefined && options.noRecipientAfterMs !== undefined
      ? { noRecipientAfterMs: options.noRecipientAfterMs }
      : {}),
  };
  const done = {
    id: 'done',
    ...(options.done === undefined ? {} : { notify: options.done }),
  };
  return configSchema.parse({
    projects: [
      {
        id: 'proj',
        tracker: { type: 'github-issues', repo: 'o/r', label: 'board' },
        repos: ['o/r'],
        operatorGithubLogin: 'agent-bot',
        spurProjects: [
          { name: 'worker', role: 'worker' },
          { name: 'cur', role: 'curator' },
          { name: 'orch', role: 'orchestrator' },
        ],
        columns: [{ id: 'todo' }, ready, { id: 'dev' }, done],
        dispatcher: { mode: options.mode ?? 'on' },
      },
    ],
    operator: { slack: 'operator' },
    slack: SLACK_ON,
    digest: { tz: 'UTC' },
  });
}

function ticketFacts(status: string, inFilter: boolean): TicketFacts {
  return {
    trackerId: TRACKER,
    id: 'node-9',
    key: KEY,
    title: 'A ticket',
    status,
    assignee: null,
    sprint: null,
    labels: ['board'],
    inFilter,
    url: 'https://github.com/o/r/issues/9',
    updatedAt: '2026-11-04T08:00:00.000Z',
  };
}

function prFacts(state: PrFacts['state']): PrFacts {
  return {
    repo: 'o/r',
    number: 7,
    url: 'https://github.com/o/r/pull/7',
    title: 'o/r#9 work',
    author: 'agent-bot',
    headSha: 'a'.repeat(40),
    headBranch: 'o/r#9-work',
    state,
    draft: false,
    mergeable: 'mergeable',
    mergeState: 'clean',
    requiredChecks: [],
    checks: [],
    reviews: [],
    reviewThreads: [],
    reviewRequests: [],
    ticketKeys: [KEY],
    updatedAt: '2026-11-04T08:00:00.000Z',
    feedback: [],
    feedbackComplete: true,
  };
}

/** A session of `spurProject`; a worker carries the link to the task's issue. */
export function sessionFacts(
  id: string,
  spurProject: string,
  patch: Partial<SessionFacts> = {},
): SessionFacts {
  return {
    id,
    spurProject,
    branch: null,
    pr: null,
    links: spurProject === 'worker' ? { 'board-worker': 'https://github.com/o/r/issues/9' } : {},
    lifecycle: 'running',
    health: 'waiting',
    healthSince: '2026-11-04T08:00:00.000Z',
    lastActivityAt: null,
    endedAt: null,
    endReason: null,
    ...patch,
  };
}

export const ended = (id: string, spurProject: string): SessionFacts =>
  sessionFacts(id, spurProject, {
    lifecycle: 'completed',
    endedAt: '2026-11-04T08:00:00.000Z',
    endReason: 'complete',
  });

/** The board; `restart` swaps the config on the same store, as a daemon restart does. */
export function noticeBoard(options: NoticeOptions = {}) {
  let config = noticeConfig(options);
  let now = BASE;
  const clock = { now: () => now };
  const { store } = openTempStore('board-column-notices-');
  let core = createObservationCore({ store, config, clock });
  const build = () => ({
    registry: createOperationRegistry({ config, clock, completeSince: core.completeSince }),
    apply: createApply({ store, clock, config }),
    query: createQuery({ store, clock, config }),
  });
  let { registry, apply, query } = build();
  let keys = 0;
  const step = () => {
    now += 60_000;
    return new Date(now).toISOString();
  };
  const observe = async (
    source: string,
    items: Batch['items'],
    mirror?: Batch['mirror'],
    complete = true,
  ) => {
    const observedAt = step();
    await core.observe(source, {
      batch: {
        source,
        observedAt,
        complete: true,
        items,
        entities: [],
        ...(mirror === undefined ? {} : { mirror }),
      },
      effectiveComplete: complete,
      state: complete ? { lastCompleteAt: observedAt, gone: [] } : { gone: [] },
      outcomes: [],
    });
  };
  const mutate = <Id extends keyof typeof registry>(
    id: Id,
    input: Parameters<(typeof registry)[Id]['run']>[1],
    actor: ActorId,
  ) => {
    step();
    // The registry's own types tie each id to its input.
    return apply(registry[id] as never, input as never, actor, `key-${String(++keys)}`);
  };
  return {
    store,
    config: () => config,
    at: () => new Date(now).toISOString(),
    wait: (ms: number) => {
      now += ms;
    },
    restart(next: NoticeOptions) {
      config = noticeConfig(next);
      core = createObservationCore({ store, config, clock });
      ({ registry, apply, query } = build());
    },
    /** A complete tracker poll of the ticket; `inFilter: false` takes it out of the filter. */
    ticket: (status = 'open', inFilter = true) =>
      observe(TRACKER, [{ kind: 'ticket', facts: ticketFacts(status, inFilter) }]),
    github: () => observe(GITHUB, []),
    pr: (state: PrFacts['state']) => observe(GITHUB, [{ kind: 'pr', facts: prFacts(state) }]),
    /** A complete Spur poll listing `sessions`; `complete: false` leaves Spur unobserved. */
    spur: (sessions: readonly SessionFacts[], complete = true) =>
      observe(
        'spur',
        sessions.map((facts) => ({ kind: 'session' as const, facts })),
        undefined,
        complete,
      ),
    mirror: (state: 'ready' | 'not_ready') =>
      observe(MIRROR, [], { title: 'Roadmap', readiness: [{ key: KEY, state }] }),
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
    /** The daemon's doorbell reconcile, which the tick does not run. */
    ring: () => {
      step();
      return reconcileDueDoorbells(store, config, new Date(now));
    },
    /** Marks every pending doorbell delivered, as the sender does after Spur took it. */
    async deliver() {
      const rows = await store.db
        .selectFrom('outbox')
        .select(['id', 'payload'])
        .where('kind', '=', 'doorbell')
        .where('state', '=', 'pending')
        .execute();
      for (const row of rows) {
        const body = JSON.parse(row.payload) as {
          notificationId: number;
          ring: number;
          session: string;
        };
        await scanTransaction(store, config, async (trx) => {
          await trx.updateTable('outbox').set({ state: 'done' }).where('id', '=', row.id).execute();
          await recordRingDelivery(
            trx,
            body.notificationId,
            body.ring,
            body.session,
            new Date(now),
            config,
          );
        });
      }
    },
    move: (column: ColumnId, actor: ActorId = 'operator') =>
      mutate('task.move', { mode: 'manual', task: KEY, column, reason: 'by hand' }, actor),
    ack: (actor: ActorId, id: string, revision?: number) =>
      mutate('inbox.ack', { entries: [revision === undefined ? { id } : { id, revision }] }, actor),
    inbox: async (actor: ActorId) => (await query(registry['inbox.get'], {}, actor)).comments,
    comments: async () => (await query(registry['task.get'], { task: KEY }, 'operator')).comments,
    history: async () =>
      (await query(registry['task.history'], { task: KEY }, 'operator')).events.map(
        (event) => event.kind,
      ),
    /** Links `session` to the task in `role` by hand, as `board link` does. */
    link: async (session: string, role: 'worker' | 'orchestrator') => {
      const task = await store.db
        .selectFrom('task')
        .select('id')
        .where('key', '=', KEY)
        .executeTakeFirstOrThrow();
      await store.db
        .insertInto('link')
        .values({
          task_id: task.id,
          entity: 'session',
          repo: null,
          number: null,
          pr_state: null,
          pr_open: null,
          session_id: session,
          role,
          source: 'manual',
          banned: 0,
          created_at: new Date(now).toISOString(),
          ticket_key: null,
          reopen_hidden_at: null,
          reopen_pending_at: null,
        })
        .execute();
    },
    task: () =>
      store.db.selectFrom('task').selectAll().where('key', '=', KEY).executeTakeFirstOrThrow(),
    notices: () =>
      store.db
        .selectFrom('notification')
        .selectAll()
        .where('kind', '=', 'notice')
        .orderBy('id')
        .execute(),
    systemComments: () =>
      store.db.selectFrom('comment').selectAll().where('author', '=', 'system').execute(),
    markers: () =>
      store.db.selectFrom('meta').selectAll().where('key', 'like', 'column_notice:%').execute(),
    /** The doorbells sent so far, as session and text. */
    sends: async () =>
      (
        await store.db
          .selectFrom('outbox')
          .select('payload')
          .where('kind', '=', 'doorbell')
          .orderBy('id')
          .execute()
      ).map((row) => JSON.parse(row.payload) as { session: string; ring: number; text: string }),
    openItems: () =>
      store.db
        .selectFrom('operator_item')
        .select(['kind', 'item_key', 'text'])
        .where('cleared_at', 'is', null)
        .orderBy('id')
        .execute(),
    turns: () => store.db.selectFrom('turn').selectAll().orderBy('id').execute(),
    close: () => store.close(),
  };
}

export type NoticeBoard = ReturnType<typeof noticeBoard>;
