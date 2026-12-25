import {
  CHECKS_GATE_COLUMNS,
  configSchema,
  err,
  eventPayloadSchemas,
  formatInstant,
  ok,
  type ActorId,
  type AnyColumnId,
  type CheckGateColumn,
  type ColumnId,
  type EventKind,
  type GateReason,
  type PrFacts,
  type PrPoller,
  type PrReviewRule,
  type ReviewsDoneReason,
  type ReviewsMoveReason,
  type RoundRefusal,
  type SessionFacts,
  type TicketFacts,
  CHECKS_IGNORED_NOTE,
} from '@spur-board/contracts';
import { Kysely, sql, SqliteDialect, type CompiledQuery } from 'kysely';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createApply,
  createObservationCore,
  createOperationRegistry,
  createQuery,
  reconcileDueDoorbells,
  tickBoard,
  type Store,
  type Tables,
} from '../../src/index.ts';
import {
  recordRingDelivery,
  registerTurnReminder,
  ringStillCurrent,
} from '../../src/app/doorbells.ts';
import { ringDue } from '../../src/app/quiet-turns.ts';
import { fingerprint } from '../../src/domain/fromYou.ts';
import { archiveTask } from '../../src/app/archive.ts';
import { returnCounts } from '../../src/app/course-check.ts';
import { dispatchTasks, moveLeft } from '../../src/app/dispatch.ts';
import { mayCount } from '../../src/app/external-rounds.ts';
import { outboxBodySchema, type FeedLine } from '../../src/app/outbox.ts';
import { reviewGaps, taskReviews } from '../../src/app/review-reports.ts';
import { editInboundComment, openBlock, recordInboundBlockMessage } from '../../src/app/blocks.ts';
import { taskSubject } from '../../src/app/subject.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { markTaskChanged } from '../../src/app/board-utils.ts';
import { openTempStore, rawDatabase } from '../support/store.ts';
import { SLACK_ON, SLACK_REVIEWS } from '../support/config.ts';

// The dispatcher end to end through the observation core, the registry and the tick, on an
// sb-like board: review by `rev`, product review by `coord`, ready to merge by the operator.

const BASE = Date.parse('2026-11-04T08:00:00.000Z');
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const D = 'd'.repeat(40);
const KEY = 'o/r#9';
const TRACKER = 'github-issues:proj:o/r';
const GITHUB = 'github:proj:o/r';
const WORKER: ActorId = 'agent:worker/worker-1';
const REV: ActorId = 'agent:rev/rev-1';
const COORD: ActorId = 'agent:coord/coord-1';
const CUR: ActorId = 'agent:cur/cur-1';
const EXTERNAL = 'reviewer';
/** How long a taken turn's holder may sit quiet before a reminder, then a stall block. */
const IDLE = boardConfig().health.idleInDevAfterMs;
const ROW_TABLES = [
  'turn',
  'notification',
  'outbox',
  'block',
  'operator_item',
  'submission',
] as const;

type Options = {
  compatibility?: 'effective' | 'default' | 'simple';
  workerRole?: 'worker' | 'orchestrator';
  mode?: 'on' | 'shadow';
  cycleLimit?: number;
  /** Review's course check; the default applies when unset. */
  courseCheck?: number;
  /** Review's `courseCheckTo`; unset by default. */
  courseCheckTo?: string;
  /** Adds the curator project `cur` with a live session `cur-1`. */
  curator?: boolean;
  externalReview?: boolean;
  /** External Review's course check; the default applies when unset. */
  externalCourseCheck?: number;
  devOrchestrator?: string;
  doneOrchestrator?: string;
  /** External Review's orchestrator, so it has an executor that can return the task. */
  externalOrchestrator?: string;
  /** External Review's `requireResolvedThreads`; unset by default. */
  externalThreads?: boolean;
  /** External Review's cycle limit; the default applies when unset. */
  externalCycleLimit?: number;
  /** The task's project left the config: the only project tracks another repo. */
  projectRemoved?: boolean;
  /** The project also tracks the repo `o/b`. */
  secondRepo?: boolean;
  /** `o/r` is given in object form with `ignoreChecks: true`. */
  ignoreChecks?: boolean;
  unrelatedProject?: boolean;
  /** `slack.feedLines`; unset by default, so every line is on. */
  feedLines?: Partial<Record<FeedLine, boolean>>;
  /** Configures the reviews space; unset by default, so the flow's lines go to the feed. */
  reviewsSpace?: boolean;
  movingClock?: boolean;
  frozenClock?: boolean;
  /** Enables QA, run by `coord`, and hands Ready to Merge to `coord` instead of the operator. */
  qa?: boolean;
  qaOrchestrator?: string;
  /** Ready to Merge's `requireResolvedThreads`; unset by default. */
  rtmThreads?: boolean;
  /**
   * `omitted`: the project has no `columns` key, so it gets the default board. `todo-group`:
   * Triage and Ready for Dev follow To Do. `minimal`: only To Do, Dev, Review and Done.
   */
  columns?: 'omitted' | 'todo-group' | 'minimal';
  /** The project's `checksGate`; unset by default. */
  checksGate?: CheckGateColumn;
  /** External Review's `approvalRule`; unset by default. */
  approvalRule?: 'any-approval' | 'github-rules';
  /** External Review's `quietAfterMs`; unset by default. */
  externalQuietAfterMs?: number;
  /**
   * Adds the project `web` that also polls `o/r`, without `approvalRule`; `github-rules` gives its
   * External Review that rule too.
   */
  sharedRepo?: boolean | 'github-rules';
  /** The board is To Do, Dev, this column and Done, all with no executor bound. */
  unbound?: 'review' | 'product-review' | 'qa' | 'ready-to-merge';
  /** `health.hostLoad.sessions`: how many sessions in error keep a host-load episode. */
  hostLoadSessions?: number;
  /** Gives `proj` a `flows.reviews` block with this mode; no block when unset. */
  reviewsMode?: 'on' | 'shadow';
  /** The `flows.reviews.orchestrator` of `proj`: the Spur project running agent-review. */
  reviewsOrchestrator?: string;
  /** The `flows.reviews.roundOnNewHeadAfterApprove` of `proj`; the default when unset. */
  reviewsRoundOnNewHead?: boolean;
  /** The `flows.reviews.waitAfterMs` and `cancelAfterMs` of `proj`; the defaults when unset. */
  reviewsWaitAfterMs?: number;
  reviewsCancelAfterMs?: number;
  /** Gives the `sharedRepo` project `web` a `flows.reviews` block in shadow. */
  sharedReviews?: boolean;
};

function boardConfig(options: Options = {}) {
  return configSchema.parse({
    projects: [
      {
        id: options.projectRemoved === true ? 'other' : 'proj',
        tracker: {
          type: 'github-issues',
          repo: options.projectRemoved === true ? 'o/other' : 'o/r',
          label: 'board',
        },
        repos: [
          options.projectRemoved === true
            ? 'o/other'
            : options.ignoreChecks === true
              ? { repo: 'o/r', ignoreChecks: true }
              : 'o/r',
          ...(options.secondRepo === true ? ['o/b'] : []),
        ],
        operatorGithubLogin: 'agent-bot',
        spurProjects: [
          { name: 'worker', role: options.workerRole ?? 'worker' },
          ...(options.workerRole === undefined ? [] : [{ name: 'replacement', role: 'worker' }]),
          { name: 'rev', role: 'orchestrator' },
          {
            name: 'coord',
            role: options.compatibility === 'effective' ? 'curator' : 'orchestrator',
          },
          ...(options.compatibility === 'effective' ? [{ name: 'ops', role: 'operator' }] : []),
          ...(options.curator === true ? [{ name: 'cur', role: 'curator' }] : []),
        ],
        ...(options.columns === 'omitted' || options.compatibility === 'default'
          ? {}
          : options.compatibility === 'effective'
            ? {
                columns: [
                  { id: 'todo' },
                  { id: 'dev' },
                  { id: 'review', orchestrator: 'rev' },
                  { id: 'product-review', orchestrator: 'coord' },
                  { id: 'external-review' },
                  { id: 'ready-to-merge', orchestrator: 'coord' },
                  { id: 'done' },
                ],
              }
            : options.unbound !== undefined
              ? {
                  columns: [{ id: 'todo' }, { id: 'dev' }, { id: options.unbound }, { id: 'done' }],
                }
              : options.compatibility === 'simple'
                ? {
                    columns: [
                      { id: 'todo' },
                      { id: 'dev' },
                      { id: 'review' },
                      { id: 'product-review' },
                      { id: 'ready-to-merge' },
                      { id: 'done' },
                    ],
                  }
                : { columns: columnsOf(options) }),
        ...(options.checksGate === undefined ? {} : { checksGate: options.checksGate }),
        dispatcher: { mode: options.mode ?? 'on' },
        ...(options.reviewsMode === undefined
          ? {}
          : {
              flows: {
                reviews: {
                  mode: options.reviewsMode,
                  ...(options.reviewsOrchestrator === undefined
                    ? {}
                    : { orchestrator: options.reviewsOrchestrator }),
                  ...(options.reviewsRoundOnNewHead === undefined
                    ? {}
                    : { roundOnNewHeadAfterApprove: options.reviewsRoundOnNewHead }),
                  ...(options.reviewsWaitAfterMs === undefined
                    ? {}
                    : { waitAfterMs: options.reviewsWaitAfterMs }),
                  ...(options.reviewsCancelAfterMs === undefined
                    ? {}
                    : { cancelAfterMs: options.reviewsCancelAfterMs }),
                },
              },
            }),
      },
      ...(options.unrelatedProject === true
        ? [
            {
              id: 'unrelated',
              tracker: { type: 'github-issues', repo: 'o/unrelated', label: 'board' },
              repos: ['o/unrelated'],
              operatorGithubLogin: 'agent-bot',
              spurProjects: [{ name: 'unrelated', role: 'worker' }],
              dispatcher: { mode: options.mode ?? 'on' },
            },
          ]
        : []),
      ...(options.sharedRepo !== undefined && options.sharedRepo !== false
        ? [
            {
              id: 'web',
              tracker: { type: 'github-issues', repo: 'o/web', label: 'board' },
              repos: ['o/r'],
              operatorGithubLogin: 'agent-bot',
              spurProjects: [{ name: 'web-worker', role: 'worker' }],
              ...(options.sharedRepo === 'github-rules'
                ? {
                    columns: [
                      { id: 'todo' },
                      { id: 'dev' },
                      { id: 'external-review', approvalRule: 'github-rules' },
                      { id: 'ready-to-merge' },
                      { id: 'done' },
                    ],
                  }
                : {}),
              dispatcher: { mode: options.mode ?? 'on' },
              ...(options.sharedReviews === true ? { flows: { reviews: { mode: 'shadow' } } } : {}),
            },
          ]
        : []),
    ],
    operator: { slack: 'operator' },
    slack: {
      ...SLACK_ON,
      ...(options.feedLines === undefined ? {} : { feedLines: options.feedLines }),
      ...(options.reviewsSpace === true ? SLACK_REVIEWS : {}),
    },
    digest: { tz: 'UTC' },
    ...(options.hostLoadSessions === undefined
      ? {}
      : { health: { hostLoad: { sessions: options.hostLoadSessions } } }),
  });
}

/** The `columns` of the task's project. */
function columnsOf(options: Options) {
  return [
    { id: 'todo' },
    ...(options.columns === 'todo-group' ? [{ id: 'triage' }, { id: 'ready-for-dev' }] : []),
    {
      id: 'dev',
      ...(options.devOrchestrator === undefined ? {} : { orchestrator: options.devOrchestrator }),
    },
    {
      id: 'review',
      orchestrator: 'rev',
      cycleLimit: options.cycleLimit ?? 10,
      ...(options.courseCheck === undefined ? {} : { courseCheck: options.courseCheck }),
      ...(options.courseCheckTo === undefined ? {} : { courseCheckTo: options.courseCheckTo }),
    },
    ...(options.columns === 'minimal' ? [] : [{ id: 'product-review', orchestrator: 'coord' }]),
    ...(options.externalReview === true
      ? [
          {
            id: 'external-review',
            ...(options.externalOrchestrator === undefined
              ? {}
              : { orchestrator: options.externalOrchestrator }),
            ...(options.externalThreads === undefined
              ? {}
              : { requireResolvedThreads: options.externalThreads }),
            ...(options.externalCycleLimit === undefined
              ? {}
              : { cycleLimit: options.externalCycleLimit }),
            ...(options.externalCourseCheck === undefined
              ? {}
              : { courseCheck: options.externalCourseCheck }),
            ...(options.approvalRule === undefined ? {} : { approvalRule: options.approvalRule }),
            ...(options.externalQuietAfterMs === undefined
              ? {}
              : { quietAfterMs: options.externalQuietAfterMs }),
          },
        ]
      : []),
    ...(options.qa === true ? [{ id: 'qa', orchestrator: options.qaOrchestrator ?? 'coord' }] : []),
    ...(options.columns === 'minimal'
      ? []
      : [
          {
            id: 'ready-to-merge',
            orchestrator: options.qa === true ? 'coord' : 'operator',
            ...(options.rtmThreads === undefined
              ? {}
              : { requireResolvedThreads: options.rtmThreads }),
          },
        ]),
    {
      id: 'done',
      ...(options.doneOrchestrator === undefined ? {} : { orchestrator: options.doneOrchestrator }),
    },
  ];
}

function prFacts(patch: Partial<PrFacts> = {}): PrFacts {
  return {
    repo: 'o/r',
    number: 7,
    url: 'https://github.com/o/r/pull/7',
    title: 'o/r#9 work',
    author: 'agent-bot',
    headSha: A,
    headBranch: 'o/r#9-work',
    state: 'open',
    draft: false,
    mergeable: 'mergeable',
    mergeState: 'clean',
    requiredChecks: [{ name: 'ci', state: 'success', completedAt: '2026-11-04T08:00:00.000Z' }],
    checks: [],
    reviews: [],
    reviewThreads: [],
    reviewRequests: [],
    ticketKeys: [KEY],
    updatedAt: '2026-11-04T08:00:00.000Z',
    feedback: [],
    feedbackComplete: true,
    ...patch,
  };
}

/** PR #12 of `repo` by another author, found for review on the operator's request, with `patch`. */
function reviewFacts(patch: Partial<PrFacts> = {}, repo = 'o/r'): PrFacts {
  return prFacts({
    repo,
    number: 12,
    url: `https://github.com/${repo}/pull/12`,
    title: 'A teammate change',
    author: 'teammate',
    headBranch: 'teammate-change',
    ticketKeys: [],
    foundBy: 'review',
    reviewRequests: [{ kind: 'user', id: 'agent-bot', asCodeOwner: false }],
    ...patch,
  });
}

function ticketFacts(status = 'open', inFilter = true): TicketFacts {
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

function sessionFacts(
  id: string,
  spurProject: string,
  ended = false,
  labelled = true,
): SessionFacts {
  return {
    id,
    spurProject,
    branch: null,
    pr: null,
    links:
      spurProject === 'worker' && labelled
        ? { 'board-worker': 'https://github.com/o/r/issues/9' }
        : {},
    lifecycle: ended ? 'completed' : 'running',
    health: 'working',
    healthSince: '2026-11-04T08:00:00.000Z',
    lastActivityAt: null,
    endedAt: ended ? '2026-11-04T08:00:00.000Z' : null,
    endReason: ended ? 'complete' : null,
  };
}

const stores: Store[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

/** A board with one task, driven step by step; the clock moves a minute per step. */
function board(options: Options = {}) {
  let config = boardConfig(options);
  let now = BASE;
  const clock = { now: () => (options.movingClock === true ? ++now : now) };
  const { store, file } = openTempStore('board-dispatch-');
  stores.push(store);
  let core = createObservationCore({ store, config, clock });
  let current: PrFacts | null = null;
  const prs = new Map<number, PrFacts>();
  /** Set by `pollAnswers`: the on-demand poll's fixed answer instead of the current PR. */
  let pollAnswer: Awaited<ReturnType<PrPoller['pollPr']>> | undefined;
  /** Set by `onPoll`: what the on-demand poll stores before it answers. */
  let pollEffect: (() => Promise<void>) | undefined;
  const pollPr: PrPoller['pollPr'] = async () => {
    await pollEffect?.();
    return (
      pollAnswer ??
      (current === null
        ? ok({ status: 'not_found' as const, observedAt: new Date(now).toISOString() })
        : ok({ status: 'ok' as const, facts: current, observedAt: new Date(now).toISOString() }))
    );
  };
  const build = () => ({
    registry: createOperationRegistry({
      config,
      clock,
      completeSince: core.completeSince,
      prPoller: () => pollPr,
    }),
    apply: createApply({ store, clock, config }),
    query: createQuery({ store, clock, config }),
  });
  let { registry, apply, query } = build();
  let keys = 0;
  const step = () => {
    if (options.frozenClock !== true) now += 60_000;
    return new Date(now).toISOString();
  };
  const observe = async (
    source: string,
    items: Parameters<typeof core.observe>[1]['batch']['items'],
    complete = true,
    startedAt?: string,
    blind = false,
    entities: Parameters<typeof core.observe>[1]['batch']['entities'] = [],
  ) => {
    const stepped = step();
    const observedAt = startedAt ?? stepped;
    await core.observe(source, {
      batch: { source, observedAt, complete, items, entities },
      effectiveComplete: complete,
      state: {
        ...(complete ? { lastCompleteAt: observedAt } : {}),
        ...(blind ? { blind: { reason: 'auth' as const, message: 'Bad token' } } : {}),
        gone: [],
      },
      outcomes: [],
    });
  };
  const ctx = {
    store,
    /** The store's database file, for a second connection. */
    file,
    /** The sources' last complete polls, as the tick passes them to the dispatcher. */
    complete: () => core.completeSince,
    config: () => config,
    at: () => new Date(now).toISOString(),
    /** A daemon restart on the same store: a fresh core and registry, perhaps a new config. */
    restart(next: Options = options) {
      config = boardConfig(next);
      core = createObservationCore({ store, config, clock });
      ({ registry, apply, query } = build());
    },
    session: (facts: SessionFacts, startedAt?: string) =>
      observe('spur', [{ kind: 'session', facts }], false, startedAt),
    ticketChange: (patch: Partial<TicketFacts>, startedAt?: string) =>
      observe(
        TRACKER,
        [{ kind: 'ticket', facts: { ...ticketFacts('closed'), ...patch } }],
        true,
        startedAt,
      ),
    vanished: (startedAt?: string) =>
      observe('spur', [], true, startedAt, false, [
        { ref: { kind: 'session', id: 'worker-1' }, status: 'not_found' },
      ]),
    filterMissing: (startedAt?: string) => observe(TRACKER, [], true, startedAt),
    unrelatedRepo: (startedAt: string) =>
      observe('github:unrelated:o/unrelated', [], true, startedAt),
    ticket: (status = 'open', inFilter = true, updatedAt?: string) =>
      observe(TRACKER, [
        {
          kind: 'ticket',
          facts: {
            ...ticketFacts(status, inFilter),
            ...(updatedAt === undefined ? {} : { updatedAt }),
          },
        },
      ]),
    /**
     * A complete GitHub poll with the given PR facts merged over the current ones; `startedAt`
     * backdates the poll's start, as for a poll that began before an earlier step; `blind`
     * reports the source blind with the poll.
     */
    async pr(patch: Partial<PrFacts> = {}, complete = true, startedAt?: string, blind = false) {
      const number = patch.number ?? current?.number ?? 7;
      current = prFacts({ ...prs.get(number), ...patch });
      prs.set(number, current);
      await observe(
        GITHUB,
        [...prs.values()].map((facts) => ({ kind: 'pr' as const, facts })),
        complete,
        startedAt,
        blind,
      );
    },
    /**
     * One complete GitHub poll that merges each patch over its PR's current facts, in order; the
     * first patched PR becomes the current one.
     */
    async prsPoll(...patches: Partial<PrFacts>[]) {
      const changed = patches.map((patch) => {
        const number = patch.number ?? current?.number ?? 7;
        const facts = prFacts({ ...prs.get(number), ...patch });
        prs.set(number, facts);
        return facts;
      });
      current = changed[0] ?? current;
      await observe(
        GITHUB,
        [...prs.values()].map((facts) => ({ kind: 'pr' as const, facts })),
      );
    },
    /**
     * A complete poll of `source` as `pr` makes it, with `reviewRule` beside the current PR's
     * facts, as a github-rules source's full read sends it.
     */
    async rulePr(patch: Partial<PrFacts>, reviewRule?: PrReviewRule, source = GITHUB) {
      const number = patch.number ?? current?.number ?? 7;
      current = prFacts({ ...prs.get(number), ...patch });
      prs.set(number, current);
      await observe(
        source,
        [...prs.values()].map((facts) => ({
          kind: 'pr' as const,
          facts,
          ...(facts.number === number && reviewRule !== undefined ? { reviewRule } : {}),
        })),
      );
    },
    /** The on-demand poll of a submit answers `result` from now on. */
    pollAnswers: (result: Awaited<ReturnType<PrPoller['pollPr']>>) => {
      pollAnswer = result;
    },
    /** The on-demand poll runs `effect`, such as an observation, before it answers. */
    onPoll: (effect: () => Promise<void>) => {
      pollEffect = effect;
    },
    /** The PR facts of the last GitHub poll, or null before the first PR. */
    facts: () => current,
    /** Moves the clock forward by `ms` with no other step. */
    wait: (ms: number) => {
      now += ms;
    },
    github: (complete = true) =>
      observe(
        GITHUB,
        [...prs.values()].map((facts) => ({ kind: 'pr' as const, facts })),
        complete,
      ),
    /** A complete poll of the project repo `repo` that finds no PR. */
    repo: (repo: string, complete = true, startedAt?: string, blind = false) =>
      observe(`github:proj:${repo}`, [], complete, startedAt, blind),
    /**
     * A complete Spur poll: the reviewers always, the worker while `worker` is not `none`; the
     * session ids in `gone` are left out; `workerPatch` overrides the worker's facts and `extra`
     * adds sessions.
     */
    spur: (
      worker: 'live' | 'ended' | 'none' | 'unlinked' = 'live',
      complete = true,
      gone: readonly string[] = [],
      startedAt?: string,
      blind = false,
      workerPatch: Partial<SessionFacts> = {},
      extra: readonly SessionFacts[] = [],
    ) =>
      observe(
        'spur',
        [
          ...(worker === 'none'
            ? []
            : [
                {
                  kind: 'session' as const,
                  facts: {
                    ...sessionFacts(
                      'worker-1',
                      'worker',
                      worker === 'ended',
                      worker !== 'unlinked',
                    ),
                    ...workerPatch,
                  },
                },
              ]),
          { kind: 'session' as const, facts: sessionFacts('rev-1', 'rev') },
          { kind: 'session' as const, facts: sessionFacts('coord-1', 'coord') },
          ...extra.map((facts) => ({ kind: 'session' as const, facts })),
          ...(options.curator === true
            ? [{ kind: 'session' as const, facts: sessionFacts('cur-1', 'cur') }]
            : []),
        ].filter((item) => !gone.includes(item.facts.id)),
        complete,
        startedAt,
        blind,
      ),
    blind: (source: string, blind: boolean) => {
      step();
      return core.reportSourceState(source, {
        ...(blind ? { blind: { reason: 'auth' as const, message: 'Bad token' } } : {}),
        gone: [],
      });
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
    /** The daemon's doorbell reconcile, which the tick does not run. */
    ring: () => {
      step();
      return reconcileDueDoorbells(store, config, new Date(now));
    },
    ack: (actor: ActorId, turn: string) => {
      step();
      return apply(
        registry['inbox.ack'],
        { entries: [{ id: turn }] },
        actor,
        `key-${String(++keys)}`,
      );
    },
    submit: (actor: ActorId, turn: string, sha = current?.headSha ?? A) => {
      step();
      return apply(registry['task.submit'], { turn, sha }, actor, `key-${String(++keys)}`);
    },
    report: (
      actor: ActorId,
      input: Parameters<(typeof registry)['review.report']['run']>[1],
      key = `key-${String(++keys)}`,
    ) => {
      step();
      return apply(registry['review.report'], input, actor, key);
    },
    cancelled: (actor: ActorId, turn: string) => {
      step();
      return apply(registry['review.cancelled'], { turn }, actor, `key-${String(++keys)}`);
    },
    /** A submit with no sha and a reason: closes a turn outside Dev on a task with no linked PR. */
    submitWithoutCommit: (actor: ActorId, turn: string, reason: string) => {
      step();
      return apply(registry['task.submit'], { turn, reason }, actor, `key-${String(++keys)}`);
    },
    ret: (actor: ActorId, turn: string, reason = 'Handle the empty list.') => {
      step();
      return apply(registry['task.return'], { turn, reason }, actor, `key-${String(++keys)}`);
    },
    linkSession: (session: string) => {
      step();
      return apply(
        registry['link.add'],
        { mode: 'session', task: KEY, session, reason: 'The worker started before the ticket.' },
        'operator',
        `key-${String(++keys)}`,
      );
    },
    linkPr: (number: number) => {
      step();
      return apply(
        registry['link.add'],
        {
          mode: 'pr',
          task: KEY,
          pr: `https://github.com/o/r/pull/${String(number)}`,
          reason: 'This PR replaces the earlier one.',
        },
        'operator',
        `key-${String(++keys)}`,
      );
    },
    archive: () => {
      step();
      return apply(registry['task.archive'], { task: KEY }, 'operator', `key-${String(++keys)}`);
    },
    /** The operator corrects the task's column. */
    manual: (column: ColumnId, key = `manual-${String(++keys)}`) =>
      apply(
        registry['task.move'],
        { mode: 'manual', task: KEY, column, reason: 'Ready for work.' },
        'operator',
        key,
      ),
    move: (column: Exclude<ColumnId, 'done'>, reason = 'The board put it in the wrong column.') => {
      step();
      return apply(
        registry['task.move'],
        { mode: 'correct', task: KEY, column, reason },
        'operator',
        `key-${String(++keys)}`,
      );
    },
    unlinkPr: (number = 7) => {
      step();
      return apply(
        registry['link.remove'],
        {
          mode: 'pr',
          task: KEY,
          pr: `https://github.com/o/r/pull/${String(number)}`,
          reason: 'Merged for another ticket.',
        },
        'operator',
        `key-${String(++keys)}`,
      );
    },
    get: (detail?: boolean) =>
      query(
        registry['task.get'],
        { task: KEY, ...(detail === undefined ? {} : { detail }) },
        'operator',
      ),
    why: async () => {
      const result = await query(registry['task.get'], { task: KEY, why: true }, 'operator');
      if (result.why === undefined) throw new Error('task.get returned no why');
      return result.why;
    },
    add: (key?: string) => {
      step();
      return apply(registry['task.add'], { task: KEY }, 'operator', key ?? `key-${String(++keys)}`);
    },
    answer: (actor: ActorId, block: string, text: string, note?: string) => {
      step();
      return apply(
        registry['block.answer'],
        { block, text, ...(note === undefined ? {} : { note }) },
        actor,
        `key-${String(++keys)}`,
      );
    },
    unblock: (actor: ActorId, block: string, reason: string) => {
      step();
      return apply(
        registry['block.unblock'],
        { mode: 'reason', block, reason },
        actor,
        `key-${String(++keys)}`,
      );
    },
    escalate: (actor: ActorId, block: string) => {
      step();
      return apply(registry['block.escalate'], { block }, actor, `key-${String(++keys)}`);
    },
    hold: (actor: ActorId, reason: string) => {
      step();
      return apply(registry['block.hold'], { task: KEY, reason }, actor, `key-${String(++keys)}`);
    },
    /** The operator's message in the block's Slack thread, as the inbound applier records it. */
    reply: (block: string, text: string) => {
      const at = step();
      return scanTransaction(store, config, (trx) =>
        recordInboundBlockMessage(trx, {
          blockId: Number(block.slice(1)),
          text,
          conversationRef: 'C-thread',
          messageRef: `m-${String(++keys)}`,
          at,
          config,
        }),
      );
    },
    /** The operator's edit of a Slack message, as the inbound applier records it. */
    editReply: (comment: number, text: string) => {
      const at = step();
      return scanTransaction(store, config, async (trx) =>
        editInboundComment(trx, {
          comment: await trx
            .selectFrom('comment')
            .selectAll()
            .where('id', '=', comment)
            .executeTakeFirstOrThrow(),
          text,
          at,
          actor: 'operator',
          config,
        }),
      );
    },
    editComment: (actor: ActorId, comment: string, text: string) => {
      step();
      return apply(registry['comment.edit'], { comment, text }, actor, `key-${String(++keys)}`);
    },
    ackComment: (actor: ActorId, comment: string, revision: number) => {
      step();
      return apply(
        registry['inbox.ack'],
        { entries: [{ id: comment, revision }] },
        actor,
        `key-${String(++keys)}`,
      );
    },
    closeItem: (item: string) => {
      step();
      return apply(registry['item.close'], { item }, 'operator', `key-${String(++keys)}`);
    },
    task: () =>
      store.db.selectFrom('task').selectAll().where('key', '=', KEY).executeTakeFirstOrThrow(),
    keyedRow: (key: string) =>
      store.db.selectFrom('task').selectAll().where('key', '=', key).executeTakeFirstOrThrow(),
    turns: () => store.db.selectFrom('turn').selectAll().orderBy('id').execute(),
    /** The task's unclosed turn as (column, role, reason), or null. */
    async openTurn() {
      const turn = await store.db
        .selectFrom('turn')
        .select(['id', 'column', 'role', 'reason', 'handed', 'head_sha'])
        .where('closed_at', 'is', null)
        .executeTakeFirst();
      return turn === undefined ? null : { ...turn, id: `T${String(turn.id)}` };
    },
    async events(kind?: EventKind) {
      const rows = await store.db
        .selectFrom('event')
        .select(['id', 'kind', 'payload', 'at'])
        .orderBy('id')
        .execute();
      return rows
        .filter((row) => kind === undefined || row.kind === kind)
        .map((row) => ({
          kind: row.kind,
          payload: JSON.parse(row.payload) as Record<string, unknown>,
        }));
    },
    async moves() {
      return (await ctx.events('task_moved')).map((event) => event.payload);
    },
    async rows() {
      return Promise.all(
        ROW_TABLES.map((table) => store.db.selectFrom(table).selectAll().execute()),
      );
    },
    async count(table: (typeof ROW_TABLES)[number]) {
      return (await store.db.selectFrom(table).selectAll().execute()).length;
    },
    async snapshot() {
      return Promise.all(
        (
          [
            'task',
            'turn',
            'submission',
            'notification',
            'outbox',
            'block',
            'operator_item',
            'event',
          ] as const
        ).map((table) => store.db.selectFrom(table).selectAll().execute()),
      );
    },
    /**
     * A complete poll of `github:<project>:<repo>` that reads PR #12 of `repo` by another author,
     * found for review on the operator's request, with `patch` over its facts; `blind` reports
     * the source blind with the poll.
     */
    reviewPr: (patch: Partial<PrFacts> = {}, repo = 'o/r', project = 'proj', blind = false) =>
      observe(
        `github:${project}:${repo}`,
        [{ kind: 'pr', facts: reviewFacts(patch, repo) }],
        true,
        undefined,
        blind,
      ),
    /** The operator's reads and membership commands on the task with key `key`. */
    keyed: (key: string) => ({
      get: () => query(registry['task.get'], { task: key }, 'operator'),
      why: async () => {
        const result = await query(registry['task.get'], { task: key, why: true }, 'operator');
        if (result.why === undefined) throw new Error('task.get returned no why');
        return result.why;
      },
      history: () => query(registry['task.history'], { task: key }, 'operator'),
      take: (reason: string, actor: ActorId = 'operator') => {
        step();
        return apply(
          registry['review.take'],
          { task: key, reason },
          actor,
          `key-${String(++keys)}`,
        );
      },
      round: (actor: ActorId = 'operator') => {
        step();
        return apply(registry['review.round'], { task: key }, actor, `key-${String(++keys)}`);
      },
      add: () => {
        step();
        return apply(registry['task.add'], { task: key }, 'operator', `key-${String(++keys)}`);
      },
      archive: () => {
        step();
        return apply(registry['task.archive'], { task: key }, 'operator', `key-${String(++keys)}`);
      },
      unlinkPr: (number = 12) => {
        step();
        return apply(
          registry['link.remove'],
          {
            mode: 'pr',
            task: key,
            pr: `https://github.com/o/r/pull/${String(number)}`,
            reason: 'Not ours.',
          },
          'operator',
          `key-${String(++keys)}`,
        );
      },
    }),
    /** The poll context core gives the tracker adapter. */
    trackerContext: () => core.context(TRACKER),
    /** Every `status.get` task row. */
    statusRows: async (detail = false) =>
      (await query(registry['status.get'], { detail }, 'operator')).tasks,
    /** The poll context core gives the GitHub adapter. */
    context: () => core.context(GITHUB),
    inbox: (actor: ActorId) => query(registry['inbox.get'], {}, actor),
    operatorInbox: () => query(registry['inbox.operator'], {}, 'operator'),
    history: () => query(registry['task.history'], { task: KEY }, 'operator'),
    /** The task's `status.get` row. */
    async status(detail = false) {
      const { tasks } = await query(registry['status.get'], { detail }, 'operator');
      const [row] = tasks;
      if (row === undefined || tasks.length !== 1) throw new Error('status.get returned no row');
      return row;
    },
  };
  return ctx;
}

type Board = ReturnType<typeof board>;

/** The task on the board with no PR: complete polls of the tracker, GitHub and Spur. */
async function started(options: Options = {}, worker: 'live' | 'none' = 'live'): Promise<Board> {
  const ctx = board(options);
  await ctx.ticket();
  await ctx.github();
  await ctx.spur(worker);
  return ctx;
}

/** The worker took the Dev turn and opened PR #7 at head A. */
/** A live hand-added task of the project in `column`, inserted raw without an event. */
async function seedTask(ctx: Board, key: string, column: ColumnId) {
  await ctx.store.db
    .insertInto('task')
    .values({
      project: 'proj',
      tracker_kind: 'github-issues',
      tracker_id: null,
      key,
      membership: 'active',
      archive_reason: null,
      column,
      shadow_column: null,
      created_at: ctx.at(),
      manual_include: 1,
      last_change_at: null,
      terminal_at: null,
      archive_slot_at: null,
    })
    .execute();
}

/** Live tasks as key -> [column, position]. */
async function livePositions(ctx: Board) {
  const rows = await ctx.store.db
    .selectFrom('task')
    .select(['key', 'column', 'position'])
    .where('membership', '!=', 'archived')
    .execute();
  return Object.fromEntries(rows.map((row) => [row.key, [row.column, row.position]]));
}

async function inDev(options: Options = {}): Promise<Board> {
  const ctx = await started(options);
  const turn = await ctx.openTurn();
  await ctx.ack(WORKER, turn?.id ?? '');
  await ctx.pr();
  return ctx;
}

/** The worker submitted head A, so the task sits in Review with the reviewer's turn T2. */
async function inReview(options: Options = {}): Promise<Board> {
  const ctx = await inDev(options);
  await ctx.submit(WORKER, 'T1', A);
  return ctx;
}

/** Dev and both internal reviews passed; QA has its own executor turn. */
async function inQa(): Promise<Board> {
  const ctx = await inReview({ qa: true });
  await ctx.ack(REV, 'T2');
  await ctx.submit(REV, 'T2');
  await ctx.ack(COORD, 'T3');
  await ctx.submit(COORD, 'T3');
  await ctx.ack(COORD, 'T4');
  return ctx;
}

describe('QA evidence across visits', () => {
  it('keeps confirmed QA through a same-head Dev repair without another QA turn', async () => {
    const ctx = await inQa();
    await ctx.submit(COORD, 'T4');
    await ctx.pr({ requiredChecks: [{ name: 'ci', state: 'failure', completedAt: null }] });
    await ctx.tick();
    expect((await ctx.task()).column).toBe('dev');
    expect(
      await ctx.store.db
        .selectFrom('submission')
        .select('voided_at')
        .where('column', '=', 'qa')
        .executeTakeFirstOrThrow(),
    ).toEqual({ voided_at: null });
    await ctx.pr({ requiredChecks: [{ name: 'ci', state: 'success', completedAt: ctx.at() }] });
    const dev = await ctx.openTurn();
    await ctx.ack(WORKER, dev?.id ?? '');
    await ctx.submit(WORKER, dev?.id ?? '');
    await ctx.tick();
    expect((await ctx.task()).column).toBe('ready-to-merge');
    expect((await ctx.turns()).filter((turn) => turn.column === 'qa')).toHaveLength(1);
    const row = await ctx.status();
    expect(row.qaSubmission).toMatchObject({ column: 'qa', basis: 'tested', voided: false });
    expect(row.submission?.column).toBe('dev');
  });

  it.each([true, false])('qaSubmission follows an enabled QA column: %s', async (qa) => {
    const ctx = await started({ qa });
    await ctx.store.db
      .insertInto('submission')
      .values({
        task_id: (await ctx.task()).id,
        column: 'qa',
        epoch: 0,
        commit_sha: A,
        author: COORD,
        submitted_at: ctx.at(),
        note: null,
        basis: 'skipped',
        basis_reason: 'Docs only',
      })
      .execute();
    expect((await ctx.status()).qaSubmission).toEqual(
      qa ? expect.objectContaining({ column: 'qa', basis: 'skipped', reason: 'Docs only' }) : null,
    );
  });

  it.each([A, B])(
    'permanently invalidates QA for its PR before completing upstream on %s',
    async (head) => {
      const ctx = await inQa();
      await ctx.submit(COORD, 'T4');
      await ctx.store.db
        .insertInto('submission')
        .values({
          task_id: (await ctx.task()).id,
          column: 'qa',
          epoch: 0,
          commit_sha: C,
          author: COORD,
          submitted_at: ctx.at(),
          note: null,
          pr_repo: 'o/r',
          pr_number: 8,
        })
        .execute();
      await ctx.pr({ headSha: B });
      const qa = () =>
        ctx.store.db
          .selectFrom('submission')
          .select(['pr_number', 'voided_at'])
          .where('column', '=', 'qa')
          .orderBy('id')
          .execute();
      expect(await qa()).toEqual([
        { pr_number: 7, voided_at: ctx.at() },
        { pr_number: 8, voided_at: null },
      ]);
      const invalidated = await qa();
      await ctx.pr({ headSha: head });
      expect(await qa()).toEqual(invalidated);
      for (const actor of [WORKER, REV, COORD]) {
        const turn = await ctx.openTurn();
        await ctx.ack(actor, turn?.id ?? '');
        await ctx.submit(actor, turn?.id ?? '');
      }
      expect(await ctx.openTurn()).toMatchObject({ column: 'qa', head_sha: head });
    },
  );

  it.each(['submit', 'return', 'head', 'correct'] as const)(
    'holds taken QA on same-head upstream failure, then closes on %s',
    async (departure) => {
      const ctx = await inQa();
      await ctx.pr({
        requiredChecks: [{ name: 'ci', state: 'failure', completedAt: null }],
        draft: true,
        mergeable: 'conflicting',
      });
      await ctx.tick();
      expect(await ctx.openTurn()).toMatchObject({ id: 'T4', column: 'qa' });
      if (departure === 'submit') await ctx.submit(COORD, 'T4');
      else if (departure === 'return') await ctx.ret(COORD, 'T4');
      else if (departure === 'head') await ctx.pr({ headSha: B });
      else await ctx.move('dev');
      expect((await ctx.turns()).find((turn) => turn.id === 4)?.closed_at).not.toBeNull();
      await expect(ctx.submit(COORD, 'T4')).rejects.toMatchObject({ code: 'turn_closed' });
    },
  );

  it.each(
    (['return', 'correct'] as const).flatMap((movement) =>
      (['current', 'confirmed', 'mismatch', 'restart'] as const).map((receipt) => ({
        movement,
        receipt,
      })),
    ),
  )(
    'retained worker QA requires the Dev visit submit after $movement ($receipt)',
    async ({ movement, receipt }) => {
      const ctx = await inQa();
      await ctx.submit(COORD, 'T4');
      // Represent an earlier worker QA visit, then return with its evidence still valid.
      await ctx.store.db
        .updateTable('submission')
        .set({ author: WORKER })
        .where('column', '=', 'qa')
        .execute();
      ctx.restart({ qa: true, qaOrchestrator: 'none' });
      await ctx.github();
      await ctx.spur();
      if (movement === 'return') {
        await ctx.ack(COORD, 'T5');
        await ctx.ret(COORD, 'T5');
      } else await ctx.move('dev');
      await ctx.tick();
      const rows = await ctx.store.db
        .selectFrom('submission')
        .select(['column', 'voided_at'])
        .orderBy('id')
        .execute();
      expect(rows.find((row) => row.column === 'dev')?.voided_at).not.toBeNull();
      expect(rows.find((row) => row.column === 'qa')?.voided_at).toBeNull();
      expect((await ctx.task()).column).toBe('dev');
      let dev = await ctx.openTurn();
      expect(dev).toMatchObject({ column: 'dev', reason: 'dev: no_submit_on_head' });
      await ctx.tick();
      expect(await ctx.openTurn()).toEqual(dev);
      await ctx.ack(WORKER, dev?.id ?? '');
      if (receipt === 'current') await ctx.submit(WORKER, dev?.id ?? '', A);
      else {
        ctx.pollAnswers(err({ kind: 'timeout', message: 'GitHub timed out' }));
        await expect(ctx.submit(WORKER, dev?.id ?? '', B)).resolves.toMatchObject({
          status: 'pending',
        });
        expect((await ctx.task()).column).toBe('dev');
        expect(await ctx.openTurn()).toBeNull();
        if (receipt === 'restart') ctx.restart({ qa: true, qaOrchestrator: 'none' });
        if (receipt === 'mismatch') {
          await ctx.github();
          dev = await ctx.openTurn();
          expect(dev).toMatchObject({ column: 'dev' });
          expect(dev?.reason).toContain('head moved to aaaaaaa');
          expect(
            await ctx.store.db
              .selectFrom('submission')
              .select('voided_at')
              .where('column', '=', 'qa')
              .executeTakeFirstOrThrow(),
          ).toEqual({ voided_at: null });
          ctx.pollAnswers(ok({ status: 'ok', facts: prFacts(), observedAt: ctx.at() }));
          await ctx.ack(WORKER, dev?.id ?? '');
          await ctx.submit(WORKER, dev?.id ?? '', A);
        } else {
          await ctx.pr({ headSha: B });
          await ctx.spur();
          for (const actor of [REV, COORD]) {
            const upstream = await ctx.openTurn();
            await ctx.ack(actor, upstream?.id ?? '');
            await ctx.submit(actor, upstream?.id ?? '', B);
          }
          // The new head voided the QA evidence, and the Dev submit no longer passes an unbound QA.
          const qa = await ctx.openTurn();
          expect(qa).toMatchObject({ column: 'qa', role: 'operator' });
          await ctx.ack('operator', qa?.id ?? '');
          await ctx.submit('operator', qa?.id ?? '', B);
        }
      }
      expect((await ctx.task()).column).toBe('ready-to-merge');
      expect((await ctx.turns()).filter((turn) => turn.column === 'dev')).toHaveLength(
        receipt === 'mismatch' ? 3 : 2,
      );
      expect((await ctx.turns()).filter((turn) => turn.column === 'qa')).toHaveLength(
        receipt === 'confirmed' || receipt === 'restart' ? 2 : 1,
      );
    },
  );
});

describe('unbound columns right of Dev', () => {
  it.each(['review', 'product-review', 'qa', 'ready-to-merge'] as const)(
    'opens an unbound %s turn to the operator despite a live worker',
    async (column) => {
      const ctx = await inDev({ unbound: column });
      await ctx.submit(WORKER, 'T1', A);
      expect((await ctx.task()).column).toBe(column);
      const turn = await ctx.openTurn();
      expect(turn).toMatchObject({ id: 'T2', column, role: 'operator' });
      expect(
        await ctx.store.db
          .selectFrom('operator_item')
          .select('item_key')
          .where('item_key', '=', 'turn:2')
          .execute(),
      ).toEqual([{ item_key: 'turn:2' }]);
      expect(
        await ctx.store.db
          .selectFrom('notification')
          .select('kind')
          .where('turn_id', '=', 2)
          .execute(),
      ).toEqual([]);
    },
  );

  it.each(['unbound', 'operator'] as const)(
    'opens no turn after the operator submits an %s Ready to Merge while only the merge is missing',
    async (binding) => {
      const ctx = await inDev(binding === 'unbound' ? { unbound: 'ready-to-merge' } : {});
      await ctx.submit(WORKER, 'T1', A);
      if (binding === 'operator') {
        // The default board: Review and Product Review have orchestrators, Ready to Merge the operator.
        for (const [actor, id] of [
          [REV, 'T2'],
          [COORD, 'T3'],
        ] as const) {
          await ctx.ack(actor, id);
          await ctx.submit(actor, id, A);
        }
      }
      const turn = await ctx.openTurn();
      expect(turn).toMatchObject({ column: 'ready-to-merge', role: 'operator' });
      await ctx.ack('operator', turn?.id ?? '');
      await ctx.submit('operator', turn?.id ?? '', A);
      await ctx.tick();
      expect(await ctx.openTurn()).toBeNull();
      expect((await ctx.task()).column).toBe('ready-to-merge');
    },
  );

  it('reopens the operator Ready to Merge turn when its pending submit fails confirmation', async () => {
    const ctx = await inDev();
    await ctx.submit(WORKER, 'T1', A);
    for (const [actor, id] of [
      [REV, 'T2'],
      [COORD, 'T3'],
    ] as const) {
      await ctx.ack(actor, id);
      await ctx.submit(actor, id, A);
    }
    const turn = await ctx.openTurn();
    expect(turn).toMatchObject({ column: 'ready-to-merge', role: 'operator' });
    await ctx.ack('operator', turn?.id ?? '');
    ctx.pollAnswers(err({ kind: 'timeout', message: 'GitHub timed out' }));
    await expect(ctx.submit('operator', turn?.id ?? '', B)).resolves.toMatchObject({
      status: 'pending',
    });
    expect(await ctx.openTurn()).toBeNull();
    // The next complete poll still sees head A: the submit of B fails and its turn reopens.
    await ctx.github();
    const retry = await ctx.openTurn();
    expect(retry).toMatchObject({ column: 'ready-to-merge', role: 'operator' });
    expect(retry?.reason).toContain('head moved to aaaaaaa');
    expect(
      await ctx.store.db
        .selectFrom('submission')
        .select('voided_at')
        .where('column', '=', 'ready-to-merge')
        .executeTakeFirstOrThrow(),
    ).not.toEqual({ voided_at: null });
    expect((await ctx.task()).column).toBe('ready-to-merge');
  });
});

describe('orchestrator role transitions', () => {
  it.each(
    (['observation', 'manual'] as const).flatMap((mode) =>
      (['taken', 'unread', 'unrung'] as const).flatMap((state) =>
        [false, true].map((alreadyDemoted) => ({ mode, state, alreadyDemoted })),
      ),
    ),
  )(
    'releases a $state worker turn through $mode (already demoted: $alreadyDemoted) and lets its replacement progress',
    async ({ mode, state, alreadyDemoted }) => {
      const ctx =
        state === 'taken'
          ? await inDev({ workerRole: 'worker' })
          : await started({ workerRole: 'worker' });
      if (state !== 'taken') await ctx.pr();
      if (state === 'unread') {
        await ctx.session({ ...sessionFacts('worker-1', 'worker'), health: 'waiting' });
        await ctx.ring();
        expect(
          await ctx.store.db
            .selectFrom('notification')
            .select('recipient_session')
            .where('turn_id', '=', 1)
            .executeTakeFirst(),
        ).toEqual({ recipient_session: 'worker-1' });
      }
      await ctx.linkSession('worker-1');
      const before = await ctx.store.db
        .selectFrom('link')
        .selectAll()
        .where('session_id', '=', 'worker-1')
        .executeTakeFirstOrThrow();
      const handed = [
        {
          repo: 'o/r',
          number: 7,
          kind: 'comment',
          id: 'C-demotion',
          postedAt: new Date(BASE).toISOString(),
        },
      ];
      await scanTransaction(ctx.store, boardConfig({ workerRole: 'worker' }), async (trx) => {
        const turn = await trx
          .updateTable('turn')
          .set({ handed: JSON.stringify(handed) })
          .where('id', '=', 1)
          .returningAll()
          .executeTakeFirstOrThrow();
        if (state === 'taken')
          await registerTurnReminder(trx, turn, 'worker-1', new Date(ctx.at()));
      });
      if (alreadyDemoted)
        await ctx.store.transaction((trx) =>
          trx.updateTable('link').set({ role: 'other' }).where('id', '=', before.id).execute(),
        );
      ctx.restart({ workerRole: 'orchestrator' });
      if (mode === 'observation') await ctx.spur();
      else await ctx.linkSession('worker-1');

      if (state !== 'taken')
        await expect(ctx.ack(WORKER, 'T1')).rejects.toMatchObject({ code: 'not_found' });
      expect(
        await ctx.store.db
          .selectFrom('turn')
          .select(['acked_by', 'closed_reason'])
          .where('id', '=', 1)
          .executeTakeFirst(),
      ).toEqual({ acked_by: state === 'taken' ? WORKER : null, closed_reason: 'rerouted' });
      expect(
        await ctx.store.db
          .selectFrom('link')
          .selectAll()
          .where('id', '=', before.id)
          .executeTakeFirst(),
      ).toEqual({ ...before, role: 'other' });
      const notices = await ctx.store.db
        .selectFrom('notification')
        .select(['kind', 'acked_at'])
        .where('turn_id', '=', 1)
        .execute();
      expect(notices.map((notice) => notice.kind).sort()).toEqual(
        state === 'taken' ? ['turn', 'turn_reminder'] : ['turn'],
      );
      expect(notices.every((notice) => notice.acked_at !== null)).toBe(true);
      expect(await ctx.openTurn()).toMatchObject({
        role: 'operator',
        handed: JSON.stringify(handed),
      });
      if (state === 'taken')
        await expect(ctx.ack(WORKER, (await ctx.openTurn())?.id ?? '')).rejects.toMatchObject({
          code: 'not_found',
        });
      const oldNotice = await ctx.store.db
        .selectFrom('notification')
        .select('id')
        .where('turn_id', '=', 1)
        .where('kind', '=', 'turn')
        .executeTakeFirstOrThrow();
      expect(
        await ringStillCurrent(
          ctx.store.db,
          oldNotice.id,
          'worker-1',
          boardConfig({ workerRole: 'orchestrator' }),
        ),
      ).toBe('dead');
      const stableTurns = await ctx.store.db.selectFrom('turn').selectAll().execute();
      const stableNotices = await ctx.store.db.selectFrom('notification').selectAll().execute();
      if (mode === 'observation') await ctx.spur();
      else await ctx.linkSession('worker-1');
      expect(await ctx.store.db.selectFrom('turn').selectAll().execute()).toEqual(stableTurns);
      expect(await ctx.store.db.selectFrom('notification').selectAll().execute()).toEqual(
        stableNotices,
      );

      await ctx.ticket();
      await ctx.github();
      await ctx.spur();
      await ctx.session({
        ...sessionFacts('replacement-1', 'replacement'),
        links: { 'board-worker': 'https://github.com/o/r/issues/9' },
      });
      await ctx.tick();
      await ctx.ring();
      const replacement = await ctx.openTurn();
      expect(replacement).toMatchObject({
        column: 'dev',
        role: 'worker',
        handed: JSON.stringify(handed),
      });
      const turnId = replacement?.id ?? '';
      await expect(ctx.submit(WORKER, turnId)).rejects.toMatchObject({ code: 'forbidden' });
      const actor: ActorId = 'agent:replacement/replacement-1';
      await ctx.ack(actor, turnId);
      expect(
        await ctx.store.db
          .selectFrom('turn')
          .select('acked_by')
          .where('closed_at', 'is', null)
          .executeTakeFirst(),
      ).toEqual({ acked_by: actor });
      await ctx.submit(actor, turnId);
      expect((await ctx.status()).column).toBe('review');
    },
  );
});

const turnOf = (column: string, role: string, reason: string): unknown =>
  expect.objectContaining({ column, role, reason });

describe('flow tables', () => {
  it('the happy path', async () => {
    const ctx = board();
    await ctx.ticket();
    await ctx.github();
    await ctx.spur('none');
    // To Do with no open PR and no live worker: no turn and no event.
    expect((await ctx.task()).column).toBe('todo');
    expect(await ctx.turns()).toEqual([]);
    expect(await ctx.moves()).toEqual([]);

    await ctx.spur('live');
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: no_pr'));
    await ctx.ack(WORKER, 'T1');

    await ctx.pr();
    expect(await ctx.openTurn()).toMatchObject({ id: 'T1' });

    await expect(ctx.submit(WORKER, 'T1', A)).resolves.toMatchObject({
      task: { column: 'review' },
      turn: 'T1',
    });
    expect(await ctx.openTurn()).toEqual(
      turnOf('review', 'orchestrator:review', 'review: no_review_on_head'),
    );
    await ctx.ack(REV, 'T2');
    await expect(ctx.submit(REV, 'T2', A)).resolves.toMatchObject({
      task: { column: 'product-review' },
    });
    expect(await ctx.openTurn()).toEqual(
      turnOf('product-review', 'orchestrator:product-review', 'product-review: no_review_on_head'),
    );
    await ctx.ack(COORD, 'T3');
    await ctx.submit(COORD, 'T3', A);
    expect((await ctx.task()).column).toBe('ready-to-merge');
    expect(await ctx.openTurn()).toEqual(
      turnOf('ready-to-merge', 'operator', 'ready-to-merge: not_merged'),
    );
    expect(
      await ctx.store.db.selectFrom('operator_item').select(['kind', 'cleared_at']).execute(),
    ).toEqual([{ kind: 'turn', cleared_at: null }]);

    // Merged after the ticket's last change, so the open ticket is only not moved yet.
    await ctx.pr({
      state: 'merged',
      mergedAt: new Date(Date.parse(ctx.at()) + 60_000).toISOString(),
    });
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
    expect(await ctx.openTurn()).toEqual(turnOf('done', 'worker', 'done: wrap up'));
    expect(
      await ctx.store.db.selectFrom('operator_item').select(['kind', 'cleared_at']).execute(),
    ).toEqual([{ kind: 'turn', cleared_at: expect.any(String) as unknown }]);
    expect((await ctx.moves()).map(({ from, to, reason }) => [from, to, reason])).toEqual([
      ['todo', 'dev', 'gate_passed'],
      ['dev', 'review', 'gate_passed'],
      ['review', 'product-review', 'gate_passed'],
      ['product-review', 'ready-to-merge', 'gate_passed'],
      ['ready-to-merge', 'done', 'merged'],
    ]);
  });

  it('a gate-passing move puts the task last in its new column', async () => {
    const ctx = board();
    await ctx.ticket();
    await ctx.github();
    await ctx.spur('none');
    await seedTask(ctx, 'o/r#50', 'dev');
    await ctx.spur('live');
    expect((await ctx.moves()).at(-1)).toMatchObject({ from: 'todo', to: 'dev' });
    expect(await livePositions(ctx)).toEqual({ 'o/r#50': ['dev', 1], [KEY]: ['dev', 2] });
  });

  it('the review cycle', async () => {
    const ctx = await inReview();
    await ctx.ack(REV, 'T2');
    await expect(ctx.ret(REV, 'T2')).resolves.toMatchObject({ task: { column: 'dev' } });
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: no_submit_on_head'));
    await ctx.ack(WORKER, 'T3');
    await ctx.pr({ headSha: B });
    await expect(ctx.submit(WORKER, 'T3', B)).resolves.toMatchObject({
      task: { column: 'review' },
    });
    expect(await ctx.openTurn()).toEqual(
      turnOf('review', 'orchestrator:review', 'review: no_review_on_head'),
    );
    await ctx.ack(REV, 'T4');
    await ctx.submit(REV, 'T4', B);
    expect((await ctx.task()).column).toBe('product-review');
  });

  it('red CI after an early submit', async () => {
    const ctx = await inDev();
    await ctx.pr({ requiredChecks: [{ name: 'ci', state: 'pending', completedAt: null }] });
    await ctx.submit(WORKER, 'T1', A);
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toBeNull();

    await ctx.pr({
      requiredChecks: [{ name: 'ci', state: 'failure', completedAt: '2026-11-04T08:00:00.000Z' }],
    });
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: checks_red'));
  });

  it('red CI after an early submit opens the worker turn under a hold, whose close ends it', async () => {
    const ctx = await inDev();
    await ctx.pr({ requiredChecks: [{ name: 'ci', state: 'pending', completedAt: null }] });
    await ctx.submit(WORKER, 'T1', A);
    const { block } = await ctx.hold(WORKER, 'waiting for the reporter to answer in the ticket');
    expect(block).toMatchObject({ state: 'open', addressee: 'worker' });
    const hold = async () => (await ctx.get()).blocks.find(({ id }) => id === block.id);

    await ctx.pr({
      requiredChecks: [{ name: 'ci', state: 'failure', completedAt: '2026-11-04T08:00:00.000Z' }],
    });
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: checks_red'));
    expect((await hold())?.state).toBe('open');

    await ctx.ack(WORKER, 'T2');
    await ctx.submit(WORKER, 'T2', A);
    expect(await hold()).toMatchObject({
      state: 'unblocked',
      outcome: 'reason',
      outcomeReason: 'turn T2 closed: submitted',
      unblockedBy: 'system',
    });
  });

  it('an optional check that turns red after an early submit opens one checks_red turn across repeated red reads', async () => {
    const ctx = await inDev();
    // No required checks: the optional check alone counts; the adapter folds it to pending while a
    // newer run waits.
    await ctx.pr({
      requiredChecks: [],
      checks: [{ name: 'ci', state: 'pending', completedAt: null }],
    });
    await ctx.submit(WORKER, 'T1', A);
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toBeNull();

    const red = (completedAt: string) => ({
      requiredChecks: [],
      checks: [{ name: 'ci', state: 'failure' as const, completedAt }],
    });
    await ctx.pr(red(at(1)));
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: checks_red'));
    await ctx.pr(red(at(1)));
    await ctx.pr(red(at(1)));
    await ctx.pr(red(at(2)));
    await ctx.pr({ ...red(at(2)), updatedAt: at(3) });

    const redTurns = (await ctx.turns()).filter(
      (turn) => turn.column === 'dev' && turn.reason.includes('checks_red'),
    );
    expect(redTurns).toEqual([expect.objectContaining({ closed_at: null })]);
    expect((await ctx.turns()).map(({ closed_reason }) => closed_reason)).toEqual([
      'submitted',
      null,
    ]);
    expect((await ctx.task()).column).toBe('dev');
  });

  it('red CI in a repo with ignoreChecks passes Dev and shows the note in why', async () => {
    const ctx = await inDev({ ignoreChecks: true });
    await ctx.pr({ requiredChecks: [{ name: 'ci', state: 'failure', completedAt: null }] });
    await ctx.submit(WORKER, 'T1', A);
    expect((await ctx.task()).column).toBe('review');
    const why = await ctx.why();
    expect(why.checksWaivedBy).toBeNull();
    expect(why.gates.find((gate) => gate.column === 'dev')?.conditions).toContainEqual({
      condition: 'checks_green',
      state: 'met',
      reason: null,
      note: CHECKS_IGNORED_NOTE,
    });
  });

  it('a required check folded to pending by a newer run reads pending in History and opens no checks_red turn', async () => {
    const ctx = await inDev();
    const slack = 'Slack notification';
    await ctx.pr({ requiredChecks: [{ name: slack, state: 'pending', completedAt: null }] });
    const checkRows = (await ctx.history()).events
      .filter((event) => event.kind === 'checks_changed')
      .map(({ summary }) => summary);
    expect(checkRows.at(-1)).toBe('Checks on o/r#7: 0/1 green, 1 pending');
    expect(checkRows.filter((summary) => summary.includes('failed'))).toEqual([]);
    await ctx.submit(WORKER, 'T1', A);
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toBeNull();

    await ctx.pr({ requiredChecks: [{ name: slack, state: 'success', completedAt: at(5) }] });
    expect((await ctx.task()).column).toBe('review');
  });

  it("a conflict in Review waits for the conductor's submit", async () => {
    const ctx = await inReview();
    await ctx.ack(REV, 'T2');
    await ctx.pr({ mergeable: 'conflicting' });
    expect((await ctx.task()).column).toBe('review');
    expect(await ctx.openTurn()).toMatchObject({ id: 'T2' });

    await ctx.submit(REV, 'T2', A);
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.moves()).at(-1)).toEqual({
      from: 'review',
      to: 'dev',
      reason: 'gate_broken',
      gate: ['conflict'],
    });
    expect(await ctx.openTurn()).toEqual(
      turnOf('dev', 'worker', 'dev: conflict, no_submit_on_head'),
    );
  });

  it('a conflict in Ready to Merge with the operator as executor goes to Dev at once', async () => {
    const ctx = await inReview();
    await ctx.ack(REV, 'T2');
    await ctx.submit(REV, 'T2', A);
    await ctx.ack(COORD, 'T3');
    await ctx.submit(COORD, 'T3', A);
    expect(await ctx.openTurn()).toEqual(
      turnOf('ready-to-merge', 'operator', 'ready-to-merge: not_merged'),
    );

    await ctx.pr({ mergeable: 'conflicting' });
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.moves()).at(-1)).toEqual({
      from: 'ready-to-merge',
      to: 'dev',
      reason: 'gate_broken',
      gate: ['conflict'],
    });
    expect(await ctx.openTurn()).toEqual(
      turnOf('dev', 'worker', 'dev: conflict, no_submit_on_head'),
    );
    expect(
      await ctx.store.db.selectFrom('operator_item').select(['kind', 'cleared_at']).execute(),
    ).toEqual([{ kind: 'turn', cleared_at: expect.any(String) as unknown }]);
  });

  it('a re-entry with a review mark on head passes Review without a turn', async () => {
    const ctx = await inReview();
    await ctx.ack(REV, 'T2');
    await ctx.submit(REV, 'T2', A);
    await ctx.ack(COORD, 'T3');
    await ctx.ret(COORD, 'T3');
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: no_submit_on_head'));
    await ctx.ack(WORKER, 'T4');

    await expect(ctx.submit(WORKER, 'T4', A)).resolves.toMatchObject({
      task: { column: 'product-review' },
    });
    expect((await ctx.moves()).slice(-2).map(({ from, to }) => [from, to])).toEqual([
      ['dev', 'review'],
      ['review', 'product-review'],
    ]);
    expect((await ctx.turns()).map((turn) => turn.column)).toEqual([
      'dev',
      'review',
      'product-review',
      'dev',
      'product-review',
    ]);
  });

  it('a merge from Dev while a worker turn is open', async () => {
    const ctx = await inDev();
    await ctx.pr({ state: 'merged' });
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
    const turns = await ctx.turns();
    expect(turns[0]).toMatchObject({ id: 1, column: 'dev', closed_reason: 'moved' });
    expect(await ctx.openTurn()).toEqual(turnOf('done', 'worker', 'done: wrap up'));
  });

  it('a return to Dev with no live worker gives an operator turn item', async () => {
    const ctx = await inReview();
    await ctx.spur('ended');
    await ctx.ack(REV, 'T2');
    await ctx.ret(REV, 'T2');
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'operator', 'dev: no_submit_on_head'));
    expect(
      await ctx.store.db
        .selectFrom('operator_item')
        .select(['kind', 'item_key'])
        .where('kind', '=', 'turn')
        .execute(),
    ).toEqual([{ kind: 'turn', item_key: 'turn:3' }]);
  });

  it('a reopened ticket goes to To Do and stays until a new PR opens above the floor', async () => {
    const ctx = await inDev();
    await seedTask(ctx, 'o/r#50', 'todo');
    await ctx.pr({ state: 'merged' });
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
    await ctx.ticket('open');
    const task = await ctx.task();
    expect(task).toMatchObject({ column: 'todo' });
    // The reopen is a new visit: after the task already waiting in To Do.
    expect(await livePositions(ctx)).toEqual({ 'o/r#50': ['todo', 1], [KEY]: ['todo', 2] });
    expect(
      await ctx.store.db
        .selectFrom('link')
        .select('number')
        .where('reopen_hidden_at', 'is not', null)
        .execute(),
    ).toEqual([{ number: 7 }]);
    expect((await ctx.moves()).at(-1)).toEqual({
      from: 'done',
      to: 'todo',
      reason: 'ticket_reopened',
    });
    expect(await ctx.openTurn()).toBeNull();

    // The worker is still live; a re-evaluation by a GitHub recovery pass keeps the task.
    await ctx.blind(GITHUB, true);
    await ctx.blind(GITHUB, false);
    await ctx.tick();
    expect((await ctx.task()).column).toBe('todo');
    expect(await ctx.openTurn()).toBeNull();

    await ctx.pr({ number: 8, url: 'https://github.com/o/r/pull/8', headSha: C, state: 'open' });
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toEqual(
      expect.objectContaining({ column: 'dev', role: 'worker', head_sha: C }),
    );
  });

  it('a reopen seen before the merge is observed still sends the task to To Do', async () => {
    const ctx = await inDev();
    // GitHub merged #7 before the ticket closed and reopened; the board sees the merge last.
    const merged = ctx.at();
    await ctx.ticket('closed');
    await ctx.ticket('open');
    expect((await ctx.task()).column).toBe('dev');
    await ctx.pr({ state: 'merged', updatedAt: merged });
    expect(await ctx.task()).toMatchObject({ column: 'todo' });
    expect((await ctx.moves()).at(-1)).toEqual({
      from: 'dev',
      to: 'todo',
      reason: 'ticket_reopened',
    });
    expect(await ctx.openTurn()).toBeNull();
  });

  it('a PR first seen merged after a reopen it predates sends the task to To Do', async () => {
    const ctx = await started();
    const turn = await ctx.openTurn();
    await ctx.ack(WORKER, turn?.id ?? '');
    // GitHub merged #7, then the ticket closed and reopened, all before a poll saw #7.
    const merged = ctx.at();
    await ctx.ticket('closed');
    await ctx.ticket('open');
    await ctx.pr({ state: 'merged', mergedAt: merged });
    expect(await ctx.task()).toMatchObject({ column: 'todo' });
    expect(
      await ctx.store.db
        .selectFrom('link')
        .select('number')
        .where('reopen_hidden_at', 'is not', null)
        .execute(),
    ).toEqual([{ number: 7 }]);
    expect((await ctx.moves()).at(-1)).toEqual({
      from: 'dev',
      to: 'todo',
      reason: 'ticket_reopened',
    });
  });

  it('a PR first seen merged after the reopen it follows counts', async () => {
    const ctx = await started();
    const turn = await ctx.openTurn();
    await ctx.ack(WORKER, turn?.id ?? '');
    await ctx.ticket('closed');
    await ctx.ticket('open');
    await ctx.pr({
      state: 'merged',
      mergedAt: new Date(Date.parse(ctx.at()) + 30_000).toISOString(),
    });
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
  });

  it('a merge after the reopen still counts', async () => {
    const ctx = await inDev();
    await ctx.ticket('closed');
    await ctx.ticket('open');
    // Merged 30 s after the reopen was observed.
    await ctx.pr({
      state: 'merged',
      updatedAt: new Date(Date.parse(ctx.at()) + 30_000).toISOString(),
    });
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
  });

  it('a merge made before the reopen is hidden though the PR changed after it', async () => {
    const ctx = await inDev();
    // GitHub merged #7 before the ticket closed and reopened; its title is edited after the reopen.
    const merged = ctx.at();
    await ctx.ticket('closed');
    await ctx.ticket('open');
    const edited = new Date(Date.parse(ctx.at()) + 30_000).toISOString();
    await ctx.pr({ state: 'merged', mergedAt: merged, updatedAt: edited, title: 'Renamed' });
    expect(await ctx.task()).toMatchObject({ column: 'todo' });
    expect((await ctx.moves()).at(-1)).toEqual({
      from: 'dev',
      to: 'todo',
      reason: 'ticket_reopened',
    });
  });

  it('a late pre-reopen merge hides only its own PR, not a follow-up merged after the reopen', async () => {
    const ctx = await inDev();
    // GitHub merged #7 before the ticket closed and reopened; the board sees that merge last.
    const merged = ctx.at();
    await ctx.ticket('closed');
    await ctx.ticket('open');
    const after = new Date(Date.parse(ctx.at()) + 30_000).toISOString();
    // Follow-up #8 is first seen merged after the reopen, so it links active and counts.
    await ctx.pr({
      number: 8,
      url: 'https://github.com/o/r/pull/8',
      headSha: C,
      state: 'merged',
      updatedAt: after,
    });
    await ctx.pr({ number: 7, state: 'merged', updatedAt: merged });
    expect(
      await ctx.store.db
        .selectFrom('link')
        .select('number')
        .where('reopen_hidden_at', 'is not', null)
        .execute(),
    ).toEqual([{ number: 7 }]);
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
  });
});

/** The reviewers marked head A, so the task sits in the column after Product Review. */
async function pastProductReview(options: Options = {}): Promise<Board> {
  const ctx = await inReview(options);
  await ctx.ack(REV, 'T2');
  await ctx.submit(REV, 'T2', A);
  await ctx.ack(COORD, 'T3');
  await ctx.submit(COORD, 'T3', A);
  return ctx;
}

const at = (minute: number) => new Date(BASE + minute * 60_000).toISOString();

/** The task's project as configured with `options`. */
const project = (options: Options = {}) => {
  const [entry] = boardConfig(options).projects;
  if (entry === undefined) throw new Error('no project');
  return entry;
};

describe('the Todo group', () => {
  it.each(
    (['todo', 'triage', 'ready-for-dev'] as const).flatMap((column) =>
      (['on', 'shadow'] as const).flatMap((mode) =>
        [false, true].map((frozenClock) => ({ column, mode, frozenClock })),
      ),
    ),
  )(
    'preserves $column after a processed reopen in $mode (frozen=$frozenClock)',
    async ({ column, mode, frozenClock }) => {
      const ctx = await started({ columns: 'todo-group', mode, frozenClock });
      const position = async () => {
        const task = await ctx.task();
        return mode === 'shadow' ? task.shadow_column : task.column;
      };
      await ctx.pr();
      await ctx.pr({ state: 'merged' });
      await ctx.ticket('closed');
      expect(await position()).toBe('done');
      await ctx.ticket('open');
      expect(await position()).toBe('todo');
      await ctx.spur('ended');
      await ctx.manual(column, 'after-reopen');
      const hidden = () =>
        ctx.store.db
          .selectFrom('link')
          .select(['number', 'reopen_hidden_at'])
          .where('reopen_hidden_at', 'is not', null)
          .execute();
      const oldLinks = await hidden();
      expect(oldLinks.map((link) => link.number)).toEqual([7]);
      expect(oldLinks.every((link) => typeof link.reopen_hidden_at === 'string')).toBe(true);
      await ctx.tick();
      expect((await ctx.task()).column).toBe(column);
      expect(await position()).toBe(column);
      await ctx.pr({ state: 'merged' });
      await ctx.tick();
      expect(await position()).toBe(column);
      expect(await hidden()).toEqual(oldLinks);
      expect(await ctx.move(column)).toMatchObject({ column: 'todo' });
      await ctx.manual(column, 'after-correction');
      await ctx.ticket('closed');
      await ctx.ticket('open');
      expect(await position()).toBe('todo');
      await ctx.manual(column, 'after-new-reopen');
      await ctx.pr({ number: 8, url: 'https://github.com/o/r/pull/8', headSha: C, state: 'open' });
      await ctx.tick();
      expect(await position()).toBe('dev');
      await ctx.tick();
      expect(await position()).toBe('dev');
      expect((await hidden()).map((link) => link.number)).toEqual([7]);
    },
  );
  it.each(['on', 'shadow'] as const)(
    'keeps manual placement and replay across idle ticks in %s',
    async (mode) => {
      const ctx = await started({ columns: 'todo-group', mode }, 'none');
      const result = await ctx.manual('triage', 'manual-idle');
      await ctx.tick();
      await ctx.tick();
      expect((await ctx.task()).column).toBe('triage');
      const events = await ctx.store.db.selectFrom('event').selectAll().execute();
      expect(await ctx.manual('triage', 'manual-idle')).toEqual(result);
      expect(await ctx.store.db.selectFrom('event').selectAll().execute()).toEqual(events);
      expect(await ctx.turns()).toEqual([]);
      await ctx.pr();
      await ctx.tick();
      const task = await ctx.task();
      expect(mode === 'on' ? task.column : task.shadow_column).toBe('dev');
      expect(task.column).toBe(mode === 'on' ? 'dev' : 'triage');
    },
  );
  it.each([
    ['shadow', 'on'],
    ['on', 'shadow'],
  ] as const)('synchronizes %s to %s before manual placement', async (from, to) => {
    const ctx = await started({ columns: 'todo-group', mode: from }, 'none');
    await ctx.move('ready-for-dev');
    ctx.restart({ columns: 'todo-group', mode: to });
    expect(await ctx.manual('triage')).toMatchObject({ from: 'ready-for-dev', column: 'triage' });
    await ctx.tick();
    expect((await ctx.task()).column).toBe('triage');
    expect((await ctx.task()).shadow_column).toBe(to === 'shadow' ? 'triage' : null);
  });
  const corrected = (ctx: Board) =>
    ctx.store.db.selectFrom('event').select('id').where('kind', '=', 'task_corrected').execute();

  it('keeps a correction into Triage until work starts, then leaves for Dev in one move', async () => {
    const ctx = await started({ columns: 'todo-group' }, 'none');
    await ctx.move('triage');
    await ctx.tick();
    await ctx.tick();
    expect((await ctx.task()).column).toBe('triage');
    expect(await ctx.moves()).toEqual([]);
    expect(await ctx.turns()).toEqual([]);
    expect(await corrected(ctx)).toHaveLength(1);

    await ctx.spur('live');
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.moves()).toEqual([{ from: 'triage', to: 'dev', reason: 'gate_passed' }]);
  });

  it('moves Ready for Dev to Dev in one move on an open PR with no live worker', async () => {
    const ctx = await started({ columns: 'todo-group' }, 'none');
    await ctx.move('ready-for-dev');
    await ctx.tick();
    expect((await ctx.task()).column).toBe('ready-for-dev');
    expect(await ctx.moves()).toEqual([]);

    await ctx.pr();
    await ctx.tick();
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.moves()).toEqual([
      { from: 'ready-for-dev', to: 'dev', reason: 'gate_passed' },
    ]);
  });

  it('a reopen after Done returns to To Do, and a correction into Triage with the PR hidden settles there too', async () => {
    const ctx = await inDev({ columns: 'todo-group' });
    await ctx.pr({ state: 'merged' });
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
    await ctx.ticket('open');
    expect((await ctx.task()).column).toBe('todo');
    expect((await ctx.moves()).at(-1)).toEqual({
      from: 'done',
      to: 'todo',
      reason: 'ticket_reopened',
    });

    const result = await ctx.move('triage');
    expect(result.column).toBe('todo');
    expect((await ctx.task()).column).toBe('todo');
    expect((await ctx.moves()).at(-1)).toEqual({
      from: 'triage',
      to: 'todo',
      reason: 'ticket_reopened',
    });
  });

  it('settles a correction into Triage in Dev while a PR is open', async () => {
    const ctx = await inDev({ columns: 'todo-group' });
    const before = (await ctx.moves()).length;
    const result = await ctx.move('triage');
    expect(result.column).toBe('dev');
    expect((await ctx.moves()).slice(before)).toEqual([
      { from: 'triage', to: 'dev', reason: 'gate_passed' },
    ]);
  });

  it('journals one move from To Do to Dev on the live-style board, as before triage', async () => {
    const ctx = await started({ externalReview: true });
    expect(await ctx.moves()).toEqual([{ from: 'todo', to: 'dev', reason: 'gate_passed' }]);
    expect((await ctx.status()).column).toBe('dev');
  });

  it('journals one move from To Do to Dev on a project without columns, past Ready for Dev', async () => {
    const columns = boardConfig({ columns: 'omitted' }).projects[0]?.columns ?? [];
    expect(columns.find((column) => column.id === 'triage')?.enabled).toBe(false);
    expect(columns.find((column) => column.id === 'ready-for-dev')?.enabled).toBe(true);
    const ctx = await started({ columns: 'omitted' });
    expect(await ctx.moves()).toEqual([{ from: 'todo', to: 'dev', reason: 'gate_passed' }]);
    expect((await ctx.status()).column).toBe('dev');
  });
});

describe('unresolved review threads', () => {
  const URL = 'https://github.com/o/r/pull/7#discussion_r1';
  const thread = (patch: Partial<PrFacts['reviewThreads'][number]> = {}) => ({
    resolved: false,
    id: 'PRRT_1',
    url: URL,
    ...patch,
  });
  const RETURNED = {
    from: 'ready-to-merge',
    to: 'dev',
    reason: 'gate_broken',
    gate: ['unresolved_threads'],
  };
  const REASON = 'dev: unresolved_threads, no_submit_on_head';
  const listed = async (ctx: Board) => (await ctx.why()).turn?.threads;
  const counts = async (ctx: Board) =>
    returnCounts(ctx.store.db, (await ctx.task()).id, 'ready-to-merge', project());
  const reviewTurns = async (ctx: Board) =>
    (await ctx.turns()).filter((turn) => turn.column === 'review').length;

  it('returns from Ready to Merge and lists the thread', async () => {
    const ctx = await pastProductReview();
    expect((await ctx.task()).column).toBe('ready-to-merge');
    await ctx.pr({ reviewThreads: [thread()] });

    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.moves()).at(-1)).toEqual(RETURNED);
    expect((await ctx.openTurn())?.reason).toBe(REASON);
    const threads = [{ id: 'PRRT_1', url: URL, outdated: false }];
    expect(await listed(ctx)).toEqual(threads);
    const [turn] = (await ctx.inbox(WORKER)).turns;
    expect(turn).toMatchObject({ column: 'dev', reason: REASON, threads });
    expect(JSON.parse((await ctx.openTurn())?.handed ?? '[]')).toEqual([]);
  });

  it('resolve then submit on the same head reaches Ready to Merge without a Review turn', async () => {
    const ctx = await pastProductReview();
    await ctx.pr({ reviewThreads: [thread()] });
    const turn = await ctx.openTurn();
    await ctx.ack(WORKER, turn?.id ?? '');
    await ctx.pr({ reviewThreads: [thread({ resolved: true })] });
    expect(await listed(ctx)).toBeUndefined();
    const before = await reviewTurns(ctx);

    await expect(ctx.submit(WORKER, turn?.id ?? '', A)).resolves.toMatchObject({
      status: 'confirmed',
    });

    expect((await ctx.task()).column).toBe('ready-to-merge');
    expect((await ctx.moves()).slice(-3)).toEqual([
      { from: 'dev', to: 'review', reason: 'gate_passed' },
      { from: 'review', to: 'product-review', reason: 'gate_passed' },
      { from: 'product-review', to: 'ready-to-merge', reason: 'gate_passed' },
    ]);
    expect(await reviewTurns(ctx)).toBe(before);
    expect(await ctx.openTurn()).toEqual(
      turnOf('ready-to-merge', 'operator', 'ready-to-merge: not_merged'),
    );
  });

  it('a submit with an open thread bounces back counted', async () => {
    const ctx = await pastProductReview();
    await ctx.pr({ reviewThreads: [thread()] });
    expect(await counts(ctx)).toMatchObject({ cycle: 1, course: 1 });
    const turn = await ctx.openTurn();
    await ctx.ack(WORKER, turn?.id ?? '');
    await ctx.submit(WORKER, turn?.id ?? '', A);

    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.moves()).filter((move) => move.reason === 'gate_broken')).toEqual([
      RETURNED,
      RETURNED,
    ]);
    expect(await counts(ctx)).toMatchObject({ cycle: 2, course: 2 });
    expect((await ctx.openTurn())?.reason).toBe(REASON);
  });

  it('counts an outdated thread and lists it outdated', async () => {
    const ctx = await pastProductReview();
    await ctx.pr({ reviewThreads: [thread({ outdated: true })] });
    expect((await ctx.moves()).at(-1)).toEqual(RETURNED);
    expect(await listed(ctx)).toEqual([{ id: 'PRRT_1', url: URL, outdated: true }]);
  });

  it('a resolved thread never counts', async () => {
    const ctx = await pastProductReview();
    const moves = (await ctx.moves()).length;
    await ctx.pr({ reviewThreads: [thread({ resolved: true })] });
    expect((await ctx.task()).column).toBe('ready-to-merge');
    expect(await ctx.moves()).toHaveLength(moves);
  });

  it('lists only threads stored with an id and a link', async () => {
    const ctx = await pastProductReview();
    await ctx.pr({ reviewThreads: [{ resolved: false }, thread()] });
    expect((await ctx.moves()).at(-1)).toEqual(RETURNED);
    expect(await listed(ctx)).toEqual([{ id: 'PRRT_1', url: URL, outdated: false }]);
  });

  it.each([
    { login: 'agent-bot', type: 'user' as const },
    { login: 'review-bot', type: 'bot' as const },
  ])('a thread from a review by $login still returns', async (author) => {
    const ctx = await pastProductReview();
    await ctx.pr({
      reviewThreads: [thread()],
      feedback: [{ kind: 'review', state: 'commented', id: 'r-1', author, postedAt: at(1) }],
    });
    expect((await ctx.moves()).at(-1)).toEqual(RETURNED);
    expect((await ctx.openTurn())?.reason).toBe(REASON);
  });

  it('does not return when Ready to Merge does not require resolved threads', async () => {
    const ctx = await pastProductReview({ rtmThreads: false });
    const moves = (await ctx.moves()).length;
    await ctx.pr({ reviewThreads: [thread()] });
    expect((await ctx.task()).column).toBe('ready-to-merge');
    expect(await ctx.moves()).toHaveLength(moves);
  });

  it('lists no threads once the PR is closed', async () => {
    const ctx = await pastProductReview();
    await ctx.pr({ state: 'closed', reviewThreads: [thread()] });
    expect((await ctx.moves()).at(-1)).toEqual({ ...RETURNED, gate: ['pr_closed'] });
    expect(await ctx.openTurn()).toBeNull();
  });

  it('a hand-back turn on a closed PR lists no threads', async () => {
    const ctx = await inDev();
    ctx.pollAnswers(err({ kind: 'timeout' as const, message: 'GitHub timed out' }));
    await expect(ctx.submit(WORKER, 'T1', B)).resolves.toMatchObject({ status: 'pending' });
    await ctx.pr({ state: 'closed', reviewThreads: [thread()] });

    const turn = await ctx.openTurn();
    expect(turn?.reason).toBe('dev: pr_closed (submit of bbbbbbb: PR o/r#7 closed)');
    expect((await ctx.why()).turn).not.toHaveProperty('threads');
  });

  it('lists no threads after a merge with the ticket open', async () => {
    const ctx = await pastProductReview();
    await ctx.pr({
      state: 'merged',
      mergedAt: new Date(Date.parse(ctx.at()) + 60_000).toISOString(),
      reviewThreads: [thread()],
    });
    await ctx.ticket();
    expect((await ctx.task()).column).toBe('ready-to-merge');
    await ctx.ticket('open', true, ctx.at());
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.openTurn())?.reason).toBe('dev: no_pr (PR o/r#7 merged, ticket still open)');
    expect((await ctx.why()).turn).not.toHaveProperty('threads');
  });
});

describe.each(['on', 'shadow'] as const)('%s delayed change acceptance', (mode) => {
  const effective = (task: Awaited<ReturnType<Board['task']>>) =>
    mode === 'on' ? task.column : (task.shadow_column ?? task.column);

  it.each([
    'vanished',
    'ended',
    'session-change',
    'ticket-change',
    'changed-pr',
    'initial-pr',
    'initial-ticket',
    'initial-link',
  ] as const)(
    '%s invalidates proof accepted between poll start and change acceptance',
    async (kind) => {
      const initialTicket = kind === 'initial-ticket';
      const prSource = kind === 'changed-pr' || kind === 'initial-pr';
      const ctx = initialTicket
        ? board({ mode })
        : await started({ mode }, kind === 'vanished' || kind === 'ended' ? 'live' : 'none');
      if (initialTicket) await ctx.add();
      if (kind === 'changed-pr') await ctx.pr({ state: 'closed' });
      if (kind === 'session-change' || kind === 'initial-link')
        await ctx.session(sessionFacts('worker-1', 'worker', true, kind !== 'initial-link'));
      const pollStartedAt = ctx.at();
      if (!initialTicket) await ctx.ticket('closed');
      if (prSource || initialTicket) await ctx.spur('none');
      if (!prSource) await ctx.github();

      if (kind === 'vanished') await ctx.vanished(pollStartedAt);
      else if (kind === 'ended')
        await ctx.session(sessionFacts('worker-1', 'worker', true), pollStartedAt);
      else if (kind === 'session-change')
        await ctx.session(
          { ...sessionFacts('worker-1', 'worker', true), health: 'waiting' },
          pollStartedAt,
        );
      else if (kind === 'initial-link')
        await ctx.session(sessionFacts('worker-1', 'worker', true), pollStartedAt);
      else if (prSource)
        await ctx.pr({ state: 'closed', title: 'Accepted late' }, true, pollStartedAt);
      else await ctx.ticketChange({ title: 'Accepted late' }, pollStartedAt);
      expect(effective(await ctx.task())).not.toBe('done');

      if (prSource || initialTicket) await ctx.github();
      else if (kind === 'ticket-change') await ctx.spur('none');
      else await ctx.vanished();
      expect(effective(await ctx.task())).not.toBe('done');
      if (prSource || initialTicket) await ctx.spur('none');
      else await ctx.github();
      expect(effective(await ctx.task())).toBe('done');
      expect(
        (await ctx.events(mode === 'on' ? 'task_moved' : 'task_shadow_moved')).filter(
          ({ payload }) => payload['to'] === 'done',
        ),
      ).toHaveLength(1);
    },
  );

  it.each(['pr', 'worker'] as const)(
    'late disappearance cannot finish before new %s discovery',
    async (discovery) => {
      const ctx = await started({ mode });
      const pollStartedAt = ctx.at();
      await ctx.ticket('closed');
      await ctx.github();
      await ctx.vanished(pollStartedAt);
      await ctx.vanished();
      expect(effective(await ctx.task())).not.toBe('done');
      if (discovery === 'pr') await ctx.pr();
      else await ctx.spur('live');
      expect(
        (await ctx.events(mode === 'on' ? 'task_moved' : 'task_shadow_moved')).filter(
          ({ payload }) => payload['to'] === 'done',
        ),
      ).toEqual([]);
    },
  );

  it('already-accepted future-dated source proof cannot confirm a later accepted change', async () => {
    const ctx = await started({ mode });
    const pollStartedAt = ctx.at();
    await ctx.ticket('closed');
    const proof = new Date(Date.parse(ctx.at()) + 3_600_000).toISOString();
    await ctx.repo('o/r', true, proof);
    await ctx.vanished(pollStartedAt);
    await ctx.vanished();
    expect(effective(await ctx.task())).not.toBe('done');
    ctx.wait(Date.parse(proof) - Date.parse(ctx.at()) + 60_000);
    await ctx.github();
    expect(effective(await ctx.task())).not.toBe('done');
    await ctx.vanished();
    expect(effective(await ctx.task())).toBe('done');
  });

  it('the proof floor includes every configured repository', async () => {
    const ctx = await started({ mode, secondRepo: true });
    const pollStartedAt = ctx.at();
    await ctx.ticket('closed');
    const future = new Date(Date.parse(ctx.at()) + 3_600_000).toISOString();
    await ctx.repo('o/b', true, future);
    await ctx.vanished(pollStartedAt);
    await ctx.vanished();
    expect(effective(await ctx.task())).not.toBe('done');
    ctx.wait(Date.parse(future) - Date.parse(ctx.at()) + 60_000);
    await ctx.repo('o/r');
    await ctx.repo('o/b');
    expect(effective(await ctx.task())).not.toBe('done');
    await ctx.vanished();
    expect(effective(await ctx.task())).toBe('done');
  });

  it.each([
    ['spur', false],
    ['spur', true],
    ['repository', false],
    ['repository', true],
  ] as const)(
    'incomplete %s changed facts after quiet=%s invalidate the previously accepted own-source proof',
    async (source, quiet) => {
      const ctx = await started({ mode }, source === 'spur' ? 'live' : 'none');
      const pollStartedAt = ctx.at();
      await ctx.ticket('closed');
      const future = new Date(Date.parse(ctx.at()) + 3_600_000).toISOString();
      if (source === 'spur') {
        await ctx.spur('live', true, [], future);
        if (quiet) {
          const boundary = (await ctx.task()).last_change_at;
          await ctx.spur('live', false);
          expect((await ctx.task()).last_change_at).toBe(boundary);
        }
        await ctx.session(sessionFacts('worker-1', 'worker', true), pollStartedAt);
        await ctx.github();
      } else {
        await ctx.repo('o/r', true, future);
        if (quiet) {
          const boundary = (await ctx.task()).last_change_at;
          await ctx.repo('o/r', false);
          expect((await ctx.task()).last_change_at).toBe(boundary);
        }
        await ctx.pr({ state: 'closed' }, false, pollStartedAt);
        await ctx.spur('none');
      }
      expect(effective(await ctx.task())).not.toBe('done');
      ctx.wait(Date.parse(future) - Date.parse(ctx.at()) + 60_000);
      if (source === 'spur') await ctx.github();
      else await ctx.spur('none');
      expect(effective(await ctx.task())).not.toBe('done');
      if (source === 'spur') await ctx.spur('ended');
      else await ctx.github();
      expect(effective(await ctx.task())).toBe('done');
    },
  );

  it('an unrelated project future proof does not delay completion', async () => {
    const ctx = await started({ mode, unrelatedProject: true }, 'none');
    await ctx.unrelatedRepo(new Date(Date.parse(ctx.at()) + 3_600_000).toISOString());
    await ctx.ticket('closed');
    expect((await ctx.task()).last_change_at).toBe(ctx.at());
    await ctx.github();
    await ctx.spur('none');
    expect(effective(await ctx.task())).toBe('done');
  });

  it('idempotent command replay does not advance the acceptance barrier', async () => {
    const ctx = await started({ mode }, 'none');
    await ctx.add('fixed-add-key');
    const boundary = (await ctx.task()).last_change_at;
    const events = await ctx.events();
    await ctx.add('fixed-add-key');
    expect((await ctx.task()).last_change_at).toBe(boundary);
    expect(await ctx.events()).toEqual(events);
  });

  it('a moving acceptance clock leaves gateway scan replay strings stable', async () => {
    const ctx = await started({ mode, movingClock: true });
    if (mode === 'on') await ctx.ack(WORKER, (await ctx.openTurn())?.id ?? '');
    await ctx.spur('ended');
    await ctx.ticket('closed');
    await ctx.github();
    await ctx.spur('ended');
    expect(effective(await ctx.task())).toBe('done');
    const statusEvent = await ctx.store.db
      .selectFrom('event')
      .select('at')
      .where('kind', '=', 'ticket_status_changed')
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    expect(statusEvent.at).not.toBe((await ctx.task()).last_change_at);
    expect(await ctx.store.db.selectFrom('outbox').select('id').execute()).not.toEqual([]);
  });

  it('task changes reject a transaction missing its injected acceptance clock', async () => {
    const ctx = await started({ mode });
    const task = await ctx.task();
    await expect(
      scanTransaction(ctx.store, boardConfig({ mode }), (trx) =>
        markTaskChanged(trx, task.id, ctx.at()),
      ),
    ).rejects.toThrow('Task changes require a scan transaction with an acceptance clock');
    expect((await ctx.task()).last_change_at).toBe(task.last_change_at);
  });

  it('queued task changes use acceptance after acquiring the write transaction', async () => {
    const ctx = await started({ mode });
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const holding = ctx.store.transaction(async () => {
      entered.resolve(undefined);
      await release.promise;
    });
    await entered.promise;
    const queued = ctx.add();
    ctx.wait(60_000);
    const acquiredAt = ctx.at();
    release.resolve(undefined);
    await holding;
    await queued;
    expect(((await ctx.task()).last_change_at ?? '') >= acquiredAt).toBe(true);
  });
});

describe.each(['on', 'shadow'] as const)('%s temporal task boundary', (mode) => {
  const effective = (task: Awaited<ReturnType<Board['task']>>) =>
    mode === 'on' ? task.column : (task.shadow_column ?? task.column);

  it.each([
    'pr',
    'ticket',
    'filter',
    'session',
    'ended',
    'vanished',
    'unlink',
    'relink',
    'correct',
    'archive',
    'reactivate',
  ] as const)(
    '%s changes preserve a monotonic boundary for stale/equal/fresh callback times',
    async (writer) => {
      for (const offset of [-1, 0, 1]) {
        const ctx = await started({ mode });
        await ctx.pr({ state: 'closed' });
        if (writer === 'filter') await ctx.move('dev');
        else await ctx.ticket('closed');
        if (writer === 'relink') await ctx.unlinkPr();
        const before = (await ctx.task()).last_change_at ?? '';
        const at = new Date(Date.parse(before) + offset).toISOString();
        if (writer === 'pr') await ctx.pr({ title: 'Changed title' }, true, at);
        else if (writer === 'ticket') await ctx.ticketChange({ title: 'Changed title' }, at);
        else if (writer === 'filter') await ctx.filterMissing(at);
        else if (writer === 'session')
          await ctx.session({ ...sessionFacts('worker-1', 'worker'), health: 'waiting' }, at);
        else if (writer === 'ended')
          await ctx.session(sessionFacts('worker-1', 'worker', true), at);
        else if (writer === 'vanished') await ctx.vanished(at);
        else {
          ctx.wait(Date.parse(at) - Date.parse(ctx.at()) - 60_000);
          if (writer === 'unlink') await ctx.unlinkPr();
          else if (writer === 'relink') await ctx.linkPr(7);
          else if (writer === 'correct') await ctx.move('dev');
          else if (writer === 'archive') await ctx.archive();
          else await ctx.add();
        }
        expect((await ctx.task()).last_change_at).toBe([before, at, ctx.at()].sort().at(-1));
      }
    },
  );

  it.each(['pr', 'worker'] as const)(
    'a delayed callback cannot validate stale absence before new %s discovery',
    async (discovery) => {
      const ctx = await started({ mode }, 'none');
      await ctx.pr({ state: 'closed' });
      const old = ctx.at();
      await ctx.spur('none');
      await ctx.ticket('closed');
      await ctx.pr({ title: 'Late old poll' }, true, old);
      expect((await ctx.task()).last_change_at).toBe(ctx.at());
      await ctx.github();
      expect(effective(await ctx.task())).not.toBe('done');
      if (discovery === 'pr') await ctx.pr({ number: 8, state: 'open' });
      else await ctx.spur('live');
      expect(effective(await ctx.task())).not.toBe('done');
      expect(
        (await ctx.events(mode === 'on' ? 'task_moved' : 'task_shadow_moved')).filter(
          ({ payload }) => payload['to'] === 'done',
        ),
      ).toEqual([]);
    },
  );

  it('actual not_found worker termination invalidates both absence proofs before PR discovery', async () => {
    const ctx = await started({ mode });
    await ctx.ticket('closed');
    await ctx.github();
    const before = (await ctx.task()).last_change_at ?? '';
    await ctx.vanished();
    expect(((await ctx.task()).last_change_at ?? '') > before).toBe(true);
    expect(effective(await ctx.task())).not.toBe('done');
    expect((await ctx.why()).holds).toEqual(expect.arrayContaining(['github_blind', 'spur_blind']));
    await ctx.pr();
    expect(
      (await ctx.events(mode === 'on' ? 'task_moved' : 'task_shadow_moved')).filter(
        ({ payload }) => payload['to'] === 'done',
      ),
    ).toEqual([]);
    expect(
      await ctx.store.db
        .selectFrom('session_snapshot')
        .select('end_reason')
        .where('id', '=', 'worker-1')
        .executeTakeFirst(),
    ).toEqual({ end_reason: 'vanished' });
  });

  it('unchanged not_found callbacks preserve the boundary and permit renewed confirmation', async () => {
    const ctx = await started({ mode });
    await ctx.ticket('closed');
    await ctx.github();
    await ctx.vanished();
    const boundary = (await ctx.task()).last_change_at;
    const facts = (await ctx.events('session_facts_changed')).length;
    await ctx.vanished();
    expect((await ctx.task()).last_change_at).toBe(boundary);
    expect(await ctx.events('session_facts_changed')).toHaveLength(facts);
    await ctx.github();
    expect(effective(await ctx.task())).toBe('done');
    expect(await ctx.openTurn()).toBeNull();
  });

  it('unchanged ticket, PR and session refreshes preserve the boundary', async () => {
    const ctx = await started({ mode });
    await ctx.pr({ state: 'closed' });
    await ctx.ticket('closed');
    const boundary = (await ctx.task()).last_change_at;
    await ctx.pr({ updatedAt: ctx.at() });
    expect((await ctx.task()).last_change_at).toBe(boundary);
    await ctx.ticket('closed', true, ctx.at());
    expect((await ctx.task()).last_change_at).toBe(boundary);
    await ctx.spur();
    expect((await ctx.task()).last_change_at).toBe(boundary);
  });
});

describe('a done ticket without in-flight work', () => {
  describe.each(['on', 'shadow'] as const)('%s confirming absence', (mode) => {
    const effective = (task: Awaited<ReturnType<Board['task']>>) =>
      mode === 'on' ? task.column : (task.shadow_column ?? task.column);

    describe.each(['repository', 'spur'] as const)('%s source class', (source) => {
      const confirm = (ctx: Board, complete = true, startedAt?: string, blind = false) =>
        source === 'repository'
          ? ctx.repo('o/r', complete, startedAt, blind)
          : ctx.spur('none', complete, [], startedAt, blind);
      const other = (ctx: Board) => (source === 'repository' ? ctx.spur('none') : ctx.repo('o/r'));

      it.each([
        ['none', 'missing'],
        ['none', 'earlier'],
        ['none', 'equal'],
        ['none', 'later'],
        ['closed', 'missing'],
        ['closed', 'earlier'],
        ['closed', 'equal'],
        ['closed', 'later'],
      ] as const)('%s PR with %s complete evidence', async (pr, evidence) => {
        const ctx = await started({ mode }, 'none');
        if (pr === 'closed') await ctx.pr({ state: 'closed' });
        ctx.restart({ mode });
        await ctx.ticket('closed');
        const task = await ctx.task();
        const boundary = Date.parse(task.last_change_at ?? task.created_at);
        await other(ctx);
        if (evidence !== 'missing') {
          const offset = evidence === 'earlier' ? -1 : evidence === 'equal' ? 0 : 1;
          await confirm(ctx, true, new Date(boundary + offset).toISOString());
        }
        const complete = evidence === 'later';
        expect(effective(await ctx.task())).toBe(complete ? 'done' : 'todo');
        const moves = await ctx.events(mode === 'on' ? 'task_moved' : 'task_shadow_moved');
        expect(moves).toHaveLength(complete ? 1 : 0);
        if (complete) expect(moves[0]?.payload).toMatchObject({ reason: 'ticket_done_no_pr' });
        else
          expect((await ctx.why()).holds).toContain(
            source === 'repository' ? 'github_blind' : 'spur_blind',
          );
      });

      it('unchanged final confirmation in either source order completes without a fact event', async () => {
        const ctx = await started({ mode }, 'none');
        await ctx.ticket('closed');
        const facts = (await ctx.events()).filter(({ kind }) => kind.endsWith('_facts_changed'));
        await other(ctx);
        expect(effective(await ctx.task())).toBe('todo');
        await confirm(ctx);
        expect(effective(await ctx.task())).toBe('done');
        expect((await ctx.events()).filter(({ kind }) => kind.endsWith('_facts_changed'))).toEqual(
          facts,
        );
        expect(await ctx.events(mode === 'on' ? 'task_moved' : 'task_shadow_moved')).toHaveLength(
          1,
        );
      });

      it('incomplete or blind callbacks cannot prove absence', async () => {
        const ctx = await started({ mode }, 'none');
        await ctx.ticket('closed');
        await other(ctx);
        await confirm(ctx, false);
        expect(effective(await ctx.task())).toBe('todo');
        await confirm(ctx, true, undefined, true);
        expect(effective(await ctx.task())).toBe('todo');
        expect((await ctx.why()).holds).toContain(
          source === 'repository' ? 'github_blind' : 'spur_blind',
        );
        await confirm(ctx);
        expect(effective(await ctx.task())).toBe('done');
      });
    });

    it('discovers a new live worker before trusting its absence', async () => {
      const ctx = await started({ mode }, 'none');
      await ctx.ticket('closed');
      await ctx.repo('o/r');
      expect(effective(await ctx.task())).toBe('todo');
      await ctx.spur('live');
      await ctx.repo('o/r');
      expect(effective(await ctx.task())).toBe('dev');
      expect(
        (await ctx.events(mode === 'on' ? 'task_moved' : 'task_shadow_moved')).filter(
          ({ payload }) => payload['to'] === 'done',
        ),
      ).toEqual([]);
    });

    it('an unchanged final repo confirmation dispatches without a tick or new fact event', async () => {
      const ctx = await started({ mode, secondRepo: true }, 'none');
      await ctx.repo('o/b');
      await ctx.ticket('closed');
      await ctx.spur('none');
      expect(effective(await ctx.task())).toBe('todo');
      const facts = (await ctx.events()).filter(({ kind }) => kind.endsWith('_facts_changed'));
      await ctx.repo('o/r');
      expect(effective(await ctx.task())).toBe('todo');
      expect((await ctx.why()).holds).toContain('github_blind');
      await ctx.repo('o/b');
      expect(effective(await ctx.task())).toBe('done');
      expect((await ctx.events()).filter(({ kind }) => kind.endsWith('_facts_changed'))).toEqual(
        facts,
      );
      expect(await ctx.events(mode === 'on' ? 'task_moved' : 'task_shadow_moved')).toHaveLength(1);
    });

    it('applies a newly discovered open PR before confirming absence', async () => {
      const ctx = await started({ mode }, 'none');
      await ctx.ticket('closed');
      await ctx.spur('none');
      expect(effective(await ctx.task())).toBe('todo');
      await ctx.pr();
      await ctx.github();
      expect(effective(await ctx.task())).not.toBe('done');
      expect(
        (await ctx.events(mode === 'on' ? 'task_moved' : 'task_shadow_moved')).filter(
          ({ payload }) => payload['to'] === 'done',
        ),
      ).toEqual([]);
    });

    it('rejects incomplete and blind confirmation callbacks', async () => {
      const ctx = await started({ mode }, 'none');
      await ctx.ticket('closed');
      await ctx.spur('none');
      await ctx.repo('o/r', false);
      expect(effective(await ctx.task())).toBe('todo');
      await ctx.blind(GITHUB, true);
      await ctx.repo('o/r', true, undefined, true);
      expect(effective(await ctx.task())).toBe('todo');
      expect((await ctx.why()).holds).toContain('github_blind');
      await ctx.blind(GITHUB, false);
      await ctx.repo('o/r');
      expect(effective(await ctx.task())).toBe('done');
    });

    it('requires renewed evidence after the worker ends', async () => {
      const ctx = await started({ mode });
      await ctx.ticket('closed');
      await ctx.repo('o/r');
      expect(effective(await ctx.task())).toBe('dev');
      await ctx.spur('ended');
      expect(effective(await ctx.task())).toBe('dev');
      const task = await ctx.task();
      await ctx.repo('o/r', true, task.last_change_at ?? task.created_at);
      expect(effective(await ctx.task())).toBe('dev');
      expect((await ctx.why()).holds).toContain('github_blind');
      await ctx.repo('o/r');
      expect(effective(await ctx.task())).toBe('dev');
      await ctx.spur('ended');
      expect(effective(await ctx.task())).toBe('done');
      expect(
        (await ctx.events(mode === 'on' ? 'task_moved' : 'task_shadow_moved')).filter(
          ({ payload }) => payload['to'] === 'done',
        ),
      ).toHaveLength(1);
    });
  });

  it('preserves the Done orchestrator wrap-up without a worker', async () => {
    const ctx = await started({ doneOrchestrator: 'coord' }, 'none');
    await ctx.ticket('closed');
    await ctx.github();
    await ctx.spur('none');
    expect((await ctx.task()).column).toBe('done');
    expect(await ctx.openTurn()).toMatchObject({
      column: 'done',
      role: 'orchestrator:done',
      reason: 'done: wrap up',
    });
    const turns = await ctx.turns();
    await ctx.tick();
    expect(await ctx.turns()).toEqual(turns);
  });

  it.each(['submitted', 'held'] as const)(
    'closes a ticket_done_no_pr wrap-up without a commit (%s)',
    async (control) => {
      const reason = 'Findings are in the ticket; no code change.';
      const ctx = await started({ doneOrchestrator: 'coord' }, 'none');
      await ctx.ticket('closed');
      await ctx.github();
      await ctx.spur('none');
      expect((await ctx.moves()).at(-1)).toMatchObject({ reason: 'ticket_done_no_pr' });
      const wrap = await ctx.openTurn();
      expect(wrap).toMatchObject({ column: 'done', reason: 'done: wrap up' });
      const turn = wrap?.id ?? 'T0';
      const id = Number(turn.slice(1));
      await ctx.ack(COORD, turn);
      await ctx.session({ ...sessionFacts('coord-1', 'coord'), health: 'waiting' });
      if (control === 'submitted') {
        await expect(ctx.submitWithoutCommit(COORD, turn, reason)).resolves.toMatchObject({
          task: { column: 'done' },
          turn,
          sha: null,
          status: 'confirmed',
        });
        expect((await ctx.why()).submittedWithoutCommit).toMatchObject({
          turn,
          reason,
          text: `submitted without a commit: ${reason}`,
        });
      }
      ctx.wait(IDLE);
      await ctx.tick();
      const reminders = await ctx.store.db
        .selectFrom('notification')
        .select('turn_id')
        .where('kind', '=', 'turn_reminder')
        .execute();
      if (control === 'submitted') {
        expect((await ctx.turns()).find((row) => row.id === id)).toMatchObject({
          closed_reason: 'submitted',
        });
        expect(await ctx.openTurn()).toBeNull();
        expect(reminders).toEqual([]);
        expect(await ctx.store.db.selectFrom('submission').selectAll().execute()).toEqual([]);
        expect((await ctx.task()).column).toBe('done');
      } else {
        expect(reminders).toEqual([{ turn_id: id }]);
      }
    },
  );

  it('reads a submit without a commit past a malformed task_submitted payload', async () => {
    const reason = 'Findings are in the ticket; no code change.';
    const ctx = await started({ doneOrchestrator: 'coord' }, 'none');
    await ctx.ticket('closed');
    await ctx.github();
    await ctx.spur('none');
    const turn = (await ctx.openTurn())?.id ?? 'T0';
    await ctx.ack(COORD, turn);
    await ctx.submitWithoutCommit(COORD, turn, reason);
    const task = await ctx.task();
    // A newer row of the task whose payload is not JSON: the lookup skips it.
    await ctx.store.db
      .insertInto('event')
      .values({
        at: ctx.at(),
        project: task.project,
        task_id: task.id,
        kind: 'task_submitted',
        actor: 'system',
        actor_ref: null,
        payload: '{not json',
        v: 1,
        request_id: null,
        via: null,
      })
      .execute();
    expect((await ctx.why()).submittedWithoutCommit).toMatchObject({ turn, reason });
  });

  it('leaves archived tasks untouched', async () => {
    const ctx = await started({}, 'none');
    await ctx.archive();
    const moves = await ctx.moves();
    await ctx.ticket('closed');
    await ctx.tick();
    expect(await ctx.moves()).toEqual(moves);
  });

  it.each(['on', 'shadow'] as const)(
    '%s waits for every repo with a selected closed PR',
    async (mode) => {
      for (const state of ['unpolled', 'blind'] as const) {
        const ctx = await started({ mode, secondRepo: true }, 'none');
        await ctx.pr({ state: 'closed' });
        if (state === 'blind') {
          await ctx.repo('o/b');
          await ctx.blind('github:proj:o/b', true);
        }
        await ctx.ticket('closed');
        const task = await ctx.task();
        expect(mode === 'on' ? task.column : task.shadow_column).not.toBe('done');
        expect((await ctx.why()).holds).toContain('github_blind');
        if (state === 'blind') await ctx.blind('github:proj:o/b', false);
        await ctx.spur('none');
        await ctx.repo('o/r');
        await ctx.repo('o/b');
        await ctx.tick();
        const after = await ctx.task();
        expect(mode === 'on' ? after.column : after.shadow_column).toBe('done');
        expect((await ctx.why()).holds).not.toContain('github_blind');
      }
    },
  );

  it.each(['on', 'shadow'] as const)(
    '%s counts an open conflict link as work in flight',
    async (mode) => {
      const ctx = await started({ mode }, 'none');
      await ctx.pr();
      await ctx.store.db
        .updateTable('link')
        .set({ pr_state: 'conflict' })
        .where('entity', '=', 'pr')
        .execute();
      await ctx.ticket('closed');
      const task = await ctx.task();
      expect(mode === 'on' ? task.column : task.shadow_column).not.toBe('done');
      await ctx.pr({ state: 'closed' });
      await ctx.github();
      await ctx.spur('none');
      await ctx.tick();
      const after = await ctx.task();
      expect(mode === 'on' ? after.column : after.shadow_column).toBe('done');
    },
  );

  it('a live or paused worker blocks completion; an ended worker permits it and closes the prior turn', async () => {
    const ctx = await started();
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('dev');
    await ctx.session({ ...sessionFacts('worker-1', 'worker'), lifecycle: 'paused' });
    await ctx.tick();
    expect((await ctx.task()).column).toBe('dev');
    await ctx.spur('ended');
    expect((await ctx.task()).column).toBe('dev');
    await ctx.github();
    await ctx.spur('ended');
    expect((await ctx.task()).column).toBe('done');
    expect(await ctx.openTurn()).toBeNull();
    expect((await ctx.turns())[0]?.closed_at).not.toBeNull();
    expect((await ctx.moves()).at(-1)).toMatchObject({ reason: 'ticket_done_no_pr' });
  });

  it.each(['spur', GITHUB] as const)(
    'waits for %s startup completeness and recovery',
    async (source) => {
      const ctx = board();
      await ctx.ticket();
      if (source !== GITHUB) await ctx.github();
      if (source !== 'spur') await ctx.spur('none');
      await ctx.ticket('closed');
      expect((await ctx.task()).column).toBe('todo');
      if (source === GITHUB) await ctx.github();
      else await ctx.spur('none');
      await ctx.github();
      await ctx.spur('none');
      await ctx.tick();
      expect((await ctx.task()).column).toBe('done');
    },
  );

  it('waits for Spur blindness to recover', async () => {
    const ctx = await started({}, 'none');
    await ctx.blind('spur', true);
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('todo');
    await ctx.blind('spur', false);
    await ctx.spur('none');
    await ctx.github();
    await ctx.tick();
    expect((await ctx.task()).column).toBe('done');
  });

  it.each(['on', 'shadow'] as const)(
    '%s completes, reopens and recloses without a PR',
    async (mode) => {
      const ctx = await started({ mode }, 'none');
      await ctx.ticket('closed');
      await ctx.github();
      await ctx.spur('none');
      const effective = async () => {
        const task = await ctx.task();
        return mode === 'on' ? task.column : task.shadow_column;
      };
      expect(await effective()).toBe('done');
      const kind = mode === 'on' ? 'task_moved' : 'task_shadow_moved';
      expect(await ctx.events(kind)).toMatchObject([
        { payload: { from: 'todo', to: 'done', reason: 'ticket_done_no_pr' } },
      ]);
      expect((await ctx.why()).holds).not.toContain('work_not_started');
      expect((await ctx.why()).moves.at(-1)).toMatchObject({ reason: 'ticket_done_no_pr' });
      expect(await ctx.turns()).toEqual([]);
      if (mode === 'shadow') expect((await ctx.task()).column).toBe('todo');
      await ctx.ticket('open');
      expect(await effective()).toBe('todo');
      await ctx.ticket('closed');
      await ctx.github();
      await ctx.spur('none');
      expect(await effective()).toBe('done');
      const events = await ctx.events();
      await ctx.tick();
      await ctx.ticket('closed');
      expect(await ctx.events()).toEqual(events);
    },
  );
});

describe('a merged PR and the ticket', () => {
  const NOTE = 'dev: no_pr (PR o/r#7 merged, ticket still open)';
  /** Merges PR #7 in the next step, with `mergedAt` at that step. */
  const merge = (ctx: Board) =>
    ctx.pr({ state: 'merged', mergedAt: new Date(Date.parse(ctx.at()) + 60_000).toISOString() });
  const devMoves = async (ctx: Board) =>
    (await ctx.moves()).filter((move) => move.to === 'dev').length;
  /** The Done move journals, shows in History and in `--why` the merged PR `number`. */
  const namesMerged = async (ctx: Board, from: ColumnId, number: number) => {
    expect((await ctx.moves()).at(-1)).toEqual({
      from,
      to: 'done',
      reason: 'merged',
      repo: 'o/r',
      pr: number,
    });
    const summaries = (await ctx.history()).events
      .filter((event) => event.kind === 'task_moved')
      .map((event) => event.summary);
    expect(summaries.at(-1)).toBe(`Moved ${from} → done: merged (PR o/r#${String(number)})`);
    expect((await ctx.why()).moves.at(-1)).toMatchObject({
      to: 'done',
      reason: 'merged',
      pr: `o/r#${String(number)}`,
    });
  };

  it('goes back to Dev with a note naming the PR', async () => {
    const ctx = await pastProductReview();
    await merge(ctx);
    expect((await ctx.task()).column).toBe('ready-to-merge');
    // A ticket untouched since the merge only waits to be moved to done; a change after the
    // merge, with the ticket still open, sends the task back to work.
    await ctx.ticket();
    expect((await ctx.task()).column).toBe('ready-to-merge');
    await ctx.ticket('open', true, ctx.at());
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.moves()).at(-1)).toEqual({
      from: 'ready-to-merge',
      to: 'dev',
      reason: 'gate_broken',
      gate: ['no_pr'],
    });
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', NOTE));
    expect(
      await ctx.store.db
        .selectFrom('operator_item')
        .select('item_key')
        .where('kind', 'in', ['cycle_limit', 'course_check'])
        .execute(),
    ).toEqual([]);
  });

  /** The task in Done after the merge and the ticket close, with the worker's wrap-up taken. */
  const wrappingUp = async (ctx: Board) => {
    await ctx.pr({ state: 'merged' });
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
    const wrapUp = await ctx.openTurn();
    expect(wrapUp).toEqual(turnOf('done', 'worker', 'done: wrap up'));
    await ctx.ack(WORKER, wrapUp?.id ?? '');
    return Number(wrapUp?.id.slice(1));
  };
  const openSystemBlocks = (ctx: Board) =>
    ctx.store.db
      .selectFrom('block')
      .selectAll()
      .where('author', '=', 'system')
      .where('state', '=', 'open')
      .execute();

  it.each(['complete', 'kill'] as const)(
    'closes the Done wrap-up turn when its holder session ends (%s)',
    async (end) => {
      const ctx = await inDev();
      const id = await wrappingUp(ctx);
      await (end === 'complete'
        ? ctx.spur('ended')
        : ctx.session({
            ...sessionFacts('worker-1', 'worker', true),
            endReason: 'kill',
            lifecycle: 'killed',
          }));
      expect((await ctx.turns()).find((turn) => turn.id === id)).toMatchObject({
        closed_reason: 'moved',
      });
      expect((await ctx.events('turn_closed')).at(-1)?.payload).toMatchObject({
        turn: `T${String(id)}`,
        outcome: 'moved',
      });
      ctx.wait(IDLE * 2);
      await ctx.tick();
      expect(
        await ctx.store.db
          .selectFrom('operator_item')
          .selectAll()
          .where('kind', '=', 'anomaly')
          .execute(),
      ).toEqual([]);
      expect(await openSystemBlocks(ctx)).toEqual([]);
      expect(await ctx.openTurn()).toBeNull();
    },
  );

  it('withdraws a stuck-turn block when the task reaches Done', async () => {
    const ctx = await inDev();
    await ctx.session({ ...sessionFacts('worker-1', 'worker'), health: 'waiting' });
    ctx.wait(IDLE);
    await ctx.tick();
    // Seed a failed reminder for the live holder; ended holders use worker_ended instead.
    await ctx.store.db
      .updateTable('notification')
      .set({ exhausted_at: ctx.at() })
      .where('kind', '=', 'turn_reminder')
      .where('turn_id', '=', 1)
      .execute();
    await ctx.tick();
    const items = () =>
      ctx.store.db
        .selectFrom('operator_item')
        .select(['item_key', 'block_id'])
        .where('item_key', '=', 'stuck-turn:1')
        .where('cleared_at', 'is', null)
        .execute();
    const [stuck] = await items();
    expect(stuck?.block_id).not.toBeNull();
    expect(await openSystemBlocks(ctx)).toHaveLength(1);
    await ctx.pr({ state: 'merged' });
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
    expect((await ctx.turns())[0]).toMatchObject({ id: 1, closed_reason: 'moved' });
    expect(
      await ctx.store.db
        .selectFrom('block')
        .select('outcome')
        .where('id', '=', stuck?.block_id ?? -1)
        .executeTakeFirstOrThrow(),
    ).toEqual({ outcome: 'withdrawn' });
    expect(await items()).toEqual([]);
    await ctx.ack(WORKER, (await ctx.openTurn())?.id ?? '');
    await ctx.spur('ended');
    expect(await ctx.openTurn()).toBeNull();
  });

  it('opens a new wrap-up for another live worker after the holder ends', async () => {
    const ctx = await inDev();
    const id = await wrappingUp(ctx);
    await ctx.session(sessionFacts('worker-2', 'worker'));
    await ctx.spur('ended');
    await ctx.tick();
    const next = await ctx.openTurn();
    expect(next).toEqual(turnOf('done', 'worker', 'done: wrap up'));
    expect(next?.id).not.toBe(`T${String(id)}`);
  });

  /** The task in Done after the merge and the ticket close, with the worker's wrap-up untaken. */
  const untakenWrapUp = async (ctx: Board) => {
    await ctx.pr({ state: 'merged' });
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
    const wrapUp = await ctx.openTurn();
    expect(wrapUp).toEqual(turnOf('done', 'worker', 'done: wrap up'));
    return Number(wrapUp?.id.slice(1));
  };
  const expectMovedClose = async (ctx: Board, id: number) => {
    expect((await ctx.turns()).find((turn) => turn.id === id)).toMatchObject({
      closed_reason: 'moved',
    });
    expect((await ctx.events('turn_closed')).at(-1)?.payload).toMatchObject({
      turn: `T${String(id)}`,
      outcome: 'moved',
    });
  };
  const expectOpen = async (ctx: Board, id: number) => {
    expect((await ctx.turns()).find((turn) => turn.id === id)).toMatchObject({
      closed_at: null,
    });
  };

  it('closes an untaken Done wrap-up turn when no recipient is left', async () => {
    const ctx = await inDev();
    const id = await untakenWrapUp(ctx);
    await ctx.spur('ended');
    await expectMovedClose(ctx, id);
    expect(
      (await ctx.events('turn_closed')).filter(
        (event) => (event.payload as { turn?: string }).turn === `T${String(id)}`,
      ),
    ).toHaveLength(1);
    ctx.wait(IDLE * 2);
    await ctx.tick();
    expect(
      await ctx.store.db
        .selectFrom('operator_item')
        .selectAll()
        .where('kind', '=', 'anomaly')
        .execute(),
    ).toEqual([]);
    expect(await openSystemBlocks(ctx)).toEqual([]);
    expect(await ctx.openTurn()).toBeNull();
  });

  it.each(['restart', 'stale', 'blind'] as const)(
    'keeps an untaken Done wrap-up open while Spur is not current, then closes it (%s)',
    async (gate) => {
      const ctx = await inDev();
      const id = await untakenWrapUp(ctx);
      // Each case fails one part of the gate: no complete read since restart, an expired last
      // complete read, or a blind complete read.
      if (gate === 'blind') await ctx.spur('ended', true, [], undefined, true);
      else {
        if (gate === 'restart') {
          // A complete read dated past the next steps keeps the last complete read unexpired, so
          // only the missing complete read since restart holds the turn.
          await ctx.spur('live', true, [], new Date(Date.parse(ctx.at()) + 120_000).toISOString());
          ctx.restart();
        } else {
          const spur = ctx.config().adapters.spur;
          ctx.wait(spur.intervalMs * ctx.config().thresholds.staleMultiplier);
        }
        await ctx.session(sessionFacts('worker-1', 'worker', true));
      }
      await expectOpen(ctx, id);
      await ctx.tick();
      await expectOpen(ctx, id);
      // The first complete, unblind Spur read closes the turn left open.
      await ctx.spur('ended');
      await expectMovedClose(ctx, id);
      expect(await ctx.openTurn()).toBeNull();
    },
  );

  it('keeps an untaken Done wrap-up open for another live linked worker', async () => {
    const ctx = await inDev();
    const id = await untakenWrapUp(ctx);
    await ctx.session(sessionFacts('worker-2', 'worker'));
    await ctx.spur('ended');
    await ctx.tick();
    await expectOpen(ctx, id);
  });

  it.each([
    ['parked for silence', 'stale_timeout', true],
    ['stopped by hand', 'manual_pause', false],
  ] as const)(
    'keeps an untaken Done wrap-up open for the only linked worker only when parked for silence (%s)',
    async (_case, stopReason, open) => {
      const ctx = await inDev();
      const id = await untakenWrapUp(ctx);
      // Spur stops the listed worker: a send relaunches it only after a stale_timeout.
      await ctx.spur('live', true, [], undefined, false, {
        lifecycle: 'stopped',
        stopReason,
        health: 'stale',
      });
      await ctx.tick();
      if (!open) {
        await expectMovedClose(ctx, id);
        return;
      }
      await expectOpen(ctx, id);
      await ctx.ring();
      expect(
        await ctx.store.db
          .selectFrom('notification')
          .select(['recipient_session', 'exhausted_at'])
          .where('kind', '=', 'turn')
          .where('turn_id', '=', id)
          .where('last_outbox_id', 'is not', null)
          .execute(),
      ).toEqual([{ recipient_session: 'worker-1', exhausted_at: null }]);
    },
  );

  it('keeps a worker wrap-up open when Done has an orchestrator', async () => {
    const ctx = await inDev();
    const id = await untakenWrapUp(ctx);
    ctx.restart({ doneOrchestrator: 'coord' });
    await ctx.spur('ended');
    await ctx.tick();
    await expectOpen(ctx, id);
  });

  /** The operator items naming `session`, by key: every one ever raised, or only the open ones. */
  const itemsOf = async (ctx: Board, session: string, open = false) =>
    (
      await ctx.store.db
        .selectFrom('operator_item')
        .select('item_key')
        .where('item_key', 'like', `%:${session}:%`)
        .$if(open, (query) => query.where('cleared_at', 'is', null))
        .execute()
    ).map((item) => item.item_key);

  it.each([
    ['error', 'untaken wrap-up', 'worker-1', false],
    ['needs_input', 'untaken wrap-up', 'worker-1', false],
    ['error', 'host load', 'worker-1', false],
    ['needs_input', 'no wrap-up', 'worker-1', true],
    ['needs_input', 'Review turn', 'worker-1', true],
    ['needs_input', 'open wrap-up', 'worker-1', true],
    ['needs_input', 'fresh wrap-up after a close', 'worker-2', true],
    ['needs_input', 'taken wrap-up after a close', 'worker-3', true],
    ['needs_input', 'two stopped workers', 'worker-1', true],
  ] as const)(
    'a worker stopped in %s health (%s) loses its flags only with the wrap-up it left',
    async (health, setup, subject, kept) => {
      const options = {
        ...(setup === 'host load' ? { hostLoadSessions: 1 } : {}),
        ...(setup === 'no wrap-up' ? { doneOrchestrator: 'operator' } : {}),
      };
      // In Review the reviewer's open turn leaves worker-1 out of the stall scan.
      const ctx = await (setup === 'Review turn' ? inReview(options) : inDev(options));
      const { health: limits } = ctx.config();
      const flagAfter = limits[health === 'error' ? 'errorAfterMs' : 'needsInputAfterMs'];
      const facts = (id: string, healthSince: string, stopped = false): SessionFacts => ({
        ...sessionFacts(id, 'worker'),
        health,
        healthSince,
        ...(stopped ? { lifecycle: 'stopped' } : {}),
      });
      /** A complete Spur read: worker-1 as `worker1`, then the other workers. */
      const read = (worker1: Partial<SessionFacts> | 'ended', ...others: SessionFacts[]) =>
        worker1 === 'ended'
          ? ctx.spur('ended', true, [], undefined, false, {}, others)
          : ctx.spur('live', true, [], undefined, false, worker1, others);
      let id = -1;
      let stop: () => Promise<void>;
      if (setup === 'fresh wrap-up after a close' || setup === 'taken wrap-up after a close') {
        // An older untaken wrap-up of this Done visit closed with no recipient left.
        const old = await untakenWrapUp(ctx);
        await read('ended');
        await expectMovedClose(ctx, old);
        const worker2 = sessionFacts('worker-2', 'worker');
        await read('ended', worker2);
        await ctx.tick();
        const next = await ctx.openTurn();
        expect(next).toEqual(turnOf('done', 'worker', 'done: wrap up'));
        await ctx.ack('agent:worker/worker-2', next?.id ?? '');
        const since = ctx.at();
        if (setup === 'fresh wrap-up after a close') {
          // Worker-2 submits its wrap-up, then waits for input and stops.
          await ctx.submit('agent:worker/worker-2', next?.id ?? '');
          expect((await ctx.turns()).at(-1)).toMatchObject({ closed_reason: 'submitted' });
          await read('ended', facts('worker-2', since));
          ctx.wait(flagAfter);
          await read('ended', facts('worker-2', since));
          stop = () => read('ended', facts('worker-2', since, true));
        } else {
          // Worker-3 waits for input and stops while worker-2 holds the wrap-up; then worker-2
          // ends, which closes its taken turn.
          await read('ended', worker2, facts('worker-3', since));
          ctx.wait(flagAfter);
          await read('ended', worker2, facts('worker-3', since));
          stop = async () => {
            await read('ended', worker2, facts('worker-3', since, true));
            await read(
              'ended',
              sessionFacts('worker-2', 'worker', true),
              facts('worker-3', since, true),
            );
            expect((await ctx.turns()).at(-1)).toMatchObject({
              acked_by: 'agent:worker/worker-2',
              closed_reason: 'moved',
            });
          };
        }
      } else {
        // Worker-2, linked last, takes the wrap-up's rings, so worker-1 is not its stalled executor.
        const others =
          setup === 'host load' || setup === 'open wrap-up' || setup === 'two stopped workers'
            ? [sessionFacts('worker-2', 'worker')]
            : [];
        if (setup === 'no wrap-up') {
          await ctx.pr({ state: 'merged' });
          await ctx.ticket('closed');
          expect((await ctx.task()).column).toBe('done');
          expect(await ctx.openTurn()).toBeNull();
        } else if (setup !== 'Review turn') id = await untakenWrapUp(ctx);
        // Spur keeps the smoothed health of the worker past its flag threshold.
        const unhealthy = { health, healthSince: ctx.at() };
        await read(unhealthy, ...others);
        ctx.wait(
          setup === 'host load' ? limits.hostLoad.maxEpisodeMs + limits.errorAfterMs : flagAfter,
        );
        await read(unhealthy, ...others);
        if (setup === 'host load') {
          expect(await itemsOf(ctx, subject, true)).toEqual(['health:1:worker-1:stuck_worker']);
          expect(await openSystemBlocks(ctx)).toHaveLength(1);
          // A host-load episode that holds the stuck-worker block of a session still in error.
          const episode = JSON.stringify({ startedAt: Date.parse(ctx.at()) });
          await ctx.store.db
            .insertInto('meta')
            .values({ key: 'host_load_episode', value: episode })
            .onConflict((oc) => oc.column('key').doUpdateSet({ value: episode }))
            .execute();
        }
        stop = () =>
          read(
            { ...unhealthy, lifecycle: 'stopped' },
            ...(setup === 'host load'
              ? [sessionFacts('worker-2', 'worker', true)]
              : setup === 'two stopped workers'
                ? [facts('worker-2', unhealthy.healthSince, true)]
                : others),
          );
      }
      const alert = `health:1:${subject}:needs_input`;
      if (kept) expect(await itemsOf(ctx, subject, true)).toContain(alert);
      await stop();
      for (const step of ['stop', 'tick'] as const) {
        if (step === 'tick') await ctx.tick();
        if (kept) expect(await itemsOf(ctx, subject, true)).toContain(alert);
        else {
          // An untaken wrap-up's worker is never flagged; the host-load item only clears.
          expect(await itemsOf(ctx, subject, setup === 'host load')).toEqual([]);
          expect(await openSystemBlocks(ctx)).toEqual([]);
        }
      }
      if (setup === 'two stopped workers') {
        // The newest stopped worker took the closed wrap-up's diagnosis: it is never flagged.
        expect(await itemsOf(ctx, 'worker-2')).toEqual([]);
        expect(await openSystemBlocks(ctx)).toHaveLength(1);
      }
      if (!kept || setup === 'two stopped workers') {
        await expectMovedClose(ctx, id);
        expect(await ctx.openTurn()).toBeNull();
      }
    },
  );

  it('keeps an untaken Dev turn open when its worker ends', async () => {
    const ctx = await started();
    const turn = await ctx.openTurn();
    expect(turn).toMatchObject({ column: 'dev', role: 'worker' });
    await ctx.spur('ended');
    await ctx.tick();
    await expectOpen(ctx, Number(turn?.id.slice(1)));
  });

  it('a split task reaches Done on its second merge and shows both merged PRs', async () => {
    const ctx = await pastProductReview();
    await merge(ctx);
    await ctx.ticket();
    await ctx.ticket('open', true, ctx.at());
    const note = await ctx.openTurn();
    expect(note).toEqual(turnOf('dev', 'worker', NOTE));
    await ctx.ack(WORKER, note?.id ?? '');
    await ctx.pr({ number: 8, url: 'https://github.com/o/r/pull/8', headSha: C, state: 'open' });
    expect((await ctx.task()).column).toBe('dev');
    await ctx.pr({ number: 8, state: 'merged' });
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
    expect(await ctx.openTurn()).toEqual(turnOf('done', 'worker', 'done: wrap up'));
    expect((await ctx.get()).links.filter((link) => link.kind === 'pr')).toEqual([
      { kind: 'pr', ref: 'o/r#7', role: null, state: 'merged' },
      { kind: 'pr', ref: 'o/r#8', role: null, state: 'merged' },
    ]);
  });

  /** #7 merged with the ticket open, the task back in Dev, then follow-up #8 closed unmerged. */
  const followUpClosed = async () => {
    const ctx = await pastProductReview();
    await merge(ctx);
    await ctx.ticket();
    await ctx.ticket('open', true, ctx.at());
    const note = await ctx.openTurn();
    expect(note).toEqual(turnOf('dev', 'worker', NOTE));
    await ctx.ack(WORKER, note?.id ?? '');
    await ctx.pr({ number: 8, url: 'https://github.com/o/r/pull/8', headSha: C, state: 'open' });
    await ctx.pr({ number: 8, state: 'closed' });
    return ctx;
  };

  it('a split task whose follow-up PR closed reaches Done on its earlier merge once the ticket closes', async () => {
    const ctx = await followUpClosed();
    expect((await ctx.task()).column).toBe('dev');
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
    expect(await ctx.openTurn()).toEqual(turnOf('done', 'worker', 'done: wrap up'));
    expect((await ctx.why()).holds).toEqual([]);
  });

  it('a split task whose follow-up PR closed stays in Dev without a PR while the ticket is open', async () => {
    const ctx = await followUpClosed();
    await ctx.ticket('open', true, ctx.at());
    expect((await ctx.task()).column).toBe('dev');
    const dev = (await ctx.why()).gates.find((gate) => gate.column === 'dev');
    expect(dev?.conditions.map((condition) => condition.reason)).toContain('no_pr');
    expect(dev?.conditions.map((condition) => condition.reason)).not.toContain('pr_closed');
  });

  it.each([
    ['in Dev', false, 'dev'],
    ['in Review', true, 'review'],
  ] as const)(
    'a split task with follow-up #8 open %s reaches Done on its earlier merge once the ticket closes',
    async (_label, submitted, column) => {
      const ctx = await pastProductReview();
      await merge(ctx);
      await ctx.ticket();
      await ctx.ticket('open', true, ctx.at());
      const note = await ctx.openTurn();
      expect(note).toEqual(turnOf('dev', 'worker', NOTE));
      await ctx.ack(WORKER, note?.id ?? '');
      await ctx.pr({ number: 8, url: 'https://github.com/o/r/pull/8', headSha: C, state: 'open' });
      if (submitted) await ctx.submit(WORKER, note?.id ?? '', C);
      expect((await ctx.task()).column).toBe(column);
      await ctx.ticket('closed');
      expect((await ctx.task()).column).toBe('done');
      await namesMerged(ctx, column, 7);
      expect(await ctx.openTurn()).toEqual(turnOf('done', 'worker', 'done: wrap up'));
      expect((await ctx.why()).holds).toEqual([]);
    },
  );

  it('a task with an open PR and live worker stays off Done when its ticket closes', async () => {
    const ctx = await pastProductReview();
    const before = await ctx.moves();
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('ready-to-merge');
    expect(await ctx.moves()).toEqual(before);
  });

  it('holds a merged task while its ticket is unconfirmed', async () => {
    const ctx = await pastProductReview();
    const before = await devMoves(ctx);
    await merge(ctx);
    await ctx.ticket();
    expect((await ctx.task()).column).toBe('ready-to-merge');
    expect((await ctx.why()).holds).toEqual(['ticket_unconfirmed']);
    // Out of the filter, the stored status may be stale: still held past the interval.
    await ctx.ticket('open', false);
    expect((await ctx.task()).column).toBe('ready-to-merge');
    expect((await ctx.why()).holds).toEqual(['ticket_unconfirmed']);
    // In the filter but untouched since the merge, long past the tracker interval: the ticket
    // only waits to be moved to done.
    ctx.wait(10 * 60_000);
    await ctx.ticket();
    expect((await ctx.task()).column).toBe('ready-to-merge');
    expect((await ctx.why()).holds).toEqual(['ticket_unconfirmed']);
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
    expect(await devMoves(ctx)).toBe(before);
  });

  it('a timestamp-only ticket poll after the merge sends the task to Dev', async () => {
    const ctx = await pastProductReview();
    await merge(ctx);
    await ctx.ticket();
    const changes = (await ctx.events()).filter((event) => event.kind.startsWith('ticket_')).length;
    await ctx.ticket('open', true, ctx.at());
    expect((await ctx.events()).filter((event) => event.kind.startsWith('ticket_'))).toHaveLength(
      changes,
    );
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', NOTE));
  });

  it('a ticket that closes one poll after the merge reaches Done with no Dev visit', async () => {
    const ctx = await pastProductReview();
    const before = await devMoves(ctx);
    await merge(ctx);
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
    expect(await ctx.openTurn()).toEqual(turnOf('done', 'worker', 'done: wrap up'));
    expect(await devMoves(ctx)).toBe(before);
    await namesMerged(ctx, 'ready-to-merge', 7);
  });

  it('holds a merged task on a repo with no poll since start once its ticket changed after the merge', async () => {
    const ctx = await pastProductReview();
    const before = await devMoves(ctx);
    // After a restart the project also tracks o/b, which has no complete poll yet.
    ctx.restart({ secondRepo: true });
    await ctx.spur();
    const operatorTurn = await ctx.openTurn();
    await merge(ctx);
    await ctx.ticket();
    await ctx.ticket('open', true, ctx.at());
    // The merged PR counts as no PR, so a follow-up PR in o/b may not be seen yet.
    expect((await ctx.task()).column).toBe('ready-to-merge');
    expect((await ctx.why()).holds).toEqual(['github_blind']);
    expect(await devMoves(ctx)).toBe(before);
    expect(await ctx.openTurn()).toEqual(operatorTurn);
    await ctx.repo('o/b');
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', NOTE));
  });

  it('a hand-added task outside the filter goes back to Dev once its ticket changed after the merge', async () => {
    const ctx = board();
    await ctx.add();
    await ctx.ticket('open', false);
    await ctx.github();
    await ctx.spur('live');
    const turn = await ctx.openTurn();
    await ctx.ack(WORKER, turn?.id ?? '');
    await ctx.pr();
    await ctx.submit(WORKER, turn?.id ?? '', A);
    expect((await ctx.task()).column).toBe('review');
    await merge(ctx);
    await ctx.ticket('open', false);
    expect((await ctx.task()).column).toBe('review');
    await ctx.ticket('open', false, ctx.at());
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.why()).holds).toEqual([]);
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', NOTE));
  });

  const CONFLICT_NOTE = 'dev: no_pr (PR o/r#8 merged, ticket still open)';
  const prLinks = (ctx: Board) =>
    ctx.store.db
      .selectFrom('link')
      .select(['number', 'pr_state', 'banned'])
      .where('entity', '=', 'pr')
      .orderBy('id')
      .execute();
  /** Redundant PR #8 opens beside open #7 as a conflict link; `closeSeven` closes #7 unmerged. */
  const conflictMerged = async (closeSeven: boolean) => {
    const ctx = await pastProductReview();
    await ctx.pr({ number: 8, url: 'https://github.com/o/r/pull/8', headSha: C, state: 'open' });
    expect(await prLinks(ctx)).toEqual([
      { number: 7, pr_state: 'active', banned: 0 },
      { number: 8, pr_state: 'conflict', banned: 0 },
    ]);
    if (closeSeven) await ctx.pr({ number: 7, state: 'closed' });
    await ctx.pr({
      number: 8,
      state: 'merged',
      mergedAt: new Date(Date.parse(ctx.at()) + 60_000).toISOString(),
    });
    return ctx;
  };
  it.each([
    ['closed unmerged', true, 'dev'],
    ['still open', false, 'ready-to-merge'],
  ] as const)(
    'a task whose conflict-linked #8 merged with active #7 %s reaches Done on the merge',
    async (_label, closeSeven, from) => {
      const ctx = await conflictMerged(closeSeven);
      await ctx.ticket('closed');
      expect((await ctx.task()).column).toBe('done');
      await namesMerged(ctx, from, 8);
      const why = await ctx.why();
      expect(
        why.gates.flatMap((gate) => gate.conditions.map((condition) => condition.reason)),
      ).not.toContain('pr_closed');
      expect(why.holds).toEqual([]);
    },
  );

  it('a task whose conflict-linked #8 merged goes back to Dev naming #8 when the ticket changes', async () => {
    const ctx = await conflictMerged(true);
    await ctx.ticket();
    const changes = (await ctx.events('ticket_facts_changed')).length;
    // A journaled change: a new label, as well as the edit time.
    await ctx.ticketChange({ status: 'open', labels: ['board', 'reopened'], updatedAt: ctx.at() });
    expect(await ctx.events('ticket_facts_changed')).toHaveLength(changes + 1);
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', CONFLICT_NOTE));
  });

  it('a timestamp-only ticket poll after a conflict-linked merge sends the task to Dev', async () => {
    const ctx = await conflictMerged(true);
    await ctx.ticket();
    const changes = (await ctx.events()).filter((event) => event.kind.startsWith('ticket_')).length;
    await ctx.ticket('open', true, ctx.at());
    expect((await ctx.events()).filter((event) => event.kind.startsWith('ticket_'))).toHaveLength(
      changes,
    );
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', CONFLICT_NOTE));
  });

  it('a task left with only a conflict-linked PR reaches Done when it merges', async () => {
    const ctx = await pastProductReview();
    await ctx.pr({ number: 8, url: 'https://github.com/o/r/pull/8', headSha: C, state: 'open' });
    await ctx.unlinkPr(7);
    expect(await prLinks(ctx)).toEqual([
      { number: 7, pr_state: 'active', banned: 1 },
      { number: 8, pr_state: 'conflict', banned: 0 },
    ]);
    await ctx.pr({
      number: 8,
      state: 'merged',
      mergedAt: new Date(Date.parse(ctx.at()) + 60_000).toISOString(),
    });
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
    await namesMerged(ctx, 'ready-to-merge', 8);
  });

  /** #7 merged, then the ticket edited after the merge and still open: the task goes to Dev. */
  const reopenedAfterMerge = async () => {
    const ctx = await pastProductReview();
    await merge(ctx);
    await ctx.ticket();
    await ctx.ticket('open', true, ctx.at());
    const note = await ctx.openTurn();
    expect(note).toEqual(turnOf('dev', 'worker', NOTE));
    await ctx.ack(WORKER, note?.id ?? '');
    return ctx;
  };
  /** Opens follow-up #8 beside the task's earlier PR; `state` then closes or merges it. */
  const followUp = async (ctx: Board, state: 'open' | 'closed' = 'open') => {
    await ctx.pr({ number: 8, url: 'https://github.com/o/r/pull/8', headSha: C, state: 'open' });
    if (state === 'closed') await ctx.pr({ number: 8, state: 'closed' });
  };
  type Outcome = { refused: number } | { settles: ColumnId };
  it.each<[string, () => Promise<Board>, Exclude<ColumnId, 'done'>, Outcome]>([
    [
      'active #7 merged, ticket done',
      async () => {
        const ctx = await pastProductReview();
        await merge(ctx);
        await ctx.ticket('closed');
        return ctx;
      },
      'review',
      { refused: 7 },
    ],
    [
      'active #7 open, conflict #8 merged, ticket done',
      async () => {
        const ctx = await conflictMerged(false);
        await ctx.ticket('closed');
        return ctx;
      },
      'review',
      { refused: 8 },
    ],
    [
      'active #7 closed unmerged, conflict #8 merged, ticket done',
      async () => {
        const ctx = await conflictMerged(true);
        await ctx.ticket('closed');
        return ctx;
      },
      'review',
      { refused: 8 },
    ],
    [
      'active #7 merged, follow-up #8 open, ticket done',
      async () => {
        const ctx = await reopenedAfterMerge();
        await followUp(ctx);
        await ctx.ticket('closed');
        return ctx;
      },
      'review',
      { refused: 7 },
    ],
    [
      'active #7 merged, ticket untouched and open',
      async () => {
        const ctx = await pastProductReview();
        await merge(ctx);
        await ctx.ticket();
        return ctx;
      },
      'review',
      { settles: 'review' },
    ],
    [
      'active #7 merged, ticket edited after the merge and open',
      reopenedAfterMerge,
      'review',
      { settles: 'dev' },
    ],
    [
      // Open #7 keeps its marks at head A: the gates move it on to Ready to Merge.
      'active #7 open, conflict #8 merged, ticket untouched and open',
      async () => {
        const ctx = await conflictMerged(false);
        await ctx.ticket();
        return ctx;
      },
      'review',
      { settles: 'ready-to-merge' },
    ],
    [
      'active #7 merged, ticket edited after the merge, follow-up #8 closed unmerged, worker ended',
      async () => {
        const ctx = await reopenedAfterMerge();
        await followUp(ctx, 'closed');
        await ctx.spur('ended');
        return ctx;
      },
      'todo',
      { settles: 'todo' },
    ],
  ])('a correction with %s', async (_label, arrange, column, outcome) => {
    const ctx = await arrange();
    const before = await ctx.snapshot();
    const moved = ctx.move(column);
    if ('refused' in outcome) {
      const number = String(outcome.refused);
      await expect(moved).rejects.toMatchObject({ code: 'move_not_allowed' });
      await expect(moved).rejects.toHaveProperty(
        'hint',
        expect.stringContaining(
          `Merged pull request o/r#${number} sets the task's column`,
        ) as unknown,
      );
      await expect(moved).rejects.toHaveProperty(
        'hint',
        expect.stringContaining(
          `board unlink ${KEY} --pr https://github.com/o/r/pull/${number}`,
        ) as unknown,
      );
      // Rolled back: nothing voided, no turn closed, nothing journaled.
      expect(await ctx.snapshot()).toEqual(before);
      return;
    }
    expect((await moved).column).toBe(outcome.settles);
    expect((await ctx.task()).column).toBe(outcome.settles);
  });
});

describe('shadow mode', () => {
  it('shadow creates no turn, ring or block and follows the same rules', async () => {
    const ctx = board({ mode: 'shadow' });
    await ctx.ticket();
    await ctx.github();
    await ctx.spur('none');
    // The first evaluation of a task that stays put writes nothing.
    expect(await ctx.task()).toMatchObject({ column: 'todo', shadow_column: null });
    expect(await ctx.events('task_shadow_moved')).toEqual([]);
    const counts = async () =>
      Promise.all(ROW_TABLES.filter((table) => table !== 'submission').map((t) => ctx.count(t)));
    const before = await counts();
    const visit = async () => {
      const task = await ctx.task();
      return [task.column, task.column_epoch, task.left_moves];
    };

    await ctx.spur('live');
    expect((await ctx.task()).shadow_column).toBe('dev');
    await ctx.pr();
    const quiet = (await ctx.task()).last_change_at;
    await expect(ctx.submit(WORKER, KEY, A)).resolves.toMatchObject({
      task: { column: 'todo' },
      turn: null,
      sha: A,
    });
    expect((await ctx.task()).shadow_column).toBe('review');
    expect((await ctx.task()).last_change_at).toBe(quiet);
    await ctx.submit(REV, KEY, A);
    expect((await ctx.task()).shadow_column).toBe('product-review');
    await ctx.submit(COORD, KEY, A);
    expect((await ctx.task()).shadow_column).toBe('ready-to-merge');
    // Merged after the ticket's last change, so the open ticket is only not moved yet.
    await ctx.pr({
      state: 'merged',
      mergedAt: new Date(Date.parse(ctx.at()) + 60_000).toISOString(),
    });
    await ctx.ticket('closed');

    expect(await ctx.task()).toMatchObject({ shadow_column: 'done' });
    expect(await visit()).toEqual(['todo', 0, 0]);
    expect(await counts()).toEqual(before);
    expect(await ctx.events('task_moved')).toEqual([]);
    expect((await ctx.events('task_shadow_moved')).map((event) => event.payload)).toEqual([
      { from: 'todo', to: 'dev', reason: 'gate_passed' },
      { from: 'dev', to: 'review', reason: 'gate_passed' },
      { from: 'review', to: 'product-review', reason: 'gate_passed' },
      { from: 'product-review', to: 'ready-to-merge', reason: 'gate_passed' },
      { from: 'ready-to-merge', to: 'done', reason: 'merged' },
    ]);
    expect(
      await ctx.store.db.selectFrom('submission').select(['column', 'epoch', 'author']).execute(),
    ).toEqual([
      { column: 'dev', epoch: 0, author: WORKER },
      { column: 'review', epoch: 0, author: REV },
      { column: 'product-review', epoch: 0, author: COORD },
    ]);
    expect((await ctx.events('task_submitted'))[0]?.payload).toEqual({
      column: 'dev',
      sha: A,
      basis: 'tested',
    });
  });

  it('status shows the shadow column next to the column on every row', async () => {
    const ctx = board({ mode: 'shadow' });
    await ctx.ticket();
    const addedAt = (await ctx.task()).created_at;
    await ctx.github();
    await ctx.spur('none');
    expect(await ctx.task()).toMatchObject({ column: 'todo', shadow_column: null });
    expect(await ctx.status()).toEqual({
      key: KEY,
      project: 'proj',
      column: 'todo',
      position: 1,
      columnEnteredAt: addedAt,
      membership: 'active',
      shadowColumn: 'todo',
      shadowDiffers: false,
      submission: null,
      qaSubmission: null,
      state: 'ticket open',
      prCount: 0,
      sessionCount: 0,
      openBlocks: 0,
      blocks: [],
      turn: null,
      prSummary: null,
      links: { ticket: 'https://github.com/o/r/issues/9', prs: [], sessions: [] },
    });

    await ctx.spur('live');
    await ctx.pr();
    const prAt = ctx.at();
    await ctx.submit(WORKER, KEY, A);
    expect(await ctx.task()).toMatchObject({ column: 'todo', shadow_column: 'review' });
    expect(await ctx.status()).toEqual({
      key: KEY,
      project: 'proj',
      column: 'todo',
      position: 1,
      columnEnteredAt: addedAt,
      membership: 'active',
      shadowColumn: 'review',
      shadowDiffers: true,
      submission: {
        column: 'dev',
        sha: A,
        at: ctx.at(),
        basis: 'tested',
        from: null,
        testedOrigin: null,
        reason: null,
        pending: false,
        voided: false,
      },
      qaSubmission: null,
      state: 'ticket open; PRs 1 open; sessions 1 working',
      prCount: 1,
      sessionCount: 1,
      openBlocks: 0,
      blocks: [],
      turn: null,
      prSummary: [
        {
          repo: 'o/r',
          number: 7,
          checks: { pass: 1, fail: 0, pending: 0 },
          mergeable: 'mergeable',
          threads: { unresolved: 0, total: 0 },
          reviewsOnHead: { approved: [], changesRequested: [] },
          draft: false,
          factAt: prAt,
          unconfirmed: false,
        },
      ],
      links: {
        ticket: 'https://github.com/o/r/issues/9',
        prs: [{ repo: 'o/r', number: 7, url: 'https://github.com/o/r/pull/7' }],
        sessions: [{ id: 'worker-1' }],
      },
    });
  });

  it('records a course check on the counted shadow return without a block', async () => {
    const ctx = await started({ mode: 'shadow', courseCheck: 2 });
    await ctx.pr();
    await ctx.submit(WORKER, KEY, A);
    // A conflict return does not count.
    await ctx.pr({ mergeable: 'conflicting' });
    await ctx.pr({ mergeable: 'mergeable' });
    await ctx.submit(WORKER, KEY, A);
    expect((await ctx.task()).shadow_column).toBe('review');
    const comment = (id: string) => ({
      kind: 'comment' as const,
      id,
      author: { login: EXTERNAL, type: 'user' as const },
      postedAt: new Date(Date.parse(ctx.at()) + 30_000).toISOString(),
    });
    const first = comment('c-1');
    await ctx.pr({ feedback: [first] });
    expect((await ctx.task()).shadow_column).toBe('dev');
    await ctx.submit(WORKER, KEY, A);
    expect((await ctx.task()).shadow_column).toBe('review');
    await ctx.pr({ feedback: [first, comment('c-2')] });
    expect((await ctx.task()).shadow_column).toBe('dev');

    const returns = (await ctx.events('task_shadow_moved'))
      .map((event) => event.payload)
      .filter((payload) => payload.to === 'dev' && payload.from === 'review');
    expect(returns).toEqual([
      expect.objectContaining({ gate: ['conflict'] }),
      expect.not.objectContaining({ courseCheck: true }),
      expect.objectContaining({ gate: ['external_comments'], courseCheck: true }),
    ]);
    expect(returns[0]).not.toHaveProperty('courseCheck');
    expect(returns[1]).toMatchObject({ gate: ['external_comments'] });
    expect(await ctx.count('block')).toBe(0);
    expect(await ctx.count('operator_item')).toBe(0);
    const { events } = await ctx.history();
    expect(
      events.filter(
        (event) =>
          event.summary ===
          'Would move review → dev (shadow mode): gate_broken (external_comments), with a course check',
      ),
    ).toHaveLength(1);
  });

  it('a shadow left move voids the Dev submit', async () => {
    const ctx = await started({ mode: 'shadow' });
    await ctx.pr();
    await ctx.submit(WORKER, KEY, A);
    await ctx.submit(REV, KEY, A);
    expect((await ctx.task()).shadow_column).toBe('product-review');

    await ctx.pr({ mergeable: 'conflicting' });
    expect((await ctx.task()).shadow_column).toBe('dev');
    expect((await ctx.events('task_shadow_moved')).at(-1)?.payload).toEqual({
      from: 'product-review',
      to: 'dev',
      reason: 'gate_broken',
      gate: ['conflict'],
    });
    expect(
      await ctx.store.db.selectFrom('submission').select(['column', 'voided_at']).execute(),
    ).toEqual([
      { column: 'dev', voided_at: expect.any(String) as unknown },
      { column: 'review', voided_at: null },
    ]);

    await ctx.pr({ mergeable: 'mergeable' });
    expect((await ctx.task()).shadow_column).toBe('dev');
    expect(await ctx.task()).toMatchObject({ column: 'todo', column_epoch: 0, left_moves: 0 });
  });

  it('counts the Dev orchestrator submit as handling external feedback', async () => {
    const ctx = await started({ mode: 'shadow', devOrchestrator: 'coord' });
    await ctx.pr({
      feedback: [
        {
          kind: 'comment',
          id: 'c-1',
          author: { login: EXTERNAL, type: 'user' },
          postedAt: at(1),
        },
      ],
    });
    expect((await ctx.task()).shadow_column).toBe('dev');

    await ctx.submit(COORD, KEY, A);
    expect((await ctx.task()).shadow_column).toBe('review');
    expect((await ctx.events('task_shadow_moved')).at(-1)?.payload).toEqual({
      from: 'dev',
      to: 'review',
      reason: 'gate_passed',
    });
  });
  it('reads GitHub feedback back only to the newest Dev submit', async () => {
    const ctx = await started({ mode: 'shadow' });
    await ctx.pr({
      feedback: [
        {
          kind: 'comment',
          id: 'c-1',
          author: { login: EXTERNAL, type: 'user' },
          postedAt: at(1),
        },
      ],
    });
    expect('feedbackCursors' in (await ctx.context())).toBe(false);

    await ctx.submit(WORKER, KEY, A);
    const submitted = ctx.at();
    await ctx.submit(REV, KEY, A);
    expect((await ctx.context()).feedbackCursors).toEqual([
      { ref: { kind: 'pr', repo: 'o/r', number: 7 }, id: '', postedAt: submitted },
    ]);
    // The shadow submits keep their cutoff after a switch to on: they had no turn.
    ctx.restart({ mode: 'on' });
    expect((await ctx.context()).feedbackCursors).toEqual([
      { ref: { kind: 'pr', repo: 'o/r', number: 7 }, id: '', postedAt: submitted },
    ]);
  });

  it('counts a shadow submit as handling feedback only on the PR it was made on', async () => {
    const ctx = await started({ mode: 'shadow' });
    await ctx.pr();
    const comment = {
      kind: 'comment' as const,
      id: 'c-8',
      author: { login: EXTERNAL, type: 'user' as const },
      postedAt: at(1),
    };
    // A conflict PR #8 with a comment posted before the submit on #7.
    await ctx.pr({
      number: 8,
      url: 'https://github.com/o/r/pull/8',
      headSha: C,
      feedback: [comment],
    });
    expect(
      await ctx.store.db
        .selectFrom('link')
        .select(['number', 'pr_state'])
        .where('entity', '=', 'pr')
        .orderBy('id')
        .execute(),
    ).toEqual([
      { number: 7, pr_state: 'active' },
      { number: 8, pr_state: 'conflict' },
    ]);
    await ctx.submit(WORKER, KEY, A);
    const submitted = ctx.at();
    expect((await ctx.context()).feedbackCursors).toEqual([
      { ref: { kind: 'pr', repo: 'o/r', number: 7 }, id: '', postedAt: submitted },
    ]);

    // #7 closes and the operator makes #8 the task's PR: the submit on #7 did not handle #8's
    // comment.
    await ctx.pr({ number: 7, state: 'closed' });
    await ctx.linkPr(8);
    expect(
      await ctx.store.db
        .selectFrom('link')
        .select(['number', 'pr_state'])
        .where('entity', '=', 'pr')
        .orderBy('id')
        .execute(),
    ).toEqual([
      { number: 7, pr_state: 'active' },
      { number: 8, pr_state: 'active' },
    ]);
    expect((await ctx.task()).shadow_column).toBe('dev');
    ctx.restart({ mode: 'on' });
    await ctx.github();
    await ctx.spur();
    await ctx.tick();
    const turn = await ctx.openTurn();
    expect(turn).toMatchObject({ column: 'dev', head_sha: C });
    expect(JSON.parse(turn?.handed ?? '[]')).toEqual([
      { repo: 'o/r', number: 8, kind: 'comment', id: 'c-8', postedAt: at(1) },
    ]);
  });
});

describe('re-evaluation and the journal', () => {
  it('re-evaluates from current facts without repeating moves or journal entries', async () => {
    const ctx = await inReview();
    await ctx.ack(REV, 'T2');
    const before = await ctx.snapshot();

    ctx.restart();
    await ctx.tick();
    await ctx.tick();
    await ctx.ticket();
    await ctx.github();
    await ctx.spur();

    expect(await ctx.snapshot()).toEqual(before);
  });

  it('journals each move with its reason, readable by task.history', async () => {
    const ctx = await inReview();
    expect((await ctx.task()).last_change_at).toBe(ctx.at());
    await ctx.ack(REV, 'T2');
    await ctx.ret(REV, 'T2');
    await ctx.pr({ headSha: B });
    await ctx.ack(WORKER, 'T3');
    await ctx.submit(WORKER, 'T3', B);
    expect((await ctx.task()).last_change_at).toBe(ctx.at());
    await ctx.pr({ mergeable: 'conflicting' });
    expect((await ctx.task()).last_change_at).toBe(ctx.at());

    const moves = await ctx.store.db
      .selectFrom('event')
      .select('payload')
      .where('kind', '=', 'task_moved')
      .orderBy('id')
      .execute();
    const payloads = moves.map((row) =>
      eventPayloadSchemas.task_moved.parse(JSON.parse(row.payload)),
    );
    expect(payloads.map(({ from, to, reason, gate }) => [from, to, reason, gate])).toEqual([
      ['todo', 'dev', 'gate_passed', undefined],
      ['dev', 'review', 'gate_passed', undefined],
      ['review', 'dev', undefined, undefined],
      ['dev', 'review', 'gate_passed', undefined],
      ['review', 'dev', 'gate_broken', ['conflict']],
    ]);
    const history = await ctx.history();
    expect(history.events.filter((event) => event.kind === 'task_moved')).toHaveLength(5);
    expect(
      history.events.filter((event) => event.kind === 'task_moved').map((event) => event.summary),
    ).toEqual([
      'Moved todo → dev: gate_passed',
      'Moved dev → review: gate_passed',
      'Moved review → dev',
      'Moved dev → review: gate_passed',
      'Moved review → dev: gate_broken (conflict)',
    ]);

    const shadow = await started({ mode: 'shadow' });
    expect((await shadow.history()).events).toContainEqual(
      expect.objectContaining({
        kind: 'task_shadow_moved',
        summary: 'Would move todo → dev (shadow mode): gate_passed',
      }),
    );
  });

  it('records the head a turn was opened on', async () => {
    const ctx = await inReview();
    const turns = await ctx.turns();
    expect(turns.map((turn) => turn.head_sha)).toEqual([null, A]);
    expect((await ctx.inbox(REV)).turns).toEqual([
      expect.objectContaining({ id: 'T2', head: A, column: 'review' }),
    ]);
  });
});

describe('turns', () => {
  it('hands the turn back with the failing reasons after a submit', async () => {
    const ctx = await inDev();
    await ctx.pr({
      draft: true,
      requiredChecks: [{ name: 'ci', state: 'failure', completedAt: at(0) }],
    });
    expect(await ctx.openTurn()).toMatchObject({ id: 'T1' });
    await ctx.submit(WORKER, 'T1', A);
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: pr_draft, checks_red'));
    expect((await ctx.turns())[0]).toMatchObject({ closed_reason: 'submitted' });
  });

  it('gives no wrap-up turn without a live agent executor', async () => {
    const ctx = await inReview();
    await ctx.spur('ended');
    await ctx.pr({ state: 'merged' });
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
    expect(await ctx.openTurn()).toBeNull();
    expect(
      await ctx.store.db
        .selectFrom('operator_item')
        .selectAll()
        .where('cleared_at', 'is', null)
        .execute(),
    ).toEqual([]);
  });

  it('opens an entry turn for a reactivated task whose turn was archived', async () => {
    const ctx = await inReview();
    const epoch = (await ctx.task()).column_epoch;
    await scanTransaction(
      ctx.store,
      boardConfig(),
      async (trx) => {
        const task = await trx.selectFrom('task').selectAll().executeTakeFirstOrThrow();
        await archiveTask(trx, { task, reason: 'out_of_filter', actor: 'system', at: ctx.at() });
      },
      { now: () => Date.parse(ctx.at()) },
    );
    expect((await ctx.turns())[1]).toMatchObject({ id: 2, closed_reason: 'archived' });

    await ctx.ticket();
    expect((await ctx.task()).membership).toBe('active');
    expect(await ctx.openTurn()).toMatchObject({ id: 'T3', column: 'review' });
    expect((await ctx.turns())[2]).toMatchObject({ column: 'review', epoch, seq: 2 });
  });

  it('opens an entry turn on the next tick for a task re-added after its archive was consumed', async () => {
    const ctx = await inReview();
    const epoch = (await ctx.task()).column_epoch;
    await ctx.archive();
    await ctx.tick();
    expect((await ctx.turns())[1]).toMatchObject({ id: 2, closed_reason: 'archived' });
    await ctx.github();
    await ctx.tick();

    await ctx.add();
    expect((await ctx.task()).membership).toBe('active');
    await ctx.tick();
    expect(await ctx.openTurn()).toMatchObject({ id: 'T3', column: 'review' });
    expect((await ctx.turns())[2]).toMatchObject({ column: 'review', epoch, seq: 2 });
  });

  it('reroutes an untaken operator turn to a worker that links', async () => {
    const comment = (id: string, minute: number) => ({
      kind: 'comment' as const,
      id,
      author: { login: EXTERNAL, type: 'user' as const },
      postedAt: at(minute),
    });
    const handed = (id: string, minute: number) => ({
      repo: 'o/r',
      number: 7,
      kind: 'comment',
      id,
      postedAt: at(minute),
    });
    const ctx = await started({}, 'none');
    await ctx.pr({ feedback: [comment('c-1', 1)] });
    expect((await ctx.task()).column).toBe('dev');
    const operatorTurn = await ctx.openTurn();
    expect(operatorTurn).toEqual(
      turnOf('dev', 'operator', 'dev: external_comments, no_submit_on_head'),
    );
    expect(JSON.parse(operatorTurn?.handed ?? '[]')).toEqual([handed('c-1', 1)]);
    await ctx.pr({ feedback: [comment('c-1', 1), comment('c-2', 2)] });

    await ctx.spur('live');
    expect((await ctx.turns())[0]).toMatchObject({ id: 1, closed_reason: 'rerouted' });
    const workerTurn = await ctx.openTurn();
    expect(workerTurn).toEqual(
      turnOf('dev', 'worker', 'dev: external_comments, no_submit_on_head'),
    );
    expect(JSON.parse(workerTurn?.handed ?? '[]')).toEqual([handed('c-1', 1), handed('c-2', 2)]);
    expect(
      await ctx.store.db.selectFrom('operator_item').select(['item_key', 'cleared_at']).execute(),
    ).toEqual([{ item_key: 'turn:1', cleared_at: expect.any(String) as unknown }]);
  });
  it('task.get shows the unclosed turn, unacked then acked', async () => {
    const ctx = await started();
    const opened = ctx.at();
    const unacked = await ctx.get();
    expect(unacked.turn).toEqual({
      id: 'T1',
      column: 'dev',
      addressee: 'worker',
      at: opened,
      taken: null,
      handed: [],
      closed: null,
    });
    expect(unacked).not.toHaveProperty('turns');

    await ctx.ack(WORKER, 'T1');
    expect((await ctx.get()).turn).toMatchObject({
      id: 'T1',
      at: opened,
      taken: { by: WORKER, at: ctx.at() },
      closed: null,
    });

    await ctx.pr();
    await ctx.submit(WORKER, 'T1', A);
    await ctx.archive();
    expect((await ctx.get()).turn).toBeNull();
  });

  it('task.get, inbox and why show the same handed entries', async () => {
    const ctx = await inDev();
    const links = {
      url: 'https://github.com/o/r/pull/7#pullrequestreview-1',
      editedAt: at(2),
      comments: [
        { id: 'rc-1', url: 'https://github.com/o/r/pull/7#discussion_r1', threadId: 'PRRT_1' },
      ],
    };
    await ctx.pr({
      feedback: [
        {
          kind: 'review',
          id: 'r-1',
          author: { login: EXTERNAL, type: 'user' },
          postedAt: at(1),
          state: 'changes_requested',
          ...links,
        },
      ],
    });
    await ctx.submit(WORKER, 'T1', A);
    await ctx.ack(WORKER, 'T2');
    const expected = [
      { repo: 'o/r', number: 7, kind: 'review', id: 'r-1', postedAt: at(1), ...links },
    ];

    expect((await ctx.get()).turn).toMatchObject({ id: 'T2', handed: expected });
    expect((await ctx.inbox(WORKER)).turns).toEqual([
      expect.objectContaining({ id: 'T2', handed: expected }),
    ]);
    expect((await ctx.why()).turn).toMatchObject({ id: 'T2', handed: expected });
  });

  it('task.get detail lists closed turns with their outcome, newest first, at most five', async () => {
    const ctx = await inReview();
    await ctx.ack(REV, 'T2');
    await ctx.ret(REV, 'T2');
    const returned = await ctx.get(true);
    expect(returned.turns?.map((turn) => [turn.id, turn.closed?.outcome])).toEqual([
      ['T2', 'returned'],
      ['T1', 'submitted'],
    ]);
    expect(returned.turn).toMatchObject({
      column: 'dev',
      closed: null,
      returned: { by: REV, from: 'review', turn: 'T2' },
    });
    expect(returned.turns?.map((turn) => turn.id)).not.toContain(returned.turn?.id);
    for (const turn of returned.turns ?? []) expect(turn).not.toHaveProperty('returned');

    const fresh = board();
    await fresh.ticket();
    const { id } = await fresh.task();
    const at = fresh.at();
    await fresh.store.db
      .insertInto('turn')
      .values(
        Array.from({ length: 7 }, (_, index) => ({
          task_id: id,
          column: 'dev' as const,
          epoch: 0,
          seq: index + 1,
          role: 'worker' as const,
          reason: 'dev: no_pr',
          handed: '[]',
          acked_by: null,
          acked_at: null,
          closed_at: at,
          closed_reason: 'moved' as const,
          created_at: at,
          head_sha: null,
        })),
      )
      .execute();
    const detail = await fresh.get(true);
    expect(detail.turn).toBeNull();
    expect(detail.turns?.map((turn) => turn.id)).toEqual(['T7', 'T6', 'T5', 'T4', 'T3']);
  });
});

describe('blindness', () => {
  it('draws no conclusion while GitHub is blind', async () => {
    const ctx = await inDev();
    await ctx.blind(GITHUB, true);
    await ctx.submit(WORKER, 'T1', A);
    await ctx.tick();
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toBeNull();

    await ctx.blind(GITHUB, false);
    expect((await ctx.task()).column).toBe('review');
    expect(await ctx.openTurn()).toMatchObject({ column: 'review' });
  });

  it('holds a task before the first complete poll since start', async () => {
    const ctx = await inDev();
    ctx.restart();
    await ctx.spur();
    await ctx.submit(WORKER, 'T1', A);
    expect((await ctx.task()).column).toBe('dev');
    await ctx.github(false);
    expect((await ctx.task()).column).toBe('dev');

    await ctx.github();
    expect((await ctx.task()).column).toBe('review');
  });

  it('defers a worker turn while Spur is blind', async () => {
    const ctx = await inReview();
    await ctx.ack(REV, 'T2');
    await ctx.blind('spur', true);
    await ctx.ret(REV, 'T2');
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toBeNull();

    await ctx.blind('spur', false);
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: no_submit_on_head'));
  });
});

/** The reviewer takes its turn and returns the task. */
async function cycle(ctx: Board) {
  const review = await ctx.openTurn();
  await ctx.ack(REV, review?.id ?? '');
  await ctx.ret(REV, review?.id ?? '');
}

/** The worker takes its Dev turn, pushes `head` and submits it. */
async function resubmit(ctx: Board, head: string) {
  const dev = await ctx.openTurn();
  await ctx.ack(WORKER, dev?.id ?? '');
  await ctx.pr({ headSha: head });
  await ctx.submit(WORKER, dev?.id ?? '', head);
}

const itemsOf = (ctx: Board, kind: 'cycle_limit' | 'course_check') =>
  ctx.store.db
    .selectFrom('operator_item')
    .select(['id', 'item_key', 'cleared_at', 'block_id'])
    .where('kind', '=', kind)
    .orderBy('id')
    .execute();

/** The block of the task's one active course-check item. */
async function courseBlock(ctx: Board) {
  const items = (await itemsOf(ctx, 'course_check')).filter((item) => item.cleared_at === null);
  expect(items).toHaveLength(1);
  return ctx.store.db
    .selectFrom('block')
    .selectAll()
    .where('id', '=', items[0]?.block_id ?? 0)
    .executeTakeFirstOrThrow();
}

describe('cycle limit', () => {
  it('raises one operator block per limit, holds the task and resets on its close', async () => {
    // Four counted returns: the course check is off so only the cycle limit stops the task.
    const ctx = await inReview({ cycleLimit: 2, courseCheck: 0 });
    await cycle(ctx);
    expect(await itemsOf(ctx, 'cycle_limit')).toEqual([]);
    await resubmit(ctx, B);
    await cycle(ctx);

    const [item] = await itemsOf(ctx, 'cycle_limit');
    expect(await itemsOf(ctx, 'cycle_limit')).toEqual([
      {
        id: expect.any(Number) as unknown,
        item_key: 'cycle-limit:1:review',
        cleared_at: null,
        block_id: expect.any(Number) as unknown,
      },
    ]);
    expect(
      await ctx.store.db
        .selectFrom('block')
        .select('type')
        .where('id', '=', item?.block_id ?? 0)
        .execute(),
    ).toHaveLength(1);
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toBeNull();
    expect((await ctx.why()).heldBy).toEqual([`B${String(item?.block_id)}`]);

    await ctx.pr({ headSha: C });
    await ctx.tick();
    expect(await ctx.openTurn()).toBeNull();

    await ctx.closeItem(`I${String(item?.id)}`);
    expect(await ctx.openTurn()).toBeNull();
    await ctx.tick();
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: no_submit_on_head'));

    await resubmit(ctx, C);
    await cycle(ctx);
    expect(await itemsOf(ctx, 'cycle_limit')).toHaveLength(1);
    await resubmit(ctx, A);
    await cycle(ctx);
    expect(await itemsOf(ctx, 'cycle_limit')).toEqual([
      expect.objectContaining({ cleared_at: expect.any(String) as unknown }),
      expect.objectContaining({ cleared_at: null }),
    ]);
  });

  it('does not count conflict, red CI or draft returns', async () => {
    const ctx = await inReview({ cycleLimit: 1 });
    await ctx.pr({ mergeable: 'conflicting' });
    expect((await ctx.task()).column).toBe('dev');
    await ctx.pr({ mergeable: 'mergeable', headSha: B });
    await resubmit(ctx, B);
    expect((await ctx.task()).column).toBe('review');

    await ctx.pr({ requiredChecks: [{ name: 'ci', state: 'failure', completedAt: at(0) }] });
    expect((await ctx.task()).column).toBe('dev');
    await ctx.pr({ requiredChecks: [{ name: 'ci', state: 'success', completedAt: at(0) }] });
    await resubmit(ctx, C);
    expect((await ctx.task()).column).toBe('review');

    await ctx.pr({ draft: true });
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.moves()).filter((move) => move.reason === 'gate_broken')).toHaveLength(3);
    expect(await itemsOf(ctx, 'cycle_limit')).toEqual([]);
    expect(await ctx.openTurn()).toMatchObject({ column: 'dev' });
  });
});

describe('course check', () => {
  const NOTE = 'Split the parser change out and finish the empty-list case first.';

  /** Three counted returns from Review, the worker resubmitting B and then `third`. */
  async function threeReturns(ctx: Board, third = C) {
    await cycle(ctx);
    await resubmit(ctx, B);
    await cycle(ctx);
    await resubmit(ctx, third);
    await cycle(ctx);
  }

  it('asks the curator on the third counted return instead of a Dev turn', async () => {
    const ctx = await inReview({ curator: true });
    await cycle(ctx);
    await resubmit(ctx, B);
    await cycle(ctx);
    await resubmit(ctx, C);
    expect(await itemsOf(ctx, 'course_check')).toEqual([]);
    await cycle(ctx);

    expect(await itemsOf(ctx, 'course_check')).toEqual([
      {
        id: expect.any(Number) as unknown,
        item_key: 'course-check:1:review',
        cleared_at: null,
        block_id: expect.any(Number) as unknown,
      },
    ]);
    expect(await itemsOf(ctx, 'cycle_limit')).toEqual([]);
    const block = await courseBlock(ctx);
    expect(block).toMatchObject({
      type: 'needs_input',
      author: 'system',
      addressee_role: 'curator',
      state: 'open',
    });
    expect(block.reason).toContain('course check: 3 returns to Dev from review');
    expect(block.reason).toContain('Counted rounds:');
    expect(block.reason).toContain('- return to Dev from review on aaaaaaa');
    expect(block.reason).toContain('- return to Dev from review on bbbbbbb');
    expect(block.reason).toContain('- return to Dev from review on ccccccc (current head)');
    expect(block.reason).toContain('by rev/rev-1 on');
    // The submits that answered the first two returns closed their blocks; only the third stays.
    expect(block.reason).toContain('on ccccccc (current head): Handle the empty list.');
    // Counted rounds name every head; the findings section names the open block's head alone.
    const findings = block.reason.slice(block.reason.indexOf('Open findings:'));
    expect(findings).not.toContain('on aaaaaaa');
    expect(findings).not.toContain('on bbbbbbb');
    expect(block.reason).toContain('PR: https://github.com/o/r/pull/7');
    expect(block.reason).toContain('Issue: https://github.com/o/r/issues/9');
    expect(block.reason.split('\n').at(-3)).toBe(
      "To you, the recipient: the last line guides the worker. To clarify the task's goal or setup, answer this question; your answer reaches the worker as a task comment.",
    );
    expect(block.reason.split('\n').at(-2)).toBe('');
    expect(block.reason.split('\n').at(-1)).toBe(
      "Repeated mechanism: fix its class once, one table test. Code a finding only if it breaks the task's goal in its target setup or regresses the release, whatever its severity; else PR Risk with a thread reply, no code. Unclear scope: `board ask` first.",
    );
    expect(block.reason).not.toContain('P0/P1');
    expect(block.reason).not.toContain('user-visible');
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toBeNull();
    expect((await ctx.why()).holds).toContain('cycle_limit');
    expect((await ctx.why()).heldBy).toEqual([`B${String(block.id)}`]);

    // The hold lasts across ticks and new heads; a repeated return opens no second block.
    await ctx.pr({ headSha: A });
    await ctx.tick();
    expect(await ctx.openTurn()).toBeNull();
    expect(await itemsOf(ctx, 'course_check')).toHaveLength(1);
  });

  it('lists a changes-requested reviewer with the short commit', async () => {
    const ctx = await inReview({ curator: true });
    await cycle(ctx);
    await resubmit(ctx, C);
    await cycle(ctx);
    await resubmit(ctx, B);
    await ctx.pr({
      reviews: [
        { reviewer: EXTERNAL, state: 'changes_requested', commitSha: B, submittedAt: at(0) },
        { reviewer: 'someone', state: 'approved', commitSha: B, submittedAt: at(0) },
      ],
      reviewThreads: [{ resolved: false }, { resolved: true }],
    });
    await cycle(ctx);

    const { reason } = await courseBlock(ctx);
    expect(reason).toContain('- reviewer requested changes on bbbbbbb (current head)');
    expect(reason).not.toContain('someone');
    expect(reason).toContain('Unresolved review threads: 1');
  });

  it('the curator answer resumes Dev with the note and resets only the course count', async () => {
    const ctx = await inReview({ curator: true });
    await threeReturns(ctx);
    const block = await courseBlock(ctx);

    await ctx.answer(CUR, `B${String(block.id)}`, NOTE);
    expect(await ctx.openTurn()).toBeNull();
    await ctx.tick();
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: no_submit_on_head'));
    expect(await ctx.why()).not.toHaveProperty('heldBy');
    const { comments } = await ctx.inbox(WORKER);
    expect(comments).toEqual(
      expect.arrayContaining([expect.objectContaining({ block: null, text: NOTE, author: CUR })]),
    );
    expect((await itemsOf(ctx, 'course_check'))[0]?.cleared_at).toEqual(expect.any(String));

    const active = async () =>
      (await itemsOf(ctx, 'course_check')).map((item) => item.cleared_at === null);
    await resubmit(ctx, A);
    await cycle(ctx);
    expect(await active()).toEqual([false]);
    await resubmit(ctx, B);
    await cycle(ctx);
    expect(await active()).toEqual([false]);
    await resubmit(ctx, C);
    await cycle(ctx);
    expect(await active()).toEqual([false, true]);
    expect(await itemsOf(ctx, 'cycle_limit')).toEqual([]);
  });

  it('a curator answer with a note forwards the answer, not the note', async () => {
    const ctx = await inReview({ curator: true });
    await threeReturns(ctx);
    const block = await courseBlock(ctx);

    await ctx.answer(CUR, `B${String(block.id)}`, NOTE, 'Asked the operator first.');
    const forwarded = (await ctx.inbox(WORKER)).comments.filter((c) => c.block === null);
    expect(forwarded).toEqual([expect.objectContaining({ text: NOTE, author: CUR })]);
  });

  it('cycleLimit keeps counting after a curator answer', async () => {
    const ctx = await inReview({ curator: true, cycleLimit: 4, courseCheck: 3 });
    await threeReturns(ctx);
    const block = await courseBlock(ctx);
    await ctx.answer(CUR, `B${String(block.id)}`, NOTE);
    await ctx.tick();
    await resubmit(ctx, A);
    await cycle(ctx);

    const [limit] = await itemsOf(ctx, 'cycle_limit');
    expect(limit).toMatchObject({ item_key: 'cycle-limit:1:review', cleared_at: null });
    expect(
      await ctx.store.db
        .selectFrom('block')
        .select(['addressee_role', 'author'])
        .where('id', '=', limit?.block_id ?? 0)
        .executeTakeFirst(),
    ).toEqual({ addressee_role: 'operator', author: 'system' });
    expect((await itemsOf(ctx, 'course_check')).map((item) => item.cleared_at === null)).toEqual([
      false,
    ]);
    expect(await ctx.openTurn()).toBeNull();
  });

  it('cycleLimit wins when both are reached', async () => {
    const ctx = await inReview({ curator: true, cycleLimit: 3, courseCheck: 3 });
    await threeReturns(ctx);
    expect(await itemsOf(ctx, 'cycle_limit')).toHaveLength(1);
    expect(await itemsOf(ctx, 'course_check')).toEqual([]);
    expect(await ctx.openTurn()).toBeNull();
  });

  it('a cycle-limit clear does not reset the course count', async () => {
    const ctx = await inReview({ curator: true, cycleLimit: 2, courseCheck: 3 });
    await cycle(ctx);
    await resubmit(ctx, B);
    await cycle(ctx);
    const [limit] = await itemsOf(ctx, 'cycle_limit');
    expect(await itemsOf(ctx, 'course_check')).toEqual([]);
    await ctx.closeItem(`I${String(limit?.id)}`);
    await ctx.tick();
    await resubmit(ctx, C);
    await cycle(ctx);

    expect((await itemsOf(ctx, 'cycle_limit')).map((item) => item.cleared_at === null)).toEqual([
      false,
    ]);
    expect(await itemsOf(ctx, 'course_check')).toEqual([
      expect.objectContaining({ item_key: 'course-check:1:review', cleared_at: null }),
    ]);
    expect(await ctx.openTurn()).toBeNull();
  });

  it('courseCheck 0 turns the check off', async () => {
    const ctx = await inReview({ curator: true, courseCheck: 0 });
    for (const head of [B, C, A, B]) {
      await cycle(ctx);
      expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: no_submit_on_head'));
      await resubmit(ctx, head);
    }
    expect((await ctx.moves()).filter((move) => move.to === 'dev' && move.block)).toHaveLength(4);
    expect(await itemsOf(ctx, 'course_check')).toEqual([]);
  });

  it('without a curator the operator gets the block and its thread reply resumes Dev', async () => {
    const ctx = await inReview();
    await threeReturns(ctx);
    const block = await courseBlock(ctx);
    expect(block.addressee_role).toBe('operator');
    expect(await opens(ctx, block.id)).toBe(1);

    await ctx.reply(`B${String(block.id)}`, NOTE);
    expect((await itemsOf(ctx, 'course_check'))[0]?.cleared_at).toEqual(expect.any(String));
    await ctx.tick();
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: no_submit_on_head'));
    expect((await ctx.inbox(WORKER)).comments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ block: null, text: NOTE, author: 'operator' }),
      ]),
    );
  });

  it('the curator closing the course block with a reason resumes Dev with the reason', async () => {
    const ctx = await inReview({ curator: true });
    await threeReturns(ctx);
    const block = await courseBlock(ctx);
    const reason = 'The course is fine: the reviewer asks for the same fix each time.';

    await ctx.unblock(CUR, `B${String(block.id)}`, reason);
    expect((await itemsOf(ctx, 'course_check'))[0]?.cleared_at).toEqual(expect.any(String));
    await ctx.tick();
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: no_submit_on_head'));
    const notes = (await ctx.inbox(WORKER)).comments.filter((comment) => comment.block === null);
    expect(notes).toEqual([expect.objectContaining({ text: reason, author: CUR })]);
  });

  it('the curator escalates the course block to the operator, whose reply resumes Dev', async () => {
    const ctx = await inReview({ curator: true });
    await threeReturns(ctx);
    const block = await courseBlock(ctx);
    expect(await opens(ctx, block.id)).toBe(0);

    await ctx.escalate(CUR, `B${String(block.id)}`);
    expect(await courseBlock(ctx)).toMatchObject({ addressee_role: 'operator', state: 'open' });
    expect(await opens(ctx, block.id)).toBe(1);
    await ctx.tick();
    expect(await ctx.openTurn()).toBeNull();
    expect((await itemsOf(ctx, 'course_check'))[0]?.cleared_at).toBeNull();

    await ctx.reply(`B${String(block.id)}`, NOTE);
    await ctx.tick();
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: no_submit_on_head'));
    const notes = (await ctx.inbox(WORKER)).comments.filter((comment) => comment.block === null);
    expect(notes).toEqual([expect.objectContaining({ text: NOTE, author: 'operator' })]);
    expect((await itemsOf(ctx, 'course_check'))[0]?.cleared_at).toEqual(expect.any(String));
  });

  it('an edit of the operator Slack answer reaches the forwarded note', async () => {
    const ctx = await inReview();
    await threeReturns(ctx);
    const block = await courseBlock(ctx);
    await ctx.reply(`B${String(block.id)}`, NOTE);
    const answer = await ctx.store.db
      .selectFrom('comment')
      .select('id')
      .where('block_id', '=', block.id)
      .where('author', '=', 'operator')
      .executeTakeFirstOrThrow();
    const corrected = `${NOTE} Accept the slow path as a known limit.`;

    await ctx.editReply(answer.id, corrected);
    await ctx.tick();
    const notes = (await ctx.inbox(WORKER)).comments.filter((comment) => comment.block === null);
    expect(notes).toEqual([expect.objectContaining({ text: corrected, author: 'operator' })]);
  });

  it('a curator comment.edit of its answer reaches the forwarded note, even once acked', async () => {
    const ctx = await inReview({ curator: true });
    await threeReturns(ctx);
    const block = await courseBlock(ctx);
    const { comment } = await ctx.answer(CUR, `B${String(block.id)}`, NOTE);
    await ctx.tick();
    const [note] = (await ctx.inbox(WORKER)).comments.filter((entry) => entry.block === null);
    expect(note).toEqual(expect.objectContaining({ text: NOTE, author: CUR }));
    await ctx.ackComment(WORKER, note?.id ?? '', note?.revision ?? 1);
    expect((await ctx.inbox(WORKER)).comments.filter((entry) => entry.block === null)).toEqual([]);

    const corrected = `${NOTE} Accept the slow path as a known limit.`;
    await ctx.editComment(CUR, comment.id, corrected);
    const notes = (await ctx.inbox(WORKER)).comments.filter((entry) => entry.block === null);
    expect(notes).toEqual([
      expect.objectContaining({ id: note?.id, text: corrected, author: CUR }),
    ]);
  });

  it('courseCheckTo the column orchestrator asks it, and its answer resumes Dev', async () => {
    const ctx = await inReview({ curator: true, courseCheckTo: 'rev' });
    await threeReturns(ctx);
    const block = await courseBlock(ctx);
    expect(block.addressee_role).toBe('orchestrator:review');
    expect(await opens(ctx, block.id)).toBe(0);

    await ctx.answer(REV, `B${String(block.id)}`, NOTE);
    expect((await itemsOf(ctx, 'course_check'))[0]?.cleared_at).toEqual(expect.any(String));
    await ctx.tick();
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: no_submit_on_head'));
    const notes = (await ctx.inbox(WORKER)).comments.filter((comment) => comment.block === null);
    expect(notes).toEqual([expect.objectContaining({ text: NOTE, author: REV })]);
  });

  it('courseCheckTo operator asks the operator even with a curator', async () => {
    const ctx = await inReview({ curator: true, courseCheckTo: 'operator' });
    await threeReturns(ctx);
    const block = await courseBlock(ctx);
    expect(block.addressee_role).toBe('operator');
    expect(await opens(ctx, block.id)).toBe(1);
  });

  it('courseCheckTo the orchestrator of another column asks that column', async () => {
    const ctx = await inReview({ curator: true, courseCheckTo: 'coord' });
    await threeReturns(ctx);
    const block = await courseBlock(ctx);
    expect(block.addressee_role).toBe('orchestrator:product-review');

    await expect(ctx.answer(CUR, `B${String(block.id)}`, NOTE)).rejects.toMatchObject({
      code: 'forbidden',
    });
    await ctx.answer(COORD, `B${String(block.id)}`, NOTE);
    expect((await itemsOf(ctx, 'course_check'))[0]?.cleared_at).toEqual(expect.any(String));
  });

  it('with courseCheckTo set the cycle-limit block still goes to the operator', async () => {
    const ctx = await inReview({ courseCheckTo: 'rev', cycleLimit: 3, courseCheck: 3 });
    await threeReturns(ctx);
    const [limit] = await itemsOf(ctx, 'cycle_limit');
    expect(
      await ctx.store.db
        .selectFrom('block')
        .select('addressee_role')
        .where('id', '=', limit?.block_id ?? 0)
        .executeTakeFirst(),
    ).toEqual({ addressee_role: 'operator' });
    expect(await itemsOf(ctx, 'course_check')).toEqual([]);
  });

  it('an orchestrator course block moves to the operator once its session is gone', async () => {
    const ctx = await inReview({ curator: true, courseCheckTo: 'coord' });
    await threeReturns(ctx);
    const block = await courseBlock(ctx);
    const ref = `B${String(block.id)}`;
    expect(block.addressee_role).toBe('orchestrator:product-review');

    // A live but busy conductor is not rung, and the block waits for it.
    await ctx.ring();
    expect((await courseBlock(ctx)).addressee_role).toBe('orchestrator:product-review');
    expect(await ctx.events('block_escalated')).toEqual([]);

    await ctx.spur('live', true, ['coord-1']);
    await ctx.ring();
    expect((await courseBlock(ctx)).addressee_role).toBe('operator');
    expect((await ctx.events('block_escalated')).map((event) => event.payload)).toEqual([
      {
        block: ref,
        from: 'orchestrator:product-review',
        to: 'operator',
        reason: 'no live orchestrator session',
      },
    ]);
    expect(await opens(ctx, block.id)).toBe(1);
    expect((await itemsOf(ctx, 'course_check'))[0]?.cleared_at).toBeNull();

    await ctx.reply(ref, NOTE);
    expect((await itemsOf(ctx, 'course_check'))[0]?.cleared_at).toEqual(expect.any(String));
    await ctx.tick();
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: no_submit_on_head'));
  });
});

/** A change request by `reviewer` on `head` in Dev, dated a second after the last step. */
async function devRound(
  ctx: Board,
  head: string,
  reviewer = EXTERNAL,
  type: 'user' | 'bot' = 'user',
): Promise<void> {
  ctx.wait(1_000);
  const submittedAt = ctx.at();
  const facts = ctx.facts();
  await ctx.pr({
    headSha: head,
    reviews: [
      ...(facts?.reviews ?? []).filter((review) => review.reviewer !== reviewer),
      { reviewer, state: 'changes_requested', commitSha: head, submittedAt },
    ],
    feedback: [
      ...(facts?.feedback ?? []),
      {
        kind: 'review',
        id: `r-${reviewer}-${submittedAt}`,
        author: { login: reviewer, type },
        postedAt: submittedAt,
      },
    ],
  });
}

/** An external change request on `head` that returns the task from Review or later. */
const externalReturn = (ctx: Board, head: string) => devRound(ctx, head);

/** The payloads of the task's `external_round` events. */
const rounds = async (ctx: Board) =>
  (await ctx.events('external_round')).map((event) => event.payload);

/** The rounds recorded on `heads`, by the external reviewer. */
const roundsOn = (...heads: string[]) =>
  heads.map((head) => ({ repo: 'o/r', pr: 7, head, reviewer: EXTERNAL }));

describe('external change-request rounds', () => {
  const NOTE = 'Fix the parser once and cover its variants with one table test.';

  const openKeys = async (ctx: Board) =>
    (
      await ctx.store.db
        .selectFrom('operator_item')
        .select('item_key')
        .where('cleared_at', 'is', null)
        .orderBy('id')
        .execute()
    ).map((item) => item.item_key);

  it.each([
    { name: 'the earlier request wins', gap: 1_000, winner: 'zed', loser: 'amy' },
    { name: 'the lower login wins a tie', gap: 0, winner: 'amy', loser: 'zed' },
  ])(
    'several requests on one head in one poll make one round: $name',
    async ({ gap, winner, loser }) => {
      const ctx = await inDev({ externalReview: true });
      ctx.wait(1_000);
      const first = ctx.at();
      ctx.wait(gap);
      const second = ctx.at();
      // The loser is listed first, so only the sort picks the winner.
      const requests = [
        { reviewer: loser, submittedAt: second },
        { reviewer: winner, submittedAt: first },
      ];
      await ctx.pr({
        headSha: B,
        reviews: requests.map(({ reviewer, submittedAt }) => ({
          reviewer,
          state: 'changes_requested' as const,
          commitSha: B,
          submittedAt,
        })),
        feedback: requests.map(({ reviewer, submittedAt }) => ({
          kind: 'review' as const,
          id: `r-${reviewer}`,
          author: { login: reviewer, type: 'user' as const },
          postedAt: submittedAt,
        })),
      });
      expect(await rounds(ctx)).toEqual([{ repo: 'o/r', pr: 7, head: B, reviewer: winner }]);
    },
  );

  it.each([
    {
      name: 'a second return on one head',
      setup: async (ctx: Board) => {
        await externalReturn(ctx, A);
        await resubmit(ctx, A);
        await externalReturn(ctx, A);
      },
      start: inReview,
      cycle: 2,
      heads: [C],
      summary: '1 return for external comments, 1 change request on a new head',
      listed: 1,
    },
    {
      name: 'a return on the head of a Dev round',
      setup: async (ctx: Board) => {
        await devRound(ctx, B);
        // The first submit hands the change request over; the second reaches Review.
        await resubmit(ctx, B);
        await resubmit(ctx, B);
        expect((await ctx.task()).column).toBe('review');
        await externalReturn(ctx, B);
      },
      start: inDev,
      cycle: 1,
      heads: [B, C],
      summary: '2 change requests on new heads',
      listed: 0,
    },
  ])(
    'a head External Review already counted counts once: $name',
    async ({ setup, start, cycle: returns, heads, summary, listed }) => {
      const options = { externalReview: true, curator: true, externalCourseCheck: 2 };
      const ctx = await start(options);
      await setup(ctx);
      expect((await ctx.task()).column).toBe('dev');
      expect(await returnCounts(ctx.store.db, 1, 'review', project(options))).toEqual({
        cycle: returns,
        course: 0,
      });
      expect(
        (await returnCounts(ctx.store.db, 1, 'external-review', project(options))).course,
      ).toBe(1);
      expect(await openKeys(ctx)).toEqual([]);

      await devRound(ctx, C);
      expect(await rounds(ctx)).toEqual(roundsOn(...heads));
      const { reason } = await courseBlock(ctx);
      expect(reason).toContain(`2 external review rounds since the last check: ${summary}`);
      expect(reason.split('\n').filter((line) => line.startsWith('- return to Dev'))).toHaveLength(
        listed,
      );
    },
  );

  it.each([
    { name: 'after a restart, before the first complete poll', restart: true, blind: false },
    { name: 'while the poll reports the source blind', restart: false, blind: true },
  ])('a GitHub poll seen blind records no round: $name', async ({ restart, blind }) => {
    const options = { externalReview: true };
    const ctx = await inDev(options);
    if (restart) ctx.restart(options);
    ctx.wait(1_000);
    const submittedAt = ctx.at();
    await ctx.pr(
      {
        headSha: B,
        reviews: [{ reviewer: EXTERNAL, state: 'changes_requested', commitSha: B, submittedAt }],
        feedback: [
          {
            kind: 'review',
            id: 'r-partial',
            author: { login: EXTERNAL, type: 'user' },
            postedAt: submittedAt,
          },
        ],
      },
      false,
      undefined,
      blind,
    );
    expect(await rounds(ctx)).toEqual([]);

    await ctx.github();
    expect(await rounds(ctx)).toEqual(roundsOn(B));
  });

  it.each([
    {
      name: 'a push in the same poll does not take the reviewed head',
      act: async (ctx: Board) => {
        ctx.wait(1_000);
        const submittedAt = ctx.at();
        await ctx.pr({
          headSha: B,
          reviews: [{ reviewer: EXTERNAL, state: 'changes_requested', commitSha: A, submittedAt }],
          feedback: [
            {
              kind: 'review',
              id: 'r-on-a',
              author: { login: EXTERNAL, type: 'user' },
              postedAt: submittedAt,
            },
          ],
        });
        expect((await ctx.events('head_moved')).at(-1)?.payload).toMatchObject({ from: A, to: B });
      },
      course: 1,
      heads: [B],
    },
    {
      name: 'a changed closed PR in the same poll does not hide the active PR',
      act: async (ctx: Board) => {
        await ctx.pr({
          number: 8,
          url: 'https://github.com/o/r/pull/8',
          headSha: C,
          state: 'closed',
        });
        ctx.wait(1_000);
        const submittedAt = ctx.at();
        await ctx.prsPoll(
          {
            number: 7,
            headSha: B,
            reviews: [
              { reviewer: EXTERNAL, state: 'changes_requested', commitSha: A, submittedAt },
            ],
            feedback: [
              {
                kind: 'review',
                id: 'r-on-a',
                author: { login: EXTERNAL, type: 'user' },
                postedAt: submittedAt,
              },
            ],
          },
          { number: 8, title: 'o/r#9 closed follow-up' },
        );
        const changed = await ctx.events('pr_facts_changed');
        expect(changed.at(-1)?.payload).toMatchObject({ facts: { number: 8 } });
      },
      course: 1,
      heads: [B],
    },
    {
      name: 'a correction into Review bounces on the request it did not hand over',
      act: async (ctx: Board) => {
        await ctx.move('dev');
        await devRound(ctx, A);
        await ctx.pr({ headSha: B });
        await ctx.move('review');
        expect((await ctx.moves()).at(-1)?.gate).toContain('external_comments');
      },
      course: 1,
      heads: [A, B],
    },
    {
      name: 'a request from an earlier visit does not name a later return',
      act: async (ctx: Board) => {
        await externalReturn(ctx, A);
        await resubmit(ctx, B);
        ctx.wait(1_000);
        const postedAt = ctx.at();
        await ctx.pr({
          feedback: [
            ...(ctx.facts()?.feedback ?? []),
            { kind: 'comment', id: 'c-on-b', author: { login: EXTERNAL, type: 'user' }, postedAt },
          ],
        });
      },
      course: 2,
      heads: [],
    },
    {
      name: 'a replacement PR does not lend its head to a return on the old one',
      act: async (ctx: Board) => {
        await externalReturn(ctx, A);
        expect((await ctx.moves()).at(-1)).toMatchObject({ from: 'review', to: 'dev' });
        await ctx.prsPoll(
          { number: 8, url: 'https://github.com/o/r/pull/8', headSha: C, state: 'open' },
          { number: 7, state: 'closed' },
        );
        expect(ctx.facts()).toMatchObject({ number: 8, headSha: C });
      },
      course: 1,
      next: C,
      heads: [C],
      repr: { pr: 8 },
    },
  ])(
    'a return under External Review counts the head the change request was on: $name',
    async ({ act, course, heads, next = B, repr = {} }) => {
      const options = { externalReview: true, curator: true };
      const ctx = await inReview(options);
      await act(ctx);
      expect((await ctx.moves()).filter((move) => move.from === 'review').at(-1)).toMatchObject({
        to: 'dev',
      });
      expect(
        (await returnCounts(ctx.store.db, 1, 'external-review', project(options))).course,
      ).toBe(course);

      await devRound(ctx, next);
      expect(await rounds(ctx)).toEqual(roundsOn(...heads).map((round) => ({ ...round, ...repr })));
    },
  );

  /**
   * The reviewers mark head A unless their marks still stand, and External Review's orchestrator
   * returns the task.
   */
  async function externalExecutorReturn(ctx: Board) {
    for (const actor of [REV, COORD]) {
      if ((await ctx.task()).column === 'external-review') break;
      const turn = await ctx.openTurn();
      await ctx.ack(actor, turn?.id ?? '');
      await ctx.submit(actor, turn?.id ?? '', A);
    }
    expect((await ctx.task()).column).toBe('external-review');
    const turn = await ctx.openTurn();
    await ctx.ack(COORD, turn?.id ?? '');
    await ctx.ret(COORD, turn?.id ?? '');
    expect((await ctx.moves()).at(-1)).toMatchObject({ from: 'external-review', to: 'dev' });
  }

  it.each([
    {
      name: 'an executor return on a head a Dev round counted',
      start: async (options: Options) => {
        const ctx = await inDev(options);
        await devRound(ctx, A);
        // The first submit hands the change request over; the second reaches Review.
        await resubmit(ctx, A);
        await resubmit(ctx, A);
        return ctx;
      },
      returns: 1,
      course: 2,
      summary: '1 executor return, 1 change request on a new head',
    },
    {
      name: 'repeated executor returns on one head',
      start: inReview,
      returns: 2,
      course: 2,
      summary: '2 executor returns',
    },
  ])(
    'External Review executor returns count every time: $name',
    async ({ start, returns, course, summary }) => {
      const options = {
        externalReview: true,
        curator: true,
        externalOrchestrator: 'coord',
        externalCourseCheck: 2,
      };
      const ctx = await start(options);
      for (let index = 0; index < returns; index += 1) {
        if (index > 0) await resubmit(ctx, A);
        await externalExecutorReturn(ctx);
      }
      expect(await returnCounts(ctx.store.db, 1, 'external-review', project(options))).toEqual({
        cycle: returns,
        course,
      });
      // The course question names executor returns as such, never as external comments.
      const { reason } = await courseBlock(ctx);
      expect(reason).toContain(`2 external review rounds since the last check: ${summary}\n`);
      expect(
        reason.split('\n').filter((line) => line.startsWith('- return to Dev by')),
      ).toHaveLength(returns);
      expect(reason).toContain('- return to Dev by the external-review executor on aaaaaaa');
      expect(reason).not.toContain('external comments');
    },
  );

  /** One external-comments return opens Review's cycle limit with External Review's check due. */
  const deferredCheck = {
    externalReview: true,
    curator: true,
    cycleLimit: 1,
    externalCourseCheck: 1,
  };

  /** A merged #7, the task back in Dev with an open follow-up #8 on C, then returned from Review. */
  async function followUpReturned(): Promise<Board> {
    const ctx = await pastProductReview(deferredCheck);
    const mergedAt = new Date(Date.parse(ctx.at()) + 60_000).toISOString();
    await ctx.pr({ state: 'merged', mergedAt });
    // A ticket edit at or after the merge keeps it open, so work resumes in Dev (#775).
    await ctx.ticket('open', true, mergedAt);
    await ctx.ticket('open', true, mergedAt);
    expect((await ctx.task()).column).toBe('dev');
    await ctx.ack(WORKER, (await ctx.openTurn())?.id ?? '');
    await ctx.pr({ number: 8, url: 'https://github.com/o/r/pull/8', headSha: C, state: 'open' });
    await ctx.submit(WORKER, (await ctx.openTurn())?.id ?? '', C);
    expect((await ctx.task()).column).toBe('review');
    await externalReturn(ctx, C);
    return ctx;
  }

  it.each([
    {
      name: 'the active PR merges',
      start: async () => {
        const ctx = await inReview(deferredCheck);
        await externalReturn(ctx, A);
        return ctx;
      },
      finish: async (ctx: Board) => {
        await ctx.pr({ state: 'merged' });
        await ctx.ticket('closed');
      },
      column: 'done',
      checks: [],
    },
    {
      name: 'an earlier PR merged and the ticket closes under an open follow-up',
      start: followUpReturned,
      finish: (ctx: Board) => ctx.ticket('closed'),
      column: 'done',
      checks: [],
    },
    {
      name: 'nothing completes',
      start: async () => {
        const ctx = await inReview(deferredCheck);
        await externalReturn(ctx, A);
        return ctx;
      },
      finish: (ctx: Board) => ctx.tick(),
      column: 'dev',
      checks: ['course-check:1:external-review'],
    },
    {
      name: 'nothing completes while Spur is blind and a Dev orchestrator works Dev',
      start: async () => {
        const ctx = await started({ ...deferredCheck, devOrchestrator: 'coord' });
        const dev = await ctx.openTurn();
        await ctx.ack(COORD, dev?.id ?? '');
        await ctx.pr();
        await ctx.submit(COORD, dev?.id ?? '', A);
        expect((await ctx.task()).column).toBe('review');
        await externalReturn(ctx, A);
        return ctx;
      },
      // A Dev orchestrator's turn does not wait for Spur, so neither does the course check.
      finish: async (ctx: Board) => {
        await ctx.blind('spur', true);
        await ctx.tick();
        expect((await ctx.why()).holds).toContain('spur_blind');
      },
      column: 'dev',
      checks: ['source:spur', 'course-check:1:external-review'],
    },
    {
      name: 'nothing completes after an unresolved thread returns the task from External Review',
      start: async () => {
        const ctx = await pastProductReview({
          externalReview: true,
          curator: true,
          externalThreads: true,
          externalCycleLimit: 1,
          externalCourseCheck: 1,
        });
        expect((await ctx.task()).column).toBe('external-review');
        await ctx.pr({ reviewThreads: [{ resolved: false }] });
        return ctx;
      },
      finish: (ctx: Board) => ctx.tick(),
      column: 'dev',
      checks: ['course-check:1:external-review'],
      limitKey: 'cycle-limit:1:external-review',
    },
  ])(
    'completion wins over a deferred External Review check: $name',
    async ({ start, finish, column, checks, limitKey = 'cycle-limit:1:review' }) => {
      const ctx = await start();
      expect((await ctx.task()).column).toBe('dev');
      const [limit] = (await itemsOf(ctx, 'cycle_limit')).filter(
        (item) => item.cleared_at === null,
      );
      expect(limit?.item_key).toBe(limitKey);
      expect(await itemsOf(ctx, 'course_check')).toEqual([]);
      await ctx.closeItem(`I${String(limit?.id)}`);
      expect(await itemsOf(ctx, 'course_check')).toEqual([]);

      await finish(ctx);
      expect((await ctx.task()).column).toBe(column);
      expect(await openKeys(ctx)).toEqual(checks);
      // Cleared ones included: completion raises no check at all.
      if (column === 'done') expect(await itemsOf(ctx, 'course_check')).toEqual([]);
      if (column === 'dev') expect(await ctx.openTurn()).toBeNull();
    },
  );

  it.each([
    {
      name: 'the PR had merged',
      fresh: async (ctx: Board) => {
        await ctx.pr({ state: 'merged' });
        await ctx.ticket('closed');
      },
      column: 'done',
      checks: [],
    },
    {
      name: 'the PR is still open',
      fresh: async (ctx: Board) => {
        await ctx.spur();
        expect(await openKeys(ctx)).toEqual([]);
        await ctx.github();
      },
      column: 'dev',
      checks: ['course-check:1:external-review'],
    },
  ])(
    'a deferred External Review check waits for a fresh GitHub view: $name',
    async ({ fresh, column, checks }) => {
      const ctx = await inReview(deferredCheck);
      await externalReturn(ctx, A);
      const [limit] = await itemsOf(ctx, 'cycle_limit');
      expect(limit?.item_key).toBe('cycle-limit:1:review');
      ctx.restart(deferredCheck);
      await ctx.closeItem(`I${String(limit?.id)}`);
      await ctx.tick();
      expect((await ctx.why()).holds).toContain('github_blind');
      expect(await openKeys(ctx)).toEqual([]);

      await fresh(ctx);
      expect((await ctx.task()).column).toBe(column);
      expect(await openKeys(ctx)).toEqual(checks);
      if (column === 'done') expect(await itemsOf(ctx, 'course_check')).toEqual([]);
    },
  );

  it.each([
    {
      name: 'a new head returns the task with no submit on it',
      start: async (options: Options) => {
        const ctx = await inReview(options);
        await ctx.pr({ headSha: B });
        expect((await ctx.moves()).at(-1)).toMatchObject({
          from: 'review',
          to: 'dev',
          gate: ['no_submit_on_head'],
        });
        return ctx;
      },
      returns: 0,
      reads: 0,
    },
    {
      name: 'a push returns the task from External Review with no submit on it',
      start: async (options: Options) => {
        const ctx = await pastProductReview(options);
        expect((await ctx.task()).column).toBe('external-review');
        await ctx.pr({ headSha: B });
        expect((await ctx.moves()).at(-1)).toMatchObject({
          from: 'external-review',
          to: 'dev',
          gate: ['no_submit_on_head'],
        });
        return ctx;
      },
      returns: 0,
      reads: 0,
    },
    {
      name: 'a change request from before the task entered Dev',
      start: async (options: Options) => {
        const ctx = await inDev(options);
        const submittedAt = new Date(BASE - 3_600_000).toISOString();
        await ctx.pr({
          reviews: [{ reviewer: EXTERNAL, state: 'changes_requested', commitSha: A, submittedAt }],
        });
        expect(await ctx.events('external_round')).toEqual([]);
        return ctx;
      },
      returns: 0,
      reads: 0,
    },
    {
      name: 'snapshots, no change request and no return',
      start: async (options: Options) => {
        const ctx = await inDev(options);
        for (const head of [B, C, D]) await ctx.pr({ headSha: head });
        return ctx;
      },
      returns: 0,
      reads: 0,
    },
    {
      name: 'snapshots and a Review executor return',
      start: async (options: Options) => {
        const ctx = await inReview(options);
        await cycle(ctx);
        for (const head of [B, C, D]) await ctx.pr({ headSha: head });
        return ctx;
      },
      returns: 0,
      reads: 0,
    },
    {
      name: 'four External Review returns',
      start: async (options: Options) => {
        const ctx = await inReview(options);
        await externalReturn(ctx, A);
        for (const head of [B, C, D]) {
          await resubmit(ctx, head);
          await externalReturn(ctx, head);
        }
        return ctx;
      },
      returns: 4,
      reads: 1,
    },
  ])(
    "a dispatcher pass reads the task's course journal once: $name",
    async ({ start, returns, reads }) => {
      const options = {
        externalReview: true,
        curator: true,
        cycleLimit: 10,
        externalCourseCheck: 10,
      };
      const ctx = await start(options);
      expect((await ctx.task()).column).toBe('dev');
      expect(await returnCounts(ctx.store.db, 1, 'external-review', project(options))).toEqual({
        cycle: 0,
        course: returns,
      });
      // The facts row each return's change request is read from: the PR's last before it.
      const journal = await ctx.store.db
        .selectFrom('event')
        .select(['id', 'kind', 'payload'])
        .where('task_id', '=', 1)
        .where('kind', 'in', ['pr_facts_changed', 'task_moved'])
        .orderBy('id')
        .execute();
      const used = journal.flatMap<number>((row, index) =>
        row.kind === 'task_moved' && row.payload.includes('external_comments') && index > 0
          ? journal
              .slice(0, index)
              .filter((entry) => entry.kind === 'pr_facts_changed')
              .slice(-1)
              .map((entry) => entry.id)
          : [],
      );

      const queries: CompiledQuery[] = [];
      const logged = new Kysely<Tables>({
        dialect: new SqliteDialect({ database: rawDatabase(ctx.file) }),
        log: (event) => {
          queries.push(event.query);
        },
      });
      try {
        await logged.transaction().execute((trx) =>
          dispatchTasks(trx, [1], {
            config: ctx.config(),
            at: new Date(ctx.at()),
            complete: ctx.complete(),
          }),
        );
      } finally {
        await logged.destroy();
      }
      // The moves, rounds and every poll's PR facts come in one read; feedback and reviews only
      // for the facts rows an External Review return uses, and not at all without one.
      const facts = queries.filter((query) =>
        [query.sql, ...query.parameters.map(String)].some((text) =>
          text.includes('pr_facts_changed'),
        ),
      );
      expect(facts).toHaveLength(reads);
      const feedback = queries.filter((query) => query.sql.includes('json_group_array'));
      expect(
        feedback.map((query) =>
          query.parameters.filter((value) => typeof value === 'string' && value.startsWith('[')),
        ),
      ).toEqual(returns === 0 ? [] : [[JSON.stringify(used)]]);
      expect(used).toHaveLength(returns);
    },
  );

  /** A change request by the external reviewer on `head`, journaled in a poll that moves nothing. */
  async function quietRequest(ctx: Board, head: string) {
    ctx.wait(1_000);
    const submittedAt = ctx.at();
    await ctx.pr(
      {
        reviews: [{ reviewer: EXTERNAL, state: 'changes_requested', commitSha: head, submittedAt }],
        feedback: [
          {
            kind: 'review',
            id: `r-quiet-${submittedAt}`,
            author: { login: EXTERNAL, type: 'user' },
            postedAt: submittedAt,
          },
        ],
      },
      false,
    );
  }

  const PUSH_ONLY = { reason: 'gate_broken', gate: ['no_submit_on_head'] } as const;
  const EXECUTOR = { block: 'B999' } as const;
  const EXTERNAL_COMMENTS = { reason: 'gate_broken', gate: ['external_comments'] } as const;

  it.each([
    {
      name: 'Review course check off, a push-only return',
      options: { courseCheck: 0 },
      start: inReview,
      final: PUSH_ONLY,
      counter: 'review',
      course: 0,
      item: null,
      reads: false,
    },
    {
      name: 'Review course check 10, a push-only return',
      options: { courseCheck: 10 },
      start: inReview,
      final: PUSH_ONLY,
      counter: 'review',
      course: 0,
      item: null,
      reads: false,
    },
    {
      name: 'Review course check 3, a second executor return',
      options: { courseCheck: 3 },
      start: async (options: Options) => {
        const ctx = await inReview(options);
        await cycle(ctx);
        await resubmit(ctx, B);
        return ctx;
      },
      final: EXECUTOR,
      counter: 'review',
      course: 2,
      item: null,
      reads: false,
    },
    {
      name: 'Review course check 3, a third executor return',
      options: { courseCheck: 3 },
      start: async (options: Options) => {
        const ctx = await inReview(options);
        await cycle(ctx);
        await resubmit(ctx, B);
        await cycle(ctx);
        await resubmit(ctx, C);
        return ctx;
      },
      final: EXECUTOR,
      counter: 'review',
      course: 3,
      item: 'course-check:1:review',
      heads: [
        '- return to Dev from review on aaaaaaa',
        '- return to Dev from review on bbbbbbb',
        '- return to Dev from review on ccccccc (current head)',
      ],
      reads: true,
    },
    {
      name: 'Review cycle limit 1, an executor return',
      options: { cycleLimit: 1 },
      start: inReview,
      final: EXECUTOR,
      counter: 'review',
      course: 1,
      item: 'cycle-limit:1:review',
      reads: false,
    },
    {
      name: 'External Review course check 10, an external-comments return from Review',
      options: { externalReview: true, externalCourseCheck: 10 },
      start: async (options: Options) => {
        const ctx = await inReview(options);
        await quietRequest(ctx, A);
        return ctx;
      },
      final: EXTERNAL_COMMENTS,
      counter: 'external-review',
      course: 1,
      item: null,
      reads: false,
    },
    {
      name: 'External Review course check 1, an external-comments return from Review',
      options: { externalReview: true, externalCourseCheck: 1 },
      start: async (options: Options) => {
        const ctx = await inReview(options);
        await quietRequest(ctx, A);
        return ctx;
      },
      final: EXTERNAL_COMMENTS,
      counter: 'external-review',
      course: 1,
      item: 'course-check:1:external-review',
      heads: ['- return to Dev from review for external comments on aaaaaaa (current head)'],
      reads: true,
    },
    {
      name: 'External Review course check 2, a return on the head of a Dev round',
      options: { externalReview: true, externalCourseCheck: 2 },
      start: async (options: Options) => {
        const ctx = await inDev(options);
        await devRound(ctx, B);
        // The first submit hands the change request over; the second reaches Review.
        await resubmit(ctx, B);
        await resubmit(ctx, B);
        expect((await ctx.task()).column).toBe('review');
        await quietRequest(ctx, B);
        return ctx;
      },
      final: EXTERNAL_COMMENTS,
      counter: 'external-review',
      // The round and the return share head B, so External Review counts it once.
      course: 1,
      item: null,
      reads: true,
    },
    {
      name: 'External Review course check 2, a return on a head after a Dev round',
      options: { externalReview: true, externalCourseCheck: 2 },
      start: async (options: Options) => {
        const ctx = await inDev(options);
        await devRound(ctx, A);
        await resubmit(ctx, B);
        await resubmit(ctx, B);
        expect((await ctx.task()).column).toBe('review');
        await quietRequest(ctx, B);
        return ctx;
      },
      final: EXTERNAL_COMMENTS,
      counter: 'external-review',
      // The earlier round on head A brings the count of the return on head B to the check.
      course: 2,
      item: 'course-check:1:external-review',
      heads: [
        '- change request by reviewer on aaaaaaa',
        '- return to Dev from review for external comments on bbbbbbb (current head)',
      ],
      reads: true,
    },
    {
      name: 'External Review course check 10, its executor return',
      options: { externalReview: true, externalCourseCheck: 10, externalOrchestrator: 'coord' },
      start: pastProductReview,
      final: EXECUTOR,
      counter: 'external-review',
      course: 1,
      item: null,
      reads: false,
    },
  ] satisfies {
    name: string;
    options: Options;
    start: (options: Options) => Promise<Board>;
    final: { reason?: 'gate_broken'; gate?: readonly GateReason[]; block?: string };
    counter: ColumnId;
    course: number;
    item: string | null;
    heads?: string[];
    reads: boolean;
  }[])(
    'a return through moveLeft reads PR history only for a course count it may reach: $name',
    async ({ options, start, final, counter, course, item, heads, reads }) => {
      const ctx = await start({ cycleLimit: 10, ...options });
      ctx.wait(60_000);
      const queries: CompiledQuery[] = [];
      const logged = new Kysely<Tables>({
        dialect: new SqliteDialect({ database: rawDatabase(ctx.file) }),
        log: (event) => {
          queries.push(event.query);
        },
      });
      let limitReached: boolean;
      try {
        // A move needs the scan transaction the poll runs in, here on the logged connection.
        const store = {
          transaction: <T>(fn: (trx: Kysely<Tables>) => Promise<T>) =>
            logged.transaction().execute(fn),
        } as Store;
        ({ limitReached } = await scanTransaction(
          store,
          ctx.config(),
          async (trx) => {
            const task = await trx
              .selectFrom('task')
              .selectAll()
              .where('id', '=', 1)
              .executeTakeFirstOrThrow();
            return moveLeft(trx, {
              task,
              to: 'dev',
              at: new Date(ctx.at()),
              actor: 'system',
              config: ctx.config(),
              ...final,
            });
          },
          { now: () => Date.parse(ctx.at()) },
        ));
      } finally {
        await logged.destroy();
      }
      expect((await ctx.task()).column).toBe('dev');
      expect((await returnCounts(ctx.store.db, 1, counter, project(options))).course).toBe(course);
      const open = await ctx.store.db
        .selectFrom('operator_item')
        .select('item_key')
        .where('cleared_at', 'is', null)
        .where('kind', 'in', ['course_check', 'cycle_limit'])
        .execute();
      expect(open.map((entry) => entry.item_key)).toEqual(item === null ? [] : [item]);
      expect(limitReached).toBe(item !== null);
      if (heads !== undefined) {
        const { reason } = await courseBlock(ctx);
        for (const line of heads) expect(reason).toContain(line);
        expect(reason).not.toContain('unknown head');
      }
      // A read of PR history binds the `pr_facts_changed` kind; the SQL text alone may name it.
      const facts = queries.filter((query) => query.parameters.includes('pr_facts_changed'));
      expect(facts.length > 0).toBe(reads);
    },
  );

  it.each([
    { name: 'course checks off', courseCheck: 0, reads: 0 },
    { name: "Review's course check below its count", courseCheck: 10, reads: 0 },
  ])(
    'a return in a dispatcher pass reads PR history only for a course count: $name',
    async ({ courseCheck, reads }) => {
      const ctx = await inDev({ cycleLimit: 10, courseCheck });
      for (const head of [B, C]) await ctx.pr({ headSha: head });
      await ctx.submit(WORKER, 'T1', C);
      expect((await ctx.task()).column).toBe('review');
      // The stored PR head moves on with no poll, so the logged pass itself returns the task.
      await ctx.store.db
        .updateTable('pr_snapshot')
        .set({ detail: sql<string>`json_set(detail, '$.headSha', ${D})` })
        .execute();

      const queries: CompiledQuery[] = [];
      const logged = new Kysely<Tables>({
        dialect: new SqliteDialect({ database: rawDatabase(ctx.file) }),
        log: (event) => {
          queries.push(event.query);
        },
      });
      try {
        // A move needs the scan transaction the poll runs in, here on the logged connection.
        const store = {
          transaction: <T>(fn: (trx: Kysely<Tables>) => Promise<T>) =>
            logged.transaction().execute(fn),
        } as Store;
        await scanTransaction(
          store,
          ctx.config(),
          (trx) =>
            dispatchTasks(trx, [1], {
              config: ctx.config(),
              at: new Date(ctx.at()),
              complete: ctx.complete(),
            }),
          { now: () => Date.parse(ctx.at()) },
        );
      } finally {
        await logged.destroy();
      }
      expect((await ctx.task()).column).toBe('dev');
      expect((await ctx.moves()).at(-1)).toMatchObject({
        from: 'review',
        gate: ['no_submit_on_head'],
      });
      // A read of PR history asks for the `pr_facts_changed` kind; the moves-only replay does not.
      const facts = queries.filter((query) => query.parameters.includes('pr_facts_changed'));
      expect(facts).toHaveLength(reads);
    },
  );

  it.each([
    {
      name: 'an external-comments return from Review',
      start: async (options: Options) => {
        const ctx = await inReview(options);
        await externalReturn(ctx, A);
        return ctx;
      },
      counts: true,
    },
    {
      name: 'an unresolved-threads return from External Review',
      start: async (options: Options) => {
        const ctx = await pastProductReview(options);
        await ctx.pr({ reviewThreads: [{ resolved: false }] });
        expect((await ctx.moves()).at(-1)).toMatchObject({
          from: 'external-review',
          gate: ['unresolved_threads'],
        });
        return ctx;
      },
      counts: true,
    },
    {
      name: 'an External Review executor return',
      start: async (options: Options) => {
        const ctx = await inReview(options);
        await externalExecutorReturn(ctx);
        return ctx;
      },
      counts: true,
    },
    {
      name: 'a Review executor return',
      start: async (options: Options) => {
        const ctx = await inReview(options);
        await cycle(ctx);
        return ctx;
      },
      counts: false,
    },
    {
      name: 'a no_submit_on_head return',
      start: async (options: Options) => {
        const ctx = await inReview(options);
        await ctx.pr({ headSha: B });
        expect((await ctx.moves()).at(-1)?.gate).toEqual(['no_submit_on_head']);
        return ctx;
      },
      counts: false,
    },
    {
      name: 'an external_round',
      start: async (options: Options) => {
        const ctx = await inDev(options);
        await devRound(ctx, B);
        return ctx;
      },
      counts: true,
    },
  ])(
    "a replay runs exactly when External Review's counter takes an entry: $name",
    async ({ start, counts }) => {
      const options = {
        externalReview: true,
        curator: true,
        externalOrchestrator: 'coord',
        externalThreads: true,
        cycleLimit: 10,
        externalCycleLimit: 10,
        externalCourseCheck: 10,
      };
      const ctx = await start(options);
      expect((await ctx.task()).column).toBe('dev');
      const { course } = await returnCounts(ctx.store.db, 1, 'external-review', project(options));
      expect(course > 0).toBe(counts);
      expect(await mayCount(ctx.store.db, 1)).toBe(counts);
    },
  );

  it('repeated change requests on one head count once', async () => {
    const ctx = await inDev({ externalReview: true, curator: true });
    await devRound(ctx, B);
    await devRound(ctx, B);
    await devRound(ctx, B, 'second-reviewer');
    await ctx.tick();
    await ctx.tick();
    await ctx.github();
    expect(await rounds(ctx)).toEqual(roundsOn(B));

    await ctx.pr({ headSha: C });
    await ctx.github();
    expect(await rounds(ctx)).toEqual(roundsOn(B));
  });

  it.each([
    { name: 'an executor return head counts again', external: false, head: A, heads: [A] },
    { name: 'an external return head counts once', external: true, head: A, heads: [] },
    { name: 'a new head after an external return counts', external: true, head: B, heads: [B] },
  ])(
    "only External Review's counted heads dedupe a round: $name",
    async ({ external, head, heads }) => {
      const ctx = await inReview({ externalReview: true });
      if (external) await externalReturn(ctx, A);
      else await cycle(ctx);
      expect((await ctx.task()).column).toBe('dev');
      expect(await rounds(ctx)).toEqual([]);

      await devRound(ctx, head);
      expect(await rounds(ctx)).toEqual(roundsOn(...heads));
    },
  );

  it.each([
    { name: 'a bot changes-request', act: (ctx: Board) => devRound(ctx, B, 'review-app', 'bot') },
    { name: 'the agent login', act: (ctx: Board) => devRound(ctx, B, 'agent-bot') },
    {
      name: 'shadow mode',
      act: async (ctx: Board) => {
        ctx.restart({ externalReview: true, mode: 'shadow' });
        expect((await ctx.task()).column).toBe('dev');
        await devRound(ctx, B);
      },
    },
    {
      name: 'a request before the Dev entry',
      act: (ctx: Board) =>
        ctx.pr({
          reviews: [
            { reviewer: EXTERNAL, state: 'changes_requested', commitSha: A, submittedAt: at(-10) },
          ],
          feedback: [
            {
              kind: 'review',
              id: 'r-early',
              author: { login: EXTERNAL, type: 'user' },
              postedAt: at(-10),
            },
          ],
        }),
    },
  ])(
    'bots, the agent login, shadow mode and requests before the Dev entry make no round: $name',
    async ({ act }) => {
      const ctx = await inDev({ externalReview: true });
      await act(ctx);
      await ctx.tick();
      expect(await rounds(ctx)).toEqual([]);
    },
  );

  it('N external change requests on new heads in Dev fire the course check at the threshold', async () => {
    const ctx = await inDev({ externalReview: true, curator: true });
    await devRound(ctx, A);
    await ctx.submit(WORKER, 'T1', A);
    expect((await ctx.task()).column).toBe('dev');
    const handed = await ctx.openTurn();
    expect(handed).toMatchObject({ column: 'dev', role: 'worker' });
    expect(JSON.parse(handed?.handed ?? '[]')).toEqual([
      expect.objectContaining({
        kind: 'review',
        id: expect.stringMatching(/^r-reviewer-/) as unknown,
      }),
    ]);

    await devRound(ctx, B);
    expect(await itemsOf(ctx, 'course_check')).toEqual([]);
    const before = await ctx.openTurn();
    expect(before).not.toBeNull();
    await devRound(ctx, C);

    expect(await rounds(ctx)).toEqual(roundsOn(A, B, C));
    expect(await openKeys(ctx)).toEqual(['course-check:1:external-review']);
    expect(await courseBlock(ctx)).toMatchObject({
      type: 'needs_input',
      author: 'system',
      addressee_role: 'curator',
      state: 'open',
    });
    expect((await ctx.why()).holds).toContain('cycle_limit');
    const held = (await ctx.turns()).find((turn) => `T${String(turn.id)}` === before?.id);
    expect(held?.closed_at).toBeNull();

    const count = (await ctx.turns()).length;
    await ctx.tick();
    expect(await ctx.turns()).toHaveLength(count);

    await ctx.ack(WORKER, before?.id ?? '');
    await ctx.submit(WORKER, before?.id ?? '', C);
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toBeNull();
    expect(await openKeys(ctx)).toEqual(['course-check:1:external-review']);
  });

  it('an External Review return and Dev rounds add up to one counter', async () => {
    const options = { externalReview: true, curator: true };
    const ctx = await pastProductReview(options);
    expect((await ctx.task()).column).toBe('external-review');
    await ctx.pr({
      reviews: [
        { reviewer: EXTERNAL, state: 'changes_requested', commitSha: A, submittedAt: at(30) },
      ],
      feedback: [
        {
          kind: 'review',
          id: `r-${EXTERNAL}`,
          author: { login: EXTERNAL, type: 'user' },
          postedAt: at(30),
        },
      ],
    });
    expect((await ctx.task()).column).toBe('dev');
    // A pass in Dev with the request on A still current: its head counted with the return.
    await ctx.ack(WORKER, (await ctx.openTurn())?.id ?? '');
    await ctx.tick();
    expect(await rounds(ctx)).toEqual([]);
    await devRound(ctx, B);
    expect(await itemsOf(ctx, 'course_check')).toEqual([]);
    await devRound(ctx, C);

    expect(await rounds(ctx)).toEqual(roundsOn(B, C));
    expect(await returnCounts(ctx.store.db, 1, 'external-review', project(options))).toEqual({
      cycle: 1,
      course: 3,
    });
    expect(await openKeys(ctx)).toEqual(['course-check:1:external-review']);
    const block = await courseBlock(ctx);
    expect(block.addressee_role).toBe('curator');
    expect(block.reason).toContain('3 external review rounds');
    expect(block.reason).toContain(
      '3 external review rounds since the last check: 1 return for external comments, 2 change requests on new heads',
    );
    expect(block.reason).toContain(
      '- return to Dev from external-review for external comments on aaaaaaa',
    );
    expect(block.reason).toContain('- change request by reviewer on bbbbbbb');
    expect(block.reason).toContain('- change request by reviewer on ccccccc (current head)');
    const item = await ctx.store.db
      .selectFrom('operator_item')
      .select('text')
      .where('kind', '=', 'course_check')
      .executeTakeFirstOrThrow();
    expect(item.text).toMatch(/course check after 3 external review rounds$/);
  });

  it.each([
    {
      name: 'Dev rounds',
      options: { externalReview: true, curator: true, cycleLimit: 1, courseCheck: 0 },
      act: async (ctx: Board) => {
        await cycle(ctx);
        expect((await ctx.task()).column).toBe('dev');
        await devRound(ctx, B);
        await devRound(ctx, C);
        await devRound(ctx, D);
        expect(await rounds(ctx)).toEqual(roundsOn(B, C, D));
      },
      first: '3 external review rounds since the last check: 3 change requests on new heads\n',
      text: 'course check after 3 external review rounds',
    },
    {
      name: 'returns only',
      options: { externalReview: true, curator: true, cycleLimit: 1, externalCourseCheck: 1 },
      act: async (ctx: Board) => {
        await externalReturn(ctx, A);
        expect((await ctx.task()).column).toBe('dev');
        expect(await rounds(ctx)).toEqual([]);
      },
      first: '1 external review round since the last check: 1 return for external comments\n',
      text: 'course check after 1 external review round',
    },
  ])(
    'a threshold reached while another item is open raises on the first pass after it closes: $name',
    async ({ options, act, first, text }) => {
      const ctx = await inReview(options);
      await act(ctx);
      const [limit] = await itemsOf(ctx, 'cycle_limit');
      expect(limit?.item_key).toBe('cycle-limit:1:review');
      expect(await itemsOf(ctx, 'course_check')).toEqual([]);

      await ctx.closeItem(`I${String(limit?.id)}`);
      await ctx.tick();
      expect(await openKeys(ctx)).toEqual(['course-check:1:external-review']);
      expect(await ctx.openTurn()).toBeNull();
      // One round reads in the singular, several in the plural.
      expect((await courseBlock(ctx)).reason).toContain(first);
      const [item] = (await itemsOf(ctx, 'course_check')).map((entry) => entry.id);
      const { text: itemText } = await ctx.store.db
        .selectFrom('operator_item')
        .select('text')
        .where('id', '=', item ?? 0)
        .executeTakeFirstOrThrow();
      expect(itemText.endsWith(text)).toBe(true);
    },
  );

  it('after the answer the count restarts and old heads never recount', async () => {
    const ctx = await inDev({ externalReview: true, curator: true });
    await devRound(ctx, A);
    await devRound(ctx, B);
    await devRound(ctx, C);
    const block = await courseBlock(ctx);
    await ctx.answer(CUR, `B${String(block.id)}`, NOTE);
    await ctx.tick();
    expect(await openKeys(ctx)).toEqual([]);

    await devRound(ctx, D);
    expect(await rounds(ctx)).toEqual(roundsOn(A, B, C, D));
    expect(await openKeys(ctx)).toEqual([]);
    for (const [index, head] of [A, B, C].entries())
      await devRound(ctx, head, `again-${String(index)}`);
    expect(await rounds(ctx)).toEqual(roundsOn(A, B, C, D));
    expect(await openKeys(ctx)).toEqual([]);
  });

  it.each([
    { name: 'no External Review', options: { curator: true } },
    {
      name: 'External Review courseCheck 0',
      options: { externalReview: true, externalCourseCheck: 0, curator: true },
    },
  ])('no External Review or courseCheck 0 records nothing: $name', async ({ options }) => {
    const ctx = await inDev(options);
    for (const head of [A, B, C]) await devRound(ctx, head);
    expect(await rounds(ctx)).toEqual([]);
    expect(await openKeys(ctx)).toEqual([]);

    const returned = await inReview(options);
    await externalReturn(returned, A);
    expect((await returned.task()).column).toBe('dev');
    expect(await returnCounts(returned.store.db, 1, 'review', project(options))).toEqual(
      options.externalReview === true ? { cycle: 1, course: 0 } : { cycle: 1, course: 1 },
    );
    expect(await itemsOf(returned, 'course_check')).toEqual([]);
  });

  it('a return from Review for external comments counts under External Review; an executor return stays on Review', async () => {
    const options = { externalReview: true, curator: true };
    const ctx = await inReview(options);
    const counts = async (column: ColumnId) =>
      returnCounts(ctx.store.db, 1, column, project(options));
    await externalReturn(ctx, A);
    expect((await ctx.moves()).at(-1)).toMatchObject({
      from: 'review',
      to: 'dev',
      gate: expect.arrayContaining(['external_comments']) as unknown,
    });
    expect(await counts('external-review')).toEqual({ cycle: 0, course: 1 });
    expect(await counts('review')).toEqual({ cycle: 1, course: 0 });
    expect(await rounds(ctx)).toEqual([]);

    await resubmit(ctx, B);
    await cycle(ctx);
    expect(await counts('review')).toEqual({ cycle: 2, course: 1 });
    expect(await counts('external-review')).toEqual({ cycle: 0, course: 1 });
  });

  it("three external-comments returns from Review raise External Review's course check to its recipient", async () => {
    const ctx = await inReview({ externalReview: true, curator: true, courseCheckTo: 'rev' });
    await externalReturn(ctx, A);
    await resubmit(ctx, B);
    await externalReturn(ctx, B);
    await resubmit(ctx, C);
    expect(await itemsOf(ctx, 'course_check')).toEqual([]);
    await externalReturn(ctx, C);

    expect(await openKeys(ctx)).toEqual(['course-check:1:external-review']);
    expect((await courseBlock(ctx)).addressee_role).toBe('curator');
    expect((await ctx.why()).holds).toContain('cycle_limit');
    expect(await ctx.openTurn()).toBeNull();
  });

  it("external-comments returns still reach the from column's cycle limit first", async () => {
    const options = { externalReview: true, curator: true, cycleLimit: 2 };
    const ctx = await inReview(options);
    await externalReturn(ctx, A);
    await resubmit(ctx, B);
    await externalReturn(ctx, B);

    expect(await openKeys(ctx)).toEqual(['cycle-limit:1:review']);
    expect(await itemsOf(ctx, 'course_check')).toEqual([]);
    expect((await returnCounts(ctx.store.db, 1, 'external-review', project(options))).course).toBe(
      2,
    );
  });
});

/** The `conversation.open` outbox rows of block `blockId`. */
async function opens(ctx: Board, blockId: number): Promise<number> {
  const rows = await ctx.store.db
    .selectFrom('outbox')
    .select('id')
    .where('kind', '=', 'conversation.open')
    .where(sql<boolean>`json_extract(payload, '$.blockId') = ${blockId}`)
    .execute();
  return rows.length;
}

describe('mode switch', () => {
  it('status rows of an on project carry no shadow fields, a pending switch included', async () => {
    const on = await started({ mode: 'on' });
    const row = await on.status();
    expect(Object.keys(row)).toEqual([
      'key',
      'project',
      'column',
      'membership',
      'submission',
      'qaSubmission',
      'columnEnteredAt',
      'position',
      'state',
      'prCount',
      'sessionCount',
      'openBlocks',
      'blocks',
      'turn',
      'prSummary',
      'links',
    ]);
    expect(row).toEqual({
      submission: null,
      qaSubmission: null,
      key: KEY,
      project: 'proj',
      column: 'dev',
      position: 1,
      columnEnteredAt: on.at(),
      membership: 'active',
      state: 'ticket open; sessions 1 working',
      prCount: 0,
      sessionCount: 1,
      openBlocks: 0,
      blocks: [],
      turn: {
        id: 'T1',
        task: KEY,
        column: 'dev',
        addressee: 'worker',
        reason: 'dev: no_pr',
        head: null,
        at: on.at(),
        taken: null,
        addressedTo: null,
        stalledSince: null,
      },
      prSummary: null,
      links: { ticket: 'https://github.com/o/r/issues/9', prs: [], sessions: [{ id: 'worker-1' }] },
    });

    const ctx = await started({ mode: 'shadow' });
    await ctx.pr();
    await ctx.submit(WORKER, KEY, A);
    expect(await ctx.task()).toMatchObject({ column: 'todo', shadow_column: 'review' });
    ctx.restart({ mode: 'on' });
    const pending = await ctx.status();
    expect(pending).not.toHaveProperty('shadowColumn');
    expect(pending).not.toHaveProperty('shadowDiffers');
    expect(pending).toMatchObject({ column: 'todo' });
    expect(await ctx.task()).toMatchObject({ column: 'todo', shadow_column: 'review' });
  });

  it('copies the shadow column on a switch to on and records the mode', async () => {
    const ctx = await started({ mode: 'shadow' });
    const mode = () =>
      ctx.store.db
        .selectFrom('meta')
        .select('value')
        .where('key', '=', 'dispatcher_mode:proj')
        .executeTakeFirst();
    expect(await mode()).toEqual({ value: '"shadow"' });
    expect(await ctx.events('dispatcher_mode_changed')).toEqual([]);
    await ctx.pr();
    await ctx.submit(WORKER, KEY, A);
    expect(await ctx.task()).toMatchObject({
      column: 'todo',
      shadow_column: 'review',
      column_epoch: 0,
    });

    const shadowAt = ctx.at();
    ctx.restart({ mode: 'on' });
    await ctx.tick();
    const promotedAt = ctx.at();
    for (const detail of [false, true])
      expect((await ctx.status(detail)).columnEnteredAt).toBe(promotedAt);
    expect(promotedAt).not.toBe(shadowAt);
    expect(await ctx.task()).toMatchObject({
      column: 'review',
      shadow_column: null,
      column_epoch: 1,
    });
    expect(await ctx.moves()).toEqual([{ from: 'todo', to: 'review', reason: 'mode_changed' }]);
    expect((await ctx.events('dispatcher_mode_changed')).map((event) => event.payload)).toEqual([
      { from: 'shadow', to: 'on', flow: 'dev' },
    ]);
    expect(await mode()).toEqual({ value: '"on"' });
    expect(await ctx.store.db.selectFrom('submission').select('voided_at').execute()).toEqual([
      { voided_at: null },
    ]);

    await ctx.github();
    expect(await ctx.openTurn()).toEqual(
      turnOf('review', 'orchestrator:review', 'review: no_review_on_head'),
    );
  });

  it('closes a turn left open in shadow mode as mode_changed on a switch to on', async () => {
    const ctx = await started({ mode: 'shadow' });
    await ctx.pr();
    await ctx.submit(WORKER, KEY, A);
    const task = await ctx.task();
    expect(task).toMatchObject({ column: 'todo', shadow_column: 'review' });
    // Shadow mode opens no turns; this row stands for one an older version left open.
    await ctx.store.db
      .insertInto('turn')
      .values({
        task_id: task.id,
        column: 'todo',
        epoch: 0,
        seq: 1,
        role: 'operator',
        reason: 'todo: left open',
        handed: '[]',
        acked_by: null,
        acked_at: null,
        closed_at: null,
        closed_reason: null,
        created_at: ctx.at(),
        head_sha: null,
      })
      .execute();

    ctx.restart({ mode: 'on' });
    await ctx.tick();
    expect(await ctx.task()).toMatchObject({ column: 'review', shadow_column: null });
    expect(await ctx.turns()).toEqual([
      expect.objectContaining({ id: 1, closed_reason: 'mode_changed' }),
    ]);
  });

  it('keeps feedback a shadow submit handled after a switch to on', async () => {
    const ctx = await started({ mode: 'shadow' });
    await ctx.pr({
      feedback: [
        {
          kind: 'comment',
          id: 'c-1',
          author: { login: EXTERNAL, type: 'user' },
          postedAt: at(1),
        },
      ],
    });
    await ctx.submit(WORKER, KEY, A);
    const submitted = ctx.at();
    expect((await ctx.task()).shadow_column).toBe('review');

    ctx.restart({ mode: 'on' });
    await ctx.tick();
    await ctx.github();
    await ctx.tick();
    expect(await ctx.task()).toMatchObject({ column: 'review', column_epoch: 1, left_moves: 0 });
    expect(await ctx.moves()).toEqual([{ from: 'todo', to: 'review', reason: 'mode_changed' }]);
    expect(await ctx.store.db.selectFrom('submission').select('voided_at').execute()).toEqual([
      { voided_at: null },
    ]);
    expect(await ctx.openTurn()).toMatchObject({ column: 'review', handed: '[]' });
    expect((await ctx.context()).feedbackCursors).toEqual([
      { ref: { kind: 'pr', repo: 'o/r', number: 7 }, id: '', postedAt: submitted },
    ]);
  });

  it('an entry turn that hands over a comment after a shadow submit needs its own submit', async () => {
    const ctx = await started({ mode: 'shadow' });
    const pending = [{ name: 'ci', state: 'pending' as const, completedAt: null }];
    await ctx.pr({ requiredChecks: pending });
    await ctx.submit(WORKER, KEY, A);
    expect((await ctx.task()).shadow_column).toBe('dev');
    // The comment comes a step after the submit, so that submit did not handle it.
    await ctx.github();
    await ctx.pr({
      feedback: [
        {
          kind: 'comment',
          id: 'c-1',
          author: { login: EXTERNAL, type: 'user' },
          postedAt: ctx.at(),
        },
      ],
    });

    ctx.restart({ mode: 'on' });
    await ctx.spur();
    await ctx.pr({ requiredChecks: prFacts().requiredChecks });
    expect(await ctx.task()).toMatchObject({ column: 'dev', column_epoch: 1 });
    const turn = await ctx.openTurn();
    expect(turn).toEqual(turnOf('dev', 'worker', 'dev: external_comments'));
    expect(JSON.parse(turn?.handed ?? '[]')).toMatchObject([{ kind: 'comment', id: 'c-1' }]);
    expect(
      await ctx.store.db.selectFrom('submission').select(['column', 'voided_at']).execute(),
    ).toEqual([{ column: 'dev', voided_at: expect.any(String) as unknown }]);

    await ctx.tick();
    await ctx.github();
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toMatchObject({ id: turn?.id });

    await ctx.ack(WORKER, turn?.id ?? '');
    await expect(ctx.submit(WORKER, turn?.id ?? '', A)).resolves.toMatchObject({
      task: { column: 'review' },
    });
  });

  it('clears the shadow column on a switch back to shadow', async () => {
    const ctx = await started({ mode: 'shadow' });
    await ctx.pr();
    await ctx.submit(WORKER, KEY, A);
    ctx.restart({ mode: 'on' });
    await ctx.tick();
    await ctx.github();
    expect((await ctx.task()).column).toBe('review');
    const turn = await ctx.openTurn();
    expect(turn).not.toBeNull();
    const unackedTurnBells = () =>
      ctx.store.db
        .selectFrom('notification')
        .select('id')
        .where('kind', 'in', ['turn', 'turn_reminder'])
        .where('acked_at', 'is', null)
        .execute();
    expect(await unackedTurnBells()).not.toEqual([]);

    ctx.restart({ mode: 'shadow' });
    await ctx.tick();
    expect(await ctx.task()).toMatchObject({ column: 'review', shadow_column: null });
    // The turn left from `on` is closed with its ring, so it cannot move the real column.
    expect(await ctx.openTurn()).toBeNull();
    expect(
      (await ctx.turns()).find((row) => `T${String(row.id)}` === turn?.id)?.closed_reason,
    ).toBe('mode_changed');
    expect(await unackedTurnBells()).toEqual([]);
    expect((await ctx.events('dispatcher_mode_changed')).map((event) => event.payload)).toEqual([
      { from: 'shadow', to: 'on', flow: 'dev' },
      { from: 'on', to: 'shadow', flow: 'dev' },
    ]);
    // The shadow continues from the column.
    await ctx.github();
    await ctx.submit(REV, KEY, A);
    expect(await ctx.task()).toMatchObject({ column: 'review', shadow_column: 'product-review' });
  });

  describe('the reviews flow', () => {
    const modeRow = (ctx: Board, key: string) =>
      ctx.store.db.selectFrom('meta').select('value').where('key', '=', key).executeTakeFirst();

    it('journals a reviews mode switch with its flow and leaves dev untouched', async () => {
      const ctx = await started({ mode: 'shadow', reviewsMode: 'shadow' });
      expect(await modeRow(ctx, 'dispatcher_mode:proj:reviews')).toEqual({ value: '"shadow"' });
      expect(await modeRow(ctx, 'dispatcher_mode:proj')).toEqual({ value: '"shadow"' });
      expect(await ctx.events('dispatcher_mode_changed')).toEqual([]);
      await ctx.pr();
      await ctx.submit(WORKER, KEY, A);
      const before = { column: 'todo', shadow_column: 'review', column_epoch: 0 };
      expect(await ctx.task()).toMatchObject(before);

      ctx.restart({ mode: 'shadow', reviewsMode: 'on' });
      await ctx.tick();
      expect((await ctx.events('dispatcher_mode_changed')).map((event) => event.payload)).toEqual([
        { from: 'shadow', to: 'on', flow: 'reviews' },
      ]);
      expect(await ctx.task()).toMatchObject(before);
      expect(await ctx.moves()).toEqual([]);
      expect(await modeRow(ctx, 'dispatcher_mode:proj:reviews')).toEqual({ value: '"on"' });
      expect(await modeRow(ctx, 'dispatcher_mode:proj')).toEqual({ value: '"shadow"' });
    });

    it('keeps the open dev turn on a reviews switch to shadow', async () => {
      const ctx = await started({ mode: 'shadow', reviewsMode: 'on' });
      await ctx.pr();
      await ctx.submit(WORKER, KEY, A);
      ctx.restart({ mode: 'on', reviewsMode: 'on' });
      await ctx.tick();
      await ctx.github();
      const task = await ctx.task();
      expect(task.column).toBe('review');
      const turn = await ctx.openTurn();
      expect(turn).not.toBeNull();

      ctx.restart({ mode: 'on', reviewsMode: 'shadow' });
      await ctx.tick();
      expect(await ctx.openTurn()).toEqual(turn);
      expect(await ctx.task()).toMatchObject({
        column: task.column,
        shadow_column: task.shadow_column,
        column_epoch: task.column_epoch,
      });
      expect((await ctx.events('dispatcher_mode_changed')).map((event) => event.payload)).toEqual([
        { from: 'shadow', to: 'on', flow: 'dev' },
        { from: 'on', to: 'shadow', flow: 'reviews' },
      ]);
      expect(await modeRow(ctx, 'dispatcher_mode:proj')).toEqual({ value: '"on"' });
    });

    describe('reviews tasks', () => {
      const LATER = '2026-11-04T09:00:00.000Z';
      const LATEST = '2026-11-04T10:00:00.000Z';
      const prTasks = (ctx: Board) =>
        ctx.store.db
          .selectFrom('task')
          .selectAll()
          .where('tracker_kind', '=', 'pr')
          .orderBy('id')
          .execute();
      async function reviewTask(ctx: Board) {
        const [task, ...more] = await prTasks(ctx);
        if (task === undefined || more.length > 0) throw new Error('expected one reviews task');
        return task;
      }
      const journal = (ctx: Board, taskId: number) =>
        ctx.store.db
          .selectFrom('event')
          .select(['kind', 'actor', 'payload'])
          .where('task_id', '=', taskId)
          .orderBy('id')
          .execute();
      const taskRows = async (ctx: Board, taskId: number) =>
        Promise.all(
          (['turn', 'notification', 'block', 'operator_item', 'submission'] as const).map((table) =>
            ctx.store.db.selectFrom(table).selectAll().where('task_id', '=', taskId).execute(),
          ),
        );

      it('creates one task for a PR found for review', async () => {
        const ctx = await started({ reviewsMode: 'shadow' });
        await ctx.reviewPr();
        await ctx.reviewPr();
        await ctx.reviewPr({ updatedAt: LATER });
        const task = await reviewTask(ctx);
        expect(task).toMatchObject({
          project: 'proj',
          flow: 'reviews',
          tracker_kind: 'pr',
          tracker_id: 'o/r#12',
          key: 'o/r#12',
          membership: 'active',
          manual_include: 0,
        });
        expect(
          await ctx.store.db
            .selectFrom('link')
            .select(['entity', 'repo', 'number', 'pr_state', 'source', 'pr_open', 'banned'])
            .where('task_id', '=', task.id)
            .execute(),
        ).toEqual([
          {
            entity: 'pr',
            repo: 'o/r',
            number: 12,
            pr_state: 'active',
            source: 'review',
            pr_open: 1,
            banned: 0,
          },
        ]);
        const kinds = (await journal(ctx, task.id)).map((event) => event.kind);
        expect(kinds.filter((kind) => kind === 'task_added' || kind === 'link_added')).toEqual([
          'task_added',
          'link_added',
        ]);
        // Read as a PR found for review, only while the project runs the flow.
        const prs = async () => (await ctx.context()).observe.prs;
        expect(await prs()).toEqual([{ kind: 'pr', repo: 'o/r', number: 12 }]);
        ctx.restart({});
        expect(await prs()).toEqual([]);
      });

      it('creates the task of a PR stored before the flow', async () => {
        const ctx = await started();
        await ctx.reviewPr();
        expect(await prTasks(ctx)).toEqual([]);
        ctx.restart({ reviewsMode: 'shadow' });
        await ctx.reviewPr();
        expect(await reviewTask(ctx)).toMatchObject({ key: 'o/r#12', flow: 'reviews' });
      });

      it('is never asked from the tracker', async () => {
        const ctx = await started({ reviewsMode: 'on' });
        await ctx.reviewPr();
        const { tickets } = (await ctx.trackerContext()).observe;
        expect(tickets.map((ticket) => ticket.key)).not.toContain('o/r#12');
        await ctx.ticket();
        await ctx.filterMissing();
        const task = await reviewTask(ctx);
        expect(task).toMatchObject({ membership: 'active', archive_reason: null });
        expect(
          await ctx.store.db
            .selectFrom('ticket_snapshot')
            .selectAll()
            .where('task_id', '=', task.id)
            .execute(),
        ).toEqual([]);
        expect(
          (await ctx.trackerContext()).observe.tickets.map((ticket) => ticket.key),
        ).not.toContain('o/r#12');
      });

      it.each(['shadow', 'on'] as const)(
        'starts in agent-review with reviews %s and gets nothing from dev logic',
        async (mode) => {
          const ctx = await started({ mode: 'on', reviewsMode: mode });
          await ctx.reviewPr();
          const task = await reviewTask(ctx);
          expect(task).toMatchObject({
            column: 'agent-review',
            shadow_column: mode === 'shadow' ? 'agent-review' : null,
          });
          const before = await taskRows(ctx, task.id);
          await ctx.github();
          // Red checks on a draft: dev gates would send the task back to Dev.
          await ctx.reviewPr({
            updatedAt: LATER,
            draft: true,
            requiredChecks: [{ name: 'ci', state: 'failure', completedAt: LATER }],
          });
          await ctx.tick();
          await ctx.ring();
          expect(await reviewTask(ctx)).toMatchObject({
            column: 'agent-review',
            shadow_column: mode === 'shadow' ? 'agent-review' : null,
            column_epoch: task.column_epoch,
          });
          expect(await taskRows(ctx, task.id)).toEqual(before);
          const kinds = (await journal(ctx, task.id)).map((event) => event.kind);
          expect(kinds).not.toContain('task_moved');
          expect(kinds).not.toContain('task_shadow_moved');
          expect(kinds).not.toContain('turn_opened');
          expect(kinds).not.toContain('block_opened');
        },
      );

      // The round facts of PR #12: requests and reviews of `agent-bot`, the operator's login.
      const T0 = '2026-11-04T07:00:00.000Z';
      const T1 = '2026-11-04T07:10:00.000Z';
      const T2 = '2026-11-04T07:20:00.000Z';
      const T3 = '2026-11-04T07:30:00.000Z';
      const T4 = '2026-11-04T07:40:00.000Z';
      const us = { kind: 'user', id: 'agent-bot' } as const;
      const asked = { reviewRequests: [{ ...us, asCodeOwner: false }] };
      const requested = (at: string) => ({ type: 'requested' as const, reviewer: us, at });
      const changesRequested = {
        id: 'review-1',
        state: 'changes_requested' as const,
        commitSha: A,
        submittedAt: T1,
      };
      /** The PR asked of us, then our changes requested on head A. */
      const firstRound = [
        { ...asked, requestEvents: [requested(T0)], ownReviews: [], updatedAt: T0 },
        {
          reviewRequests: [],
          requestEvents: [requested(T0)],
          ownReviews: [changesRequested],
          updatedAt: T1,
        },
      ] satisfies Partial<PrFacts>[];
      const shadowMoves = async (ctx: Board, taskId: number) =>
        (await journal(ctx, taskId))
          .filter((event) => event.kind === 'task_shadow_moved')
          .map((event) => JSON.parse(event.payload) as unknown);
      const MODES = ['on', 'shadow'] as const;
      /** Reviews on, with `rev` running agent-review. */
      const ON = { reviewsMode: 'on', reviewsOrchestrator: 'rev' } as const;
      const DAY = 86_400_000;
      /** The column the dispatcher works the task from: the shadow column in shadow mode. */
      const worked = (task: { column: string; shadow_column: string | null }) =>
        task.shadow_column ?? task.column;
      /** The task's real moves with their actor. */
      const realMoves = async (ctx: Board, taskId: number) =>
        (await journal(ctx, taskId))
          .filter((event) => event.kind === 'task_moved')
          .map((event) => ({ actor: event.actor, ...(JSON.parse(event.payload) as object) }));
      /** The task's moves of the column `mode` moves, as journaled. */
      const movesOf = async (ctx: Board, taskId: number, mode: 'on' | 'shadow') =>
        (await journal(ctx, taskId))
          .filter((event) => event.kind === (mode === 'on' ? 'task_moved' : 'task_shadow_moved'))
          .map((event) => JSON.parse(event.payload) as unknown);
      const reviewTurns = (ctx: Board, taskId: number) =>
        ctx.store.db
          .selectFrom('turn')
          .selectAll()
          .where('task_id', '=', taskId)
          .orderBy('id')
          .execute();
      const openReviewTurn = async (ctx: Board, taskId: number) =>
        (await reviewTurns(ctx, taskId)).find((turn) => turn.closed_at === null) ?? null;
      /** The weekly archive slot passes: four days on, an unchanged poll of the repo, a tick. */
      async function slot(ctx: Board, facts: Partial<PrFacts>) {
        ctx.wait(4 * DAY);
        await ctx.reviewPr(facts);
        await ctx.tick();
      }
      /** `firstRound[0]` merged with no review of ours. */
      const merged = {
        ...firstRound[0],
        reviewRequests: [],
        state: 'merged',
        mergedAt: LATER,
        updatedAt: LATER,
      } satisfies Partial<PrFacts>;
      /** The request to us withdrawn with no review of ours. */
      const withdrawn = {
        reviewRequests: [],
        requestEvents: [requested(T0), { ...requested(T1), type: 'removed' }],
        ownReviews: [],
        updatedAt: T1,
      } satisfies Partial<PrFacts>;
      const requestedAfterWithdrawal = {
        ...asked,
        requestEvents: [requested(T0), { ...requested(T1), type: 'removed' }, requested(T2)],
        ownReviews: [],
        updatedAt: T2,
      } satisfies Partial<PrFacts>;
      /** After `firstRound`, a review is asked of us again. */
      const requestedAgain = {
        ...asked,
        requestEvents: [requested(T0), requested(T2)],
        ownReviews: [changesRequested],
        updatedAt: T2,
      } satisfies Partial<PrFacts>;

      it('opens no turn and rings nobody in shadow with an orchestrator and a curator bound', async () => {
        const ctx = await started({
          reviewsMode: 'shadow',
          reviewsOrchestrator: 'rev',
          curator: true,
        });
        await ctx.reviewPr(firstRound[0]);
        const task = await reviewTask(ctx);
        await ctx.reviewPr(firstRound[1]);
        await ctx.reviewPr(requestedAgain);
        await ctx.tick();
        await ctx.ring();
        expect(await reviewTask(ctx)).toMatchObject({
          column: 'agent-review',
          shadow_column: 'agent-review',
        });
        expect(await shadowMoves(ctx, task.id)).toEqual([
          { from: 'agent-review', to: 'author', reason: 'verdict' },
          { from: 'author', to: 'agent-review', reason: 'review_due' },
        ]);
        expect(await taskRows(ctx, task.id)).toEqual([[], [], [], [], []]);
      });

      // How a PR ends a reviews task, over the first request `firstRound[0]`.
      const endings: [string, ReviewsDoneReason, Partial<PrFacts>][] = [
        ['merged after a review of ours', 'merged', { ...merged, ownReviews: [changesRequested] }],
        ['merged with no review of ours', 'merged_before_review', merged],
        ['closed', 'closed', { ...firstRound[0], state: 'closed', updatedAt: LATER }],
        ['withdrawn', 'request_withdrawn', withdrawn],
      ];
      const TAILS: Record<string, string> = {
        closed: '; a reopen returns it',
        request_withdrawn: '; a new review request returns it',
      };
      it.each(
        MODES.flatMap((mode) =>
          endings.map(([name, reason, patch]) => [mode, name, reason, patch] as const),
        ),
      )(
        'ends the task in Done with its reason and keeps it on the board (%s, %s)',
        async (mode, _name, reason, patch) => {
          const ctx = await started({ reviewsMode: mode, reviewsOrchestrator: 'rev' });
          await ctx.reviewPr(firstRound[0]);
          await ctx.reviewPr(patch);
          const task = await reviewTask(ctx);
          expect(task).toMatchObject({ membership: 'active', archive_reason: null });
          expect(worked(task)).toBe('done');
          expect(task.terminal_at).not.toBeNull();
          expect(await movesOf(ctx, task.id, mode)).toEqual([
            { from: 'agent-review', to: 'done', reason },
          ]);
          expect(await openReviewTurn(ctx, task.id)).toBeNull();
          expect((await ctx.statusRows()).find((row) => row.key === 'o/r#12')).toMatchObject({
            flow: 'reviews',
            doneReason: reason,
          });
          expect((await ctx.keyed('o/r#12').get()).task).toEqual({
            key: 'o/r#12',
            project: 'proj',
            column: task.column,
            membership: 'active',
            flow: 'reviews',
            doneReason: reason,
          });
          expect((await ctx.keyed('o/r#12').why()).waitsFor).toEqual({
            kind: 'done',
            actor: null,
            text: `nothing: o/r#12 ended (${reason})${TAILS[reason] ?? ''}`,
          });
          // A dev row carries neither field.
          const dev = (await ctx.statusRows()).find((row) => row.key === KEY);
          expect(dev).toBeDefined();
          expect(dev).not.toHaveProperty('flow');
          expect(dev).not.toHaveProperty('doneReason');
          expect(Object.keys((await ctx.get()).task)).toEqual([
            'key',
            'project',
            'column',
            'membership',
          ]);
        },
      );

      // Where the task is when its PR ends, with the facts that put it there over `firstRound[0]`.
      const ended: [AnyColumnId, Partial<PrFacts>][] = [
        ['agent-review', { ...firstRound[0] }],
        ['author', { ...firstRound[1] }],
        [
          'approved',
          { ...firstRound[1], ownReviews: [{ ...changesRequested, state: 'approved' }] },
        ],
        ['done', withdrawn],
      ];
      it.each(
        MODES.flatMap((mode) =>
          ended.flatMap(([where, facts]) =>
            (['merged', 'closed'] as const).map((end) => [mode, where, end, facts] as const),
          ),
        ),
      )(
        'closes the open blocks once the PR ends (%s, from %s, %s)',
        async (mode, where, end, facts) => {
          const ctx = await started({ reviewsMode: mode, reviewsOrchestrator: 'rev' });
          await ctx.reviewPr(firstRound[0]);
          const ask = async () => {
            const subject = taskSubject(await reviewTask(ctx));
            return ctx.store.transaction((trx) =>
              openBlock(
                trx,
                subject,
                'needs_input',
                'Which head?',
                { actor: REV, at: ctx.at() },
                ctx.config(),
              ),
            );
          };
          const openBlocks = async () =>
            ctx.store.db
              .selectFrom('block')
              .select('id')
              .where('task_id', '=', (await reviewTask(ctx)).id)
              .where('state', '=', 'open')
              .execute();
          const first = await ask();
          if (where !== 'agent-review')
            await ctx.reviewPr({ ...facts, updatedAt: '2026-11-04T08:30:00.000Z' });
          expect(worked(await reviewTask(ctx))).toBe(where);
          if (where === 'done') {
            // The withdrawn request closed the first block; a question asked in Done stays open.
            expect(await openBlocks()).toEqual([]);
            await ask();
          }
          expect((await openBlocks()).length).toBe(1);
          // A question the operator answered, its answer rung to the idle orchestrator, unread.
          const answered = await ask();
          await ctx.answer('operator', `B${String(answered.id)}`, 'Head A.');
          await ctx.session({ ...sessionFacts('rev-1', 'rev'), health: 'waiting' });
          await ctx.ring();
          const answerRings = async () =>
            ctx.store.db
              .selectFrom('notification')
              .innerJoin('outbox', 'outbox.id', 'notification.last_outbox_id')
              .select(['notification.acked_at', 'outbox.state', 'outbox.last_error'])
              .where('notification.task_id', '=', (await reviewTask(ctx)).id)
              .where('notification.kind', '=', 'answer')
              .execute();
          expect(await answerRings()).toEqual([
            { acked_at: null, state: 'pending', last_error: null },
          ]);
          const ending = {
            ...facts,
            state: end,
            ...(end === 'merged' ? { mergedAt: LATER } : {}),
            updatedAt: LATER,
          } satisfies Partial<PrFacts>;
          await ctx.reviewPr(ending);
          const task = await reviewTask(ctx);
          expect(worked(task)).toBe('done');
          expect(task).toMatchObject({ membership: 'active' });
          expect(await openBlocks()).toEqual([]);
          const closed = await ctx.store.db
            .selectFrom('block')
            .select(['id', 'outcome', 'unblocked_by'])
            .where('task_id', '=', task.id)
            .where('id', '!=', answered.id)
            .orderBy('id')
            .execute();
          expect(closed.map(({ outcome, unblocked_by }) => ({ outcome, unblocked_by }))).toEqual(
            closed.map(() => ({ outcome: 'archived', unblocked_by: 'system' })),
          );
          expect(closed[0]?.id).toBe(first.id);
          // The unread answer rings no more: its queued ring is cancelled, its series ended.
          expect(await answerRings()).toEqual([
            { acked_at: ctx.at(), state: 'dead', last_error: 'superseded' },
          ]);
          // An unchanged later read writes nothing; no ring follows and no item is raised.
          const rows = async () =>
            Promise.all(
              (['notification', 'outbox', 'operator_item'] as const).map((table) =>
                ctx.store.db.selectFrom(table).selectAll().execute(),
              ),
            );
          const before = await rows();
          const events = (await journal(ctx, task.id)).length;
          // Three hourly passes outlast a whole ring series, short of the archive slot.
          for (let hour = 0; hour < 3; hour++) {
            ctx.wait(DAY / 24);
            await ctx.reviewPr(ending);
            await ctx.tick();
            await ctx.ring();
          }
          expect((await journal(ctx, task.id)).length).toBe(events);
          expect(await rows()).toEqual(before);
        },
      );

      // A reviews task in Done stays active until the archive slot; its closed PR is the end
      // of the task, not a dev anomaly for the operator.
      it.each(MODES)(
        'raises no pr-closed item or block for a reviews PR closed unmerged (%s)',
        async (mode) => {
          const ctx = await started({ reviewsMode: mode, reviewsOrchestrator: 'rev' });
          await ctx.reviewPr(firstRound[0]);
          const closed = { ...firstRound[0], state: 'closed', updatedAt: LATER } as const;
          await ctx.reviewPr(closed);
          const task = await reviewTask(ctx);
          expect(worked(task)).toBe('done');
          // Complete polls of the repo after the close, then a tick that derives the inbox.
          ctx.wait(DAY);
          await ctx.reviewPr(closed);
          await ctx.tick();
          ctx.wait(DAY);
          await ctx.reviewPr(closed);
          await ctx.tick();
          expect(await reviewTask(ctx)).toMatchObject({ membership: 'active' });
          const [, , blocks, items] = await taskRows(ctx, task.id);
          expect(blocks).toEqual([]);
          expect(items?.map((item) => item.item_key)).toEqual([]);
        },
      );

      it('archives a Done reviews task at the archive slot, not at the merge', async () => {
        const ctx = await started(ON);
        await ctx.reviewPr(firstRound[0]);
        await ctx.reviewPr(merged);
        await ctx.tick();
        const task = await reviewTask(ctx);
        expect(task).toMatchObject({ column: 'done', membership: 'active' });
        await slot(ctx, merged);
        expect(await reviewTask(ctx)).toMatchObject({
          column: 'done',
          membership: 'archived',
          archive_reason: 'done',
        });
        const archived = (await journal(ctx, task.id)).filter((e) => e.kind === 'task_archived');
        expect(archived.map((event) => JSON.parse(event.payload) as unknown)).toEqual([
          { reason: 'done' },
        ]);
        expect((await ctx.keyed('o/r#12').why()).waitsFor).toEqual({
          kind: 'archived',
          actor: null,
          text: 'nothing: o/r#12 ended (merged_before_review)',
        });
      });

      // Reopened PRs, closed while `firstRound[0]` asked us, with the facts of the reopen.
      const reopens: [string, Partial<PrFacts>, AnyColumnId, ReviewsMoveReason][] = [
        [
          'our changes requested',
          { reviewRequests: [], ownReviews: [changesRequested] },
          'author',
          'verdict',
        ],
        [
          'our approval',
          { reviewRequests: [], ownReviews: [{ ...changesRequested, state: 'approved' }] },
          'approved',
          'verdict',
        ],
        ['a round due', {}, 'agent-review', 'review_due'],
        [
          'only a comment of ours',
          { reviewRequests: [], ownReviews: [{ ...changesRequested, state: 'commented' }] },
          'agent-review',
          'no_verdict',
        ],
      ];
      it.each(
        MODES.flatMap((mode) =>
          reopens.map(
            ([name, patch, column, reason]) => [mode, name, patch, column, reason] as const,
          ),
        ),
      )(
        "a reopen returns a Done task to the rules' column as a system move (%s, after %s)",
        async (mode, _name, patch, column, reason) => {
          const ctx = await started({ reviewsMode: mode, reviewsOrchestrator: 'rev' });
          await ctx.reviewPr(firstRound[0]);
          const open = { ...firstRound[0], ...patch };
          await ctx.reviewPr({ ...open, state: 'closed', updatedAt: LATER });
          const done = await reviewTask(ctx);
          expect(worked(done)).toBe('done');
          await ctx.reviewPr({ ...open, updatedAt: LATEST });
          const task = await reviewTask(ctx);
          expect(task).toMatchObject({ membership: 'active', terminal_at: null });
          expect(worked(task)).toBe(column);
          expect((await movesOf(ctx, task.id, mode)).at(-1)).toEqual({
            from: 'done',
            to: column,
            reason,
          });
          const kind = mode === 'on' ? 'task_moved' : 'task_shadow_moved';
          expect((await journal(ctx, task.id)).findLast((e) => e.kind === kind)?.actor).toBe(
            'system',
          );
          const turn = await openReviewTurn(ctx, task.id);
          if (mode === 'on' && reason === 'review_due')
            expect(turn).toMatchObject({
              column: 'agent-review',
              role: 'orchestrator:agent-review',
            });
          else expect(turn).toBeNull();
          if (mode === 'on' && column === 'author')
            expect((await ctx.keyed('o/r#12').why()).waitsFor).toEqual({
              kind: 'merge',
              actor: 'human',
              text: 'merge or close of o/r#12 (a human)',
            });
          expect((await ctx.keyed('o/r#12').get()).task).not.toHaveProperty('doneReason');
        },
      );

      it.each(['on', 'shadow'] as const)(
        'a new request returns a Done task to agent-review as a system move (%s)',
        async (mode) => {
          const ctx = await started({ reviewsMode: mode, reviewsOrchestrator: 'rev' });
          await ctx.reviewPr(firstRound[0]);
          await ctx.reviewPr(withdrawn);
          await ctx.reviewPr(requestedAfterWithdrawal);
          const task = await reviewTask(ctx);
          expect(worked(task)).toBe('agent-review');
          expect(await movesOf(ctx, task.id, mode)).toEqual([
            { from: 'agent-review', to: 'done', reason: 'request_withdrawn' },
            { from: 'done', to: 'agent-review', reason: 'review_due' },
          ]);
          const turn = await openReviewTurn(ctx, task.id);
          if (mode === 'on')
            expect(turn).toMatchObject({
              column: 'agent-review',
              role: 'orchestrator:agent-review',
            });
          else expect(turn).toBeNull();
        },
      );

      it.each(['on', 'shadow'] as const)(
        'a reopen whose request was withdrawn stays in Done and shows request_withdrawn (%s)',
        async (mode) => {
          const ctx = await started({ reviewsMode: mode, reviewsOrchestrator: 'rev' });
          await ctx.reviewPr(firstRound[0]);
          const closed = {
            state: 'closed',
            reviewRequests: [],
            requestEvents: [requested(T0), { ...requested(T1), type: 'removed' }],
            ownReviews: [],
            updatedAt: LATER,
          } satisfies Partial<PrFacts>;
          await ctx.reviewPr(closed);
          const task = await reviewTask(ctx);
          expect(worked(task)).toBe('done');
          expect(await movesOf(ctx, task.id, mode)).toEqual([
            { from: 'agent-review', to: 'done', reason: 'closed' },
          ]);
          const events = (await journal(ctx, task.id)).length;
          await ctx.reviewPr({ ...closed, state: 'open', updatedAt: LATEST });
          expect(worked(await reviewTask(ctx))).toBe('done');
          expect(
            (await journal(ctx, task.id))
              .slice(events)
              .filter((e) => e.kind === 'task_moved' || e.kind === 'task_shadow_moved'),
          ).toEqual([]);
          expect((await ctx.keyed('o/r#12').get()).task.doneReason).toBe('request_withdrawn');
          expect((await ctx.statusRows()).find((row) => row.key === 'o/r#12')?.doneReason).toBe(
            'request_withdrawn',
          );
          expect((await ctx.keyed('o/r#12').why()).waitsFor).toMatchObject({
            kind: 'done',
            text: 'nothing: o/r#12 ended (request_withdrawn); a new review request returns it',
          });
        },
      );

      // A task the slot archived from Done, and the read that brings it back.
      const revivals: [string, Partial<PrFacts>, Partial<PrFacts>, AnyColumnId, string, string][] =
        [
          [
            'reopen',
            { ...firstRound[1], state: 'closed', updatedAt: LATER },
            { ...firstRound[1], updatedAt: LATEST },
            'author',
            'verdict',
            'Back in author: PR o/r#12 reopened (verdict)',
          ],
          [
            'new request',
            withdrawn,
            requestedAfterWithdrawal,
            'agent-review',
            'review_due',
            'Back in agent-review: PR o/r#12 requested for review again (review_due)',
          ],
        ];
      it.each(MODES.flatMap((mode) => revivals.map((row) => [mode, ...row] as const)))(
        "revives a task the slot archived from Done into the rules' column, naming the cause (%s, %s)",
        async (mode, cause, end, back, column, reason, summary) => {
          const ctx = await started({ reviewsMode: mode, reviewsOrchestrator: 'rev' });
          await ctx.reviewPr(firstRound[0]);
          await ctx.reviewPr(end);
          await slot(ctx, end);
          const archived = await reviewTask(ctx);
          expect(archived).toMatchObject({ membership: 'archived', archive_reason: 'done' });
          expect(worked(archived)).toBe('done');
          await ctx.reviewPr(back);
          const task = await reviewTask(ctx);
          expect(task).toMatchObject({
            membership: 'active',
            archive_reason: null,
            terminal_at: null,
          });
          expect(worked(task)).toBe(column);
          const added = () =>
            journal(ctx, task.id).then((events) =>
              events
                .filter((e) => e.kind === 'task_added')
                .map((e) => JSON.parse(e.payload) as unknown),
            );
          expect(await added()).toEqual([
            expect.objectContaining({ column: 'agent-review', foundBy: 'review' }),
            {
              column,
              repo: 'o/r',
              pr: 12,
              reason,
              ...(cause === 'reopen' ? { reopened: true } : { startedBy: 're_request' }),
            },
          ]);
          expect((await movesOf(ctx, task.id, mode)).at(-1)).toEqual({
            from: 'done',
            to: column,
            reason,
          });
          expect((await ctx.keyed('o/r#12').history()).events.map((e) => e.summary)).toContain(
            summary,
          );
          // Further unchanged reads bring nothing back again.
          await ctx.reviewPr(back);
          await ctx.reviewPr(back);
          expect(await added()).toHaveLength(2);
        },
      );

      it('summarizes a stored revival with no reason and one on our verdict', async () => {
        const ctx = await started({ reviewsMode: 'shadow' });
        await ctx.reviewPr();
        const task = await reviewTask(ctx);
        const first = await ctx.store.db
          .selectFrom('event')
          .select(['at', 'project', 'task_id', 'kind', 'actor', 'actor_ref', 'v'])
          .where('task_id', '=', task.id)
          .where('kind', '=', 'task_added')
          .executeTakeFirstOrThrow();
        // A revival journaled before the reason, then one the round rules place on our verdict.
        for (const payload of [
          { column: 'done', repo: 'o/r', pr: 12, reopened: true },
          { column: 'approved', repo: 'o/r', pr: 12, reason: 'verdict' },
        ])
          await ctx.store.db
            .insertInto('event')
            .values({ ...first, payload: JSON.stringify(payload) })
            .execute();
        const summaries = (await ctx.keyed('o/r#12').history()).events
          .filter((event) => event.kind === 'task_added')
          .map((event) => event.summary);
        expect(summaries.slice(1)).toEqual([
          'Back in done: PR o/r#12 reopened',
          'Back in approved: PR o/r#12 reviewed by us (verdict)',
        ]);
      });

      it('a board-archived task whose rules give Done stays archived across unchanged reads and slots', async () => {
        const ctx = await started(ON);
        await ctx.reviewPr(firstRound[0]);
        await ctx.reviewPr(withdrawn);
        await slot(ctx, withdrawn);
        const task = await reviewTask(ctx);
        expect(task).toMatchObject({ membership: 'archived', archive_reason: 'done' });
        const events = (await journal(ctx, task.id)).length;
        for (let read = 0; read < 3; read++) await ctx.reviewPr(withdrawn);
        await ctx.tick();
        ctx.wait(7 * DAY);
        await ctx.reviewPr(withdrawn);
        await ctx.tick();
        expect(await reviewTask(ctx)).toMatchObject({
          membership: 'archived',
          archive_reason: 'done',
        });
        expect((await journal(ctx, task.id)).slice(events)).toEqual([]);
        expect((await ctx.keyed('o/r#12').why()).waitsFor).toEqual({
          kind: 'archived',
          actor: null,
          text: 'nothing: o/r#12 ended (request_withdrawn); a new review request brings the task back',
        });
      });

      // A task 1.9.0 archived at its PR's end, with its column still agent-review.
      it.each<[string, Partial<PrFacts>, ReviewsDoneReason]>([
        ['merged with round facts', merged, 'merged_before_review'],
        [
          'closed with round facts',
          { ...firstRound[0], state: 'closed', updatedAt: LATER },
          'closed',
        ],
        [
          'merged without round facts',
          { ...merged, requestEvents: undefined, ownReviews: undefined },
          'merged',
        ],
        [
          'closed without round facts',
          { state: 'closed', updatedAt: LATER, requestEvents: undefined, ownReviews: undefined },
          'closed',
        ],
      ])(
        "a task the board archived at its PR's end with no move into Done shows its done reason (%s)",
        async (_name, end, reason) => {
          const ctx = await started({ reviewsMode: 'shadow' });
          await ctx.reviewPr(firstRound[0]);
          await scanTransaction(
            ctx.store,
            ctx.config(),
            async (trx) => {
              const task = await trx
                .selectFrom('task')
                .selectAll()
                .where('key', '=', 'o/r#12')
                .executeTakeFirstOrThrow();
              await archiveTask(trx, { task, reason: 'done', actor: 'system', at: ctx.at() });
            },
            { now: () => Date.parse(ctx.at()) },
          );
          await ctx.reviewPr(end);
          const task = await reviewTask(ctx);
          expect(task).toMatchObject({ membership: 'archived', column: 'agent-review' });
          expect(
            (await journal(ctx, task.id)).filter(
              (e) => e.kind === 'task_moved' || e.kind === 'task_shadow_moved',
            ),
          ).toEqual([]);
          expect((await ctx.keyed('o/r#12').get()).task.doneReason).toBe(reason);
          expect((await ctx.keyed('o/r#12').why()).waitsFor).toMatchObject({
            kind: 'archived',
            text: `nothing: o/r#12 ended (${reason})${reason === 'closed' ? '; a reopen brings the task back' : ''}`,
          });
        },
      );

      // How the board archived the task, whatever column the archived row kept, and the facts of
      // the reopen. New-head rounds are off, so a dismissal on an older head places nothing.
      const approval = { id: 'review-1', commitSha: A, submittedAt: T1 };
      const approvedOnA = {
        reviewRequests: [],
        requestEvents: [requested(T0)],
        ownReviews: [{ ...approval, state: 'approved' as const }],
        updatedAt: T1,
      } satisfies Partial<PrFacts>;
      const closedApproved = {
        ...approvedOnA,
        state: 'closed',
        updatedAt: LATER,
      } satisfies Partial<PrFacts>;
      const OFF = { ...ON, reviewsRoundOnNewHead: false } as const;
      /** 1.9.0 archived a task at its PR's end and left its column as it was. */
      const archiveAsIn190 = (ctx: Board) =>
        scanTransaction(
          ctx.store,
          ctx.config(),
          async (trx) => {
            const task = await trx
              .selectFrom('task')
              .selectAll()
              .where('key', '=', 'o/r#12')
              .executeTakeFirstOrThrow();
            await archiveTask(trx, { task, reason: 'done', actor: 'system', at: ctx.at() });
          },
          { now: () => Date.parse(ctx.at()) },
        );
      const archivals: [string, (ctx: Board) => Promise<void>][] = [
        [
          'Done in on',
          async (ctx) => {
            await ctx.reviewPr(firstRound[0]);
            await ctx.reviewPr(approvedOnA);
            await ctx.reviewPr(closedApproved);
            await slot(ctx, closedApproved);
          },
        ],
        [
          'shadow Done cleared by a switch to on',
          async (ctx) => {
            await ctx.reviewPr(firstRound[0]);
            await ctx.reviewPr(approvedOnA);
            ctx.restart({ ...OFF, reviewsMode: 'shadow' });
            await ctx.reviewPr(closedApproved);
            await slot(ctx, closedApproved);
            ctx.restart(OFF);
            await ctx.tick();
          },
        ],
        [
          '1.9.0 archive in agent-review',
          async (ctx) => {
            await ctx.reviewPr(firstRound[0]);
            await archiveAsIn190(ctx);
            await ctx.reviewPr({ ...firstRound[0], state: 'closed', updatedAt: LATER });
          },
        ],
        [
          '1.9.0 archive in approved',
          async (ctx) => {
            await ctx.reviewPr(firstRound[0]);
            await ctx.reviewPr(approvedOnA);
            await archiveAsIn190(ctx);
            await ctx.reviewPr(closedApproved);
          },
        ],
      ];
      const reopenFacts: [string, Partial<PrFacts>, AnyColumnId][] = [
        [
          'dismissed on an older head',
          {
            reviewRequests: [],
            requestEvents: [requested(T0)],
            ownReviews: [{ ...approval, state: 'dismissed' }],
            headSha: B,
          },
          'agent-review',
        ],
        [
          'only a comment of ours',
          {
            reviewRequests: [],
            requestEvents: [requested(T0)],
            ownReviews: [{ ...approval, state: 'commented' }],
          },
          'agent-review',
        ],
        ['our changes requested', { ...firstRound[1] }, 'author'],
        ['our approval on the head', approvedOnA, 'approved'],
      ];
      it.each(
        archivals.flatMap(([way, archive]) =>
          reopenFacts.map(
            ([facts, reopen, column]) => [way, facts, archive, reopen, column] as const,
          ),
        ),
      )(
        'a revived task lands where its revival journaled it and stays (%s; %s)',
        async (_way, _facts, archive, reopen, column) => {
          const ctx = await started(OFF);
          await archive(ctx);
          expect(await reviewTask(ctx)).toMatchObject({
            membership: 'archived',
            archive_reason: 'done',
            shadow_column: null,
          });
          const back = { ...reopen, state: 'open', updatedAt: LATEST } satisfies Partial<PrFacts>;
          await ctx.reviewPr(back);
          const task = await reviewTask(ctx);
          const added = (await journal(ctx, task.id)).filter((e) => e.kind === 'task_added');
          expect(added).toHaveLength(2);
          expect(JSON.parse(added[1]?.payload ?? '{}')).toMatchObject({ column, reopened: true });
          expect(task).toMatchObject({ membership: 'active', column, shadow_column: null });
          const events = (await journal(ctx, task.id)).length;
          await ctx.reviewPr(back);
          await ctx.tick();
          expect(await reviewTask(ctx)).toMatchObject({ column, shadow_column: null });
          expect(
            (await journal(ctx, task.id))
              .slice(events)
              .filter((e) => e.kind === 'task_moved' || e.kind === 'task_shadow_moved'),
          ).toEqual([]);
        },
      );

      it('follows the round rules in the shadow column', async () => {
        const ctx = await started({ reviewsMode: 'shadow' });
        await ctx.reviewPr(firstRound[0]);
        const task = await reviewTask(ctx);
        expect(task).toMatchObject({ column: 'agent-review', shadow_column: 'agent-review' });
        const before = await taskRows(ctx, task.id);
        await ctx.reviewPr(firstRound[1]);
        expect(await reviewTask(ctx)).toMatchObject({ shadow_column: 'author' });
        expect(await shadowMoves(ctx, task.id)).toEqual([
          { from: 'agent-review', to: 'author', reason: 'verdict' },
        ]);
        // A new head after changes requested journals nothing: the author has the next step.
        await ctx.reviewPr({ ...firstRound[1], headSha: B, updatedAt: T2 });
        expect(await reviewTask(ctx)).toMatchObject({ shadow_column: 'author' });
        expect(await shadowMoves(ctx, task.id)).toHaveLength(1);
        await ctx.reviewPr({
          ...asked,
          headSha: B,
          requestEvents: [requested(T0), requested(T2)],
          ownReviews: [changesRequested],
          updatedAt: T2,
        });
        expect(await reviewTask(ctx)).toMatchObject({ shadow_column: 'agent-review' });
        await ctx.reviewPr({
          reviewRequests: [],
          headSha: B,
          requestEvents: [requested(T0), requested(T2), { ...requested(T3), type: 'removed' }],
          ownReviews: [changesRequested],
          updatedAt: T3,
        });
        expect(await reviewTask(ctx)).toMatchObject({
          membership: 'active',
          column: 'agent-review',
          shadow_column: 'done',
          column_epoch: task.column_epoch,
          position: task.position,
        });
        // Done is not final: a new request places the task in Review again.
        await ctx.reviewPr({
          ...asked,
          headSha: B,
          requestEvents: [
            requested(T0),
            requested(T2),
            { ...requested(T3), type: 'removed' },
            requested(T4),
          ],
          ownReviews: [changesRequested],
          updatedAt: T4,
        });
        expect(await reviewTask(ctx)).toMatchObject({
          membership: 'active',
          column: 'agent-review',
          shadow_column: 'agent-review',
        });
        const moves = [
          { from: 'agent-review', to: 'author', reason: 'verdict' },
          { from: 'author', to: 'agent-review', reason: 'review_due' },
          { from: 'agent-review', to: 'done', reason: 'request_withdrawn' },
          { from: 'done', to: 'agent-review', reason: 'review_due' },
        ];
        expect(await shadowMoves(ctx, task.id)).toEqual(moves);
        expect(await taskRows(ctx, task.id)).toEqual(before);
        expect(
          (await ctx.keyed('o/r#12').why()).moves.map(({ kind, from, to, reason }) => ({
            kind,
            from,
            to,
            reason,
          })),
        ).toEqual(moves.map((move) => ({ kind: 'task_shadow_moved', ...move })));
        expect((await ctx.keyed('o/r#12').history()).events.map((e) => e.summary)).toContain(
          'Would move agent-review → author (shadow mode): verdict',
        );
      });

      it('moves a dismissed approval on the head to author and back on a new request', async () => {
        const ctx = await started({ reviewsMode: 'shadow' });
        const approval = { id: 'review-1', commitSha: A, submittedAt: T1 };
        await ctx.reviewPr({ ...asked, requestEvents: [requested(T0)], updatedAt: T0 });
        const task = await reviewTask(ctx);
        await ctx.reviewPr({
          reviewRequests: [],
          requestEvents: [requested(T0)],
          ownReviews: [{ ...approval, state: 'approved' }],
          updatedAt: T1,
        });
        expect(await reviewTask(ctx)).toMatchObject({ shadow_column: 'approved' });
        // GitHub keeps the review and changes its state; the head stays A.
        await ctx.reviewPr({
          reviewRequests: [],
          requestEvents: [requested(T0)],
          ownReviews: [{ ...approval, state: 'dismissed' }],
          updatedAt: T2,
        });
        expect(await reviewTask(ctx)).toMatchObject({
          column: 'agent-review',
          shadow_column: 'author',
        });
        await ctx.reviewPr({
          ...asked,
          requestEvents: [requested(T0), requested(T3)],
          ownReviews: [{ ...approval, state: 'dismissed' }],
          updatedAt: T3,
        });
        expect(await reviewTask(ctx)).toMatchObject({ shadow_column: 'agent-review' });
        const moves = [
          { from: 'agent-review', to: 'approved', reason: 'verdict' },
          { from: 'approved', to: 'author', reason: 'approval_dismissed' },
          { from: 'author', to: 'agent-review', reason: 'review_due' },
        ];
        expect(await shadowMoves(ctx, task.id)).toEqual(moves);
        expect(
          (await ctx.keyed('o/r#12').why()).moves.map(({ kind, from, to, reason }) => ({
            kind,
            from,
            to,
            reason,
          })),
        ).toEqual(moves.map((move) => ({ kind: 'task_shadow_moved', ...move })));
        expect((await ctx.keyed('o/r#12').history()).events.map((e) => e.summary)).toContain(
          'Would move approved → author (shadow mode): approval_dismissed',
        );
      });

      it('moves the column by the round rules with reviews on; unbound, it opens no turn', async () => {
        const ctx = await started({ reviewsMode: 'on' });
        for (const patch of firstRound) await ctx.reviewPr(patch);
        await ctx.tick();
        const task = await reviewTask(ctx);
        expect(task).toMatchObject({ column: 'author', shadow_column: null, column_epoch: 1 });
        expect(await shadowMoves(ctx, task.id)).toEqual([]);
        expect(await realMoves(ctx, task.id)).toEqual([
          { actor: 'system', from: 'agent-review', to: 'author', reason: 'verdict' },
        ]);
        expect(await taskRows(ctx, task.id)).toEqual([[], [], [], [], []]);
      });

      it('adopts the reviews shadow column on a switch to on and closes reviews turns on the switch back', async () => {
        const ctx = await started({ reviewsMode: 'shadow', reviewsOrchestrator: 'rev' });
        for (const patch of firstRound) await ctx.reviewPr(patch);
        const task = await reviewTask(ctx);
        expect(task).toMatchObject({ column: 'agent-review', shadow_column: 'author' });
        const events = (await ctx.events()).length;
        ctx.restart(ON);
        await ctx.tick();
        const after = (await ctx.events()).slice(events);
        expect(
          after
            .filter((event) => event.kind === 'dispatcher_mode_changed')
            .map((event) => event.payload),
        ).toEqual([{ from: 'shadow', to: 'on', flow: 'reviews' }]);
        expect(await realMoves(ctx, task.id)).toEqual([
          { actor: 'system', from: 'agent-review', to: 'author', reason: 'mode_changed' },
        ]);
        expect(await reviewTask(ctx)).toMatchObject({
          column: 'author',
          shadow_column: null,
          column_epoch: task.column_epoch + 1,
        });
        // A new request opens a round; the switch back to shadow closes its turn.
        await ctx.reviewPr(requestedAgain);
        expect(await openReviewTurn(ctx, task.id)).toMatchObject({
          column: 'agent-review',
          role: 'orchestrator:agent-review',
        });
        ctx.restart({ reviewsMode: 'shadow', reviewsOrchestrator: 'rev' });
        await ctx.tick();
        expect(await openReviewTurn(ctx, task.id)).toBeNull();
        expect((await reviewTurns(ctx, task.id)).map((turn) => turn.closed_reason)).toContain(
          'mode_changed',
        );
        expect(await reviewTask(ctx)).toMatchObject({
          column: 'agent-review',
          shadow_column: null,
        });
      });

      it.each(['on', 'shadow'] as const)(
        'a dev mode switch leaves reviews tasks, shadow columns and turns alone (reviews %s)',
        async (reviews) => {
          const ctx = await started({
            mode: 'shadow',
            reviewsMode: reviews,
            reviewsOrchestrator: 'rev',
          });
          await ctx.reviewPr(firstRound[0]);
          if (reviews === 'shadow') await ctx.reviewPr(firstRound[1]);
          const task = await reviewTask(ctx);
          const turns = await ctx.store.db
            .selectFrom('turn')
            .selectAll()
            .where('task_id', '=', task.id)
            .execute();
          expect(turns).toHaveLength(reviews === 'on' ? 1 : 0);
          ctx.restart({ mode: 'on', reviewsMode: reviews, reviewsOrchestrator: 'rev' });
          await ctx.tick();
          ctx.restart({ mode: 'shadow', reviewsMode: reviews, reviewsOrchestrator: 'rev' });
          await ctx.tick();
          expect(
            (await ctx.events('dispatcher_mode_changed')).map((event) => event.payload),
          ).toEqual([
            { from: 'shadow', to: 'on', flow: 'dev' },
            { from: 'on', to: 'shadow', flow: 'dev' },
          ]);
          expect(await reviewTask(ctx)).toEqual(task);
          expect(
            await ctx.store.db
              .selectFrom('turn')
              .selectAll()
              .where('task_id', '=', task.id)
              .execute(),
          ).toEqual(turns);
        },
      );

      it('leaves the columns once the flow is removed', async () => {
        const ctx = await started({ reviewsMode: 'shadow' });
        for (const patch of firstRound) await ctx.reviewPr(patch);
        const before = await reviewTask(ctx);
        const moves = await shadowMoves(ctx, before.id);
        ctx.restart({});
        await ctx.reviewPr({
          ...asked,
          requestEvents: [requested(T0), requested(T2)],
          ownReviews: [changesRequested],
          updatedAt: T2,
        });
        await ctx.tick();
        const { column, shadow_column, column_epoch } = before;
        expect(await reviewTask(ctx)).toMatchObject({ column, shadow_column, column_epoch });
        expect(await shadowMoves(ctx, before.id)).toEqual(moves);
      });

      it('opens one turn to the agent-review orchestrator on the head; a second request during the round opens none', async () => {
        const ctx = await started({ ...ON, curator: true });
        await ctx.reviewPr(firstRound[0]);
        const task = await reviewTask(ctx);
        const [turn, ...more] = await reviewTurns(ctx, task.id);
        expect(more).toEqual([]);
        expect(turn).toMatchObject({
          column: 'agent-review',
          epoch: task.column_epoch,
          seq: 1,
          role: 'orchestrator:agent-review',
          reason: `review due on ${A.slice(0, 7)}`,
          head_sha: A,
          closed_at: null,
        });
        const id = `T${String(turn?.id)}`;
        // Idle sessions of every role: only the one running agent-review is rung.
        for (const [session, project] of [
          ['rev-1', 'rev'],
          ['coord-1', 'coord'],
          ['cur-1', 'cur'],
          ['worker-1', 'worker'],
        ] as const)
          await ctx.session({ ...sessionFacts(session, project), health: 'waiting' });
        await ctx.ring();
        const bells = () =>
          ctx.store.db
            .selectFrom('notification')
            .select(['kind', 'role', 'recipient_session'])
            .where('task_id', '=', task.id)
            .execute();
        expect(await bells()).toEqual([
          { kind: 'turn', role: 'orchestrator:agent-review', recipient_session: 'rev-1' },
        ]);
        expect((await ctx.keyed('o/r#12').why()).waitsFor).toEqual({
          kind: 'turn',
          actor: 'orchestrator:agent-review',
          text: `agent-review turn ${id} (orchestrator:agent-review)`,
        });
        // A second request before the take, and another after it, open no turn.
        const again = (at: string) => ({
          ...asked,
          requestEvents: [requested(T0), requested(at)],
          updatedAt: at,
        });
        await ctx.reviewPr(again(T1));
        await ctx.ack(REV, id);
        await ctx.reviewPr(again(T2));
        await ctx.tick();
        await ctx.ring();
        expect(await reviewTurns(ctx, task.id)).toEqual([
          expect.objectContaining({ id: turn?.id, closed_at: null, acked_by: REV }),
        ]);
        // Neither the curator's session nor the worker's hears of the task.
        expect((await bells()).map((bell) => bell.recipient_session)).toEqual(['rev-1']);
      });

      // After the orchestrator took the round's turn and submitted it on head A.
      async function submitted(ctx: Board, task: { id: number }) {
        const [turn] = await reviewTurns(ctx, task.id);
        const id = `T${String(turn?.id)}`;
        await ctx.ack(REV, id);
        ctx.pollAnswers(
          ok({ status: 'ok', facts: reviewFacts(firstRound[0]), observedAt: ctx.at() }),
        );
        await ctx.submit(REV, id, A);
        return turn;
      }
      const comment = { ...changesRequested, state: 'commented' as const, submittedAt: LATER };
      it('after a round: a comment round and a later request open seq 2', async () => {
        const ctx = await started(ON);
        await ctx.reviewPr(firstRound[0]);
        const task = await reviewTask(ctx);
        const first = await submitted(ctx, task);
        expect(await openReviewTurn(ctx, task.id)).toBeNull();
        expect((await ctx.keyed('o/r#12').why()).waitsFor).toEqual({
          kind: 'work',
          actor: null,
          text: `a review of ours on o/r#12, or a new review request: the round on ${A.slice(0, 7)} ended without one`,
        });
        await ctx.reviewPr({
          reviewRequests: [],
          requestEvents: [requested(T0)],
          ownReviews: [comment],
          updatedAt: LATER,
        });
        expect(await openReviewTurn(ctx, task.id)).toBeNull();
        expect((await reviewTask(ctx)).column).toBe('agent-review');
        await ctx.reviewPr({
          ...asked,
          requestEvents: [requested(T0), requested(LATEST)],
          ownReviews: [comment],
          updatedAt: LATEST,
        });
        expect(await openReviewTurn(ctx, task.id)).toMatchObject({
          column: 'agent-review',
          epoch: first?.epoch,
          seq: 2,
        });
      });

      it('after a round: a lagging verdict moves to author without a turn', async () => {
        const ctx = await started(ON);
        await ctx.reviewPr(firstRound[0]);
        const task = await reviewTask(ctx);
        await submitted(ctx, task);
        expect(await openReviewTurn(ctx, task.id)).toBeNull();
        await ctx.reviewPr(firstRound[1]);
        expect(await reviewTask(ctx)).toMatchObject({ column: 'author' });
        expect(await reviewTurns(ctx, task.id)).toHaveLength(1);
        expect((await ctx.keyed('o/r#12').why()).waitsFor).toEqual({
          kind: 'merge',
          actor: 'human',
          text: 'merge or close of o/r#12 (a human)',
        });
      });

      it('after a round: a submit without a review holds until a new request', async () => {
        const ctx = await started(ON);
        await ctx.reviewPr(firstRound[0]);
        const task = await reviewTask(ctx);
        await submitted(ctx, task);
        const submit = (await journal(ctx, task.id)).find((e) => e.kind === 'task_submitted');
        expect(JSON.parse(submit?.payload ?? '{}')).not.toHaveProperty('pending');
        // The same facts read again, a tick and a ring open nothing.
        await ctx.reviewPr({ ...firstRound[0], updatedAt: LATER });
        await ctx.tick();
        await ctx.ring();
        expect(await reviewTask(ctx)).toMatchObject({ column: 'agent-review' });
        expect(await reviewTurns(ctx, task.id)).toHaveLength(1);
        await ctx.reviewPr({
          ...asked,
          requestEvents: [requested(T0), requested(LATEST)],
          ownReviews: [],
          updatedAt: LATEST,
        });
        expect(await openReviewTurn(ctx, task.id)).toMatchObject({ seq: 2 });
      });

      it('a draft before the take closes the untaken turn; a draft after the take keeps it', async () => {
        const ctx = await started(ON);
        await ctx.reviewPr(firstRound[0]);
        const task = await reviewTask(ctx);
        const [untaken] = await reviewTurns(ctx, task.id);
        await ctx.reviewPr({ ...firstRound[0], draft: true, updatedAt: LATER });
        expect(await reviewTask(ctx)).toMatchObject({ column: 'agent-review' });
        expect(await reviewTurns(ctx, task.id)).toEqual([
          expect.objectContaining({ id: untaken?.id, closed_reason: 'moved', acked_at: null }),
        ]);
        await ctx.tick();
        await ctx.ring();
        expect(await openReviewTurn(ctx, task.id)).toBeNull();
        // Ready again: a new turn on the same head; taken, then a draft leaves it running.
        await ctx.reviewPr({ ...firstRound[0], draft: false, updatedAt: LATEST });
        const turn = await openReviewTurn(ctx, task.id);
        expect(turn).toMatchObject({ seq: 2 });
        await ctx.ack(REV, `T${String(turn?.id)}`);
        await ctx.reviewPr({
          ...firstRound[0],
          draft: true,
          updatedAt: '2026-11-05T09:00:00.000Z',
        });
        expect(await openReviewTurn(ctx, task.id)).toMatchObject({
          id: turn?.id,
          acked_by: REV,
          closed_at: null,
        });
      });

      it('a push before the take closes the untaken turn and opens one on the new head; a push after the take keeps it', async () => {
        const ctx = await started(ON);
        await ctx.reviewPr(firstRound[0]);
        const task = await reviewTask(ctx);
        const [untaken] = await reviewTurns(ctx, task.id);
        expect(untaken).toMatchObject({ seq: 1, head_sha: A, closed_at: null });
        await ctx.reviewPr({ ...firstRound[0], headSha: B, updatedAt: LATER });
        expect(await reviewTask(ctx)).toMatchObject({ column: 'agent-review' });
        const [closed, fresh, ...more] = await reviewTurns(ctx, task.id);
        expect(more).toEqual([]);
        expect(closed).toMatchObject({ id: untaken?.id, closed_reason: 'moved', acked_at: null });
        expect(fresh).toMatchObject({
          epoch: untaken?.epoch,
          seq: 2,
          head_sha: B,
          reason: `review due on ${B.slice(0, 7)}`,
          closed_at: null,
        });
        // Taken, the turn runs on past a new head; its submit names the current head.
        await ctx.ack(REV, `T${String(fresh?.id)}`);
        await ctx.reviewPr({ ...firstRound[0], headSha: 'c'.repeat(40), updatedAt: LATEST });
        await ctx.tick();
        expect(await reviewTurns(ctx, task.id)).toEqual([
          expect.objectContaining({ id: untaken?.id }),
          expect.objectContaining({ id: fresh?.id, head_sha: B, acked_by: REV, closed_at: null }),
        ]);
      });

      it('refuses the operator inbox ack of a reviews turn with takeover_required; the orchestrator takes it', async () => {
        const ctx = await started(ON);
        await ctx.reviewPr(firstRound[0]);
        const task = await reviewTask(ctx);
        const [turn] = await reviewTurns(ctx, task.id);
        const id = `T${String(turn?.id)}`;
        const rows = await ctx.rows();
        const events = (await ctx.events()).length;
        await expect(ctx.ack('operator', id)).rejects.toMatchObject({ code: 'takeover_required' });
        expect(await ctx.rows()).toEqual(rows);
        expect(await ctx.events()).toHaveLength(events);
        await expect(ctx.ack(REV, id)).resolves.toEqual({ acked: [id] });
        expect(await openReviewTurn(ctx, task.id)).toMatchObject({ id: turn?.id, acked_by: REV });
      });

      it('asks for a replacement orchestrator session when the holder of a reviews turn ends', async () => {
        const ctx = await started(ON);
        await ctx.reviewPr(firstRound[0]);
        const task = await reviewTask(ctx);
        const [turn] = await reviewTurns(ctx, task.id);
        const id = `T${String(turn?.id)}`;
        await ctx.ack(REV, id);
        ctx.wait(1_000);
        await ctx.spur('live', true, [], undefined, false, {}, [
          sessionFacts('rev-1', 'rev', true),
        ]);
        await ctx.tick();
        const items = (await ctx.operatorInbox()).items.filter(
          (item) => item.kind === 'worker_ended',
        );
        // Neither a worker nor an archive serves: only the bound orchestrator takes the turn.
        expect(items).toEqual([
          expect.objectContaining({
            task: 'o/r#12',
            action: `start a replacement session in Spur project rev; it can take ${id} and finish the round`,
          }),
        ]);
      });

      it('a blind GitHub source opens no reviews turn and moves nothing; recovery opens it', async () => {
        const ctx = await started(ON);
        await ctx.reviewPr(firstRound[0], 'o/r', 'proj', true);
        const task = await reviewTask(ctx);
        expect(await reviewTurns(ctx, task.id)).toEqual([]);
        await ctx.reviewPr(firstRound[1], 'o/r', 'proj', true);
        await ctx.tick();
        expect(await reviewTask(ctx)).toMatchObject({ column: 'agent-review' });
        expect(await realMoves(ctx, task.id)).toEqual([]);
        expect(await reviewTurns(ctx, task.id)).toEqual([]);
        await ctx.reviewPr({ ...firstRound[0], updatedAt: LATER });
        expect(await openReviewTurn(ctx, task.id)).toMatchObject({
          column: 'agent-review',
          role: 'orchestrator:agent-review',
        });
      });

      describe('the round report', () => {
        const due: Partial<PrFacts> = { ...firstRound[0] };
        type ReportInput = Parameters<Board['report']>[1];
        const C = 'c'.repeat(40);
        const found = { verdict: 'request_changes', reviewId: 'review-9', p1: 1, p2: 0, p3: 0 };
        const reports = {
          request_changes: found,
          approve: { verdict: 'approve', reviewId: 'review-9', p1: 0, p2: 0, p3: 2 },
          skipped: { verdict: 'skipped', p1: 0, p2: 0, p3: 0 },
        } as const;
        const said = (verdict: keyof typeof reports, sha = A) =>
          ({ sha, ...reports[verdict] }) as Omit<ReportInput, 'turn'>;
        const stored = (ctx: Board) =>
          ctx.store.db.selectFrom('review_report').selectAll().orderBy('id').execute();
        const reported = async (ctx: Board) =>
          (await ctx.events('review_reported')).map((event) => event.payload);
        /** A reviews task whose first round `rev-1` took on head A. */
        async function taken(options: Options = ON, facts: Partial<PrFacts> = due) {
          const ctx = await started(options);
          await ctx.reviewPr(facts);
          const task = await reviewTask(ctx);
          const [turn] = await reviewTurns(ctx, task.id);
          const id = `T${String(turn?.id)}`;
          await ctx.ack(REV, id);
          return { ctx, task, id };
        }
        /** The task's column, turns and epoch, which a late report leaves alone. */
        const state = async (ctx: Board) => {
          const task = await reviewTask(ctx);
          return { task, turns: await reviewTurns(ctx, task.id) };
        };
        /** `due` with the review the report names, posted at `submittedAt`. */
        const withReview = (
          review: Partial<NonNullable<PrFacts['ownReviews']>[number]>,
          updatedAt = LATER,
        ) =>
          ({
            reviewRequests: [],
            requestEvents: [requested(T0)],
            ownReviews: [
              { id: 'review-9', state: 'approved', commitSha: A, submittedAt: T1, ...review },
            ],
            updatedAt,
          }) satisfies Partial<PrFacts>;

        it.each([
          ['request_changes', 'author', 'verdict', undefined],
          ['approve', 'approved', 'verdict', undefined],
          ['skipped', 'done', 'skipped', 'skipped'],
        ] as const)(
          'on the current head %s closes the turn submitted and places the task in %s',
          async (verdict, column, reason, doneReason) => {
            const { ctx, task, id } = await taken();
            await expect(ctx.report(REV, { turn: id, ...said(verdict) })).resolves.toMatchObject({
              task: { key: 'o/r#12', column },
              turn: id,
              sha: A,
              verdict,
              late: false,
              closed: true,
              head: A,
            });
            expect(await reviewTurns(ctx, task.id)).toEqual([
              expect.objectContaining({ closed_reason: 'submitted' }),
            ]);
            expect(await realMoves(ctx, task.id)).toEqual([
              { actor: 'system', from: 'agent-review', to: column, reason },
            ]);
            const got = await ctx.keyed('o/r#12').get();
            expect(got.task.column).toBe(column);
            expect(got.task.doneReason).toBe(doneReason);
            expect(await stored(ctx)).toEqual([expect.objectContaining({ late: 0, author: REV })]);
            // No submit: the report is its own record.
            expect(await ctx.store.db.selectFrom('submission').selectAll().execute()).toEqual([]);
            expect(await ctx.events('task_submitted')).toEqual([]);
            const summaries = (await ctx.keyed('o/r#12').history()).events.map((e) => e.summary);
            if (verdict === 'skipped') {
              expect(summaries).toContain('Moved agent-review → done: skipped: trivial change');
              expect((await ctx.keyed('o/r#12').why()).waitsFor).toMatchObject({
                text: 'nothing: o/r#12 ended (skipped: trivial change); a new head or a new review request returns it',
              });
            }
          },
        );

        it('places the task by a newer verdict of ours than the reported approval', async () => {
          const { ctx, id } = await taken();
          const approved = { id: 'review-9', state: 'approved' as const, commitSha: A };
          await ctx.reviewPr({
            ...due,
            ownReviews: [
              { ...approved, submittedAt: T1 },
              { ...changesRequested, id: 'review-10', submittedAt: T2 },
            ],
            updatedAt: T2,
          });
          await expect(ctx.report(REV, { turn: id, ...said('approve') })).resolves.toMatchObject({
            late: false,
            task: { column: 'author' },
          });
        });

        // The poll shows the reported review before the report, after it, or never.
        it.each([
          ['before', [withReview({ state: 'commented' }, T1)], []],
          [
            'after',
            [],
            [withReview({ state: 'commented', submittedAt: '2026-11-04T08:07:30.000Z' })],
          ],
          ['not yet', [], [{ ...due, updatedAt: LATER }]],
        ] as const)(
          'keeps the accepted move when the poll shows the review %s the report',
          async (_when, earlier, later) => {
            const { ctx, task, id } = await taken();
            for (const facts of earlier) await ctx.reviewPr(facts);
            await ctx.report(REV, { turn: id, ...said('request_changes') });
            const before = await state(ctx);
            expect(before.task.column).toBe('author');
            for (const facts of later) await ctx.reviewPr(facts);
            await ctx.tick();
            await ctx.github();
            await ctx.ring();
            const after = await state(ctx);
            expect(after.turns).toHaveLength(1);
            expect(after.task).toMatchObject({
              column: 'author',
              column_epoch: before.task.column_epoch,
            });
            expect(await realMoves(ctx, task.id)).toHaveLength(1);
            const got = await ctx.keyed('o/r#12').get();
            expect(got.rounds).toEqual([expect.objectContaining({ number: 1 })]);
            expect(got.ownReviews).toEqual([]);
          },
        );

        it('applies a dismissal on GitHub of the reported approval', async () => {
          const { ctx, id } = await taken();
          await ctx.report(REV, { turn: id, ...said('approve') });
          await ctx.reviewPr(withReview({ state: 'dismissed' }));
          expect(await reviewTask(ctx)).toMatchObject({ column: 'author' });
        });

        describe('after a skip', () => {
          const pushed = { ...due, headSha: B, updatedAt: LATER };
          const askedAgain = {
            ...asked,
            requestEvents: [requested(T0), requested('2026-12-04T09:00:00.000Z')],
            ownReviews: [],
            updatedAt: LATEST,
          } satisfies Partial<PrFacts>;
          const comment = {
            id: 'review-2',
            state: 'commented' as const,
            commitSha: A,
            submittedAt: '2026-11-20T09:00:00.000Z',
          };
          const commented = { ...due, ownReviews: [comment], updatedAt: LATER };

          it.each([
            ['live', 'a new head', pushed, B, 'new_commit', 'has a new commit'],
            ['live', 'a new request', askedAgain, A, 're_request', 'requested for review again'],
            ['archived', 'a new head', pushed, B, 'new_commit', 'has a new commit'],
            [
              'archived',
              'a new request',
              askedAgain,
              A,
              're_request',
              'requested for review again',
            ],
          ] as const)(
            'brings the %s task back with a turn on %s; unchanged reads and a comment do not',
            async (where, _what, back, head, startedBy, words) => {
              const { ctx, task, id } = await taken();
              await ctx.report(REV, { turn: id, ...said('skipped') });
              if (where === 'archived') await slot(ctx, due);
              const membership = where === 'archived' ? 'archived' : 'active';
              for (const facts of [due, commented]) {
                await ctx.reviewPr(facts);
                await ctx.tick();
                expect(await reviewTask(ctx)).toMatchObject({ membership, column: 'done' });
                expect((await ctx.keyed('o/r#12').get()).task.doneReason).toBe('skipped');
                expect(await openReviewTurn(ctx, task.id)).toBeNull();
              }
              await ctx.reviewPr(back);
              expect(await reviewTask(ctx)).toMatchObject({
                membership: 'active',
                column: 'agent-review',
              });
              expect(await openReviewTurn(ctx, task.id)).toMatchObject({
                head_sha: head,
                started_by: startedBy,
              });
              if (where === 'archived')
                expect(
                  (await ctx.keyed('o/r#12').history()).events.map((e) => e.summary),
                ).toContain(`Back in agent-review: PR o/r#12 ${words} (review_due)`);
            },
          );

          it('opens no further round after a comment-only round on the new head', async () => {
            const { ctx, task, id } = await taken({ ...ON });
            await ctx.report(REV, { turn: id, ...said('skipped') });
            const onB = { ...commented, headSha: B, updatedAt: LATER };
            await ctx.reviewPr({ ...onB, ownReviews: [], updatedAt: T4 });
            const turn = await openReviewTurn(ctx, task.id);
            await ctx.ack(REV, `T${String(turn?.id)}`);
            await ctx.reviewPr({
              ...onB,
              ownReviews: [{ ...comment, commitSha: B }],
            });
            ctx.pollAnswers(
              ok({
                status: 'ok',
                facts: reviewFacts({ ...commented, headSha: B }),
                observedAt: ctx.at(),
              }),
            );
            await ctx.submit(REV, `T${String(turn?.id)}`, B);
            await ctx.tick();
            await ctx.reviewPr({
              ...onB,
              ownReviews: [{ ...comment, commitSha: B }],
              updatedAt: LATEST,
            });
            expect(await openReviewTurn(ctx, task.id)).toBeNull();
            expect((await reviewTask(ctx)).column).toBe('agent-review');
          });
        });

        it('stores a report of an old head late after a live poll and keeps the turn for the new one', async () => {
          const { ctx, id } = await taken();
          ctx.onPoll(() => ctx.reviewPr({ ...due, headSha: B, updatedAt: LATER }));
          const before = await state(ctx);
          await expect(ctx.report(REV, { turn: id, ...said('approve') })).resolves.toMatchObject({
            task: { column: 'agent-review' },
            late: true,
            closed: false,
            head: B,
          });
          expect(await state(ctx)).toMatchObject({
            task: { column: 'agent-review', column_epoch: before.task.column_epoch },
            turns: before.turns,
          });
          expect(await stored(ctx)).toEqual([
            expect.objectContaining({ late: 1, reported_sha: A, verdict: 'approve' }),
          ]);
          // The same holder reviews the new head and reports it on the same turn.
          await expect(
            ctx.report(REV, { turn: id, ...said('request_changes', B) }),
          ).resolves.toMatchObject({ task: { column: 'author' }, late: false, closed: true });
          expect((await stored(ctx)).map((row) => row.late)).toEqual([1, 0]);
        });

        it('decides by the stored head when the on-demand poll fails', async () => {
          const { ctx, id } = await taken();
          ctx.pollAnswers(err({ kind: 'timeout', message: 'No answer' }));
          await expect(ctx.report(REV, { turn: id, ...said('approve', B) })).resolves.toMatchObject(
            { late: true, closed: false, head: A },
          );
          await expect(ctx.report(REV, { turn: id, ...said('approve') })).resolves.toMatchObject({
            late: false,
            task: { column: 'approved' },
          });
        });

        it.each<[string, (ctx: Board, id: string) => Promise<unknown>]>([
          [
            'its submit',
            async (ctx, id) => {
              ctx.pollAnswers(ok({ status: 'ok', facts: reviewFacts(due), observedAt: ctx.at() }));
              await ctx.submit(REV, id, A);
            },
          ],
          ['a merge', (ctx) => ctx.reviewPr(merged)],
          [
            'a mode switch',
            async (ctx) => {
              ctx.restart({ ...ON, reviewsMode: 'shadow' });
              await ctx.tick();
            },
          ],
          ['an archive', (ctx) => ctx.keyed('o/r#12').archive()],
          [
            'a restart in shadow mode before its first tick',
            (ctx) => {
              ctx.restart({ ...ON, reviewsMode: 'shadow' });
              return Promise.resolve();
            },
          ],
        ])('stores a report after %s late and moves nothing', async (_what, end) => {
          const { ctx, id } = await taken();
          await end(ctx, id);
          const before = await state(ctx);
          await expect(
            ctx.report(REV, { turn: id, ...said('request_changes') }),
          ).resolves.toMatchObject({ late: true, closed: before.turns[0]?.closed_at !== null });
          expect(await state(ctx)).toEqual(before);
          expect(await stored(ctx)).toEqual([expect.objectContaining({ late: 1 })]);
          expect(await reported(ctx)).toEqual([expect.objectContaining({ late: true })]);
        });

        it('closes the turn while the source is blind and moves the task on recovery', async () => {
          const { ctx, task, id } = await taken();
          await ctx.blind('github:proj:o/r', true);
          await expect(ctx.report(REV, { turn: id, ...said('skipped') })).resolves.toMatchObject({
            late: false,
            closed: true,
            task: { column: 'agent-review' },
          });
          await ctx.reviewPr({ ...due, headSha: B, updatedAt: LATER });
          // The head moved meanwhile: the skip settled its round, so the next one opens.
          expect(await openReviewTurn(ctx, task.id)).toMatchObject({ head_sha: B });
        });

        it('replays the same key, adds nothing for the same content, stores other content late', async () => {
          const { ctx, id } = await taken();
          const input = { turn: id, ...said('request_changes') };
          const first = await ctx.report(REV, input, 'report-1');
          const counts = async () => [(await stored(ctx)).length, (await reported(ctx)).length];
          expect(await ctx.report(REV, input, 'report-1')).toEqual(first);
          await expect(ctx.report(REV, input, 'report-2')).resolves.toEqual(first);
          expect(await counts()).toEqual([1, 1]);
          await expect(ctx.report(REV, { ...input, p1: 3 }, 'report-1')).rejects.toMatchObject({
            code: 'idempotency_key_mismatch',
          });
          await expect(ctx.report(REV, { ...input, p1: 3 }, 'report-3')).resolves.toMatchObject({
            late: true,
            closed: true,
          });
          await ctx.report(REV, { ...input, p1: 3 }, 'report-4');
          expect(await counts()).toEqual([2, 2]);
          expect((await reviewTask(ctx)).column).toBe('author');
          // `task.get` shows the accepted report, not the newer late one.
          expect((await ctx.keyed('o/r#12').get()).rounds).toEqual([
            expect.objectContaining({
              report: expect.objectContaining({ p1: 1, late: false }) as unknown,
            }),
          ]);
        });

        // The board lagged behind the reported head; a request came between the two calls.
        it.each(['request_changes', 'skipped'] as const)(
          'accepts a late %s report under a new key once the head matches, as a new row',
          async (verdict) => {
            const { ctx, task, id } = await taken();
            const input = { turn: id, ...said(verdict, B) };
            const late = await ctx.report(REV, input, 'report-1');
            expect(late).toMatchObject({ late: true, closed: false, head: A });
            const [row] = await stored(ctx);
            ctx.wait(60_000);
            const between = ctx.at();
            await ctx.reviewPr({
              ...asked,
              headSha: B,
              requestEvents: [requested(T0), requested(between)],
              ownReviews: [],
              updatedAt: LATER,
            });
            await expect(ctx.report(REV, input, 'report-2')).resolves.toMatchObject({
              late: false,
              closed: true,
              task: { column: verdict === 'skipped' ? 'done' : 'author' },
            });
            const rows = await stored(ctx);
            expect(rows).toHaveLength(2);
            expect(rows[0]).toEqual(row);
            expect(rows[1]?.late).toBe(0);
            expect(Date.parse(rows[1]?.reported_at ?? '')).toBeGreaterThan(Date.parse(between));
            expect(
              (await reported(ctx)).map((payload) => (payload as { late: boolean }).late),
            ).toEqual([true, false]);
            await ctx.tick();
            expect(await openReviewTurn(ctx, task.id)).toBeNull();
            expect(await ctx.report(REV, input, 'report-1')).toEqual(late);
            expect(await stored(ctx)).toHaveLength(2);
          },
        );

        it('refuses everyone but the session that took the turn and stores nothing', async () => {
          const other: ActorId = 'agent:rev/rev-2';
          const ctx = await started(ON);
          await ctx.reviewPr(due);
          const task = await reviewTask(ctx);
          const [turn] = await reviewTurns(ctx, task.id);
          const id = `T${String(turn?.id)}`;
          const input = { turn: id, ...said('approve') };
          await expect(ctx.report(REV, input)).rejects.toMatchObject({
            code: 'not_turn_taker',
            hint: `Take turn ${id} with \`board inbox ack ${id}\` first.`,
          });
          await ctx.ack(REV, id);
          await expect(ctx.report(other, input)).rejects.toMatchObject({
            code: 'not_turn_taker',
            hint: expect.stringContaining('only that session can report it') as unknown,
          });
          for (const actor of [WORKER, 'operator'] as const)
            await expect(ctx.report(actor, input)).rejects.toMatchObject({ code: 'forbidden' });
          // Taken over: the earlier holder may not report it any more.
          await ctx.store.db
            .updateTable('turn')
            .set({ acked_by: other })
            .where('id', '=', turn?.id ?? 0)
            .execute();
          await expect(ctx.report(REV, input)).rejects.toMatchObject({ code: 'not_turn_taker' });
          await expect(ctx.report(REV, { ...input, turn: 'T999' })).rejects.toMatchObject({
            code: 'not_found',
          });
          expect(await stored(ctx)).toEqual([]);
          expect(await reported(ctx)).toEqual([]);
        });

        it('refuses the turn of another flow with report_invalid', async () => {
          const ctx = await inReview();
          const turn = await ctx.openTurn();
          const id = turn?.id ?? '';
          await ctx.ack(REV, id);
          await expect(ctx.report(REV, { turn: id, ...said('approve') })).rejects.toMatchObject({
            code: 'report_invalid',
            hint: `Turn ${id} is a review turn; submit or return it instead.`,
          });
          expect(await stored(ctx)).toEqual([]);
        });

        it.each([
          ['approve with a P1', 'approve', { p1: 1 }, 'p1 0 and p2 0'],
          ['approve with a P2', 'approve', { p2: 1 }, 'p1 0 and p2 0'],
          ['request_changes without P1 and P2', 'request_changes', { p1: 0, p3: 4 }, 'above 0'],
          ['approve without a review id', 'approve', { reviewId: undefined }, 'verdict approve'],
          [
            'request_changes without a review id',
            'request_changes',
            { reviewId: undefined },
            'verdict request_changes',
          ],
          ['skipped with a P3', 'skipped', { p3: 1 }, 'all 0'],
        ] as const)('refuses %s with report_invalid', async (_what, verdict, patch, hint) => {
          const { ctx, id } = await taken();
          let polls = 0;
          ctx.onPoll(() => {
            polls++;
            return Promise.resolve();
          });
          await expect(
            ctx.report(REV, { turn: id, ...said(verdict), ...patch }),
          ).rejects.toMatchObject({
            code: 'report_invalid',
            hint: expect.stringContaining(hint) as unknown,
          });
          expect(polls).toBe(0);
          expect(await stored(ctx)).toEqual([]);
          expect(await openReviewTurn(ctx, (await reviewTask(ctx)).id)).not.toBeNull();
        });

        it('takes a skip with a review id and requires a key from an agent', async () => {
          const { ctx, id } = await taken();
          const input = { turn: id, ...said('skipped'), reviewId: '2001' };
          await expect(ctx.report(REV, input, '')).rejects.toMatchObject({ code: 'usage' });
          await expect(ctx.report(REV, input)).resolves.toMatchObject({
            late: false,
            task: { column: 'done' },
          });
        });

        it('lists the rounds in task.get with their starter, outcome and report; a dev task has none', async () => {
          const { ctx, task, id } = await taken();
          await ctx.store.db
            .updateTable('turn')
            .set({ started_by: null })
            .where('task_id', '=', task.id)
            .execute();
          const [first] = await reviewTurns(ctx, task.id);
          await ctx.report(REV, { turn: id, ...said('request_changes', B), note: 'old head' });
          await ctx.report(REV, {
            turn: id,
            ...said('request_changes'),
            reviewId: '2001',
            note: 'the retry loses the error',
          });
          // A re-request opens round 2; a push before its take replaces it with round 3.
          const again = {
            ...asked,
            requestEvents: [requested(T0), requested('2026-11-04T12:00:00.000Z')],
            ownReviews: [
              {
                ...changesRequested,
                id: 'PRR_9',
                url: 'https://github.com/o/r/pull/12#pullrequestreview-9',
              },
            ],
            updatedAt: LATEST,
          } satisfies Partial<PrFacts>;
          await ctx.reviewPr(again);
          await ctx.reviewPr({ ...again, headSha: C, updatedAt: '2026-11-04T13:00:00.000Z' });
          const open = await openReviewTurn(ctx, task.id);
          await ctx.ack(REV, `T${String(open?.id)}`);
          await ctx.report(REV, {
            turn: `T${String(open?.id)}`,
            ...said('approve', A),
            reviewId: 'PRR_9',
          });
          const got = await ctx.keyed('o/r#12').get();
          expect(got.rounds).toEqual([
            {
              number: 1,
              turn: id,
              head: A,
              startedBy: null,
              startedAt: first?.created_at,
              endedAt: expect.any(String) as unknown,
              outcome: 'submitted',
              report: {
                verdict: 'request_changes',
                sha: A,
                p1: 1,
                p2: 0,
                p3: 0,
                note: 'the retry loses the error',
                reviewId: '2001',
                url: 'https://github.com/o/r/pull/12#pullrequestreview-2001',
                late: false,
                at: expect.any(String) as unknown,
                // GitHub shows only PRR_9.
                boardOnly: true,
              },
            },
            expect.objectContaining({
              number: 2,
              startedBy: 're_request',
              outcome: 'moved',
              report: null,
            }),
            expect.objectContaining({
              number: 3,
              head: C,
              startedBy: 'new_commit',
              endedAt: null,
              outcome: null,
              report: expect.objectContaining({
                late: true,
                reviewId: 'PRR_9',
                url: 'https://github.com/o/r/pull/12#pullrequestreview-9',
              }) as unknown,
            }),
          ]);
          expect(await ctx.get()).not.toHaveProperty('rounds');
          expect(await ctx.get()).not.toHaveProperty('ownReviews');
        });

        it('records request as the starter of a first round, with no report yet', async () => {
          const { ctx } = await taken();
          expect((await ctx.keyed('o/r#12').get()).rounds).toEqual([
            expect.objectContaining({ number: 1, startedBy: 'request', report: null }),
          ]);
        });

        describe('operator actions', () => {
          const WHY = 'I know this module.';
          const PR = 'o/r#12';
          /** The facts after our `state` review on head A, with nothing asked of us. */
          const answered = (state: 'approved' | 'changes_requested' | 'commented') =>
            withReview({ state });
          const askedLater = (facts: Partial<PrFacts> = due): Partial<PrFacts> => ({
            ...facts,
            ...asked,
            requestEvents: [requested(T0), requested(LATEST)],
            updatedAt: LATEST,
          });
          /** The actor and outcome of the last closed turn of the task. */
          const lastClose = async (ctx: Board) => {
            const closes = (await journal(ctx, (await reviewTask(ctx)).id)).filter(
              (event) => event.kind === 'turn_closed',
            );
            const last = closes.at(-1);
            return { actor: last?.actor, ...(JSON.parse(last?.payload ?? '{}') as object) };
          };
          const view = async (ctx: Board) => (await ctx.keyed(PR).get()).task;
          const open = async (ctx: Board) => openReviewTurn(ctx, (await reviewTask(ctx)).id);
          /** The stop rings of the task, with the text of each ring put in the outbox. */
          const stops = async (ctx: Board) => {
            const bells = await ctx.store.db
              .selectFrom('notification')
              .selectAll()
              .where('source_key', 'like', '%:cancelled:%')
              .execute();
            const rows = await ctx.store.db
              .selectFrom('outbox')
              .select('payload')
              .where('kind', '=', 'doorbell')
              .execute();
            const texts = rows
              .map((row) => (JSON.parse(row.payload) as { text: string }).text)
              .filter((text) => text.includes('was cancelled'));
            return { bells, texts };
          };
          const written = (ctx: Board) =>
            Promise.all(
              (['task', 'turn', 'event', 'notification', 'command'] as const).map((table) =>
                ctx.store.db.selectFrom(table).selectAll().execute(),
              ),
            );
          /** A running round taken over: turn `id` is cancelled and not confirmed. */
          async function cancelling(options?: Options) {
            const run = await taken(options);
            await run.ctx.keyed(PR).take(WHY);
            return run;
          }

          it.each<[string, Partial<PrFacts>[], AnyColumnId]>([
            ['agent-review with a review due', [due], 'yours'],
            ['agent-review with only a comment of ours', [answered('commented')], 'yours'],
            ['author', [due, answered('changes_requested')], 'author'],
            ['approved', [due, answered('approved')], 'approved'],
          ])(
            'takes over from %s with no round; a later request opens no turn',
            async (_from, reads, to) => {
              const ctx = await started(ON);
              for (const facts of reads) await ctx.reviewPr(facts);
              await expect(ctx.keyed(PR).take(WHY)).resolves.toEqual({
                task: {
                  key: PR,
                  project: 'proj',
                  column: to,
                  membership: 'active',
                  flow: 'reviews',
                  reviewOwner: 'operator',
                },
                cancelled: null,
              });
              expect(await view(ctx)).toMatchObject({ column: to, reviewOwner: 'operator' });
              expect((await ctx.keyed(PR).history()).events.at(to === 'yours' ? -2 : -1)).toEqual(
                expect.objectContaining({
                  kind: 'review_taken_over',
                  actor: 'operator',
                  summary: `Review taken over by the operator: ${WHY}`,
                }),
              );
              // The same call again changes nothing.
              const before = (await ctx.events()).length;
              await ctx.keyed(PR).take(WHY);
              expect(await ctx.events()).toHaveLength(before);
              await ctx.reviewPr(askedLater(reads.at(-1)));
              await ctx.tick();
              await ctx.ring();
              expect((await view(ctx)).column).toBe('yours');
              expect(await open(ctx)).toBeNull();
              expect((await stops(ctx)).bells).toEqual([]);
            },
          );

          it('cancels a running round, rings its holder once and leaves Review only on the confirmation', async () => {
            const { ctx, task, id } = await taken();
            await ctx.session({ ...sessionFacts('rev-1', 'rev'), health: 'waiting' });
            await expect(ctx.keyed(PR).take(WHY)).resolves.toMatchObject({
              task: { column: 'agent-review', reviewOwner: 'operator' },
              cancelled: id,
            });
            const held = async () => {
              expect(await reviewTurns(ctx, task.id)).toEqual([
                expect.objectContaining({ closed_reason: 'cancelled', cancel_confirmed_at: null }),
              ]);
              expect(await view(ctx)).toMatchObject({ column: 'agent-review', cancelling: id });
            };
            await held();
            expect(await lastClose(ctx)).toEqual({
              actor: 'operator',
              turn: id,
              outcome: 'cancelled',
            });
            expect((await ctx.statusRows()).find((row) => row.key === PR)).toMatchObject({
              reviewOwner: 'operator',
              cancelling: id,
            });
            expect((await ctx.keyed(PR).why()).waitsFor).toEqual({
              kind: 'turn',
              actor: 'orchestrator:agent-review',
              text: `turn ${id} cancelled, its reviewer to be confirmed stopped (orchestrator:agent-review)`,
            });
            const waiting = {
              code: 'review_not_allowed',
              hint: expect.stringContaining(`board review cancelled ${id}`) as unknown,
            };
            await expect(ctx.keyed(PR).take(WHY)).rejects.toMatchObject(waiting);
            await expect(ctx.keyed(PR).round()).rejects.toMatchObject(waiting);

            await ctx.ring();
            const { bells, texts } = await stops(ctx);
            expect(bells).toEqual([
              expect.objectContaining({ recipient_session: 'rev-1', acked_at: null }),
            ]);
            expect(texts).toEqual([
              expect.stringMatching(
                new RegExp(
                  `^${PR} turn ${id} was cancelled: stop its reviewer, then confirm; check board inbox`,
                ),
              ),
            ]);
            const bell = bells[0]?.id ?? 0;
            // Delivered and read, the ring confirms nothing, and no second one follows.
            await ctx.store.transaction(async (trx) => {
              const at = new Date(ctx.at());
              expect(await ringDue(trx, bell, ctx.config(), at)).toBe(true);
              await recordRingDelivery(trx, bell, 1, 'rev-1', at, ctx.config());
            });
            await expect(ctx.ack(REV, id)).resolves.toMatchObject({ acked: [id] });
            for (let pass = 0; pass < 3; pass++) {
              ctx.wait(DAY);
              await ctx.reviewPr({
                ...due,
                updatedAt: `2026-11-0${String(5 + pass)}T09:00:00.000Z`,
              });
              await ctx.tick();
              await ctx.ring();
            }
            await held();
            expect((await stops(ctx)).texts).toHaveLength(1);

            await expect(ctx.cancelled(REV, id)).resolves.toMatchObject({
              task: { column: 'yours', reviewOwner: 'operator' },
              turn: id,
            });
            expect(await view(ctx)).not.toHaveProperty('cancelling');
            expect(await realMoves(ctx, task.id)).toEqual([
              { actor: 'system', from: 'agent-review', to: 'yours', reason: 'review_due' },
            ]);
            expect((await ctx.keyed(PR).history()).events.map((e) => e.summary)).toEqual(
              expect.arrayContaining([
                `Review taken over by the operator, ${id} cancelled: ${WHY}`,
                `Reviewer of cancelled turn ${id} confirmed stopped`,
              ]),
            );
            // The same confirmation again, by any session of the project, writes nothing.
            const before = (await ctx.events()).length;
            await expect(ctx.cancelled('agent:rev/rev-2', id)).resolves.toMatchObject({ turn: id });
            expect(await ctx.events()).toHaveLength(before);
            expect(await open(ctx)).toBeNull();
          });

          it('drops a stop ring not sent before the confirmation', async () => {
            const { ctx, id } = await cancelling();
            await ctx.cancelled(REV, id);
            await ctx.session({ ...sessionFacts('rev-1', 'rev'), health: 'waiting' });
            await ctx.ring();
            expect((await stops(ctx)).texts).toEqual([]);
          });

          it('closes an untaken turn moved on a take-over and rings nobody', async () => {
            const ctx = await started(ON);
            await ctx.reviewPr(due);
            await expect(ctx.keyed(PR).take(WHY)).resolves.toMatchObject({
              task: { column: 'yours' },
              cancelled: null,
            });
            const { id } = await reviewTask(ctx);
            expect(await reviewTurns(ctx, id)).toEqual([
              expect.objectContaining({ closed_reason: 'moved', acked_at: null }),
            ]);
            expect(await lastClose(ctx)).toMatchObject({ actor: 'system', outcome: 'moved' });
            expect((await stops(ctx)).bells).toEqual([]);
          });

          it.each([
            ['changes_requested', 'author'],
            ['approved', 'approved'],
          ] as const)(
            'after the confirmation a posted, unreported %s review places the task in %s of the operator',
            async (state, to) => {
              const { ctx, id } = await cancelling();
              await ctx.reviewPr(answered(state));
              expect((await view(ctx)).column).toBe('agent-review');
              await expect(ctx.cancelled(REV, id)).resolves.toMatchObject({
                task: { column: to, reviewOwner: 'operator' },
              });
            },
          );

          it('takes over at once while GitHub is blind; the confirmed task moves on recovery', async () => {
            const { ctx, id } = await taken();
            await ctx.session({ ...sessionFacts('rev-1', 'rev'), health: 'waiting' });
            await ctx.blind(GITHUB, true);
            await expect(ctx.keyed(PR).take(WHY)).resolves.toMatchObject({ cancelled: id });
            await ctx.ring();
            expect((await stops(ctx)).texts).toHaveLength(1);
            expect(await view(ctx)).toMatchObject({ reviewOwner: 'operator', cancelling: id });
            await expect(ctx.cancelled(REV, id)).resolves.toMatchObject({
              task: { column: 'agent-review' },
            });
            await ctx.reviewPr({ ...due, updatedAt: LATER });
            await ctx.tick();
            expect((await view(ctx)).column).toBe('yours');
            expect(await open(ctx)).toBeNull();
          });

          it.each(['before', 'after'])(
            'stores a report sent %s the confirmation late, with its text, and the task stays with the operator',
            async (when) => {
              const { ctx, id } = await cancelling();
              if (when === 'after') await ctx.cancelled(REV, id);
              const { column } = await view(ctx);
              await expect(
                ctx.report(REV, { turn: id, ...said('request_changes') }),
              ).resolves.toMatchObject({ late: true, closed: true, task: { column } });
              if (when === 'before') await ctx.cancelled(REV, id);
              await ctx.reviewPr(answered('changes_requested'));
              const got = await ctx.keyed(PR).get();
              expect(got.task).toMatchObject({ column: 'yours', reviewOwner: 'operator' });
              expect(got.rounds).toEqual([
                expect.objectContaining({
                  outcome: 'cancelled',
                  report: expect.objectContaining({
                    late: true,
                    text: 'posted before the stop reached the reviewer',
                  }) as unknown,
                }),
              ]);
            },
          );

          it('gives a late report of a turn nobody cancelled no text', async () => {
            const { ctx, id } = await taken();
            await ctx.reviewPr({ ...due, headSha: B, updatedAt: LATER });
            await ctx.report(REV, { turn: id, ...said('approve') });
            const [first] = (await ctx.keyed(PR).get()).rounds ?? [];
            expect(first?.report).toMatchObject({ late: true });
            expect(first?.report).not.toHaveProperty('text');
          });

          it('lists the cancelled turn to every session of the orchestrating project until it is confirmed', async () => {
            const { ctx, id } = await cancelling();
            const entry = [{ turn: id, task: PR, pr: PR, head: A }];
            const listed = async (actor: ActorId) => (await ctx.inbox(actor)).cancellations;
            for (const session of [REV, 'agent:rev/rev-2'] as const)
              expect(await listed(session)).toEqual(entry);
            for (const other of [WORKER, COORD, 'operator'] as const)
              expect(await ctx.inbox(other)).not.toHaveProperty('cancellations');
            // The end of the pull request ends the task, not the reviewer.
            await ctx.reviewPr(merged);
            expect(await view(ctx)).toMatchObject({ column: 'done', cancelling: id });
            await ctx.keyed(PR).archive();
            expect(await listed(REV)).toEqual(entry);
            await ctx.cancelled('agent:rev/rev-2', id);
            expect(await ctx.inbox(REV)).not.toHaveProperty('cancellations');
            expect(await view(ctx)).not.toHaveProperty('cancelling');
          });

          it.each<[string, (ctx: Board) => Promise<unknown>, AnyColumnId]>([
            ['author', (ctx) => ctx.reviewPr(answered('changes_requested')), 'author'],
            ['approved', (ctx) => ctx.reviewPr(answered('approved')), 'approved'],
            ['yours', (ctx) => ctx.keyed(PR).take(WHY), 'yours'],
            ['done', (ctx) => ctx.reviewPr(withdrawn), 'done'],
            [
              'agent-review with no turn',
              (ctx) => ctx.reviewPr(answered('commented')),
              'agent-review',
            ],
          ])('opens a round on the current head from %s', async (_from, place, column) => {
            const ctx = await started(ON);
            await ctx.reviewPr(due);
            await place(ctx);
            expect((await view(ctx)).column).toBe(column);
            expect(await open(ctx)).toBeNull();
            const result = await ctx.keyed(PR).round();
            const turn = await open(ctx);
            expect(result).toEqual({
              task: {
                key: PR,
                project: 'proj',
                column: 'agent-review',
                membership: 'active',
                flow: 'reviews',
              },
              turn: `T${String(turn?.id)}`,
              queued: false,
            });
            expect(turn).toMatchObject({
              head_sha: A,
              started_by: 'operator',
              reason: `new round asked by the operator on ${A.slice(0, 7)}`,
            });
            expect((await ctx.events('review_round_requested')).map((e) => e.payload)).toEqual([
              { queued: false },
            ]);
            expect(await reviewTask(ctx)).toMatchObject({
              review_owner: 'agent',
              round_queued: 0,
            });
            // Untaken, the turn stays through unchanged facts, and a further call writes nothing.
            await ctx.tick();
            await ctx.github();
            const before = await written(ctx);
            await expect(ctx.keyed(PR).round()).resolves.toEqual(result);
            const after = await written(ctx);
            expect(after.slice(0, 4)).toEqual(before.slice(0, 4));
            // Taken and reported, the round places the task, and no further one opens.
            await ctx.ack(REV, result.turn);
            await ctx.report(REV, { turn: result.turn, ...said('request_changes') });
            await ctx.tick();
            expect((await view(ctx)).column).toBe('author');
            expect(await open(ctx)).toBeNull();
          });

          it('hands back a task whose cancellation was confirmed', async () => {
            const { ctx, id } = await cancelling();
            await ctx.cancelled(REV, id);
            await expect(ctx.keyed(PR).round()).resolves.toMatchObject({ queued: false });
            expect(await view(ctx)).not.toHaveProperty('reviewOwner');
            expect(await open(ctx)).toMatchObject({ started_by: 'operator', acked_at: null });
          });

          it.each(['request_changes', 'approve', 'skipped'] as const)(
            'queues exactly one round behind a taken turn; %s then opens it',
            async (verdict) => {
              const { ctx, task, id } = await taken();
              const queued = { turn: id, queued: true };
              await expect(ctx.keyed(PR).round()).resolves.toMatchObject(queued);
              const before = await written(ctx);
              await expect(ctx.keyed(PR).round()).resolves.toMatchObject(queued);
              const after = await written(ctx);
              expect(after.slice(0, 4)).toEqual(before.slice(0, 4));
              expect((await ctx.events('review_round_requested')).map((e) => e.payload)).toEqual([
                { queued: true, turn: id },
              ]);
              expect(await reviewTurns(ctx, task.id)).toHaveLength(1);
              await expect(ctx.report(REV, { turn: id, ...said(verdict) })).resolves.toMatchObject({
                late: false,
                closed: true,
                task: { column: 'agent-review' },
              });
              const next = await open(ctx);
              expect(next).toMatchObject({ seq: 2, started_by: 'operator' });
              expect(await realMoves(ctx, task.id)).toEqual([]);
              const second = `T${String(next?.id)}`;
              await ctx.ack(REV, second);
              await ctx.report(REV, { turn: second, ...said(verdict) });
              await ctx.tick();
              expect(await reviewTurns(ctx, task.id)).toHaveLength(2);
              expect((await view(ctx)).column).not.toBe('agent-review');
            },
          );

          it('reopens an untaken round of the operator on a new head, still as the operator', async () => {
            const ctx = await started(ON);
            await ctx.reviewPr(answered('changes_requested'));
            await ctx.keyed(PR).round();
            const { id } = await reviewTask(ctx);
            await ctx.reviewPr({
              ...answered('changes_requested'),
              headSha: B,
              updatedAt: LATEST,
            });
            expect(await reviewTurns(ctx, id)).toEqual([
              expect.objectContaining({ head_sha: A, closed_reason: 'moved' }),
              expect.objectContaining({ head_sha: B, closed_at: null, started_by: 'operator' }),
            ]);
          });

          it('keeps a queued round across a draft and opens it once the draft ends', async () => {
            const { ctx, id } = await taken();
            await ctx.keyed(PR).round();
            await ctx.reviewPr({ ...due, draft: true, updatedAt: LATER });
            await ctx.report(REV, { turn: id, ...said('request_changes') });
            expect((await view(ctx)).column).toBe('author');
            expect(await open(ctx)).toBeNull();
            await ctx.reviewPr({ ...answered('changes_requested'), updatedAt: LATEST });
            expect((await view(ctx)).column).toBe('agent-review');
            expect(await open(ctx)).toMatchObject({ started_by: 'operator' });
          });

          const DRAFT = { ...due, draft: true, updatedAt: LATER };
          const HEAD_SKIPPED = { ...due, updatedAt: LATEST };
          it.each<[string, Partial<PrFacts>, (ctx: Board) => Promise<unknown>, boolean]>([
            ['its draft ends', DRAFT, (ctx) => ctx.reviewPr(HEAD_SKIPPED), true],
            [
              'its draft ends with the request withdrawn',
              { ...withdrawn, draft: true, updatedAt: LATER },
              (ctx) => ctx.reviewPr({ ...withdrawn, updatedAt: LATEST }),
              true,
            ],
            ['the pull request merges', DRAFT, (ctx) => ctx.reviewPr(merged), false],
            [
              'a dev task held the pull request meanwhile',
              DRAFT,
              async (ctx) => {
                ctx.pollAnswers(
                  ok({ status: 'ok', facts: reviewFacts(DRAFT), observedAt: ctx.at() }),
                );
                await ctx.linkPr(12);
                await ctx.reviewPr({ ...DRAFT, title: 'Held' });
                await ctx.unlinkPr(12);
                await ctx.reviewPr(HEAD_SKIPPED);
              },
              false,
            ],
            [
              'the weekly archive took the task and a new head brings it back',
              DRAFT,
              async (ctx) => {
                await slot(ctx, DRAFT);
                expect((await reviewTask(ctx)).membership).toBe('archived');
                await ctx.reviewPr({ ...HEAD_SKIPPED, headSha: B });
              },
              false,
            ],
          ])(
            'a queued round of a draft reported skipped waits in Done until %s',
            async (_what, facts, next, opens) => {
              const { ctx, id } = await taken();
              await ctx.keyed(PR).round();
              await ctx.reviewPr(facts);
              await ctx.report(REV, { turn: id, ...said('skipped') });
              expect((await view(ctx)).column).toBe('done');
              expect(await open(ctx)).toBeNull();
              await next(ctx);
              expect((await reviewTask(ctx)).round_queued).toBe(0);
              expect((await open(ctx))?.started_by === 'operator').toBe(opens);
              if (opens) expect((await view(ctx)).column).toBe('agent-review');
            },
          );

          const round = async (ctx: Board) => {
            const { turn } = await ctx.keyed(PR).round();
            await ctx.ack(REV, turn);
            return turn;
          };
          type Exit = 'request_withdrawn' | 'skipped' | 'merged' | 'closed';
          /** The pull request after `exit`, seen now; first asked of us again when `again`. */
          const exitFacts = (ctx: Board, exit: Exit, again = false): Partial<PrFacts> => {
            ctx.wait(60_000);
            const asks = [requested(T0), ...(again ? [requested(ctx.at())] : [])];
            ctx.wait(60_000);
            const at = ctx.at();
            const base = { ...due, requestEvents: asks, updatedAt: at };
            if (exit === 'merged') return { ...base, state: 'merged', mergedAt: at };
            if (exit === 'closed') return { ...base, state: 'closed' };
            if (exit === 'skipped') return base;
            const removed = { ...requested(at), type: 'removed' as const };
            return { ...base, reviewRequests: [], requestEvents: [...asks, removed] };
          };
          type Step = 'exit' | 'asked and exit' | 'round' | 'take' | 'confirm' | 'ack';
          // Left out, as they cannot happen: a skip after the take-over, since a report on a taken
          // over task is late; a round on a merged or closed pull request, which is refused, so
          // there an exit before the take-over has no round.
          it.each<[Exit, string, Step[], AnyColumnId]>([
            ['request_withdrawn', 'nobody acts', ['exit'], 'done'],
            ['request_withdrawn', 'before, no round', ['exit', 'take'], 'yours'],
            ['request_withdrawn', 'before', ['exit', 'round', 'take', 'confirm'], 'yours'],
            ['request_withdrawn', 'after, no round', ['take', 'exit'], 'done'],
            ['request_withdrawn', 'after', ['ack', 'take', 'exit', 'confirm'], 'done'],
            [
              'request_withdrawn',
              'before, asked again and withdrawn after',
              ['exit', 'take', 'asked and exit'],
              'done',
            ],
            [
              'request_withdrawn',
              'between two take-overs with a round',
              ['take', 'exit', 'round', 'take', 'confirm'],
              'yours',
            ],
            [
              'request_withdrawn',
              'between two take-overs, no round',
              ['take', 'exit', 'take'],
              'yours',
            ],
            [
              'request_withdrawn',
              'after the second take-over',
              ['take', 'round', 'take', 'confirm', 'exit'],
              'done',
            ],
            ['request_withdrawn', 'before, handed back', ['exit', 'take', 'round'], 'agent-review'],
            ['skipped', 'nobody acts', ['ack', 'exit'], 'done'],
            ['skipped', 'before, no round', ['ack', 'exit', 'take'], 'yours'],
            ['skipped', 'before', ['ack', 'exit', 'round', 'take', 'confirm'], 'yours'],
            ['skipped', 'before, handed back', ['ack', 'exit', 'take', 'round'], 'agent-review'],
            ['merged', 'before, no round', ['exit', 'take'], 'done'],
            ['merged', 'after, no round', ['take', 'exit'], 'done'],
            ['merged', 'after', ['ack', 'take', 'exit', 'confirm'], 'done'],
            ['closed', 'before, no round', ['exit', 'take'], 'done'],
            ['closed', 'after, no round', ['take', 'exit'], 'done'],
            ['closed', 'after', ['ack', 'take', 'exit', 'confirm'], 'done'],
          ])('%s and a take-over, exit %s: %j ends in %s', async (exit, _when, steps, column) => {
            const ctx = await started(ON);
            await ctx.reviewPr(due);
            let facts = due;
            let turn = '';
            for (const next of steps) {
              if (next === 'ack') {
                turn = `T${String((await open(ctx))?.id)}`;
                await ctx.ack(REV, turn);
              } else if (next === 'round') turn = await round(ctx);
              else if (next === 'take') await ctx.keyed(PR).take(WHY);
              else if (next === 'confirm') await ctx.cancelled(REV, turn);
              else {
                facts = exitFacts(ctx, exit, next === 'asked and exit');
                if (exit === 'skipped') await ctx.report(REV, { turn, ...said('skipped') });
                await ctx.reviewPr(facts);
              }
            }
            for (const title of ['First pass', 'Second pass']) {
              expect((await view(ctx)).column).toBe(column);
              await ctx.reviewPr({ ...facts, title });
              await ctx.tick();
            }
            const task = await view(ctx);
            expect(task.column).toBe(column);
            const reason = exit === 'merged' ? 'merged_before_review' : exit;
            expect(task.doneReason).toBe(column === 'done' ? reason : undefined);
            const last = await open(ctx);
            if (column === 'agent-review') expect(last).toMatchObject({ started_by: 'operator' });
            else expect(last).toBeNull();
          });

          it.each<[Exit, string]>([
            ['skipped', 'requested for review again (review_due)'],
            ['request_withdrawn', 'taken over by the operator (no_verdict)'],
          ])('brings back an archived task taken over after its exit %s', async (exit, back) => {
            const ctx = await started(ON);
            await ctx.reviewPr(due);
            if (exit === 'skipped') {
              const turn = `T${String((await open(ctx))?.id)}`;
              await ctx.ack(REV, turn);
              await ctx.report(REV, { turn, ...said('skipped') });
            }
            const facts = exitFacts(ctx, exit);
            await ctx.reviewPr(facts);
            ctx.pollAnswers(ok({ status: 'ok', facts: reviewFacts(facts), observedAt: ctx.at() }));
            await ctx.linkPr(12);
            await ctx.keyed(PR).take(WHY);
            // A dev task holds the pull request, so the task stays ended until it lets go.
            expect(await view(ctx)).toMatchObject({ column: 'done', doneReason: exit });
            await slot(ctx, facts);
            expect((await reviewTask(ctx)).membership).toBe('archived');
            await ctx.unlinkPr(12);
            for (const title of ['Free again', 'Second pass']) {
              await ctx.reviewPr({ ...facts, title });
              expect(await view(ctx)).toMatchObject({ column: 'yours', membership: 'active' });
            }
            expect((await ctx.keyed(PR).history()).events.map((e) => e.summary)).toContain(
              `Back in yours: PR o/r#12 ${back}`,
            );
          });

          it('leaves an archived task whose request was withdrawn after the take-over', async () => {
            const ctx = await started(ON);
            await ctx.reviewPr(due);
            await ctx.keyed(PR).take(WHY);
            const facts = exitFacts(ctx, 'request_withdrawn');
            await ctx.reviewPr(facts);
            await slot(ctx, facts);
            await ctx.reviewPr({ ...facts, title: 'Still withdrawn' });
            expect(await view(ctx)).toMatchObject({ column: 'done', membership: 'archived' });
          });

          it.each([
            ['approve', 'approved', 'approved'],
            ['request_changes', 'changes_requested', 'author'],
          ] as const)(
            'a late %s report after the confirmation takes the task back to Yours when a comment answers the request',
            async (verdict, state, placed) => {
              const ctx = await started(ON);
              const comment = withReview({ id: 'review-1', state: 'commented' });
              await ctx.reviewPr(comment);
              const { turn } = await ctx.keyed(PR).round();
              await ctx.ack(REV, turn);
              await ctx.keyed(PR).take(WHY);
              const posted = withReview({ state, submittedAt: T2 }, LATEST).ownReviews;
              await ctx.reviewPr({
                ...comment,
                ownReviews: [...comment.ownReviews, ...posted],
                updatedAt: LATEST,
              });
              await expect(ctx.cancelled(REV, turn)).resolves.toMatchObject({
                task: { column: placed },
              });
              await ctx.report(REV, { turn, ...said(verdict) });
              await ctx.tick();
              expect(await view(ctx)).toMatchObject({ column: 'yours', reviewOwner: 'operator' });
              expect((await realMoves(ctx, (await reviewTask(ctx)).id)).at(-1)).toEqual({
                actor: 'system',
                from: placed,
                to: 'yours',
                reason: 'no_verdict',
              });
              expect(await open(ctx)).toBeNull();
            },
          );

          it.each([
            ['a queued round', (ctx: Board) => ctx.keyed(PR).round()],
            ['a cancelled turn', (ctx: Board) => ctx.keyed(PR).take(WHY)],
          ] as const)('a merge ends the task in Done with %s', async (_what, act) => {
            const { ctx } = await taken();
            await act(ctx);
            await ctx.reviewPr(merged);
            expect((await view(ctx)).column).toBe('done');
            expect(await reviewTask(ctx)).toMatchObject({ round_queued: 0 });
            expect(await open(ctx)).toBeNull();
          });

          it('a take-over drops the queued round', async () => {
            const { ctx, id } = await taken();
            await ctx.keyed(PR).round();
            await ctx.keyed(PR).take(WHY);
            await ctx.cancelled(REV, id);
            await ctx.reviewPr(askedLater());
            expect((await view(ctx)).column).toBe('yours');
            expect(await open(ctx)).toBeNull();
          });

          it('refuses callers outside the grants and writes nothing', async () => {
            const { ctx, id } = await cancelling({ ...ON, curator: true });
            const before = await written(ctx);
            for (const actor of [WORKER, CUR, REV] as const) {
              await expect(ctx.keyed(PR).take(WHY, actor)).rejects.toMatchObject({
                code: 'forbidden',
              });
              await expect(ctx.keyed(PR).round(actor)).rejects.toMatchObject({ code: 'forbidden' });
            }
            for (const actor of ['operator', WORKER, CUR, COORD] as const)
              await expect(ctx.cancelled(actor, id)).rejects.toMatchObject({ code: 'forbidden' });
            expect((await written(ctx)).slice(0, 2)).toEqual(before.slice(0, 2));
            expect(await ctx.events('review_cancel_confirmed')).toEqual([]);
          });

          const refusals: [string, Options, Partial<PrFacts>, RegExp, boolean?][] = [
            ['a draft', ON, { ...due, draft: true }, /is a draft/],
            [
              'shadow mode',
              { reviewsMode: 'shadow', reviewsOrchestrator: 'rev' },
              due,
              /shadow mode/,
            ],
            ['a blind source', ON, due, /GitHub source of o\/r is blind/, true],
            ['no orchestrator', { reviewsMode: 'on' }, due, /No orchestrator is bound/],
            ['a merged pull request', ON, merged, /is merged/],
            [
              'no round facts',
              ON,
              { requestEvents: undefined, ownReviews: undefined },
              /has not read the review facts/,
            ],
          ];
          it.each(refusals)(
            'refuses a round on %s, naming the reason, and writes nothing',
            async (_what, options, facts, hint, blind = false) => {
              const ctx = await started(options);
              // A task exists before its pull request ends.
              if (facts.state === 'merged') await ctx.reviewPr(due);
              await ctx.reviewPr(facts);
              if (blind) await ctx.blind(GITHUB, true);
              const before = await written(ctx);
              await expect(ctx.keyed(PR).round()).rejects.toMatchObject({
                code: 'review_not_allowed',
                hint: expect.stringMatching(hint) as unknown,
              });
              expect(await written(ctx)).toEqual(before);
            },
          );

          it('refuses a dev task, an archived task and a turn nobody cancelled', async () => {
            const { ctx, id } = await taken();
            const notReviews = {
              code: 'review_not_allowed',
              hint: expect.stringContaining('only a review request') as unknown,
            };
            await expect(ctx.keyed(KEY).take(WHY)).rejects.toMatchObject(notReviews);
            await expect(ctx.keyed(KEY).round()).rejects.toMatchObject(notReviews);
            await expect(ctx.cancelled(REV, id)).rejects.toMatchObject({
              code: 'review_not_allowed',
              hint: expect.stringContaining(`Turn ${id} was not cancelled`) as unknown,
            });
            await ctx.keyed(PR).archive();
            await expect(ctx.keyed(PR).take(WHY)).rejects.toMatchObject({ code: 'task_archived' });
            await expect(ctx.keyed(PR).round()).rejects.toMatchObject({ code: 'task_archived' });
          });

          it('refuses a round while a dev task holds the pull request of a task in Done', async () => {
            const ctx = await started(ON);
            await ctx.reviewPr(due);
            await ctx.reviewPr(withdrawn);
            ctx.pollAnswers(
              ok({ status: 'ok', facts: reviewFacts(withdrawn), observedAt: ctx.at() }),
            );
            await ctx.linkPr(12);
            await expect(ctx.keyed(PR).round()).rejects.toMatchObject({
              code: 'review_not_allowed',
              hint: expect.stringContaining('A dev task holds the pull request') as unknown,
            });
          });

          it('moves only the shadow column on a take-over in shadow mode', async () => {
            const ctx = await started({ reviewsMode: 'shadow', reviewsOrchestrator: 'rev' });
            await ctx.reviewPr(due);
            await expect(ctx.keyed(PR).take(WHY)).resolves.toMatchObject({ cancelled: null });
            expect(await reviewTask(ctx)).toMatchObject({
              column: 'agent-review',
              shadow_column: 'yours',
              review_owner: 'operator',
            });
          });

          it('still refuses to link the pull request of a task taken over into Yours', async () => {
            const ctx = await started(ON);
            await ctx.reviewPr(due);
            await ctx.keyed(PR).take(WHY);
            expect((await view(ctx)).column).toBe('yours');
            ctx.pollAnswers(ok({ status: 'ok', facts: reviewFacts(due), observedAt: ctx.at() }));
            await expect(ctx.linkPr(12)).rejects.toMatchObject({
              code: 'link_conflict',
              hint: `${PR} is tracked as a review request by task ${PR}. The link works after that task ends, or after the operator archives it: board task archive ${PR}.`,
            });
          });
        });

        describe('against the reviews on GitHub', () => {
          type Review = NonNullable<PrFacts['ownReviews']>[number];
          const WAIT = 900_000;
          const url = 'https://github.com/o/r/pull/12#pullrequestreview-2001';
          const plus = (time: string, ms: number) => new Date(Date.parse(time) + ms).toISOString();
          /** A review of ours no report names yet, posted now; `review-9` is what `said` reports. */
          const posted = (ctx: Board, patch: Partial<Review> = {}): Review => ({
            id: 'review-9',
            state: 'changes_requested',
            commitSha: A,
            submittedAt: ctx.at(),
            url,
            ...patch,
          });
          const read = (
            requests: readonly string[],
            ownReviews: Review[],
            patch: Partial<PrFacts> = {},
          ): Partial<PrFacts> => ({
            reviewRequests: [],
            requestEvents: requests.map(requested),
            ownReviews,
            updatedAt: LATER,
            ...patch,
          });
          /** `taken`, with the turn then closed by its submit, so no round runs. */
          async function submitted() {
            const run = await taken();
            const answer = { status: 'ok' as const, facts: reviewFacts(due) };
            run.ctx.pollAnswers(ok({ ...answer, observedAt: run.ctx.at() }));
            await run.ctx.submit(REV, run.id, A);
            expect(await openReviewTurn(run.ctx, run.task.id)).toBeNull();
            return run;
          }
          const operatorOwns = (ctx: Board) =>
            ctx.store.db
              .updateTable('task')
              .set({ review_owner: 'operator' })
              .where('tracker_kind', '=', 'pr')
              .execute();
          const rounds = async (ctx: Board) => (await ctx.keyed('o/r#12').get()).rounds;
          const own = async (ctx: Board) => (await ctx.keyed('o/r#12').get()).ownReviews;
          const column = async (ctx: Board) => (await reviewTask(ctx)).column as AnyColumnId;
          const gaps = async (
            ctx: Board,
            at = ctx.at(),
            complete = ctx.complete(),
            waitAfterMs = WAIT,
          ) => {
            const [project] = ctx.config().projects;
            const reviews = project?.flows?.reviews;
            if (project === undefined || reviews === undefined) throw new Error('no reviews flow');
            const flows = { ...project.flows, reviews: { ...reviews, waitAfterMs } };
            const { id } = await reviewTask(ctx);
            const found = await ctx.store.transaction((trx) =>
              reviewGaps(trx, id, {
                project: { ...project, flows },
                at: new Date(at),
                complete,
              }),
            );
            return {
              unreported: found.unreported.map((review) => review.id),
              missing: found.missing.map((report) => report.review_id),
              rows: found.missing.map((report) => [report.review_id, report.reported_sha]),
            };
          };
          const gapRows = async (ctx: Board) => (await gaps(ctx)).rows;

          it.each(
            (['agent', 'operator'] as const).flatMap((owner) =>
              (
                [
                  ['changes_requested', 'author'],
                  ['approved', 'approved'],
                  ['dismissed', 'author'],
                  ['commented', owner === 'agent' ? 'agent-review' : 'yours'],
                ] as const
              ).map(([state, to]) => [owner, state, to] as const),
            ),
          )(
            "with no round running, takes an unreported review as the operator's own on a task of the %s: %s to %s",
            async (owner, state, to) => {
              const { ctx, task } = await submitted();
              expect((await reviewTask(ctx)).review_owner).toBe('agent');
              if (owner === 'operator') await operatorOwns(ctx);
              ctx.wait(60_000);
              const again = ctx.at();
              await ctx.reviewPr(read([T0, again], [], asked));
              expect(await column(ctx)).toBe(owner === 'agent' ? 'agent-review' : 'yours');
              const review = posted(ctx, { state });
              const before = await rounds(ctx);
              await ctx.reviewPr(read([T0, again], [review]));
              expect(await column(ctx)).toBe(to);
              expect(await openReviewTurn(ctx, task.id)).toBeNull();
              const entry = { state, head: A, at: review.submittedAt, url };
              const listed = state === 'commented' ? [] : [entry];
              expect(await own(ctx)).toEqual(listed);
              // `rounds` holds no more than before, but the agent's untaken turn closed.
              expect(await rounds(ctx)).toEqual(
                before?.map((round) =>
                  round.endedAt === null
                    ? { ...round, endedAt: expect.any(String) as unknown, outcome: 'moved' }
                    : round,
                ),
              );
              // A later round is the next number; the operator's task gets none.
              await ctx.reviewPr(read([T0, again, ctx.at()], [review], asked));
              expect((await rounds(ctx))?.map((round) => round.number)).toEqual(
                owner === 'agent' ? [1, 2, 3] : [1],
              );
              expect(await own(ctx)).toEqual(listed);
            },
          );

          it('lists own reviews oldest first beside the rounds, with url null for one read without a URL', async () => {
            const { ctx } = await taken();
            const review = posted(ctx, { state: 'approved', submittedAt: T0 });
            delete review.url;
            const dismissed = posted(ctx, { id: 'review-8', state: 'dismissed', submittedAt: T1 });
            await ctx.reviewPr(read([T0, T2], [review, dismissed], asked));
            expect(await own(ctx)).toEqual([
              { state: 'approved', head: A, at: T0, url: null },
              { state: 'dismissed', head: A, at: T1, url },
            ]);
            expect(await rounds(ctx)).toEqual([expect.objectContaining({ number: 1 })]);
          });

          it('awaits the report of a review posted during the running round: it moves and lists nothing', async () => {
            const { ctx, task, id } = await taken();
            const review = posted(ctx);
            const comment = posted(ctx, { id: 'review-8', state: 'commented', url: undefined });
            await ctx.reviewPr(read([T0], [comment, review]));
            await ctx.tick();
            const unmoved = async () => {
              expect(await column(ctx)).toBe('agent-review');
              expect(await realMoves(ctx, task.id)).toEqual([]);
              expect(await own(ctx)).toEqual([]);
            };
            await unmoved();
            const due = plus(review.submittedAt, WAIT);
            expect((await gaps(ctx, plus(due, -1))).unreported).toEqual([]);
            expect((await gaps(ctx, due)).unreported).toEqual(['review-9']);
            expect((await gaps(ctx, due, ctx.complete(), 0)).unreported).toEqual([]);
            // Another session takes the turn over: the first holder's review is still awaited.
            const other = [sessionFacts('rev-2', 'rev')];
            await ctx.spur('live', true, ['rev-1'], undefined, false, {}, other);
            await ctx.ack('agent:rev/rev-2', id);
            const [turn] = await reviewTurns(ctx, task.id);
            expect(turn?.acked_by).toBe('agent:rev/rev-2');
            expect(Date.parse(turn?.acked_at ?? '')).toBeGreaterThan(
              Date.parse(review.submittedAt),
            );
            expect(await ctx.events('turn_taken')).toHaveLength(2);
            await unmoved();
            expect((await gaps(ctx, due)).unreported).toEqual(['review-9']);
          });

          it("keeps a verdict from before the first take the operator's when the agent takes the turn", async () => {
            const ctx = await started(ON);
            await ctx.reviewPr(due);
            const task = await reviewTask(ctx);
            const review = posted(ctx);
            ctx.wait(60_000);
            // One poll reads the operator's verdict and the author's new request on the same head.
            await ctx.reviewPr(read([T0, ctx.at()], [review], asked));
            const [turn] = await reviewTurns(ctx, task.id);
            expect(Date.parse(turn?.created_at ?? '')).toBeLessThanOrEqual(
              Date.parse(review.submittedAt),
            );
            const listed = [
              { state: 'changes_requested', head: A, at: review.submittedAt, url: review.url },
            ];
            expect(await own(ctx)).toEqual(listed);
            await ctx.ack(REV, `T${String(turn?.id)}`);
            expect(await column(ctx)).toBe('agent-review');
            expect(await openReviewTurn(ctx, task.id)).toMatchObject({
              id: turn?.id,
              acked_by: REV,
            });
            expect(await own(ctx)).toEqual(listed);
            const later = plus(review.submittedAt, WAIT);
            expect((await gaps(ctx, later)).unreported).toEqual([]);
            // Without its event in the journal the turn counts from its opening.
            await ctx.store.db.deleteFrom('event').where('kind', '=', 'turn_taken').execute();
            expect((await gaps(ctx, later)).unreported).toEqual(['review-9']);
          });

          // Reports in order as [review id, sha, verdict], the reviews GitHub shows, what is missing.
          type Sent = [string | undefined, string, keyof typeof reports];
          it.each<[string, Sent[], Partial<Review>[], [string, string][]]>([
            [
              'late, then a skip',
              [
                ['PRR_1', B, 'request_changes'],
                [undefined, A, 'skipped'],
              ],
              [],
              [['PRR_1', B]],
            ],
            [
              'late on the old head, then accepted on the new one, only the new one shown',
              [
                ['PRR_1', B, 'request_changes'],
                ['PRR_2', A, 'approve'],
              ],
              [{ id: 'PRR_2', commitSha: A }],
              [['PRR_1', B]],
            ],
            [
              'late on the old head, then accepted on the new one, only the old one shown',
              [
                ['PRR_1', B, 'request_changes'],
                ['PRR_2', A, 'approve'],
              ],
              [{ id: 'PRR_1', commitSha: B }],
              [['PRR_2', A]],
            ],
            [
              'both shown',
              [
                ['PRR_1', B, 'request_changes'],
                ['PRR_2', A, 'approve'],
              ],
              [
                { id: 'PRR_1', commitSha: B },
                { id: 'PRR_2', commitSha: A },
              ],
              [],
            ],
            [
              'accepted, then the same review again with other counts',
              [
                ['PRR_1', A, 'request_changes'],
                ['PRR_1', A, 'approve'],
              ],
              [],
              [['PRR_1', A]],
            ],
            [
              'one review by node id and by number, found by its id on another commit',
              [
                ['PRR_1', A, 'request_changes'],
                ['2001', A, 'request_changes'],
              ],
              [{ id: 'PRR_1', commitSha: B, url }],
              [],
            ],
            [
              'an id GitHub does not show, beside a review shown on another commit',
              [
                ['PRR_1', B, 'request_changes'],
                ['PRR_2', A, 'approve'],
              ],
              [{ id: 'PRR_2', commitSha: C }],
              [['PRR_1', B]],
            ],
          ])(
            'checks every report of a turn for its review: %s',
            async (_case, sent, shown, lost) => {
              const { ctx, id } = await taken();
              for (const [reviewId, sha, verdict] of sent)
                await ctx.report(REV, { turn: id, ...said(verdict, sha), reviewId });
              expect(await stored(ctx)).toHaveLength(2);
              const reviews = shown.map((patch) => posted(ctx, { url: undefined, ...patch }));
              await ctx.reviewPr(read([T0], reviews));
              expect(await gapRows(ctx)).toEqual(lost);
            },
          );

          it('gives a late report accepted on a retry as missing once, as the accepted one', async () => {
            const { ctx, id } = await taken();
            const input = { turn: id, ...said('request_changes', B) };
            await ctx.report(REV, input);
            await ctx.reviewPr({ ...due, headSha: B, updatedAt: LATER });
            await ctx.report(REV, input);
            expect((await stored(ctx)).map((row) => row.late)).toEqual([1, 0]);
            await ctx.reviewPr({ ...due, headSha: B, updatedAt: LATEST });
            expect(await gapRows(ctx)).toEqual([['review-9', B]]);
            await ctx.reviewPr(read([T0], [posted(ctx, { commitSha: B })], { headSha: B }));
            expect(await gapRows(ctx)).toEqual([]);
          });

          it.each(['review-9', '2001'])(
            'gives a report naming %s as missing only after a complete poll since it read the PR',
            async (reviewId) => {
              const { ctx, id } = await taken();
              const review = posted(ctx);
              await ctx.report(REV, { turn: id, ...said('request_changes'), reviewId });
              const [row] = await stored(ctx);
              const at = row?.reported_at ?? '';
              expect((await gaps(ctx)).missing).toEqual([]);
              // A complete poll since, which did not read the PR.
              await ctx.repo('o/r');
              expect((await gaps(ctx)).missing).toEqual([]);
              await ctx.reviewPr({ ...due, updatedAt: LATER });
              expect((await gaps(ctx)).missing).toEqual([reviewId]);
              // The PR was read since; the last complete poll started before the report.
              const started = (time: string) => new Map([['github:proj:o/r', time]]);
              expect((await gaps(ctx, ctx.at(), new Map())).missing).toEqual([]);
              expect((await gaps(ctx, ctx.at(), started(plus(at, -1)))).missing).toEqual([]);
              expect((await gaps(ctx, ctx.at(), started(at))).missing).toEqual([reviewId]);
              // Shown on another commit: found by its id.
              await ctx.reviewPr(read([T0], [{ ...review, commitSha: B }]));
              expect((await gaps(ctx)).missing).toEqual([]);
              await ctx.reviewPr(read([T0], [review]));
              expect((await gaps(ctx)).missing).toEqual([]);
            },
          );

          it.each([
            [A, true],
            [B, false],
          ])(
            'finds a review posted on A and moved to B by its id when reported on %s, late %s',
            async (sha, late) => {
              const { ctx, id } = await taken();
              const review = posted(ctx, { state: 'approved' });
              await ctx.reviewPr(read([T0], [{ ...review, commitSha: B }], { headSha: B }));
              await expect(
                ctx.report(REV, { turn: id, ...said('approve', sha) }),
              ).resolves.toMatchObject({ late });
              await ctx.reviewPr(
                read([T0], [{ ...review, commitSha: B }], { headSha: B, updatedAt: LATEST }),
              );
              expect((await rounds(ctx))?.[0]?.report).toMatchObject({
                boardOnly: false,
                postedAt: review.submittedAt,
              });
              expect((await gaps(ctx)).missing).toEqual([]);
              expect((await ctx.keyed('o/r#12').get()).missingRounds).toEqual([]);
            },
          );

          // A base merge makes B the head: GitHub carries the reported review to B or leaves it on A.
          it.each(
            (['approve', 'request_changes'] as const).flatMap((verdict) =>
              (
                [
                  ['carried', B],
                  ['kept', A],
                ] as const
              ).map(([how, sha]) => [verdict, how, sha] as const),
            ),
          )('places a reported %s %s on a new head B by GitHub', async (verdict, _how, shownOn) => {
            const { ctx, task, id } = await taken();
            const approve = verdict === 'approve';
            const review = posted(ctx, { state: approve ? 'approved' : 'changes_requested' });
            await expect(ctx.report(REV, { turn: id, ...said(verdict) })).resolves.toMatchObject({
              late: false,
            });
            await ctx.reviewPr(read([T0], [review]));
            await ctx.reviewPr(
              read([T0], [{ ...review, commitSha: shownOn }], {
                headSha: B,
                updatedAt: LATEST,
              }),
            );
            await ctx.tick();
            const opens = approve && shownOn === A;
            expect(await column(ctx)).toBe(
              opens ? 'agent-review' : approve ? 'approved' : 'author',
            );
            const turns = await reviewTurns(ctx, task.id);
            expect(turns.map((turn) => turn.started_by)).toEqual(
              opens ? [turns[0]?.started_by, 'new_commit'] : [turns[0]?.started_by],
            );
            const feed = await ctx.store.db
              .selectFrom('outbox')
              .select('payload')
              .where('kind', '=', 'feed.line')
              .execute();
            expect(
              feed.filter((row) => row.payload.includes('new commit bbbbbbb after approval')),
            ).toHaveLength(opens ? 1 : 0);
          });

          // Facts reads `missingRounds`: exactly the rounds of the review-missing: items.
          describe('missingRounds of task.get', () => {
            const missingRounds = async (ctx: Board) =>
              (await ctx.keyed('o/r#12').get()).missingRounds;
            /** The rounds of the gaps the items read, by the turn of each report. */
            const gapRounds = async (ctx: Board) => {
              const { id } = await reviewTask(ctx);
              const turns = (await reviewTurns(ctx, id)).map((turn) => turn.id);
              const [project] = ctx.config().projects;
              if (project === undefined) throw new Error('no project');
              const found = await ctx.store.transaction((trx) =>
                reviewGaps(trx, id, { project, at: new Date(ctx.at()), complete: ctx.complete() }),
              );
              const numbers = found.missing.map((row) => turns.indexOf(row.turn_id) + 1);
              return [...new Set(numbers)].sort((a, b) => a - b);
            };
            /**
             * One round per entry of `reports`, each reporting its reviews as `[id, sha]` on head A,
             * a report on B late; then a read shows the reviews in `shown`.
             */
            async function reportedRounds(
              reports: (readonly [string, string])[][],
              shown: (readonly [string, string])[],
            ) {
              const { ctx, id } = await taken();
              // The on-demand poll fails: a report decides by the stored head A.
              ctx.pollAnswers(err({ kind: 'timeout', message: 'No answer' }));
              let turn = id;
              for (const [index, round] of reports.entries()) {
                if (index > 0) {
                  ({ turn } = await ctx.keyed('o/r#12').round());
                  await ctx.ack(REV, turn);
                }
                for (const [reviewId, sha] of round)
                  await ctx.report(REV, { turn, ...said('request_changes', sha), reviewId });
              }
              const reviews = shown.map(([reviewId, commitSha]) =>
                posted(ctx, { id: reviewId, commitSha, url: undefined }),
              );
              await ctx.reviewPr(read([T0], reviews));
              return ctx;
            }
            const one = (reviewId: string, sha = A) => [[reviewId, sha] as const];
            it.each<
              [string, (readonly [string, string])[][], (readonly [string, string])[], number[]]
            >([
              [
                'none',
                [one('r1'), one('r2')],
                [
                  ['r1', A],
                  ['r2', A],
                ],
                [],
              ],
              ['newest only', [one('r1'), one('r2')], [['r1', A]], [2]],
              ['older only, a later round shown', [one('r1'), one('r2')], [['r2', A]], [1]],
              ['older only, a later round without report', [one('r1'), []], [], [1]],
              ['both', [one('r1'), one('r2')], [], [1, 2]],
              ['three', [one('r1'), one('r2'), one('r3')], [], [1, 2, 3]],
              ['one review reported twice', [one('r1'), one('r1')], [], [2]],
              ['one review on two commits', [one('r1'), one('r1', B)], [], [1]],
              [
                'one turn: a missing late report, then an accepted one shown',
                [
                  [
                    ['r1', B],
                    ['r2', A],
                  ],
                ],
                [['r2', A]],
                [1],
              ],
            ])('%s', async (_name, reports, shown, expected) => {
              const ctx = await reportedRounds(reports, shown);
              expect(await gapRounds(ctx)).toEqual(expected);
              expect(await missingRounds(ctx)).toEqual(expected);
            });

            it('is left out when the project left the config', async () => {
              const ctx = await reportedRounds([one('r1')], []);
              const { id } = await reviewTask(ctx);
              const found = await ctx.store.transaction((trx) =>
                taskReviews(trx, id, undefined, ctx.complete()),
              );
              expect(found).not.toHaveProperty('missingRounds');
              expect(await missingRounds(ctx)).toEqual([1]);
            });
          });

          it('never gives a skip as missing', async () => {
            const { ctx, id } = await taken();
            await ctx.report(REV, { turn: id, ...said('skipped'), reviewId: '2001' });
            await ctx.reviewPr({ ...due, updatedAt: LATER });
            expect((await gaps(ctx)).missing).toEqual([]);
          });

          it('gives a late report on a merged PR as missing only once the PR is read again', async () => {
            const { ctx, id } = await taken();
            await ctx.reviewPr(merged);
            await ctx.report(REV, { turn: id, ...said('request_changes') });
            await ctx.repo('o/r');
            expect((await gaps(ctx)).missing).toEqual([]);
            await ctx.reviewPr({ ...merged, updatedAt: LATEST });
            expect((await gaps(ctx)).missing).toEqual(['review-9']);
          });

          it('gives no gaps while the stored facts carry no reviews of ours', async () => {
            const { ctx, id } = await taken();
            await ctx.report(REV, { turn: id, ...said('request_changes') });
            await ctx.reviewPr({ ownReviews: undefined, requestEvents: undefined });
            expect(await gaps(ctx)).toEqual({ unreported: [], missing: [], rows: [] });
          });

          it("lists a review of a closed round as the operator's own only until its late report", async () => {
            const { ctx, id } = await submitted();
            await ctx.reviewPr(read([T0], [posted(ctx)]));
            expect(await own(ctx)).toHaveLength(1);
            const before = await state(ctx);
            expect(before.task.column).toBe('author');
            await expect(
              ctx.report(REV, { turn: id, ...said('request_changes') }),
            ).resolves.toMatchObject({ late: true, closed: true });
            await ctx.tick();
            expect(await state(ctx)).toEqual(before);
            expect(await own(ctx)).toEqual([]);
          });

          it('never lists a late review of an outdated round of a running turn', async () => {
            const { ctx, id } = await taken();
            const review = posted(ctx);
            await ctx.reviewPr(read([T0], [review], { headSha: B }));
            await ctx.report(REV, { turn: id, ...said('request_changes') });
            await ctx.report(REV, { turn: id, ...said('skipped', B) });
            expect((await stored(ctx)).map((row) => row.late)).toEqual([1, 0]);
            expect(await own(ctx)).toEqual([]);
          });

          it.each(['before', 'after'])(
            'keeps a task of the operator in Yours when a late report names the review read %s it',
            async (when) => {
              const { ctx, id, task } = await submitted();
              await operatorOwns(ctx);
              ctx.wait(60_000);
              const again = ctx.at();
              await ctx.reviewPr(read([T0, again], [], asked));
              expect(await column(ctx)).toBe('yours');
              const answered = read([T0, again], [posted(ctx)]);
              if (when === 'before') {
                await ctx.reviewPr(answered);
                expect(await column(ctx)).toBe('author');
              }
              const before = await state(ctx);
              await ctx.report(REV, { turn: id, ...said('request_changes') });
              expect(await state(ctx)).toEqual(before);
              if (when === 'after') await ctx.reviewPr(answered);
              await ctx.tick();
              expect(await column(ctx)).toBe('yours');
              expect(await own(ctx)).toEqual([]);
              expect(await reviewTurns(ctx, task.id)).toHaveLength(1);
            },
          );

          it("runs an operator-owned task by the operator's own reviews, with no turn", async () => {
            const { ctx, task } = await submitted();
            await operatorOwns(ctx);
            const requests = [T0, ctx.at()];
            await ctx.reviewPr(read(requests, [], asked));
            expect(await column(ctx)).toBe('yours');
            const first = posted(ctx);
            await ctx.reviewPr(read(requests, [first]));
            expect(await column(ctx)).toBe('author');
            requests.push(ctx.at());
            await ctx.reviewPr(read(requests, [first], asked));
            expect(await column(ctx)).toBe('yours');
            const second = posted(ctx, { id: 'review-10', state: 'approved' });
            await ctx.reviewPr(read(requests, [first, second]));
            expect(await column(ctx)).toBe('approved');
            await ctx.ring();
            expect(await reviewTurns(ctx, task.id)).toHaveLength(1);
            expect((await own(ctx))?.map((entry) => entry.state)).toEqual([
              'changes_requested',
              'approved',
            ]);
          });

          it('brings a task of the operator back from the archive of the Board into Yours', async () => {
            const ctx = await started(ON);
            await ctx.reviewPr(due);
            await operatorOwns(ctx);
            await ctx.reviewPr(withdrawn);
            await slot(ctx, withdrawn);
            const archived = await reviewTask(ctx);
            expect(archived).toMatchObject({ membership: 'archived', column: 'done' });
            expect((await ctx.keyed('o/r#12').get()).task.doneReason).toBe('request_withdrawn');
            await ctx.reviewPr(requestedAfterWithdrawal);
            expect(await reviewTask(ctx)).toMatchObject({ membership: 'active', column: 'yours' });
            expect((await ctx.events('task_added')).at(-1)?.payload).toMatchObject({
              column: 'yours',
              reason: 'review_due',
            });
            await ctx.reviewPr({ ...requestedAfterWithdrawal, updatedAt: LATEST });
            expect(await column(ctx)).toBe('yours');
            expect(await openReviewTurn(ctx, archived.id)).toBeNull();
          });

          describe('the review of a detailed status.get row', () => {
            const rowOf = async (ctx: Board, detail = true) => {
              const row = (await ctx.statusRows(detail)).find(({ key }) => key === 'o/r#12');
              if (row === undefined) throw new Error('no reviews row');
              return row;
            };
            const review = async (ctx: Board) => {
              const { review } = await rowOf(ctx);
              if (review === undefined) throw new Error('no review');
              return review;
            };
            const waits = async (ctx: Board) => (await review(ctx)).waitsSince;
            /** An hour passes, then a poll reads `facts`. */
            const hourLater = async (ctx: Board, facts?: Partial<PrFacts>) => {
              ctx.wait(3_600_000);
              await ctx.reviewPr(facts);
            };
            const findings = { p1: 1, p2: 0, p3: 0 };

            it('is absent without detail and on a dev row', async () => {
              const ctx = await started(ON);
              await ctx.ticket();
              await ctx.reviewPr(due);
              const compact = await ctx.statusRows();
              expect(compact.length).toBeGreaterThan(1);
              expect(compact.filter((row) => 'review' in row)).toEqual([]);
              const detailed = await ctx.statusRows(true);
              expect(detailed.filter((row) => 'review' in row).map((row) => row.key)).toEqual([
                'o/r#12',
              ]);
            });

            it('follows a round: queued, taken, reported, asked again', async () => {
              const ctx = await started(ON);
              await ctx.reviewPr(due);
              const { columnEnteredAt } = await rowOf(ctx);
              expect(await review(ctx)).toEqual({
                owner: 'agent',
                enteredAt: columnEnteredAt,
                round: null,
                due: 'request',
                waitsSince: null,
                headMoved: false,
                verdict: null,
                requestedAt: T0,
                reviewer: 'agent-bot',
                roundRefusals: [],
              });
              const [turn] = await reviewTurns(ctx, (await reviewTask(ctx)).id);
              const id = `T${String(turn?.id)}`;
              await ctx.ack(REV, id);
              expect(await review(ctx)).toMatchObject({ round: 1, due: null });
              await hourLater(ctx, due);
              expect(await waits(ctx)).toBeNull();
              await ctx.report(REV, { turn: id, ...said('request_changes') });
              const own = [posted(ctx)];
              const verdict = { by: 'agent', state: 'changes_requested', findings };
              await ctx.reviewPr(read([T0], own));
              expect(await review(ctx)).toMatchObject({
                round: 1,
                due: null,
                headMoved: false,
                verdict: { ...verdict, boardOnly: false },
              });
              await ctx.reviewPr(read([T0], own, { headSha: B }));
              expect(await review(ctx)).toMatchObject({ due: null, headMoved: true });
              ctx.wait(60_000);
              await ctx.reviewPr(read([T0, ctx.at()], own, { ...asked, headSha: B }));
              expect(await review(ctx)).toMatchObject({ round: 1, due: 're_request', verdict });
            });

            it('has a new commit after an approval due, or only the moved head with the setting off', async () => {
              for (const reviewsRoundOnNewHead of [true, false]) {
                const { ctx, id } = await taken({ ...ON, reviewsRoundOnNewHead });
                await ctx.report(REV, { turn: id, ...said('approve') });
                const own = [posted(ctx, { state: 'approved' })];
                await ctx.reviewPr(read([T0], own, { headSha: B }));
                expect(await column(ctx)).toBe(reviewsRoundOnNewHead ? 'agent-review' : 'approved');
                expect(await review(ctx)).toMatchObject({
                  due: reviewsRoundOnNewHead ? 'new_commit' : null,
                  headMoved: true,
                  verdict: { state: 'approved', by: 'agent', findings: { p1: 0, p2: 0, p3: 2 } },
                });
              }
            });

            it('keeps the wait start and the number of task.get over a push before the take', async () => {
              const ctx = await started(ON);
              await ctx.reviewPr(due);
              const { id: taskId } = await reviewTask(ctx);
              const [first] = await reviewTurns(ctx, taskId);
              await ctx.reviewPr({ ...due, headSha: B, updatedAt: LATER });
              const pushed = { ...due, headSha: C, updatedAt: LATEST };
              await ctx.reviewPr(pushed);
              const turns = await reviewTurns(ctx, taskId);
              expect(turns.map((turn) => turn.closed_at)).toEqual([
                turns[1]?.created_at,
                turns[2]?.created_at,
                null,
              ]);
              expect(await waits(ctx)).toBeNull();
              await hourLater(ctx, pushed);
              expect(await review(ctx)).toMatchObject({
                round: null,
                waitsSince: first?.created_at,
              });
              await ctx.ack(REV, `T${String(turns[2]?.id)}`);
              expect(await review(ctx)).toMatchObject({ round: 3, due: null, waitsSince: null });
              expect((await rounds(ctx))?.at(-1)).toMatchObject({
                number: 3,
                turn: `T${String(turns[2]?.id)}`,
              });
            });

            it('warns from waitAfterMs on, not a millisecond before', async () => {
              const ctx = await started(ON);
              await ctx.reviewPr(due);
              const { id } = await reviewTask(ctx);
              const since = (await openReviewTurn(ctx, id))?.created_at ?? '';
              // The poll itself takes a minute.
              ctx.wait(WAIT - 60_000 - 1);
              await ctx.reviewPr(due);
              expect(ctx.at()).toBe(plus(since, WAIT - 1));
              expect(await waits(ctx)).toBeNull();
              ctx.wait(1);
              expect(await waits(ctx)).toBeNull();
              await ctx.reviewPr(due);
              expect(await waits(ctx)).toBe(since);
            });

            it('restarts the wait when a draft gets ready', async () => {
              const ctx = await started(ON);
              await ctx.reviewPr(due);
              const draft = { ...due, draft: true, updatedAt: LATER };
              await ctx.reviewPr(draft);
              await hourLater(ctx, draft);
              expect(await review(ctx)).toMatchObject({ due: 'request', waitsSince: null });
              const ready = { ...due, updatedAt: LATEST };
              await ctx.reviewPr(ready);
              const { id } = await reviewTask(ctx);
              const turn = await openReviewTurn(ctx, id);
              expect(await waits(ctx)).toBeNull();
              await hourLater(ctx, ready);
              expect(await waits(ctx)).toBe(turn?.created_at);
            });

            it.each<[string, Options, string]>([
              ['waitAfterMs 0', { ...ON, reviewsWaitAfterMs: 0 }, 'agent'],
              ['shadow mode', { ...ON, reviewsMode: 'shadow' }, 'agent'],
              ['an operator-owned task', ON, 'operator'],
            ])('shows the due round and never a wait with %s', async (_what, options, owner) => {
              const ctx = await started(options);
              await ctx.reviewPr(due);
              if (owner === 'operator') await operatorOwns(ctx);
              const reread = { ...due, headSha: B, updatedAt: LATER };
              await ctx.reviewPr(reread);
              expect(await column(ctx)).toBe(owner === 'operator' ? 'yours' : 'agent-review');
              await hourLater(ctx, reread);
              expect(await review(ctx)).toMatchObject({ owner, due: 'request', waitsSince: null });
            });

            it('keeps a wait while the source is blind and shows no new one', async () => {
              const waiting = await started(ON);
              await waiting.reviewPr(due);
              await hourLater(waiting, due);
              const since = await waits(waiting);
              expect(since).not.toBeNull();
              const fresh = await started(ON);
              await fresh.reviewPr(due);
              for (const [ctx, expected] of [
                [waiting, since],
                [fresh, null],
              ] as const) {
                await ctx.blind(GITHUB, true);
                ctx.wait(DAY);
                expect(await waits(ctx)).toBe(expected);
                ctx.restart();
                expect(await waits(ctx)).toBe(expected);
              }
            });

            it('counts from the entry with no orchestrator bound, and not at all until a bound one has its turn', async () => {
              const ctx = await started({ reviewsMode: 'on' });
              await ctx.reviewPr(due);
              await hourLater(ctx, due);
              expect((await reviewTurns(ctx, (await reviewTask(ctx)).id)).length).toBe(0);
              const { enteredAt, waitsSince } = await review(ctx);
              expect(waitsSince).toBe(enteredAt);
              expect(waitsSince).toBe((await reviewTask(ctx)).created_at);
              // Bound by a restart; its first dispatch has not opened the turn yet.
              ctx.restart(ON);
              expect(await review(ctx)).toMatchObject({ due: 'request', waitsSince: null });
            });

            it('has no round due while the next one is held', async () => {
              const { ctx } = await submitted();
              await hourLater(ctx, due);
              expect(await column(ctx)).toBe('agent-review');
              expect(await review(ctx)).toMatchObject({ round: 1, due: null, waitsSince: null });
            });

            it('has a round the operator asked for due until it is taken, whatever the verdict', async () => {
              const { ctx, id } = await taken();
              await ctx.report(REV, { turn: id, ...said('approve') });
              const answered = read([T0], [posted(ctx, { state: 'approved' })]);
              await ctx.reviewPr(answered);
              expect(await column(ctx)).toBe('approved');
              expect((await review(ctx)).due).toBeNull();
              const { turn } = await ctx.keyed('o/r#12').round();
              const opened = (await openReviewTurn(ctx, (await reviewTask(ctx)).id))?.created_at;
              const verdict = { state: 'approved', by: 'agent', boardOnly: false };
              const due = { owner: 'agent', round: 1, due: 'operator', verdict };
              expect(await review(ctx)).toMatchObject({ ...due, waitsSince: null });
              await hourLater(ctx, answered);
              expect(await review(ctx)).toMatchObject({ ...due, waitsSince: opened });
              await ctx.ack(REV, turn);
              expect(await review(ctx)).toMatchObject({ round: 2, due: null, waitsSince: null });
            });

            it('names a due round by the facts, not by the operator who asked for it', async () => {
              const ctx = await started(ON);
              await ctx.reviewPr(due);
              await ctx.keyed('o/r#12').take('I know this module.');
              await ctx.keyed('o/r#12').round();
              expect(await review(ctx)).toMatchObject({ owner: 'agent', due: 'request' });
            });

            it('follows a take-over of a running round: cancelled, reported late, confirmed, handed back', async () => {
              const { ctx, id } = await taken();
              await ctx.keyed('o/r#12').take('I know this module.');
              const yours = { owner: 'operator', round: 1, waitsSince: null, verdict: null };
              const row = await rowOf(ctx);
              expect(row).toMatchObject({ column: 'agent-review', turn: null, cancelling: id });
              expect(row.review).toMatchObject({ ...yours, due: null });
              await ctx.report(REV, { turn: id, ...said('request_changes') });
              await ctx.reviewPr(read([T0], [posted(ctx)]));
              expect(await review(ctx)).toMatchObject({ ...yours, due: null });
              await ctx.cancelled(REV, id);
              expect(await column(ctx)).toBe('yours');
              await hourLater(ctx, read([T0], [posted(ctx)]));
              expect(await review(ctx)).toMatchObject({ ...yours, due: 'request' });
              await ctx.keyed('o/r#12').round();
              expect(await column(ctx)).toBe('agent-review');
              expect(await review(ctx)).toMatchObject({
                owner: 'agent',
                round: 1,
                due: 'operator',
                verdict: { state: 'changes_requested', by: 'agent', findings, boardOnly: false },
              });
            });

            it('gives the first request to us, whoever else was asked, and the login we review with', async () => {
              const ctx = await started(ON);
              const other = { kind: 'user' as const, id: 'someone' };
              const requestEvents = [
                { ...requested(T0), reviewer: other },
                requested(T1),
                { ...requested(T2), type: 'removed' as const },
                requested(LATER),
              ];
              await ctx.reviewPr({ ...due, requestEvents });
              expect(await review(ctx)).toMatchObject({ requestedAt: T1, reviewer: 'agent-bot' });
              await ctx.reviewPr({ requestEvents: undefined, ownReviews: undefined });
              expect(await review(ctx)).toMatchObject({ requestedAt: null, reviewer: 'agent-bot' });
            });

            /** What the hint of a refused `review.round` says, by its reason. */
            const HINTS: Record<RoundRefusal, RegExp> = {
              cancelling: /is cancelled and its reviewer is not confirmed stopped/,
              shadow: /in shadow mode/,
              source_unreadable: /blind or not read yet/,
              facts_unread: /has not read the review facts/,
              pr_ended: /needs an open pull request/,
              draft: /is a draft/,
              no_orchestrator: /No orchestrator is bound/,
              dev_task: /A dev task holds the pull request/,
            };
            const SHADOW: Options = { ...ON, reviewsMode: 'shadow' };
            const draft = { ...due, draft: true, updatedAt: LATER };
            const onRead = async (options: Options, ...facts: Partial<PrFacts>[]) => {
              const ctx = await started(options);
              for (const patch of facts) await ctx.reviewPr(patch);
              return ctx;
            };
            it.each<[string, RoundRefusal[], () => Promise<Board>]>([
              ['an untaken round', [], () => onRead(ON, due)],
              ['a running round', [], async () => (await taken()).ctx],
              ['a request withdrawn', [], () => onRead(ON, due, withdrawn)],
              [
                'a round being cancelled',
                ['cancelling'],
                async () => {
                  const { ctx } = await taken();
                  await ctx.keyed('o/r#12').take('I know this module.');
                  return ctx;
                },
              ],
              ['shadow mode', ['shadow'], () => onRead(SHADOW, due)],
              [
                'a blind source',
                ['source_unreadable'],
                async () => {
                  const ctx = await onRead(ON, due);
                  await ctx.blind(GITHUB, true);
                  return ctx;
                },
              ],
              [
                'a source with no complete poll since the start',
                ['source_unreadable'],
                async () => {
                  const ctx = await onRead(ON, due);
                  ctx.restart();
                  return ctx;
                },
              ],
              [
                'no round facts',
                ['facts_unread'],
                () => onRead(ON, { requestEvents: undefined, ownReviews: undefined }),
              ],
              ['a merged pull request', ['pr_ended'], () => onRead(ON, due, merged)],
              [
                'a merged draft, which is no draft any more',
                ['pr_ended'],
                () => onRead(ON, due, { ...merged, draft: true }),
              ],
              ['a draft', ['draft'], () => onRead(ON, draft)],
              ['no orchestrator', ['no_orchestrator'], () => onRead({ reviewsMode: 'on' }, due)],
              [
                'a dev task that holds it in Done',
                ['dev_task'],
                async () => {
                  const ctx = await onRead(ON, due, withdrawn);
                  const answer = { status: 'ok' as const, facts: reviewFacts(withdrawn) };
                  ctx.pollAnswers(ok({ ...answer, observedAt: ctx.at() }));
                  await ctx.linkPr(12);
                  return ctx;
                },
              ],
              [
                'a draft in shadow mode on a blind source with no orchestrator',
                ['shadow', 'source_unreadable', 'draft', 'no_orchestrator'],
                async () => {
                  const ctx = await onRead({ reviewsMode: 'shadow' }, draft);
                  await ctx.blind(GITHUB, true);
                  return ctx;
                },
              ],
            ])(
              'lists every reason review.round refuses, the first one in its hint: %s',
              async (_what, refusals, begin) => {
                const ctx = await begin();
                expect((await review(ctx)).roundRefusals).toEqual(refusals);
                const [first] = refusals;
                const call = ctx.keyed('o/r#12').round();
                if (first === undefined)
                  await expect(call).resolves.toHaveProperty('turn', expect.any(String));
                else
                  await expect(call).rejects.toMatchObject({
                    code: 'review_not_allowed',
                    hint: expect.stringMatching(HINTS[first]) as unknown,
                  });
              },
            );

            it('gives the time of the reported review once GitHub shows it, on any commit', async () => {
              const { ctx, id } = await taken();
              await ctx.keyed('o/r#12').take('I know this module.');
              await ctx.report(REV, { turn: id, ...said('request_changes') });
              await ctx.cancelled(REV, id);
              const at = async () => (await rounds(ctx))?.[0]?.report;
              // Not checked yet: neither missing nor posted.
              expect(await at()).toMatchObject({ late: true, boardOnly: false });
              expect(await at()).not.toHaveProperty('postedAt');
              await ctx.reviewPr({ ...due, updatedAt: LATER });
              expect(await at()).toMatchObject({ boardOnly: true });
              expect(await at()).not.toHaveProperty('postedAt');
              await ctx.reviewPr(read([T0], [posted(ctx, { commitSha: B, submittedAt: T1 })]));
              expect(await at()).toMatchObject({ boardOnly: false, postedAt: T1 });
              await ctx.reviewPr(read([T0], [posted(ctx, { submittedAt: T1 })]));
              expect(await at()).toMatchObject({ boardOnly: false, postedAt: T1 });
            });

            it('names the pull request a round runs on when it is not the one of the key', async () => {
              const ctx = await started(ON);
              await ctx.reviewPr(due);
              const shown = async () => {
                const [row] = (await ctx.statusRows(true)).filter((task) => task.key === 'o/r#12');
                return [row?.reviewPr, (await ctx.keyed('o/r#12').get()).task.reviewPr];
              };
              expect(await shown()).toEqual([undefined, undefined]);
              const { id } = await reviewTask(ctx);
              // The original closed; the operator linked its follow-up.
              await ctx.store.db
                .updateTable('link')
                .set({ pr_open: 0 })
                .where('task_id', '=', id)
                .execute();
              const link = { task_id: id, entity: 'pr', repo: 'o/r', number: 13 } as const;
              const rest = { pr_state: 'active', session_id: null, role: null } as const;
              await ctx.store.db
                .insertInto('link')
                .values({
                  ...link,
                  ...rest,
                  source: 'manual',
                  banned: 0,
                  created_at: ctx.at(),
                  ticket_key: null,
                  pr_open: 1,
                  reopen_hidden_at: null,
                })
                .execute();
              expect(await shown()).toEqual(['o/r#13', 'o/r#13']);
              await ctx.store.db
                .updateTable('link')
                .set({ banned: 1 })
                .where('number', '=', 13)
                .execute();
              expect(await shown()).toEqual([undefined, undefined]);
            });

            it('marks a verdict and its round board-only after a complete poll since the report misses its review', async () => {
              const { ctx, id } = await taken();
              await ctx.report(REV, { turn: id, ...said('request_changes') });
              const marked = async () =>
                (await rounds(ctx))?.map((round) => round.report?.boardOnly);
              const verdict = { state: 'changes_requested', by: 'agent', findings };
              expect((await review(ctx)).verdict).toEqual({ ...verdict, boardOnly: false });
              expect(await marked()).toEqual([false]);
              await ctx.repo('o/r');
              expect((await review(ctx)).verdict?.boardOnly).toBe(false);
              expect(await marked()).toEqual([false]);
              await ctx.reviewPr({ ...due, updatedAt: LATER });
              expect((await review(ctx)).verdict).toEqual({ ...verdict, boardOnly: true });
              expect((await marked())?.[0]).toBe(true);
              // With the project out of the config nothing tells what its source read.
              const { id: taskId } = await reviewTask(ctx);
              const { rounds: orphaned } = await ctx.store.transaction((trx) =>
                taskReviews(trx, taskId, undefined, ctx.complete()),
              );
              expect(orphaned[0]?.report).not.toHaveProperty('boardOnly');
              await ctx.reviewPr(read([T0], [posted(ctx)]));
              expect((await review(ctx)).verdict).toEqual({ ...verdict, boardOnly: false });
              expect((await marked())?.[0]).toBe(false);
            });

            it('gives the newest verdict: the report, its dismissal, then one of the operator', async () => {
              const { ctx, id } = await taken();
              const before = posted(ctx, { id: 'review-7', submittedAt: T1 });
              await ctx.report(REV, { turn: id, ...said('approve') });
              const reported = posted(ctx, { state: 'approved' });
              await ctx.reviewPr(read([T0], [before, reported]));
              expect((await review(ctx)).verdict).toMatchObject({ state: 'approved', by: 'agent' });
              const dismissed = { ...reported, state: 'dismissed' as const };
              await ctx.reviewPr(read([T0], [before, dismissed]));
              expect((await review(ctx)).verdict).toMatchObject({
                state: 'dismissed',
                by: 'agent',
                boardOnly: false,
              });
              const later = posted(ctx, { id: 'review-10' });
              const comment = posted(ctx, { id: 'review-11', state: 'commented' });
              await ctx.reviewPr(read([T0], [before, dismissed, later, comment]));
              expect(await review(ctx)).toMatchObject({
                owner: 'agent',
                verdict: {
                  state: 'changes_requested',
                  by: 'operator',
                  findings: null,
                  boardOnly: false,
                },
              });
            });

            // Our approval on the head A, of a round or of the operator, and a late request for
            // changes on B.
            type Shown = 'not shown' | 'before the approval' | 'after the approval' | 'alone';
            const approved = { state: 'approved', boardOnly: false };
            const kept = {
              agent: { ...approved, by: 'agent', findings: { p1: 0, p2: 0, p3: 2 } },
              operator: { ...approved, by: 'operator', findings: null },
            };
            const late = { state: 'changes_requested', by: 'agent', boardOnly: false, findings };
            type Side = 'agent' | 'operator';
            it.each<[Side, Shown, Side, AnyColumnId, object | null]>([
              ...(['agent', 'operator'] as const).flatMap<[Side, Shown, Side, AnyColumnId, object]>(
                (by) => [
                  ['agent', 'not shown', by, 'approved', kept[by]],
                  ['agent', 'before the approval', by, 'approved', kept[by]],
                  ['agent', 'after the approval', by, 'author', late],
                  ['operator', 'not shown', by, 'approved', kept[by]],
                  ['operator', 'before the approval', by, 'approved', kept[by]],
                  ['operator', 'after the approval', by, 'approved', kept[by]],
                ],
              ),
              ['agent', 'alone', 'agent', 'author', late],
              ['operator', 'alone', 'agent', 'yours', null],
            ])(
              'counts a late report as placement does: on a task of the %s, its review %s, approved by the %s',
              async (owner, shown, by, to, verdict) => {
                const reportApproval = shown !== 'alone' && by === 'agent';
                const { ctx, id } = await (reportApproval ? taken() : submitted());
                ctx.wait(60_000);
                const approval = posted(ctx, {
                  id: 'review-20',
                  state: 'approved',
                  url: undefined,
                });
                if (reportApproval)
                  await ctx.report(REV, { turn: id, ...said('approve'), reviewId: 'review-20' });
                if (owner === 'operator') await operatorOwns(ctx);
                ctx.wait(60_000);
                await ctx.report(REV, { turn: id, ...said('request_changes', B) });
                expect((await stored(ctx)).at(-1)?.late).toBe(1);
                const submittedAt = shown === 'before the approval' ? T1 : ctx.at();
                const review9 = posted(ctx, { commitSha: B, submittedAt });
                const own = {
                  'not shown': [approval],
                  'before the approval': [review9, approval],
                  'after the approval': [approval, review9],
                  alone: [review9],
                }[shown];
                await ctx.reviewPr(read([T0], own));
                expect(await column(ctx)).toBe(to);
                const got = await review(ctx);
                expect(got.verdict).toEqual(verdict);
                expect(got.headMoved).toBe(verdict === late);
              },
            );

            it.each([
              ['agent', { ...late, boardOnly: true }],
              ['operator', null],
            ] as const)(
              'with no other verdict, on a task of the %s, a late report GitHub shows no review of',
              async (owner, verdict) => {
                const { ctx, id } = await submitted();
                if (owner === 'operator') await operatorOwns(ctx);
                await ctx.report(REV, { turn: id, ...said('request_changes', B) });
                await ctx.reviewPr({ ...due, updatedAt: LATER });
                expect(await column(ctx)).toBe(owner === 'agent' ? 'agent-review' : 'yours');
                expect(await review(ctx)).toMatchObject({ verdict, headMoved: verdict !== null });
              },
            );

            it.each([
              ['state', false, { ...kept.agent, state: 'dismissed' }],
              [
                'time',
                true,
                { state: 'changes_requested', by: 'operator', findings: null, boardOnly: false },
              ],
            ])(
              'takes the %s of the review a report names on another commit, as placement does',
              async (_what, withOperators, verdict) => {
                const { ctx, id } = await taken();
                await ctx.report(REV, { turn: id, ...said('approve') });
                const other = posted(ctx, { state: 'dismissed', commitSha: B, submittedAt: T1 });
                // The operator's verdict, between that review and the report.
                const between = posted(ctx, { id: 'review-7', submittedAt: T2, url: undefined });
                await ctx.reviewPr(read([T0], withOperators ? [other, between] : [other]));
                expect(await review(ctx)).toMatchObject({ headMoved: false, verdict });
              },
            );

            // A later report of the review the verdict gives, beside the report of that verdict: the
            // marks of status.get and of task.get for its round, before and after a complete poll
            // since the later report that does not show the review, agree. `want`: what a row
            // expects instead, for a review GitHub keeps showing.
            interface Want {
              findings: object;
              report: object;
              poll: Partial<PrFacts>;
              after: [boolean, boolean];
            }
            const shownApproval: Review = {
              id: 'review-9',
              state: 'approved',
              commitSha: A,
              submittedAt: T1,
              url,
            };
            it.each<[string, string, (ctx: Board, id: string) => Promise<void>, Want?]>([
              [
                'a late report a complete poll missed, then the accepted one',
                B,
                async (ctx, id) => {
                  await ctx.reviewPr({ ...due, headSha: B, updatedAt: LATER });
                  await expect(
                    ctx.report(REV, { turn: id, ...said('request_changes'), p1: 2 }),
                  ).resolves.toMatchObject({ late: true });
                  await ctx.reviewPr({ ...due, headSha: B, updatedAt: LATEST });
                  await expect(
                    ctx.report(REV, { turn: id, ...said('request_changes', B) }),
                  ).resolves.toMatchObject({ late: false });
                },
              ],
              [
                'the accepted report, then a skip naming the same review',
                A,
                async (ctx, id) => {
                  await expect(
                    ctx.report(REV, { turn: id, ...said('request_changes') }),
                  ).resolves.toMatchObject({ late: false });
                  await ctx.report(REV, { turn: id, ...said('skipped'), reviewId: 'review-9' });
                  const [, skip] = await stored(ctx);
                  expect(skip).toMatchObject({
                    verdict: 'skipped',
                    review_id: 'review-9',
                    late: 1,
                  });
                },
              ],
              [
                'the accepted report, then an accepted skip of a later round naming the same review',
                A,
                async (ctx, id) => {
                  await expect(
                    ctx.report(REV, { turn: id, ...said('request_changes') }),
                  ).resolves.toMatchObject({ late: false });
                  const { turn } = await ctx.keyed('o/r#12').round();
                  await ctx.ack(REV, turn);
                  await expect(
                    ctx.report(REV, { turn, ...said('skipped'), reviewId: 'review-9' }),
                  ).resolves.toMatchObject({ late: false });
                },
              ],
              [
                "only a skip names the agent's approval GitHub shows",
                A,
                async (ctx, id) => {
                  await ctx.reviewPr(read([T0], [shownApproval]));
                  await expect(
                    ctx.report(REV, { turn: id, ...said('skipped'), reviewId: 'review-9' }),
                  ).resolves.toMatchObject({ late: false });
                },
                {
                  findings: { p1: 0, p2: 0, p3: 0 },
                  report: { verdict: 'skipped', p1: 0 },
                  poll: read([T0], [shownApproval]),
                  after: [false, false],
                },
              ],
            ])(
              'marks the verdict board-only from the report it gives, as task.get marks its round: %s',
              async (_case, head, begin, want) => {
                const { ctx, id } = await taken();
                // The on-demand poll fails: each report decides by the stored head.
                ctx.pollAnswers(err({ kind: 'timeout', message: 'No answer' }));
                await begin(ctx, id);
                const marks = async () => {
                  const { verdict } = await review(ctx);
                  const [round] = (await rounds(ctx)) ?? [];
                  expect(verdict).toMatchObject({
                    by: 'agent',
                    findings: want?.findings ?? findings,
                  });
                  expect(round?.report).toMatchObject(
                    want?.report ?? { verdict: 'request_changes', p1: 1 },
                  );
                  expect(await own(ctx)).toEqual([]);
                  return [verdict?.boardOnly, round?.report?.boardOnly];
                };
                // No complete poll since the later report has looked for the review.
                expect(await marks()).toEqual([false, false]);
                ctx.wait(60_000);
                await ctx.reviewPr({ ...due, headSha: head, ...want?.poll, updatedAt: ctx.at() });
                expect(await marks()).toEqual(want?.after ?? [true, true]);
              },
            );

            it('takes a skip for no verdict', async () => {
              const { ctx, id } = await taken();
              await ctx.report(REV, { turn: id, ...said('skipped') });
              expect(await review(ctx)).toMatchObject({ round: 1, due: null, verdict: null });
            });

            it('counts the shadow column from its shadow moves', async () => {
              const ctx = await started({ ...ON, reviewsMode: 'shadow' });
              await ctx.reviewPr(due);
              const { created_at } = await reviewTask(ctx);
              expect((await review(ctx)).enteredAt).toBe(created_at);
              await ctx.reviewPr(firstRound[1]);
              const moved = ctx.at();
              await hourLater(ctx, firstRound[1]);
              expect((await review(ctx)).enteredAt).toBe(moved);
              await ctx.reviewPr(requestedAgain);
              const back = ctx.at();
              await hourLater(ctx, requestedAgain);
              expect(await review(ctx)).toMatchObject({ enteredAt: back, due: 're_request' });
              expect((await rowOf(ctx)).columnEnteredAt).toBe(created_at);
            });

            it('counts the column of a switch to on from the switch', async () => {
              const ctx = await started({ ...ON, reviewsMode: 'shadow' });
              for (const facts of firstRound) await ctx.reviewPr(facts);
              ctx.restart(ON);
              await ctx.tick();
              const { enteredAt } = await review(ctx);
              expect(enteredAt).toBe(ctx.at());
              expect((await rowOf(ctx)).columnEnteredAt).toBe(enteredAt);
            });
          });
        });

        describe('stalled review items', () => {
          const MIN = 60_000;
          const PR = 'o/r#12';
          const OFF: Partial<PrFacts> = { ownReviews: undefined, requestEvents: undefined };
          /** A condition that stands since `since`, the PR facts that keep it, and its turn. */
          interface Run {
            ctx: Board;
            facts: Partial<PrFacts>;
            since: string;
            id: string;
          }
          const rows = (ctx: Board) =>
            ctx.store.db
              .selectFrom('operator_item')
              .selectAll()
              .where('item_key', 'like', 'review-%')
              .orderBy('id')
              .execute();
          const open = async (ctx: Board) =>
            (await rows(ctx)).filter((row) => row.cleared_at === null);
          const names = async (ctx: Board) =>
            (await open(ctx)).map((row) => row.item_key.split(':')[0]);
          const closeAll = async (ctx: Board) => {
            for (const row of await open(ctx)) await ctx.closeItem(`I${String(row.id)}`);
          };
          const github = ({ ctx, facts }: Run, patch: Partial<PrFacts> = {}) =>
            ctx.reviewPr({ ...facts, updatedAt: ctx.at(), ...patch });
          /** Complete reads of GitHub, then of Spur, a minute each. */
          const both = async (run: Run, patch: Partial<PrFacts> = {}) => {
            await github(run, patch);
            await run.ctx.spur();
          };
          const turnId = async (ctx: Board) => `T${String((await ctx.turns()).at(-1)?.id)}`;
          const review = (ctx: Board, id: string) =>
            ({
              id,
              state: 'changes_requested',
              commitSha: A,
              submittedAt: ctx.at(),
            }) satisfies NonNullable<PrFacts['ownReviews']>[number];
          /** A new request to us, so a round is due again. */
          const askAgain = (run: Run) => {
            run.ctx.wait(MIN);
            run.facts = {
              ...run.facts,
              ...asked,
              requestEvents: [...(run.facts.requestEvents ?? []), requested(run.ctx.at())],
            };
          };
          const due1 = async (options: Options): Promise<Run> => {
            const ctx = await started(options);
            await ctx.reviewPr(due);
            return { ctx, facts: due, since: ctx.at(), id: await turnId(ctx) };
          };
          const postReview = async (run: Run, id: string) => {
            run.since = run.ctx.at();
            const ownReviews = [...(run.facts.ownReviews ?? []), review(run.ctx, id)];
            run.facts = { ...run.facts, reviewRequests: [], ownReviews };
            await github(run);
          };
          const takeOver = async (run: Run) => {
            await run.ctx.keyed(PR).take('I know this module.');
            run.since = run.ctx.at();
          };
          const running = async (options?: Options): Promise<Run> => {
            const { ctx, id } = await taken(options);
            return { ctx, facts: due, since: ctx.at(), id };
          };

          /**
           * Each item: `begin` its condition, `change` what it shows within the episode, `end` the
           * condition, start the next episode (`again`). `needs`: the sources its timer waits for.
           */
          const ITEMS: {
            name: string;
            item: string;
            wait: number;
            needs: 'github' | 'both';
            begin: (options?: Options) => Promise<Run>;
            change: (run: Run) => Promise<unknown>;
            end: (run: Run) => Promise<unknown>;
            again: (run: Run) => Promise<unknown>;
          }[] = [
            {
              name: 'review-wait with an untaken turn',
              item: 'review-wait',
              wait: 15 * MIN,
              needs: 'both',
              begin: (options) => due1({ ...ON, ...options }),
              change: (run) => {
                run.facts = { ...run.facts, headSha: B };
                return github(run);
              },
              end: (run) => github(run, { draft: true }),
              again: async (run) => {
                await github(run, { draft: true });
                await github(run);
              },
            },
            {
              name: 'review-wait with no orchestrator and no turn',
              item: 'review-wait',
              wait: 15 * MIN,
              needs: 'both',
              begin: (options) => due1({ reviewsMode: 'on', ...options }),
              change: (run) => {
                run.facts = { ...run.facts, headSha: B };
                return github(run);
              },
              end: (run) => github(run, { draft: true }),
              again: (run) => {
                askAgain(run);
                return github(run);
              },
            },
            {
              name: 'review-unreported',
              item: 'review-unreported',
              wait: 15 * MIN,
              needs: 'github',
              begin: async (options) => {
                const run = await running({ ...ON, ...options });
                await postReview(run, 'review-9');
                return run;
              },
              change: (run) => {
                const [first] = run.facts.ownReviews ?? [];
                if (first === undefined) throw new Error('no review');
                run.facts = { ...run.facts, ownReviews: [{ ...first, state: 'dismissed' }] };
                return github(run);
              },
              end: (run) => run.ctx.report(REV, { turn: run.id, ...said('request_changes') }),
              again: async (run) => {
                await run.ctx.report(REV, { turn: run.id, ...said('request_changes') });
                askAgain(run);
                await github(run);
                run.id = await turnId(run.ctx);
                await run.ctx.ack(REV, run.id);
                await postReview(run, 'review-10');
              },
            },
            {
              name: 'review-missing',
              item: 'review-missing',
              wait: 0,
              needs: 'github',
              begin: async (options) => {
                const run = await running({ ...ON, ...options });
                await run.ctx.report(REV, { turn: run.id, ...said('request_changes') });
                return run;
              },
              // Another report of the same review and commit is a new row, not a new episode.
              change: (run) =>
                run.ctx.report(REV, { turn: run.id, ...said('request_changes'), p1: 2 }),
              end: (run) => postReview(run, 'review-9'),
              again: (run) =>
                run.ctx.report(REV, {
                  turn: run.id,
                  ...said('request_changes'),
                  reviewId: 'review-10',
                }),
            },
            {
              name: 'review-cancel',
              item: 'review-cancel',
              wait: 5 * MIN,
              needs: 'both',
              begin: async (options) => {
                const run = await running({ ...ON, ...options });
                await takeOver(run);
                return run;
              },
              change: (run) => {
                run.facts = { ...run.facts, headSha: B };
                return github(run);
              },
              end: (run) => run.ctx.cancelled(REV, run.id),
              again: async (run) => {
                await run.ctx.cancelled(REV, run.id);
                run.id = (await run.ctx.keyed(PR).round()).turn;
                await run.ctx.ack(REV, run.id);
                await takeOver(run);
              },
            },
          ];
          const TIMED = ITEMS.filter((item) => item.wait > 0);
          /** The condition stood past its wait, with fresh complete reads. */
          const raised = async (item: (typeof ITEMS)[number], options?: Options) => {
            const run = await item.begin(options);
            run.ctx.wait(item.wait);
            await both(run);
            expect(await names(run.ctx)).toEqual([item.item]);
            return run;
          };

          it.each([
            ...TIMED,
            ...TIMED.filter((item) => item.item === 'review-cancel').map((item) => ({
              ...item,
              name: 'review-cancel with its own cancelAfterMs',
              wait: 10 * MIN,
            })),
          ])(
            'raises $name only once every source it needs read completely at the deadline',
            async ({ begin, wait, needs, item }) => {
              const run = await begin({ reviewsCancelAfterMs: wait });
              const { ctx } = run;
              ctx.wait(Date.parse(run.since) + wait - Date.parse(ctx.at()) - 2 * MIN);
              // GitHub a minute early, Spur at the deadline.
              await both(run);
              await ctx.tick();
              expect(await names(ctx)).toEqual([]);
              // GitHub past it too; by now Spur's read is stale, so an item that needs Spur waits.
              await github(run);
              expect(await names(ctx)).toEqual(needs === 'github' ? [item] : []);
              await ctx.spur();
              expect(await names(ctx)).toEqual([item]);
            },
          );

          it.each(ITEMS)('clears $name when its condition ends', async (item) => {
            const run = await raised(item);
            await item.end(run);
            await run.ctx.tick();
            expect(await names(run.ctx)).toEqual([]);
          });

          it.each(ITEMS)(
            'keeps a closed $name closed for its episode and raises the next',
            async (item) => {
              const run = await raised(item);
              const [first] = await open(run.ctx);
              await closeAll(run.ctx);
              await item.change(run);
              run.ctx.wait(item.wait);
              await both(run);
              await run.ctx.tick();
              expect(await rows(run.ctx)).toEqual([expect.objectContaining({ id: first?.id })]);
              expect(await names(run.ctx)).toEqual([]);
              await item.again(run);
              run.ctx.wait(item.wait);
              await both(run);
              const [next, ...more] = await open(run.ctx);
              expect(more).toEqual([]);
              expect(next?.item_key).toMatch(new RegExp(`^${item.item}:`));
              expect(next?.item_key).not.toBe(first?.item_key);
            },
          );

          it.each(ITEMS)(
            'holds $name while GitHub is blind and while its facts are missing',
            async (item) => {
              const run = await raised(item);
              const before = await rows(run.ctx);
              await run.ctx.blind(GITHUB, true);
              run.ctx.wait(60 * MIN);
              await run.ctx.tick();
              expect(await rows(run.ctx)).toEqual(before);
              await run.ctx.blind(GITHUB, false);
              for (let read = 0; read < 2; read++) {
                await both(run, OFF);
                await run.ctx.tick();
                expect((await open(run.ctx)).map((row) => row.id)).toEqual([before[0]?.id]);
                run.ctx.wait(item.wait);
              }
            },
          );

          const GAPS = [
            [
              'a blind spell',
              (ctx: Board) => ctx.blind(GITHUB, true),
              (ctx: Board) => ctx.blind(GITHUB, false),
            ],
            [
              'a daemon restart',
              () => Promise.resolve(),
              (ctx: Board) => {
                ctx.restart();
                return Promise.resolve();
              },
            ],
          ] as const;
          it.each(
            TIMED.flatMap((item) => GAPS.map((gap) => [item.name, gap[0], item, gap] as const)),
          )('counts %s anew after %s', async (_item, _gap, item, [, start, stop]) => {
            const run = await item.begin();
            const { ctx } = run;
            await start(ctx);
            ctx.wait(60 * MIN);
            await stop(ctx);
            await ctx.tick();
            expect(await rows(ctx)).toEqual([]);
            await both(run);
            await ctx.tick();
            expect(await rows(ctx)).toEqual([]);
            ctx.wait(item.wait - 4 * MIN);
            await both(run);
            expect(await rows(ctx)).toEqual([]);
            ctx.wait(2 * MIN);
            await both(run);
            expect(await names(ctx)).toEqual([item.item]);
          });

          it.each(TIMED)(
            'raises no $name that the first read after a blind spell ends',
            async (item) => {
              const run = await item.begin();
              await run.ctx.blind(GITHUB, true);
              run.ctx.wait(60 * MIN);
              await run.ctx.blind(GITHUB, false);
              await item.end(run);
              await both(run, item.item === 'review-wait' ? { draft: true } : {});
              await run.ctx.tick();
              expect(await rows(run.ctx)).toEqual([]);
            },
          );

          it.each(TIMED)(
            'after an age-stale spell raises $name on the next reads',
            async (item) => {
              const run = await item.begin();
              run.ctx.wait(60 * MIN);
              await run.ctx.tick();
              expect(await rows(run.ctx)).toEqual([]);
              await github(run);
              expect(await names(run.ctx)).toEqual(item.needs === 'github' ? [item.item] : []);
              await run.ctx.spur();
              expect(await names(run.ctx)).toEqual([item.item]);
            },
          );

          it.each(ITEMS)(
            'writes the line of $name in the reviews space when it is configured',
            async (item) => {
              const run = await raised(item, { reviewsSpace: true });
              const [raisedItem] = await open(run.ctx);
              const line = await run.ctx.store.db
                .selectFrom('outbox')
                .select(['kind', 'space'])
                .where('dedupe_key', '=', `feed.line:${raisedItem?.item_key ?? ''}:1`)
                .executeTakeFirst();
              expect(line).toEqual({ kind: 'feed.line', space: 'reviews' });
            },
          );

          it.each(ITEMS)('raises no $name in shadow and clears an open one', async (item) => {
            const run = await raised(item);
            run.ctx.restart({ ...ON, reviewsMode: 'shadow' });
            await run.ctx.tick();
            expect(await names(run.ctx)).toEqual([]);
            run.ctx.wait(60 * MIN);
            await both(run);
            run.ctx.wait(item.wait);
            await both(run);
            expect(await rows(run.ctx)).toHaveLength(1);
          });

          it('keeps the review-wait item over a push, shows the new turn and clears on its take', async () => {
            const [wait] = ITEMS;
            if (wait === undefined) throw new Error('no item');
            const run = await raised(wait);
            const [item] = await open(run.ctx);
            expect(item?.item_key).toBe(`review-wait:${String(item?.task_id)}:${run.since}`);
            expect(item?.text).toBe(
              `o/r#12: a review round is due and nobody has taken ${run.id} for 17 min, since ${formatInstant(run.since, 'UTC')}`,
            );
            // The fingerprint hashes the text as it was before times were formatted.
            expect(item?.fingerprint).toBe(
              fingerprint({
                key: item?.item_key ?? '',
                summary: '',
                source: item?.source ?? null,
                hashedSummary: `o/r#12: a review round is due since ${run.since}`,
              }),
            );
            await wait.change(run);
            await run.ctx.spur();
            const next = await turnId(run.ctx);
            expect(next).not.toBe(run.id);
            const [kept] = await open(run.ctx);
            expect(kept?.id).toBe(item?.id);
            expect(kept?.text).toContain(
              `nobody has taken ${next} for 19 min, since ${formatInstant(run.since, 'UTC')}`,
            );
            const lines = await run.ctx.store.db
              .selectFrom('outbox')
              .select('payload')
              .where('kind', '=', 'feed.line')
              .execute();
            expect(
              lines.filter((line) => line.payload.includes('a review round is due')),
            ).toHaveLength(1);
            // What the Board itself knows clears the item even while GitHub is blind.
            await run.ctx.blind(GITHUB, true);
            await run.ctx.ack(REV, next);
            await run.ctx.tick();
            expect(await names(run.ctx)).toEqual([]);
          });

          it('shows the review time of a review-unreported item and keeps its fingerprint', async () => {
            const unreported = ITEMS.find((entry) => entry.item === 'review-unreported');
            if (unreported === undefined) throw new Error('no item');
            const run = await raised(unreported);
            const [item] = await open(run.ctx);
            expect(item?.text).toContain(
              `(changes requested, ${formatInstant(run.since, 'UTC')}) has no report from ${run.id}`,
            );
            expect(item?.text).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
            expect(item?.fingerprint).toBe(
              fingerprint({
                key: item?.item_key ?? '',
                summary: '',
                source: item?.source ?? null,
                hashedSummary: `o/r#12: a review of ${run.id} has no report`,
              }),
            );
          });

          it('shows the unreported review in task.get from its first read, before the item and with waitAfterMs 0', async () => {
            const unreported = async (ctx: Board) =>
              (await ctx.keyed(PR).get()).rounds?.map((round) => round.unreported);
            for (const reviewsWaitAfterMs of [15 * MIN, 0]) {
              const run = await running({ ...ON, reviewsWaitAfterMs });
              const { ctx } = run;
              expect(await unreported(ctx)).toEqual([undefined]);
              await postReview(run, 'review-9');
              const first = run.since;
              // A later one, read first in the list: both name the earliest.
              ctx.wait(MIN);
              await postReview(run, 'review-10');
              run.facts = { ...run.facts, ownReviews: run.facts.ownReviews?.toReversed() };
              await github(run);
              const entry = { state: 'changes_requested', head: A, at: first, url: null };
              expect(await unreported(ctx)).toEqual([entry]);
              expect(await names(ctx)).toEqual([]);
              ctx.wait(15 * MIN);
              await both(run);
              expect(await unreported(ctx)).toEqual([entry]);
              expect((await open(ctx)).map((row) => row.text)).toEqual(
                reviewsWaitAfterMs === 0
                  ? []
                  : [expect.stringContaining(`, ${formatInstant(first, 'UTC')})`)],
              );
              // Reported, the later one is left.
              await ctx.report(REV, { turn: run.id, ...said('request_changes', B) });
              expect((await unreported(ctx))?.[0]?.at).toBe(run.since);
              await ctx.report(REV, {
                turn: run.id,
                ...said('request_changes'),
                reviewId: 'review-10',
              });
              await ctx.tick();
              expect(await unreported(ctx)).toEqual([undefined]);
              expect(await names(ctx)).toEqual([]);
            }
          });

          it('turns review-wait and review-unreported off with waitAfterMs 0', async () => {
            for (const item of TIMED.filter((entry) => entry.item !== 'review-cancel')) {
              const run = await item.begin({ reviewsWaitAfterMs: 0 });
              run.ctx.wait(60 * MIN);
              await both(run);
              expect(await rows(run.ctx)).toEqual([]);
            }
          });

          it('raises review-wait from the end of a round submitted without a review', async () => {
            const run = await running();
            run.ctx.pollAnswers(
              ok({ status: 'ok', facts: reviewFacts(due), observedAt: run.ctx.at() }),
            );
            await run.ctx.submit(REV, run.id, A);
            const closed = run.ctx.at();
            run.ctx.wait(15 * MIN);
            await both(run);
            expect((await open(run.ctx)).map((row) => row.text)).toEqual([
              `o/r#12: a review round is due and none has started for 17 min, since ${formatInstant(closed, 'UTC')}`,
            ]);
          });

          it('raises review-wait for a round the operator queued that nobody can open', async () => {
            const run = await running();
            // A comment of ours answered the request: by the rules alone no round is due.
            run.facts = withReview({ state: 'commented' });
            await github(run);
            await expect(run.ctx.keyed(PR).round()).resolves.toMatchObject({ queued: true });
            // A draft keeps it queued past the running round; then the orchestrator is unbound.
            await github(run, { draft: true });
            const draft = reviewFacts({ ...run.facts, draft: true });
            run.ctx.pollAnswers(ok({ status: 'ok', facts: draft, observedAt: run.ctx.at() }));
            await run.ctx.submit(REV, run.id, A);
            run.ctx.restart({ reviewsMode: 'on' });
            await both(run, { draft: true });
            expect(await rows(run.ctx)).toEqual([]);
            await both(run);
            const task = await reviewTask(run.ctx);
            expect(task).toMatchObject({ column: 'agent-review', round_queued: 1 });
            expect(await openReviewTurn(run.ctx, task.id)).toBeNull();
            run.ctx.wait(15 * MIN);
            await both(run);
            expect(await names(run.ctx)).toEqual(['review-wait']);
            await both(run, { draft: true });
            expect(await names(run.ctx)).toEqual([]);
          });

          it('clears review-unreported on a late report that names the review', async () => {
            const item = ITEMS.find((entry) => entry.item === 'review-unreported');
            if (item === undefined) throw new Error('no item');
            const run = await raised(item);
            run.facts = { ...run.facts, headSha: B };
            await github(run);
            expect(await names(run.ctx)).toEqual([item.item]);
            await expect(
              run.ctx.report(REV, { turn: run.id, ...said('request_changes') }),
            ).resolves.toMatchObject({ late: true, closed: false });
            await run.ctx.tick();
            expect(await names(run.ctx)).toEqual([]);
          });

          it('raises review-missing only on a complete poll after the report', async () => {
            const run = await running();
            await github(run);
            await run.ctx.report(REV, { turn: run.id, ...said('request_changes') });
            await run.ctx.tick();
            await run.ctx.spur();
            expect(await names(run.ctx)).toEqual([]);
            await github(run);
            expect(
              (await open(run.ctx)).map((row) => [row.item_key.split(':').slice(2), row.text]),
            ).toEqual([
              [
                [A, 'review-9'],
                `o/r#12: ${run.id} reported review review-9 on aaaaaaa, which GitHub does not show on the PR`,
              ],
            ]);
          });

          it('keeps a reported review found by its id after base merges move it to new heads', async () => {
            const run = await running();
            const { ctx } = run;
            const approval = (id: string, commitSha: string) => ({
              ...review(ctx, id),
              state: 'approved' as const,
              commitSha,
            });
            // The round approves on A; a base merge makes B the head and GitHub shows it on B.
            const r1 = approval('PRR_R1', A);
            await github(run, { reviewRequests: [], ownReviews: [r1] });
            ctx.wait(MIN);
            await github(run, {
              reviewRequests: [],
              headSha: B,
              ownReviews: [{ ...r1, commitSha: B }],
            });
            const { id: taskId } = await reviewTask(ctx);
            expect(await reviewTurns(ctx, taskId)).toHaveLength(1);
            // A second approval on B, reported with its node id.
            ctx.wait(MIN);
            const r2 = approval('PRR_R2', B);
            await expect(
              ctx.report(REV, { turn: run.id, ...said('approve', B), reviewId: 'PRR_R2' }),
            ).resolves.toMatchObject({ late: false });
            // Another base merge: GitHub shows both on C.
            ctx.wait(MIN);
            const onC = [r1, r2].map((entry) => ({ ...entry, commitSha: C }));
            await github(run, { reviewRequests: [], headSha: C, ownReviews: onC });
            await ctx.tick();
            const got = await ctx.keyed(PR).get();
            expect(got.missingRounds).toEqual([]);
            expect(got.rounds?.[0]?.report).toMatchObject({
              boardOnly: false,
              postedAt: r2.submittedAt,
            });
            expect(await names(ctx)).not.toContain('review-missing');
            expect((await reviewTask(ctx)).column).toBe('approved');
            expect(await reviewTurns(ctx, taskId)).toHaveLength(1);
            expect(await openReviewTurn(ctx, taskId)).toBeNull();
            const [row] = (await ctx.statusRows(true)).filter((task) => task.key === PR);
            expect(row?.review?.verdict?.boardOnly).toBe(false);
          });
        });

        describe('feed lines', () => {
          const sent = (ctx: Board) =>
            ctx.store.db
              .selectFrom('outbox')
              .select(['payload', 'dedupe_key'])
              .where('kind', '=', 'feed.line')
              .orderBy('id')
              .execute();
          /** The texts of the flow's event lines, each a payload the sender accepts. */
          const lines = async (ctx: Board) => {
            const events = (await sent(ctx)).filter((row) =>
              row.dedupe_key.startsWith('feed.line:reviews:'),
            );
            return events.map((row) => {
              const payload: unknown = JSON.parse(row.payload);
              const body = outboxBodySchema.parse({ kind: 'feed.line', payload });
              if (body.kind !== 'feed.line') throw new Error('not a feed line');
              const { key, title, text, url } = body.payload;
              expect({ key, title, url }).toEqual({
                key: 'o/r#12',
                title: `o/r#12 ${text}`,
                url: 'https://github.com/o/r/pull/12',
              });
              return text;
            });
          };
          const approved = withReview({});

          it('writes one line per report, late or accepted, and per new commit after approval', async () => {
            const { ctx, id } = await taken();
            const old = { turn: id, ...said('request_changes', B) };
            const input = { turn: id, ...said('approve'), note: 'two nits' };
            const expected = [
              'Review (1) on bbbbbbb: request_changes (P1 1). Late report.',
              'Review (1) on aaaaaaa: approve (P3 2).',
            ];
            for (const key of ['late-1', 'late-1', 'late-2']) await ctx.report(REV, old, key);
            for (const key of ['ok-1', 'ok-1', 'ok-2']) await ctx.report(REV, input, key);
            expect((await stored(ctx)).map((row) => row.late)).toEqual([1, 0]);
            expect(await lines(ctx)).toEqual(expected);
            await ctx.reviewPr(approved);
            expect(await lines(ctx)).toEqual(expected);
            for (let read = 0; read < 2; read++) {
              await ctx.reviewPr({ ...approved, headSha: C, updatedAt: LATEST });
              await ctx.tick();
            }
            expect((await reviewTask(ctx)).column).toBe('agent-review');
            expect(await lines(ctx)).toEqual([...expected, 'new commit ccccccc after approval']);
          });

          it.each<[string, Partial<PrFacts>[], string]>([
            ['merged', [approved, { ...approved, state: 'merged' }], 'ended: merged'],
            ['merged before review', [merged], 'merged before review'],
            ['closed', [{ ...due, state: 'closed' }], 'ended: closed'],
            ['withdrawn', [withdrawn], 'ended: request withdrawn'],
          ])('writes one line for a task that ended: %s', async (_case, reads, line) => {
            const ctx = await started(ON);
            await ctx.reviewPr(due);
            for (const facts of [...reads, ...reads.slice(-1)]) {
              await ctx.reviewPr({ ...facts, updatedAt: ctx.at() });
              await ctx.tick();
            }
            expect((await reviewTask(ctx)).column).toBe('done');
            expect(await lines(ctx)).toEqual([line]);
          });

          it('writes the verdict and the end of a skipped round', async () => {
            const { ctx, id } = await taken();
            await ctx.report(REV, { turn: id, ...said('skipped') });
            expect(await lines(ctx)).toEqual([
              'Review (1) on aaaaaaa: skipped.',
              'ended: skipped: trivial change',
            ]);
          });

          it('names the round of the reported turn, a late report on an earlier round too', async () => {
            const { ctx, task, id: first } = await taken({ ...ON, secondRepo: true });
            const changes = { ...said('request_changes'), p1: 0, p2: 2 };
            await ctx.report(REV, { turn: first, ...changes, p3: 3 });
            // A round of another task opens between the two: only this task's rounds count.
            await ctx.reviewPr(due, 'o/b');
            const other = (await prTasks(ctx)).find((row) => row.id !== task.id);
            expect(await reviewTurns(ctx, other?.id ?? 0)).toHaveLength(1);
            const { turn: second } = await ctx.keyed('o/r#12').round();
            await ctx.ack(REV, second);
            await ctx.report(REV, { turn: first, ...changes, p3: 4 });
            await ctx.report(REV, { turn: second, ...said('approve'), p3: 0 });
            const [t1, t2] = (await reviewTurns(ctx, task.id)).map((turn) => turn.id);
            expect((await stored(ctx)).map((row) => [row.turn_id, row.late])).toEqual([
              [t1, 0],
              [t1, 1],
              [t2, 0],
            ]);
            expect(await lines(ctx)).toEqual([
              'Review (1) on aaaaaaa: request_changes (P2 2, P3 3).',
              'Review (1) on aaaaaaa: request_changes (P2 2, P3 4). Late report.',
              'Review (2) on aaaaaaa: approve.',
            ]);
            const { rounds } = await ctx.keyed('o/r#12').get();
            expect(rounds?.map((round) => [round.turn, round.number])).toEqual([
              [first, 1],
              [second, 2],
            ]);
          });

          const askedAgain: Partial<PrFacts> = {
            ...approved,
            ...asked,
            requestEvents: [requested(T0), requested(LATEST)],
            updatedAt: LATEST,
          };
          it.each<[string, Options, (ctx: Board) => Promise<unknown>, string]>([
            [
              'a new request on the approved head',
              ON,
              (ctx) => ctx.reviewPr(askedAgain),
              're_request',
            ],
            [
              'a new head and a new request in one read',
              ON,
              (ctx) => ctx.reviewPr({ ...askedAgain, headSha: B }),
              're_request',
            ],
            [
              'a new head with roundOnNewHeadAfterApprove false, then a new request on it',
              { ...ON, reviewsRoundOnNewHead: false },
              async (ctx) => {
                await ctx.reviewPr({ ...approved, headSha: B, updatedAt: LATER });
                expect((await reviewTask(ctx)).column).toBe('approved');
                await ctx.reviewPr({ ...askedAgain, headSha: B });
              },
              're_request',
            ],
            [
              'a round the operator asked for',
              ON,
              (ctx) => ctx.keyed('o/r#12').round(),
              'operator',
            ],
            [
              'a new head with roundOnNewHeadAfterApprove false, then a round asked for',
              { ...ON, reviewsRoundOnNewHead: false },
              async (ctx) => {
                await ctx.reviewPr({ ...approved, headSha: B, updatedAt: LATEST });
                expect((await reviewTask(ctx)).column).toBe('approved');
                await ctx.keyed('o/r#12').round();
              },
              'operator',
            ],
          ])('writes no new-commit line for %s', async (_case, options, act, startedBy) => {
            const ctx = await started(options);
            await ctx.reviewPr(due);
            await ctx.reviewPr(approved);
            await act(ctx);
            expect((await reviewTask(ctx)).column).toBe('agent-review');
            expect((await ctx.turns()).at(-1)?.started_by).toBe(startedBy);
            expect(await lines(ctx)).toEqual([]);
          });

          const kindOf = (text: string): FeedLine =>
            text.startsWith('Review (')
              ? 'reviewReport'
              : text.startsWith('new commit ')
                ? 'reviewNewCommit'
                : 'reviewEnded';
          /** What a run leaves besides its lines: the column, the stored reports and the moves. */
          const trail = async (ctx: Board) => ({
            column: (await reviewTask(ctx)).column,
            reports: (await stored(ctx)).map((row) => [row.verdict, row.reported_sha, row.late]),
            moves: await ctx.moves(),
          });
          const ended = (reads: Partial<PrFacts>[]) => async (options: Options) => {
            const ctx = await started(options);
            await ctx.reviewPr(due);
            for (const facts of reads) {
              await ctx.reviewPr({ ...facts, updatedAt: ctx.at() });
              await ctx.tick();
            }
            return ctx;
          };
          describe.each<[string, (options: Options) => Promise<Board>]>([
            [
              'reports and a new commit after approval',
              async (options) => {
                const { ctx, id } = await taken(options);
                await ctx.report(REV, { turn: id, ...said('request_changes', B) });
                await ctx.report(REV, { turn: id, ...said('approve') });
                await ctx.reviewPr(approved);
                for (let read = 0; read < 2; read++) {
                  await ctx.reviewPr({ ...approved, headSha: C, updatedAt: LATEST });
                  await ctx.tick();
                }
                return ctx;
              },
            ],
            ['a merge', ended([approved, { ...approved, state: 'merged' }])],
            ['a merge before review', ended([merged])],
            ['a close', ended([{ ...due, state: 'closed' }])],
            ['a withdrawn request', ended([withdrawn])],
            [
              'a skipped round',
              async (options) => {
                const { ctx, id } = await taken(options);
                await ctx.report(REV, { turn: id, ...said('skipped') });
                return ctx;
              },
            ],
          ])('slack.feedLines on %s', (_case, run) => {
            it.each(['reviewReport', 'reviewEnded', 'reviewNewCommit'] as const)(
              'with %s false drops only that line and changes nothing else',
              async (off) => {
                const on = await run(ON);
                const all = await lines(on);
                const ctx = await run({ ...ON, feedLines: { [off]: false } });
                expect(await lines(ctx)).toEqual(all.filter((text) => kindOf(text) !== off));
                expect(await trail(ctx)).toEqual(await trail(on));
              },
            );

            it('with the reviews space configured stores every line of the flow there', async () => {
              const spaces = (ctx: Board) =>
                ctx.store.db
                  .selectFrom('outbox')
                  .select('space')
                  .where('dedupe_key', 'like', 'feed.line:reviews:%')
                  .orderBy('id')
                  .execute();
              const on = await run(ON);
              const ctx = await run({ ...ON, reviewsSpace: true });
              const all = await lines(on);
              expect(all.length).toBeGreaterThan(0);
              expect(await lines(ctx)).toEqual(all);
              expect(await spaces(on)).toEqual(all.map(() => ({ space: null })));
              expect(await spaces(ctx)).toEqual(all.map(() => ({ space: 'reviews' })));
            });

            it('with every line set true writes what the default writes', async () => {
              const on = await run(ON);
              const ctx = await run({
                ...ON,
                feedLines: { reviewReport: true, reviewEnded: true, reviewNewCommit: true },
              });
              expect(await sent(ctx)).toEqual(await sent(on));
            });
          });

          it('writes none in shadow, a late report on an earlier turn included', async () => {
            const { ctx, id } = await taken();
            ctx.restart({ ...ON, reviewsMode: 'shadow' });
            await ctx.tick();
            await ctx.report(REV, { turn: id, ...said('approve') });
            expect((await stored(ctx)).map((row) => row.late)).toEqual([1]);
            await ctx.reviewPr({ ...approved, updatedAt: LATER });
            await ctx.reviewPr({ ...approved, headSha: B, updatedAt: LATEST });
            await ctx.reviewPr({ ...approved, headSha: B, state: 'merged', updatedAt: LATEST });
            expect((await reviewTask(ctx)).shadow_column).toBe('done');
            expect(await sent(ctx)).toEqual([]);
            const items = await ctx.store.db
              .selectFrom('operator_item')
              .select('item_key')
              .execute();
            expect(items.filter((item) => item.item_key.startsWith('review-'))).toEqual([]);
          });
        });

        describe('full life', () => {
          const PR = 'o/r#12';
          type Posted = NonNullable<PrFacts['ownReviews']>[number];
          const history = async (ctx: Board, kinds: readonly EventKind[]) =>
            (await ctx.keyed(PR).history()).events
              .filter((event) => kinds.includes(event.kind))
              .map((event) => event.summary);
          const posted = (
            ctx: Board,
            id: string,
            state: Posted['state'],
            commitSha = A,
          ): Posted => ({
            id,
            state,
            commitSha,
            submittedAt: ctx.at(),
          });
          /** The facts with our reviews; the newest also as the latest review of our account. */
          const shown = (ctx: Board, own: Posted[], patch: Partial<PrFacts> = {}) => {
            const newest = own.at(-1);
            return {
              reviewRequests: [],
              requestEvents: [requested(T0)],
              ownReviews: own,
              reviews:
                newest === undefined
                  ? []
                  : [
                      {
                        reviewer: 'Agent-Bot',
                        state: newest.state,
                        commitSha: newest.commitSha,
                        submittedAt: newest.submittedAt,
                      },
                    ],
              updatedAt: ctx.at(),
              ...patch,
            } satisfies Partial<PrFacts>;
          };
          const opened = async (ctx: Board) =>
            `T${String((await openReviewTurn(ctx, (await reviewTask(ctx)).id))?.id)}`;
          const line = (turn: string, sha: string, why: string) =>
            `Turn ${turn} opened in agent-review for orchestrator:agent-review: ${why} on ${sha}`;

          it('lists a review from the request over three rounds to the merge', async () => {
            const { ctx, id: first } = await taken();
            const own = [posted(ctx, 'review-1', 'changes_requested')];
            await ctx.report(REV, {
              turn: first,
              ...said('request_changes'),
              reviewId: 'review-1',
            });
            await ctx.reviewPr(shown(ctx, own));
            ctx.wait(60_000);
            const requestEvents = [requested(T0), requested(ctx.at())];
            await ctx.reviewPr(shown(ctx, own, { ...asked, requestEvents }));
            const second = await opened(ctx);
            await ctx.ack(REV, second);
            own.push(posted(ctx, 'review-2', 'approved'));
            await ctx.report(REV, { turn: second, ...said('approve'), reviewId: 'review-2' });
            await ctx.reviewPr(shown(ctx, own, { requestEvents }));
            await ctx.reviewPr(shown(ctx, own, { requestEvents, headSha: B }));
            const third = await opened(ctx);
            await ctx.ack(REV, third);
            own.push(posted(ctx, 'review-3', 'approved', B));
            await ctx.report(REV, { turn: third, ...said('approve', B), reviewId: 'review-3' });
            await ctx.reviewPr(shown(ctx, own, { requestEvents, headSha: B }));
            await ctx.reviewPr(shown(ctx, own, { requestEvents, headSha: B, state: 'merged' }));

            expect(
              await history(ctx, [
                'task_added',
                'turn_opened',
                'review_reported',
                'head_moved',
                'task_moved',
              ]),
            ).toEqual([
              'Added in agent-review: PR o/r#12 found for review, requested from agent-bot',
              `${line(first, 'aaaaaaa', 'review due')} (request)`,
              `Review report ${first} on aaaaaaa: request_changes, P1 1, P2 0, P3 0, accepted`,
              'Moved agent-review → author: verdict',
              'Moved author → agent-review: review_due',
              `${line(second, 'aaaaaaa', 'review due')} (re_request)`,
              `Review report ${second} on aaaaaaa: approve, P1 0, P2 0, P3 2, accepted`,
              'Moved agent-review → approved: verdict',
              'New head bbbbbbb on o/r#12',
              'Moved approved → agent-review: review_due',
              `${line(third, 'bbbbbbb', 'review due')} (new_commit)`,
              `Review report ${third} on bbbbbbb: approve, P1 0, P2 0, P3 2, accepted`,
              'Moved agent-review → approved: verdict',
              'Moved approved → done: merged',
            ]);
            // Every review was reported, so none is the operator's own.
            expect(await history(ctx, ['review_submitted'])).toEqual([
              'Review by Agent-Bot on o/r#12: changes_requested',
              'Review by Agent-Bot on o/r#12: approved',
              'Review by Agent-Bot on o/r#12: approved',
            ]);
          });

          it("tells the operator's actions and own review from the agent's review read while cancelling", async () => {
            const { ctx, id } = await taken();
            await ctx.keyed(PR).take('I know this module.');
            // The agent posted it before the stop reached it; its late report comes after the read.
            const own = [posted(ctx, 'review-9', 'changes_requested')];
            await ctx.reviewPr(shown(ctx, own));
            await ctx.report(REV, { turn: id, ...said('request_changes') });
            await ctx.cancelled(REV, id);
            ctx.wait(60_000);
            own.push(posted(ctx, 'review-10', 'approved'));
            await ctx.reviewPr(shown(ctx, own));
            const { turn } = await ctx.keyed(PR).round();
            await ctx.reviewPr(shown(ctx, own, { state: 'closed' }));
            expect(
              await history(ctx, [
                'review_submitted',
                'review_taken_over',
                'review_reported',
                'review_cancel_confirmed',
                'review_round_requested',
                'turn_opened',
              ]),
            ).toEqual([
              `${line(id, 'aaaaaaa', 'review due')} (request)`,
              `Review taken over by the operator, ${id} cancelled: I know this module.`,
              'Review by Agent-Bot on o/r#12: changes_requested',
              `Review report ${id} on aaaaaaa: request_changes, P1 1, P2 0, P3 0, late`,
              `Reviewer of cancelled turn ${id} confirmed stopped`,
              "Review by Agent-Bot on o/r#12: approved, the operator's own review",
              'Review round asked for by the operator',
              `${line(turn, 'aaaaaaa', 'new round asked by the operator')} (operator)`,
            ]);
            expect((await history(ctx, ['task_moved'])).at(-1)).toBe(
              'Moved agent-review → done: closed',
            );
          });
        });
      });

      it('a hand archive stays archived on reopen', async () => {
        const ctx = await started({ reviewsMode: 'shadow' });
        for (const patch of firstRound) await ctx.reviewPr(patch);
        await ctx.keyed('o/r#12').archive();
        const events = (await ctx.events()).length;
        await ctx.reviewPr({ ...firstRound[1], state: 'closed', updatedAt: LATER });
        await ctx.reviewPr({ ...firstRound[1], state: 'open', updatedAt: LATEST });
        expect(await reviewTask(ctx)).toMatchObject({
          membership: 'archived',
          archive_reason: 'manual',
        });
        expect((await ctx.events()).slice(events).map((event) => event.kind)).not.toContain(
          'task_added',
        );
        expect((await ctx.keyed('o/r#12').why()).waitsFor).toEqual({
          kind: 'archived',
          actor: null,
          text: 'nothing: the operator archived the task; a reopen of o/r#12 does not bring it back',
        });
      });

      // A read after `flows.reviews` is removed carries no mark; the store carries the old one
      // forward on the same source, whether a poll lists the PR or `task --refresh` reads it.
      it.each([
        ['a close read by a poll', 'active', { state: 'closed' }],
        ['a merge read by a refresh', 'active', { state: 'merged', mergedAt: LATEST }],
        ['a reopen read by a poll', 'archived', { state: 'open' }],
      ] as const)(
        'with the flow removed, %s leaves the %s task as it is',
        async (_case, membership, patch) => {
          const ctx = await started({ reviewsMode: 'shadow' });
          await ctx.reviewPr();
          if (membership === 'archived') {
            await ctx.reviewPr({ state: 'closed', updatedAt: LATER });
            await slot(ctx, { state: 'closed', updatedAt: LATER });
          }
          const before = await reviewTask(ctx);
          expect(before.membership).toBe(membership);
          const events = (await journal(ctx, before.id)).length;
          ctx.restart({});
          await ctx.reviewPr({ ...patch, foundBy: undefined, updatedAt: LATEST });
          const { membership: kept, archive_reason, column, shadow_column } = before;
          expect(await reviewTask(ctx)).toMatchObject({
            membership: kept,
            archive_reason,
            column,
            shadow_column,
          });
          expect(
            (await journal(ctx, before.id))
              .slice(events)
              .filter((event) => event.kind === 'task_archived' || event.kind === 'task_added'),
          ).toEqual([]);
        },
      );

      it('skips a key held by another task', async () => {
        const ctx = await started({ reviewsMode: 'shadow' });
        await seedTask(ctx, 'o/r#12', 'todo');
        const before = await ctx.events();
        await ctx.reviewPr();
        expect(await prTasks(ctx)).toEqual([]);
        const after = await ctx.events();
        expect(after.slice(before.length).map((event) => event.kind)).not.toContain('task_added');
        expect(
          await ctx.store.db.selectFrom('task').select('key').where('key', '=', 'o/r#12').execute(),
        ).toHaveLength(1);
      });

      it.each([
        ['held by a reviews task', 'o/r#12'],
        ['of a reviewed repo no tracker covers', 'o/b#12'],
      ])('task.add refuses a key %s', async (_case, key) => {
        const ctx = await started({ reviewsMode: 'shadow', secondRepo: true });
        await ctx.reviewPr();
        const before = await ctx.snapshot();
        await expect(ctx.keyed(key).add()).rejects.toMatchObject({ code: 'not_found' });
        expect(await ctx.snapshot()).toEqual(before);
      });

      it('task.add refuses a reviews key held by another project', async () => {
        const ctx = await started({ mode: 'on', sharedRepo: true, sharedReviews: true });
        await ctx.reviewPr({ number: 12 }, 'o/r', 'web');
        await expect(ctx.keyed('o/r#12').add()).rejects.toMatchObject({ code: 'not_found' });
        expect(
          await ctx.store.db
            .selectFrom('task')
            .select(['project', 'tracker_kind', 'manual_include'])
            .where('key', '=', 'o/r#12')
            .execute(),
        ).toEqual([{ project: 'web', tracker_kind: 'pr', manual_include: 0 }]);
        expect(
          await ctx.store.db
            .selectFrom('event')
            .select('id')
            .where('kind', '=', 'task_added')
            .where('actor', '=', 'operator')
            .execute(),
        ).toEqual([]);
      });

      it('journals how the PR was found', async () => {
        const ctx = await started({ reviewsMode: 'shadow' });
        await ctx.reviewPr({
          reviewRequests: [
            { kind: 'user', id: 'someone', asCodeOwner: false },
            { kind: 'user', id: 'Agent-Bot', asCodeOwner: false },
          ],
        });
        const task = await reviewTask(ctx);
        const [added] = (await journal(ctx, task.id)).filter((e) => e.kind === 'task_added');
        expect(added?.actor).toBe('system');
        expect(JSON.parse(added?.payload ?? '{}')).toEqual({
          column: 'agent-review',
          repo: 'o/r',
          pr: 12,
          foundBy: 'review',
          requestedFrom: { kind: 'user', id: 'Agent-Bot' },
        });
        const { events } = await ctx.keyed('o/r#12').history();
        expect(events.find((event) => event.kind === 'task_added')?.summary).toBe(
          'Added in agent-review: PR o/r#12 found for review, requested from Agent-Bot',
        );
      });

      it('board task and --why work', async () => {
        const ctx = await started({ reviewsMode: 'on', secondRepo: true });
        await ctx.reviewPr();
        await ctx.reviewPr({}, 'o/b');
        for (const [key, stored] of [
          ['o/r#12', 'o/r#12'],
          ['r#12', 'o/r#12'],
          ['b#12', 'o/b#12'],
        ] as const)
          expect((await ctx.keyed(key).get()).task).toEqual({
            key: stored,
            project: 'proj',
            column: 'agent-review',
            membership: 'active',
            flow: 'reviews',
          });
        expect(await ctx.keyed('o/r#12').why()).toMatchObject({
          column: 'agent-review',
          dispatcher: 'on',
          holds: [],
          gates: [],
          waitsFor: { kind: 'merge', actor: 'human', text: 'merge or close of o/r#12 (a human)' },
        });
        expect((await ctx.keyed('r#12').history()).events.length).toBeGreaterThan(0);
        expect((await ctx.statusRows()).map((row) => [row.key, row.column])).toEqual(
          expect.arrayContaining([
            ['o/r#12', 'agent-review'],
            ['o/b#12', 'agent-review'],
          ]),
        );
        await ctx.reviewPr({ state: 'merged', mergedAt: LATER, updatedAt: LATER });
        expect((await ctx.keyed('o/r#12').why()).waitsFor).toEqual({
          kind: 'done',
          actor: null,
          text: 'nothing: o/r#12 ended (merged)',
        });
        expect((await ctx.keyed('o/r#12').get()).task).toMatchObject({
          column: 'done',
          flow: 'reviews',
          doneReason: 'merged',
        });
      });

      it('leaves the dev task alone', async () => {
        const ctx = await inDev({ reviewsMode: 'shadow' });
        const dev = await ctx.task();
        const links = (taskId: number) =>
          ctx.store.db
            .selectFrom('link')
            .select(['number', 'source'])
            .where('task_id', '=', taskId)
            .where('entity', '=', 'pr')
            .orderBy('id')
            .execute();
        const devLinks = await links(dev.id);
        const moves = await ctx.moves();
        // A review PR whose keys name the dev task, then a dev PR whose keys name the reviews task.
        await ctx.reviewPr({ ticketKeys: [KEY] });
        await ctx.pr({ number: 13, ticketKeys: ['o/r#12'], headBranch: 'other-work' });
        await ctx.tick();
        const task = await reviewTask(ctx);
        expect(await links(task.id)).toEqual([{ number: 12, source: 'review' }]);
        expect(await links(dev.id)).toEqual(devLinks);
        expect(await ctx.moves()).toEqual(moves);
        expect((await ctx.task()).column).toBe(dev.column);
      });

      it('a hand-linked teammate PR creates no reviews task', async () => {
        const ctx = await started({ reviewsMode: 'shadow' });
        const facts = prFacts({ number: 12, author: 'teammate', ticketKeys: [] });
        ctx.pollAnswers(ok({ status: 'ok', facts, observedAt: ctx.at() }));
        await ctx.linkPr(12);
        await ctx.reviewPr();
        expect(await prTasks(ctx)).toEqual([]);
        expect(
          await ctx.store.db
            .selectFrom('link')
            .select(['task_id', 'source'])
            .where('number', '=', 12)
            .execute(),
        ).toEqual([{ task_id: (await ctx.task()).id, source: 'manual' }]);
      });

      it('a teammate PR read for a hand link, not requested from us, creates no reviews task', async () => {
        const ctx = await started({ reviewsMode: 'shadow' });
        // The on-demand read of `board link --pr` commits before the link: the adapter marks
        // every PR by another author `review`, requested from us or not.
        const unrequested = {
          reviewRequests: [{ kind: 'user' as const, id: 'someone-else', asCodeOwner: false }],
          reviews: [
            {
              reviewer: 'someone-else',
              state: 'approved' as const,
              commitSha: A,
              submittedAt: LATER,
            },
          ],
          ownReviews: [],
        };
        await ctx.reviewPr(unrequested);
        const facts = prFacts({ number: 12, author: 'teammate', ticketKeys: [] });
        ctx.pollAnswers(ok({ status: 'ok', facts, observedAt: ctx.at() }));
        await ctx.linkPr(12);
        await ctx.reviewPr(unrequested);
        expect(await prTasks(ctx)).toEqual([]);
        expect(
          await ctx.store.db
            .selectFrom('link')
            .select(['task_id', 'source'])
            .where('number', '=', 12)
            .execute(),
        ).toEqual([{ task_id: (await ctx.task()).id, source: 'manual' }]);
        // A review by the reviewer is evidence too, as in discovery.
        const reviewed = await started({ reviewsMode: 'shadow' });
        await reviewed.reviewPr({
          reviewRequests: [],
          ownReviews: [{ id: 'r1', state: 'commented', commitSha: A, submittedAt: LATER }],
        });
        expect(await prTasks(reviewed)).toHaveLength(1);
      });

      describe('one pull request, one task', () => {
        const FRESH = '2026-11-04T07:50:00.000Z';
        /** The operator links PR #12 to the dev task; GitHub answers the read before the link. */
        const linkToDev = (ctx: Board, facts: PrFacts = reviewFacts(), number = 12) => {
          ctx.pollAnswers(ok({ status: 'ok', facts, observedAt: ctx.at() }));
          return ctx.linkPr(number);
        };
        /** The link row a version before the refusal wrote: PR #12 on the dev task too. */
        const doubleLink = async (ctx: Board, key = KEY, number = 12) =>
          ctx.store.db
            .insertInto('link')
            .values({
              task_id: (await ctx.keyedRow(key)).id,
              entity: 'pr',
              repo: 'o/r',
              number,
              // A task has one active open PR link: a further one is a conflict link.
              pr_state: number === 12 ? 'active' : 'conflict',
              session_id: null,
              role: null,
              source: 'manual',
              banned: 0,
              created_at: ctx.at(),
              ticket_key: null,
              pr_open: 1,
            })
            .execute();
        const written = (ctx: Board) =>
          Promise.all(
            (['link', 'event', 'command', 'task', 'turn'] as const).map((table) =>
              ctx.store.db.selectFrom(table).selectAll().execute(),
            ),
          );
        const told = async (ctx: Board) =>
          (await ctx.events('review_requested')).map((event) => event.payload);
        const LINE = { repo: 'o/r', pr: 12, reviewer: 'agent-bot' };
        /** The task row but the time any changed PR fact moves on every task linking the PR. */
        const settled = (row: Awaited<ReturnType<typeof reviewTask>>) => ({
          ...row,
          last_change_at: null,
        });

        it.each(MODES)('refuses to link the PR of a live reviews task (%s)', async (mode) => {
          const ctx = await started({ reviewsMode: mode, reviewsOrchestrator: 'rev' });
          // Live outside Review too: our changes requested put the task in `author`.
          for (const facts of firstRound) {
            await ctx.reviewPr(facts);
            const before = await written(ctx);
            await expect(linkToDev(ctx)).rejects.toMatchObject({
              code: 'link_conflict',
              hint: expect.stringMatching(
                /^(?!.*review\.take).*tracked as a review request by task o\/r#12\..*that task ends.*board task archive o\/r#12\./,
              ) as unknown,
            });
            expect(await written(ctx)).toEqual(before);
          }
        });

        it.each(
          MODES.flatMap((mode) => endings.map(([name, , patch]) => [mode, name, patch] as const)),
        )('links the PR of an ended reviews task (%s, %s)', async (mode, _name, patch) => {
          const ctx = await started({ reviewsMode: mode, reviewsOrchestrator: 'rev' });
          await ctx.reviewPr(firstRound[0]);
          await ctx.reviewPr(patch);
          const review = await reviewTask(ctx);
          expect(worked(review)).toBe('done');
          await expect(linkToDev(ctx)).resolves.toEqual({ task: KEY, target: 'o/r#12' });
          expect(await reviewTask(ctx)).toEqual(review);
        });

        it.each(['board', 'operator'] as const)(
          'links the PR of a reviews task the %s archived',
          async (by) => {
            const ctx = await started(ON);
            await ctx.reviewPr(firstRound[0]);
            if (by === 'operator') await ctx.keyed('o/r#12').archive();
            else {
              await ctx.reviewPr(withdrawn);
              await slot(ctx, withdrawn);
            }
            expect(await reviewTask(ctx)).toMatchObject({ membership: 'archived' });
            await expect(linkToDev(ctx)).resolves.toEqual({ task: KEY, target: 'o/r#12' });
          },
        );

        it('tells the dev task of a review request once and changes nothing else', async () => {
          const ctx = await started(ON);
          await linkToDev(ctx);
          const unasked = { ...withdrawn, requestEvents: [], updatedAt: T0 };
          await ctx.reviewPr(unasked);
          await ctx.reviewPr(unasked);
          expect(await told(ctx)).toEqual([]);
          const dev = await ctx.task();
          const rows = async () => [
            await ctx.store.db.selectFrom('link').selectAll().execute(),
            await taskRows(ctx, dev.id),
          ];
          const before = await rows();
          await ctx.reviewPr(firstRound[0]);
          expect(await told(ctx)).toEqual([LINE]);
          await ctx.reviewPr(firstRound[0]);
          await ctx.reviewPr(withdrawn);
          await ctx.reviewPr(requestedAfterWithdrawal);
          await ctx.tick();
          expect(await prTasks(ctx)).toEqual([]);
          expect(await told(ctx)).toEqual([LINE]);
          expect(settled(await ctx.task())).toEqual(settled(dev));
          expect(await rows()).toEqual(before);
          expect((await ctx.history()).events.map((event) => event.summary)).toContain(
            'Review requested from agent-bot on PR o/r#12: the pull request stays on this task',
          );
        });

        // How a reviews task ended, and what would bring it back.
        const returns: [string, Partial<PrFacts>, Partial<PrFacts>][] = [
          [
            'a reopen',
            { ...firstRound[0], state: 'closed', updatedAt: LATER },
            { ...firstRound[0], updatedAt: LATEST },
          ],
          ['a new request', withdrawn, requestedAfterWithdrawal],
        ];
        it.each(
          MODES.flatMap((mode) =>
            returns.flatMap(([name, end, back]) =>
              [false, true].map((archived) => [mode, name, archived, end, back] as const),
            ),
          ),
        )(
          'keeps the ended reviews task ended while a dev task holds the PR (%s, %s, archived %s)',
          async (mode, _name, archived, end, back) => {
            const ctx = await started({ reviewsMode: mode, reviewsOrchestrator: 'rev' });
            await ctx.reviewPr(firstRound[0]);
            await ctx.reviewPr(end);
            if (archived) await slot(ctx, end);
            await linkToDev(ctx);
            const review = await reviewTask(ctx);
            expect(review.membership).toBe(archived ? 'archived' : 'active');
            const columnEvents = async () =>
              (await journal(ctx, review.id)).filter(({ kind }) => /^(task|turn)_/.test(kind));
            const events = await columnEvents();
            await ctx.reviewPr(back);
            await ctx.reviewPr(back);
            await ctx.tick();
            expect(settled(await reviewTask(ctx))).toEqual(settled(review));
            expect(await columnEvents()).toEqual(events);
            expect(await told(ctx)).toEqual([LINE]);
            // No tail: neither a reopen nor a request brings it back now.
            expect((await ctx.keyed('o/r#12').why()).waitsFor?.text).toMatch(
              /^nothing: o\/r#12 ended \((closed|request_withdrawn)\)$/,
            );
            // Once the dev task lets the PR go, the rules place it again.
            await ctx.unlinkPr(12);
            await ctx.reviewPr({ ...back, title: 'Renamed', updatedAt: LATEST });
            expect(await reviewTask(ctx)).toMatchObject({ membership: 'active' });
            expect(worked(await reviewTask(ctx))).toBe('agent-review');
          },
        );

        // How the dev task lets PR #12 go. A board archive takes no task with an open PR on its
        // own, so it is called as the archive slot calls it.
        const releases: [string, (ctx: Board) => Promise<unknown>][] = [
          ['an unlink', (ctx) => ctx.unlinkPr(12)],
          ['an archive by hand', (ctx) => ctx.archive()],
          [
            'a board archive',
            async (ctx) => {
              const task = await ctx.task();
              await scanTransaction(
                ctx.store,
                ctx.config(),
                (trx) => archiveTask(trx, { task, reason: 'done', actor: 'system', at: ctx.at() }),
                { now: () => Date.parse(ctx.at()) },
              );
            },
          ],
        ];
        /** The reviews task in Done, its PR on the dev task, and a request that came since. */
        async function heldWithRequest(mode: 'on' | 'shadow', archived = false) {
          const ctx = await started({ reviewsMode: mode, reviewsOrchestrator: 'rev' });
          await ctx.reviewPr(firstRound[0]);
          await ctx.reviewPr(withdrawn);
          if (archived) await slot(ctx, withdrawn);
          await linkToDev(ctx);
          await ctx.reviewPr(requestedAfterWithdrawal);
          await ctx.tick();
          const review = await reviewTask(ctx);
          expect(worked(review)).toBe('done');
          return { ctx, review };
        }
        const openReviewTurns = async (ctx: Board, taskId: number) =>
          (await reviewTurns(ctx, taskId)).filter((turn) => turn.closed_at === null);

        it.each([false, true])(
          'holds an ended task of the operator too, then places it in Yours with no turn (archived %s)',
          async (archived) => {
            const ctx = await started(ON);
            await ctx.reviewPr(firstRound[0]);
            await ctx.store.db
              .updateTable('task')
              .set({ review_owner: 'operator' })
              .where('tracker_kind', '=', 'pr')
              .execute();
            await ctx.reviewPr(withdrawn);
            if (archived) await slot(ctx, withdrawn);
            await linkToDev(ctx);
            await ctx.reviewPr(requestedAfterWithdrawal);
            await ctx.tick();
            const review = await reviewTask(ctx);
            expect(review).toMatchObject({
              column: 'done',
              membership: archived ? 'archived' : 'active',
            });
            await ctx.unlinkPr(12);
            await ctx.tick();
            if (archived) await ctx.reviewPr({ ...requestedAfterWithdrawal, updatedAt: LATEST });
            expect(await reviewTask(ctx)).toMatchObject({ membership: 'active', column: 'yours' });
            expect(await openReviewTurns(ctx, review.id)).toEqual([]);
          },
        );

        it.each(
          MODES.flatMap((mode) =>
            releases.map(([name, release]) => [mode, name, release] as const),
          ),
        )(
          'places the held reviews task once the last dev task lets the PR go (%s, %s)',
          async (mode, _name, release) => {
            const { ctx, review } = await heldWithRequest(mode);
            const turns = (await reviewTurns(ctx, review.id)).length;
            // A second dev task still holds the PR: the release of the first changes nothing.
            await seedTask(ctx, 'o/r#10', 'todo');
            await doubleLink(ctx, 'o/r#10');
            await release(ctx);
            await ctx.tick();
            expect(await reviewTask(ctx)).toEqual(review);
            await ctx.keyed('o/r#10').archive();
            await ctx.tick();
            const placed = await reviewTask(ctx);
            expect(placed).toMatchObject(
              mode === 'on' ? { column: 'agent-review' } : { shadow_column: 'agent-review' },
            );
            expect((await movesOf(ctx, review.id, mode)).at(-1)).toEqual({
              from: 'done',
              to: 'agent-review',
              reason: 'review_due',
            });
            const opened = mode === 'on' ? 1 : 0;
            expect(await reviewTurns(ctx, review.id)).toHaveLength(turns + opened);
            expect(await openReviewTurns(ctx, review.id)).toHaveLength(opened);
            // Later passes, an event of the released task included, change nothing more.
            const before = await journal(ctx, review.id);
            await ctx.tick();
            await ctx.ticket('closed');
            await ctx.tick();
            expect(await journal(ctx, review.id)).toEqual(before);
            expect(await reviewTurns(ctx, review.id)).toHaveLength(turns + opened);
          },
        );

        it.each(
          MODES.flatMap((mode) =>
            releases.map(([name, release]) => [mode, name, release] as const),
          ),
        )(
          'places the held reviews task in the pass after one release (%s, %s)',
          async (mode, _name, release) => {
            const { ctx, review } = await heldWithRequest(mode);
            await release(ctx);
            await ctx.tick();
            expect(worked(await reviewTask(ctx))).toBe('agent-review');
            expect(await openReviewTurns(ctx, review.id)).toHaveLength(mode === 'on' ? 1 : 0);
          },
        );

        it.each(MODES)(
          'brings a board-archived reviews task back on the next unchanged read after the release (%s)',
          async (mode) => {
            const { ctx, review } = await heldWithRequest(mode, true);
            expect(review.membership).toBe('archived');
            await ctx.unlinkPr(12);
            await ctx.tick();
            expect(settled(await reviewTask(ctx))).toEqual(settled(review));
            expect((await ctx.context()).observe.prs).toContainEqual({
              kind: 'pr',
              repo: 'o/r',
              number: 12,
            });
            await ctx.reviewPr(requestedAfterWithdrawal);
            const back = await reviewTask(ctx);
            expect(back).toMatchObject({ membership: 'active' });
            expect(worked(back)).toBe('agent-review');
            expect(await openReviewTurns(ctx, review.id)).toHaveLength(mode === 'on' ? 1 : 0);
          },
        );

        it.each([false, true])(
          'keeps a skipped reviews task ended on a new head while a dev task holds the PR (archived %s)',
          async (archived) => {
            const ctx = await started(ON);
            await ctx.reviewPr(firstRound[0]);
            const [turn] = await reviewTurns(ctx, (await reviewTask(ctx)).id);
            const id = `T${String(turn?.id)}`;
            await ctx.ack(REV, id);
            // Taken by its orchestrator, the round still keeps the PR on the reviews task.
            await expect(linkToDev(ctx)).rejects.toMatchObject({ code: 'link_conflict' });
            await ctx.report(REV, { turn: id, sha: A, verdict: 'skipped', p1: 0, p2: 0, p3: 0 });
            if (archived) await slot(ctx, { ...firstRound[0] });
            await linkToDev(ctx);
            const review = await reviewTask(ctx);
            expect(review).toMatchObject({ membership: archived ? 'archived' : 'active' });
            const pushed = { ...firstRound[0], headSha: B, updatedAt: LATER };
            await ctx.reviewPr(pushed);
            await ctx.tick();
            expect(settled(await reviewTask(ctx))).toEqual(settled(review));
            expect(await openReviewTurns(ctx, review.id)).toEqual([]);
            expect((await ctx.keyed('o/r#12').why()).waitsFor?.text).toBe(
              'nothing: o/r#12 ended (skipped: trivial change)',
            );
            await ctx.unlinkPr(12);
            await ctx.tick();
            await ctx.reviewPr(pushed);
            expect(await reviewTask(ctx)).toMatchObject({
              membership: 'active',
              column: 'agent-review',
            });
            expect(await openReviewTurns(ctx, review.id)).toEqual([
              expect.objectContaining({ head_sha: B, started_by: 'new_commit' }),
            ]);
          },
        );

        // What the link guard refuses, and what it lets through beside a live reviews task.
        const readEnded = (state: 'merged' | 'closed') => (ctx: Board) =>
          ctx.reviewPr({ ...merged, state }, 'o/r', 'proj', true);
        const tracked = /^o\/r#12 is tracked .* by task o\/r#12\. .*board task archive o\/r#12\./;
        /** The dev task's own PR #7, merged with its ticket done when `done`. */
        const devPr =
          (done = false) =>
          async (ctx: Board) => {
            await ctx.pr();
            if (!done) return;
            await ctx.pr({ state: 'merged', mergedAt: ctx.at() });
            await ctx.ticket('closed');
          };
        // A refused row gives its hint.
        const guard: [string, (ctx: Board) => Promise<unknown>, number, RegExp | 'allowed'][] = [
          ['its own open PR', () => Promise.resolve(), 12, tracked],
          ['its own open PR, the dev task has an open PR', devPr(), 12, tracked],
          [
            'its own open PR, the dev task has a merged PR and a done ticket',
            devPr(true),
            12,
            tracked,
          ],
          [
            'another PR, the dev task has an open PR',
            devPr(),
            13,
            /^o\/r#7 is already the open PR/,
          ],
          [
            'another PR, the dev task has a merged PR and a done ticket',
            devPr(true),
            13,
            /^o\/r#7 is merged;/,
          ],
          [
            'a link the restored dev task already has',
            async (ctx) => {
              await ctx.reviewPr(withdrawn);
              await linkToDev(ctx);
              await ctx.archive();
              await ctx.reviewPr(requestedAfterWithdrawal);
              await ctx.add();
            },
            12,
            'allowed',
          ],
          ['a secondary link of it', (ctx) => doubleLink(ctx, 'o/r#12', 13), 13, 'allowed'],
          ['its PR read merged while GitHub is blind', readEnded('merged'), 12, 'allowed'],
          ['its PR read closed while GitHub is blind', readEnded('closed'), 12, 'allowed'],
        ];
        it.each(guard)(
          'guards a link beside a live reviews task: %s',
          async (_name, arrange, number, verdict) => {
            const ctx = await started(ON);
            await ctx.reviewPr(firstRound[0]);
            await arrange(ctx);
            const review = await reviewTask(ctx);
            expect(review).toMatchObject({ column: 'agent-review', membership: 'active' });
            const link = linkToDev(ctx, reviewFacts({ number }), number);
            if (verdict !== 'allowed')
              await expect(link).rejects.toMatchObject({
                code: 'link_conflict',
                hint: expect.stringMatching(verdict) as unknown,
              });
            else
              await expect(link).resolves.toEqual({ task: KEY, target: `o/r#${String(number)}` });
            expect(await reviewTask(ctx)).toEqual(review);
          },
        );

        it('links the PR of a reviews task left outside Done once the flow is removed', async () => {
          const ctx = await started(ON);
          await ctx.reviewPr(firstRound[0]);
          ctx.restart({});
          const review = await reviewTask(ctx);
          expect(review).toMatchObject({ column: 'agent-review', membership: 'active' });
          await expect(linkToDev(ctx)).resolves.toEqual({ task: KEY, target: 'o/r#12' });
          expect(await reviewTask(ctx)).toEqual(review);
          // Its own PR still cannot be unlinked; archiving it works without the flow.
          await ctx.keyed('o/r#12').archive();
          expect(await reviewTask(ctx)).toMatchObject({ membership: 'archived' });
        });

        it.each(['live', 'done'] as const)(
          'refuses to unlink the PR of a reviews task (%s)',
          async (state) => {
            const ctx = await started(ON);
            await ctx.reviewPr(firstRound[0]);
            if (state === 'done') await ctx.reviewPr(withdrawn);
            const before = await written(ctx);
            for (const key of ['o/r#12', 'r#12'])
              await expect(ctx.keyed(key).unlinkPr()).rejects.toMatchObject({
                code: 'link_conflict',
                hint: expect.stringContaining('board task archive o/r#12') as unknown,
              });
            expect(await written(ctx)).toEqual(before);
            // Another PR of the task stays removable.
            await expect(ctx.keyed('o/r#12').unlinkPr(13)).resolves.toEqual({
              task: 'o/r#12',
              target: 'o/r#13',
            });
          },
        );

        it('keeps both tasks of an existing double, and --why on each names the other', async () => {
          const ctx = await started(ON);
          await ctx.reviewPr(firstRound[0]);
          expect(await ctx.why()).not.toHaveProperty('alsoOn');
          expect(await ctx.keyed('o/r#12').why()).not.toHaveProperty('alsoOn');
          await doubleLink(ctx);
          await ctx.reviewPr(firstRound[0]);
          await ctx.tick();
          expect(await reviewTask(ctx)).toMatchObject({
            column: 'agent-review',
            membership: 'active',
          });
          expect(await ctx.task()).toMatchObject({ membership: 'active' });
          expect((await ctx.why()).alsoOn).toEqual([
            { task: 'o/r#12', text: 'PR o/r#12 is also on the reviews task o/r#12' },
          ]);
          expect((await ctx.keyed('o/r#12').why()).alsoOn).toEqual([
            { task: KEY, text: `PR o/r#12 is also on the dev task ${KEY}` },
          ]);
          // The live reviews task keeps following its rules; the dev task gets no line.
          await ctx.reviewPr(firstRound[1]);
          expect(await reviewTask(ctx)).toMatchObject({ column: 'author' });
          await ctx.reviewPr(requestedAgain);
          expect(await reviewTask(ctx)).toMatchObject({ column: 'agent-review' });
          expect(await told(ctx)).toEqual([]);
          const links = await ctx.store.db
            .selectFrom('link')
            .select('banned')
            .where('number', '=', 12)
            .execute();
          expect(links).toEqual([{ banned: 0 }, { banned: 0 }]);
        });

        it("leaves the operator's own PR alone, with a request to us on it", async () => {
          const ctx = await started(ON);
          const own = { ...firstRound[0], foundBy: 'author', author: 'agent-bot' } as const;
          await ctx.reviewPr(own);
          await expect(linkToDev(ctx, reviewFacts(own))).resolves.toEqual({
            task: KEY,
            target: 'o/r#12',
          });
          await ctx.reviewPr({ ...own, updatedAt: FRESH });
          expect(await prTasks(ctx)).toEqual([]);
          expect(await told(ctx)).toEqual([]);
          await expect(ctx.unlinkPr(12)).resolves.toEqual({ task: KEY, target: 'o/r#12' });
        });
      });
    });
  });
});

describe('task.move', () => {
  const cycleItems = (ctx: Board) =>
    ctx.store.db
      .selectFrom('operator_item')
      .select(['item_key', 'cleared_at'])
      .where('kind', '=', 'cycle_limit')
      .execute();
  const mode = (ctx: Board) =>
    ctx.store.db
      .selectFrom('meta')
      .select('value')
      .where('key', '=', 'dispatcher_mode:proj')
      .executeTakeFirst();
  /** The kinds journaled from `task_corrected` on. */
  const fromCorrection = async (ctx: Board) => {
    const events = await ctx.events();
    return events.slice(events.findIndex((event) => event.kind === 'task_corrected'));
  };
  /** In shadow mode, the task in To Do with its shadow column in Review after a shadow submit. */
  async function shadowInReview(): Promise<Board> {
    const ctx = await started({ mode: 'shadow' });
    await ctx.pr();
    await ctx.submit(WORKER, KEY, A);
    expect(await ctx.task()).toMatchObject({ column: 'todo', shadow_column: 'review' });
    return ctx;
  }

  it('explains from the shadow column a pending switch to on will copy, and writes nothing', async () => {
    const ctx = await shadowInReview();
    ctx.restart({ mode: 'on' });
    const before = await ctx.snapshot();

    const why = await ctx.why();

    expect(why).toMatchObject({ column: 'review', dispatcher: 'on' });
    expect(await ctx.snapshot()).toEqual(before);
    expect(await mode(ctx)).toEqual({ value: '"shadow"' });
  });

  it("settles a correction past a broken Dev back in Dev and counts it toward Review's limit", async () => {
    const ctx = await inDev({ cycleLimit: 1 });
    await ctx.pr({
      feedback: [
        { kind: 'comment', id: 'c-1', author: { login: EXTERNAL, type: 'user' }, postedAt: at(5) },
      ],
      feedbackComplete: true,
    });

    const result = await ctx.move('review');

    expect(result.column).toBe('dev');
    expect(result.settled).toEqual([
      expect.objectContaining({
        kind: 'task_moved',
        from: 'review',
        to: 'dev',
        reason: 'gate_broken',
        gate: expect.arrayContaining(['external_comments']) as unknown,
      }),
    ]);
    const [corrected, bounced] = await fromCorrection(ctx);
    expect(corrected).toEqual({
      kind: 'task_corrected',
      payload: {
        from: 'dev',
        to: 'review',
        reason: 'The board put it in the wrong column.',
        shadow: false,
      },
    });
    expect(bounced).toMatchObject({
      kind: 'task_moved',
      payload: { from: 'review', to: 'dev', reason: 'gate_broken' },
    });
    expect(await cycleItems(ctx)).toEqual([{ item_key: 'cycle-limit:1:review', cleared_at: null }]);
    expect(await ctx.openTurn()).toBeNull();
    expect((await ctx.task()).left_moves).toBe(1);
  });

  it('carries the feedback an untaken Dev turn handed over into the turn after a correction to Dev', async () => {
    const handed = { repo: 'o/r', number: 7, kind: 'comment', id: 'c-1', postedAt: at(1) };
    const ctx = await started({}, 'none');
    await ctx.pr({
      feedback: [
        { kind: 'comment', id: 'c-1', author: { login: EXTERNAL, type: 'user' }, postedAt: at(1) },
      ],
    });
    const untaken = await ctx.openTurn();
    expect(untaken).toEqual(turnOf('dev', 'operator', 'dev: external_comments, no_submit_on_head'));
    expect(JSON.parse(untaken?.handed ?? '[]')).toEqual([handed]);

    const result = await ctx.move('dev');

    expect(result.column).toBe('dev');
    expect((await ctx.turns())[0]).toMatchObject({ id: 1, closed_reason: 'corrected' });
    const turn = await ctx.openTurn();
    expect(turn).toMatchObject({ id: 'T2', column: 'dev' });
    expect(JSON.parse(turn?.handed ?? '[]')).toEqual([handed]);
  });

  describe('feedback of the untaken turns a correction closes', () => {
    const handed = { repo: 'o/r', number: 7, kind: 'comment', id: 'c-1', postedAt: at(1) };
    /** No live worker: the operator's untaken Dev turn T1 hands over comment c-1. */
    async function untakenWithComment(): Promise<Board> {
      const ctx = await started({}, 'none');
      await ctx.pr({
        feedback: [
          {
            kind: 'comment',
            id: 'c-1',
            author: { login: EXTERNAL, type: 'user' },
            postedAt: at(1),
          },
        ],
      });
      expect(JSON.parse((await ctx.openTurn())?.handed ?? '[]')).toEqual([handed]);
      return ctx;
    }

    it('hands it over in the Dev turn opened once GitHub sees again', async () => {
      const ctx = await untakenWithComment();
      await ctx.blind(GITHUB, true);

      await ctx.move('dev');
      expect((await ctx.turns())[0]).toMatchObject({ id: 1, closed_reason: 'corrected' });
      expect(await ctx.openTurn()).toBeNull();
      // The poll cursor still counts the closed turn: the snapshot keeps c-1 either way.
      expect((await ctx.context()).feedbackCursors).toEqual([
        { ref: { kind: 'pr', repo: 'o/r', number: 7 }, id: 'c-1', postedAt: at(1) },
      ]);

      await ctx.blind(GITHUB, false);
      const turn = await ctx.openTurn();
      expect(turn).toMatchObject({ id: 'T2', column: 'dev' });
      expect(JSON.parse(turn?.handed ?? '[]')).toEqual([handed]);
    });

    it('hands it over in the Dev turn after a correction to Review bounces left', async () => {
      const ctx = await untakenWithComment();

      const result = await ctx.move('review');

      expect(result).toMatchObject({ column: 'dev', settled: [{ from: 'review', to: 'dev' }] });
      const turn = await ctx.openTurn();
      expect(turn).toMatchObject({ id: 'T2', column: 'dev' });
      expect(JSON.parse(turn?.handed ?? '[]')).toEqual([handed]);
    });

    it('hands it over in the worker turn deferred while Spur is blind, past a reroute', async () => {
      const ctx = await untakenWithComment();
      await ctx.spur('live');
      expect((await ctx.turns())[0]).toMatchObject({ id: 1, closed_reason: 'rerouted' });
      expect(await ctx.openTurn()).toMatchObject({ id: 'T2', role: 'worker' });
      await ctx.blind('spur', true);

      await ctx.move('dev');
      expect((await ctx.turns())[1]).toMatchObject({ id: 2, closed_reason: 'corrected' });
      expect(await ctx.openTurn()).toBeNull();

      await ctx.blind('spur', false);
      const turn = await ctx.openTurn();
      expect(turn).toMatchObject({ id: 'T3', column: 'dev', role: 'worker' });
      expect(JSON.parse(turn?.handed ?? '[]')).toEqual([handed]);
    });

    it('hands it over from the closed turn after a poll dropped it from the snapshot', async () => {
      const ctx = await untakenWithComment();
      // A poll past more than 100 newer comments stops at the turn's c-1 and keeps only the
      // newest 100: c-1 is gone from the snapshot, and the poll cursor never pages back to it.
      await ctx.pr({ feedback: [] });
      expect(await ctx.openTurn()).toMatchObject({ id: 'T1' });

      await ctx.move('dev');

      expect((await ctx.turns())[0]).toMatchObject({ id: 1, closed_reason: 'corrected' });
      const turn = await ctx.openTurn();
      expect(turn).toEqual(turnOf('dev', 'operator', 'dev: external_comments, no_submit_on_head'));
      expect(JSON.parse(turn?.handed ?? '[]')).toEqual([handed]);
    });

    it('drops it from a closed untaken turn once a later taken turn handed it over', async () => {
      const ctx = await untakenWithComment();
      await ctx.spur('live');
      await ctx.ack(WORKER, 'T2');
      await ctx.pr({ feedback: [] });

      await ctx.move('dev');

      expect((await ctx.turns()).map((turn) => turn.closed_reason)).toEqual([
        'rerouted',
        'corrected',
        null,
      ]);
      const turn = await ctx.openTurn();
      expect(turn).toEqual(turnOf('dev', 'worker', 'dev: no_submit_on_head'));
      expect(JSON.parse(turn?.handed ?? '[]')).toEqual([]);
    });

    it('counts it handled when the closed turn was taken', async () => {
      const ctx = await untakenWithComment();
      await ctx.spur('live');
      await ctx.ack(WORKER, 'T2');

      await ctx.move('dev');

      expect((await ctx.turns())[1]).toMatchObject({ id: 2, closed_reason: 'corrected' });
      const turn = await ctx.openTurn();
      expect(turn).toEqual(turnOf('dev', 'worker', 'dev: no_submit_on_head'));
      expect(JSON.parse(turn?.handed ?? '[]')).toEqual([]);
    });
  });

  it('settles a correction out of an unlinked Done to Review back in Dev with no_pr, uncounted', async () => {
    const ctx = await inDev({ cycleLimit: 1 });
    await ctx.pr({ state: 'merged' });
    await ctx.ticket('closed');
    expect((await ctx.task()).column).toBe('done');
    await ctx.unlinkPr();
    expect((await ctx.task()).column).toBe('done');

    const result = await ctx.move('review');

    expect(result).toMatchObject({ from: 'done', to: 'review', column: 'dev' });
    expect(
      result.settled.map(({ from, to, reason, gate }) => ({ from, to, reason, gate })),
    ).toEqual([{ from: 'review', to: 'dev', reason: 'gate_broken', gate: ['no_pr'] }]);
    expect(await cycleItems(ctx)).toEqual([]);
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: no_pr'));
  });

  it('settles a shadow correction with task_shadow_moved and no count', async () => {
    const ctx = await started({ mode: 'shadow', cycleLimit: 1 });

    const result = await ctx.move('review');

    expect(result).toMatchObject({ to: 'review', column: 'dev', task: { column: 'todo' } });
    expect(await ctx.task()).toMatchObject({ column: 'todo', shadow_column: 'dev' });
    expect((await fromCorrection(ctx)).slice(0, 2)).toEqual([
      {
        kind: 'task_corrected',
        payload: {
          from: 'dev',
          to: 'review',
          reason: 'The board put it in the wrong column.',
          shadow: true,
        },
      },
      {
        kind: 'task_shadow_moved',
        payload: { from: 'review', to: 'dev', reason: 'gate_broken', gate: ['no_pr'] },
      },
    ]);
    expect(await cycleItems(ctx)).toEqual([]);
  });

  it('refuses a correction for a task whose project left the config, and writes nothing', async () => {
    const ctx = await inReview();
    ctx.restart({ projectRemoved: true });
    const before = await ctx.snapshot();

    await expect(ctx.move('dev')).rejects.toMatchObject({ code: 'move_not_allowed' });

    expect(await ctx.snapshot()).toEqual(before);
  });

  it('explains a task whose project left the config with no dispatcher, holds or gates', async () => {
    const ctx = await inReview();
    ctx.restart({ projectRemoved: true });

    expect(await ctx.why()).toMatchObject({
      waitsFor: {
        kind: 'config',
        text: 'the project in config.yaml (operator)',
        actor: 'operator',
      },
      column: 'review',
      dispatcher: null,
      holds: [],
      gates: [],
      checksWaivedBy: null,
    });
  });

  it('keeps a correction made before the first pass after a switch to on', async () => {
    const ctx = await shadowInReview();
    ctx.restart({ mode: 'on' });

    await ctx.move('dev');

    expect(await ctx.task()).toMatchObject({ column: 'dev', shadow_column: null });
    const events = (await ctx.events()).filter((event) =>
      ['task_moved', 'dispatcher_mode_changed', 'task_corrected'].includes(event.kind),
    );
    expect(events).toEqual([
      { kind: 'task_moved', payload: { from: 'todo', to: 'review', reason: 'mode_changed' } },
      { kind: 'dispatcher_mode_changed', payload: { from: 'shadow', to: 'on', flow: 'dev' } },
      {
        kind: 'task_corrected',
        payload: {
          from: 'review',
          to: 'dev',
          reason: 'The board put it in the wrong column.',
          shadow: false,
        },
      },
    ]);
  });

  it('keeps a correction made before the first pass after a switch to shadow', async () => {
    const ctx = await inReview();
    ctx.restart({ mode: 'shadow' });

    await ctx.move('dev');

    expect(await ctx.task()).toMatchObject({ column: 'review', shadow_column: 'dev' });
    const kinds = (await ctx.events()).map((event) => event.kind);
    expect(kinds.indexOf('task_corrected')).toBeGreaterThan(
      kinds.indexOf('dispatcher_mode_changed'),
    );
    expect((await ctx.events('task_corrected')).map((event) => event.payload)).toEqual([
      { from: 'review', to: 'dev', reason: 'The board put it in the wrong column.', shadow: true },
    ]);
  });
});

describe('design flows 2.5 and 2.10', () => {
  const review = (reviewer: string, state: 'approved' | 'changes_requested', minute: number) => ({
    reviews: [{ reviewer, state, commitSha: A, submittedAt: at(minute) }],
    feedback: [
      {
        kind: 'review' as const,
        id: `r-${reviewer}`,
        author: { login: reviewer, type: 'user' as const },
        postedAt: at(minute),
      },
    ],
  });

  it.each([false, true])(
    'checksGate external-review, qa %s: an approved task with a cancel in grace never moves right',
    async (qa) => {
      const ctx = await pastProductReview({
        externalReview: true,
        qa,
        checksGate: 'external-review',
      });
      await ctx.pr({
        ...review(EXTERNAL, 'approved', 30),
        requiredChecks: [{ name: 'ci', state: 'cancelled', completedAt: at(40) }],
      });
      expect((await ctx.task()).column).toBe('external-review');
      await ctx.github();
      expect((await ctx.task()).column).toBe('external-review');
      await ctx.github();
      expect((await ctx.task()).column).toBe('dev');
      expect(
        (await ctx.moves()).filter((move) => move.to === 'qa' || move.to === 'ready-to-merge'),
      ).toEqual([]);
    },
  );

  it('External Review holds with no turn until an external approval', async () => {
    const ctx = await pastProductReview({ externalReview: true });
    expect((await ctx.task()).column).toBe('external-review');
    expect(await ctx.openTurn()).toBeNull();
    await ctx.tick();
    expect(await ctx.openTurn()).toBeNull();

    await ctx.pr(review(EXTERNAL, 'approved', 30));
    expect((await ctx.task()).column).toBe('ready-to-merge');
  });

  it('an external changes-requested review returns the task to Dev and the Dev turn hands it over', async () => {
    const ctx = await pastProductReview({ externalReview: true });
    const links = {
      url: 'https://github.com/o/r/pull/7#pullrequestreview-30',
      comments: [
        { id: 'rc-1', url: 'https://github.com/o/r/pull/7#discussion_r1', threadId: 'PRRT_1' },
      ],
    };
    const changes = review(EXTERNAL, 'changes_requested', 30);
    await ctx.pr({
      ...changes,
      feedback: changes.feedback.map((entry) => ({ ...entry, ...links })),
    });
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.moves()).at(-1)).toMatchObject({ gate: ['external_comments'] });
    const turn = await ctx.openTurn();
    expect(turn).toEqual(turnOf('dev', 'worker', 'dev: external_comments, no_submit_on_head'));
    expect(JSON.parse(turn?.handed ?? '[]')).toEqual([
      { repo: 'o/r', number: 7, kind: 'review', id: `r-${EXTERNAL}`, postedAt: at(30), ...links },
    ]);
    expect((await ctx.get()).turn?.handed).toEqual(JSON.parse(turn?.handed ?? '[]'));
  });

  it.each([
    {
      name: 'a bot approval',
      states: [['review-app', 'approved']],
      column: 'external-review',
      turn: null,
    },
    {
      name: 'a bot changes-requested review',
      states: [['review-app', 'changes_requested']],
      column: 'external-review',
      turn: null,
    },
    {
      name: 'a human approval beside a bot changes-requested review',
      states: [
        [EXTERNAL, 'approved'],
        ['review-app', 'changes_requested'],
      ],
      column: 'ready-to-merge',
      turn: turnOf('ready-to-merge', 'operator', 'ready-to-merge: not_merged'),
    },
  ] as const)(
    'bots in External Review: after $name the task is in $column',
    async ({ states, column, turn }) => {
      const ctx = await pastProductReview({ externalReview: true });
      await ctx.pr({
        reviews: states.map(([reviewer, state], index) => ({
          reviewer,
          state,
          commitSha: A,
          submittedAt: at(30 + index),
        })),
        feedback: states.map(([reviewer, state], index) => ({
          kind: 'review' as const,
          id: `r-${reviewer}`,
          author: {
            login: reviewer,
            type: reviewer === 'review-app' ? ('bot' as const) : ('user' as const),
          },
          postedAt: at(30 + index),
          state,
        })),
      });
      await ctx.tick();
      expect((await ctx.task()).column).toBe(column);
      expect(await ctx.openTurn()).toEqual(turn);
    },
  );

  it('a second approval by the same reviewer in Ready to Merge returns nothing', async () => {
    const ctx = await pastProductReview();
    expect((await ctx.task()).column).toBe('ready-to-merge');
    const before = await ctx.task();
    const moves = await ctx.moves();
    const approval = (id: string, minute: number) => ({
      kind: 'review' as const,
      id,
      author: { login: EXTERNAL, type: 'user' as const },
      postedAt: at(minute),
      state: 'approved' as const,
    });
    await ctx.pr({
      reviews: [{ reviewer: EXTERNAL, state: 'approved', commitSha: A, submittedAt: at(31) }],
      feedback: [approval('r-1', 30), approval('r-2', 31)],
    });

    expect(await ctx.task()).toMatchObject({
      column: 'ready-to-merge',
      column_epoch: before.column_epoch,
      left_moves: before.left_moves,
    });
    expect(await ctx.moves()).toEqual(moves);
    expect(
      await ctx.store.db
        .selectFrom('submission')
        .select('column')
        .where('voided_at', 'is not', null)
        .execute(),
    ).toEqual([]);
    expect(
      await ctx.store.db
        .selectFrom('operator_item')
        .select('item_key')
        .where('kind', '=', 'cycle_limit')
        .execute(),
    ).toEqual([]);
  });

  it('a conflict in External Review returns it at once', async () => {
    const ctx = await pastProductReview({ externalReview: true });
    await ctx.pr({ mergeable: 'conflicting' });
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toEqual(
      turnOf('dev', 'worker', 'dev: conflict, no_submit_on_head'),
    );
  });

  it('a PR set back to draft during Review waits for the acked conductor turn', async () => {
    const ctx = await inReview();
    await ctx.ack(REV, 'T2');
    await ctx.pr({ draft: true });
    expect((await ctx.task()).column).toBe('review');
    await ctx.submit(REV, 'T2', A);
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.moves()).at(-1)).toMatchObject({ gate: ['pr_draft'] });
  });

  it('a force-push in Review closes the taken conductor turn and goes to Dev at once', async () => {
    const ctx = await inReview();
    await ctx.ack(REV, 'T2');
    await ctx.pr({ headSha: B });
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.turns())[1]).toMatchObject({
      id: 2,
      column: 'review',
      closed_reason: 'moved',
    });
    expect((await ctx.moves()).at(-1)).toMatchObject({
      from: 'review',
      to: 'dev',
      reason: 'gate_broken',
      gate: ['no_submit_on_head'],
    });
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: no_submit_on_head'));
  });

  it('red CI on a new head in Product Review closes the taken turn and goes to Dev', async () => {
    const ctx = await inReview();
    await ctx.ack(REV, 'T2');
    await ctx.submit(REV, 'T2', A);
    await ctx.ack(COORD, 'T3');
    await ctx.pr({
      headSha: B,
      requiredChecks: [{ name: 'ci', state: 'failure', completedAt: null }],
    });
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.turns())[2]).toMatchObject({
      id: 3,
      column: 'product-review',
      closed_reason: 'moved',
    });
    expect((await ctx.moves()).at(-1)).toMatchObject({
      from: 'product-review',
      to: 'dev',
      reason: 'gate_broken',
      gate: ['checks_red', 'no_submit_on_head'],
    });
    expect(await ctx.openTurn()).toEqual(
      turnOf('dev', 'worker', 'dev: checks_red, no_submit_on_head'),
    );
  });

  it('a head back to an earlier commit needs fresh Review and Product Review marks', async () => {
    const ctx = await inReview();
    await ctx.ack(REV, 'T2');
    await ctx.submit(REV, 'T2', A);
    await ctx.ack(COORD, 'T3');
    await ctx.submit(COORD, 'T3', A);
    expect((await ctx.task()).column).toBe('ready-to-merge');
    await ctx.pr({ headSha: B });
    expect((await ctx.task()).column).toBe('dev');
    await ctx.pr({ headSha: A });
    const dev = await ctx.openTurn();
    expect(dev).toEqual(turnOf('dev', 'worker', 'dev: no_submit_on_head'));
    await ctx.ack(WORKER, dev?.id ?? '');

    await expect(ctx.submit(WORKER, dev?.id ?? '', A)).resolves.toMatchObject({
      task: { column: 'review' },
    });
    expect(await ctx.openTurn()).toEqual(
      expect.objectContaining({
        column: 'review',
        role: 'orchestrator:review',
        reason: 'review: no_review_on_head',
        head_sha: A,
      }),
    );
    expect(
      await ctx.store.db
        .selectFrom('submission')
        .select(['column', 'commit_sha'])
        .where('voided_at', 'is not', null)
        .where('column', 'in', ['review', 'product-review'])
        .orderBy('id')
        .execute(),
    ).toEqual([
      { column: 'review', commit_sha: A },
      { column: 'product-review', commit_sha: A },
    ]);
  });

  it('only a new head of its own PR voids a mark', async () => {
    const ctx = await inReview();
    await ctx.ack(REV, 'T2');
    await ctx.submit(REV, 'T2', A);
    const task = await ctx.task();
    await ctx.store.db
      .insertInto('submission')
      .values({
        task_id: task.id,
        column: 'review',
        epoch: 0,
        commit_sha: A,
        author: REV,
        submitted_at: ctx.at(),
        note: null,
        pr_repo: 'o/r',
        pr_number: 8,
      })
      .execute();
    const voided = () =>
      ctx.store.db
        .selectFrom('submission')
        .select(['column', 'pr_number'])
        .where('voided_at', 'is not', null)
        .orderBy('id')
        .execute();
    await ctx.github();
    expect(await voided()).toEqual([]);

    await ctx.pr({ headSha: B });
    expect(await voided()).toEqual([
      { column: 'dev', pr_number: 7 },
      { column: 'review', pr_number: 7 },
    ]);
  });

  it('a PR closed without merge sends the task to Dev with no turn', async () => {
    const ctx = await inReview();
    await ctx.pr({ state: 'closed' });
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.moves()).at(-1)).toMatchObject({ gate: ['pr_closed'] });
    expect(
      await ctx.store.db
        .selectFrom('turn')
        .select('id')
        .where('closed_at', 'is', null)
        .where('column', '=', 'dev')
        .execute(),
    ).toEqual([]);
  });

  it('an external comment during an open Dev turn is handed over on the after-submit turn', async () => {
    const ctx = await inDev();
    const comment = {
      kind: 'comment' as const,
      id: 'c-1',
      author: { login: EXTERNAL, type: 'user' as const },
      postedAt: at(20),
    };
    await ctx.pr({ feedback: [comment] });
    expect(await ctx.openTurn()).toMatchObject({ id: 'T1', handed: '[]' });
    expect(await ctx.turns()).toHaveLength(1);

    await ctx.submit(WORKER, 'T1', A);
    const turn = await ctx.openTurn();
    expect(turn).toEqual(turnOf('dev', 'worker', 'dev: external_comments'));
    expect(JSON.parse(turn?.handed ?? '[]')).toEqual([
      { repo: 'o/r', number: 7, kind: 'comment', id: 'c-1', postedAt: at(20) },
    ]);
  });

  it('hands over no comment from an incomplete history, then all of them once it is complete', async () => {
    const ctx = await inDev();
    const comment = (id: string, minute: number) => ({
      kind: 'comment' as const,
      id,
      author: { login: EXTERNAL, type: 'user' as const },
      postedAt: at(minute),
    });
    // The comment pages broke off: only the newest comment was read.
    await ctx.pr({ feedback: [comment('c-2', 21)], feedbackComplete: false });
    await ctx.submit(WORKER, 'T1', A);
    const gap = await ctx.openTurn();
    expect(gap).toEqual(
      turnOf('dev', 'worker', 'dev: external_comments, comment_history_incomplete'),
    );
    expect(gap?.handed).toBe('[]');
    expect('feedbackCursors' in (await ctx.context())).toBe(false);

    await ctx.pr({ feedback: [comment('c-1', 20), comment('c-2', 21)], feedbackComplete: true });
    await ctx.ack(WORKER, gap?.id ?? '');
    await ctx.submit(WORKER, gap?.id ?? '', A);
    const turn = await ctx.openTurn();
    expect(turn).toEqual(turnOf('dev', 'worker', 'dev: external_comments'));
    expect(JSON.parse(turn?.handed ?? '[]')).toEqual([
      { repo: 'o/r', number: 7, kind: 'comment', id: 'c-1', postedAt: at(20) },
      { repo: 'o/r', number: 7, kind: 'comment', id: 'c-2', postedAt: at(21) },
    ]);
  });

  it('a turned Dev submit does not handle a comment posted before it', async () => {
    const ctx = await inDev();
    const posted = ctx.at();
    await ctx.pr({
      feedback: [
        {
          kind: 'comment' as const,
          id: 'c-1',
          author: { login: EXTERNAL, type: 'user' as const },
          postedAt: posted,
        },
      ],
    });
    await ctx.submit(WORKER, 'T1', A);
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: external_comments'));
    // The cursor is the handed comment, not a time-only cutoff at the turned submit.
    expect((await ctx.context()).feedbackCursors).toEqual([
      { ref: { kind: 'pr', repo: 'o/r', number: 7 }, id: 'c-1', postedAt: posted },
    ]);
  });

  it('an after-submit turn that hands over an external comment needs its own submit', async () => {
    const ctx = await inDev();
    await ctx.pr({
      feedback: [
        {
          kind: 'comment' as const,
          id: 'c-1',
          author: { login: EXTERNAL, type: 'user' as const },
          postedAt: at(20),
        },
      ],
    });
    await ctx.submit(WORKER, 'T1', A);
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: external_comments'));

    await ctx.tick();
    await ctx.github();
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toMatchObject({ id: 'T2' });

    await ctx.ack(WORKER, 'T2');
    await expect(ctx.submit(WORKER, 'T2', A)).resolves.toMatchObject({
      task: { column: 'review' },
    });
  });

  it('an operator approval review is not an external comment', async () => {
    const ctx = await pastProductReview();
    expect((await ctx.task()).column).toBe('ready-to-merge');
    await ctx.pr(review('operator-human', 'approved', 30));
    expect((await ctx.task()).column).toBe('ready-to-merge');
  });

  /** A thread reply (a `commented` review) and a PR comment by `login`. */
  const posts = (login: string) => ({
    feedback: [
      {
        kind: 'review' as const,
        id: 'r-reply',
        author: { login, type: 'user' as const },
        postedAt: at(20),
        state: 'commented' as const,
      },
      {
        kind: 'comment' as const,
        id: 'c-reply',
        author: { login, type: 'user' as const },
        postedAt: at(21),
      },
    ],
  });

  it.each(
    [
      { author: 'agent-bot', returns: false },
      { author: EXTERNAL, returns: true },
      { author: 'operator-human', returns: true },
    ].flatMap((row) => (['submit', 'return'] as const).map((via) => ({ ...row, via }))),
  )(
    'posts by $author during a taken Review turn return to Dev at $via: $returns',
    async ({ author, returns, via }) => {
      const ctx = await inReview();
      await ctx.ack(REV, 'T2');
      await ctx.pr(posts(author));
      expect((await ctx.task()).column).toBe('review');
      expect((await ctx.turns())[1]).toMatchObject({
        id: 2,
        column: 'review',
        acked_by: REV,
        closed_at: null,
      });

      if (via === 'return') {
        await ctx.ret(REV, 'T2');
        expect((await ctx.task()).column).toBe('dev');
        expect((await ctx.moves()).at(-1)).toMatchObject({ from: 'review', to: 'dev' });
        const turn = await ctx.openTurn();
        expect(turn).toEqual(
          turnOf(
            'dev',
            'worker',
            returns ? 'dev: external_comments, no_submit_on_head' : 'dev: no_submit_on_head',
          ),
        );
        expect(JSON.parse(turn?.handed ?? '[]')).toEqual(
          returns
            ? [
                { repo: 'o/r', number: 7, kind: 'review', id: 'r-reply', postedAt: at(20) },
                { repo: 'o/r', number: 7, kind: 'comment', id: 'c-reply', postedAt: at(21) },
              ]
            : [],
        );
        expect(
          await ctx.store.db
            .selectFrom('block')
            .select(['type', 'reason', 'addressee_role', 'state'])
            .execute(),
        ).toEqual([
          {
            type: 'code',
            reason: 'Handle the empty list.',
            addressee_role: 'worker',
            state: 'open',
          },
        ]);
        return;
      }
      await ctx.submit(REV, 'T2', A);
      if (!returns) {
        expect((await ctx.task()).column).toBe('product-review');
        return;
      }
      expect((await ctx.task()).column).toBe('dev');
      expect((await ctx.moves()).at(-1)).toMatchObject({
        from: 'review',
        to: 'dev',
        reason: 'gate_broken',
        gate: ['external_comments'],
      });
    },
  );

  it("a comment by the agents' account in External Review opens no Dev turn", async () => {
    const ctx = await pastProductReview({ externalReview: true });
    await ctx.pr(posts('agent-bot'));
    await ctx.tick();
    expect((await ctx.task()).column).toBe('external-review');
    expect(await ctx.openTurn()).toBeNull();
  });
});

describe('triggers', () => {
  it('evaluates a task journaled by a command on the next tick', async () => {
    const ctx = board();
    await ctx.ticket();
    await ctx.github();
    await ctx.spur('unlinked');
    expect((await ctx.task()).column).toBe('todo');

    await ctx.linkSession('worker-1');
    expect((await ctx.task()).column).toBe('todo');
    await ctx.tick();
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toEqual(turnOf('dev', 'worker', 'dev: no_pr'));
  });

  it('evaluates no task without a new journal entry', async () => {
    const ctx = await started({}, 'none');
    await ctx.tick();
    await ctx.store.transaction(async (trx) => {
      await trx
        .insertInto('link')
        .values({
          task_id: 1,
          entity: 'session',
          repo: null,
          number: null,
          pr_state: null,
          session_id: 'rev-1',
          role: 'worker',
          source: 'manual',
          created_at: ctx.at(),
          ticket_key: null,
          pr_open: null,
        })
        .execute();
    });
    await ctx.tick();
    await ctx.tick();
    expect((await ctx.task()).column).toBe('todo');
    expect(await ctx.moves()).toEqual([]);

    // The stored facts would move it: a source pass does.
    await ctx.blind(GITHUB, true);
    await ctx.blind(GITHUB, false);
    expect((await ctx.task()).column).toBe('dev');
  });
});

describe('pending submit', () => {
  const TIMEOUT = err({ kind: 'timeout' as const, message: 'GitHub timed out' });
  const BOUND = 180_000;

  it('confirms unseen-head QA and retains it through upstream revalidation', async () => {
    const ctx = await inQa();
    ctx.pollAnswers(TIMEOUT);
    await expect(ctx.submit(COORD, 'T4', B)).resolves.toMatchObject({ status: 'pending' });
    expect(await ctx.openTurn()).toBeNull();
    await ctx.tick();
    expect((await ctx.task()).column).toBe('qa');
    expect((await ctx.why()).holds).toContain('submit_pending');
    await ctx.pr({ headSha: B });
    expect((await ctx.task()).column).toBe('dev');
    for (const actor of [WORKER, REV, COORD]) {
      const turn = await ctx.openTurn();
      await ctx.ack(actor, turn?.id ?? '');
      await ctx.submit(actor, turn?.id ?? '', B);
    }
    expect((await ctx.task()).column).toBe('ready-to-merge');
    expect((await ctx.turns()).filter((turn) => turn.column === 'qa')).toHaveLength(1);
    expect(
      await ctx.store.db
        .selectFrom('submission')
        .select(['pending_until', 'voided_at'])
        .where('column', '=', 'qa')
        .executeTakeFirstOrThrow(),
    ).toEqual({ pending_until: null, voided_at: null });
  });

  /** The submission rows, oldest first. */
  const submissions = (ctx: Board) =>
    ctx.store.db
      .selectFrom('submission')
      .select([
        'column',
        'commit_sha',
        'submitted_at',
        'pending_until',
        'voided_at',
        'pr_repo',
        'pr_number',
      ])
      .orderBy('id')
      .execute();

  /** The worker took the Dev turn of a task with no PR, and submitted A pending. */
  async function pendingNoPr(options: Options = {}, branch: string | null = 'work-9') {
    const ctx = await started(options);
    await ctx.store.db
      .updateTable('session_snapshot')
      .set({ branch })
      .where('id', '=', 'worker-1')
      .execute();
    await ctx.ack(WORKER, 'T1');
    await expect(ctx.submit(WORKER, 'T1', A)).resolves.toMatchObject({ status: 'pending' });
    return { ctx, submittedAt: ctx.at() };
  }

  /** The worker took the Dev turn on PR #7 at A and submitted B, which no poll saw: pending. */
  async function pendingOnPr() {
    const ctx = await inDev();
    ctx.pollAnswers(TIMEOUT);
    await expect(ctx.submit(WORKER, 'T1', B)).resolves.toMatchObject({ status: 'pending' });
    return { ctx, submittedAt: ctx.at() };
  }

  it('confirms a submit when the next poll links the PR at its head', async () => {
    const { ctx, submittedAt } = await pendingNoPr();
    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toBeNull();

    await ctx.pr();

    expect((await ctx.task()).column).toBe('review');
    expect(await ctx.openTurn()).toEqual(
      turnOf('review', 'orchestrator:review', 'review: no_review_on_head'),
    );
    expect(await submissions(ctx)).toEqual([
      {
        column: 'dev',
        commit_sha: A,
        submitted_at: submittedAt,
        pending_until: null,
        voided_at: null,
        pr_repo: 'o/r',
        pr_number: 7,
      },
    ]);
    expect((await ctx.why()).holds).toEqual([]);
  });

  it('confirms on the tick when the linking poll started before the submit', async () => {
    const { ctx, submittedAt } = await pendingNoPr();

    await ctx.pr({}, true, new Date(Date.parse(submittedAt) - 1).toISOString());
    expect((await ctx.task()).column).toBe('dev');
    // A timestamp-only refresh journals no facts, so only the tick decides.
    const factsEvents = await ctx.events('pr_facts_changed');
    await ctx.pr({ updatedAt: ctx.at() });
    expect(await ctx.events('pr_facts_changed')).toEqual(factsEvents);
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.why()).holds).toEqual([]);

    await ctx.tick();

    expect((await ctx.task()).column).toBe('review');
    expect((await submissions(ctx))[0]).toMatchObject({
      submitted_at: submittedAt,
      pending_until: null,
    });
  });

  it('hands the turn back when a poll after the submit sees another head', async () => {
    const { ctx } = await pendingOnPr();
    expect(await submissions(ctx)).toMatchObject([
      { commit_sha: B, pending_until: expect.any(String) as string, voided_at: null },
    ]);

    await ctx.pr({ headSha: C });

    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toEqual(
      turnOf('dev', 'worker', 'dev: no_submit_on_head (submit of bbbbbbb: head moved to ccccccc)'),
    );
    expect((await submissions(ctx))[0]?.voided_at).toBe(ctx.at());
  });

  /** The worker took the Dev turn on PR #7 at A and submitted B while GitHub still showed A. */
  async function pendingOnStaleHead() {
    const ctx = await inDev();
    await expect(ctx.submit(WORKER, 'T1', B)).resolves.toMatchObject({ status: 'pending' });
    expect(
      await ctx.store.db
        .selectFrom('submission')
        .select(['commit_sha', 'stale_head_sha', 'voided_at'])
        .execute(),
    ).toEqual([{ commit_sha: B, stale_head_sha: A, voided_at: null }]);
    return ctx;
  }

  it('confirms a just-pushed head once a poll shows it, after polls that still show the old head', async () => {
    const ctx = await pendingOnStaleHead();

    await ctx.pr();
    await ctx.tick();

    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toBeNull();
    expect((await ctx.why()).holds).toEqual(['submit_pending']);

    await ctx.pr({ headSha: B });

    expect((await ctx.task()).column).toBe('review');
    expect((await submissions(ctx))[0]).toMatchObject({
      commit_sha: B,
      pending_until: null,
      voided_at: null,
    });
  });

  it('hands the turn back with the head_mismatch hint when the head stays old past the bound', async () => {
    const ctx = await pendingOnStaleHead();

    // Each step moves the clock a minute: this poll starts before the bound, the tick at it.
    ctx.wait(BOUND - 120_000);
    await ctx.pr();
    await ctx.tick();
    expect(await ctx.openTurn()).toBeNull();
    expect((await ctx.why()).holds).toEqual(['submit_pending']);

    // A complete poll starts past the bound; it changes no facts, so the tick settles the submit.
    await ctx.pr();
    await ctx.tick();
    const settledAt = ctx.at();

    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toEqual(
      turnOf(
        'dev',
        'worker',
        `dev: no_submit_on_head (submit of bbbbbbb: The head of o/r#7 is ${A}; push the commit, then submit the head.)`,
      ),
    );
    expect((await submissions(ctx))[0]?.voided_at).toBe(settledAt);
  });

  it('hands a just-pushed submit back at once when a poll shows a third head', async () => {
    const ctx = await pendingOnStaleHead();

    await ctx.pr({ headSha: C });

    expect(await ctx.openTurn()).toEqual(
      turnOf('dev', 'worker', 'dev: no_submit_on_head (submit of bbbbbbb: head moved to ccccccc)'),
    );
    expect((await submissions(ctx))[0]?.voided_at).toBe(ctx.at());
  });

  it('hands the turn back when a poll after the submit sees the PR closed', async () => {
    const { ctx } = await pendingOnPr();

    await ctx.pr({ state: 'closed' });

    expect(await ctx.openTurn()).toEqual(
      turnOf('dev', 'worker', 'dev: pr_closed (submit of bbbbbbb: PR o/r#7 closed)'),
    );
    expect((await submissions(ctx))[0]?.voided_at).toBe(ctx.at());
  });

  // Complete polls skip a PR already seen merged or closed (#469), so its snapshot never gets
  // an observation after the submit.
  it('confirms a submit on a PR seen merged before it, which no poll reads again', async () => {
    const ctx = await inDev();
    await ctx.pr({ state: 'merged', headSha: B, mergedAt: ctx.at() });
    await ctx.repo('o/r');
    ctx.pollAnswers(TIMEOUT);
    const turn = await ctx.openTurn();
    await expect(ctx.submit(WORKER, turn?.id ?? '', B)).resolves.toMatchObject({
      status: 'pending',
    });

    // A merged PR's ticket holds the task until it is seen done.
    await ctx.ticket('closed');

    expect((await submissions(ctx))[0]).toMatchObject({
      commit_sha: B,
      pending_until: null,
      voided_at: null,
    });
  });

  /** PR #7 seen closed, then a complete poll that skips it; the worker submits B pending. */
  async function pendingOnClosedPr() {
    const ctx = await inDev();
    await ctx.pr({ state: 'closed' });
    await ctx.repo('o/r');
    ctx.pollAnswers(TIMEOUT);
    const turn = await ctx.openTurn();
    if (turn?.id !== 'T1') await ctx.ack(WORKER, turn?.id ?? '');
    await expect(ctx.submit(WORKER, turn?.id ?? '', B)).resolves.toMatchObject({
      status: 'pending',
    });
    return ctx;
  }

  it('hands the turn back on a PR seen closed before the submit only past the bound', async () => {
    const ctx = await pendingOnClosedPr();
    expect(await ctx.openTurn()).toBeNull();
    expect((await submissions(ctx))[0]).toMatchObject({
      pending_until: expect.any(String) as string,
      voided_at: null,
    });
    ctx.wait(BOUND);
    await ctx.tick();
    expect(await ctx.openTurn()).toBeNull();
    expect((await submissions(ctx))[0]?.voided_at).toBeNull();

    await ctx.repo('o/r');
    await ctx.tick();

    expect((await ctx.openTurn())?.reason).toBe(
      'dev: pr_closed (submit of bbbbbbb: PR o/r#7 closed)',
    );
    expect((await submissions(ctx))[0]?.voided_at).toBe(ctx.at());
  });

  it('confirms a submit on a PR seen closed before it when a poll sees it reopened at the head', async () => {
    const ctx = await pendingOnClosedPr();

    await ctx.pr({ state: 'open', headSha: B });

    expect((await submissions(ctx))[0]).toMatchObject({
      commit_sha: B,
      pending_until: null,
      voided_at: null,
    });
    expect(await ctx.openTurn()).not.toMatchObject({ role: 'worker' });
  });

  it('settles a submit superseded by a merge at another head with no Dev turn', async () => {
    const { ctx } = await pendingOnPr();
    const turns = (await ctx.turns()).length;

    await ctx.pr({ state: 'merged', mergedAt: ctx.at() });

    expect((await ctx.task()).column).toBe('dev');
    expect((await submissions(ctx))[0]).toMatchObject({ commit_sha: B, voided_at: ctx.at() });
    expect(await ctx.turns()).toHaveLength(turns);
    const superseded = (await ctx.history()).events.filter(
      (event) => event.kind === 'task_submitted',
    );
    expect(superseded.at(-1)).toMatchObject({
      summary: 'Submit of bbbbbbb superseded: PR merged at aaaaaaa',
    });

    await ctx.ticket('closed');

    expect((await ctx.task()).column).toBe('done');
    expect((await ctx.turns()).filter((turn) => turn.column === 'dev')).toHaveLength(turns);
    const events = (await ctx.events()).length;
    const after = (await ctx.turns()).length;
    await ctx.tick();
    await ctx.tick();
    expect((await ctx.events()).slice(events)).toEqual([]);
    expect(await ctx.turns()).toHaveLength(after);
    expect(await ctx.events('task_submitted')).toHaveLength(2);
  });

  /** The agent that takes each column's turn in `boardConfig({ qa: true })`. */
  const EXECUTOR: Partial<Record<ColumnId, ActorId>> = {
    review: REV,
    'product-review': COORD,
    qa: COORD,
    'ready-to-merge': COORD,
  };

  // A failed pending submit survives every left move until the Dev turn that hands it back opens;
  // a merge at another head supersedes it with no turn.
  it.each(
    (['review', 'product-review', 'qa', 'ready-to-merge'] as const).flatMap((column) =>
      [false, true].flatMap((blind) =>
        (['closed', 'merged'] as const).map((outcome) => ({ column, blind, outcome })),
      ),
    ),
  )('a $column submit pending when the PR is $outcome (Spur blind: $blind)', async (row) => {
    const ctx = await inDev({ qa: true });
    await ctx.submit(WORKER, 'T1', A);
    for (;;) {
      const turn = await ctx.openTurn();
      const actor = EXECUTOR[turn?.column ?? 'dev'];
      if (turn === null || actor === undefined) throw new Error('no executor turn');
      await ctx.ack(actor, turn.id);
      if (turn.column === row.column) {
        ctx.pollAnswers(TIMEOUT);
        await expect(ctx.submit(actor, turn.id, C)).resolves.toMatchObject({ status: 'pending' });
        break;
      }
      await ctx.submit(actor, turn.id, A);
    }
    const pending = async () =>
      (await submissions(ctx)).find(
        (entry) => entry.column === row.column && entry.commit_sha === C,
      );
    const devTurns = async () => (await ctx.turns()).filter((turn) => turn.column === 'dev');
    const before = (await devTurns()).length;
    if (row.blind) await ctx.blind('spur', true);

    if (row.outcome === 'closed') {
      await ctx.pr({ state: 'closed' });
      expect((await ctx.task()).column).toBe('dev');
      if (row.blind) {
        expect(await ctx.openTurn()).toBeNull();
        expect((await pending())?.voided_at).toBeNull();
        await ctx.blind('spur', false);
        await ctx.spur();
        await ctx.tick();
      }
      expect(await ctx.openTurn()).toEqual(
        turnOf('dev', 'worker', 'dev: pr_closed (submit of ccccccc: PR o/r#7 closed)'),
      );
      expect((await pending())?.voided_at).not.toBeNull();
      expect(await devTurns()).toHaveLength(before + 1);
    } else {
      // The ticket is already done, so the merge takes the task to Done in the same pass.
      await ctx.ticket('closed');
      await ctx.pr({ state: 'merged', mergedAt: ctx.at() });
      expect((await ctx.task()).column).toBe('done');
      expect((await pending())?.voided_at).not.toBeNull();
      expect(
        (await ctx.history()).events.filter((event) => event.kind === 'task_submitted').at(-1),
      ).toMatchObject({ summary: 'Submit of ccccccc superseded: PR merged at aaaaaaa' });
      if (row.blind) {
        await ctx.blind('spur', false);
        await ctx.spur();
        await ctx.tick();
      }
      expect(await devTurns()).toHaveLength(before);
    }

    const events = (await ctx.events()).length;
    const turns = (await ctx.turns()).length;
    await ctx.tick();
    await ctx.spur();
    await ctx.tick();
    expect((await ctx.events()).slice(events)).toEqual([]);
    expect(await ctx.turns()).toHaveLength(turns);
  });

  it('holds a pending submit while the clock alone passes the bound', async () => {
    const { ctx } = await pendingNoPr();
    ctx.wait(BOUND + 1);

    await ctx.tick();

    expect(await ctx.openTurn()).toBeNull();
    expect(await submissions(ctx)).toMatchObject([
      { pending_until: expect.any(String) as string, voided_at: null },
    ]);
    const why = await ctx.why();
    expect(why.holds).toEqual(['submit_pending']);
    expect(why.pendingSubmit?.text).toBe('submit pending confirmation of aaaaaaa');

    // A complete poll that started after the bound and still finds no PR fails it on the tick.
    await ctx.github();
    expect(await ctx.openTurn()).toBeNull();
    await ctx.tick();

    expect(await ctx.openTurn()).toEqual(
      turnOf(
        'dev',
        'worker',
        'dev: no_pr (submit of aaaaaaa: no PR by agent-bot found for work-9)',
      ),
    );
    expect((await submissions(ctx))[0]?.voided_at).toBe(ctx.at());
    expect(await ctx.why()).not.toHaveProperty('pendingSubmit');
  });

  it('names no branch when the author session has none', async () => {
    const { ctx } = await pendingNoPr({}, null);
    ctx.wait(BOUND);
    await ctx.github();
    await ctx.tick();

    expect(await ctx.openTurn()).toEqual(
      turnOf('dev', 'worker', 'dev: no_pr (submit of aaaaaaa: no PR by agent-bot found)'),
    );
  });

  it('decides nothing before the bound', async () => {
    const { ctx, submittedAt } = await pendingNoPr();
    ctx.wait(BOUND - 120_000 - 1);
    await ctx.github();
    await ctx.tick();

    expect(ctx.at()).toBe(new Date(Date.parse(submittedAt) + BOUND - 1).toISOString());
    expect(await ctx.openTurn()).toBeNull();
    expect((await submissions(ctx))[0]?.voided_at).toBeNull();
  });

  it('keeps a submit on a linked PR no poll observed pending past the bound', async () => {
    const { ctx } = await pendingOnPr();
    await ctx.store.db.deleteFrom('pr_snapshot').execute();
    await ctx.store.db
      .insertInto('pr_snapshot')
      .values({
        repo: 'o/r',
        number: 7,
        head_sha: A,
        head_branch: 'o/r#9-work',
        state: 'open',
        draft: 0,
        mergeable: 'mergeable',
        merge_state: 'clean',
        detail: JSON.stringify(prFacts()),
        source: GITHUB,
        observed_at: '2026-11-04T08:00:00.000Z',
      })
      .execute();
    ctx.wait(BOUND);
    await ctx.repo('o/r');
    await ctx.tick();
    await ctx.tick();

    expect(await ctx.openTurn()).toBeNull();
    expect((await submissions(ctx))[0]).toMatchObject({
      voided_at: null,
      pending_until: expect.any(String) as string,
    });
    expect((await ctx.why()).holds).toEqual(['submit_pending']);
  });

  it('expiry while GitHub is blind decides nothing', async () => {
    const { ctx } = await pendingNoPr();
    await ctx.blind(GITHUB, true);
    ctx.wait(BOUND);
    const before = await ctx.snapshot();

    await ctx.tick();

    expect(await ctx.snapshot()).toEqual(before);
    expect(await ctx.openTurn()).toBeNull();
    expect((await ctx.why()).holds).toEqual(['github_blind', 'submit_pending']);

    await ctx.blind(GITHUB, false);
    await ctx.github();
    await ctx.tick();

    expect(await ctx.openTurn()).toEqual(
      turnOf(
        'dev',
        'worker',
        'dev: no_pr (submit of aaaaaaa: no PR by agent-bot found for work-9)',
      ),
    );
  });

  it('failure under a cycle hold waits for the hold', async () => {
    const { ctx } = await pendingNoPr();
    const task = await ctx.task();
    await ctx.store.db
      .insertInto('operator_item')
      .values({
        item_key: `cycle-limit:${String(task.id)}:dev`,
        raise_no: 1,
        kind: 'cycle_limit',
        text: 'Cycle limit',
        url: 'https://example.invalid/item',
        task_id: task.id,
        block_id: null,
        raised_at: ctx.at(),
        cleared_at: null,
        line_outbox_id: null,
        inbound_event_json: null,
      })
      .execute();
    ctx.wait(BOUND);
    await ctx.github();
    await ctx.tick();

    expect(await ctx.openTurn()).toBeNull();
    expect((await submissions(ctx))[0]?.voided_at).toBeNull();

    await ctx.store.db.updateTable('operator_item').set({ cleared_at: ctx.at() }).execute();
    await ctx.tick();

    expect(await ctx.openTurn()).toEqual(
      turnOf(
        'dev',
        'worker',
        'dev: no_pr (submit of aaaaaaa: no PR by agent-bot found for work-9)',
      ),
    );
    expect((await submissions(ctx))[0]?.voided_at).toBe(ctx.at());
  });

  it('a failed Review submit is voided by id', async () => {
    const ctx = await inReview();
    await ctx.ack(REV, 'T2');
    ctx.pollAnswers(TIMEOUT);
    await expect(ctx.submit(REV, 'T2', C)).resolves.toMatchObject({ status: 'pending' });

    await ctx.github();
    await ctx.tick();

    expect(await ctx.openTurn()).toEqual(
      turnOf(
        'review',
        'orchestrator:review',
        'review: no_review_on_head (submit of ccccccc: head moved to aaaaaaa)',
      ),
    );
    const failed = (await submissions(ctx)).find((row) => row.column === 'review');
    // Voided in the pass that opened the turn, though `voids: review` skips the mark column.
    expect(failed?.voided_at).toBe((await ctx.turns()).at(-1)?.created_at);

    const events = (await ctx.events()).length;
    await ctx.tick();
    await ctx.tick();
    expect(await ctx.events()).toHaveLength(events);

    await ctx.pr({ headSha: C });
    await ctx.tick();

    expect((await submissions(ctx)).find((row) => row.column === 'review')).toEqual(failed);
    expect(
      (await ctx.moves()).filter((move) => move.from === 'review' && move.reason === 'gate_passed'),
    ).toEqual([]);
  });

  it('a Review submit failed by a closed PR moves to Dev with the reason on the worker turn', async () => {
    const ctx = await inReview();
    await ctx.ack(REV, 'T2');
    ctx.pollAnswers(TIMEOUT);
    await expect(ctx.submit(REV, 'T2', C)).resolves.toMatchObject({ status: 'pending' });

    await ctx.pr({ state: 'closed' });

    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toEqual(
      turnOf('dev', 'worker', 'dev: pr_closed (submit of ccccccc: PR o/r#7 closed)'),
    );
    expect((await submissions(ctx)).find((row) => row.column === 'review')?.voided_at).toBe(
      ctx.at(),
    );

    const turns = (await ctx.turns()).length;
    const events = (await ctx.events()).length;
    await ctx.tick();
    await ctx.github();
    await ctx.tick();
    expect(await ctx.turns()).toHaveLength(turns);
    expect(await ctx.events()).toHaveLength(events);
  });

  it('a Review submit failed by a moved head that breaks the Dev gate names it on the worker turn', async () => {
    const ctx = await inReview();
    await ctx.ack(REV, 'T2');
    ctx.pollAnswers(TIMEOUT);
    await expect(ctx.submit(REV, 'T2', C)).resolves.toMatchObject({ status: 'pending' });

    await ctx.pr({ headSha: B, mergeable: 'conflicting' });

    expect((await ctx.task()).column).toBe('dev');
    expect(await ctx.openTurn()).toEqual(
      turnOf(
        'dev',
        'worker',
        'dev: conflict, no_submit_on_head (submit of ccccccc: head moved to bbbbbbb)',
      ),
    );
    expect((await submissions(ctx)).find((row) => row.column === 'review')?.voided_at).toBe(
      ctx.at(),
    );
  });
});

describe('edited feedback', () => {
  const URL_1 = 'https://github.com/o/r/pull/7#issuecomment-1';
  const comment = (editedAt?: string) => ({
    kind: 'comment' as const,
    id: 'c-1',
    author: { login: EXTERNAL, type: 'user' as const },
    postedAt: at(1),
    url: URL_1,
    ...(editedAt === undefined ? {} : { editedAt }),
  });
  const handed = (editedAt?: string) => ({
    repo: 'o/r',
    number: 7,
    kind: 'comment',
    id: 'c-1',
    postedAt: at(1),
    url: URL_1,
    ...(editedAt === undefined ? {} : { editedAt }),
  });
  /** What each turn that handed anything handed, oldest first. */
  const handedSoFar = async (ctx: Board) =>
    (await ctx.turns())
      .map((turn) => JSON.parse(turn.handed) as unknown[])
      .filter((entries) => entries.length > 0);
  /** The worker's submit of T1 left `entry` unhandled: Dev turn T2 handed it and was taken. */
  async function handedInDev(entry = comment()) {
    const ctx = await inDev();
    await ctx.pr({ feedback: [entry] });
    await ctx.submit(WORKER, 'T1', A);
    expect(await ctx.openTurn()).toMatchObject({ id: 'T2', column: 'dev' });
    await ctx.ack(WORKER, 'T2');
    return ctx;
  }
  /** The worker submits the taken Dev turn `turn` and takes the Dev turn it leaves, if any. */
  async function submitDev(ctx: Board, turn: string) {
    await ctx.submit(WORKER, turn, A);
    const next = await ctx.openTurn();
    if (next?.column === 'dev') await ctx.ack(WORKER, next.id);
    return next;
  }

  it('hands a comment edited after its hand once more, and again after a second edit', async () => {
    const ctx = await handedInDev();
    const first = ctx.at();
    await ctx.pr({ feedback: [comment(first)] });
    const t3 = await submitDev(ctx, 'T2');
    expect(t3).toMatchObject({ id: 'T3', column: 'dev' });
    expect(JSON.parse(t3?.handed ?? '[]')).toEqual([handed(first)]);

    const second = ctx.at();
    await ctx.pr({ feedback: [comment(second)] });
    const t4 = await submitDev(ctx, 'T3');
    expect(t4).toMatchObject({ id: 'T4', column: 'dev' });
    expect(JSON.parse(t4?.handed ?? '[]')).toEqual([handed(second)]);

    expect(await submitDev(ctx, 'T4')).toMatchObject({ column: 'review' });
    expect(await handedSoFar(ctx)).toEqual([[handed()], [handed(first)], [handed(second)]]);
  });

  it('hands a comment edited before any hand once, with its edit', async () => {
    const ctx = await handedInDev(comment(at(2)));
    expect(JSON.parse((await ctx.openTurn())?.handed ?? '[]')).toEqual([handed(at(2))]);

    expect(await submitDev(ctx, 'T2')).toMatchObject({ column: 'review' });
    expect(await handedSoFar(ctx)).toEqual([[handed(at(2))]]);
  });

  it('counts edits of an entry handed without url or edit only after its turn opened', async () => {
    const ctx = await handedInDev();
    // As a turn handed it before entries carried a url.
    const legacy = { repo: 'o/r', number: 7, kind: 'comment', id: 'c-1', postedAt: at(1) };
    await ctx.store.db
      .updateTable('turn')
      .set({ handed: JSON.stringify([legacy]) })
      .where('id', '=', 2)
      .execute();
    const opened = (await ctx.turns())[1]?.created_at ?? '';

    await ctx.pr({ feedback: [comment(opened)] });
    expect(await submitDev(ctx, 'T2')).toMatchObject({ id: 'T3', column: 'review' });

    const later = ctx.at();
    await ctx.pr({ feedback: [comment(later)] });
    expect((await ctx.task()).column).toBe('dev');
    expect(JSON.parse((await ctx.openTurn())?.handed ?? '[]')).toEqual([handed(later)]);
    expect(await handedSoFar(ctx)).toEqual([[legacy], [handed(later)]]);
  });

  it('returns the task to Dev when a handed comment is edited in Review', async () => {
    const ctx = await handedInDev();
    expect(await submitDev(ctx, 'T2')).toMatchObject({ id: 'T3', column: 'review' });
    const moves = await ctx.moves();

    const edited = ctx.at();
    await ctx.pr({ feedback: [comment(edited)] });

    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.moves()).slice(moves.length)).toEqual([
      expect.objectContaining({ from: 'review', to: 'dev', gate: ['external_comments'] }),
    ]);
    expect(JSON.parse((await ctx.openTurn())?.handed ?? '[]')).toEqual([handed(edited)]);
  });

  it('hands an entry handed with url once more for an edit dated before its turn opened', async () => {
    const ctx = await handedInDev();
    const opened = (await ctx.turns())[1]?.created_at ?? '';
    expect(Date.parse(at(2))).toBeLessThan(Date.parse(opened));

    await ctx.pr({ feedback: [comment(at(2))] });
    const t3 = await submitDev(ctx, 'T2');
    expect(t3).toMatchObject({ id: 'T3', column: 'dev' });
    expect(JSON.parse(t3?.handed ?? '[]')).toEqual([handed(at(2))]);

    expect(await submitDev(ctx, 'T3')).toMatchObject({ column: 'review' });
    expect(await handedSoFar(ctx)).toEqual([[handed()], [handed(at(2))]]);
  });

  it('hands the edited copy in the turn a reroute opens, and nothing more after it', async () => {
    const ctx = await started({}, 'none');
    await ctx.pr({ feedback: [comment()] });
    expect(JSON.parse((await ctx.openTurn())?.handed ?? '[]')).toEqual([handed()]);
    const edited = ctx.at();
    await ctx.pr({ feedback: [comment(edited)] });
    expect(await ctx.openTurn()).toMatchObject({ id: 'T1', role: 'operator' });

    await ctx.spur('live');

    expect((await ctx.turns())[0]).toMatchObject({ id: 1, closed_reason: 'rerouted' });
    const t2 = await ctx.openTurn();
    expect(t2).toMatchObject({ id: 'T2', column: 'dev', role: 'worker' });
    expect(JSON.parse(t2?.handed ?? '[]')).toEqual([handed(edited)]);
    await ctx.ack(WORKER, 'T2');
    expect(await submitDev(ctx, 'T2')).toMatchObject({ column: 'review' });
    expect(await handedSoFar(ctx)).toEqual([[handed()], [handed(edited)]]);
  });

  it('recalls the newest edit an untaken turn handed, once, after a correction', async () => {
    const ctx = await started({}, 'none');
    await ctx.pr({ feedback: [comment()] });
    const edited = ctx.at();
    await ctx.pr({ feedback: [comment(edited)] });
    await ctx.spur('live');
    expect(JSON.parse((await ctx.openTurn())?.handed ?? '[]')).toEqual([handed(edited)]);
    // A poll dropped c-1 from the snapshot: only the closed untaken turns T1 and T2 recall it.
    await ctx.pr({ feedback: [] });

    await ctx.move('dev');

    expect((await ctx.turns()).map((turn) => turn.closed_reason)).toEqual([
      'rerouted',
      'corrected',
      null,
    ]);
    const t3 = await ctx.openTurn();
    expect(t3).toMatchObject({ id: 'T3', column: 'dev', role: 'worker' });
    expect(JSON.parse(t3?.handed ?? '[]')).toEqual([handed(edited)]);
    await ctx.ack(WORKER, 'T3');
    expect(await submitDev(ctx, 'T3')).toMatchObject({ column: 'review' });
    expect(await handedSoFar(ctx)).toEqual([[handed()], [handed(edited)], [handed(edited)]]);
  });
});

describe('reviewer-service status comments', () => {
  const comment = (statusComment?: true) => ({
    kind: 'comment' as const,
    id: 'c-1',
    author: { login: EXTERNAL, type: 'user' as const },
    postedAt: at(1),
    ...(statusComment === undefined ? {} : { statusComment }),
  });

  it.each([
    { statusComment: true as const, returns: false },
    { statusComment: undefined, returns: true },
  ])(
    'a comment with statusComment $statusComment during a taken Review turn returns the task: $returns',
    async ({ statusComment, returns }) => {
      const ctx = await inReview();
      await ctx.ack(REV, 'T2');
      await ctx.pr({ feedback: [comment(statusComment)] });

      await ctx.submit(REV, 'T2', A);

      if (returns) {
        expect((await ctx.task()).column).toBe('dev');
        expect((await ctx.moves()).at(-1)).toMatchObject({ gate: ['external_comments'] });
      } else {
        expect((await ctx.task()).column).toBe('product-review');
      }
    },
  );

  it('a status comment in External Review opens no Dev turn', async () => {
    const ctx = await pastProductReview({ externalReview: true });
    const outbox = async () =>
      (await ctx.store.db.selectFrom('outbox').select('id').orderBy('id').execute()).map(
        (row) => row.id,
      );
    const moves = await ctx.moves();
    const queued = await outbox();

    await ctx.pr({ feedback: [{ ...comment(true), postedAt: ctx.at() }] });
    await ctx.tick();

    expect((await ctx.task()).column).toBe('external-review');
    expect(await ctx.openTurn()).toBeNull();
    expect(await ctx.moves()).toEqual(moves);
    expect(await outbox()).toEqual(queued);
  });

  const handedC1 = { repo: 'o/r', number: 7, kind: 'comment', id: 'c-1', postedAt: at(1) };

  // Every path that hands earlier handed feedback over again: T1 handed c-1 before the snapshot
  // flagged it, then the path opens the next turn.
  it.each([
    {
      path: 'a recall after a correction',
      closed: 'corrected',
      next: { id: 'T2', column: 'dev', role: 'operator', reason: 'dev: no_submit_on_head' },
      run: async () => {
        const ctx = await started({}, 'none');
        await ctx.pr({ feedback: [comment()] });
        expect(JSON.parse((await ctx.openTurn())?.handed ?? '[]')).toEqual([handedC1]);
        await ctx.pr({ feedback: [comment(true)] });
        await ctx.move('dev');
        return ctx;
      },
    },
    {
      // A reroute keeps T1's reason, so the row does not assert it.
      path: 'the carry of a reroute to a live worker',
      closed: 'rerouted',
      next: { id: 'T2', role: 'worker' },
      run: async () => {
        const ctx = await started({}, 'none');
        await ctx.pr({ feedback: [comment()] });
        expect(JSON.parse((await ctx.openTurn())?.handed ?? '[]')).toEqual([handedC1]);
        await ctx.pr({ feedback: [comment(true)] });
        expect(await ctx.openTurn()).toMatchObject({ id: 'T1', role: 'operator' });
        await ctx.spur('live');
        return ctx;
      },
    },
    {
      path: 'the reroute of a demoted worker turn',
      closed: 'rerouted',
      next: { id: 'T2', role: 'operator' },
      run: async () => {
        const ctx = await inDev({ workerRole: 'worker' });
        await ctx.store.transaction((trx) =>
          trx
            .updateTable('turn')
            .set({ handed: JSON.stringify([handedC1]) })
            .where('id', '=', 1)
            .execute(),
        );
        await ctx.pr({ feedback: [comment(true)] });
        ctx.restart({ workerRole: 'orchestrator' });
        await ctx.spur();
        return ctx;
      },
    },
  ])(
    '$path does not hand over a comment the snapshot now flags as a status comment',
    async ({ run, closed, next }) => {
      const ctx = await run();

      expect((await ctx.turns())[0]).toMatchObject({ id: 1, closed_reason: closed });
      const turn = await ctx.openTurn();
      expect(turn).toMatchObject(next);
      expect(JSON.parse(turn?.handed ?? '[]')).toEqual([]);
    },
  );
});

// Captured from pinned main 92a7d7b0; full ordered rows, no field normalization.
const expectedCompatibility = JSON.parse(String.raw`{
"effective": {
"checkpoints": [{"column": "dev", "reason": "dev: external_comments"}, {"column": "ready-to-merge", "reason": "ready-to-merge: not_merged"}, {"column": "dev", "reason": "dev: external_comments, no_submit_on_head"}, {"column": "ready-to-merge", "reason": "ready-to-merge: not_merged"}],
"journal": [
{"id": 1, "at": "2026-11-04T08:01:00.000Z", "project": "proj", "task_id": 1, "kind": "task_added", "actor": "system", "actor_ref": null, "payload": {"column": "todo"}, "v": 1, "request_id": null, "via": null},
{"id": 2, "at": "2026-11-04T08:01:00.000Z", "project": "proj", "task_id": 1, "kind": "ticket_status_changed", "actor": "system", "actor_ref": null, "payload": {"from": null, "to": "open"}, "v": 1, "request_id": null, "via": null},
{"id": 3, "at": "2026-11-04T08:01:00.000Z", "project": "proj", "task_id": 1, "kind": "ticket_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"trackerId": "github-issues:proj:o/r", "id": "node-9", "key": "o/r#9", "title": "A ticket", "status": "open", "assignee": null, "sprint": null, "labels": ["board"], "inFilter": true, "url": "https://github.com/o/r/issues/9", "updatedAt": "2026-11-04T08:00:00.000Z"}}, "v": 1, "request_id": null, "via": null},
{"id": 4, "at": "2026-11-04T08:03:00.000Z", "project": "proj", "task_id": 1, "kind": "link_added", "actor": "system", "actor_ref": null, "payload": {"entity": "session", "session": "worker-1", "role": "worker", "source": "spawn_link", "facts": {"id": "worker-1", "spurProject": "worker", "branch": null, "pr": null, "links": {"board-worker": "https://github.com/o/r/issues/9"}, "lifecycle": "running", "health": "working", "healthSince": "2026-11-04T08:00:00.000Z", "lastActivityAt": null, "endedAt": null, "endReason": null}}, "v": 1, "request_id": null, "via": null},
{"id": 5, "at": "2026-11-04T08:03:00.000Z", "project": "proj", "task_id": 1, "kind": "session_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"id": "worker-1", "spurProject": "worker", "branch": null, "pr": null, "links": {"board-worker": "https://github.com/o/r/issues/9"}, "lifecycle": "running", "health": "working", "healthSince": "2026-11-04T08:00:00.000Z", "lastActivityAt": null, "endedAt": null, "endReason": null}}, "v": 1, "request_id": null, "via": null},
{"id": 6, "at": "2026-11-04T08:03:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "todo", "to": "dev", "reason": "gate_passed"}, "v": 1, "request_id": null, "via": null},
{"id": 7, "at": "2026-11-04T08:03:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T1", "column": "dev", "addressee": "worker", "reason": "dev: no_pr"}, "v": 1, "request_id": null, "via": null},
{"id": 8, "at": "2026-11-04T08:04:00.000Z", "project": "proj", "task_id": 1, "kind": "doorbell_read", "actor": "system", "actor_ref": null, "payload": {"doorbell": "N1"}, "v": 1, "request_id": "key-1", "via": null},
{"id": 9, "at": "2026-11-04T08:04:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"turn": "T1", "taker": "agent:worker/worker-1"}, "v": 1, "request_id": "key-1", "via": null},
{"id": 10, "at": "2026-11-04T08:05:00.000Z", "project": "proj", "task_id": 1, "kind": "link_added", "actor": "system", "actor_ref": null, "payload": {"entity": "pr", "repo": "o/r", "pr": 7, "state": "active", "source": "branch", "facts": {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7", "title": "o/r#9 work", "author": "agent-bot", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "headBranch": "o/r#9-work", "state": "open", "draft": false, "mergeable": "mergeable", "mergeState": "clean", "requiredChecks": [{"name": "ci", "state": "success", "completedAt": "2026-11-04T08:00:00.000Z"}], "checks": [], "reviews": [], "reviewThreads": [], "reviewRequests": [], "ticketKeys": ["o/r#9"], "updatedAt": "2026-11-04T08:00:00.000Z", "feedback": [], "feedbackComplete": true}}, "v": 1, "request_id": null, "via": null},
{"id": 11, "at": "2026-11-04T08:05:00.000Z", "project": "proj", "task_id": 1, "kind": "pr_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7", "title": "o/r#9 work", "author": "agent-bot", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "headBranch": "o/r#9-work", "state": "open", "draft": false, "mergeable": "mergeable", "mergeState": "clean", "requiredChecks": [{"name": "ci", "state": "success", "completedAt": "2026-11-04T08:00:00.000Z"}], "checks": [], "reviews": [], "reviewThreads": [], "reviewRequests": [], "ticketKeys": ["o/r#9"], "updatedAt": "2026-11-04T08:00:00.000Z", "feedback": [], "feedbackComplete": true}}, "v": 1, "request_id": null, "via": null},
{"id": 12, "at": "2026-11-04T08:06:00.000Z", "project": "proj", "task_id": 1, "kind": "pr_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7", "title": "o/r#9 work", "author": "agent-bot", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "headBranch": "o/r#9-work", "state": "open", "draft": false, "mergeable": "mergeable", "mergeState": "clean", "requiredChecks": [{"name": "ci", "state": "success", "completedAt": "2026-11-04T08:00:00.000Z"}], "checks": [], "reviews": [], "reviewThreads": [], "reviewRequests": [], "ticketKeys": ["o/r#9"], "updatedAt": "2026-11-04T08:00:00.000Z", "feedback": [{"kind": "comment", "id": "compat-first", "author": {"login": "reviewer", "type": "user"}, "postedAt": "2026-11-04T08:05:00.000Z"}], "feedbackComplete": true}}, "v": 1, "request_id": null, "via": null},
{"id": 13, "at": "2026-11-04T08:07:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "system", "actor_ref": null, "payload": {"turn": "T1", "outcome": "submitted"}, "v": 1, "request_id": "key-2", "via": null},
{"id": 14, "at": "2026-11-04T08:07:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"basis": "tested", "turn": "T1", "column": "dev", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-2", "via": null},
{"id": 15, "at": "2026-11-04T08:07:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T2", "column": "dev", "addressee": "worker", "reason": "dev: external_comments"}, "v": 1, "request_id": "key-2", "via": null},
{"id": 16, "at": "2026-11-04T08:08:00.000Z", "project": "proj", "task_id": 1, "kind": "doorbell_read", "actor": "system", "actor_ref": null, "payload": {"doorbell": "N2"}, "v": 1, "request_id": "key-3", "via": null},
{"id": 17, "at": "2026-11-04T08:08:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"turn": "T2", "taker": "agent:worker/worker-1"}, "v": 1, "request_id": "key-3", "via": null},
{"id": 18, "at": "2026-11-04T08:09:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "system", "actor_ref": null, "payload": {"turn": "T2", "outcome": "submitted"}, "v": 1, "request_id": "key-4", "via": null},
{"id": 19, "at": "2026-11-04T08:09:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"basis": "tested", "turn": "T2", "column": "dev", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-4", "via": null},
{"id": 20, "at": "2026-11-04T08:09:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "dev", "to": "review", "reason": "gate_passed"}, "v": 1, "request_id": "key-4", "via": null},
{"id": 21, "at": "2026-11-04T08:09:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T3", "column": "review", "addressee": "orchestrator:review", "reason": "review: no_review_on_head"}, "v": 1, "request_id": "key-4", "via": null},
{"id": 22, "at": "2026-11-04T08:10:00.000Z", "project": "proj", "task_id": 1, "kind": "doorbell_read", "actor": "system", "actor_ref": null, "payload": {"doorbell": "N3"}, "v": 1, "request_id": "key-5", "via": null},
{"id": 23, "at": "2026-11-04T08:10:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "agent", "actor_ref": "{\"project\":\"rev\",\"session\":\"rev-1\"}", "payload": {"turn": "T3", "taker": "agent:rev/rev-1"}, "v": 1, "request_id": "key-5", "via": null},
{"id": 24, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "system", "actor_ref": null, "payload": {"turn": "T3", "outcome": "submitted"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 25, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "agent", "actor_ref": "{\"project\":\"rev\",\"session\":\"rev-1\"}", "payload": {"basis": "tested", "turn": "T3", "column": "review", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 26, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "review", "to": "product-review", "reason": "gate_passed"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 27, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T4", "column": "product-review", "addressee": "orchestrator:product-review", "reason": "product-review: no_review_on_head"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 28, "at": "2026-11-04T08:12:00.000Z", "project": "proj", "task_id": 1, "kind": "doorbell_read", "actor": "system", "actor_ref": null, "payload": {"doorbell": "N4"}, "v": 1, "request_id": "key-7", "via": null},
{"id": 29, "at": "2026-11-04T08:12:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "agent", "actor_ref": "{\"project\":\"coord\",\"session\":\"coord-1\"}", "payload": {"turn": "T4", "taker": "agent:coord/coord-1"}, "v": 1, "request_id": "key-7", "via": null},
{"id": 30, "at": "2026-11-04T08:13:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "system", "actor_ref": null, "payload": {"turn": "T4", "outcome": "submitted"}, "v": 1, "request_id": "key-8", "via": null},
{"id": 31, "at": "2026-11-04T08:13:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "agent", "actor_ref": "{\"project\":\"coord\",\"session\":\"coord-1\"}", "payload": {"basis": "tested", "turn": "T4", "column": "product-review", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-8", "via": null},
{"id": 32, "at": "2026-11-04T08:13:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "product-review", "to": "external-review", "reason": "gate_passed"}, "v": 1, "request_id": "key-8", "via": null},
{"id": 33, "at": "2026-11-04T08:14:00.000Z", "project": "proj", "task_id": 1, "kind": "review_submitted", "actor": "system", "actor_ref": null, "payload": {"repo": "o/r", "pr": 7, "reviewer": "reviewer", "state": "approved"}, "v": 1, "request_id": null, "via": null},
{"id": 34, "at": "2026-11-04T08:14:00.000Z", "project": "proj", "task_id": 1, "kind": "pr_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7", "title": "o/r#9 work", "author": "agent-bot", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "headBranch": "o/r#9-work", "state": "open", "draft": false, "mergeable": "mergeable", "mergeState": "clean", "requiredChecks": [{"name": "ci", "state": "success", "completedAt": "2026-11-04T08:00:00.000Z"}], "checks": [], "reviews": [{"reviewer": "reviewer", "state": "approved", "commitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "submittedAt": "2026-11-04T08:13:00.000Z"}], "reviewThreads": [], "reviewRequests": [], "ticketKeys": ["o/r#9"], "updatedAt": "2026-11-04T08:00:00.000Z", "feedback": [{"kind": "comment", "id": "compat-first", "author": {"login": "reviewer", "type": "user"}, "postedAt": "2026-11-04T08:05:00.000Z"}], "feedbackComplete": true}}, "v": 1, "request_id": null, "via": null},
{"id": 35, "at": "2026-11-04T08:14:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "external-review", "to": "ready-to-merge", "reason": "gate_passed"}, "v": 1, "request_id": null, "via": null},
{"id": 36, "at": "2026-11-04T08:14:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T5", "column": "ready-to-merge", "addressee": "orchestrator:ready-to-merge", "reason": "ready-to-merge: not_merged"}, "v": 1, "request_id": null, "via": null},
{"id": 37, "at": "2026-11-04T08:15:00.000Z", "project": "proj", "task_id": 1, "kind": "pr_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7", "title": "o/r#9 work", "author": "agent-bot", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "headBranch": "o/r#9-work", "state": "open", "draft": false, "mergeable": "mergeable", "mergeState": "clean", "requiredChecks": [{"name": "ci", "state": "success", "completedAt": "2026-11-04T08:00:00.000Z"}], "checks": [], "reviews": [{"reviewer": "reviewer", "state": "approved", "commitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "submittedAt": "2026-11-04T08:13:00.000Z"}], "reviewThreads": [], "reviewRequests": [], "ticketKeys": ["o/r#9"], "updatedAt": "2026-11-04T08:00:00.000Z", "feedback": [{"kind": "comment", "id": "compat-first", "author": {"login": "reviewer", "type": "user"}, "postedAt": "2026-11-04T08:05:00.000Z"}, {"kind": "comment", "id": "compat-return", "author": {"login": "reviewer", "type": "user"}, "postedAt": "2026-11-04T08:14:00.000Z"}], "feedbackComplete": true}}, "v": 1, "request_id": null, "via": null},
{"id": 38, "at": "2026-11-04T08:15:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "system", "actor_ref": null, "payload": {"turn": "T5", "outcome": "moved"}, "v": 1, "request_id": null, "via": null},
{"id": 39, "at": "2026-11-04T08:15:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "ready-to-merge", "to": "dev", "reason": "gate_broken", "gate": ["external_comments"]}, "v": 1, "request_id": null, "via": null},
{"id": 40, "at": "2026-11-04T08:15:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T6", "column": "dev", "addressee": "worker", "reason": "dev: external_comments, no_submit_on_head"}, "v": 1, "request_id": null, "via": null},
{"id": 41, "at": "2026-11-04T08:16:00.000Z", "project": "proj", "task_id": 1, "kind": "doorbell_read", "actor": "system", "actor_ref": null, "payload": {"doorbell": "N6"}, "v": 1, "request_id": "key-9", "via": null},
{"id": 42, "at": "2026-11-04T08:16:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"turn": "T6", "taker": "agent:worker/worker-1"}, "v": 1, "request_id": "key-9", "via": null},
{"id": 43, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "system", "actor_ref": null, "payload": {"turn": "T6", "outcome": "submitted"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 44, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"basis": "tested", "turn": "T6", "column": "dev", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 45, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "dev", "to": "review", "reason": "gate_passed"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 46, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "review", "to": "product-review", "reason": "gate_passed"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 47, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "product-review", "to": "external-review", "reason": "gate_passed"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 48, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "external-review", "to": "ready-to-merge", "reason": "gate_passed"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 49, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T7", "column": "ready-to-merge", "addressee": "orchestrator:ready-to-merge", "reason": "ready-to-merge: not_merged"}, "v": 1, "request_id": "key-10", "via": null}
]
},
"default": {
"checkpoints": [{"column": "dev", "reason": "dev: external_comments"}, {"column": "ready-to-merge", "reason": "ready-to-merge: not_merged"}, {"column": "dev", "reason": "dev: external_comments, no_submit_on_head"}, {"column": "ready-to-merge", "reason": "ready-to-merge: not_merged"}],
"journal": [
{"id": 1, "at": "2026-11-04T08:01:00.000Z", "project": "proj", "task_id": 1, "kind": "task_added", "actor": "system", "actor_ref": null, "payload": {"column": "todo"}, "v": 1, "request_id": null, "via": null},
{"id": 2, "at": "2026-11-04T08:01:00.000Z", "project": "proj", "task_id": 1, "kind": "ticket_status_changed", "actor": "system", "actor_ref": null, "payload": {"from": null, "to": "open"}, "v": 1, "request_id": null, "via": null},
{"id": 3, "at": "2026-11-04T08:01:00.000Z", "project": "proj", "task_id": 1, "kind": "ticket_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"trackerId": "github-issues:proj:o/r", "id": "node-9", "key": "o/r#9", "title": "A ticket", "status": "open", "assignee": null, "sprint": null, "labels": ["board"], "inFilter": true, "url": "https://github.com/o/r/issues/9", "updatedAt": "2026-11-04T08:00:00.000Z"}}, "v": 1, "request_id": null, "via": null},
{"id": 4, "at": "2026-11-04T08:03:00.000Z", "project": "proj", "task_id": 1, "kind": "link_added", "actor": "system", "actor_ref": null, "payload": {"entity": "session", "session": "worker-1", "role": "worker", "source": "spawn_link", "facts": {"id": "worker-1", "spurProject": "worker", "branch": null, "pr": null, "links": {"board-worker": "https://github.com/o/r/issues/9"}, "lifecycle": "running", "health": "working", "healthSince": "2026-11-04T08:00:00.000Z", "lastActivityAt": null, "endedAt": null, "endReason": null}}, "v": 1, "request_id": null, "via": null},
{"id": 5, "at": "2026-11-04T08:03:00.000Z", "project": "proj", "task_id": 1, "kind": "session_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"id": "worker-1", "spurProject": "worker", "branch": null, "pr": null, "links": {"board-worker": "https://github.com/o/r/issues/9"}, "lifecycle": "running", "health": "working", "healthSince": "2026-11-04T08:00:00.000Z", "lastActivityAt": null, "endedAt": null, "endReason": null}}, "v": 1, "request_id": null, "via": null},
{"id": 6, "at": "2026-11-04T08:03:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "todo", "to": "dev", "reason": "gate_passed"}, "v": 1, "request_id": null, "via": null},
{"id": 7, "at": "2026-11-04T08:03:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T1", "column": "dev", "addressee": "worker", "reason": "dev: no_pr"}, "v": 1, "request_id": null, "via": null},
{"id": 8, "at": "2026-11-04T08:04:00.000Z", "project": "proj", "task_id": 1, "kind": "doorbell_read", "actor": "system", "actor_ref": null, "payload": {"doorbell": "N1"}, "v": 1, "request_id": "key-1", "via": null},
{"id": 9, "at": "2026-11-04T08:04:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"turn": "T1", "taker": "agent:worker/worker-1"}, "v": 1, "request_id": "key-1", "via": null},
{"id": 10, "at": "2026-11-04T08:05:00.000Z", "project": "proj", "task_id": 1, "kind": "link_added", "actor": "system", "actor_ref": null, "payload": {"entity": "pr", "repo": "o/r", "pr": 7, "state": "active", "source": "branch", "facts": {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7", "title": "o/r#9 work", "author": "agent-bot", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "headBranch": "o/r#9-work", "state": "open", "draft": false, "mergeable": "mergeable", "mergeState": "clean", "requiredChecks": [{"name": "ci", "state": "success", "completedAt": "2026-11-04T08:00:00.000Z"}], "checks": [], "reviews": [], "reviewThreads": [], "reviewRequests": [], "ticketKeys": ["o/r#9"], "updatedAt": "2026-11-04T08:00:00.000Z", "feedback": [], "feedbackComplete": true}}, "v": 1, "request_id": null, "via": null},
{"id": 11, "at": "2026-11-04T08:05:00.000Z", "project": "proj", "task_id": 1, "kind": "pr_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7", "title": "o/r#9 work", "author": "agent-bot", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "headBranch": "o/r#9-work", "state": "open", "draft": false, "mergeable": "mergeable", "mergeState": "clean", "requiredChecks": [{"name": "ci", "state": "success", "completedAt": "2026-11-04T08:00:00.000Z"}], "checks": [], "reviews": [], "reviewThreads": [], "reviewRequests": [], "ticketKeys": ["o/r#9"], "updatedAt": "2026-11-04T08:00:00.000Z", "feedback": [], "feedbackComplete": true}}, "v": 1, "request_id": null, "via": null},
{"id": 12, "at": "2026-11-04T08:06:00.000Z", "project": "proj", "task_id": 1, "kind": "pr_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7", "title": "o/r#9 work", "author": "agent-bot", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "headBranch": "o/r#9-work", "state": "open", "draft": false, "mergeable": "mergeable", "mergeState": "clean", "requiredChecks": [{"name": "ci", "state": "success", "completedAt": "2026-11-04T08:00:00.000Z"}], "checks": [], "reviews": [], "reviewThreads": [], "reviewRequests": [], "ticketKeys": ["o/r#9"], "updatedAt": "2026-11-04T08:00:00.000Z", "feedback": [{"kind": "comment", "id": "compat-first", "author": {"login": "reviewer", "type": "user"}, "postedAt": "2026-11-04T08:05:00.000Z"}], "feedbackComplete": true}}, "v": 1, "request_id": null, "via": null},
{"id": 13, "at": "2026-11-04T08:07:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "system", "actor_ref": null, "payload": {"turn": "T1", "outcome": "submitted"}, "v": 1, "request_id": "key-2", "via": null},
{"id": 14, "at": "2026-11-04T08:07:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"basis": "tested", "turn": "T1", "column": "dev", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-2", "via": null},
{"id": 15, "at": "2026-11-04T08:07:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T2", "column": "dev", "addressee": "worker", "reason": "dev: external_comments"}, "v": 1, "request_id": "key-2", "via": null},
{"id": 16, "at": "2026-11-04T08:08:00.000Z", "project": "proj", "task_id": 1, "kind": "doorbell_read", "actor": "system", "actor_ref": null, "payload": {"doorbell": "N2"}, "v": 1, "request_id": "key-3", "via": null},
{"id": 17, "at": "2026-11-04T08:08:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"turn": "T2", "taker": "agent:worker/worker-1"}, "v": 1, "request_id": "key-3", "via": null},
{"id": 18, "at": "2026-11-04T08:09:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "system", "actor_ref": null, "payload": {"turn": "T2", "outcome": "submitted"}, "v": 1, "request_id": "key-4", "via": null},
{"id": 19, "at": "2026-11-04T08:09:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"basis": "tested", "turn": "T2", "column": "dev", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-4", "via": null},
{"id": 20, "at": "2026-11-04T08:09:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "dev", "to": "review", "reason": "gate_passed"}, "v": 1, "request_id": "key-4", "via": null},
{"id": 21, "at": "2026-11-04T08:09:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T3", "column": "review", "addressee": "operator", "reason": "review: no_review_on_head"}, "v": 1, "request_id": "key-4", "via": null},
{"id": 22, "at": "2026-11-04T08:09:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_raised", "actor": "system", "actor_ref": null, "payload": {"item": "I1"}, "v": 1, "request_id": "key-4", "via": null},
{"id": 23, "at": "2026-11-04T08:10:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "operator", "actor_ref": null, "payload": {"turn": "T3", "taker": "operator"}, "v": 1, "request_id": "key-5", "via": null},
{"id": 24, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "operator", "actor_ref": null, "payload": {"turn": "T3", "outcome": "submitted"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 25, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_cleared", "actor": "system", "actor_ref": null, "payload": {"item": "I1"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 26, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "operator", "actor_ref": null, "payload": {"basis": "tested", "turn": "T3", "column": "review", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 27, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "review", "to": "product-review", "reason": "gate_passed"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 28, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T4", "column": "product-review", "addressee": "operator", "reason": "product-review: no_review_on_head"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 29, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_raised", "actor": "system", "actor_ref": null, "payload": {"item": "I2"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 30, "at": "2026-11-04T08:12:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "operator", "actor_ref": null, "payload": {"turn": "T4", "taker": "operator"}, "v": 1, "request_id": "key-7", "via": null},
{"id": 31, "at": "2026-11-04T08:13:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "operator", "actor_ref": null, "payload": {"turn": "T4", "outcome": "submitted"}, "v": 1, "request_id": "key-8", "via": null},
{"id": 32, "at": "2026-11-04T08:13:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_cleared", "actor": "system", "actor_ref": null, "payload": {"item": "I2"}, "v": 1, "request_id": "key-8", "via": null},
{"id": 33, "at": "2026-11-04T08:13:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "operator", "actor_ref": null, "payload": {"basis": "tested", "turn": "T4", "column": "product-review", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-8", "via": null},
{"id": 34, "at": "2026-11-04T08:13:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "product-review", "to": "external-review", "reason": "gate_passed"}, "v": 1, "request_id": "key-8", "via": null},
{"id": 35, "at": "2026-11-04T08:14:00.000Z", "project": "proj", "task_id": 1, "kind": "review_submitted", "actor": "system", "actor_ref": null, "payload": {"repo": "o/r", "pr": 7, "reviewer": "reviewer", "state": "approved"}, "v": 1, "request_id": null, "via": null},
{"id": 36, "at": "2026-11-04T08:14:00.000Z", "project": "proj", "task_id": 1, "kind": "pr_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7", "title": "o/r#9 work", "author": "agent-bot", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "headBranch": "o/r#9-work", "state": "open", "draft": false, "mergeable": "mergeable", "mergeState": "clean", "requiredChecks": [{"name": "ci", "state": "success", "completedAt": "2026-11-04T08:00:00.000Z"}], "checks": [], "reviews": [{"reviewer": "reviewer", "state": "approved", "commitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "submittedAt": "2026-11-04T08:13:00.000Z"}], "reviewThreads": [], "reviewRequests": [], "ticketKeys": ["o/r#9"], "updatedAt": "2026-11-04T08:00:00.000Z", "feedback": [{"kind": "comment", "id": "compat-first", "author": {"login": "reviewer", "type": "user"}, "postedAt": "2026-11-04T08:05:00.000Z"}], "feedbackComplete": true}}, "v": 1, "request_id": null, "via": null},
{"id": 37, "at": "2026-11-04T08:14:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "external-review", "to": "qa", "reason": "gate_passed"}, "v": 1, "request_id": null, "via": null},
{"id": 38, "at": "2026-11-04T08:14:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T5", "column": "qa", "addressee": "operator", "reason": "qa: no_submit_on_head"}, "v": 1, "request_id": null, "via": null},
{"id": 39, "at": "2026-11-04T08:14:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_raised", "actor": "system", "actor_ref": null, "payload": {"item": "I3"}, "v": 1, "request_id": null, "via": null},
{"id": 40, "at": "2026-11-04T08:15:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "operator", "actor_ref": null, "payload": {"turn": "T5", "taker": "operator"}, "v": 1, "request_id": "key-9", "via": null},
{"id": 41, "at": "2026-11-04T08:16:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "operator", "actor_ref": null, "payload": {"turn": "T5", "outcome": "submitted"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 42, "at": "2026-11-04T08:16:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_cleared", "actor": "system", "actor_ref": null, "payload": {"item": "I3"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 43, "at": "2026-11-04T08:16:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "operator", "actor_ref": null, "payload": {"basis": "tested", "turn": "T5", "column": "qa", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 44, "at": "2026-11-04T08:16:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "qa", "to": "ready-to-merge", "reason": "gate_passed"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 45, "at": "2026-11-04T08:16:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T6", "column": "ready-to-merge", "addressee": "operator", "reason": "ready-to-merge: not_merged"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 46, "at": "2026-11-04T08:16:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_raised", "actor": "system", "actor_ref": null, "payload": {"item": "I4"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 47, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "pr_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7", "title": "o/r#9 work", "author": "agent-bot", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "headBranch": "o/r#9-work", "state": "open", "draft": false, "mergeable": "mergeable", "mergeState": "clean", "requiredChecks": [{"name": "ci", "state": "success", "completedAt": "2026-11-04T08:00:00.000Z"}], "checks": [], "reviews": [{"reviewer": "reviewer", "state": "approved", "commitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "submittedAt": "2026-11-04T08:13:00.000Z"}], "reviewThreads": [], "reviewRequests": [], "ticketKeys": ["o/r#9"], "updatedAt": "2026-11-04T08:00:00.000Z", "feedback": [{"kind": "comment", "id": "compat-first", "author": {"login": "reviewer", "type": "user"}, "postedAt": "2026-11-04T08:05:00.000Z"}, {"kind": "comment", "id": "compat-return", "author": {"login": "reviewer", "type": "user"}, "postedAt": "2026-11-04T08:16:00.000Z"}], "feedbackComplete": true}}, "v": 1, "request_id": null, "via": null},
{"id": 48, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "system", "actor_ref": null, "payload": {"turn": "T6", "outcome": "moved"}, "v": 1, "request_id": null, "via": null},
{"id": 49, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_cleared", "actor": "system", "actor_ref": null, "payload": {"item": "I4"}, "v": 1, "request_id": null, "via": null},
{"id": 50, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "ready-to-merge", "to": "dev", "reason": "gate_broken", "gate": ["external_comments"]}, "v": 1, "request_id": null, "via": null},
{"id": 51, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T7", "column": "dev", "addressee": "worker", "reason": "dev: external_comments, no_submit_on_head"}, "v": 1, "request_id": null, "via": null},
{"id": 52, "at": "2026-11-04T08:18:00.000Z", "project": "proj", "task_id": 1, "kind": "doorbell_read", "actor": "system", "actor_ref": null, "payload": {"doorbell": "N3"}, "v": 1, "request_id": "key-11", "via": null},
{"id": 53, "at": "2026-11-04T08:18:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"turn": "T7", "taker": "agent:worker/worker-1"}, "v": 1, "request_id": "key-11", "via": null},
{"id": 54, "at": "2026-11-04T08:19:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "system", "actor_ref": null, "payload": {"turn": "T7", "outcome": "submitted"}, "v": 1, "request_id": "key-12", "via": null},
{"id": 55, "at": "2026-11-04T08:19:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"basis": "tested", "turn": "T7", "column": "dev", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-12", "via": null},
{"id": 56, "at": "2026-11-04T08:19:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "dev", "to": "review", "reason": "gate_passed"}, "v": 1, "request_id": "key-12", "via": null},
{"id": 57, "at": "2026-11-04T08:19:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "review", "to": "product-review", "reason": "gate_passed"}, "v": 1, "request_id": "key-12", "via": null},
{"id": 58, "at": "2026-11-04T08:19:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "product-review", "to": "external-review", "reason": "gate_passed"}, "v": 1, "request_id": "key-12", "via": null},
{"id": 59, "at": "2026-11-04T08:19:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "external-review", "to": "qa", "reason": "gate_passed"}, "v": 1, "request_id": "key-12", "via": null},
{"id": 60, "at": "2026-11-04T08:19:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "qa", "to": "ready-to-merge", "reason": "gate_passed"}, "v": 1, "request_id": "key-12", "via": null},
{"id": 61, "at": "2026-11-04T08:19:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T8", "column": "ready-to-merge", "addressee": "operator", "reason": "ready-to-merge: not_merged"}, "v": 1, "request_id": "key-12", "via": null},
{"id": 62, "at": "2026-11-04T08:19:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_raised", "actor": "system", "actor_ref": null, "payload": {"item": "I5"}, "v": 1, "request_id": "key-12", "via": null}
]
},
"simple": {
"checkpoints": [{"column": "dev", "reason": "dev: external_comments"}, {"column": "ready-to-merge", "reason": "ready-to-merge: not_merged"}, {"column": "dev", "reason": "dev: external_comments, no_submit_on_head"}, {"column": "ready-to-merge", "reason": "ready-to-merge: not_merged"}],
"journal": [
{"id": 1, "at": "2026-11-04T08:01:00.000Z", "project": "proj", "task_id": 1, "kind": "task_added", "actor": "system", "actor_ref": null, "payload": {"column": "todo"}, "v": 1, "request_id": null, "via": null},
{"id": 2, "at": "2026-11-04T08:01:00.000Z", "project": "proj", "task_id": 1, "kind": "ticket_status_changed", "actor": "system", "actor_ref": null, "payload": {"from": null, "to": "open"}, "v": 1, "request_id": null, "via": null},
{"id": 3, "at": "2026-11-04T08:01:00.000Z", "project": "proj", "task_id": 1, "kind": "ticket_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"trackerId": "github-issues:proj:o/r", "id": "node-9", "key": "o/r#9", "title": "A ticket", "status": "open", "assignee": null, "sprint": null, "labels": ["board"], "inFilter": true, "url": "https://github.com/o/r/issues/9", "updatedAt": "2026-11-04T08:00:00.000Z"}}, "v": 1, "request_id": null, "via": null},
{"id": 4, "at": "2026-11-04T08:03:00.000Z", "project": "proj", "task_id": 1, "kind": "link_added", "actor": "system", "actor_ref": null, "payload": {"entity": "session", "session": "worker-1", "role": "worker", "source": "spawn_link", "facts": {"id": "worker-1", "spurProject": "worker", "branch": null, "pr": null, "links": {"board-worker": "https://github.com/o/r/issues/9"}, "lifecycle": "running", "health": "working", "healthSince": "2026-11-04T08:00:00.000Z", "lastActivityAt": null, "endedAt": null, "endReason": null}}, "v": 1, "request_id": null, "via": null},
{"id": 5, "at": "2026-11-04T08:03:00.000Z", "project": "proj", "task_id": 1, "kind": "session_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"id": "worker-1", "spurProject": "worker", "branch": null, "pr": null, "links": {"board-worker": "https://github.com/o/r/issues/9"}, "lifecycle": "running", "health": "working", "healthSince": "2026-11-04T08:00:00.000Z", "lastActivityAt": null, "endedAt": null, "endReason": null}}, "v": 1, "request_id": null, "via": null},
{"id": 6, "at": "2026-11-04T08:03:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "todo", "to": "dev", "reason": "gate_passed"}, "v": 1, "request_id": null, "via": null},
{"id": 7, "at": "2026-11-04T08:03:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T1", "column": "dev", "addressee": "worker", "reason": "dev: no_pr"}, "v": 1, "request_id": null, "via": null},
{"id": 8, "at": "2026-11-04T08:04:00.000Z", "project": "proj", "task_id": 1, "kind": "doorbell_read", "actor": "system", "actor_ref": null, "payload": {"doorbell": "N1"}, "v": 1, "request_id": "key-1", "via": null},
{"id": 9, "at": "2026-11-04T08:04:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"turn": "T1", "taker": "agent:worker/worker-1"}, "v": 1, "request_id": "key-1", "via": null},
{"id": 10, "at": "2026-11-04T08:05:00.000Z", "project": "proj", "task_id": 1, "kind": "link_added", "actor": "system", "actor_ref": null, "payload": {"entity": "pr", "repo": "o/r", "pr": 7, "state": "active", "source": "branch", "facts": {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7", "title": "o/r#9 work", "author": "agent-bot", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "headBranch": "o/r#9-work", "state": "open", "draft": false, "mergeable": "mergeable", "mergeState": "clean", "requiredChecks": [{"name": "ci", "state": "success", "completedAt": "2026-11-04T08:00:00.000Z"}], "checks": [], "reviews": [], "reviewThreads": [], "reviewRequests": [], "ticketKeys": ["o/r#9"], "updatedAt": "2026-11-04T08:00:00.000Z", "feedback": [], "feedbackComplete": true}}, "v": 1, "request_id": null, "via": null},
{"id": 11, "at": "2026-11-04T08:05:00.000Z", "project": "proj", "task_id": 1, "kind": "pr_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7", "title": "o/r#9 work", "author": "agent-bot", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "headBranch": "o/r#9-work", "state": "open", "draft": false, "mergeable": "mergeable", "mergeState": "clean", "requiredChecks": [{"name": "ci", "state": "success", "completedAt": "2026-11-04T08:00:00.000Z"}], "checks": [], "reviews": [], "reviewThreads": [], "reviewRequests": [], "ticketKeys": ["o/r#9"], "updatedAt": "2026-11-04T08:00:00.000Z", "feedback": [], "feedbackComplete": true}}, "v": 1, "request_id": null, "via": null},
{"id": 12, "at": "2026-11-04T08:06:00.000Z", "project": "proj", "task_id": 1, "kind": "pr_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7", "title": "o/r#9 work", "author": "agent-bot", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "headBranch": "o/r#9-work", "state": "open", "draft": false, "mergeable": "mergeable", "mergeState": "clean", "requiredChecks": [{"name": "ci", "state": "success", "completedAt": "2026-11-04T08:00:00.000Z"}], "checks": [], "reviews": [], "reviewThreads": [], "reviewRequests": [], "ticketKeys": ["o/r#9"], "updatedAt": "2026-11-04T08:00:00.000Z", "feedback": [{"kind": "comment", "id": "compat-first", "author": {"login": "reviewer", "type": "user"}, "postedAt": "2026-11-04T08:05:00.000Z"}], "feedbackComplete": true}}, "v": 1, "request_id": null, "via": null},
{"id": 13, "at": "2026-11-04T08:07:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "system", "actor_ref": null, "payload": {"turn": "T1", "outcome": "submitted"}, "v": 1, "request_id": "key-2", "via": null},
{"id": 14, "at": "2026-11-04T08:07:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"basis": "tested", "turn": "T1", "column": "dev", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-2", "via": null},
{"id": 15, "at": "2026-11-04T08:07:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T2", "column": "dev", "addressee": "worker", "reason": "dev: external_comments"}, "v": 1, "request_id": "key-2", "via": null},
{"id": 16, "at": "2026-11-04T08:08:00.000Z", "project": "proj", "task_id": 1, "kind": "doorbell_read", "actor": "system", "actor_ref": null, "payload": {"doorbell": "N2"}, "v": 1, "request_id": "key-3", "via": null},
{"id": 17, "at": "2026-11-04T08:08:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"turn": "T2", "taker": "agent:worker/worker-1"}, "v": 1, "request_id": "key-3", "via": null},
{"id": 18, "at": "2026-11-04T08:09:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "system", "actor_ref": null, "payload": {"turn": "T2", "outcome": "submitted"}, "v": 1, "request_id": "key-4", "via": null},
{"id": 19, "at": "2026-11-04T08:09:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"basis": "tested", "turn": "T2", "column": "dev", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-4", "via": null},
{"id": 20, "at": "2026-11-04T08:09:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "dev", "to": "review", "reason": "gate_passed"}, "v": 1, "request_id": "key-4", "via": null},
{"id": 21, "at": "2026-11-04T08:09:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T3", "column": "review", "addressee": "operator", "reason": "review: no_review_on_head"}, "v": 1, "request_id": "key-4", "via": null},
{"id": 22, "at": "2026-11-04T08:09:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_raised", "actor": "system", "actor_ref": null, "payload": {"item": "I1"}, "v": 1, "request_id": "key-4", "via": null},
{"id": 23, "at": "2026-11-04T08:10:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "operator", "actor_ref": null, "payload": {"turn": "T3", "taker": "operator"}, "v": 1, "request_id": "key-5", "via": null},
{"id": 24, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "operator", "actor_ref": null, "payload": {"turn": "T3", "outcome": "submitted"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 25, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_cleared", "actor": "system", "actor_ref": null, "payload": {"item": "I1"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 26, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "operator", "actor_ref": null, "payload": {"basis": "tested", "turn": "T3", "column": "review", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 27, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "review", "to": "product-review", "reason": "gate_passed"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 28, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T4", "column": "product-review", "addressee": "operator", "reason": "product-review: no_review_on_head"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 29, "at": "2026-11-04T08:11:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_raised", "actor": "system", "actor_ref": null, "payload": {"item": "I2"}, "v": 1, "request_id": "key-6", "via": null},
{"id": 30, "at": "2026-11-04T08:12:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "operator", "actor_ref": null, "payload": {"turn": "T4", "taker": "operator"}, "v": 1, "request_id": "key-7", "via": null},
{"id": 31, "at": "2026-11-04T08:13:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "operator", "actor_ref": null, "payload": {"turn": "T4", "outcome": "submitted"}, "v": 1, "request_id": "key-8", "via": null},
{"id": 32, "at": "2026-11-04T08:13:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_cleared", "actor": "system", "actor_ref": null, "payload": {"item": "I2"}, "v": 1, "request_id": "key-8", "via": null},
{"id": 33, "at": "2026-11-04T08:13:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "operator", "actor_ref": null, "payload": {"basis": "tested", "turn": "T4", "column": "product-review", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-8", "via": null},
{"id": 34, "at": "2026-11-04T08:13:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "product-review", "to": "ready-to-merge", "reason": "gate_passed"}, "v": 1, "request_id": "key-8", "via": null},
{"id": 35, "at": "2026-11-04T08:13:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T5", "column": "ready-to-merge", "addressee": "operator", "reason": "ready-to-merge: not_merged"}, "v": 1, "request_id": "key-8", "via": null},
{"id": 36, "at": "2026-11-04T08:13:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_raised", "actor": "system", "actor_ref": null, "payload": {"item": "I3"}, "v": 1, "request_id": "key-8", "via": null},
{"id": 37, "at": "2026-11-04T08:14:00.000Z", "project": "proj", "task_id": 1, "kind": "review_submitted", "actor": "system", "actor_ref": null, "payload": {"repo": "o/r", "pr": 7, "reviewer": "reviewer", "state": "approved"}, "v": 1, "request_id": null, "via": null},
{"id": 38, "at": "2026-11-04T08:14:00.000Z", "project": "proj", "task_id": 1, "kind": "pr_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7", "title": "o/r#9 work", "author": "agent-bot", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "headBranch": "o/r#9-work", "state": "open", "draft": false, "mergeable": "mergeable", "mergeState": "clean", "requiredChecks": [{"name": "ci", "state": "success", "completedAt": "2026-11-04T08:00:00.000Z"}], "checks": [], "reviews": [{"reviewer": "reviewer", "state": "approved", "commitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "submittedAt": "2026-11-04T08:13:00.000Z"}], "reviewThreads": [], "reviewRequests": [], "ticketKeys": ["o/r#9"], "updatedAt": "2026-11-04T08:00:00.000Z", "feedback": [{"kind": "comment", "id": "compat-first", "author": {"login": "reviewer", "type": "user"}, "postedAt": "2026-11-04T08:05:00.000Z"}], "feedbackComplete": true}}, "v": 1, "request_id": null, "via": null},
{"id": 39, "at": "2026-11-04T08:15:00.000Z", "project": "proj", "task_id": 1, "kind": "pr_facts_changed", "actor": "system", "actor_ref": null, "payload": {"facts": {"repo": "o/r", "number": 7, "url": "https://github.com/o/r/pull/7", "title": "o/r#9 work", "author": "agent-bot", "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "headBranch": "o/r#9-work", "state": "open", "draft": false, "mergeable": "mergeable", "mergeState": "clean", "requiredChecks": [{"name": "ci", "state": "success", "completedAt": "2026-11-04T08:00:00.000Z"}], "checks": [], "reviews": [{"reviewer": "reviewer", "state": "approved", "commitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "submittedAt": "2026-11-04T08:13:00.000Z"}], "reviewThreads": [], "reviewRequests": [], "ticketKeys": ["o/r#9"], "updatedAt": "2026-11-04T08:00:00.000Z", "feedback": [{"kind": "comment", "id": "compat-first", "author": {"login": "reviewer", "type": "user"}, "postedAt": "2026-11-04T08:05:00.000Z"}, {"kind": "comment", "id": "compat-return", "author": {"login": "reviewer", "type": "user"}, "postedAt": "2026-11-04T08:14:00.000Z"}], "feedbackComplete": true}}, "v": 1, "request_id": null, "via": null},
{"id": 40, "at": "2026-11-04T08:15:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "system", "actor_ref": null, "payload": {"turn": "T5", "outcome": "moved"}, "v": 1, "request_id": null, "via": null},
{"id": 41, "at": "2026-11-04T08:15:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_cleared", "actor": "system", "actor_ref": null, "payload": {"item": "I3"}, "v": 1, "request_id": null, "via": null},
{"id": 42, "at": "2026-11-04T08:15:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "ready-to-merge", "to": "dev", "reason": "gate_broken", "gate": ["external_comments"]}, "v": 1, "request_id": null, "via": null},
{"id": 43, "at": "2026-11-04T08:15:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T6", "column": "dev", "addressee": "worker", "reason": "dev: external_comments, no_submit_on_head"}, "v": 1, "request_id": null, "via": null},
{"id": 44, "at": "2026-11-04T08:16:00.000Z", "project": "proj", "task_id": 1, "kind": "doorbell_read", "actor": "system", "actor_ref": null, "payload": {"doorbell": "N3"}, "v": 1, "request_id": "key-9", "via": null},
{"id": 45, "at": "2026-11-04T08:16:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_taken", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"turn": "T6", "taker": "agent:worker/worker-1"}, "v": 1, "request_id": "key-9", "via": null},
{"id": 46, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_closed", "actor": "system", "actor_ref": null, "payload": {"turn": "T6", "outcome": "submitted"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 47, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "task_submitted", "actor": "agent", "actor_ref": "{\"project\":\"worker\",\"session\":\"worker-1\"}", "payload": {"basis": "tested", "turn": "T6", "column": "dev", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 48, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "dev", "to": "review", "reason": "gate_passed"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 49, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "review", "to": "product-review", "reason": "gate_passed"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 50, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "task_moved", "actor": "system", "actor_ref": null, "payload": {"from": "product-review", "to": "ready-to-merge", "reason": "gate_passed"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 51, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "turn_opened", "actor": "system", "actor_ref": null, "payload": {"turn": "T7", "column": "ready-to-merge", "addressee": "operator", "reason": "ready-to-merge: not_merged"}, "v": 1, "request_id": "key-10", "via": null},
{"id": 52, "at": "2026-11-04T08:17:00.000Z", "project": "proj", "task_id": 1, "kind": "from_you_raised", "actor": "system", "actor_ref": null, "payload": {"item": "I4"}, "v": 1, "request_id": "key-10", "via": null}
]
}
}`) as Record<string, unknown>;

describe('pinned main compatibility', () => {
  it.each(['effective', 'default', 'simple'] as const)(
    'preserves full journal for %s pattern',
    async (pattern) => {
      const ctx = await inDev({ compatibility: pattern });
      const checkpoints: { column: string; reason: string | null }[] = [];
      const capture = async () =>
        checkpoints.push({
          column: (await ctx.task()).column,
          reason: (await ctx.openTurn())?.reason ?? null,
        });
      const first = {
        kind: 'comment' as const,
        id: 'compat-first',
        author: { login: EXTERNAL, type: 'user' as const },
        postedAt: ctx.at(),
      };
      await ctx.pr({ feedback: [first] });
      await ctx.submit(WORKER, 'T1', A);
      await capture();
      const handed = await ctx.openTurn();
      await ctx.ack(WORKER, handed?.id ?? '');
      await ctx.submit(WORKER, handed?.id ?? '', A);
      // Each open turn in `columns` is taken by its executor: the operator for an operator turn.
      const drive = async (...columns: ColumnId[]) => {
        for (;;) {
          const turn = await ctx.openTurn();
          if (turn === null || !columns.includes(turn.column)) return;
          const actor =
            turn.role === 'operator' ? 'operator' : turn.column === 'review' ? REV : COORD;
          await ctx.ack(actor, turn.id);
          await ctx.submit(actor, turn.id, A);
        }
      };
      await drive('review', 'product-review');
      await ctx.pr({
        reviews: [{ reviewer: EXTERNAL, state: 'approved', commitSha: A, submittedAt: ctx.at() }],
      });
      await drive('qa');
      await capture();
      expect((await ctx.task()).column).toBe('ready-to-merge');
      expect(
        await ctx.store.db
          .selectFrom('submission')
          .select(['author', 'commit_sha'])
          .where('column', '=', 'qa')
          .execute(),
      ).toEqual(pattern === 'default' ? [{ author: 'operator', commit_sha: A }] : []);
      await ctx.pr({ feedback: [first, { ...first, id: 'compat-return', postedAt: ctx.at() }] });
      await capture();
      const repair = await ctx.openTurn();
      await ctx.ack(WORKER, repair?.id ?? '');
      await ctx.submit(WORKER, repair?.id ?? '', A);
      await capture();
      const journal = (
        await ctx.store.db.selectFrom('event').selectAll().orderBy('id').execute()
      ).map((row) => ({ ...row, payload: JSON.parse(row.payload) as unknown }));
      const transcript = { checkpoints, journal };
      expect(transcript).toEqual(expectedCompatibility[pattern]);
    },
  );
});

describe('checksGate', () => {
  const GATED = { externalReview: true, checksGate: 'external-review' } as const;
  const ci = (state: 'pending' | 'failure' | 'cancelled' | 'success', minute?: number) => ({
    requiredChecks: [{ name: 'ci', state, completedAt: minute === undefined ? null : at(minute) }],
  });
  const approved = {
    reviews: [
      { reviewer: EXTERNAL, state: 'approved' as const, commitSha: A, submittedAt: at(30) },
    ],
    feedback: [
      {
        kind: 'review' as const,
        id: `r-${EXTERNAL}`,
        author: { login: EXTERNAL, type: 'user' as const },
        postedAt: at(30),
      },
    ],
  };
  const cancelRows = (ctx: Board) =>
    ctx.store.db
      .selectFrom('meta')
      .select(['key', 'value'])
      .where('key', 'like', 'checks-cancel:%')
      .execute();
  const cancelCount = async (ctx: Board) =>
    (await cancelRows(ctx)).map((row) => JSON.parse(row.value) as unknown);
  const summaries = async (ctx: Board) =>
    (await ctx.history()).events.map(({ summary }) => summary);
  const checkRows = async (ctx: Board) =>
    (await ctx.history()).events
      .filter((event) => event.kind === 'checks_changed')
      .map(({ summary }) => summary);
  const WAITING = 'Checks on o/r#7: 0/1 green, 1 pending; ci cancelled, waiting for a new run';
  const TURNED_RED = 'Checks on o/r#7: 1 failed: ci; ci cancelled, now counts as red';
  const RED_RETURN = {
    from: 'external-review',
    to: 'dev',
    reason: 'gate_broken',
    gate: ['checks_red'],
  };

  it('checksGate external-review: pending passes Dev, Review, Product Review and holds at External Review', async () => {
    const ctx = await started(GATED);
    await ctx.ack(WORKER, 'T1');
    await ctx.pr(ci('pending'));
    await ctx.submit(WORKER, 'T1', A);
    expect((await ctx.task()).column).toBe('review');
    await ctx.ack(REV, 'T2');
    await ctx.submit(REV, 'T2', A);
    await ctx.ack(COORD, 'T3');
    await ctx.submit(COORD, 'T3', A);
    expect((await ctx.task()).column).toBe('external-review');
    expect(await ctx.openTurn()).toBeNull();
    expect((await ctx.turns()).map((turn) => turn.column)).toEqual([
      'dev',
      'review',
      'product-review',
    ]);
    const why = await ctx.why();
    expect(why.waiting).toEqual([
      {
        reason: 'checks_pending',
        head: A,
        text: 'checks running, exit from external-review waits for green',
      },
    ]);
    expect(why.gates.find((gate) => gate.column === 'external-review')?.conditions).toContainEqual({
      condition: 'checks_green',
      state: 'waiting',
      reason: 'checks_pending',
    });

    await ctx.pr({ ...approved, ...ci('pending') });
    expect((await ctx.task()).column).toBe('external-review');
    await ctx.pr(ci('success'));
    expect((await ctx.task()).column).toBe('ready-to-merge');
  });

  it('checksGate external-review: green releases from External Review', async () => {
    const ctx = await pastProductReview(GATED);
    expect((await ctx.task()).column).toBe('external-review');
    await ctx.pr(approved);
    expect((await ctx.task()).column).toBe('ready-to-merge');
  });

  it('checksGate external-review: a review mark on head survives a red return', async () => {
    const ctx = await inReview(GATED);
    await ctx.ack(REV, 'T2');
    await ctx.submit(REV, 'T2', A);
    expect((await ctx.task()).column).toBe('product-review');
    await ctx.pr(ci('failure', 20));
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.moves()).at(-1)).toEqual({
      from: 'product-review',
      to: 'dev',
      reason: 'gate_broken',
      gate: ['checks_red'],
    });
    const why = await ctx.why();
    expect(why.gates.find((gate) => gate.column === 'dev')?.conditions).toContainEqual({
      condition: 'checks_not_red',
      state: 'failed',
      reason: 'checks_red',
    });
    await ctx.pr(ci('success', 25));
    const turn = await ctx.openTurn();
    await ctx.ack(WORKER, turn?.id ?? '');
    await expect(ctx.submit(WORKER, turn?.id ?? '', A)).resolves.toMatchObject({
      task: { column: 'product-review' },
    });
    expect((await ctx.turns()).map((entry) => entry.column)).toEqual([
      'dev',
      'review',
      'product-review',
      'dev',
      'product-review',
    ]);
  });

  it('checksGate external-review: a submit of the same head passes a skipped required check that had returned the task', async () => {
    const ctx = await inReview(GATED);
    await ctx.ack(REV, 'T2');
    await ctx.submit(REV, 'T2', A);
    await ctx.pr(ci('failure', 20));
    expect((await ctx.moves()).at(-1)).toEqual({
      from: 'product-review',
      to: 'dev',
      reason: 'gate_broken',
      gate: ['checks_red'],
    });
    const repair = await ctx.openTurn();
    expect(repair).toMatchObject({ column: 'dev' });
    // What an earlier release stored when it judged a skipped required check red.
    await ctx.store.db
      .updateTable('pr_snapshot')
      .set({ detail: sql<string>`json_set(detail, '$.requiredChecks[0].state', 'skipped')` })
      .execute();
    await ctx.ack(WORKER, repair?.id ?? '');
    await expect(ctx.submit(WORKER, repair?.id ?? '', A)).resolves.toMatchObject({
      task: { column: 'product-review' },
    });
    expect((await ctx.turns()).map((turn) => turn.column)).toEqual([
      'dev',
      'review',
      'product-review',
      'dev',
      'product-review',
    ]);
  });

  /** The task in `column` with no taken turn, under `checksGate`. */
  async function inColumn(column: CheckGateColumn, checksGate: CheckGateColumn): Promise<Board> {
    const options = { externalReview: true, checksGate };
    if (column === 'dev') return inDev(options);
    const ctx = await inReview(options);
    if (column === 'review') return ctx;
    await ctx.ack(REV, 'T2');
    await ctx.submit(REV, 'T2', A);
    if (column === 'product-review') return ctx;
    await ctx.ack(COORD, 'T3');
    await ctx.submit(COORD, 'T3', A);
    return ctx;
  }

  it.each(
    CHECKS_GATE_COLUMNS.flatMap((checksGate) =>
      CHECKS_GATE_COLUMNS.map((column) => ({ checksGate, column })),
    ),
  )('checksGate $checksGate: red returns to Dev from $column', async ({ checksGate, column }) => {
    const ctx = await inColumn(column, checksGate);
    expect((await ctx.task()).column).toBe(column);
    await ctx.pr(ci('failure', 20));
    expect((await ctx.task()).column).toBe('dev');
    if (column !== 'dev')
      expect((await ctx.moves()).at(-1)).toEqual({
        from: column,
        to: 'dev',
        reason: 'gate_broken',
        gate: ['checks_red'],
      });
  });

  it('checksGate external-review: red while a Review turn is taken returns after its submit', async () => {
    const ctx = await inReview(GATED);
    await ctx.ack(REV, 'T2');
    await ctx.pr(ci('failure', 20));
    expect((await ctx.task()).column).toBe('review');
    expect(await ctx.openTurn()).toMatchObject({ id: 'T2' });
    expect((await ctx.why()).waiting).toContainEqual({
      reason: 'checks_red',
      head: A,
      text: 'checks red',
    });

    await ctx.submit(REV, 'T2', A);
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.moves()).at(-1)).toEqual({
      from: 'review',
      to: 'dev',
      reason: 'gate_broken',
      gate: ['checks_red'],
    });
    expect(await ctx.openTurn()).toEqual(
      turnOf('dev', 'worker', 'dev: checks_red, no_submit_on_head'),
    );
  });

  it('checksGate external-review: a cancelled check turns red on the second complete poll after its sighting', async () => {
    const ctx = await pastProductReview(GATED);
    const before = (await ctx.moves()).length;
    const checksBefore = (await checkRows(ctx)).length;
    await ctx.pr(ci('cancelled', 40));
    expect((await ctx.task()).column).toBe('external-review');
    expect((await checkRows(ctx)).at(-1)).toBe(WAITING);
    expect((await ctx.why()).waiting).toEqual([
      {
        reason: 'checks_pending',
        head: A,
        text: 'checks running, exit from external-review waits for green',
      },
    ]);
    await ctx.github();
    expect((await ctx.task()).column).toBe('external-review');
    await ctx.github();
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.moves()).slice(before)).toEqual([RED_RETURN]);
    expect((await checkRows(ctx)).slice(checksBefore)).toEqual([WAITING, TURNED_RED]);
    const rows = await summaries(ctx);
    expect(rows[rows.indexOf(TURNED_RED) + 1]).toBe(
      'Moved external-review → dev: gate_broken (checks_red)',
    );
  });

  it('checksGate external-review: a cancel that turns red with another check change writes one row', async () => {
    const ctx = await pastProductReview(GATED);
    const before = (await ctx.moves()).length;
    const checks = (lint: 'pending' | 'success') => ({
      requiredChecks: [
        { name: 'ci', state: 'cancelled' as const, completedAt: at(40) },
        { name: 'lint', state: lint, completedAt: lint === 'pending' ? null : at(45) },
      ],
    });
    await ctx.pr(checks('pending'));
    await ctx.github();
    const rows = (await checkRows(ctx)).length;
    await ctx.pr(checks('success'));
    expect((await checkRows(ctx)).slice(rows)).toEqual([TURNED_RED]);
    expect((await ctx.moves()).slice(before)).toEqual([RED_RETURN]);
  });

  const run = (name: string, minute: number, polls: number) => ({
    name,
    completedAt: at(minute),
    polls,
  });
  const cancelled = (name: string, minute: number) => ({
    name,
    state: 'cancelled' as const,
    completedAt: at(minute),
  });
  // Each case's first poll sights a cancel; rows and moves are the ones after it.
  it.each([
    {
      name: 'optional check beside a green required one turns red with no row and no move',
      polls: [{ checks: [cancelled('lint', 40)] }, {}, {}],
      rows: [],
      moves: [],
      counts: [run('lint', 40, 2)],
    },
    {
      name: 'check counted with none required turns red with one row and a return to Dev',
      polls: [{ requiredChecks: [], checks: [cancelled('lint', 40)] }, {}, {}],
      rows: ['Checks on o/r#7: 1 failed: lint; lint cancelled, now counts as red'],
      moves: [RED_RETURN],
      counts: [run('lint', 40, 2)],
    },
    {
      name: 'optional run expiring while the required run of its name waits writes no row',
      polls: [
        {
          requiredChecks: [{ name: 'test', state: 'pending' as const, completedAt: null }],
          checks: [cancelled('test', 40)],
        },
        { requiredChecks: [cancelled('test', 50)] },
        {},
        {},
      ],
      rows: [
        'Checks on o/r#7: 0/1 green, 1 pending; test cancelled, waiting for a new run',
        'Checks on o/r#7: 1 failed: test; test cancelled, now counts as red',
      ],
      moves: [RED_RETURN],
      counts: [run('test', 50, 2), run('test', 40, 2)],
    },
    {
      name: 'run turning red while another run of its name waits',
      polls: [
        { requiredChecks: [cancelled('test', 40)] },
        { requiredChecks: [cancelled('test', 40), cancelled('test', 50)] },
        {},
      ],
      rows: [
        'Checks on o/r#7: 0/2 green, 2 pending; test cancelled, waiting for a new run',
        'Checks on o/r#7: 1 failed: test; test cancelled, now counts as red; test cancelled, waiting for a new run',
      ],
      moves: [RED_RETURN],
      counts: [run('test', 40, 2), run('test', 50, 1)],
    },
  ])('checksGate external-review: a cancelled $name', async (row) => {
    const ctx = await pastProductReview(GATED);
    const before = (await ctx.moves()).length;
    const [sighting, ...later] = row.polls;
    await ctx.pr(sighting);
    const sighted = (await checkRows(ctx)).length;
    for (const patch of later) await ctx.pr(patch);
    expect(await cancelCount(ctx)).toEqual([{ headSha: A, cancelled: row.counts }]);
    expect((await checkRows(ctx)).slice(sighted)).toEqual(row.rows);
    expect((await ctx.moves()).slice(before)).toEqual(row.moves);
  });

  it('checksGate external-review: a new run after a cancel keeps the task in place', async () => {
    const ctx = await pastProductReview(GATED);
    await ctx.pr(ci('cancelled', 40));
    await ctx.pr(ci('pending'));
    await ctx.github();
    await ctx.github();
    await ctx.pr(ci('success', 50));
    expect((await ctx.task()).column).toBe('external-review');
    expect((await ctx.moves()).filter((move) => move.to === 'dev')).toHaveLength(1);
    expect(await cancelRows(ctx)).toEqual([]);
    const rows = await checkRows(ctx);
    expect(rows.slice(rows.indexOf(WAITING))).toEqual([
      WAITING,
      'Checks on o/r#7: 0/1 green, 1 pending',
      'Checks on o/r#7: 1/1 green',
    ]);
    expect(rows.filter((row) => row.includes('failed') || row.includes('now counts'))).toEqual([]);
  });

  it('checksGate external-review: incomplete polls and demand reads do not count a cancel', async () => {
    const ctx = await pastProductReview(GATED);
    await ctx.pr(ci('cancelled', 40));
    await ctx.pr({}, false);
    await ctx.pr({}, false);
    expect((await ctx.task()).column).toBe('external-review');
    expect(await cancelCount(ctx)).toEqual([
      { headSha: A, cancelled: [{ name: 'ci', completedAt: at(40), polls: 0 }] },
    ]);
    await ctx.github();
    expect((await ctx.task()).column).toBe('external-review');
    await ctx.github();
    expect((await ctx.task()).column).toBe('dev');
  });

  it('checksGate external-review: a head change restarts the cancel count', async () => {
    const ctx = await pastProductReview(GATED);
    await ctx.pr(ci('cancelled', 40));
    await ctx.github();
    expect(await cancelCount(ctx)).toEqual([
      { headSha: A, cancelled: [{ name: 'ci', completedAt: at(40), polls: 1 }] },
    ]);
    await ctx.pr({ headSha: B, ...ci('cancelled', 45) });
    expect(await cancelCount(ctx)).toEqual([
      { headSha: B, cancelled: [{ name: 'ci', completedAt: at(45), polls: 0 }] },
    ]);
  });

  it.each([
    { name: 'without the key', options: {} },
    { name: 'with checksGate dev', options: { checksGate: 'dev' } as const },
  ])('$name a cancelled required check returns the task to Dev at once', async ({ options }) => {
    const ctx = await inReview(options);
    await ctx.pr(ci('cancelled', 20));
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.moves()).at(-1)).toMatchObject({ gate: ['checks_red'] });
    expect(await cancelRows(ctx)).toEqual([]);
    const rows = await checkRows(ctx);
    expect(rows.at(-1)).toBe('Checks on o/r#7: 1 failed: ci');
    expect(rows.filter((row) => row.includes('waiting for') || row.includes('now counts'))).toEqual(
      [],
    );
  });
});

const ruleItems = (ctx: Board) =>
  ctx.store.db
    .selectFrom('operator_item')
    .select(['id', 'item_key', 'text', 'cleared_at'])
    .where('item_key', 'like', 'review-rule:%')
    .orderBy('id')
    .execute();

/** The adapter's review-rule fixture of a head blocked while two code owners are requested. */
const awaiting = () =>
  JSON.parse(
    readFileSync(
      new URL(
        '../../../adapters/test/github/fixtures/review-rule/awaiting-code-owners.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ) as { facts: Partial<PrFacts>; reviewRule: PrReviewRule };

describe('approvalRule github-rules', () => {
  const RULED = { externalReview: true, approvalRule: 'github-rules' } as const;
  const HALF_HOUR = 30 * 60_000;
  const rule = (patch: Partial<PrReviewRule> = {}): PrReviewRule => ({
    reviewDecision: 'review_required',
    rule: {
      sources: ['ruleset'],
      approvals: 1,
      codeOwners: false,
      conversationResolution: true,
      requiredChecks: ['ci'],
    },
    ...patch,
  });
  const approved = {
    reviews: [
      { reviewer: EXTERNAL, state: 'approved' as const, commitSha: A, submittedAt: at(30) },
    ],
  };
  const ruleRows = (ctx: Board) =>
    ctx.store.db
      .selectFrom('meta')
      .select(['key', 'value'])
      .where('key', 'like', 'review-rule:%')
      .orderBy('key')
      .execute();
  const externalConditions = async (ctx: Board) =>
    (await ctx.why()).gates.find((gate) => gate.column === 'external-review')?.conditions;

  // The transition table: one read of the head under each state the task and its stored decision
  // can be in, and every pair of reads from External Review and from Ready to Merge. Every read
  // is a full read of the project's own source with the approval, except where it names a
  // reviewer's changes request.
  const run = (name: string, state: 'success' | 'pending') => ({
    name,
    state,
    completedAt: state === 'pending' ? null : at(29),
  });
  const READS = {
    clean: { facts: { mergeState: 'clean' } },
    'blocked, required checks met': { facts: { mergeState: 'blocked' } },
    'blocked, a required check pending': {
      facts: {
        mergeState: 'blocked',
        requiredChecks: [run('ci', 'success'), run('e2e', 'pending')],
        checks: [run('ci', 'success'), run('e2e', 'pending')],
      },
    },
    // The rule lists e2e and GitHub marks only ci required: another app's e2e run fills no slot.
    'blocked, a listed check missing': {
      facts: { mergeState: 'blocked', checks: [run('ci', 'success'), run('e2e', 'success')] },
      listed: ['ci', 'e2e'],
    },
    'blocked, an unresolved thread': {
      facts: { mergeState: 'blocked', reviewThreads: [{ resolved: false, id: 'PRRT_1' }] },
    },
    behind: { facts: { mergeState: 'behind' } },
    unknown: { facts: { mergeState: 'unknown' } },
    // A rule the token could not read, while GitHub has not computed the merge state.
    denied: { facts: { mergeState: 'unknown' }, denied: true },
    'changes requested by GitHub': {
      facts: { mergeState: 'blocked' },
      reviewDecision: 'changes_requested',
    },
    'changes requested by a reviewer': {
      facts: {
        mergeState: 'blocked',
        reviews: [
          { reviewer: EXTERNAL, state: 'changes_requested', commitSha: A, submittedAt: at(31) },
        ],
      },
    },
  } as const satisfies Record<
    string,
    {
      facts: Partial<PrFacts>;
      listed?: readonly string[];
      denied?: true;
      reviewDecision?: 'changes_requested';
    }
  >;
  type Read = keyof typeof READS;
  type State =
    | 'external-review/none'
    | 'external-review/blocked'
    | 'external-review/satisfied'
    | 'ready-to-merge/satisfied'
    | 'dev/blocked';
  type Outcome = {
    /** The stored decision after the read. */
    stored: 'none' | 'satisfied' | 'blocked';
    /** The column after the read; a move is one move. */
    column: 'dev' | 'external-review' | 'ready-to-merge';
    /** The `--why` waiting reasons. */
    waiting: string[];
    /** External Review's review rule condition: its reason, or met. */
    rule: string;
    /** Whether the 30-minute clock runs, and so whether an item is open 30 minutes later. */
    clock: boolean;
  };
  const outcome = (
    stored: Outcome['stored'],
    column: Outcome['column'],
    waiting: string[],
    rule: string,
    clock = false,
  ): Outcome => ({ stored, column, waiting, rule, clock });
  const ER = 'external-review';
  const RTM = 'ready-to-merge';
  const DEV = 'dev';
  const BLOCKED = 'review_rule_blocked';
  const PENDING = 'checks_pending';
  const UNKNOWN = 'merge_state_unknown';
  const UNREADABLE = 'review_rule_unreadable';
  const CHANGES = 'changes_requested';
  const THREADS = 'unresolved_threads';
  // Rows: the state before the read. Only GitHub's answer (clean, or blocked with the required
  // checks met) changes the stored decision; every other read keeps it and holds the task, except
  // a block on unresolved threads, which returns it to Dev. The clock runs only on an undecided
  // answer for a head with no decision.
  const TRANSITIONS: Record<State, Record<Read, Outcome>> = {
    'external-review/none': {
      clean: outcome('satisfied', RTM, [], 'met'),
      'blocked, required checks met': outcome('blocked', ER, [BLOCKED], BLOCKED),
      'blocked, a required check pending': outcome('none', ER, [PENDING], PENDING),
      'blocked, a listed check missing': outcome('none', ER, [PENDING], PENDING),
      'blocked, an unresolved thread': outcome('blocked', DEV, [], THREADS),
      behind: outcome('none', ER, [UNKNOWN], UNKNOWN, true),
      unknown: outcome('none', ER, [UNKNOWN], UNKNOWN, true),
      denied: outcome('none', ER, [UNREADABLE], UNREADABLE, true),
      'changes requested by GitHub': outcome('none', ER, [CHANGES], 'met'),
      'changes requested by a reviewer': outcome('none', ER, [CHANGES], 'met'),
    },
    'external-review/blocked': {
      clean: outcome('satisfied', RTM, [], 'met'),
      'blocked, required checks met': outcome('blocked', ER, [BLOCKED], BLOCKED),
      'blocked, a required check pending': outcome('blocked', ER, [PENDING], PENDING),
      'blocked, a listed check missing': outcome('blocked', ER, [PENDING], PENDING),
      'blocked, an unresolved thread': outcome('blocked', DEV, [], THREADS),
      behind: outcome('blocked', ER, [UNKNOWN], UNKNOWN),
      unknown: outcome('blocked', ER, [UNKNOWN], UNKNOWN),
      denied: outcome('blocked', ER, [UNREADABLE], UNREADABLE),
      'changes requested by GitHub': outcome('blocked', ER, [CHANGES], 'met'),
      'changes requested by a reviewer': outcome('blocked', ER, [CHANGES], 'met'),
    },
    // Back from Ready to Merge on a changes request, the satisfied decision kept.
    'external-review/satisfied': {
      clean: outcome('satisfied', RTM, [], 'met'),
      'blocked, required checks met': outcome('blocked', ER, [BLOCKED], BLOCKED),
      'blocked, a required check pending': outcome('satisfied', ER, [PENDING], PENDING),
      'blocked, a listed check missing': outcome('satisfied', ER, [PENDING], PENDING),
      'blocked, an unresolved thread': outcome('blocked', DEV, [], THREADS),
      behind: outcome('satisfied', ER, [UNKNOWN], UNKNOWN),
      unknown: outcome('satisfied', ER, [UNKNOWN], UNKNOWN),
      denied: outcome('satisfied', ER, [UNREADABLE], UNREADABLE),
      'changes requested by GitHub': outcome('satisfied', ER, [CHANGES], 'met'),
      'changes requested by a reviewer': outcome('satisfied', ER, [CHANGES], 'met'),
    },
    'ready-to-merge/satisfied': {
      clean: outcome('satisfied', RTM, [], 'met'),
      'blocked, required checks met': outcome('blocked', ER, [BLOCKED], BLOCKED),
      'blocked, a required check pending': outcome('satisfied', RTM, [PENDING], PENDING),
      'blocked, a listed check missing': outcome('satisfied', RTM, [PENDING], PENDING),
      // Unresolved threads at Ready to Merge are Dev's, as without the key.
      'blocked, an unresolved thread': outcome('blocked', DEV, [], THREADS),
      behind: outcome('satisfied', RTM, [UNKNOWN], UNKNOWN),
      unknown: outcome('satisfied', RTM, [UNKNOWN], UNKNOWN),
      denied: outcome('satisfied', RTM, [UNREADABLE], UNREADABLE),
      'changes requested by GitHub': outcome('satisfied', ER, [CHANGES], 'met'),
      'changes requested by a reviewer': outcome('satisfied', ER, [CHANGES], 'met'),
    },
    // Back in Dev without a submit on the head, where only Dev's own waits show.
    'dev/blocked': {
      clean: outcome('satisfied', DEV, [], 'met'),
      'blocked, required checks met': outcome('blocked', DEV, [], BLOCKED),
      'blocked, a required check pending': outcome('blocked', DEV, [PENDING], PENDING),
      'blocked, a listed check missing': outcome('blocked', DEV, [], PENDING),
      'blocked, an unresolved thread': outcome('blocked', DEV, [], THREADS),
      behind: outcome('blocked', DEV, [], UNKNOWN),
      unknown: outcome('blocked', DEV, [], UNKNOWN),
      denied: outcome('blocked', DEV, [], UNREADABLE),
      'changes requested by GitHub': outcome('blocked', DEV, [], 'met'),
      'changes requested by a reviewer': outcome('blocked', DEV, [], 'met'),
    },
  };
  const NAMES = Object.keys(READS) as Read[];
  it.each(
    ([ER, RTM] as const).flatMap((start) =>
      NAMES.flatMap((previous) => NAMES.map((current) => ({ start, previous, current }))),
    ),
  )('in $start: $previous, then $current', async ({ start, previous, current }) => {
    const ctx = await pastProductReview(RULED);
    if (start === RTM) await ctx.rulePr({ ...approved, mergeState: 'clean' }, rule());
    expect((await ctx.task()).column).toBe(start);
    let state: keyof typeof TRANSITIONS = start === RTM ? `${RTM}/satisfied` : `${ER}/none`;
    const steps: Outcome[] = [];
    for (const name of [previous, current]) {
      const read: (typeof READS)[Read] & {
        listed?: readonly string[];
        denied?: true;
        reviewDecision?: 'changes_requested';
      } = READS[name];
      const want = TRANSITIONS[state][name];
      const moves = (await ctx.moves()).length;
      await ctx.rulePr(
        {
          ...approved,
          requiredChecks: [run('ci', 'success')],
          checks: [run('ci', 'success')],
          reviewThreads: [],
          ...read.facts,
        },
        rule({
          ...(read.reviewDecision === undefined ? {} : { reviewDecision: read.reviewDecision }),
          rule:
            read.denied === true
              ? null
              : {
                  sources: ['ruleset'],
                  approvals: 1,
                  codeOwners: false,
                  conversationResolution: true,
                  requiredChecks: [...(read.listed ?? ['ci'])],
                },
        }),
      );
      const [row] = await ruleRows(ctx);
      const stored = JSON.parse(row?.value ?? '{}') as {
        decision: 'satisfied' | 'blocked' | null;
        undecidedSince: string | null;
      };
      const condition = (await externalConditions(ctx))?.find(
        (entry) => entry.condition === 'review_rule_satisfied',
      );
      expect({
        stored: stored.decision ?? 'none',
        column: (await ctx.task()).column,
        moved: (await ctx.moves()).length - moves,
        waiting: (await ctx.why()).waiting?.map((entry) => entry.reason) ?? [],
        rule: condition?.reason ?? condition?.state,
        clock: stored.undecidedSince !== null,
      }).toEqual({ ...want, moved: state.startsWith(`${want.column}/`) ? 0 : 1 });
      ctx.wait(HALF_HOUR);
      await ctx.tick();
      const open = (await ruleItems(ctx)).filter((item) => item.cleared_at === null);
      // An undecided head raises an item after 30 minutes; a blocked one at once.
      expect(open).toHaveLength(
        want.column === ER && (want.clock || want.rule === BLOCKED) ? 1 : 0,
      );
      steps.push(want);
      state = `${want.column}/${want.stored}` as keyof typeof TRANSITIONS;
    }
    // The open item names the current cause GitHub left undecided: a rule the token could not
    // read, or the merge state, even when the stretch started on the other one.
    const last = steps.at(-1);
    if (last?.clock === true && last.column === ER) {
      const open = (await ruleItems(ctx)).filter((item) => item.cleared_at === null);
      expect(open.at(-1)?.text).toContain(
        current === 'denied'
          ? 'The GitHub review rule for the base branch of o/r#7 could not be read'
          : 'GitHub has not decided the review rule of o/r#7',
      );
    }
  });

  it('waits on GitHub until the first full read of the head and drops the decision on a new head', async () => {
    const ctx = await pastProductReview(RULED);
    await ctx.pr(approved);
    expect((await ctx.task()).column).toBe('external-review');
    expect((await ctx.why()).waiting).toEqual([
      {
        reason: 'merge_state_unknown',
        head: A,
        text: 'GitHub has not computed the merge state yet',
      },
    ]);
    await ctx.rulePr({ mergeState: 'blocked' }, rule());
    expect((await externalConditions(ctx))?.at(-1)).toEqual({
      condition: 'review_rule_satisfied',
      state: 'failed',
      reason: 'review_rule_blocked',
    });
    await ctx.rulePr({ headSha: B, mergeState: 'unknown' }, rule());
    const [row] = await ruleRows(ctx);
    expect(JSON.parse(row?.value ?? '{}')).toMatchObject({ headSha: B, decision: null });
    expect((await externalConditions(ctx))?.at(-1)).toEqual({
      condition: 'review_rule_satisfied',
      state: 'waiting',
      reason: 'merge_state_unknown',
    });
  });

  it.each(['clean', 'unknown'] as const)(
    'a rule the token could not read leaves the head undecided on a merge state %s',
    async (mergeState) => {
      const ctx = await pastProductReview(RULED);
      await ctx.rulePr({ ...approved, mergeState }, rule({ rule: null }));
      expect((await ctx.task()).column).toBe('external-review');
      expect((await ctx.why()).waiting).toEqual([
        {
          reason: 'review_rule_unreadable',
          head: A,
          text: 'the GitHub review rule for the base branch could not be read',
        },
      ]);
      const [row] = await ruleRows(ctx);
      expect(JSON.parse(row?.value ?? '{}')).toMatchObject({ decision: null, rule: null });
      await ctx.rulePr({ mergeState: 'clean' }, rule());
      expect((await ctx.task()).column).toBe('ready-to-merge');
    },
  );

  const THREAD_URL = 'https://github.com/o/r/pull/7#discussion_r1';
  const openThread = { resolved: false, id: 'PRRT_1', url: THREAD_URL };
  it.each([{}, { rtmThreads: false }, { externalOrchestrator: 'coord' }])(
    'returns to Dev with the threads listed when GitHub blocks on unresolved threads, %j',
    async (options) => {
      const ctx = await pastProductReview({ ...RULED, ...options });
      expect((await ctx.task()).column).toBe('external-review');
      const reviewTurns = async () =>
        (await ctx.turns()).filter((turn) => turn.column === 'review').length;
      const before = await reviewTurns();
      await ctx.rulePr({ ...approved, mergeState: 'blocked', reviewThreads: [openThread] }, rule());
      expect((await ctx.task()).column).toBe('dev');
      expect((await ctx.moves()).at(-1)).toEqual({
        from: 'external-review',
        to: 'dev',
        reason: 'gate_broken',
        gate: ['unresolved_threads'],
      });
      const turn = await ctx.openTurn();
      expect(turn?.reason).toBe('dev: unresolved_threads, no_submit_on_head');
      expect((await ctx.why()).turn?.threads).toEqual([
        { id: 'PRRT_1', url: THREAD_URL, outdated: false },
      ]);
      expect(await ruleItems(ctx)).toEqual([]);

      await ctx.ack(WORKER, turn?.id ?? '');
      await ctx.rulePr(
        { mergeState: 'clean', reviewThreads: [{ ...openThread, resolved: true }] },
        rule(),
      );
      await expect(ctx.submit(WORKER, turn?.id ?? '', A)).resolves.toMatchObject({
        status: 'confirmed',
      });
      expect((await ctx.task()).column).toBe('ready-to-merge');
      expect((await ctx.moves()).slice(-4).map((move) => move.reason)).toEqual([
        'gate_passed',
        'gate_passed',
        'gate_passed',
        'gate_passed',
      ]);
      expect(await reviewTurns()).toBe(before);
    },
  );

  it('raises one item at once for a head GitHub blocks with every thread resolved', async () => {
    const ctx = await pastProductReview(RULED);
    await ctx.rulePr({ ...approved, mergeState: 'blocked' }, rule());
    const rows = await ruleRows(ctx);
    await ctx.tick();
    // The item writes nothing to the stored read.
    expect(await ruleRows(ctx)).toEqual(rows);
    const [item, ...rest] = await ruleItems(ctx);
    expect(rest).toEqual([]);
    expect(item?.item_key).toBe(`review-rule:${String((await ctx.task()).id)}:o/r#7:${A}`);
    expect(item?.cleared_at).toBeNull();
    expect(item?.text).toContain(
      `${KEY}: GitHub's branch rules block the merge of o/r#7 on ${A.slice(0, 7)} and the Board cannot tell why (`,
    );
    expect(item?.text).not.toContain('the approval in place');
    for (const raw of [
      'mergeStateStatus=BLOCKED',
      'mergeable=MERGEABLE',
      'reviewDecision=REVIEW_REQUIRED',
    ])
      expect(item?.text).toContain(raw);
    // A same-head read with a new raw value updates the same item's text.
    await ctx.rulePr({ mergeState: 'blocked' }, rule({ reviewDecision: 'approved' }));
    await ctx.tick();
    const [same, ...more] = await ruleItems(ctx);
    expect(more).toEqual([]);
    expect(same?.id).toBe(item?.id);
    expect(same?.cleared_at).toBeNull();
    expect(same?.text).toContain('reviewDecision=APPROVED');
    await ctx.rulePr({ mergeState: 'clean' }, rule());
    await ctx.tick();
    expect((await ctx.task()).column).toBe('ready-to-merge');
    expect((await ruleItems(ctx)).map((entry) => entry.cleared_at === null)).toEqual([false]);
  });

  it("a head GitHub blocks while the fixture's code owners are requested waits for them with no item", async () => {
    const f = awaiting();
    const ctx = await pastProductReview(RULED);
    await ctx.rulePr(f.facts, f.reviewRule);
    expect((await ctx.task()).column).toBe('external-review');
    expect((await externalConditions(ctx))?.at(-1)).toEqual({
      condition: 'review_rule_satisfied',
      state: 'failed',
      reason: 'awaiting_required_reviewers',
    });
    const why = await ctx.why();
    expect(why.waiting).toEqual([
      {
        reason: 'awaiting_required_reviewers',
        head: A,
        text: 'awaiting required reviewers: owner-a, web-owners',
        reviewers: ['owner-a', 'web-owners'],
      },
    ]);
    // The card reads the same list as --why.
    expect((await ctx.status()).awaitedReviewers).toEqual(why.waiting?.[0]?.reviewers);
    expect((await ctx.status()).awaitedReviewers).toEqual(['owner-a', 'web-owners']);
    await ctx.tick();
    expect(await ruleItems(ctx)).toEqual([]);
    ctx.wait(HALF_HOUR);
    await ctx.tick();
    expect(await ruleItems(ctx)).toEqual([]);
  });

  // Which pending requests a required review can come from, by the rule the read carries.
  const ruleWith = (patch: Partial<NonNullable<PrReviewRule['rule']>>) => {
    const base = rule();
    return base.rule === null ? base : { ...base, rule: { ...base.rule, ...patch } };
  };
  it.each<{
    name: string;
    reviewRule: PrReviewRule;
    reviewRequests: PrFacts['reviewRequests'];
    reason: GateReason;
    awaited?: string[];
  }>([
    {
      name: 'no approvals and no code owners, a request not as code owner',
      reviewRule: ruleWith({ approvals: 0, codeOwners: false }),
      reviewRequests: [{ kind: 'user', id: 'dana', asCodeOwner: false }],
      reason: 'review_rule_blocked',
    },
    {
      // GitHub requests a code owner on its own even when the rule needs no review.
      name: 'no approvals and no code owners, a code owner request',
      reviewRule: ruleWith({ approvals: 0, codeOwners: false }),
      reviewRequests: [{ kind: 'user', id: 'owner-a', asCodeOwner: true }],
      reason: 'review_rule_blocked',
    },
    {
      name: 'code owners required, only a bot requested',
      reviewRule: ruleWith({ codeOwners: true }),
      reviewRequests: [{ kind: 'bot', id: 'review-bot', asCodeOwner: true }],
      reason: 'review_rule_blocked',
    },
    {
      name: 'two approvals required and one given, a request not as code owner',
      reviewRule: ruleWith({ approvals: 2 }),
      reviewRequests: [{ kind: 'user', id: 'dana', asCodeOwner: false }],
      reason: 'awaiting_required_reviewers',
      awaited: ['dana'],
    },
    {
      // Another approval from the reviewer whose approval counts still counts as one.
      name: 'two approvals required and one given, only its reviewer re-requested',
      reviewRule: ruleWith({ approvals: 2 }),
      reviewRequests: [{ kind: 'user', id: EXTERNAL, asCodeOwner: false }],
      reason: 'review_rule_blocked',
    },
    {
      // The approval in place meets the rule, so another reviewer cannot unblock the merge.
      name: 'one approval required and given, a request not as code owner',
      reviewRule: rule(),
      reviewRequests: [{ kind: 'user', id: 'dana', asCodeOwner: false }],
      reason: 'review_rule_blocked',
    },
    {
      // The code owner team the token cannot see is dropped; only a courtesy request is left.
      name: 'one approval given and code owners required, only a request not as code owner',
      reviewRule: ruleWith({ codeOwners: true }),
      reviewRequests: [{ kind: 'user', id: 'dana', asCodeOwner: false }],
      reason: 'review_rule_blocked',
    },
    {
      name: 'one approval given and code owners required, a code owner request',
      reviewRule: ruleWith({ codeOwners: true }),
      reviewRequests: [
        { kind: 'user', id: 'dana', asCodeOwner: false },
        { kind: 'user', id: 'owner-a', asCodeOwner: true },
      ],
      reason: 'awaiting_required_reviewers',
      awaited: ['owner-a'],
    },
  ])('a blocked head under $name gives $reason', async (entry) => {
    const ctx = await pastProductReview(RULED);
    await ctx.rulePr(
      { ...approved, mergeState: 'blocked', reviewRequests: entry.reviewRequests },
      entry.reviewRule,
    );
    expect((await externalConditions(ctx))?.at(-1)?.reason).toBe(entry.reason);
    expect((await ctx.status()).awaitedReviewers).toEqual(entry.awaited);
    await ctx.tick();
    expect(await ruleItems(ctx)).toHaveLength(entry.awaited === undefined ? 1 : 0);
  });

  it('under any-approval the fixture read waits for no reviewer', async () => {
    const f = awaiting();
    const ctx = await pastProductReview({ externalReview: true });
    await ctx.pr(f.facts);
    expect((await ctx.why()).waiting ?? []).not.toContainEqual(
      expect.objectContaining({ reason: 'awaiting_required_reviewers' }),
    );
    expect((await ctx.status()).awaitedReviewers).toBeUndefined();
  });

  it('a Ready to Merge task goes back to External Review to wait for the requested reviewers', async () => {
    const f = awaiting();
    const ctx = await pastProductReview(RULED);
    await ctx.rulePr({ ...approved, mergeState: 'clean' }, rule());
    expect((await ctx.task()).column).toBe('ready-to-merge');
    await ctx.rulePr(f.facts, f.reviewRule);
    expect((await ctx.task()).column).toBe('external-review');
    expect((await ctx.moves()).at(-1)).toMatchObject({
      from: 'ready-to-merge',
      to: 'external-review',
      gate: ['awaiting_required_reviewers'],
    });
  });

  it('a code owner approval and an unblocked merge move the task on with no item', async () => {
    const f = awaiting();
    const ctx = await pastProductReview(RULED);
    await ctx.rulePr(f.facts, f.reviewRule);
    expect((await ctx.status()).awaitedReviewers).toEqual(['owner-a', 'web-owners']);
    await ctx.rulePr(
      {
        ...f.facts,
        reviews: [
          ...(f.facts.reviews ?? []),
          { reviewer: 'owner-a', state: 'approved', commitSha: A, submittedAt: at(31) },
        ],
        reviewRequests: [{ kind: 'team', id: 'web-owners', asCodeOwner: true }],
        mergeState: 'unknown',
        mergeable: 'unknown',
      },
      f.reviewRule,
    );
    expect((await externalConditions(ctx))?.at(-1)).toEqual({
      condition: 'review_rule_satisfied',
      state: 'waiting',
      reason: 'merge_state_unknown',
    });
    await ctx.tick();
    expect(await ruleItems(ctx)).toEqual([]);
    expect((await ctx.status()).awaitedReviewers).toBeUndefined();
    await ctx.rulePr({ mergeState: 'clean', mergeable: 'mergeable' }, f.reviewRule);
    await ctx.tick();
    expect((await ctx.task()).column).toBe('ready-to-merge');
    expect((await ctx.moves()).at(-1)?.['reason']).toBe('gate_passed');
    expect(await ruleItems(ctx)).toEqual([]);
    expect((await ctx.status()).awaitedReviewers).toBeUndefined();
  });

  it('a blocked read with no request left raises the cause-unknown item until the merge unblocks', async () => {
    const f = awaiting();
    const ctx = await pastProductReview(RULED);
    await ctx.rulePr(f.facts, f.reviewRule);
    await ctx.rulePr({ ...f.facts, reviewRequests: [] }, f.reviewRule);
    await ctx.tick();
    expect((await ruleItems(ctx)).map((entry) => entry.cleared_at === null)).toEqual([true]);
    await ctx.rulePr({ mergeState: 'clean' }, f.reviewRule);
    await ctx.tick();
    expect((await ruleItems(ctx)).map((entry) => entry.cleared_at === null)).toEqual([false]);
    expect((await ctx.task()).column).toBe('ready-to-merge');
  });

  // A closed item stays closed for the rest of its stretch; the next stretch on the head raises a
  // new item. `wait` is how long a read takes to raise: at once when blocked, 30 minutes undecided.
  const checked = (state: 'success' | 'pending') => ({ requiredChecks: [run('ci', state)] });
  it.each<{
    name: string;
    first: Partial<PrFacts>;
    wait: number;
    between: (ctx: Board) => Promise<void>;
    again: Partial<PrFacts>;
    open: boolean[];
  }>([
    {
      name: 'a blocked head read blocked again keeps it closed',
      first: { mergeState: 'blocked' },
      wait: 0,
      between: async () => {},
      again: { mergeState: 'blocked' },
      open: [false],
    },
    {
      name: 'a blocked head read clean, then blocked again, raises a new item',
      first: { mergeState: 'blocked' },
      wait: 0,
      between: async (ctx) => {
        await ctx.rulePr({ mergeState: 'clean' }, rule());
        expect((await ctx.task()).column).toBe('ready-to-merge');
      },
      again: { mergeState: 'blocked' },
      open: [false, true],
    },
    {
      name: 'a blocked head back from Dev after unresolved threads raises a new item',
      first: { mergeState: 'blocked' },
      wait: 0,
      between: async (ctx) => {
        await ctx.rulePr({ mergeState: 'blocked', reviewThreads: [openThread] }, rule());
        expect((await ctx.task()).column).toBe('dev');
        const turn = await ctx.openTurn();
        await ctx.ack(WORKER, turn?.id ?? '');
        await ctx.rulePr(
          { mergeState: 'blocked', reviewThreads: [{ ...openThread, resolved: true }] },
          rule(),
        );
        await ctx.submit(WORKER, turn?.id ?? '', A);
        expect((await ctx.task()).column).toBe('external-review');
      },
      again: { mergeState: 'blocked' },
      open: [false, true],
    },
    {
      name: 'an undecided head whose clock a check rerun stopped raises a new item 30 minutes later',
      first: { mergeState: 'behind', ...checked('success') },
      wait: HALF_HOUR,
      between: (ctx) => ctx.rulePr({ mergeState: 'blocked', ...checked('pending') }, rule()),
      again: { mergeState: 'behind', ...checked('success') },
      open: [false, true],
    },
  ])('a closed review-rule item: $name', async ({ first, wait, between, again, open }) => {
    const ctx = await pastProductReview(RULED);
    await ctx.rulePr({ ...approved, ...first }, rule());
    ctx.wait(wait);
    await ctx.tick();
    const [item, ...rest] = await ruleItems(ctx);
    expect(rest).toEqual([]);
    expect(item?.cleared_at).toBeNull();
    await ctx.closeItem(`I${String(item?.id)}`);
    await between(ctx);
    await ctx.rulePr(again, rule());
    expect((await ctx.task()).column).toBe('external-review');
    ctx.wait(wait);
    await ctx.tick();
    const items = await ruleItems(ctx);
    expect(items.map((entry) => entry.cleared_at === null)).toEqual(open);
    expect(new Set(items.map((entry) => entry.item_key))).toEqual(new Set([item?.item_key]));
  });

  it.each([
    { name: 'without the external approval', reviews: {}, options: {} },
    {
      name: 'when External Review has an orchestrator',
      reviews: approved,
      options: { externalOrchestrator: 'coord' },
    },
  ])('raises no item for a blocked head $name', async ({ reviews, options }) => {
    const ctx = await pastProductReview({ ...RULED, ...options });
    await ctx.rulePr({ ...reviews, mergeState: 'blocked' }, rule());
    ctx.wait(HALF_HOUR);
    await ctx.tick();
    expect(await ruleItems(ctx)).toEqual([]);
    expect((await ctx.task()).column).toBe('external-review');
    // A bound External Review's executor holds its turn, opened on entry, instead.
    expect((await ctx.openTurn())?.column ?? null).toBe(
      'externalOrchestrator' in options ? 'external-review' : null,
    );
    expect((await ctx.why()).waiting?.map((entry) => entry.reason)).toContain(
      'review_rule_blocked',
    );
  });

  it('names changes requested by GitHub after the external comment is handled', async () => {
    const ctx = await pastProductReview(RULED);
    await ctx.rulePr(
      { ...approved, mergeState: 'blocked' },
      rule({ reviewDecision: 'changes_requested' }),
    );
    expect((await ctx.task()).column).toBe('external-review');
    expect((await ctx.why()).waiting).toEqual([
      { reason: 'changes_requested', head: A, text: 'changes requested' },
    ]);
    expect((await externalConditions(ctx))?.[0]).toEqual({
      condition: 'approved',
      state: 'failed',
      reason: 'changes_requested',
    });
  });

  it('raises one item for a head left undecided for 30 minutes, keeps it raised and clears it on a decision', async () => {
    const ctx = await pastProductReview(RULED);
    await ctx.rulePr({ ...approved, mergeState: 'unknown' }, rule());
    ctx.wait(HALF_HOUR - 2 * 60_000);
    await ctx.tick();
    expect(await ruleItems(ctx)).toEqual([]);
    ctx.wait(60_000);
    await ctx.tick();
    const [item, ...rest] = await ruleItems(ctx);
    expect(rest).toEqual([]);
    expect(item?.item_key).toBe(`review-rule:${String((await ctx.task()).id)}:o/r#7:${A}`);
    expect(item?.cleared_at).toBeNull();
    // The clock counts undecided time on the head, which can start before External Review.
    expect(item?.text).toContain(
      `${KEY}: GitHub has not decided the review rule of o/r#7 on ${A.slice(0, 7)}: undecided for 30 minutes on this head (`,
    );
    for (const raw of [
      'mergeStateStatus=UNKNOWN',
      'mergeable=MERGEABLE',
      'reviewDecision=REVIEW_REQUIRED',
    ])
      expect(item?.text).toContain(raw);
    await ctx.rulePr({ mergeState: 'unknown' }, rule({ reviewDecision: 'approved' }));
    ctx.restart();
    await ctx.tick();
    expect(await ruleItems(ctx)).toEqual([item]);
    expect((await ctx.task()).column).toBe('external-review');

    await ctx.rulePr({ mergeState: 'clean' }, rule({ reviewDecision: 'approved' }));
    expect((await ctx.task()).column).toBe('ready-to-merge');
    expect((await ruleItems(ctx)).map((entry) => entry.cleared_at === null)).toEqual([false]);
  });

  it('two tasks on one PR each get an item naming their own task, kept on the next reconcile', async () => {
    const ctx = await pastProductReview(RULED);
    /** A copy of `row` for an insert, without its generated id. */
    const withoutId = <T extends { id: number }>(row: T): Omit<T, 'id'> => {
      const copy: Partial<T> = { ...row };
      delete copy.id;
      return copy as Omit<T, 'id'>;
    };
    const first = await ctx.task();
    const second = await ctx.store.db
      .insertInto('task')
      .values({ ...withoutId(first), key: 'o/r#10', tracker_id: null })
      .returning('id')
      .executeTakeFirstOrThrow();
    const link = await ctx.store.db
      .selectFrom('link')
      .selectAll()
      .where('task_id', '=', first.id)
      .where('entity', '=', 'pr')
      .executeTakeFirstOrThrow();
    await ctx.store.db
      .insertInto('link')
      .values({ ...withoutId(link), task_id: second.id })
      .execute();
    // The reviewers' marks on the head, so the second task also stays in External Review.
    for (const submission of await ctx.store.db
      .selectFrom('submission')
      .selectAll()
      .where('task_id', '=', first.id)
      .execute())
      await ctx.store.db
        .insertInto('submission')
        .values({ ...withoutId(submission), task_id: second.id })
        .execute();
    await ctx.rulePr({ ...approved, mergeState: 'behind' }, rule());
    ctx.wait(HALF_HOUR);
    await ctx.tick();
    const items = await ruleItems(ctx);
    expect(items.map((item) => item.item_key)).toEqual([
      `review-rule:${String(first.id)}:o/r#7:${A}`,
      `review-rule:${String(second.id)}:o/r#7:${A}`,
    ]);
    expect(items.map((item) => item.text.split(':')[0])).toEqual([KEY, 'o/r#10']);
    expect(items[1]?.text.slice('o/r#10'.length)).toBe(items[0]?.text.slice(KEY.length));
    await ctx.tick();
    expect(await ruleItems(ctx)).toEqual(items);
  });

  // A manual link refreshes the snapshot with a lowercase slug and the next poll can bring back
  // the mixed case: the item stays one, and a closed one stays closed for the rest of its stretch.
  it.each([
    { first: 'o/r', later: 'o/r' },
    { first: 'O/R', later: 'o/r' },
    { first: 'o/r', later: 'O/R' },
  ])(
    'keeps one item, and a closed item closed for the rest of its stretch, from repo $first to $later',
    async ({ first: from, later }) => {
      const ctx = await pastProductReview(RULED);
      const behind = { repo: later, mergeState: 'behind' as const, ...checked('success') };
      await ctx.rulePr({ ...approved, ...behind, repo: from }, rule());
      ctx.wait(HALF_HOUR);
      await ctx.tick();
      const [first, ...rest] = await ruleItems(ctx);
      expect(rest).toEqual([]);
      expect(first?.item_key).toBe(`review-rule:${String((await ctx.task()).id)}:o/r#7:${A}`);
      await ctx.rulePr(behind, rule());
      await ctx.tick();
      expect(await ruleItems(ctx)).toEqual([first]);
      await ctx.closeItem(`I${String(first?.id)}`);
      await ctx.rulePr(behind, rule());
      ctx.wait(HALF_HOUR);
      await ctx.tick();
      expect((await ruleItems(ctx)).map((entry) => entry.cleared_at === null)).toEqual([false]);
    },
  );

  it('a return to External Review on the same head keeps the clock that ran outside it', async () => {
    const ctx = await pastProductReview(RULED);
    await ctx.rulePr({ ...approved, mergeState: 'behind' }, rule());
    ctx.wait(HALF_HOUR);
    await ctx.tick();
    const [first] = await ruleItems(ctx);
    await ctx.move('dev');
    await ctx.tick();
    expect((await ruleItems(ctx)).map((entry) => entry.cleared_at === null)).toEqual([false]);
    await ctx.ack(WORKER, 'T4');
    await ctx.submit(WORKER, 'T4', A);
    expect((await ctx.task()).column).toBe('external-review');
    await ctx.tick();
    const items = await ruleItems(ctx);
    expect(items.map((entry) => entry.cleared_at === null)).toEqual([false, true]);
    expect(items[1]?.text).toBe(first?.text);
  });

  it.each([
    {
      name: 'a draft',
      patch: { draft: true, mergeState: 'draft' },
      review: rule(),
      column: 'dev',
      gate: ['pr_draft'],
    },
    {
      name: 'a draft with a merge state GitHub has not computed',
      patch: { draft: true, mergeState: 'unknown' },
      review: rule(),
      column: 'dev',
      gate: ['pr_draft'],
    },
    {
      name: 'a conflict',
      patch: { mergeable: 'conflicting', mergeState: 'dirty' },
      review: rule(),
      column: 'dev',
      gate: ['conflict'],
    },
    {
      name: 'a conflict with a merge state GitHub has not computed',
      patch: { mergeable: 'conflicting', mergeState: 'unknown' },
      review: rule(),
      column: 'dev',
      gate: ['conflict'],
    },
  ] satisfies {
    name: string;
    patch: Partial<PrFacts>;
    review: PrReviewRule;
    column: ColumnId;
    gate: string[];
  }[])('$name raises no item after 30 minutes', async ({ patch, review, column, gate }) => {
    const ctx = await pastProductReview(RULED);
    await ctx.rulePr({ ...approved, ...patch }, review);
    expect((await ctx.task()).column).toBe(column);
    expect((await ctx.moves()).at(-1)).toMatchObject({ to: 'dev', gate });
    ctx.wait(HALF_HOUR);
    await ctx.tick();
    await ctx.rulePr({ ...patch }, review);
    ctx.wait(HALF_HOUR);
    await ctx.tick();
    expect(await ruleItems(ctx)).toEqual([]);
    const [row] = await ruleRows(ctx);
    expect(JSON.parse(row?.value ?? '{}')).toMatchObject({ undecidedSince: null, raised: null });
  });

  it('an external review comment still returns the task to Dev', async () => {
    const ctx = await pastProductReview(RULED);
    await ctx.rulePr(
      {
        ...approved,
        mergeState: 'blocked',
        feedback: [
          {
            kind: 'comment',
            id: 'c-1',
            author: { login: EXTERNAL, type: 'user' },
            postedAt: at(31),
          },
        ],
      },
      rule(),
    );
    expect((await ctx.task()).column).toBe('dev');
    expect((await ctx.moves()).at(-1)).toMatchObject({ gate: ['external_comments'] });
  });

  it('a reused read sending the same review rule leaves the row byte-identical and writes a lost one back', async () => {
    const ctx = await pastProductReview(RULED);
    await ctx.rulePr({ ...approved, mergeState: 'behind' }, rule());
    const before = await ruleRows(ctx);
    expect(JSON.parse(before[0]?.value ?? '{}')).not.toMatchObject({ undecidedSince: null });
    ctx.wait(60_000);
    await ctx.rulePr({}, rule());
    expect(await ruleRows(ctx)).toEqual(before);
    await ctx.rulePr({ mergeState: 'blocked' }, rule());
    const blocked = await ruleRows(ctx);
    // The first observation's row is gone, as after a rollback: the replay writes it again, as
    // observed at the replay.
    await ctx.store.db.deleteFrom('meta').where('key', 'like', 'review-rule:%').execute();
    expect((await ctx.why()).waiting?.[0]?.reason).toBe('merge_state_unknown');
    await ctx.rulePr({}, rule());
    const parsed = (rows: { key: string; value: string }[], observedAt?: string) =>
      rows.map((row) => ({
        key: row.key,
        value: {
          ...(JSON.parse(row.value) as Record<string, unknown>),
          ...(observedAt === undefined ? {} : { observedAt }),
        },
      }));
    expect(parsed(await ruleRows(ctx))).toEqual(parsed(blocked, ctx.at()));
    expect((await ctx.why()).waiting).toEqual([
      { reason: 'review_rule_blocked', head: A, text: 'merge blocked by the GitHub review rule' },
    ]);
  });

  it('a reused read without the review rule leaves the row as it is', async () => {
    const ctx = await pastProductReview(RULED);
    await ctx.rulePr({ ...approved, mergeState: 'blocked' }, rule());
    const before = await ruleRows(ctx);
    expect(before).toHaveLength(1);
    await ctx.github();
    await ctx.pr({ mergeState: 'clean' });
    expect(await ruleRows(ctx)).toEqual(before);
    expect((await ctx.why()).waiting).toEqual([
      { reason: 'review_rule_blocked', head: A, text: 'merge blocked by the GitHub review rule' },
    ]);
  });

  it("another project's poll of the shared repo does not change the decision", async () => {
    const ctx = await pastProductReview({ ...RULED, sharedRepo: true });
    await ctx.rulePr({ ...approved, mergeState: 'blocked' }, rule());
    const before = await ruleRows(ctx);
    expect(before.map((row) => row.key)).toEqual([`review-rule:${GITHUB}:pr:o/r#7`]);
    await ctx.rulePr({ mergeState: 'blocked' }, undefined, 'github:web:o/r');
    await ctx.rulePr(
      { mergeState: 'blocked' },
      rule({ reviewDecision: 'approved' }),
      'github:web:o/r',
    );
    expect(await ruleRows(ctx)).toEqual(before);
    expect((await ctx.why()).waiting).toEqual([
      { reason: 'review_rule_blocked', head: A, text: 'merge blocked by the GitHub review rule' },
    ]);
  });

  // The gate reads another project's newer read of the shared head with the project's own stored
  // decision and the newest rule any source read; that read changes no row.
  it.each([
    { stored: 'clean', newer: { mergeState: 'blocked' }, reason: 'review_rule_blocked' },
    { stored: 'blocked', newer: { mergeState: 'clean' }, reason: 'review_rule_blocked' },
    // A pending code owner request under a rule that requires one counts only while the live read
    // says blocked.
    {
      stored: 'blocked',
      newer: {
        mergeState: 'clean',
        reviewRequests: [{ kind: 'user', id: 'owner-a', asCodeOwner: true }],
      },
      codeOwners: true,
      reason: 'review_rule_blocked',
    },
    // A block over a stored satisfied decision counts, and a pending code owner request under a
    // rule that requires one makes it a wait.
    {
      stored: 'clean',
      newer: {
        mergeState: 'blocked',
        reviewRequests: [{ kind: 'user', id: 'owner-a', asCodeOwner: true }],
      },
      codeOwners: true,
      reason: 'awaiting_required_reviewers',
    },
    // A read the project's own source has not stored decides nothing, and stops no clock.
    { stored: 'behind', newer: { mergeState: 'clean' }, reason: 'merge_state_unknown' },
    { stored: 'behind', newer: { mergeState: 'blocked' }, reason: 'merge_state_unknown' },
    {
      stored: 'clean',
      newer: {
        mergeState: 'blocked',
        requiredChecks: [
          { name: 'ci', state: 'success', completedAt: at(29) },
          { name: 'e2e', state: 'pending', completedAt: null },
        ],
      },
      reason: 'checks_pending',
    },
    // The other project follows the rule too, and its read lists a newly required e2e.
    {
      stored: 'clean',
      newer: { mergeState: 'blocked' },
      listed: ['ci', 'e2e'],
      reason: 'checks_pending',
    },
  ] satisfies {
    stored: PrFacts['mergeState'];
    newer: Partial<PrFacts>;
    listed?: string[];
    codeOwners?: boolean;
    reason: string;
  }[])(
    "another project's newer read $newer over a stored $stored read gives $reason",
    async ({ stored, newer, reason, ...entry }) => {
      const listed: string[] | undefined = 'listed' in entry ? entry.listed : undefined;
      const codeOwners = 'codeOwners' in entry && entry.codeOwners;
      const ctx = await pastProductReview({
        ...RULED,
        sharedRepo: listed === undefined ? true : 'github-rules',
      });
      // Without the approval a satisfied decision does not release the task yet.
      await ctx.rulePr(
        { mergeState: stored },
        codeOwners ? ruleWith({ codeOwners: true }) : rule(),
      );
      expect((await ctx.task()).column).toBe('external-review');
      const before = await ruleRows(ctx);
      await ctx.rulePr(
        { ...approved, ...newer },
        listed === undefined
          ? undefined
          : rule({
              rule: {
                sources: ['ruleset'],
                approvals: 1,
                codeOwners: false,
                conversationResolution: true,
                requiredChecks: listed,
              },
            }),
        'github:web:o/r',
      );
      expect((await ctx.task()).column).toBe('external-review');
      const own = `review-rule:${GITHUB}:pr:o/r#7`;
      expect((await ruleRows(ctx)).filter((row) => row.key === own)).toEqual(before);
      expect((await externalConditions(ctx))?.at(-1)).toEqual({
        condition: 'review_rule_satisfied',
        state:
          reason === 'review_rule_blocked' || reason === 'awaiting_required_reviewers'
            ? 'failed'
            : 'waiting',
        reason,
      });
      ctx.wait(HALF_HOUR);
      await ctx.tick();
      // A blocked head with the approval in place raises its item at once; no wait raises one.
      expect(await ruleItems(ctx)).toHaveLength(reason === 'review_rule_blocked' ? 1 : 0);
    },
  );

  it('without the key a review rule beside the facts writes nothing and changes no wait', async () => {
    const ctx = await pastProductReview({ externalReview: true });
    await ctx.rulePr({ mergeState: 'blocked' }, rule({ reviewDecision: 'changes_requested' }));
    expect(await ruleRows(ctx)).toEqual([]);
    expect(await externalConditions(ctx)).toEqual([
      { condition: 'approved', state: 'failed', reason: 'not_approved' },
    ]);
    await ctx.rulePr({ ...approved, mergeState: 'blocked' }, rule());
    expect((await ctx.task()).column).toBe('ready-to-merge');
    ctx.wait(HALF_HOUR);
    await ctx.tick();
    expect(await ruleItems(ctx)).toEqual([]);
  });
});

describe('External Review quiet item', () => {
  const RULED = { externalReview: true, approvalRule: 'github-rules' } as const;
  const QUIET = 600_000;
  const quietItems = (ctx: Board) =>
    ctx.store.db
      .selectFrom('operator_item')
      .select(['id', 'item_key', 'kind', 'task_id', 'text', 'cleared_at'])
      .where('item_key', 'like', 'external-quiet:%')
      .orderBy('id')
      .execute();
  /** When the task last moved into External Review. */
  const entered = async (ctx: Board) =>
    (
      await ctx.store.db
        .selectFrom('event')
        .select('at')
        .where('kind', '=', 'task_moved')
        .where(sql<boolean>`json_extract(payload, '$.to') = 'external-review'`)
        .orderBy('id', 'desc')
        .executeTakeFirstOrThrow()
    ).at;
  /** A complete GitHub poll and a tick, the tick landing `ms` after `from`. */
  const reconcileAt = async (ctx: Board, from: string, ms: number) => {
    ctx.wait(Date.parse(from) + ms - Date.parse(ctx.at()) - 2 * 60_000);
    await ctx.github();
    await ctx.tick();
  };
  const approval = (sha: string, submittedAt: string) => ({
    reviews: [{ reviewer: EXTERNAL, state: 'approved' as const, commitSha: sha, submittedAt }],
  });

  it('raises one item after quietAfterMs with no external review, naming the PR and the head, and moves nothing', async () => {
    const ctx = await pastProductReview({ externalReview: true, externalQuietAfterMs: QUIET });
    const task = await ctx.task();
    expect(task.column).toBe('external-review');
    const since = await entered(ctx);
    const moves = await ctx.moves();
    const turn = await ctx.openTurn();
    await reconcileAt(ctx, since, QUIET - 60_000);
    expect(await quietItems(ctx)).toEqual([]);
    await reconcileAt(ctx, since, QUIET);
    const [item, ...rest] = await quietItems(ctx);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({
      item_key: `external-quiet:${String(task.id)}:${String(task.column_epoch)}`,
      kind: 'board_observation',
      task_id: task.id,
      cleared_at: null,
    });
    expect(item?.text).toBe(
      `${KEY}: o/r#7 has had no new external review round for 10 min, since ${formatInstant(since, 'UTC')}; no external review on ${A.slice(0, 7)}`,
    );
    // The fingerprint hashes the text as it was before times were formatted, so an open or
    // dismissed item is not raised again.
    const stored = await ctx.store.db
      .selectFrom('operator_item')
      .select(['fingerprint', 'source'])
      .where('id', '=', item?.id ?? 0)
      .executeTakeFirstOrThrow();
    expect(stored.fingerprint).toBe(
      fingerprint({
        key: item?.item_key ?? '',
        summary: '',
        source: stored.source,
        hashedSummary: `${KEY}: o/r#7 has had no new external review round, since ${since}; no external review on ${A.slice(0, 7)}`,
      }),
    );
    expect((await ctx.task()).column).toBe('external-review');
    expect(await ctx.moves()).toEqual(moves);
    expect(await ctx.openTurn()).toEqual(turn);
    // The next reconcile keeps the row and shows the longer wait.
    await ctx.github();
    await ctx.tick();
    const [kept, ...more] = await quietItems(ctx);
    expect(more).toEqual([]);
    expect(kept?.id).toBe(item?.id);
    expect(kept?.text).toContain('for 12 min, since');
    const lines = await ctx.store.db
      .selectFrom('outbox')
      .select('payload')
      .where('kind', '=', 'feed.line')
      .execute();
    expect(
      lines.filter((line) => line.payload.includes('has had no new external review round')),
    ).toHaveLength(1);
  });

  it('a head waiting for required reviewers raises the quiet item, not the review-rule item', async () => {
    const f = awaiting();
    const ctx = await pastProductReview({ ...RULED, externalQuietAfterMs: QUIET });
    await ctx.rulePr(f.facts, f.reviewRule);
    await reconcileAt(ctx, await entered(ctx), QUIET);
    expect((await ctx.task()).column).toBe('external-review');
    expect((await quietItems(ctx)).map((entry) => entry.cleared_at === null)).toEqual([true]);
    expect(await ruleItems(ctx)).toEqual([]);
  });

  it('never raises with quietAfterMs unset', async () => {
    const ctx = await pastProductReview({ externalReview: true });
    await reconcileAt(ctx, await entered(ctx), 60 * 60_000);
    expect((await ctx.task()).column).toBe('external-review');
    expect(await quietItems(ctx)).toEqual([]);
  });

  it('a new external review clears the item, and another full wait raises a new row naming it', async () => {
    const ctx = await pastProductReview({ ...RULED, externalQuietAfterMs: QUIET });
    await reconcileAt(ctx, await entered(ctx), QUIET);
    const [first] = await quietItems(ctx);
    expect(first?.cleared_at).toBeNull();
    const reviewed = ctx.at();
    await ctx.pr({ ...approval(A, reviewed), mergeState: 'behind' });
    await ctx.tick();
    expect((await ctx.task()).column).toBe('external-review');
    expect((await quietItems(ctx)).map((entry) => entry.cleared_at === null)).toEqual([false]);
    await reconcileAt(ctx, reviewed, QUIET - 60_000);
    expect((await quietItems(ctx)).map((entry) => entry.cleared_at === null)).toEqual([false]);
    await reconcileAt(ctx, reviewed, QUIET);
    const items = await quietItems(ctx);
    expect(items.map((entry) => entry.cleared_at === null)).toEqual([false, true]);
    expect(items[1]?.item_key).toBe(first?.item_key);
    expect(
      items[1]?.text.endsWith(
        `since ${formatInstant(reviewed, 'UTC')}; latest external review on ${A.slice(0, 7)}: approved by ${EXTERNAL} at ${formatInstant(reviewed, 'UTC')}`,
      ),
    ).toBe(true);
  });

  /** The task in External Review, then the board in shadow mode, so a new head keeps it there. */
  const shadowInExternal = async () => {
    const options = { externalReview: true, externalQuietAfterMs: QUIET };
    const ctx = await pastProductReview(options);
    ctx.restart({ ...options, mode: 'shadow' });
    expect((await ctx.task()).column).toBe('external-review');
    return ctx;
  };

  it('names no external review on the current head when only an older head was reviewed', async () => {
    const ctx = await shadowInExternal();
    await ctx.pr(approval(A, ctx.at()));
    await ctx.pr({ headSha: B });
    const arrived = ctx.at();
    await reconcileAt(ctx, arrived, QUIET);
    expect((await ctx.task()).column).toBe('external-review');
    const [item, ...rest] = await quietItems(ctx);
    expect(rest).toEqual([]);
    expect(
      item?.text.endsWith(
        `since ${formatInstant(arrived, 'UTC')}; no external review on ${B.slice(0, 7)}`,
      ),
    ).toBe(true);
    expect(item?.text).not.toContain('latest external review');
  });

  const pr8 = { number: 8, url: 'https://github.com/o/r/pull/8' } as const;
  it.each([
    {
      name: 'a same-head replacement PR waits from the time it became the active PR',
      pr: 'o/r#8',
      arrange: async (ctx: Board) => {
        ctx.wait(QUIET / 2);
        await ctx.unlinkPr(7);
        await ctx.pr({ ...pr8, headSha: A });
        return ctx.at();
      },
    },
    {
      name: "another linked PR's push to the active head leaves the active PR's wait",
      pr: 'o/r#7',
      arrange: async (ctx: Board) => {
        const since = await entered(ctx);
        await ctx.pr({ ...pr8, headSha: C });
        ctx.wait(QUIET / 2);
        await ctx.pr({ ...pr8, headSha: A });
        return since;
      },
    },
    {
      name: "the active PR's own new head restarts the wait",
      pr: 'o/r#7',
      arrange: async (ctx: Board) => {
        ctx.wait(QUIET / 2);
        await ctx.pr({ headSha: B });
        return ctx.at();
      },
    },
    {
      name: 'a manual PR reopened on the active head waits from its reopening',
      pr: 'o/r#8',
      arrange: async (ctx: Board) => {
        await ctx.pr({ ...pr8, headSha: A, state: 'closed' });
        await ctx.linkPr(8);
        ctx.wait(QUIET);
        await ctx.pr({ ...pr8, state: 'open' });
        expect(
          await ctx.store.db
            .selectFrom('link')
            .select(['number', 'pr_state'])
            .where('entity', '=', 'pr')
            .where('pr_open', '=', 1)
            .where('pr_state', '=', 'active')
            .execute(),
        ).toEqual([{ number: 8, pr_state: 'active' }]);
        return ctx.at();
      },
    },
  ])('$name', async ({ pr, arrange }) => {
    const ctx = await shadowInExternal();
    const since = await arrange(ctx);
    await reconcileAt(ctx, since, QUIET - 60_000);
    expect((await ctx.task()).column).toBe('external-review');
    expect(await quietItems(ctx)).toEqual([]);
    await reconcileAt(ctx, since, QUIET);
    const [item, ...rest] = await quietItems(ctx);
    expect(rest).toEqual([]);
    expect(item?.cleared_at).toBeNull();
    expect(item?.text).toContain(`${KEY}: ${pr} has had no new external review round for 10 min`);
    expect(item?.text).toContain(`since ${formatInstant(since, 'UTC')};`);
  });

  it('a new PR head clears the item while the task stays in External Review', async () => {
    const ctx = await shadowInExternal();
    await reconcileAt(ctx, await entered(ctx), QUIET);
    expect((await quietItems(ctx)).map((entry) => entry.cleared_at === null)).toEqual([true]);
    await ctx.pr({ headSha: B });
    await ctx.tick();
    expect((await ctx.task()).column).toBe('external-review');
    expect((await quietItems(ctx)).map((entry) => entry.cleared_at === null)).toEqual([false]);
  });

  it('leaving External Review clears the item, also while GitHub is blind', async () => {
    const approved = await pastProductReview({ externalReview: true, externalQuietAfterMs: QUIET });
    await reconcileAt(approved, await entered(approved), QUIET);
    expect((await quietItems(approved)).map((entry) => entry.cleared_at === null)).toEqual([true]);
    await approved.pr(approval(A, approved.at()));
    await approved.tick();
    expect((await approved.task()).column).toBe('ready-to-merge');
    expect((await quietItems(approved)).map((entry) => entry.cleared_at === null)).toEqual([false]);

    const moved = await pastProductReview({ externalReview: true, externalQuietAfterMs: QUIET });
    await reconcileAt(moved, await entered(moved), QUIET);
    await moved.blind(GITHUB, true);
    await moved.move('dev');
    await moved.tick();
    expect((await moved.task()).column).toBe('dev');
    expect((await quietItems(moved)).map((entry) => entry.cleared_at === null)).toEqual([false]);
  });

  it('raises nothing past the wait while GitHub is stale, and raises on the next complete poll', async () => {
    const ctx = await pastProductReview({ externalReview: true, externalQuietAfterMs: QUIET });
    ctx.wait(QUIET + 5 * 60_000);
    await ctx.tick();
    expect(await quietItems(ctx)).toEqual([]);
    await ctx.github();
    await ctx.tick();
    expect((await quietItems(ctx)).map((entry) => entry.cleared_at === null)).toEqual([true]);
  });

  it('keeps the raised item through a blind or stale GitHub', async () => {
    const ctx = await pastProductReview({ externalReview: true, externalQuietAfterMs: QUIET });
    await reconcileAt(ctx, await entered(ctx), QUIET);
    const [item] = await quietItems(ctx);
    ctx.wait(QUIET);
    await ctx.tick();
    expect(await quietItems(ctx)).toEqual([item]);
    await ctx.blind(GITHUB, true);
    ctx.wait(QUIET);
    await ctx.tick();
    expect(await quietItems(ctx)).toEqual([item]);
    await ctx.blind(GITHUB, false);
    await ctx.github();
    await ctx.tick();
    const [kept, ...rest] = await quietItems(ctx);
    expect(rest).toEqual([]);
    expect(kept?.id).toBe(item?.id);
    expect(kept?.cleared_at).toBeNull();
  });
});

describe('task.get why waitsFor', () => {
  const minimal = { columns: 'minimal' } as const;
  /** `why.waitsFor`, checked to be the first key of `why`. */
  async function waitsFor(ctx: Board) {
    const why = await ctx.why();
    expect(Object.keys(why)[0]).toBe('waitsFor');
    return why;
  }
  /** The reviewer passed Review on head A of the minimal board. */
  async function reviewed() {
    const ctx = await inReview(minimal);
    await ctx.ack(REV, 'T2');
    await ctx.submit(REV, 'T2');
    await ctx.tick();
    return ctx;
  }

  it('names the open Dev turn and its worker', async () => {
    const ctx = await inDev(minimal);
    expect((await waitsFor(ctx)).waitsFor).toEqual({
      kind: 'turn',
      text: 'Dev turn T1 (worker)',
      actor: 'worker',
    });
  });

  it('names the open Review turn and its orchestrator', async () => {
    const ctx = await inReview(minimal);
    expect((await waitsFor(ctx)).waitsFor).toEqual({
      kind: 'turn',
      text: 'Review turn T2 (orchestrator:review)',
      actor: 'orchestrator:review',
    });
  });

  it('names CI on the head while checks run', async () => {
    const ctx = await reviewed();
    await ctx.pr({ requiredChecks: [{ name: 'ci', state: 'pending', completedAt: null }] });
    await ctx.tick();
    expect((await waitsFor(ctx)).waitsFor).toEqual({
      kind: 'checks',
      text: 'CI on aaaaaaaa',
      actor: null,
    });
  });

  it('names the merge after Review on the minimal board, and the Done gate says it too', async () => {
    const ctx = await reviewed();
    const why = await waitsFor(ctx);
    expect(why.waitsFor).toEqual({
      kind: 'merge',
      text: 'merge of o/r#7 (a human)',
      actor: 'human',
    });
    expect(why.gates.find((gate) => gate.column === 'done')?.waitsFor).toBe(
      'merge of o/r#7, then the ticket to close',
    );
  });

  it('names the ticket close after the merge while the ticket is untouched', async () => {
    const ctx = await reviewed();
    await ctx.pr({ state: 'merged', mergedAt: ctx.at() });
    await ctx.tick();
    expect((await waitsFor(ctx)).waitsFor).toEqual({
      kind: 'ticket',
      text: 'ticket to close',
      actor: null,
    });
  });

  it('names work to start with no PR and no worker, on the To Do gate too', async () => {
    const ctx = await started(minimal, 'none');
    const why = await waitsFor(ctx);
    expect(why.waitsFor).toEqual({
      kind: 'work',
      text: 'work to start: an open PR or a live worker',
      actor: null,
    });
    expect(why.gates.find((gate) => gate.column === 'todo')?.waitsFor).toBe(
      'work to start: an open PR or a live worker',
    );
  });

  it('names nothing but the unarchive for an archived task, and no gate text', async () => {
    const ctx = await started(minimal, 'none');
    await ctx.archive();
    const why = await waitsFor(ctx);
    expect(why.waitsFor).toEqual({
      kind: 'archived',
      text: 'nothing while the task is archived; unarchive it to resume (operator)',
      actor: 'operator',
    });
    expect(why.gates.filter((gate) => gate.waitsFor !== undefined)).toEqual([]);
  });

  it('names the Dev turn of a live worker with no PR', async () => {
    const ctx = await started(minimal);
    expect((await waitsFor(ctx)).waitsFor).toEqual({
      kind: 'turn',
      text: 'Dev turn T1 (worker)',
      actor: 'worker',
    });
  });
});

describe('a review thread the worker answered', () => {
  const THREAD = 'PRRT_1';
  const PR_URL = 'https://github.com/o/r/pull/7';
  const threads = (resolved: boolean) => ({
    reviewThreads: [{ resolved, id: THREAD, url: `${PR_URL}#discussion_r1` }],
  });
  /** A commented review by `login` with one inline comment in the thread. */
  const inThread = (id: string, login: string, postedAt: string, editedAt?: string) => ({
    kind: 'review' as const,
    id,
    author: { login, type: 'user' as const },
    postedAt,
    state: 'commented' as const,
    url: `${PR_URL}#pullrequestreview-${id}`,
    ...(editedAt === undefined ? {} : { editedAt }),
    comments: [{ id: `c-${id}`, url: `${PR_URL}#discussion_${id}`, threadId: THREAD }],
  });
  type Feedback = NonNullable<PrFacts['feedback']>;
  /** Each turn's handed entry ids, oldest turn first, for the Dev turns that handed any. */
  const devHanded = async (ctx: Board) =>
    (await ctx.turns())
      .filter((turn) => turn.column === 'dev')
      .map((turn) => (JSON.parse(turn.handed) as { id: string }[]).map((entry) => entry.id))
      .filter((ids) => ids.length > 0);

  /**
   * The external review `r-notes` with one thread is posted while the worker holds Dev turn T1.
   * `handed`: T1 is submitted first, so Dev turn T2 hands the review by id and is taken. Returns
   * the held turn and the review's feedback list.
   */
  async function posted(base: 'held' | 'handed') {
    const ctx = await inDev({ rtmThreads: true });
    const feedback: Feedback = [inThread('r-notes', EXTERNAL, ctx.at())];
    await ctx.pr({ feedback, ...threads(false) });
    expect((await ctx.why()).turn?.threads?.map((thread) => thread.id)).toEqual([THREAD]);
    if (base === 'held') return { ctx, turn: 'T1', feedback };
    await ctx.submit(WORKER, 'T1', A);
    expect(await ctx.openTurn()).toMatchObject({ id: 'T2', column: 'dev' });
    await ctx.ack(WORKER, 'T2');
    return { ctx, turn: 'T2', feedback };
  }

  const reply = (ctx: Board) => inThread('r-reply', 'agent-bot', ctx.at());

  it('a review posted during the held Dev turn, answered and resolved, closes the turn on submit with no second Dev turn', async () => {
    const { ctx, feedback } = await posted('held');
    await ctx.pr({ feedback: [...feedback, reply(ctx)], ...threads(true) });

    await ctx.submit(WORKER, 'T1', A);

    expect((await ctx.task()).column).toBe('review');
    expect((await ctx.turns()).filter((turn) => turn.column === 'dev')).toHaveLength(1);
    const dev = (await ctx.why()).gates.find((gate) => gate.column === 'dev');
    expect(dev?.conditions).toContainEqual(
      expect.objectContaining({ condition: 'external_comments_handled', state: 'met' }),
    );
  });

  it('a submit the board judges before a poll reads the answer gets one more Dev turn, closed by a submit of the same head', async () => {
    const { ctx, feedback } = await posted('held');
    const answered = reply(ctx);
    await ctx.submit(WORKER, 'T1', A);
    const t2 = await ctx.openTurn();
    expect(t2).toEqual(turnOf('dev', 'worker', 'dev: external_comments, unresolved_threads'));
    expect(await devHanded(ctx)).toEqual([['r-notes']]);

    await ctx.pr({ feedback: [...feedback, answered], ...threads(true) });
    expect(await ctx.openTurn()).toMatchObject({ id: t2?.id, column: 'dev' });
    await ctx.ack(WORKER, t2?.id ?? '');
    await ctx.submit(WORKER, t2?.id ?? '', A);

    expect((await ctx.task()).column).toBe('review');
    expect(await devHanded(ctx)).toEqual([['r-notes']]);
  });

  it.each([
    { base: 'handed', name: 'worker reply only', reply: true, resolve: false, rehanded: [] },
    { base: 'handed', name: 'worker resolve only', reply: false, resolve: true, rehanded: [] },
    {
      base: 'handed',
      name: 'reviewer reply after the handoff',
      reply: true,
      resolve: true,
      reviewer: 'reply',
      rehanded: ['r-again'],
    },
    {
      base: 'handed',
      name: 'reviewer edit after the handoff',
      reply: true,
      resolve: true,
      reviewer: 'edit',
      rehanded: ['r-notes'],
    },
    { base: 'held', name: 'worker reply and resolve', reply: true, resolve: true, rehanded: [] },
    { base: 'held', name: 'worker reply only', reply: true, resolve: false, rehanded: ['r-notes'] },
    {
      base: 'held',
      name: 'worker resolve only',
      reply: false,
      resolve: true,
      rehanded: ['r-notes'],
    },
    {
      base: 'held',
      name: 'reviewer reply after the answer',
      reply: true,
      resolve: true,
      reviewer: 'reply',
      rehanded: ['r-again'],
    },
    {
      base: 'held',
      name: 'reviewer edit after the answer',
      reply: true,
      resolve: true,
      reviewer: 'edit',
      rehanded: ['r-notes'],
    },
  ] as const)(
    'thread $base by a Dev turn, then $name: the next Dev turn hands $rehanded',
    async (row) => {
      const { ctx, turn, feedback } = await posted(row.base);
      const before = await devHanded(ctx);
      let now: Feedback = row.reply ? [...feedback, reply(ctx)] : feedback;
      await ctx.pr({ feedback: now, ...threads(row.resolve) });
      if ('reviewer' in row) {
        now =
          row.reviewer === 'reply'
            ? [...now, inThread('r-again', EXTERNAL, ctx.at())]
            : now.map((entry) =>
                entry.id === 'r-notes'
                  ? inThread('r-notes', EXTERNAL, entry.postedAt, ctx.at())
                  : entry,
              );
        await ctx.pr({ feedback: now, ...threads(row.resolve) });
      }

      await ctx.submit(WORKER, turn, A);

      const after = (await devHanded(ctx)).slice(before.length);
      expect(after).toEqual(row.rehanded.length === 0 ? [] : [row.rehanded]);
      expect((await ctx.task()).column).toBe(row.rehanded.length === 0 ? 'review' : 'dev');
    },
  );

  /**
   * The cutoff of a review whose threads the worker settled: a turned submit in Dev handles it, a
   * turned submit in another handling column (QA with `orchestrator: none`, held by the operator)
   * does not, and a shadow submit handles it in any handling column. The review is posted before
   * that submit and read, with the answer, by the first poll after it. An answer posted after
   * the submit settles nothing for it: the review goes to the next Dev turn, whose submit of the
   * same head then handles it (`resubmit`).
   */
  it.each([
    { name: 'a turned Dev submit', mode: 'on', column: 'dev', at: 'review', rehanded: [] },
    { name: 'a turned QA submit', mode: 'on', column: 'qa', at: 'dev', rehanded: ['r-notes'] },
    {
      name: 'a shadow QA submit',
      mode: 'shadow',
      column: 'qa',
      at: 'ready-to-merge',
      rehanded: [],
    },
    {
      name: 'a turned Dev submit, answered only after it',
      mode: 'on',
      column: 'dev',
      answer: 'after',
      at: 'dev',
      rehanded: ['r-notes'],
    },
    {
      name: 'a turned Dev submit, answered only after it, then a Dev submit',
      mode: 'on',
      column: 'dev',
      answer: 'after',
      resubmit: true,
      at: 'review',
      rehanded: ['r-notes'],
    },
  ] as const)(
    'a review posted before $name, read after it: $at, Dev hands $rehanded',
    async (row) => {
      const ctx = await started({ mode: row.mode, qa: true, qaOrchestrator: 'none' });
      const shadow = row.mode === 'shadow';
      if (!shadow) await ctx.ack(WORKER, 'T1');
      await ctx.pr();
      if (row.column === 'qa')
        for (const actor of [WORKER, REV, COORD]) {
          const turn = shadow ? KEY : ((await ctx.openTurn())?.id ?? '');
          if (!shadow && actor !== WORKER) await ctx.ack(actor, turn);
          await ctx.submit(actor, turn, A);
        }
      // On: Dev's worker or QA's operator holds the turn. Shadow: the worker executes QA.
      const turn = shadow ? KEY : ((await ctx.openTurn())?.id ?? '');
      if (!shadow && row.column === 'qa') await ctx.ack('operator', turn);
      const review = inThread('r-notes', EXTERNAL, ctx.at());
      ctx.wait(1_000);
      const after = 'answer' in row;
      if (after) await ctx.submit(WORKER, turn, A);
      ctx.wait(1_000);
      const answer = inThread('r-reply', 'agent-bot', ctx.at());
      if (!after) await ctx.submit(row.column === 'qa' && !shadow ? 'operator' : WORKER, turn, A);

      await ctx.pr({ feedback: [review, answer], ...threads(true) });
      if ('resubmit' in row) {
        const next = (await ctx.openTurn())?.id ?? '';
        await ctx.ack(WORKER, next);
        await ctx.submit(WORKER, next, A);
      }

      const task = await ctx.task();
      expect(shadow ? task.shadow_column : task.column).toBe(row.at);
      expect(await devHanded(ctx)).toEqual(row.rehanded.length === 0 ? [] : [row.rehanded]);
    },
  );
});
