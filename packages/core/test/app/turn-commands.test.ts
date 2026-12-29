import { createHash } from 'node:crypto';
import {
  configSchema,
  err,
  formatInstant,
  ok,
  type ActorId,
  type ColumnId,
  type PollPrError,
  type PrFacts,
  type PrPoller,
  type SubmissionBasis,
} from '@spur-board/contracts';
import { sql } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createApply,
  createObservationCore,
  createOperationRegistry,
  createQuery,
  createSender,
  SpurRejectedError,
  reconcileDueDoorbells,
  type Store,
} from '../../src/index.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { returnCounts } from '../../src/app/course-check.ts';
import { archiveTask } from '../../src/app/archive.ts';
import { dispatchPendingSubmits, dispatchTasks } from '../../src/app/dispatch.ts';
import { closeTurns, openTurn, takeTurn } from '../../src/app/turns.ts';
import { openTempStore } from '../support/store.ts';
import { sampleRows } from '../store/sample-rows.ts';
import { SLACK_ON } from '../support/config.ts';

const AT = '2026-11-04T08:00:00.000Z';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const REV_1: ActorId = 'agent:rev/rev-1';
const REV_2: ActorId = 'agent:rev/rev-2';
const QA_1: ActorId = 'agent:qa/qa-1';
const OPS_1: ActorId = 'agent:ops/ops-1';
const WORKER_1: ActorId = 'agent:worker/worker-1';
const SOURCE = 'github:proj:o/r';
const TABLES = [
  'task',
  'turn',
  'submission',
  'block',
  'notification',
  'outbox',
  'command',
  'event',
  'link',
  'pr_snapshot',
] as const;

type PollPr = PrPoller['pollPr'];

/** Every table but the journal, for a denial that may add only `operation_denied`. */
const withoutEvents = (snapshot: readonly unknown[]) =>
  snapshot.filter((_rows, index) => TABLES[index] !== 'event');

interface ReviewLimits {
  cycleLimit?: number;
  courseCheck?: number;
  externalCourseCheck?: number;
}

function board(
  reviewOrchestrator = 'rev',
  mode: 'shadow' | 'on' = 'shadow',
  qaOrchestrator = 'qa',
  devOrchestrator = 'none',
  /** Adds project `other`, which alone lists the operator Spur project `other-ops`. */
  otherProject = false,
  /** Without Slack, block and turn rings to the operator go to its Spur project `ops`. */
  slack = true,
  /** Adds worker Spur project `remote` on session source `provider` (`sessions:provider`). */
  provider = false,
  /**
   * Review's return limits, `cycleLimit` and `courseCheck`; `externalCourseCheck` enables External
   * Review with that `courseCheck`.
   */
  reviewLimits: ReviewLimits = {},
) {
  const { externalCourseCheck, ...limits } = reviewLimits;
  const other = {
    id: 'other',
    tracker: { type: 'github-issues', repo: 'o/other', label: 'board' },
    repos: ['o/other'],
    operatorGithubLogin: 'operator',
    spurProjects: [{ name: 'other-ops', role: 'operator' }],
  };
  return configSchema.parse({
    projects: [
      {
        id: 'proj',
        tracker: { type: 'github-issues', repo: 'o/r', label: 'board' },
        repos: ['o/r'],
        operatorGithubLogin: 'operator',
        spurProjects: [
          { name: 'worker', role: 'worker' },
          { name: 'rev', role: 'orchestrator' },
          { name: 'qa', role: 'orchestrator' },
          { name: 'ops', role: 'operator' },
          ...(provider ? [{ name: 'remote', role: 'worker', sessionSource: 'provider' }] : []),
        ],
        columns: [
          { id: 'todo', orchestrator: 'none' },
          { id: 'triage', orchestrator: 'none', enabled: false },
          { id: 'ready-for-dev', orchestrator: 'none' },
          { id: 'dev', orchestrator: devOrchestrator },
          { id: 'review', orchestrator: reviewOrchestrator, ...limits },
          ...(externalCourseCheck === undefined
            ? []
            : [
                {
                  id: 'external-review',
                  orchestrator: 'none',
                  enabled: true,
                  courseCheck: externalCourseCheck,
                },
              ]),
          { id: 'qa', orchestrator: qaOrchestrator },
          { id: 'ready-to-merge', orchestrator: 'none' },
          { id: 'done', orchestrator: 'none' },
        ],
        dispatcher: { mode },
      },
      ...(otherProject ? [other] : []),
    ],
    operator: { slack: 'operator' },
    ...(slack ? { slack: SLACK_ON } : {}),
    digest: { tz: 'UTC' },
    ...(provider
      ? {
          adapters: {
            sessionSources: [
              { name: 'provider', baseUrl: 'http://127.0.0.1:4410', idPrefix: 'prov-' },
            ],
          },
        }
      : {}),
  });
}

function prFact(headSha: string, patch: Partial<PrFacts> = {}): PrFacts {
  return {
    repo: 'o/r',
    number: 7,
    url: 'https://github.com/o/r/pull/7',
    title: 'Work',
    author: 'worker',
    headSha,
    headBranch: 'work',
    state: 'open',
    draft: false,
    mergeable: 'mergeable',
    mergeState: 'clean',
    requiredChecks: [],
    checks: [],
    reviews: [],
    reviewThreads: [],
    reviewRequests: [],
    ticketKeys: [],
    updatedAt: AT,
    ...patch,
  };
}

const stores: Store[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

async function setup(
  options: {
    column?: ColumnId;
    reviewOrchestrator?: string;
    qaOrchestrator?: string;
    devOrchestrator?: string;
    noPoller?: boolean;
    mode?: 'shadow' | 'on';
    /** GitHub and Spur count as polled to the end since start, so the dispatcher decides. */
    complete?: boolean;
    /** When GitHub and Spur last completed a poll, with `complete`; default `AT`. */
    completeAt?: string;
    pr?: Partial<PrFacts>;
    otherProject?: boolean;
    /** No Slack: the operator gets block and turn rings in its Spur project `ops`. */
    noSlack?: boolean;
    /** Worker Spur project `remote` on session source `provider`, as `board` adds it. */
    provider?: boolean;
    /** Review's `cycleLimit` and `courseCheck`, as `board` takes them. */
    reviewLimits?: ReviewLimits;
  } = {},
) {
  const config = board(
    options.reviewOrchestrator,
    options.mode,
    options.qaOrchestrator,
    options.devOrchestrator,
    options.otherProject,
    options.noSlack !== true,
    options.provider,
    options.reviewLimits,
  );
  const clock = { now: () => Date.parse(AT) };
  const store = openTempStore('board-turn-').store;
  stores.push(store);
  await store.transaction(async (trx) => {
    await trx
      .insertInto('task')
      .values({
        project: 'proj',
        tracker_kind: 'github-issues',
        tracker_id: 'o/r#9',
        key: 'o/r#9',
        membership: 'active',
        archive_reason: null,
        column: options.column ?? 'review',
        shadow_column: null,
        created_at: AT,
        last_change_at: null,
        terminal_at: null,
        archive_slot_at: null,
      })
      .execute();
    for (const [id, project] of [
      ['worker-1', 'worker'],
      ['rev-1', 'rev'],
      ['rev-2', 'rev'],
      ['qa-1', 'qa'],
    ] as const) {
      await trx
        .insertInto('session_snapshot')
        .values({
          id,
          spur_project: project,
          branch: null,
          pr: null,
          raw_state: 'running',
          state: 'waiting',
          first_seen: AT,
          last_seen: AT,
          ended_at: null,
          end_reason: null,
          detail: JSON.stringify({
            id,
            spurProject: project,
            branch: null,
            pr: null,
            links: {},
            lifecycle: 'running',
            health: 'waiting',
            healthSince: AT,
            lastActivityAt: null,
            endedAt: null,
            endReason: null,
          }),
          source: 'spur',
          observed_at: AT,
          absent_since: null,
        })
        .execute();
    }
    for (const [session, role] of [
      ['worker-1', 'worker'],
      ['rev-1', 'orchestrator'],
    ] as const) {
      await trx
        .insertInto('link')
        .values({
          task_id: 1,
          entity: 'session',
          repo: null,
          number: null,
          pr_state: null,
          session_id: session,
          role,
          source: 'manual',
          created_at: AT,
          ticket_key: null,
          pr_open: null,
        })
        .execute();
    }
    await trx
      .insertInto('link')
      .values({
        task_id: 1,
        entity: 'pr',
        repo: 'o/r',
        number: 7,
        pr_state: 'active',
        session_id: null,
        role: null,
        source: 'manual',
        created_at: AT,
        ticket_key: null,
        pr_open: 1,
      })
      .execute();
  });
  const core = createObservationCore({ store, config, clock });
  /** Observes the PR at `headSha` with the setup's facts and then `patch`. */
  const observe = (headSha: string, patch: Partial<PrFacts> = {}) =>
    core.observe(SOURCE, {
      batch: {
        source: SOURCE,
        observedAt: AT,
        complete: false,
        items: [{ kind: 'pr', facts: prFact(headSha, { ...options.pr, ...patch }) }],
        entities: [],
      },
      effectiveComplete: false,
      state: { gone: [] },
      outcomes: [],
    });
  await observe(A);

  const calls: Parameters<PollPr>[] = [];
  let afterPoll: Awaited<ReturnType<typeof tables>> | undefined;
  let answer: () => ReturnType<PollPr> = () => Promise.reject(new Error('No poll expected'));
  const pollPr: PollPr = async (...args) => {
    calls.push(args);
    const result = await answer();
    afterPoll = await tables();
    return result;
  };
  const registry = createOperationRegistry({
    config,
    clock,
    completeSince: new Map(
      options.complete === true
        ? [
            [SOURCE, options.completeAt ?? AT],
            ['spur', options.completeAt ?? AT],
          ]
        : [],
    ),
    ...(options.noPoller === true ? {} : { prPoller: () => pollPr }),
  });
  const apply = createApply({ store, clock, config });
  const query = createQuery({ store, clock, config });

  async function tables() {
    return Promise.all(TABLES.map((table) => store.db.selectFrom(table).selectAll().execute()));
  }

  return {
    store,
    config,
    observe,
    calls,
    tables,
    afterPoll: () => afterPoll,
    /** The poll commits `headSha` through the real core, then answers ok. */
    commits(headSha: string) {
      answer = async () => {
        await observe(headSha);
        return ok({ status: 'ok' as const, facts: prFact(headSha, options.pr), observedAt: AT });
      };
    },
    answers(result: Awaited<ReturnType<PollPr>>) {
      answer = () => Promise.resolve(result);
    },
    async openTurn() {
      return scanTransaction(store, config, async (trx) => {
        const task = await trx.selectFrom('task').selectAll().executeTakeFirstOrThrow();
        return openTurn(trx, { task, reason: 'Review', handed: [], at: new Date(AT), config });
      });
    },
    ack: (actor: ActorId, turn = 'T1') =>
      apply(registry['inbox.ack'], { entries: [{ id: turn }] }, actor, `ack-${actor}-${turn}`),
    /** A raw submission row, as an earlier visit's submit or mark left it. */
    submitted: (column: ColumnId, sha: string, author: ActorId) =>
      store.transaction(async (trx) => {
        await trx
          .insertInto('submission')
          .values({
            task_id: 1,
            column,
            epoch: 0,
            commit_sha: sha,
            author,
            submitted_at: AT,
            note: null,
          })
          .execute();
      }),
    submit: (
      actor: ActorId,
      sha: string,
      key: string,
      turn = 'T1',
      provenance: { basis?: SubmissionBasis; from?: string; reason?: string } = {},
    ) => apply(registry['task.submit'], { turn, sha, ...provenance }, actor, key),
    /** A submit with no sha: closes a turn outside Dev on a task with no linked PR. */
    submitWithoutCommit: (
      actor: ActorId,
      key: string,
      turn = 'T1',
      input: { reason?: string; basis?: SubmissionBasis; from?: string } = {},
    ) => apply(registry['task.submit'], { turn, ...input }, actor, key),
    get: () => query(registry['task.get'], { task: 'o/r#9' }, 'operator'),
    status: () => query(registry['status.get'], {}, 'operator'),
    /** A submit through its own `createApply`, as each daemon request builds one. */
    submitAlone: (actor: ActorId, sha: string, key: string, turn = 'T1') =>
      createApply({ store, clock, config })(registry['task.submit'], { turn, sha }, actor, key),
    return: (actor: ActorId, key: string, turn = 'T1', findings?: number) =>
      apply(
        registry['task.return'],
        { turn, reason: 'Handle the empty list.', ...(findings === undefined ? {} : { findings }) },
        actor,
        key,
      ),
    wait: (actor: ActorId, key: string, minutes: number, reason: string, turn = 'T1') =>
      apply(registry['task.wait'], { turn, for: minutes, reason }, actor, key),
    /** `task.wait` on T1 with `input`, by default the end of its wait. */
    endWait: (
      actor: ActorId,
      key: string,
      input: { end?: boolean; for?: number; reason?: string } = { end: true },
    ) => apply(registry['task.wait'], { turn: 'T1', ...input }, actor, key),
    inbox: (actor: ActorId) => query(registry['inbox.get'], {}, actor),
    move: (column: Exclude<ColumnId, 'done'>, actor: ActorId = 'operator', key = 'move-1') =>
      apply(
        registry['task.move'],
        { mode: 'correct', task: 'o/r#9', column, reason: 'The board moved it wrongly.' },
        actor,
        key,
      ),
    manual: (
      column: ColumnId,
      reason = 'Ready.',
      key: string | undefined = 'manual-1',
      actor: ActorId = 'operator',
      mode: 'manual' | 'correct' = 'manual',
    ) => {
      if (mode === 'correct') {
        if (column === 'done') throw new Error('Correction excludes Done');
        return apply(
          registry['task.move'],
          { mode, task: 'o/r#9', column, reason },
          actor,
          key === '<missing>' ? undefined : key,
        );
      }
      return apply(
        registry['task.move'],
        { mode, task: 'o/r#9', column, reason },
        actor,
        key === '<missing>' ? undefined : key,
      );
    },
    unlinkPr: () =>
      apply(
        registry['link.remove'],
        {
          mode: 'pr',
          task: 'o/r#9',
          pr: 'https://github.com/o/r/pull/7',
          reason: 'Merged for another ticket.',
        },
        'operator',
        'unlink-1',
      ),
    history: async () =>
      (await query(registry['task.history'], { task: 'o/r#9' }, 'operator')).events,
    why: async (actor: ActorId = 'operator') => {
      const result = await query(registry['task.get'], { task: 'o/r#9', why: true }, actor);
      if (result.why === undefined) throw new Error('task.get returned no why');
      return result.why;
    },
    events: async () =>
      (await store.db.selectFrom('event').select(['kind', 'payload']).orderBy('id').execute()).map(
        (row) => ({ kind: row.kind, payload: JSON.parse(row.payload) as unknown }),
      ),
    turn: () => store.db.selectFrom('turn').selectAll().executeTakeFirstOrThrow(),
    task: () => store.db.selectFrom('task').selectAll().executeTakeFirstOrThrow(),
    /** Runs the doorbell job at `at` and returns the dedupe keys of every doorbell row. */
    async ring(at: string) {
      await reconcileDueDoorbells(store, config, new Date(at));
      const rows = await store.db
        .selectFrom('outbox')
        .select('dedupe_key')
        .where('kind', '=', 'doorbell')
        .orderBy('id')
        .execute();
      return rows.map((row) => row.dedupe_key);
    },
    /** The turn notification of turn `turnId`. */
    turnNotice: (turnId: number) =>
      store.db
        .selectFrom('notification')
        .selectAll()
        .where('kind', '=', 'turn')
        .where('turn_id', '=', turnId)
        .executeTakeFirstOrThrow(),
  };
}

/** A review turn taken by rev-1. */
async function taken(options: Parameters<typeof setup>[0] = {}) {
  const ctx = await setup(options);
  await ctx.openTurn();
  await ctx.ack(REV_1);
  return ctx;
}

/** The `source_key`s of the rings that tell a holder the operator ended its wait. */
const endRings = async (ctx: Awaited<ReturnType<typeof setup>>) =>
  (await ctx.store.db.selectFrom('notification').select('source_key').execute())
    .map((row) => row.source_key)
    .filter((key) => key.includes(':ended:'));

/** `submitConfirmMs` past `AT`: when a pending submit stops waiting for a PR. */
const PENDING_UNTIL = new Date(Date.parse(AT) + 180_000).toISOString();

/** Asserts rev-1's review submit of `sha` was accepted pending: the row, the closed turn, the event. */
async function expectPending(
  ctx: Awaited<ReturnType<typeof setup>>,
  submitted: Promise<unknown>,
  sha: string,
  row: {
    pr_repo?: string | null;
    pr_number?: number | null;
    /** The head GitHub still showed from before the push; null for every other pending submit. */
    stale_head_sha?: string | null;
  } = {},
) {
  await expect(submitted).resolves.toMatchObject({ turn: 'T1', sha, status: 'pending' });
  expect(
    await ctx.store.db
      .selectFrom('submission')
      .select([
        'column',
        'commit_sha',
        'submitted_at',
        'pending_until',
        'pr_repo',
        'pr_number',
        'stale_head_sha',
      ])
      .execute(),
  ).toEqual([
    {
      column: 'review',
      commit_sha: sha,
      submitted_at: AT,
      pending_until: PENDING_UNTIL,
      pr_repo: 'o/r',
      pr_number: 7,
      stale_head_sha: null,
      ...row,
    },
  ]);
  expect(await ctx.turn()).toMatchObject({ closed_reason: 'submitted', closed_at: AT });
  expect((await ctx.events()).filter((event) => event.kind === 'task_submitted')).toEqual([
    {
      kind: 'task_submitted',
      payload: { turn: 'T1', column: 'review', sha, basis: 'tested', pending: true },
    },
  ]);
}

/** Sets worker-1's smoothed health, as a Spur poll would. */
async function workerHealth(ctx: Awaited<ReturnType<typeof setup>>, health: string) {
  const worker = await ctx.store.db
    .selectFrom('session_snapshot')
    .select('detail')
    .where('id', '=', 'worker-1')
    .executeTakeFirstOrThrow();
  await ctx.store.db
    .updateTable('session_snapshot')
    .set({ detail: JSON.stringify({ ...(JSON.parse(worker.detail) as object), health }) })
    .where('id', '=', 'worker-1')
    .execute();
}

/** Shows worker-1 stopped by Spur for silence, as a Spur poll would: parked, not live. */
async function parkWorker(ctx: Awaited<ReturnType<typeof setup>>) {
  const worker = await ctx.store.db
    .selectFrom('session_snapshot')
    .select('detail')
    .where('id', '=', 'worker-1')
    .executeTakeFirstOrThrow();
  await ctx.store.db
    .updateTable('session_snapshot')
    .set({
      state: 'stopped',
      raw_state: 'stopped',
      detail: JSON.stringify({
        ...(JSON.parse(worker.detail) as object),
        lifecycle: 'stopped',
        stopReason: 'stale_timeout',
      }),
    })
    .where('id', '=', 'worker-1')
    .execute();
}

/** Journals one External Review round on PR 7, as a change request does. */
async function journalExternalRound(ctx: Awaited<ReturnType<typeof setup>>) {
  await ctx.store.db
    .insertInto('event')
    .values({
      ...sampleRows.event,
      id: (await ctx.events()).length + 1,
      kind: 'external_round',
      payload: JSON.stringify({ repo: 'o/r', pr: 7, head: A, reviewer: 'reviewer' }),
      request_id: null,
    })
    .execute();
}

/** Bans the task's PR link, as when the board has linked no PR yet. */
async function unlinkAll(ctx: Awaited<ReturnType<typeof setup>>) {
  await ctx.store.transaction(async (trx) => {
    await trx.updateTable('link').set({ banned: 1 }).where('entity', '=', 'pr').execute();
  });
}

/**
 * Lifts `unlinkAll`, as when the board links the PR again, then runs the tick's pending-submit
 * pass with GitHub and Spur complete since `AT`, which settles a pending submit.
 */
async function relinkAll(ctx: Awaited<ReturnType<typeof setup>>) {
  await scanTransaction(
    ctx.store,
    ctx.config,
    async (trx) => {
      await trx.updateTable('link').set({ banned: 0 }).where('entity', '=', 'pr').execute();
      await dispatchPendingSubmits(trx, {
        config: ctx.config,
        at: new Date(AT),
        complete: new Map([
          [SOURCE, AT],
          ['spur', AT],
        ]),
      });
    },
    { now: () => Date.parse(AT) },
  );
}

describe('task.submit', () => {
  it.each(['tested', 'carried', 'skipped'] as const)(
    'keeps pending and shadow behavior for %s',
    async (basis) => {
      for (const shadow of [false, true]) {
        const ctx = shadow ? await setup() : await taken({ mode: 'on', complete: true });
        if (!shadow) await unlinkAll(ctx);
        await ctx.submitted('dev', A, WORKER_1);
        ctx.commits(B);
        await ctx.submit(REV_1, B, 'basis-mode', shadow ? 'o/r#9' : 'T1', {
          basis,
          ...(basis === 'carried' ? { from: A } : {}),
          reason: 'Declared basis',
        });
        expect((await ctx.get()).submission).toMatchObject({ basis, pending: !shadow });
        const row = async () =>
          (await ctx.status()).tasks.find((task) => task.key === 'o/r#9')?.submission;
        expect((await ctx.get()).submission).not.toHaveProperty('pendingUntil');
        if (shadow) expect(await row()).not.toHaveProperty('pendingUntil');
        else expect((await row())?.pendingUntil).toBe(PENDING_UNTIL);
        if (!shadow) expect(await ctx.turn()).toMatchObject({ closed_reason: 'submitted' });
        await ctx.store.db.updateTable('submission').set({ voided_at: AT }).execute();
        expect((await ctx.get()).submission).toMatchObject({ basis, pending: false, voided: true });
        for (const submission of [(await ctx.get()).submission, await row()])
          expect(submission).not.toHaveProperty('pendingUntil');
      }
    },
  );

  it.each(['skipped', 'other-task'] as const)(
    'cannot carry a source that is %s',
    async (source) => {
      const ctx = await taken();
      await ctx.submitted('dev', A, WORKER_1);
      if (source === 'skipped')
        await ctx.store.db.updateTable('submission').set({ basis: 'skipped' }).execute();
      else {
        const task = await ctx.task();
        await ctx.store.db
          .insertInto('task')
          .values({ ...task, id: 2, key: 'o/r#10', tracker_id: '10' })
          .execute();
        await ctx.store.db.updateTable('submission').set({ task_id: 2 }).execute();
      }
      ctx.commits(B);
      await expect(
        ctx.submit(REV_1, B, 'bad-source', 'T1', {
          basis: 'carried',
          from: A,
          reason: 'Try source',
        }),
      ).rejects.toMatchObject({ code: 'submit_source_not_tested' });
      expect((await ctx.turn()).closed_at).toBeNull();
      expect(await ctx.store.db.selectFrom('submission').selectAll().execute()).toHaveLength(1);
    },
  );

  it.each([2000, 2001])('bounds reasons at %i UTF-16 units', async (length) => {
    const ctx = await taken();
    ctx.commits(B);
    const result = ctx.submit(REV_1, B, 'reason-limit', 'T1', {
      basis: 'skipped',
      reason: 'x'.repeat(length),
    });
    if (length === 2000) {
      await result;
      expect((await ctx.get()).submission?.reason).toHaveLength(length);
    } else {
      await expect(result).rejects.toMatchObject({ code: 'usage' });
      expect((await ctx.turn()).closed_at).toBeNull();
      expect((await ctx.get()).submission).toBeNull();
    }
  });

  it.each([undefined, 'tested', 'skipped'] as const)(
    'persists and exposes basis %s after closing the turn',
    async (basis) => {
      const ctx = await taken();
      ctx.commits(B);
      const reason = '<script>test</script> <!here> *literal*';
      await ctx.submit(REV_1, B, 'submit-basis', 'T1', {
        ...(basis === undefined ? {} : { basis }),
        reason,
      });
      const expected = {
        column: 'review',
        sha: B,
        at: AT,
        basis: basis ?? 'tested',
        from: null,
        testedOrigin: null,
        reason,
        pending: false,
        voided: false,
      };
      expect((await ctx.get()).submission).toEqual(expected);
      expect((await ctx.status()).tasks.find((task) => task.key === 'o/r#9')?.submission).toEqual(
        expected,
      );
      expect(
        (await ctx.history()).find((event) => event.kind === 'task_submitted')?.summary,
      ).toContain(`basis ${basis ?? 'tested'} — ${reason}`);
      expect(await ctx.turn()).toMatchObject({ closed_reason: 'submitted' });
    },
  );

  it.each(['tested', 'carried', 'skipped'] as const)(
    'exposes the QA submit with basis %s as qaSubmission past a later Dev row',
    async (basis) => {
      const ctx = await setup({ column: 'qa' });
      await ctx.openTurn();
      await ctx.ack(QA_1);
      if (basis === 'carried') await ctx.submitted('dev', A, WORKER_1);
      ctx.commits(B);
      const reason = basis === 'tested' ? null : `QA ${basis}`;
      await ctx.submit(QA_1, B, 'qa-basis', 'T1', {
        basis,
        ...(basis === 'carried' ? { from: A } : {}),
        ...(reason === null ? {} : { reason }),
      });
      const expected = {
        column: 'qa',
        sha: B,
        at: AT,
        basis,
        from: basis === 'carried' ? A : null,
        testedOrigin: basis === 'carried' ? A : null,
        reason,
        pending: false,
        voided: false,
      };
      const row = async () => (await ctx.status()).tasks.find((task) => task.key === 'o/r#9');
      expect((await row())?.qaSubmission).toEqual(expected);
      await ctx.submitted('dev', B, WORKER_1);
      expect((await row())?.submission?.column).toBe('dev');
      expect((await row())?.qaSubmission).toEqual(expected);
    },
  );

  it('resolves carry chains to a legacy tested row', async () => {
    const ctx = await taken();
    await ctx.submitted('dev', A, WORKER_1);
    ctx.commits(B);
    await ctx.submit(REV_1, B, 'carry-b', 'T1', { basis: 'carried', from: A, reason: 'Same work' });
    const turn = `T${String((await ctx.openTurn()).id)}`;
    await ctx.ack(REV_1, turn);
    const c = 'c'.repeat(40);
    ctx.commits(c);
    await ctx.submit(REV_1, c, 'carry-c', turn, {
      basis: 'carried',
      from: B,
      reason: 'Same work again',
    });
    expect((await ctx.get()).submission).toMatchObject({
      sha: c,
      basis: 'carried',
      from: B,
      testedOrigin: A,
    });
    const rows = await ctx.store.db.selectFrom('submission').selectAll().orderBy('id').execute();
    expect(rows.map((row) => row.tested_source_id)).toEqual([null, rows[0]?.id, rows[0]?.id]);
    // Equal timestamps still choose the newest identity. Voiding gate marks does not erase provenance.
    await ctx.store.db.updateTable('submission').set({ voided_at: AT }).execute();
    expect((await ctx.get()).submission).toMatchObject({ sha: c, voided: true });
    const direct = await ctx.store.db
      .insertInto('submission')
      .values({
        task_id: 1,
        column: 'dev',
        epoch: 0,
        commit_sha: B,
        author: WORKER_1,
        submitted_at: AT,
        note: null,
        basis: 'tested',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const next = `T${String((await ctx.openTurn()).id)}`;
    await ctx.ack(REV_1, next);
    await ctx.submit(REV_1, c, 'prefer-direct', next, {
      basis: 'carried',
      from: B,
      reason: 'Prefer direct tested match',
    });
    const newest = await ctx.store.db
      .selectFrom('submission')
      .selectAll()
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    expect(newest.tested_source_id).toBe(direct.id);
    expect((await ctx.get()).submission).toMatchObject({ from: B, testedOrigin: B });
  });

  it.each(['tested', 'carried', 'skipped'] as const)(
    'keeps gate and return counts for %s',
    async (basis) => {
      const green = { name: 'ci', state: 'success' as const, completedAt: AT };
      const ctx = await taken({
        mode: 'on',
        complete: true,
        pr: { requiredChecks: [green], feedback: [], feedbackComplete: true },
      });
      await ctx.submitted('dev', A, WORKER_1);
      ctx.commits(A);
      await ctx.submit(REV_1, A, 'basis-gates', 'T1', {
        basis,
        reason: 'Declared provenance',
        ...(basis === 'carried' ? { from: A } : {}),
      });
      expect((await ctx.task()).column).toBe('qa');
      expect(
        await returnCounts(
          ctx.store.db,
          1,
          'qa',
          ctx.config.projects[0] ?? { columns: [], operatorGithubLogin: '' },
        ),
      ).toEqual({ cycle: 0, course: 0 });
      const turn = await ctx.store.db
        .selectFrom('turn')
        .select('id')
        .where('closed_at', 'is', null)
        .executeTakeFirstOrThrow();
      const id = `T${String(turn.id)}`;
      await ctx.ack(QA_1, id);
      await ctx.return(QA_1, 'return-after-basis', id);
      expect(
        await returnCounts(
          ctx.store.db,
          1,
          'qa',
          ctx.config.projects[0] ?? { columns: [], operatorGithubLogin: '' },
        ),
      ).toEqual({ cycle: 1, course: 1 });
    },
  );

  it.each([
    { basis: 'carried', reason: 'carry', code: 'submit_basis_invalid' },
    { basis: 'carried', from: A, code: 'submit_basis_invalid' },
    { basis: 'skipped', code: 'submit_basis_invalid' },
    { basis: 'skipped', reason: '  \n ', code: 'submit_basis_invalid' },
    { basis: 'tested', reason: ' ', code: 'submit_basis_invalid' },
    { basis: 'tested', from: A, code: 'submit_basis_invalid' },
    { basis: 'skipped', from: A, reason: 'skip', code: 'submit_basis_invalid' },
    { basis: 'carried', from: A, reason: 'unknown', code: 'submit_source_not_tested' },
  ] as const)('refuses invalid provenance atomically: %j', async ({ code, ...provenance }) => {
    const ctx = await taken();
    ctx.commits(B);
    const turn = await ctx.turn();
    await expect(ctx.submit(REV_1, B, 'invalid-basis', 'T1', provenance)).rejects.toMatchObject({
      code,
    });
    expect(await ctx.store.db.selectFrom('submission').selectAll().execute()).toEqual([]);
    expect(await ctx.turn()).toEqual(turn);
    expect((await ctx.events()).filter((event) => event.kind === 'task_submitted')).toEqual([]);
  });

  it('holds the ring of the next turn its submitter executes', async () => {
    const green = { name: 'ci', state: 'success' as const, completedAt: AT };
    const ctx = await taken({
      mode: 'on',
      complete: true,
      pr: { requiredChecks: [green], feedback: [], feedbackComplete: true },
    });
    await ctx.submitted('dev', A, WORKER_1);
    ctx.commits(A);

    await expect(ctx.submit(REV_1, A, 'submit-1')).resolves.toMatchObject({
      status: 'confirmed',
      task: { column: 'qa' },
    });

    const turn = await ctx.store.db
      .selectFrom('turn')
      .select(['id', 'role'])
      .where('closed_at', 'is', null)
      .executeTakeFirstOrThrow();
    expect(turn.role).toBe('orchestrator:qa');
    const notice = await ctx.turnNotice(turn.id);
    expect(notice.next_at).toBe(new Date(Date.parse(AT) + 120_000).toISOString());
    expect(await ctx.ring(AT)).toEqual([]);
    expect(await ctx.ring(new Date(Date.parse(AT) + 120_000).toISOString())).toEqual([
      `doorbell:${String(notice.id)}:rev-1:1`,
    ]);
  });

  it('accepts a head the board saw only through the poll', async () => {
    const ctx = await taken();
    ctx.commits(B);

    await expect(ctx.submit(REV_1, B, 'submit-1')).resolves.toEqual({
      task: { key: 'o/r#9', project: 'proj', column: 'review', membership: 'active' },
      turn: 'T1',
      sha: B,
      status: 'confirmed',
    });

    const task = await ctx.task();
    expect(
      await ctx.store.db
        .selectFrom('submission')
        .select(['column', 'epoch', 'commit_sha', 'author'])
        .execute(),
    ).toEqual([{ column: 'review', epoch: task.column_epoch, commit_sha: B, author: REV_1 }]);
    expect(await ctx.turn()).toMatchObject({ closed_reason: 'submitted', closed_at: AT });
    expect(task.column).toBe('review');
    expect((await ctx.events()).filter((event) => event.kind === 'task_submitted')).toEqual([
      {
        kind: 'task_submitted',
        payload: { turn: 'T1', column: 'review', sha: B, basis: 'tested' },
      },
    ]);
    expect(ctx.calls).toEqual([
      [SOURCE, { kind: 'pr', repo: 'o/r', number: 7 }, { timeoutMs: 10_000 }],
    ]);

    await expect(ctx.submit(REV_1, B, 'submit-2')).rejects.toMatchObject({ code: 'turn_closed' });
    ctx.answers(err({ kind: 'timeout', message: 'GitHub timed out' }));
    await expect(ctx.submit(REV_1, B, 'submit-1')).resolves.toMatchObject({ turn: 'T1', sha: B });
    expect(ctx.calls).toHaveLength(1);
  });

  it('replays a result stored before submits had a status as confirmed', async () => {
    const ctx = await taken();
    ctx.commits(B);
    await ctx.submit(REV_1, B, 'submit-1');
    // A result stored before the upgrade has no status: every submit then confirmed its head.
    await ctx.store.db
      .updateTable('command')
      .set({
        result: sql<string>`json_remove(result, '$.status')`,
        // Pre-provenance canonical input: no basis field existed or was defaulted.
        fingerprint: createHash('sha256')
          .update(JSON.stringify(['task.submit', { sha: B, turn: 'T1' }, REV_1]))
          .digest('hex'),
      })
      .where('key', '=', 'submit-1')
      .execute();

    const before = await ctx.tables();
    await expect(ctx.submit(REV_1, B, 'submit-1')).resolves.toMatchObject({
      turn: 'T1',
      sha: B,
      status: 'confirmed',
    });
    expect(ctx.calls).toHaveLength(1);
    expect(await ctx.tables()).toEqual(before);
  });

  it('refuses a stored key reused for a new turn without polling', async () => {
    const ctx = await taken();
    ctx.commits(B);
    await ctx.submit(REV_1, B, 'submit-1');
    const turn = `T${String((await ctx.openTurn()).id)}`;
    await ctx.ack(REV_1, turn);
    const before = await ctx.tables();

    await expect(ctx.submit(REV_1, B, 'submit-1', turn)).rejects.toMatchObject({
      code: 'idempotency_key_mismatch',
    });

    expect(ctx.calls).toHaveLength(1);
    expect(await ctx.tables()).toEqual(before);
  });

  it('polls once for concurrent submits with one key', async () => {
    const ctx = await taken();
    ctx.commits(B);

    const [first, second] = await Promise.all([
      ctx.submit(REV_1, B, 'submit-1'),
      ctx.submit(REV_1, B, 'submit-1'),
    ]);

    expect(second).toEqual(first);
    expect(first).toMatchObject({ turn: 'T1', sha: B });
    expect(ctx.calls).toHaveLength(1);
  });

  it('polls once for concurrent same-key submits through separate applies', async () => {
    const ctx = await taken();
    ctx.commits(B);

    const [first, second] = await Promise.all([
      ctx.submitAlone(REV_1, B, 'submit-1'),
      ctx.submitAlone(REV_1, B, 'submit-1'),
    ]);

    expect(second).toEqual(first);
    expect(first).toMatchObject({ turn: 'T1', sha: B });
    expect(ctx.calls).toHaveLength(1);
  });

  it('refuses a stale sha', async () => {
    const ctx = await taken();
    ctx.commits(B);

    await expect(ctx.submit(REV_1, A, 'submit-1')).rejects.toMatchObject({
      code: 'head_mismatch',
    });

    expect(ctx.calls).toHaveLength(1);
    expect(await ctx.tables()).toEqual(ctx.afterPoll());
    expect(await ctx.store.db.selectFrom('submission').selectAll().execute()).toEqual([]);
    expect((await ctx.turn()).closed_at).toBeNull();
    expect(
      (await ctx.store.db.selectFrom('pr_snapshot').select('head_sha').executeTakeFirstOrThrow())
        .head_sha,
    ).toBe(B);
  });

  it('accepts a just-pushed head pending while the live read shows the stored head', async () => {
    const ctx = await taken({ mode: 'on', complete: true });
    ctx.commits(A);

    await expectPending(ctx, ctx.submit(REV_1, B, 'submit-1'), B, { stale_head_sha: A });

    expect(ctx.calls).toHaveLength(1);
    // The dispatcher in the same transaction keeps it pending: no new turn, the row not voided.
    expect(await ctx.store.db.selectFrom('turn').select('id').execute()).toHaveLength(1);
    expect(
      await ctx.store.db.selectFrom('submission').select('voided_at').executeTakeFirstOrThrow(),
    ).toEqual({ voided_at: null });
  });

  it.each(['merged', 'closed'] as const)(
    'refuses a submit while GitHub shows the stored head of a %s PR',
    async (state) => {
      const ctx = await taken({ mode: 'on', complete: true, pr: { state } });
      ctx.commits(A);

      await expect(ctx.submit(REV_1, B, 'submit-1')).rejects.toMatchObject({
        code: 'head_mismatch',
        hint: `The head of o/r#7 is ${A}; push the commit, then submit the head.`,
      });

      expect(await ctx.store.db.selectFrom('submission').selectAll().execute()).toEqual([]);
      expect((await ctx.turn()).closed_at).toBeNull();
    },
  );

  // Only a turn whose failed pending submit comes back with a new turn waits for a just-pushed
  // head; the Done wrap-up turn has no such hand-back (`dispatch` in domain/dispatch.ts).
  it.each([
    { column: 'dev', actor: WORKER_1, handsBack: true },
    { column: 'review', actor: REV_1, handsBack: true },
    { column: 'done', actor: WORKER_1, handsBack: false },
  ] as const)(
    'accepts a $column turn submit pending while GitHub shows the stored head only if handsBack is $handsBack',
    async ({ column, actor, handsBack }) => {
      const ctx = await setup({ mode: 'on', complete: true, column });
      await ctx.openTurn();
      await ctx.ack(actor);
      ctx.commits(A);

      const submitted = ctx.submit(actor, B, 'submit-1');

      const rows = () =>
        ctx.store.db
          .selectFrom('submission')
          .select(['column', 'commit_sha', 'pending_until', 'stale_head_sha', 'voided_at'])
          .execute();
      if (handsBack) {
        await expect(submitted).resolves.toMatchObject({ turn: 'T1', sha: B, status: 'pending' });
        expect(await rows()).toEqual([
          {
            column,
            commit_sha: B,
            pending_until: PENDING_UNTIL,
            stale_head_sha: A,
            voided_at: null,
          },
        ]);
        expect((await ctx.turn()).closed_reason).toBe('submitted');
      } else {
        await expect(submitted).rejects.toMatchObject({
          code: 'head_mismatch',
          hint: `The head of o/r#7 is ${A}; push the commit, then submit the head.`,
        });
        expect(await rows()).toEqual([]);
        expect((await ctx.turn()).closed_at).toBeNull();
      }
    },
  );

  it('refuses a live head that is neither the stored head nor the submitted sha', async () => {
    const ctx = await taken();
    ctx.commits(B);
    const c = 'c'.repeat(40);

    await expect(ctx.submit(REV_1, c, 'submit-1')).rejects.toMatchObject({
      code: 'head_mismatch',
      hint: `The head of o/r#7 is ${B}; push the commit, then submit the head.`,
    });

    expect(ctx.calls).toHaveLength(1);
    expect(await ctx.store.db.selectFrom('submission').selectAll().execute()).toEqual([]);
    expect((await ctx.turn()).closed_at).toBeNull();
    expect(await ctx.tables()).toEqual(ctx.afterPoll());
  });

  it("refuses the turn's own head while the PR shows a later stored head", async () => {
    const ctx = await taken();
    const c = 'c'.repeat(40);
    await ctx.observe(c);
    ctx.commits(c);

    await expect(ctx.submit(REV_1, A, 'submit-1')).rejects.toMatchObject({
      code: 'head_mismatch',
    });
    expect(await ctx.store.db.selectFrom('submission').selectAll().execute()).toEqual([]);
    expect((await ctx.turn()).closed_at).toBeNull();

    await expectPending(ctx, ctx.submit(REV_1, B, 'submit-2'), B, { stale_head_sha: c });
  });

  it('accepts a submit with no linked PR as pending', async () => {
    const ctx = await taken({ mode: 'on', complete: true });
    await unlinkAll(ctx);

    await expectPending(ctx, ctx.submit(REV_1, A, 'submit-1'), A, {
      pr_repo: null,
      pr_number: null,
    });

    expect(ctx.calls).toHaveLength(0);
    // The dispatcher in the same transaction holds the task: no move to Dev, no new turn.
    expect((await ctx.task()).column).toBe('review');
    expect(await ctx.store.db.selectFrom('turn').select('id').execute()).toHaveLength(1);
    expect((await ctx.history()).filter((event) => event.kind === 'task_submitted')).toMatchObject([
      { summary: `Turn submitted, pending confirmation: ${A}, basis tested` },
    ]);
    // The same key replays the pending result; a new key finds the turn closed.
    await expect(ctx.submit(REV_1, A, 'submit-1')).resolves.toMatchObject({ status: 'pending' });
    await expect(ctx.submit(REV_1, A, 'submit-2')).rejects.toMatchObject({ code: 'turn_closed' });
  });

  describe('submit without a commit', () => {
    const REASON = 'Findings are in the ticket; no code change.';
    const PR_HINT = (pr: string, head: string) =>
      `The task has pull request ${pr} at head ${head}; submit that head with \`board submit T1 <sha>\`.`;
    const submissions = (ctx: Awaited<ReturnType<typeof setup>>) =>
      ctx.store.db.selectFrom('submission').selectAll().execute();
    /** Turns the task's PR link into `kind`; the snapshot of o/r#7 is at A unless removed. */
    async function linked(ctx: Awaited<ReturnType<typeof setup>>, kind: string) {
      const link = (values: { pr_state: 'active' | 'conflict'; pr_open: 0 | 1 }) =>
        ctx.store.db.updateTable('link').set(values).where('entity', '=', 'pr').execute();
      const snapshot = (state: 'open' | 'closed' | 'merged') =>
        ctx.store.db.updateTable('pr_snapshot').set({ state }).execute();
      switch (kind) {
        case 'active closed':
          await link({ pr_state: 'active', pr_open: 0 });
          await snapshot('closed');
          break;
        case 'open conflict':
          await link({ pr_state: 'conflict', pr_open: 1 });
          break;
        case 'merged conflict':
          await link({ pr_state: 'conflict', pr_open: 0 });
          await snapshot('merged');
          break;
        case 'closed conflict':
          await link({ pr_state: 'conflict', pr_open: 0 });
          await snapshot('closed');
          break;
        case 'never polled':
          await ctx.store.db.deleteFrom('pr_snapshot').execute();
          break;
      }
    }

    it('closes a turn with no linked PR by a submit without a commit', async () => {
      const ctx = await taken({ mode: 'on', complete: true });
      await unlinkAll(ctx);
      const seen = (await ctx.events()).length;

      const result = await ctx.submitWithoutCommit(REV_1, 'nc-1', 'T1', { reason: REASON });

      expect(result).toEqual({
        task: { key: 'o/r#9', project: 'proj', column: 'dev', membership: 'active' },
        turn: 'T1',
        sha: null,
        status: 'confirmed',
      });
      expect(await ctx.turn()).toMatchObject({ closed_reason: 'submitted', closed_at: AT });
      expect(
        (await ctx.events()).slice(seen).filter((event) => event.kind === 'task_submitted'),
      ).toEqual([
        { kind: 'task_submitted', payload: { turn: 'T1', column: 'review', reason: REASON } },
      ]);
      expect(await submissions(ctx)).toEqual([]);
      expect(ctx.calls).toHaveLength(0);
      // Review has no PR to judge, so the dispatcher sends the task to Dev for one.
      expect((await ctx.task()).column).toBe('dev');
      expect(
        await ctx.store.db
          .selectFrom('turn')
          .select(['column', 'reason'])
          .where('closed_at', 'is', null)
          .execute(),
      ).toEqual([{ column: 'dev', reason: 'dev: no_pr' }]);
      expect((await ctx.history()).find((event) => event.kind === 'task_submitted')?.summary).toBe(
        `Turn submitted without a commit: ${REASON}`,
      );
      expect((await ctx.why()).submittedWithoutCommit).toBeUndefined();
      await expect(
        ctx.submitWithoutCommit(REV_1, 'nc-1', 'T1', { reason: REASON }),
      ).resolves.toEqual(result);
      await expect(
        ctx.submitWithoutCommit(REV_1, 'nc-2', 'T1', { reason: REASON }),
      ).rejects.toMatchObject({ code: 'turn_closed' });
    });

    it.each([
      {},
      { reason: '  ' },
      { reason: 'x', basis: 'tested' as const },
      { reason: 'x', from: A },
    ])('refuses a submit without a commit and with %o', async (input) => {
      const ctx = await taken({ mode: 'on', complete: true });
      await unlinkAll(ctx);
      const before = await ctx.tables();

      await expect(ctx.submitWithoutCommit(REV_1, 'nc-1', 'T1', input)).rejects.toMatchObject({
        code: 'submit_basis_invalid',
        hint: 'A submit without a commit takes a nonblank reason and no basis or from.',
      });

      expect(ctx.calls).toHaveLength(0);
      expect(await ctx.tables()).toEqual(before);
    });

    it.each([
      ['active open', 'o/r#7', A, 'confirmed'],
      ['active closed', 'o/r#7', A, 'confirmed'],
      ['open conflict', 'o/r#7', A, 'pending'],
      ['merged conflict', 'o/r#7', A, 'pending'],
      ['never polled', 'o/r#7', 'unknown', 'confirmed'],
    ] as const)(
      'refuses a submit without a commit while the task has a %s link',
      async (kind, pr, head, status) => {
        const ctx = await taken({ mode: 'on', complete: true });
        await linked(ctx, kind);
        const before = await ctx.tables();

        await expect(
          ctx.submitWithoutCommit(REV_1, 'nc-1', 'T1', { reason: REASON }),
        ).rejects.toMatchObject({ code: 'submit_sha_required', hint: PR_HINT(pr, head) });

        expect(ctx.calls).toHaveLength(0);
        expect(await ctx.tables()).toEqual(before);
        ctx.commits(A);
        await expect(ctx.submit(REV_1, A, 'sha-1')).resolves.toMatchObject({ sha: A, status });
      },
    );

    it('names the active link before an open conflict link', async () => {
      const ctx = await taken({ mode: 'on', complete: true });
      await ctx.store.db
        .insertInto('link')
        .values({
          task_id: 1,
          entity: 'pr',
          repo: 'o/r',
          number: 8,
          pr_state: 'conflict',
          session_id: null,
          role: null,
          source: 'manual',
          created_at: AT,
          ticket_key: null,
          pr_open: 1,
        })
        .execute();

      await expect(
        ctx.submitWithoutCommit(REV_1, 'nc-1', 'T1', { reason: REASON }),
      ).rejects.toMatchObject({ code: 'submit_sha_required', hint: PR_HINT('o/r#7', A) });
      expect(ctx.calls).toHaveLength(0);
    });

    it('accepts a submit without a commit with only a closed conflict link', async () => {
      const ctx = await taken({ mode: 'on', complete: true });
      await linked(ctx, 'closed conflict');

      await expect(
        ctx.submitWithoutCommit(REV_1, 'nc-1', 'T1', { reason: REASON }),
      ).resolves.toMatchObject({ turn: 'T1', sha: null, status: 'confirmed' });

      expect(await ctx.turn()).toMatchObject({ closed_reason: 'submitted' });
      expect(await submissions(ctx)).toEqual([]);
      expect(ctx.calls).toHaveLength(0);
    });
  });

  it('refuses a shadow submit with no linked PR', async () => {
    const ctx = await setup();
    await unlinkAll(ctx);
    const before = await ctx.tables();

    await expect(ctx.submit(REV_1, A, 'submit-1', 'o/r#9')).rejects.toMatchObject({
      code: 'head_mismatch',
      hint: 'The task has no active pull request; ask the operator to link it with `board link`, then submit its head.',
    });

    expect(ctx.calls).toHaveLength(0);
    expect(await ctx.tables()).toEqual(before);
  });

  const waitable: { name: string; result: Awaited<ReturnType<PollPr>> }[] = (
    [
      { kind: 'timeout', message: 'GitHub timed out' },
      {
        kind: 'failed',
        adapterKind: 'throttled',
        retryAt: '2026-11-04T08:05:00.000Z',
        message: 'Throttled',
      },
      { kind: 'stopped', message: 'Stopped' },
    ] satisfies PollPrError[]
  ).map((error) => ({ name: error.kind, result: err(error) }));
  it.each(waitable)('accepts a submit pending for $name', async ({ result }) => {
    const ctx = await taken();
    ctx.answers(result);

    await expectPending(ctx, ctx.submit(REV_1, A, 'submit-1'), A);

    expect(ctx.calls).toHaveLength(1);
  });

  const unavailable: { name: string; result?: Awaited<ReturnType<PollPr>> }[] = [
    ...(
      [
        { kind: 'blind', reason: 'auth', message: 'Bad token' },
        { kind: 'unknown_source', message: 'Unknown source' },
        { kind: 'unsupported', message: 'Unsupported' },
      ] satisfies PollPrError[]
    ).map((error) => ({ name: error.kind, result: err(error) })),
    { name: 'not_found', result: ok({ status: 'not_found' as const, observedAt: AT }) },
    { name: 'no poller' },
  ];
  it.each(unavailable)('answers github_unavailable for $name', async ({ name, result }) => {
    const ctx = await taken({ noPoller: name === 'no poller' });
    if (result !== undefined) ctx.answers(result);
    const before = await ctx.tables();

    const refused = ctx.submit(REV_1, A, 'submit-1');

    await expect(refused).rejects.toMatchObject({ code: 'github_unavailable' });
    expect(ctx.calls).toHaveLength(name === 'no poller' ? 0 : 1);
    expect(await ctx.tables()).toEqual(before);
  });

  it('names the poll timeout it waited for in the timeout hint of a shadow submit', async () => {
    const ctx = await setup();
    ctx.answers(err({ kind: 'timeout', message: 'GitHub timed out' }));

    const refused = ctx.submit(REV_1, A, 'submit-1', 'o/r#9');

    await expect(refused).rejects.toMatchObject({
      code: 'github_unavailable',
      hint: 'GitHub did not answer for o/r#7 within 10 s; wait a minute, then submit again. The board has had no complete GitHub poll since it started.',
    });
    expect(ctx.calls).toEqual([
      [SOURCE, { kind: 'pr', repo: 'o/r', number: 7 }, { timeoutMs: 10_000 }],
    ]);
  });

  describe('head confirmed by the last poll', () => {
    const LATER = '2026-11-04T08:01:00.000Z';
    const noAnswer: PollPrError[] = [
      { kind: 'timeout', message: 'GitHub timed out' },
      { kind: 'failed', adapterKind: 'transient', message: 'HTTP 502' },
      { kind: 'failed', adapterKind: 'unexpected', message: 'The poll step failed' },
      {
        kind: 'failed',
        adapterKind: 'throttled',
        retryAt: '2026-11-04T08:05:00.000Z',
        message: 'Throttled',
      },
    ];
    const label = (error: PollPrError) =>
      error.kind === 'failed' ? `failed ${error.adapterKind}` : error.kind;

    it.each(noAnswer.map((error) => [label(error), error] as const))(
      'accepts the polled head when GitHub gives no answer: %s',
      async (_, error) => {
        const ctx = await taken({ complete: true });
        ctx.answers(err(error));

        await expect(ctx.submit(REV_1, A, 'submit-1')).resolves.toMatchObject({
          turn: 'T1',
          sha: A,
          status: 'confirmed',
        });

        expect(
          await ctx.store.db.selectFrom('submission').select(['column', 'commit_sha']).execute(),
        ).toEqual([{ column: 'review', commit_sha: A }]);
        expect((await ctx.turn()).closed_reason).toBe('submitted');
        expect((await ctx.events()).filter((event) => event.kind === 'task_submitted')).toEqual([
          {
            kind: 'task_submitted',
            payload: {
              turn: 'T1',
              column: 'review',
              sha: A,
              basis: 'tested',
              confirmedByPoll: true,
            },
          },
        ]);
        expect(
          (await ctx.history()).filter((event) => event.kind === 'task_submitted'),
        ).toMatchObject([
          { summary: `Turn submitted on the head of the last poll: ${A}, basis tested` },
        ]);
      },
    );

    it('marks a shadow submit confirmed by the last poll', async () => {
      const ctx = await setup({ complete: true });
      ctx.answers(err({ kind: 'timeout', message: 'GitHub timed out' }));

      await expect(ctx.submit(REV_1, A, 'submit-1', 'o/r#9')).resolves.toMatchObject({
        turn: null,
        sha: A,
        status: 'confirmed',
      });

      expect((await ctx.events()).filter((event) => event.kind === 'task_submitted')).toEqual([
        {
          kind: 'task_submitted',
          payload: { column: 'review', sha: A, basis: 'tested', confirmedByPoll: true },
        },
      ]);
    });

    it('shows a live-confirmed submit as a plain submit in history', async () => {
      const ctx = await taken({ complete: true });
      ctx.commits(B);

      await ctx.submit(REV_1, B, 'submit-1');

      expect(
        (await ctx.history()).filter((event) => event.kind === 'task_submitted'),
      ).toMatchObject([{ summary: `Turn submitted: ${B}, basis tested` }]);
    });

    it('accepts a head the last poll did not see as pending', async () => {
      const ctx = await taken({ complete: true });
      ctx.answers(err({ kind: 'timeout', message: 'GitHub timed out' }));

      await expectPending(ctx, ctx.submit(REV_1, B, 'submit-1'), B);
    });

    it('refuses a shadow submit of a head the last poll did not see', async () => {
      const ctx = await setup({ complete: true });
      ctx.answers(err({ kind: 'timeout', message: 'GitHub timed out' }));
      const before = await ctx.tables();

      await expect(ctx.submit(REV_1, B, 'submit-1', 'o/r#9')).rejects.toMatchObject({
        code: 'github_unavailable',
        hint: `GitHub did not answer for o/r#7 within 10 s; wait a minute, then submit again. Its last poll saw head ${A}.`,
      });

      expect(await ctx.tables()).toEqual(before);
    });

    it('accepts a head seen before the last complete poll as pending', async () => {
      const ctx = await taken({ complete: true, completeAt: LATER });
      ctx.answers(err({ kind: 'failed', adapterKind: 'transient', message: 'HTTP 502' }));

      await expectPending(ctx, ctx.submit(REV_1, A, 'submit-1'), A);
    });

    it('refuses a shadow submit of a head seen before the last complete poll', async () => {
      const ctx = await setup({ complete: true, completeAt: LATER });
      ctx.answers(err({ kind: 'failed', adapterKind: 'transient', message: 'HTTP 502' }));
      const before = await ctx.tables();

      await expect(ctx.submit(REV_1, A, 'submit-1', 'o/r#9')).rejects.toMatchObject({
        code: 'github_unavailable',
        hint: `The GitHub poll of o/r#7 failed (transient); wait a minute, then submit again. The board last saw head ${A} at ${AT}, before its last complete GitHub poll.`,
      });

      expect(await ctx.tables()).toEqual(before);
    });

    it('refuses a live answer with another head even after a complete poll', async () => {
      const ctx = await taken({ complete: true });
      ctx.commits(B);

      await expect(ctx.submit(REV_1, A, 'submit-1')).rejects.toMatchObject({
        code: 'head_mismatch',
      });

      expect(await ctx.store.db.selectFrom('submission').selectAll().execute()).toEqual([]);
    });

    const SUBMIT_AGAIN: { name: string; result: Awaited<ReturnType<PollPr>>; hint: string }[] = [
      {
        name: 'timeout',
        result: err({ kind: 'timeout', message: 'GitHub timed out' }),
        hint: 'GitHub did not answer for o/r#7 within 10 s; wait a minute, then submit again. The board has had no complete GitHub poll since it started.',
      },
      {
        name: 'failed transient',
        result: err({ kind: 'failed', adapterKind: 'transient', message: 'HTTP 502' }),
        hint: 'The GitHub poll of o/r#7 failed (transient); wait a minute, then submit again. The board has had no complete GitHub poll since it started.',
      },
      {
        name: 'failed unexpected',
        result: err({ kind: 'failed', adapterKind: 'unexpected', message: 'Boom' }),
        hint: 'The GitHub poll of o/r#7 failed (unexpected); wait a minute, then submit again. The board has had no complete GitHub poll since it started.',
      },
      {
        name: 'failed throttled',
        result: err({
          kind: 'failed',
          adapterKind: 'throttled',
          retryAt: '2026-11-04T08:05:00.000Z',
          message: 'Throttled',
        }),
        hint: 'GitHub is throttled until 2026-11-04T08:05:00.000Z; submit again after that. The board has had no complete GitHub poll since it started.',
      },
      {
        name: 'stopped',
        result: err({ kind: 'stopped', message: 'Stopped' }),
        hint: 'The GitHub poller is not running; submit again once the daemon is up.',
      },
      {
        name: 'blind stale',
        result: err({ kind: 'blind', reason: 'stale', message: 'Stale' }),
        hint: 'The board has no recent complete GitHub poll for o/r#7; submit again in a few minutes, once GitHub answers its polls.',
      },
    ];
    it.each(SUBMIT_AGAIN)('accepts a turn submit pending after $name', async ({ result }) => {
      const ctx = await taken();
      ctx.answers(result);

      await expectPending(ctx, ctx.submit(REV_1, A, 'submit-1'), A);
    });

    it.each(SUBMIT_AGAIN)(
      'tells a shadow caller to submit again after $name',
      async ({ result, hint }) => {
        const ctx = await setup();
        ctx.answers(result);
        const before = await ctx.tables();

        await expect(ctx.submit(REV_1, A, 'submit-1', 'o/r#9')).rejects.toMatchObject({
          code: 'github_unavailable',
          hint,
        });

        expect(await ctx.tables()).toEqual(before);
      },
    );

    it.each(SUBMIT_AGAIN.filter(({ name }) => name === 'stopped' || name === 'blind stale'))(
      'accepts $name after a complete poll as pending',
      async ({ result }) => {
        const ctx = await taken({ complete: true });
        ctx.answers(result);

        await expectPending(ctx, ctx.submit(REV_1, A, 'submit-1'), A);
      },
    );

    it.each(SUBMIT_AGAIN.filter(({ name }) => name === 'stopped' || name === 'blind stale'))(
      'refuses a shadow submit after $name and a complete poll',
      async ({ result, hint }) => {
        const ctx = await setup({ complete: true });
        ctx.answers(result);
        const before = await ctx.tables();

        await expect(ctx.submit(REV_1, A, 'submit-1', 'o/r#9')).rejects.toMatchObject({
          code: 'github_unavailable',
          hint,
        });

        expect(await ctx.tables()).toEqual(before);
      },
    );

    const NO_REPEAT: {
      name: string;
      result?: Awaited<ReturnType<PollPr>>;
      hint: string;
    }[] = [
      {
        name: 'no poller',
        hint: 'This daemon runs no GitHub poller; repeating will not help; ask the operator to check the daemon.',
      },
      {
        name: 'blind auth',
        result: err({ kind: 'blind', reason: 'auth', message: 'Bad token' }),
        hint: 'The board cannot read o/r#7 (auth); repeating will not help; ask the operator to fix the GitHub access.',
      },
      {
        name: 'blind config',
        result: err({ kind: 'blind', reason: 'config', message: 'No token' }),
        hint: 'The board cannot read o/r#7 (config); repeating will not help; ask the operator to fix the GitHub access.',
      },
      {
        name: 'failed auth',
        result: err({ kind: 'failed', adapterKind: 'auth', message: 'Bad token' }),
        hint: 'The board cannot read o/r#7 (auth); repeating will not help; ask the operator to fix the GitHub access.',
      },
      {
        name: 'failed config',
        result: err({ kind: 'failed', adapterKind: 'config', message: 'Bad config' }),
        hint: 'The board cannot read o/r#7 (config); repeating will not help; ask the operator to fix the GitHub access.',
      },
      {
        name: 'unknown_source',
        result: err({ kind: 'unknown_source', message: 'Unknown source' }),
        hint: "The repo of o/r#7 is not in the project's repos; repeating will not help; ask the operator to add it to the config.",
      },
      {
        name: 'unsupported',
        result: err({ kind: 'unsupported', message: 'Unsupported' }),
        hint: 'This daemon cannot poll a pull request on demand; repeating will not help; ask the operator to update the daemon.',
      },
      {
        name: 'not_found',
        result: ok({ status: 'not_found' as const, observedAt: AT }),
        hint: "GitHub answered not_found for o/r#7; repeating will not help; ask the operator to check the board's GitHub access.",
      },
      {
        name: 'no_access',
        result: ok({ status: 'no_access' as const, observedAt: AT }),
        hint: "GitHub answered no_access for o/r#7; repeating will not help; ask the operator to check the board's GitHub access.",
      },
    ];
    it.each(NO_REPEAT)(
      'refuses $name after a complete poll and says repeating will not help',
      async ({ name, result, hint }) => {
        const ctx = await taken({ complete: true, noPoller: name === 'no poller' });
        if (result !== undefined) ctx.answers(result);
        const before = await ctx.tables();

        await expect(ctx.submit(REV_1, A, 'submit-1')).rejects.toMatchObject({
          code: 'github_unavailable',
          hint,
        });

        expect(await ctx.tables()).toEqual(before);
      },
    );
  });
  describe('shadow submit', () => {
    it('submits a shadow task by its key', async () => {
      const ctx = await setup();
      ctx.commits(B);

      await expect(ctx.submit(REV_1, B, 'submit-1', 'o/r#9')).resolves.toEqual({
        task: { key: 'o/r#9', project: 'proj', column: 'review', membership: 'active' },
        turn: null,
        sha: B,
        status: 'confirmed',
      });

      expect(
        await ctx.store.db
          .selectFrom('submission')
          .select(['column', 'epoch', 'commit_sha', 'author'])
          .execute(),
      ).toEqual([{ column: 'review', epoch: 0, commit_sha: B, author: REV_1 }]);
      expect((await ctx.events()).filter((event) => event.kind === 'task_submitted')).toEqual([
        { kind: 'task_submitted', payload: { column: 'review', sha: B, basis: 'tested' } },
      ]);
      expect(await ctx.store.db.selectFrom('turn').selectAll().execute()).toEqual([]);
      expect(ctx.calls).toEqual([
        [SOURCE, { kind: 'pr', repo: 'o/r', number: 7 }, { timeoutMs: 10_000 }],
      ]);
    });

    it('submits a shadow task by its short repo#N key', async () => {
      const ctx = await setup();
      ctx.commits(B);

      await expect(ctx.submit(REV_1, B, 'submit-1', 'r#9')).resolves.toMatchObject({
        task: { key: 'o/r#9', column: 'review' },
        turn: null,
        sha: B,
        status: 'confirmed',
      });

      expect(
        await ctx.store.db.selectFrom('submission').select(['column', 'commit_sha']).execute(),
      ).toEqual([{ column: 'review', commit_sha: B }]);
      expect(ctx.calls).toHaveLength(1);
    });

    it('refuses a session that does not execute the column', async () => {
      const ctx = await setup();
      ctx.commits(B);
      const before = await ctx.tables();

      for (const actor of [QA_1, WORKER_1]) {
        await expect(ctx.submit(actor, B, `submit-${actor}`, 'o/r#9')).rejects.toMatchObject({
          code: 'forbidden',
        });
      }

      expect(ctx.calls).toHaveLength(0);
      expect(withoutEvents(await ctx.tables())).toEqual(withoutEvents(before));
    });

    it('refuses a stale sha', async () => {
      const ctx = await setup();
      ctx.commits(B);

      await expect(ctx.submit(REV_1, A, 'submit-1', 'o/r#9')).rejects.toMatchObject({
        code: 'head_mismatch',
      });

      expect(ctx.calls).toHaveLength(1);
      expect(await ctx.store.db.selectFrom('submission').selectAll().execute()).toEqual([]);
    });

    it('refuses a submit by task key without a commit', async () => {
      const ctx = await setup();
      await unlinkAll(ctx);
      const before = await ctx.tables();

      await expect(
        ctx.submitWithoutCommit(REV_1, 'submit-1', 'o/r#9', { reason: 'No code.' }),
      ).rejects.toMatchObject({
        code: 'submit_sha_required',
        hint: 'A submit by task key needs the pull request head: `board submit o/r#9 <sha>`.',
      });
      await expect(
        ctx.submitWithoutCommit(QA_1, 'submit-2', 'o/r#9', { reason: 'No code.' }),
      ).rejects.toMatchObject({ code: 'forbidden' });

      expect(ctx.calls).toHaveLength(0);
      expect(withoutEvents(await ctx.tables())).toEqual(withoutEvents(before));
    });

    it('refuses a task key while the dispatcher is on', async () => {
      const ctx = await setup({ mode: 'on' });
      ctx.commits(B);
      const before = await ctx.tables();

      await expect(ctx.submit(REV_1, B, 'submit-1', 'o/r#9')).rejects.toMatchObject({
        code: 'wrong_id_kind',
      });

      expect(ctx.calls).toHaveLength(0);
      expect(await ctx.tables()).toEqual(before);
    });
  });
});

describe('turn refusals', () => {
  it('refuses a closed turn', async () => {
    const ctx = await taken();
    await scanTransaction(ctx.store, ctx.config, (trx) =>
      closeTurns(trx, { taskId: 1, reason: 'moved', at: new Date(AT) }),
    );
    const before = await ctx.tables();

    await expect(ctx.submit(REV_1, A, 'submit-1')).rejects.toMatchObject({ code: 'turn_closed' });
    await expect(ctx.return(REV_1, 'return-1')).rejects.toMatchObject({ code: 'turn_closed' });

    expect(ctx.calls).toHaveLength(0);
    expect(await ctx.tables()).toEqual(before);
  });

  it('refuses a turn of an earlier visit', async () => {
    const ctx = await taken();
    await ctx.store.transaction(async (trx) => {
      await trx.updateTable('task').set({ column_epoch: 1 }).execute();
    });
    const before = await ctx.tables();

    await expect(ctx.submit(REV_1, A, 'submit-1')).rejects.toMatchObject({ code: 'turn_closed' });
    await expect(ctx.return(REV_1, 'return-1')).rejects.toMatchObject({ code: 'turn_closed' });

    expect(ctx.calls).toHaveLength(0);
    expect(await ctx.tables()).toEqual(before);
  });

  it('refuses a late call after a return', async () => {
    const ctx = await taken();
    await ctx.return(REV_1, 'return-1');
    const before = await ctx.tables();

    await expect(ctx.submit(REV_1, A, 'submit-1')).rejects.toMatchObject({ code: 'turn_closed' });
    await expect(ctx.return(REV_1, 'return-2')).rejects.toMatchObject({ code: 'turn_closed' });

    expect(ctx.calls).toHaveLength(0);
    expect(await ctx.tables()).toEqual(before);
  });

  it('refuses another session and an untaken turn', async () => {
    const untaken = await setup();
    await untaken.openTurn();
    const fresh = await untaken.tables();
    await expect(untaken.submit(REV_1, A, 'submit-1')).rejects.toMatchObject({
      code: 'not_turn_taker',
    });
    await expect(untaken.return(REV_1, 'return-1')).rejects.toMatchObject({
      code: 'not_turn_taker',
    });
    expect(untaken.calls).toHaveLength(0);
    expect(await untaken.tables()).toEqual(fresh);

    const ctx = await taken();
    const before = await ctx.tables();
    await expect(ctx.submit(REV_2, A, 'submit-1')).rejects.toMatchObject({
      code: 'not_turn_taker',
    });
    await expect(ctx.return(REV_2, 'return-1')).rejects.toMatchObject({
      code: 'not_turn_taker',
    });
    expect(ctx.calls).toHaveLength(0);
    expect(await ctx.tables()).toEqual(before);

    await ctx.ack(REV_2);
    const takenOver = await ctx.tables();
    await expect(ctx.submit(REV_1, A, 'submit-2')).rejects.toMatchObject({
      code: 'not_turn_taker',
    });
    expect(ctx.calls).toHaveLength(0);
    expect(await ctx.tables()).toEqual(takenOver);
  });

  it('polls nothing for a caller the grants deny', async () => {
    const ctx = await setup({ column: 'dev' });
    expect((await ctx.openTurn()).role).toBe('worker');
    await ctx.ack(WORKER_1);
    await ctx.store.transaction(async (trx) => {
      await trx
        .updateTable('link')
        .set({ banned: 1 })
        .where('session_id', '=', 'worker-1')
        .execute();
    });
    const before = await ctx.events();
    const unchanged = await ctx.tables();

    await expect(ctx.submit(WORKER_1, A, 'submit-1')).rejects.toMatchObject({
      code: 'forbidden',
    });

    expect(ctx.calls).toHaveLength(0);
    expect((await ctx.events()).slice(before.length).map((event) => event.kind)).toEqual([
      'operation_denied',
    ]);
    expect(withoutEvents(await ctx.tables())).toEqual(withoutEvents(unchanged));
  });
});

describe('task.return', () => {
  it('returns the task to Dev with a code block on the worker', async () => {
    const ctx = await taken();
    const epoch = (await ctx.task()).column_epoch;
    const seen = (await ctx.events()).length;

    const result = await ctx.return(REV_1, 'return-1');

    expect(result).toMatchObject({
      task: { key: 'o/r#9', column: 'dev' },
      block: {
        id: 'B1',
        type: 'code',
        state: 'open',
        author: REV_1,
        addressee: 'worker',
        reason: 'Handle the empty list.',
      },
    });
    expect(await ctx.task()).toMatchObject({
      column: 'dev',
      column_epoch: epoch + 1,
      left_moves: 1,
      last_change_at: AT,
    });
    expect(await ctx.store.db.selectFrom('block').selectAll().execute()).toEqual([
      expect.objectContaining({
        type: 'code',
        state: 'open',
        addressee_role: 'worker',
        reason: 'Handle the empty list.',
      }),
    ]);
    expect(
      await ctx.store.db
        .selectFrom('notification')
        .select(['kind', 'role', 'block_id'])
        .where('kind', '=', 'block')
        .execute(),
    ).toEqual([{ kind: 'block', role: 'worker', block_id: 1 }]);
    expect(await ctx.store.db.selectFrom('outbox').selectAll().execute()).toEqual([]);
    expect((await ctx.events()).slice(seen)).toEqual([
      { kind: 'block_opened', payload: { block: 'B1', type: 'code', addressee: 'worker' } },
      { kind: 'turn_closed', payload: { turn: 'T1', outcome: 'returned' } },
      { kind: 'task_moved', payload: { from: 'review', to: 'dev', turn: 'T1', block: 'B1' } },
    ]);
    expect(await ctx.turn()).toMatchObject({ closed_reason: 'returned', closed_at: AT });
    expect(ctx.calls).toHaveLength(0);
  });

  /**
   * A review turn on a board with the dispatcher on, returned to Dev by rev-1: T2, B1. `noWorker`
   * drops the worker's session link before the return, so the Dev turn goes to the operator.
   * `complete: false` leaves GitHub and Spur unpolled, so the return's dispatch opens no Dev turn.
   * `noSlack` adds session `ops-1` of the operator Spur project, which then gets operator rings.
   * `blind` stores a blind source before the return; `busy` shows worker-1 mid-turn; `provider`
   * adds the worker project on `sessions:provider`; `parked` shows worker-1 parked for silence.
   */
  async function returnedToDev(
    options: {
      devOrchestrator?: string;
      noWorker?: boolean;
      complete?: boolean;
      noSlack?: boolean;
      blind?: string | readonly string[];
      busy?: boolean;
      parked?: boolean;
      provider?: boolean;
      reviewLimits?: ReviewLimits;
      /** Journals one External Review round before the return, as a change request does. */
      externalRound?: boolean;
    } = {},
  ) {
    const green = { name: 'ci', state: 'success' as const, completedAt: AT };
    const ctx = await taken({
      mode: 'on',
      complete: options.complete ?? true,
      pr: { requiredChecks: [green], feedback: [], feedbackComplete: true },
      ...(options.devOrchestrator === undefined
        ? {}
        : { devOrchestrator: options.devOrchestrator }),
      ...(options.noSlack === true ? { noSlack: true } : {}),
      ...(options.provider === true ? { provider: true } : {}),
      ...(options.reviewLimits === undefined ? {} : { reviewLimits: options.reviewLimits }),
    });
    for (const source of typeof options.blind === 'string'
      ? [options.blind]
      : (options.blind ?? []))
      await ctx.store.db
        .insertInto('source_state')
        .values({ ...sampleRows.source_state, source, blind_reason: 'stale' })
        .onConflict((oc) => oc.column('source').doUpdateSet({ blind_reason: 'stale' }))
        .execute();
    if (options.busy === true) await workerHealth(ctx, 'working');
    if (options.parked === true) await parkWorker(ctx);
    if (options.externalRound === true) await journalExternalRound(ctx);
    if (options.noSlack === true) {
      const worker = await ctx.store.db
        .selectFrom('session_snapshot')
        .selectAll()
        .where('id', '=', 'worker-1')
        .executeTakeFirstOrThrow();
      const { detail } = worker;
      await ctx.store.db
        .insertInto('session_snapshot')
        .values({
          ...worker,
          id: 'ops-1',
          spur_project: 'ops',
          detail: JSON.stringify({
            ...(JSON.parse(detail) as object),
            id: 'ops-1',
            spurProject: 'ops',
          }),
        })
        .execute();
    }
    if (options.noWorker === true)
      await ctx.store.db.deleteFrom('link').where('session_id', '=', 'worker-1').execute();
    const clock = { now: () => Date.parse(AT) };
    const registry = createOperationRegistry({
      config: ctx.config,
      clock,
      completeSince: new Map(),
    });
    const apply = createApply({ store: ctx.store, clock, config: ctx.config });
    await ctx.return(REV_1, 'return-1');
    const block = () =>
      ctx.store.db.selectFrom('block').selectAll().where('id', '=', 1).executeTakeFirstOrThrow();
    const unblocked = async () =>
      (await ctx.events()).filter((event) => event.kind === 'block_unblocked');
    return { ctx, registry, apply, block, unblocked };
  }

  it.each(['no PR', 'linked PR'] as const)(
    'refuses a submit without a commit on a Dev turn (%s)',
    async (link) => {
      const { ctx, block } = await returnedToDev();
      await ctx.ack(WORKER_1, 'T2');
      if (link === 'no PR') await unlinkAll(ctx);
      const before = await ctx.tables();

      await expect(
        ctx.submitWithoutCommit(WORKER_1, 'dev-1', 'T2', { reason: 'x' }),
      ).rejects.toMatchObject({
        code: 'submit_sha_required',
        hint:
          link === 'no PR'
            ? 'Dev needs a pull request: open one, then submit its head with `board submit T2 <sha>`; a task without code ends when its ticket is done and no worker is live.'
            : 'The task has pull request o/r#7 at head ' +
              A +
              '; submit that head with `board submit T2 <sha>`.',
      });

      expect(await ctx.tables()).toEqual(before);
      expect(await block()).toMatchObject({ type: 'code', state: 'open' });
    },
  );

  /**
   * A Spur sender over `ctx` with its own clock. `sent` holds every delivered ring; `tick(at)`
   * reconciles doorbells at `at` and runs two sender ticks, as each sends at most one doorbell.
   * Spur refuses for good each ring whose text `rejects` matches.
   */
  function returnRinger(
    ctx: Awaited<ReturnType<typeof returnedToDev>>['ctx'],
    rejects: (text: string) => boolean = () => false,
  ) {
    const sent: { session: string; text: string }[] = [];
    let now = Date.parse(AT);
    const sender = createSender({
      store: ctx.store,
      config: ctx.config,
      spur: {
        send(session, text) {
          if (rejects(text)) return Promise.reject(new SpurRejectedError('session gone'));
          sent.push({ session, text });
          return Promise.resolve();
        },
      },
      now: () => new Date(now),
      spaceIntervalMs: 0,
    });
    const blockNotice = () =>
      ctx.store.db
        .selectFrom('notification')
        .selectAll()
        .where('kind', '=', 'block')
        .where('block_id', '=', 1)
        .executeTakeFirstOrThrow();
    return {
      sent,
      blockNotice,
      async tick(at = AT) {
        now = Date.parse(at);
        await ctx.ring(at);
        await sender.tick();
        await sender.tick();
      },
      async blockRings() {
        const id = String((await blockNotice()).id);
        return sent.filter((entry) => entry.text.includes(`(N${id}-`));
      },
      /** The doorbell outbox rows of the code block's notification. */
      async blockRows() {
        const id = String((await blockNotice()).id);
        return ctx.store.db
          .selectFrom('outbox')
          .select(['dedupe_key', 'state'])
          .where('dedupe_key', 'like', `doorbell:${id}:%`)
          .execute();
      },
    };
  }

  const RING_OFFSETS = [120_000, 420_000, 1_320_000, 2_220_000];
  const at = (offset: number) => new Date(Date.parse(AT) + offset).toISOString();

  it('taking the Dev turn of a return reads its code block', async () => {
    const { ctx } = await returnedToDev();
    const ringer = returnRinger(ctx);
    const blockNotice = await ringer.blockNotice();
    const turnNotice = await ctx.turnNotice(2);
    await ringer.tick();

    // The return rings its worker once, for the turn; the block waits for the take.
    expect(ringer.sent).toEqual([
      { session: 'worker-1', text: expect.stringContaining('o/r#9 turn T2:') as string },
    ]);
    expect(await ringer.blockRings()).toEqual([]);
    expect(await ringer.blockRows()).toEqual([]);
    expect(await ringer.blockNotice()).toMatchObject({ rings: 0, recipient_session: 'worker-1' });
    const inbox = await ctx.inbox(WORKER_1);
    expect(inbox.turns.map((turn) => turn.id)).toEqual(['T2']);
    expect(inbox.blocks.map((block) => block.id)).toEqual(['B1']);
    const seen = (await ctx.events()).length;
    expect((await ctx.events()).filter((event) => event.kind === 'doorbell_rung')).toEqual([
      {
        kind: 'doorbell_rung',
        payload: expect.objectContaining({ doorbell: `N${String(turnNotice.id)}` }) as unknown,
      },
    ]);

    await ctx.ack(WORKER_1, 'T2');

    expect((await ctx.events()).slice(seen)).toEqual([
      { kind: 'doorbell_read', payload: { doorbell: `N${String(turnNotice.id)}` } },
      { kind: 'turn_taken', payload: { turn: 'T2', taker: WORKER_1 } },
      { kind: 'doorbell_read', payload: { doorbell: `N${String(blockNotice.id)}` } },
    ]);
    for (const offset of RING_OFFSETS) await ringer.tick(at(offset));
    expect(await ringer.blockRings()).toEqual([]);
    expect(await ringer.blockNotice()).toMatchObject({ acked_at: AT });
    expect(
      await ctx.store.db
        .selectFrom('operator_item')
        .select('item_key')
        .where('kind', '=', 'worker_not_reading')
        .execute(),
    ).toEqual([]);
  });

  it.each(['qa', 'operator'])(
    'a return to a Dev bound to %s rings the worker for its code block at once',
    async (devOrchestrator) => {
      const { ctx } = await returnedToDev({ devOrchestrator });
      const ringer = returnRinger(ctx);

      await ringer.tick();

      const id = String((await ringer.blockNotice()).id);
      expect(await ringer.blockRings()).toEqual([
        { session: 'worker-1', text: `o/r#9 block B1: check board inbox (N${id}-1)` },
      ]);
      // An orchestrator-bound Dev turn goes to the task's linked orchestrator, not the worker; an
      // operator-bound one has no notification with Slack on.
      const turns = await ctx.store.db
        .selectFrom('notification')
        .select('role')
        .where('kind', '=', 'turn')
        .where('turn_id', '=', 2)
        .execute();
      expect(turns).toEqual(devOrchestrator === 'qa' ? [{ role: 'orchestrator:dev' }] : []);
      expect(ringer.sent.filter((entry) => entry.session === 'worker-1')).toHaveLength(1);
    },
  );

  it('a Dev turn ring bound for another session leaves the code block to ring at once', async () => {
    const { ctx } = await returnedToDev();
    // Both rows are worker rings; the turn's now resolves to qa-1, a live author session it
    // prefers, while the block's still resolves to the linked worker-1.
    await ctx.store.db
      .updateTable('notification')
      .set({ author_session: 'qa-1' })
      .where('kind', '=', 'turn')
      .where('turn_id', '=', 2)
      .execute();
    const ringer = returnRinger(ctx);

    await ringer.tick();

    const id = String((await ringer.blockNotice()).id);
    expect(await ringer.blockRings()).toEqual([
      { session: 'worker-1', text: `o/r#9 block B1: check board inbox (N${id}-1)` },
    ]);
    expect(
      ringer.sent.filter((entry) => entry.text.includes('turn T2:')).map(({ session }) => session),
    ).toEqual(['qa-1']);
  });

  it("an escalated return block rings its new addressee though the operator's Dev turn is untaken", async () => {
    const { ctx, registry, apply } = await returnedToDev({
      devOrchestrator: 'operator',
      noSlack: true,
    });
    const ringer = returnRinger(ctx);
    await ringer.tick();
    expect(ringer.sent.filter((entry) => entry.text.includes('turn T2:'))).toEqual([
      { session: 'ops-1', text: expect.stringContaining('turn T2:') as string },
    ]);

    await apply(registry['block.escalate'], { block: 'B1' }, WORKER_1, 'esc-b1');
    await ringer.tick(at(1_000));

    const escalated = await ctx.store.db
      .selectFrom('notification')
      .select('id')
      .where('source_key', '=', 'block:1:operator')
      .executeTakeFirstOrThrow();
    expect(
      ringer.sent.filter((entry) => entry.text.includes(`(N${String(escalated.id)}-`)),
    ).toEqual([
      {
        session: 'ops-1',
        text: expect.stringContaining(`block B1:`) as string,
      },
    ]);
    expect((await ctx.turnNotice(2)).acked_at).toBeNull();
  });

  it('a return whose dispatch opened no Dev turn rings the code block at once', async () => {
    const { ctx } = await returnedToDev({ complete: false });
    const ringer = returnRinger(ctx);
    expect(
      await ctx.store.db
        .selectFrom('turn')
        .select('id')
        .where('column', '=', 'dev')
        .where('closed_at', 'is', null)
        .execute(),
    ).toEqual([]);

    await ringer.tick();

    const id = String((await ringer.blockNotice()).id);
    expect(await ringer.blockRings()).toEqual([
      { session: 'worker-1', text: `o/r#9 block B1: check board inbox (N${id}-1)` },
    ]);
  });

  it('a Dev turn closed untaken lets its code block ring', async () => {
    const { ctx, block } = await returnedToDev();
    const ringer = returnRinger(ctx);
    await ringer.tick();
    expect(await ringer.blockRings()).toEqual([]);

    await ctx.move('review');

    expect(
      await ctx.store.db
        .selectFrom('turn')
        .select('closed_reason')
        .where('id', '=', 2)
        .executeTakeFirstOrThrow(),
    ).toEqual({ closed_reason: 'corrected' });
    expect(await block()).toMatchObject({ state: 'open' });
    expect(await ringer.blockNotice()).toMatchObject({ acked_at: null, rings: 0 });
    const delivered = at(1_000);
    await ringer.tick(delivered);
    const id = String((await ringer.blockNotice()).id);
    expect(await ringer.blockRings()).toEqual([
      { session: 'worker-1', text: `o/r#9 block B1: check board inbox (N${id}-1)` },
    ]);
    expect(await ringer.blockNotice()).toMatchObject({
      rings: 1,
      next_at: new Date(Date.parse(delivered) + ctx.config.doorbells.firstRetryMs).toISOString(),
    });
  });

  it.each([
    {
      name: 'delivered to the current session, its series exhausted',
      refused: false,
      oldRing: false,
      offsets: RING_OFFSETS,
      exhausted: true,
      rings: false,
    },
    {
      name: 'refused for good before any delivery',
      refused: true,
      oldRing: false,
      offsets: [1_000],
      exhausted: true,
      rings: true,
    },
    {
      name: 'delivered to an old session, refused for good to the current one',
      refused: true,
      oldRing: true,
      offsets: [1_000],
      exhausted: true,
      rings: true,
    },
    {
      name: 'delivered to the current session, not yet exhausted',
      refused: false,
      oldRing: false,
      offsets: [],
      exhausted: false,
      rings: false,
    },
  ])('a Dev turn ring $name: the code block rings $rings', async (row) => {
    const { ctx } = await returnedToDev();
    const turnNotice = await ctx.turnNotice(2);
    if (row.oldRing)
      await ctx.store.db
        .insertInto('outbox')
        .values({
          kind: 'doorbell',
          dedupe_key: `doorbell:${String(turnNotice.id)}:worker-old:1`,
          payload: JSON.stringify({ session: 'worker-old', text: 'earlier ring' }),
          state: 'done',
          next_at: AT,
          last_error: null,
          external_ref: null,
          parent_outbox_id: null,
          first_attempt_at: null,
        })
        .execute();
    const ringer = returnRinger(ctx, (text) => row.refused && text.includes('turn T2:'));

    await ringer.tick();
    for (const offset of row.offsets) await ringer.tick(at(offset));

    expect((await ctx.turnNotice(2)).exhausted_at !== null).toBe(row.exhausted);
    expect(ringer.sent.some((entry) => entry.text.includes('turn T2:'))).toBe(!row.refused);
    const id = String((await ringer.blockNotice()).id);
    expect(await ringer.blockRings()).toEqual(
      row.rings
        ? [{ session: 'worker-1', text: `o/r#9 block B1: check board inbox (N${id}-1)` }]
        : [],
    );
    if (!row.rings) {
      expect(await ringer.blockNotice()).toMatchObject({ rings: 0 });
      expect(await ringer.blockRows()).toEqual([]);
    }
    if (row.offsets === RING_OFFSETS)
      expect(
        await ctx.store.db
          .selectFrom('operator_item')
          .select('kind')
          .where('kind', '=', 'worker_not_reading')
          .where('cleared_at', 'is', null)
          .execute(),
      ).toHaveLength(1);
  });

  it('a code block whose ring was once delivered is not held', async () => {
    const { ctx } = await returnedToDev();
    const ringer = returnRinger(ctx);
    const id = String((await ringer.blockNotice()).id);
    await ctx.store.db
      .insertInto('outbox')
      .values({
        kind: 'doorbell',
        dedupe_key: `doorbell:${id}:worker-old:1`,
        payload: JSON.stringify({ session: 'worker-old', text: 'earlier ring' }),
        state: 'done',
        next_at: AT,
        last_error: null,
        external_ref: null,
        parent_outbox_id: null,
        first_attempt_at: null,
      })
      .execute();

    await ringer.tick();

    expect(await ringer.blockRings()).toEqual([
      { session: 'worker-1', text: `o/r#9 block B1: check board inbox (N${id}-1)` },
    ]);
    expect(ringer.sent.filter((entry) => entry.text.includes('turn T2:'))).toHaveLength(1);
  });

  /** After the first ring window of a return made at `AT`: when a blind source reads again. */
  const LATER = at(130_000);

  /** Every source polled to the end since `AT`, as a pass after the outage sees them. */
  const ALL_COMPLETE: ReadonlyMap<string, string> = new Map([
    [SOURCE, AT],
    ['spur', AT],
    ['sessions:provider', AT],
  ]);

  /**
   * A return made while source `blind` is stored blind, with the tools of the hold table:
   * `recover(when, complete)` clears the blindness and runs the dispatch pass of that poll with
   * the complete-poll map `complete`, as `observe` does; `setBlind(source, reason)` stores a
   * source blind or clears it; `park()` shows worker-1 parked for silence; `externalRound()`
   * journals one External Review round; `markers()` lists the stored return waits; `worker()` the
   * rings worker-1 got. `restarted` makes the return with an empty complete-poll map, as right
   * after a daemon restart; `parked: 'before'` parks worker-1 before the return. `unseen` stores
   * nothing blind: `blind` is only unseen by the return's pass, as a session source on its first
   * poll after a restart while GitHub and Spur have completed theirs.
   */
  async function blindReturn(row: {
    blind: string;
    unseen?: boolean;
    /** A second source stored blind with `blind`, which `recover` leaves blind. */
    alsoBlind?: string;
    provider?: boolean;
    busy?: boolean;
    devOrchestrator?: string;
    reviewLimits?: ReviewLimits;
    externalRound?: boolean;
    restarted?: boolean;
    parked?: 'before' | 'after';
  }) {
    const returned = await returnedToDev({
      ...(row.externalRound === true ? { externalRound: true } : {}),
      ...(row.unseen === true
        ? {}
        : { blind: row.alsoBlind === undefined ? row.blind : [row.blind, row.alsoBlind] }),
      ...(row.reviewLimits === undefined ? {} : { reviewLimits: row.reviewLimits }),
      ...(row.provider === true ? { provider: true } : {}),
      ...(row.busy === true ? { busy: true } : {}),
      ...(row.devOrchestrator === undefined ? {} : { devOrchestrator: row.devOrchestrator }),
      ...(row.restarted === true ? { complete: false } : {}),
      ...(row.parked === 'before' ? { parked: true } : {}),
    });
    const { ctx } = returned;
    const ringer = returnRinger(ctx);
    const setBlind = (source: string, reason: 'stale' | null) =>
      ctx.store.db
        .insertInto('source_state')
        .values({ ...sampleRows.source_state, source, blind_reason: reason })
        .onConflict((oc) => oc.column('source').doUpdateSet({ blind_reason: reason }))
        .execute();
    return {
      ...returned,
      ringer,
      setBlind,
      park: () => parkWorker(ctx),
      externalRound: () => journalExternalRound(ctx),
      async recover(when: string, complete: ReadonlyMap<string, string> = ALL_COMPLETE) {
        await setBlind(row.blind, null);
        await scanTransaction(
          ctx.store,
          ctx.config,
          (trx) => dispatchTasks(trx, [1], { config: ctx.config, at: new Date(when), complete }),
          { now: () => Date.parse(when) },
        );
      },
      markers: () =>
        ctx.store.db
          .selectFrom('meta')
          .select('key')
          .where('key', 'like', 'return_turn_wait:%')
          .execute(),
      worker: () => ringer.sent.filter((entry) => entry.session === 'worker-1'),
      rungs: async () => (await ctx.events()).filter((event) => event.kind === 'doorbell_rung'),
      doorbellRows: () =>
        ctx.store.db.selectFrom('outbox').select('id').where('kind', '=', 'doorbell').execute(),
    };
  }
  type BlindReturn = Awaited<ReturnType<typeof blindReturn>>;

  const turnRing = (turn: string) => ({
    session: 'worker-1',
    text: expect.stringContaining(`o/r#9 turn ${turn}:`) as string,
  });
  const blockRing = async (t: BlindReturn) => ({
    session: 'worker-1',
    text: `o/r#9 block B1: check board inbox (N${String((await t.ringer.blockNotice()).id)}-1)`,
  });

  /** Nothing rings while the source is blind; after `recover`, the Dev turn T2 alone rings. */
  async function heldUntilRecovery(t: BlindReturn) {
    await t.ringer.tick();
    await t.ringer.tick(at(RING_OFFSETS[0] ?? 0));
    expect(t.ringer.sent).toEqual([]);
    expect(await t.ringer.blockRows()).toEqual([]);
    expect(await t.markers()).toHaveLength(1);
    const blind = await t.ctx.inbox(WORKER_1);
    expect(blind.turns.map((turn) => turn.id)).toEqual([]);
    expect(blind.blocks.map((block) => block.id)).toEqual(['B1']);
    await t.recover(LATER);
    await t.ringer.tick(LATER);
  }

  async function takesTheTurn(t: BlindReturn, turn: string) {
    const seen = (await t.ctx.events()).length;
    await t.ctx.ack(WORKER_1, turn);
    expect((await t.ctx.events()).slice(seen)).toContainEqual({
      kind: 'doorbell_read',
      payload: { doorbell: `N${String((await t.ringer.blockNotice()).id)}` },
    });
    expect(await t.markers()).toEqual([]);
  }

  async function expectOneTurnRing(t: BlindReturn) {
    expect(t.ringer.sent).toEqual([turnRing('T2')]);
    expect(await t.ringer.blockRings()).toEqual([]);
    expect(await t.ringer.blockRows()).toEqual([]);
    expect(await t.rungs()).toEqual([
      {
        kind: 'doorbell_rung',
        payload: expect.objectContaining({
          doorbell: `N${String((await t.ctx.turnNotice(2)).id)}`,
        }) as unknown,
      },
    ]);
    const inbox = await t.ctx.inbox(WORKER_1);
    expect(inbox.turns.map((turn) => turn.id)).toEqual(['T2']);
    expect(inbox.blocks.map((block) => block.id)).toEqual(['B1']);
    await takesTheTurn(t, 'T2');
  }

  /**
   * A return whose Dev turn something besides session blindness holds back rings as in 2.9.1: no
   * stored wait, the block rings the reachable worker at once, and a later leave of Dev acks
   * nothing unsent.
   */
  async function ringsAsBefore(t: BlindReturn) {
    expect(await t.markers()).toEqual([]);
    await t.ringer.tick();
    expect(await t.ringer.blockRings()).toEqual([await blockRing(t)]);
    await t.ctx.move('review');
    await t.ringer.tick(at(1_000));
    expect((await t.ringer.blockNotice()).acked_at).toBeNull();
    expect(await t.markers()).toEqual([]);
  }

  type BoardConfig = BlindReturn['ctx']['config'];
  const shadowMode = (config: BoardConfig): BoardConfig => ({
    ...config,
    projects: config.projects.map((project) => ({
      ...project,
      dispatcher: { ...project.dispatcher, mode: 'shadow' as const },
    })),
  });
  const devBoundToQa = (config: BoardConfig): BoardConfig => ({
    ...config,
    projects: config.projects.map((project) => ({
      ...project,
      columns: project.columns.map((column) =>
        column.id === 'dev' ? { ...column, orchestrator: 'qa' } : column,
      ),
    })),
  });

  /**
   * A stored wait whose Dev turn something besides session blindness keeps closed after the
   * return, from `change` on, ends at the next reconcile, here under `config`, and the block rings
   * the reachable worker while the source stays blind.
   */
  async function releasedLater(
    t: BlindReturn,
    config: BoardConfig,
    change: () => Promise<unknown> = () => Promise.resolve(),
  ) {
    await t.ringer.tick();
    expect(t.ringer.sent).toEqual([]);
    expect(await t.markers()).toHaveLength(1);
    await change();
    await reconcileDueDoorbells(t.ctx.store, config, new Date(at(1_000)));
    expect(await t.markers()).toEqual([]);
    await t.ringer.tick(at(1_000));
    expect(await t.ringer.blockRings()).toEqual([await blockRing(t)]);
  }

  /** A course check the return raised holds the block as in 2.9.1: no wait, nothing acked. */
  async function courseCheckHolds(t: BlindReturn) {
    expect(
      await t.ctx.store.db
        .selectFrom('operator_item')
        .select('kind')
        .where('cleared_at', 'is', null)
        .execute(),
    ).toContainEqual({ kind: 'course_check' });
    expect(await t.markers()).toEqual([]);
    await t.ringer.tick();
    await t.ctx.move('review');
    await t.ringer.tick(at(1_000));
    expect(t.worker()).toEqual([]);
    expect((await t.ringer.blockNotice()).acked_at).toBeNull();
    expect(await t.markers()).toEqual([]);
  }

  /** Inside the first ring window, before a delivered block rings a second time. */
  const SOON = at(60_000);

  /** The block stays listed to the worker in `board inbox`, whether it rang or not. */
  async function stillListed(t: BlindReturn) {
    expect((await t.ctx.inbox(WORKER_1)).blocks.map((block) => block.id)).toEqual(['B1']);
  }

  /** The block of the open course check item of the task; fails when none is open. */
  async function courseBlock(t: BlindReturn): Promise<string> {
    const item = await t.ctx.store.db
      .selectFrom('operator_item')
      .select('block_id')
      .where('kind', '=', 'course_check')
      .where('cleared_at', 'is', null)
      .executeTakeFirstOrThrow();
    return `B${String(item.block_id)}`;
  }

  /** Answers the open course check as its addressee, the operator on this board. */
  async function answerCourse(t: BlindReturn) {
    await t.apply(
      t.registry['block.answer'],
      { block: await courseBlock(t), text: 'Keep going.' },
      'operator',
      'answer-course',
    );
  }

  /** A pass of the External Review course check rows up to its raise: no ring yet. */
  async function courseRaisedOnRecovery(t: BlindReturn) {
    expect(await t.markers()).toHaveLength(1);
    await t.externalRound();
    await t.recover(SOON);
    await courseBlock(t);
    await t.ringer.tick(SOON);
    expect(t.worker()).toEqual([]);
  }

  /** The rings worker-1 got that are not the course note of the course check. */
  const notNote = (t: BlindReturn, course: string) =>
    t.worker().filter((entry) => !entry.text.includes(`block ${course}:`));

  it.each<{
    name: string;
    blind: string;
    unseen?: boolean;
    alsoBlind?: string;
    provider?: boolean;
    busy?: boolean;
    devOrchestrator?: string;
    reviewLimits?: ReviewLimits;
    externalRound?: boolean;
    restarted?: boolean;
    parked?: 'before' | 'after';
    run: (t: BlindReturn) => Promise<void>;
  }>([
    {
      name: 'idle worker, recovers: one ring, the Dev turn',
      blind: 'spur',
      run: async (t) => {
        await heldUntilRecovery(t);
        await expectOneTurnRing(t);
      },
    },
    {
      name: 'idle Spur worker, recovers: one ring, the Dev turn',
      blind: 'sessions:provider',
      provider: true,
      run: async (t) => {
        await heldUntilRecovery(t);
        await expectOneTurnRing(t);
      },
    },
    {
      name: 'Spur worker busy through the recovery: one ring once idle, the Dev turn',
      blind: 'sessions:provider',
      provider: true,
      busy: true,
      run: async (t) => {
        await heldUntilRecovery(t);
        expect(t.ringer.sent).toEqual([]);
        await workerHealth(t.ctx, 'waiting');
        await t.ringer.tick(at(140_000));
        await expectOneTurnRing(t);
      },
    },
    {
      name: 'stays blind: nothing rings and nothing ends',
      blind: 'spur',
      run: async (t) => {
        await t.ringer.tick();
        for (const offset of RING_OFFSETS) await t.ringer.tick(at(offset));
        expect(t.ringer.sent).toEqual([]);
        expect(await t.doorbellRows()).toEqual([]);
        expect(await t.ringer.blockNotice()).toMatchObject({ rings: 0, acked_at: null });
        expect(
          await t.ctx.store.db
            .selectFrom('operator_item')
            .select('kind')
            .where('kind', '=', 'worker_not_reading')
            .execute(),
        ).toEqual([]);
        expect(await t.markers()).toHaveLength(1);
      },
    },
    {
      name: 'block answered while blind: the wait ends, the Dev turn rings later',
      blind: 'spur',
      run: async (t) => {
        await t.ringer.tick();
        await t.apply(
          t.registry['block.unblock'],
          { mode: 'done', block: 'B1', ref: 'o/r#7' },
          WORKER_1,
          'unblock-b1',
        );
        await t.ringer.tick(at(1_000));
        expect(t.worker()).toEqual([]);
        expect((await t.ringer.blockNotice()).acked_at).not.toBeNull();
        expect(await t.markers()).toEqual([]);
        await t.recover(LATER);
        await t.ringer.tick(LATER);
        expect(t.worker()).toEqual([turnRing('T2')]);
        expect(await t.ringer.blockRows()).toEqual([]);
      },
    },
    {
      name: 'task leaves Dev while blind (epoch bump): the block ring ends unrung',
      blind: 'spur',
      run: async (t) => {
        await t.ringer.tick();
        const epoch = (await t.ctx.task()).column_epoch;
        await t.ctx.move('review');
        await t.ringer.tick(at(1_000));
        const notice = await t.ringer.blockNotice();
        expect(notice.acked_at).toBe(at(1_000));
        expect(await t.ringer.blockRows()).toEqual([]);
        expect(await t.markers()).toEqual([]);
        expect((await t.block()).state).toBe('open');
        expect((await t.ctx.inbox(WORKER_1)).blocks.map((block) => block.id)).toEqual(['B1']);
        await t.recover(LATER);
        await t.ringer.tick(LATER);
        for (const offset of RING_OFFSETS) await t.ringer.tick(at(offset + 130_000));
        expect(await t.ringer.blockRings()).toEqual([]);
        // The Review gates send the task back to Dev in a later visit; only its own turn rings.
        const turns = await t.ctx.store.db
          .selectFrom('turn')
          .select(['id', 'epoch'])
          .where('column', '=', 'dev')
          .execute();
        expect(turns.every((turn) => turn.epoch > epoch)).toBe(true);
        const later = turns.map((turn) => `o/r#9 turn T${String(turn.id)}:`);
        expect(t.worker().every((entry) => later.some((text) => entry.text.startsWith(text)))).toBe(
          true,
        );
        expect(await t.rungs()).not.toContainEqual(
          expect.objectContaining({
            payload: expect.objectContaining({ doorbell: `N${String(notice.id)}` }) as unknown,
          }),
        );
      },
    },
    {
      name: 'PR merged, the recovery pass moves the task to Done at the same epoch: the block never rings',
      blind: 'spur',
      run: async (t) => {
        await t.ringer.tick();
        const epoch = (await t.ctx.task()).column_epoch;
        await t.ctx.store.db
          .insertInto('ticket_snapshot')
          .values({ ...sampleRows.ticket_snapshot, status: 'closed' })
          .execute();
        await t.ctx.observe(A, { state: 'merged', mergedAt: AT });
        await t.recover(LATER);
        expect(await t.ctx.task()).toMatchObject({ column: 'done', column_epoch: epoch });
        expect(
          await t.ctx.store.db
            .selectFrom('turn')
            .select(['column', 'epoch', 'role'])
            .where('closed_at', 'is', null)
            .execute(),
        ).toEqual([{ column: 'done', epoch, role: 'worker' }]);
        await t.ringer.tick(LATER);
        await t.ringer.tick(at(130_000 + (RING_OFFSETS[0] ?? 0)));
        const notice = await t.ringer.blockNotice();
        expect(notice.acked_at).toBe(LATER);
        expect(await t.ringer.blockRings()).toEqual([]);
        expect(await t.ringer.blockRows()).toEqual([]);
        expect(await t.rungs()).not.toContainEqual(
          expect.objectContaining({
            payload: expect.objectContaining({ doorbell: `N${String(notice.id)}` }) as unknown,
          }),
        );
        expect(t.worker().length).toBeGreaterThan(0);
        expect(t.worker().every((entry) => /^o\/r#9 turn T\d+:/.test(entry.text))).toBe(true);
        expect(await t.markers()).toEqual([]);
        expect((await t.ctx.get()).blocks.map((block) => block.id)).toEqual(['B1']);
      },
    },
    {
      name: 'R10 recovers, the Dev turn is replaced at the same epoch: turn rings only',
      blind: 'spur',
      run: async (t) => {
        await t.ringer.tick();
        await t.recover(LATER);
        await scanTransaction(t.ctx.store, t.ctx.config, async (trx) => {
          await closeTurns(trx, { taskId: 1, reason: 'rerouted', at: new Date(LATER) });
          const task = await trx.selectFrom('task').selectAll().executeTakeFirstOrThrow();
          await openTurn(trx, {
            task,
            reason: 'Rerouted',
            handed: [],
            at: new Date(LATER),
            config: t.ctx.config,
          });
        });
        await t.ringer.tick(LATER);
        expect(t.worker()).toEqual([turnRing('T3')]);
        expect(await t.ringer.blockRings()).toEqual([]);
        expect(await t.ringer.blockRows()).toEqual([]);
        await takesTheTurn(t, 'T3');
      },
    },
    {
      name: 'recovers, the turn rings another session: the block rings the worker once',
      blind: 'spur',
      run: async (t) => {
        await t.ringer.tick();
        await t.recover(LATER);
        await t.ctx.store.db
          .updateTable('notification')
          .set({ author_session: 'qa-1' })
          .where('kind', '=', 'turn')
          .where('turn_id', '=', 2)
          .execute();
        await t.ringer.tick(LATER);
        expect(await t.ringer.blockRings()).toEqual([await blockRing(t)]);
        expect(
          t.ringer.sent
            .filter((entry) => entry.text.includes('turn T2:'))
            .map(({ session }) => session),
        ).toEqual(['qa-1']);
        expect(await t.markers()).toEqual([]);
      },
    },
    {
      name: 'recovers, then the Dev turn closes untaken: the block rings once',
      blind: 'spur',
      run: async (t) => {
        await heldUntilRecovery(t);
        expect(t.worker()).toEqual([turnRing('T2')]);
        await t.ctx.move('review');
        await t.ringer.tick(at(140_000));
        expect(await t.ringer.blockRings()).toEqual([await blockRing(t)]);
        expect(await t.markers()).toEqual([]);
      },
    },
    {
      name: 'GitHub blind, sessions readable: the block rings at once',
      blind: SOURCE,
      run: async (t) => {
        expect(await t.markers()).toEqual([]);
        await t.ringer.tick();
        expect(await t.ringer.blockRings()).toEqual([await blockRing(t)]);
        expect(await t.markers()).toEqual([]);
      },
    },
    {
      name: 'the return reaches the cycle limit: the block rings the Spur worker at once',
      blind: 'sessions:provider',
      provider: true,
      reviewLimits: { cycleLimit: 1 },
      run: async (t) => {
        expect(
          await t.ctx.store.db
            .selectFrom('operator_item')
            .select('kind')
            .where('cleared_at', 'is', null)
            .execute(),
        ).toContainEqual({ kind: 'cycle_limit' });
        await ringsAsBefore(t);
      },
    },
    {
      name: 'GitHub blind too: the block rings the Spur worker at once',
      blind: 'sessions:provider',
      alsoBlind: SOURCE,
      provider: true,
      run: ringsAsBefore,
    },
    {
      name: 'the return raises a course check: no wait, the course check holds the block',
      blind: 'sessions:provider',
      provider: true,
      reviewLimits: { courseCheck: 1 },
      run: courseCheckHolds,
    },
    {
      name: "Dev bound to qa, the return's dispatch raises External Review's course check: no wait",
      blind: 'spur',
      devOrchestrator: 'qa',
      reviewLimits: { externalCourseCheck: 1 },
      externalRound: true,
      run: courseCheckHolds,
    },
    {
      name: "External Review's course check already due at the return: no wait, the block rings",
      blind: 'sessions:provider',
      provider: true,
      reviewLimits: { externalCourseCheck: 1 },
      externalRound: true,
      run: ringsAsBefore,
    },
    {
      name: 'the project switches to shadow after the return: the wait ends, the block rings',
      blind: 'sessions:provider',
      provider: true,
      run: (t) => releasedLater(t, shadowMode(t.ctx.config)),
    },
    {
      name: 'Dev is bound to an orchestrator after the return: the wait ends, the block rings',
      blind: 'sessions:provider',
      provider: true,
      run: (t) => releasedLater(t, devBoundToQa(t.ctx.config)),
    },
    {
      name: 'a cycle limit holds the task after the return: the wait ends, the block rings',
      blind: 'sessions:provider',
      provider: true,
      run: (t) =>
        releasedLater(t, t.ctx.config, () =>
          t.ctx.store.db
            .insertInto('operator_item')
            .values({
              ...sampleRows.operator_item,
              item_key: 'cycle-limit:1:review',
              kind: 'cycle_limit',
              block_id: null,
              line_outbox_id: null,
            })
            .execute(),
        ),
    },
    {
      name: 'Dev bound to qa: the block rings the worker at once',
      blind: 'spur',
      devOrchestrator: 'qa',
      run: async (t) => {
        expect(await t.markers()).toEqual([]);
        await t.ringer.tick();
        expect(await t.ringer.blockRings()).toEqual([await blockRing(t)]);
      },
    },
    {
      name: 'R2 GitHub goes blind after the return: two messages, the block at once, the Dev turn later',
      blind: 'sessions:provider',
      provider: true,
      run: async (t) => {
        expect(await t.markers()).toHaveLength(1);
        await t.setBlind(SOURCE, 'stale');
        await t.ringer.tick();
        expect(t.worker()).toEqual([await blockRing(t)]);
        expect(await t.markers()).toEqual([]);
        await t.setBlind(SOURCE, null);
        await t.recover(SOON);
        await t.ringer.tick(SOON);
        expect(t.worker()).toEqual([await blockRing(t), turnRing('T2')]);
        await stillListed(t);
      },
    },
    {
      name: 'R3 the PR closes after the return: one message, the block at the next tick',
      blind: 'sessions:provider',
      provider: true,
      run: async (t) => {
        expect(await t.markers()).toHaveLength(1);
        await t.ctx.observe(A, { state: 'closed' });
        await t.ringer.tick();
        expect(t.worker()).toEqual([await blockRing(t)]);
        expect(await t.markers()).toEqual([]);
        await t.ctx.move('review');
        await t.ringer.tick(at(1_000));
        expect(t.worker()).toEqual([await blockRing(t)]);
        await stillListed(t);
      },
    },
    {
      name: "R3a the return waits on the worker's own source, the PR closes and stays closed: one message after recovery",
      blind: 'spur',
      run: async (t) => {
        expect(await t.markers()).toHaveLength(1);
        await t.ctx.observe(A, { state: 'closed' });
        await t.ringer.tick();
        for (const offset of RING_OFFSETS) await t.ringer.tick(at(offset));
        expect(t.ringer.sent).toEqual([]);
        expect(await t.ringer.blockRows()).toEqual([]);
        expect(await t.ringer.blockNotice()).toMatchObject({
          rings: 0,
          acked_at: null,
          exhausted_at: null,
        });
        expect(await t.markers()).toHaveLength(1);
        const later = at(2_400_000);
        await t.recover(later);
        await t.ringer.tick(later);
        expect(t.worker()).toEqual([await blockRing(t)]);
        expect(await t.markers()).toEqual([]);
        expect(
          await t.ctx.store.db
            .selectFrom('turn')
            .select('id')
            .where('column', '=', 'dev')
            .where('closed_at', 'is', null)
            .execute(),
        ).toEqual([]);
        await t.ringer.tick(at(2_401_000));
        expect(t.worker()).toEqual([await blockRing(t)]);
        await stillListed(t);
      },
    },
    {
      name: 'R3b the return waits on another source, the PR closes and stays closed: one message, the block at the next tick',
      blind: 'sessions:provider',
      provider: true,
      run: async (t) => {
        expect(await t.markers()).toHaveLength(1);
        await t.ctx.observe(A, { state: 'closed' });
        await t.ringer.tick();
        expect(t.worker()).toEqual([await blockRing(t)]);
        expect(await t.markers()).toEqual([]);
        await t.recover(SOON);
        await t.ringer.tick(SOON);
        expect(t.worker()).toEqual([await blockRing(t)]);
        await stillListed(t);
      },
    },
    {
      name: "R3c the PR closes, the task leaves Dev while the block waits on the worker's own source: its ring ends unrung",
      blind: 'spur',
      run: async (t) => {
        await t.ctx.observe(A, { state: 'closed' });
        await t.ringer.tick();
        expect(t.ringer.sent).toEqual([]);
        expect(await t.markers()).toHaveLength(1);
        await t.ctx.move('review');
        await t.ringer.tick(at(1_000));
        expect((await t.ringer.blockNotice()).acked_at).toBe(at(1_000));
        expect(await t.markers()).toEqual([]);
        await t.recover(LATER);
        await t.ringer.tick(LATER);
        expect(await t.ringer.blockRings()).toEqual([]);
        expect(await t.ringer.blockRows()).toEqual([]);
        expect((await t.block()).state).toBe('open');
        await stillListed(t);
      },
    },
    {
      name: "R4a External Review's course check comes due after the return: one message, the block at the next tick",
      blind: 'sessions:provider',
      provider: true,
      reviewLimits: { externalCourseCheck: 1 },
      run: async (t) => {
        expect(await t.markers()).toHaveLength(1);
        await t.externalRound();
        await t.ringer.tick();
        expect(t.worker()).toEqual([await blockRing(t)]);
        expect(await t.markers()).toEqual([]);
        await stillListed(t);
      },
    },
    {
      name: "R4b the recovery raises External Review's course check: the note, the block once, then the Dev turn",
      blind: 'sessions:provider',
      provider: true,
      reviewLimits: { externalCourseCheck: 1 },
      run: async (t) => {
        await courseRaisedOnRecovery(t);
        const course = await courseBlock(t);
        await answerCourse(t);
        await t.ringer.tick(at(61_000));
        await t.ringer.tick(at(62_000));
        expect(notNote(t, course)).toEqual([await blockRing(t)]);
        expect(t.worker()[0]?.text).toContain(`block ${course}:`);
        expect(await t.markers()).toEqual([]);
        await t.recover(at(63_000));
        await t.ringer.tick(at(63_000));
        expect(notNote(t, course)).toEqual([await blockRing(t), turnRing('T2')]);
        await stillListed(t);
      },
    },
    {
      name: "R4c a pass opens the Dev turn before the course check's note rings: one message, the Dev turn",
      blind: 'sessions:provider',
      provider: true,
      reviewLimits: { externalCourseCheck: 1 },
      run: async (t) => {
        await courseRaisedOnRecovery(t);
        const course = await courseBlock(t);
        await answerCourse(t);
        await t.recover(at(61_000));
        await t.ringer.tick(at(61_000));
        await t.ringer.tick(at(62_000));
        expect(t.worker()[0]?.text).toContain(`block ${course}:`);
        expect(notNote(t, course)).toEqual([turnRing('T2')]);
        expect(await t.ringer.blockRows()).toEqual([]);
        await stillListed(t);
        await takesTheTurn(t, 'T2');
      },
    },
    {
      name: 'R5 the task leaves Dev during the course check: no block ring, its ring ends unrung',
      blind: 'sessions:provider',
      provider: true,
      reviewLimits: { externalCourseCheck: 1 },
      run: async (t) => {
        await courseRaisedOnRecovery(t);
        const course = await courseBlock(t);
        await t.ctx.move('review');
        await t.ringer.tick(at(61_000));
        await answerCourse(t);
        await t.ringer.tick(at(62_000));
        await t.ringer.tick(at(63_000));
        expect(await t.ringer.blockRings()).toEqual([]);
        expect(await t.ringer.blockRows()).toEqual([]);
        expect((await t.ringer.blockNotice()).acked_at).not.toBeNull();
        expect(await t.markers()).toEqual([]);
        expect(notNote(t, course)).toEqual([]);
        await stillListed(t);
      },
    },
    {
      name: 'R6a the worker is parked at the return: one message, the block at once, the Dev turn to the operator',
      blind: 'sessions:provider',
      provider: true,
      parked: 'before',
      run: async (t) => {
        expect(await t.markers()).toEqual([]);
        await t.ringer.tick();
        expect(t.worker()).toEqual([await blockRing(t)]);
        expect(await t.ringer.blockRows()).toEqual([
          { dedupe_key: expect.stringContaining(':worker-1:') as string, state: 'done' },
        ]);
        await t.recover(SOON);
        await t.ringer.tick(SOON);
        expect(t.worker()).toEqual([await blockRing(t)]);
        expect(
          await t.ctx.store.db
            .selectFrom('turn')
            .select(['column', 'role'])
            .where('closed_at', 'is', null)
            .execute(),
        ).toEqual([{ column: 'dev', role: 'operator' }]);
        await stillListed(t);
      },
    },
    {
      name: 'R6b the worker parks after the return: one message, the block at the next tick, the Dev turn to the operator',
      blind: 'sessions:provider',
      provider: true,
      parked: 'after',
      run: async (t) => {
        expect(await t.markers()).toHaveLength(1);
        await t.park();
        await t.ringer.tick();
        expect(t.worker()).toEqual([await blockRing(t)]);
        expect(await t.markers()).toEqual([]);
        await t.recover(SOON);
        await t.ringer.tick(SOON);
        expect(t.worker()).toEqual([await blockRing(t)]);
        expect(
          await t.ctx.store.db
            .selectFrom('turn')
            .select(['column', 'role'])
            .where('closed_at', 'is', null)
            .execute(),
        ).toEqual([{ column: 'dev', role: 'operator' }]);
        await stillListed(t);
      },
    },
    {
      name: 'R6c the worker is parked at the return, its own source blind: one message after recovery, the Dev turn to the operator',
      blind: 'spur',
      parked: 'before',
      run: async (t) => {
        expect(await t.markers()).toHaveLength(1);
        await t.ringer.tick();
        for (const offset of RING_OFFSETS) await t.ringer.tick(at(offset));
        expect(t.ringer.sent).toEqual([]);
        expect(await t.ringer.blockRows()).toEqual([]);
        expect(await t.ringer.blockNotice()).toMatchObject({
          rings: 0,
          acked_at: null,
          exhausted_at: null,
        });
        expect(await t.markers()).toHaveLength(1);
        const later = at(2_400_000);
        await t.recover(later);
        await t.ringer.tick(later);
        expect(t.worker()).toEqual([await blockRing(t)]);
        expect(await t.markers()).toEqual([]);
        expect(
          await t.ctx.store.db
            .selectFrom('turn')
            .select(['column', 'role'])
            .where('closed_at', 'is', null)
            .execute(),
        ).toEqual([{ column: 'dev', role: 'operator' }]);
        await t.ringer.tick(at(2_401_000));
        expect(t.worker()).toEqual([await blockRing(t)]);
        await stillListed(t);
      },
    },
    {
      name: 'R6d the worker is parked at the return, its own source blind, the task leaves Dev before the first tick: its ring ends unrung',
      blind: 'spur',
      parked: 'before',
      run: async (t) => {
        expect(await t.markers()).toHaveLength(1);
        await t.ctx.move('review');
        await t.ringer.tick();
        expect(t.ringer.sent).toEqual([]);
        expect((await t.ringer.blockNotice()).acked_at).toBe(AT);
        expect(await t.markers()).toEqual([]);
        await t.recover(LATER);
        await t.ringer.tick(LATER);
        expect(await t.ringer.blockRings()).toEqual([]);
        expect(await t.ringer.blockRows()).toEqual([]);
        expect((await t.block()).state).toBe('open');
        await stillListed(t);
      },
    },
    {
      name: 'R7 the PR merges after the return, its ticket unconfirmed: one message, the block at the next tick',
      blind: 'sessions:provider',
      provider: true,
      run: async (t) => {
        expect(await t.markers()).toHaveLength(1);
        await t.ctx.observe(A, { state: 'merged', mergedAt: AT });
        await t.ringer.tick();
        expect(t.worker()).toEqual([await blockRing(t)]);
        expect(await t.markers()).toEqual([]);
        await t.ctx.store.db
          .insertInto('ticket_snapshot')
          .values({ ...sampleRows.ticket_snapshot, status: 'closed' })
          .execute();
        await t.recover(SOON);
        await t.ringer.tick(SOON);
        expect(await t.ctx.task()).toMatchObject({ column: 'done' });
        expect(await t.ringer.blockRings()).toEqual([await blockRing(t)]);
        const done = await t.ctx.store.db
          .selectFrom('turn')
          .select('id')
          .where('column', '=', 'done')
          .execute();
        const later = t.worker().slice(1);
        expect(
          later.every((entry) =>
            done.some((turn) => entry.text.startsWith(`o/r#9 turn T${String(turn.id)}:`)),
          ),
        ).toBe(true);
        await stillListed(t);
      },
    },
    {
      name: 'R8a a daemon restart before the return: two messages, the block at once, the Dev turn later',
      blind: 'sessions:provider',
      provider: true,
      restarted: true,
      run: async (t) => {
        expect(await t.markers()).toEqual([]);
        await t.ringer.tick();
        expect(t.worker()).toEqual([await blockRing(t)]);
        await t.recover(SOON);
        await t.ringer.tick(SOON);
        expect(t.worker()).toEqual([await blockRing(t), turnRing('T2')]);
        await stillListed(t);
      },
    },
    {
      name: 'R1b a daemon restart, the session source unseen and nothing stored blind, the task leaves Dev before the first tick: the block still rings',
      blind: 'sessions:provider',
      provider: true,
      unseen: true,
      run: async (t) => {
        expect(await t.markers()).toEqual([]);
        await t.ctx.move('review');
        await t.ringer.tick();
        expect(await t.ringer.blockRings()).toEqual([await blockRing(t)]);
        expect(await t.ringer.blockRows()).toEqual([
          {
            dedupe_key: expect.stringMatching(/^doorbell:\d+:worker-1:1$/) as string,
            state: 'done',
          },
        ]);
        expect((await t.ringer.blockNotice()).acked_at).toBeNull();
        await stillListed(t);
      },
    },
    {
      name: 'R8b a daemon restart after the return: two messages, the block at the first tick, the Dev turn later',
      blind: 'sessions:provider',
      provider: true,
      run: async (t) => {
        expect(await t.markers()).toHaveLength(1);
        await t.recover(
          at(1_000),
          new Map([
            ['spur', AT],
            ['sessions:provider', AT],
          ]),
        );
        await t.ringer.tick(at(1_000));
        expect(t.worker()).toEqual([await blockRing(t)]);
        expect(await t.markers()).toEqual([]);
        await t.recover(SOON);
        await t.ringer.tick(SOON);
        expect(t.worker()).toEqual([await blockRing(t), turnRing('T2')]);
        await stillListed(t);
      },
    },
    {
      name: 'R9 a stored wait of an acked block: nothing rings, nothing fails, the wait stays',
      blind: 'spur',
      run: async (t) => {
        expect(await t.markers()).toHaveLength(1);
        await t.ctx.store.db
          .updateTable('notification')
          .set({ acked_at: AT })
          .where('id', '=', (await t.ringer.blockNotice()).id)
          .execute();
        await t.ringer.tick();
        await t.ringer.tick(at(RING_OFFSETS[0] ?? 0));
        expect(t.ringer.sent).toEqual([]);
        expect(await t.ringer.blockRows()).toEqual([]);
        expect(await t.markers()).toHaveLength(1);
        await stillListed(t);
      },
    },
  ])('a return while $blind is blind: $name', async ({ run, ...row }) => {
    await run(await blindReturn(row));
  });

  it.each([
    { name: "the worker's submit of a new head", head: B, actor: WORKER_1, options: {} },
    { name: "the worker's submit of the same head", head: A, actor: WORKER_1, options: {} },
    {
      name: "the operator's submit at an unbound Dev with no worker",
      head: B,
      actor: 'operator' as const,
      options: { noWorker: true },
    },
    {
      name: "the operator's submit at an operator-bound Dev the return rang the worker for",
      head: B,
      actor: 'operator' as const,
      options: { devOrchestrator: 'operator' },
    },
    {
      name: "a named Dev orchestrator's submit while the worker is live",
      head: B,
      actor: QA_1,
      options: { devOrchestrator: 'qa' },
    },
  ])('$name on the returned Dev turn answers its code block', async ({ head, actor, options }) => {
    const { ctx, block, unblocked } = await returnedToDev(options);
    expect(await block()).toMatchObject({ state: 'open', addressee_role: 'worker' });
    const turn = await ctx.store.db
      .selectFrom('turn')
      .select('role')
      .where('id', '=', 2)
      .executeTakeFirstOrThrow();
    const role = { [WORKER_1]: 'worker', [QA_1]: 'orchestrator:dev' }[actor] ?? 'operator';
    expect(turn.role).toBe(role);
    await ctx.ack(actor, 'T2');
    ctx.commits(head);

    await expect(ctx.submit(actor, head, 'submit-t2', 'T2')).resolves.toMatchObject({
      turn: 'T2',
      sha: head,
      status: 'confirmed',
    });

    if (role === 'orchestrator:dev') {
      // The block stays on the live worker, who has not read it yet.
      expect(await block()).toMatchObject({ state: 'open', outcome: null });
      expect(await unblocked()).toEqual([]);
      return;
    }
    expect(await block()).toMatchObject({
      state: 'unblocked',
      outcome: 'done',
      outcome_reason: head,
      unblocked_by: actor,
      unblocked_at: AT,
    });
    expect(await unblocked()).toEqual([
      { kind: 'block_unblocked', payload: { block: 'B1', outcome: 'done', reason: head } },
    ]);
  });

  it('a pending submit the next head voids leaves the return block to the next submit', async () => {
    const { ctx, block, unblocked } = await returnedToDev();
    await unlinkAll(ctx);
    await ctx.ack(WORKER_1, 'T2');
    await expect(ctx.submit(WORKER_1, A, 'submit-a', 'T2')).resolves.toMatchObject({
      status: 'pending',
    });
    expect(await block()).toMatchObject({ state: 'open', outcome: null });

    // The PR linked again shows head B: the pending A fails and its turn is handed back.
    await ctx.observe(B);
    await relinkAll(ctx);
    const voided = await ctx.store.db
      .selectFrom('submission')
      .select(['commit_sha', 'voided_at'])
      .where('commit_sha', '=', A)
      .executeTakeFirstOrThrow();
    expect(voided.voided_at).not.toBeNull();
    expect(await block()).toMatchObject({ state: 'open', outcome: null, outcome_reason: null });
    const handBack = await ctx.store.db
      .selectFrom('turn')
      .select(['id', 'column', 'role'])
      .where('closed_at', 'is', null)
      .executeTakeFirstOrThrow();
    expect(handBack).toMatchObject({ column: 'dev', role: 'worker' });

    const turn = `T${String(handBack.id)}`;
    await ctx.ack(WORKER_1, turn);
    ctx.commits(B);
    await expect(ctx.submit(WORKER_1, B, 'submit-b', turn)).resolves.toMatchObject({
      status: 'confirmed',
    });

    expect(await block()).toMatchObject({
      state: 'unblocked',
      outcome: 'done',
      outcome_reason: B,
      unblocked_by: WORKER_1,
    });
    expect(await unblocked()).toEqual([
      { kind: 'block_unblocked', payload: { block: 'B1', outcome: 'done', reason: B } },
    ]);
  });

  it('a submit after a manual unblock of the return block keeps its ref', async () => {
    const { ctx, registry, apply, block, unblocked } = await returnedToDev();
    await ctx.ack(WORKER_1, 'T2');
    await apply(
      registry['block.unblock'],
      { mode: 'done', block: 'B1', ref: 'o/r#7' },
      WORKER_1,
      'unblock-b1',
    );
    ctx.commits(B);

    await expect(ctx.submit(WORKER_1, B, 'submit-b', 'T2')).resolves.toMatchObject({
      turn: 'T2',
      sha: B,
    });

    expect(await block()).toMatchObject({
      state: 'unblocked',
      outcome: 'done',
      outcome_reason: 'o/r#7',
    });
    expect(await unblocked()).toEqual([
      { kind: 'block_unblocked', payload: { block: 'B1', outcome: 'done', reason: 'o/r#7' } },
    ]);
  });

  it('a return block escalated to the operator is neither read by the take nor closed by the submit', async () => {
    const { ctx, registry, apply, block, unblocked } = await returnedToDev();
    await apply(registry['block.escalate'], { block: 'B1' }, WORKER_1, 'esc-b1');
    expect(await block()).toMatchObject({ state: 'open', addressee_role: 'operator' });
    await ctx.ack(WORKER_1, 'T2');
    ctx.commits(B);

    await expect(ctx.submit(WORKER_1, B, 'submit-b', 'T2')).resolves.toMatchObject({
      turn: 'T2',
    });

    expect(await block()).toMatchObject({
      state: 'open',
      addressee_role: 'operator',
      outcome: null,
      unblocked_by: null,
    });
    expect(await unblocked()).toEqual([]);
  });

  it('voids visit submits and keeps review marks and QA on return to Dev', async () => {
    const green = { name: 'ci', state: 'success' as const, completedAt: AT };
    const ctx = await taken({
      mode: 'on',
      complete: true,
      pr: { requiredChecks: [green], feedback: [], feedbackComplete: true },
    });
    await ctx.submitted('dev', A, WORKER_1);
    await ctx.submitted('review', A, REV_1);
    await ctx.submitted('qa', A, QA_1);

    await expect(ctx.return(REV_1, 'return-1')).resolves.toMatchObject({
      task: { column: 'dev' },
    });

    expect(
      await ctx.store.db
        .selectFrom('submission')
        .select(['column', 'voided_at'])
        .orderBy('id')
        .execute(),
    ).toEqual([
      { column: 'dev', voided_at: AT },
      { column: 'review', voided_at: null },
      { column: 'qa', voided_at: null },
    ]);
    expect(await ctx.task()).toMatchObject({ column: 'dev', column_epoch: 1 });
    expect(
      await ctx.store.db
        .selectFrom('turn')
        .select(['id', 'column', 'role', 'reason'])
        .where('closed_at', 'is', null)
        .execute(),
    ).toEqual([{ id: 2, column: 'dev', role: 'worker', reason: 'dev: no_submit_on_head' }]);
    expect(
      await ctx.store.db
        .selectFrom('notification')
        .select(['kind', 'block_id', 'turn_id'])
        .where('role', '=', 'worker')
        .orderBy('id')
        .execute(),
    ).toEqual([
      { kind: 'block', block_id: 1, turn_id: null },
      { kind: 'turn', block_id: null, turn_id: 2 },
    ]);
    const notice = await ctx.turnNotice(2);
    expect(notice.next_at).toBe(AT);
    expect(await ctx.ring(AT)).toContain(`doorbell:${String(notice.id)}:worker-1:1`);
  });

  it('the next Dev turn carries the return in inbox, task.get and why', async () => {
    const green = { name: 'ci', state: 'success' as const, completedAt: AT };
    const ctx = await taken({
      mode: 'on',
      complete: true,
      pr: { requiredChecks: [green], feedback: [], feedbackComplete: true },
    });
    const query = createQuery({
      store: ctx.store,
      clock: { now: () => Date.parse(AT) },
      config: ctx.config,
    });
    const registry = createOperationRegistry({
      config: ctx.config,
      clock: { now: () => Date.parse(AT) },
      completeSince: new Map([
        [SOURCE, AT],
        ['spur', AT],
      ]),
    });
    const task = (detail = false) =>
      query(registry['task.get'], { task: 'o/r#9', ...(detail ? { detail } : {}) }, 'operator');
    expect((await task()).turn).not.toHaveProperty('returned');

    await ctx.return(REV_1, 'return-1');

    const returned = {
      by: REV_1,
      from: 'review',
      turn: 'T1',
      block: 'B1',
      reason: 'Handle the empty list.',
    };
    const inbox = await query(registry['inbox.get'], {}, WORKER_1);
    expect(inbox.turns).toEqual([expect.objectContaining({ id: 'T2', column: 'dev', returned })]);
    expect((await task()).turn).toEqual(expect.objectContaining({ id: 'T2', returned }));
    expect((await ctx.why()).turn).toEqual(expect.objectContaining({ id: 'T2', returned }));

    // A correction at the same frozen instant opens a new visit: the returned turn keeps it.
    await ctx.move('dev');

    const { turn, turns } = await task(true);
    expect(turns).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'T2', returned })]),
    );
    expect(turns?.find((entry) => entry.id === 'T1')).not.toHaveProperty('returned');
    expect(turn).not.toBeNull();
    expect(turn?.id).not.toBe('T2');
    expect(turn).not.toHaveProperty('returned');
  });

  it('status.get marks a returned Dev task until it leaves Dev or the next submit', async () => {
    const green = { name: 'ci', state: 'success' as const, completedAt: AT };
    const returned = async () => {
      const ctx = await taken({
        mode: 'on',
        complete: true,
        pr: { requiredChecks: [green], feedback: [], feedbackComplete: true },
      });
      const registry = createOperationRegistry({
        config: ctx.config,
        clock: { now: () => Date.parse(AT) },
        completeSince: new Map([
          [SOURCE, AT],
          ['spur', AT],
        ]),
      });
      const query = createQuery({
        store: ctx.store,
        clock: { now: () => Date.parse(AT) },
        config: ctx.config,
      });
      const row = async () =>
        (await query(registry['status.get'], {}, 'operator')).tasks.find(
          (task) => task.key === 'o/r#9',
        );
      return { ctx, row };
    };

    const counted = await returned();
    await counted.ctx.return(REV_1, 'return-1', 'T1', 3);
    expect((await counted.row())?.returned).toEqual({
      from: 'review',
      at: AT,
      by: REV_1,
      block: 'B1',
      findings: 3,
    });
    expect(
      (await counted.ctx.events()).filter((event) => event.kind === 'task_moved').at(-1)?.payload,
    ).toEqual({ from: 'review', to: 'dev', turn: 'T1', block: 'B1', findings: 3 });

    // Without findings the marker says null; a submit that leaves the task in Dev clears it.
    const submitted = await returned();
    await submitted.ctx.return(REV_1, 'return-1');
    expect((await submitted.row())?.returned).toMatchObject({ block: 'B1', findings: null });
    await unlinkAll(submitted.ctx);
    await submitted.ctx.ack(WORKER_1, 'T2');
    await expect(submitted.ctx.submit(WORKER_1, A, 'submit-1', 'T2')).resolves.toMatchObject({
      status: 'pending',
    });
    const pending = await submitted.row();
    expect(pending?.column).toBe('dev');
    expect(pending).not.toHaveProperty('returned');
    // The return's code block waits for the pending submit, and closes with its head once a
    // poll of the PR linked again confirms it.
    const b1 = () =>
      submitted.ctx.store.db
        .selectFrom('block')
        .select(['state', 'outcome', 'outcome_reason', 'unblocked_by'])
        .where('id', '=', 1)
        .executeTakeFirstOrThrow();
    expect(await b1()).toEqual({
      state: 'open',
      outcome: null,
      outcome_reason: null,
      unblocked_by: null,
    });
    await relinkAll(submitted.ctx);
    expect(
      await submitted.ctx.store.db.selectFrom('submission').select('pending_until').execute(),
    ).toEqual([{ pending_until: null }]);
    expect(await b1()).toEqual({
      state: 'unblocked',
      outcome: 'done',
      outcome_reason: A,
      unblocked_by: WORKER_1,
    });

    // Leaving Dev clears it, and a correction back into Dev does not bring it back.
    const moved = await returned();
    await moved.ctx.return(REV_1, 'return-1');
    await moved.ctx.move('review');
    expect(await moved.row()).not.toHaveProperty('returned');
    await moved.ctx.move('dev', 'operator', 'move-2');
    const corrected = await moved.row();
    expect(corrected?.column).toBe('dev');
    expect(corrected).not.toHaveProperty('returned');
  });

  it.each(['dev', 'done'] as const)('refuses a return from %s', async (column) => {
    const ctx = await setup({ column });
    expect((await ctx.openTurn()).role).toBe('worker');
    await ctx.ack(WORKER_1);
    const before = await ctx.tables();

    await expect(ctx.return(WORKER_1, 'return-1')).rejects.toMatchObject({
      code: 'return_not_allowed',
    });

    expect(await ctx.tables()).toEqual(before);
  });

  it("refuses another column's orchestrator", async () => {
    const ctx = await taken();
    const before = await ctx.events();
    const unchanged = await ctx.tables();

    await expect(ctx.return(QA_1, 'return-1')).rejects.toMatchObject({ code: 'forbidden' });

    expect((await ctx.events()).slice(before.length).map((event) => event.kind)).toEqual([
      'operation_denied',
    ]);
    expect(withoutEvents(await ctx.tables())).toEqual(withoutEvents(unchanged));
  });
});

describe('turn journal', () => {
  const TURN_KINDS = ['turn_opened', 'turn_taken', 'turn_closed'] as const;
  const LATER = new Date(Date.parse(AT) + 60_000);

  /** The journal rows of turn opens, takes and closes, oldest first. */
  const turnEvents = async (ctx: Awaited<ReturnType<typeof setup>>) =>
    (
      await ctx.store.db
        .selectFrom('event')
        .select(['kind', 'project', 'task_id', 'at', 'actor', 'actor_ref', 'payload'])
        .where('kind', 'in', TURN_KINDS)
        .orderBy('id')
        .execute()
    ).map((row) => ({ ...row, payload: JSON.parse(row.payload) as unknown }));

  it('journals one event per turn open, take and close', async () => {
    const ctx = await taken();
    ctx.commits(A);

    await expect(ctx.submit(REV_1, A, 'submit-1')).resolves.toMatchObject({ turn: 'T1' });

    const turn = await ctx.turn();
    const rev1 = {
      actor: 'agent',
      actor_ref: JSON.stringify({ project: 'rev', session: 'rev-1' }),
    };
    const row = { project: 'proj', task_id: 1, at: AT };
    expect(await turnEvents(ctx)).toEqual([
      {
        ...row,
        kind: 'turn_opened',
        actor: 'system',
        actor_ref: null,
        payload: { turn: 'T1', column: turn.column, addressee: turn.role, reason: turn.reason },
      },
      { ...row, ...rev1, kind: 'turn_taken', payload: { turn: 'T1', taker: turn.acked_by } },
      {
        ...row,
        kind: 'turn_closed',
        actor: 'system',
        actor_ref: null,
        payload: { turn: 'T1', outcome: turn.closed_reason },
      },
    ]);
    expect(turn).toMatchObject({
      column: 'review',
      role: 'orchestrator:review',
      reason: 'Review',
      acked_by: REV_1,
      closed_reason: 'submitted',
    });
    expect(
      (await ctx.history())
        .filter((event) => (TURN_KINDS as readonly string[]).includes(event.kind))
        .map((event) => [event.actor, event.summary]),
    ).toEqual([
      ['system', 'Turn T1 opened in review for orchestrator:review: Review'],
      [REV_1, 'Turn T1 taken by agent:rev/rev-1'],
      ['system', 'Turn T1 closed: submitted'],
    ]);
  });

  it('writes no turn event when nothing changes', async () => {
    const ctx = await setup();
    await ctx.openTurn();
    await ctx.openTurn();
    expect((await turnEvents(ctx)).map((event) => event.kind)).toEqual(['turn_opened']);

    await ctx.ack(REV_1);
    const seen = (await turnEvents(ctx)).length;
    const turn = await ctx.turn();
    await expect(ctx.ack(QA_1)).rejects.toMatchObject({ code: 'forbidden' });
    expect(await turnEvents(ctx)).toHaveLength(seen);
    expect(await ctx.turn()).toEqual(turn);

    ctx.commits(A);
    await ctx.submit(REV_1, A, 'submit-1');
    const closed = (await turnEvents(ctx)).length;
    await ctx.store.transaction((trx) =>
      closeTurns(trx, { taskId: 1, reason: 'moved', at: LATER }),
    );
    expect(await turnEvents(ctx)).toHaveLength(closed);
  });

  it('journals every successful take', async () => {
    const ctx = await taken();
    const takers = async () =>
      (await turnEvents(ctx))
        .filter((event) => event.kind === 'turn_taken')
        .map((event) => event.payload);
    expect(await takers()).toEqual([{ turn: 'T1', taker: REV_1 }]);

    await expect(ctx.ack(REV_2)).resolves.toBeDefined();
    expect(await takers()).toEqual([
      { turn: 'T1', taker: REV_1 },
      { turn: 'T1', taker: REV_2 },
    ]);

    await expect(
      ctx.store.transaction((trx) =>
        takeTurn(trx, { turnId: 1, actor: REV_2, at: LATER, config: ctx.config }),
      ),
    ).resolves.toBe(true);
    expect((await ctx.turn()).acked_at).toBe(LATER.toISOString());
    expect(await takers()).toEqual([
      { turn: 'T1', taker: REV_1 },
      { turn: 'T1', taker: REV_2 },
      { turn: 'T1', taker: REV_2 },
    ]);
  });

  it('rolls back the event with the turn write', async () => {
    const fresh = await setup();
    await expect(
      fresh.store.transaction(async (trx) => {
        const task = await trx.selectFrom('task').selectAll().executeTakeFirstOrThrow();
        await openTurn(trx, {
          task,
          reason: 'Review',
          handed: [],
          at: new Date(AT),
          config: fresh.config,
        });
        await closeTurns(trx, { taskId: 1, reason: 'moved', at: new Date(AT) });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await fresh.store.db.selectFrom('turn').selectAll().execute()).toEqual([]);
    expect(await turnEvents(fresh)).toEqual([]);

    const ctx = await taken();
    const turn = await ctx.turn();
    const seen = await turnEvents(ctx);
    await expect(
      ctx.store.transaction(async (trx) => {
        await takeTurn(trx, { turnId: 1, actor: REV_2, at: LATER, config: ctx.config });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await ctx.turn()).toEqual(turn);
    expect(await turnEvents(ctx)).toEqual(seen);
  });
});

describe('task.get why', () => {
  const green = { name: 'ci', state: 'success' as const, completedAt: AT };
  const ready = { requiredChecks: [green], feedback: [], feedbackComplete: true };

  it('shows a pending submit as a hold with its text', async () => {
    const ctx = await taken({ mode: 'on', complete: true, pr: ready });
    await unlinkAll(ctx);
    await ctx.submit(REV_1, A, 'submit-1');

    const waiting = await ctx.why();
    expect(waiting.holds).toEqual(['submit_pending']);
    expect(waiting.pendingSubmit).toEqual({
      sha: A,
      until: PENDING_UNTIL,
      text: 'submit pending confirmation of aaaaaaa',
    });

    // The PR linked again, observed at the submit's time on its head, confirms it.
    await ctx.store.transaction(async (trx) => {
      await trx.updateTable('link').set({ banned: 0 }).where('entity', '=', 'pr').execute();
    });
    const settled = await ctx.why();
    expect(settled.holds).toEqual([]);
    expect(settled).not.toHaveProperty('pendingSubmit');
  });

  it('explains a Review task with an open turn and the last moves', async () => {
    const ctx = await taken({ mode: 'on', complete: true, pr: ready });
    await ctx.submitted('dev', A, WORKER_1);

    const before = await ctx.why();
    expect(before).toMatchObject({
      column: 'review',
      dispatcher: 'on',
      holds: [],
      checksWaivedBy: null,
      turn: { id: 'T1', column: 'review', taken: { by: REV_1 } },
      moves: [],
    });
    expect(before.gates.find((gate) => gate.column === 'review')).toEqual({
      column: 'review',
      enabled: true,
      ok: false,
      blockedIn: 'review',
      conditions: [{ condition: 'review_on_head', state: 'failed', reason: 'no_review_on_head' }],
    });
    expect(before.gates.find((gate) => gate.column === 'product-review')).toMatchObject({
      enabled: false,
    });
    expect(before).not.toHaveProperty('waiting');

    await ctx.return(REV_1, 'return-1');
    const after = await ctx.why();
    expect(after.column).toBe('dev');
    expect(after.moves.at(-1)).toEqual({
      at: AT,
      kind: 'task_moved',
      actor: REV_1,
      from: 'review',
      to: 'dev',
      reason: 'returned',
      gate: [],
      text: 'B1',
    });
    expect(after.turn).toMatchObject({ column: 'dev', addressee: 'worker', taken: null });
  });

  it('shows an incomplete comment history as a waiting Dev condition', async () => {
    const ctx = await setup({
      column: 'dev',
      mode: 'on',
      complete: true,
      pr: { ...ready, feedbackComplete: false },
    });

    const why = await ctx.why();

    expect(why.column).toBe('dev');
    expect(why.gates.find((gate) => gate.column === 'dev')?.conditions).toContainEqual({
      condition: 'comment_history_read',
      state: 'waiting',
      reason: 'comment_history_incomplete',
    });
    expect(why.waiting).toEqual([
      {
        reason: 'comment_history_incomplete',
        head: A,
        text: `waiting for the board to read the full PR comment history on ${A}`,
      },
    ]);
  });

  it('names the CI run the task waits for while Dev checks are pending', async () => {
    const pending = { name: 'ci', state: 'pending' as const, completedAt: null };
    const ctx = await setup({
      column: 'dev',
      mode: 'on',
      complete: true,
      pr: { ...ready, requiredChecks: [pending] },
    });
    const before = await ctx.tables();

    const why = await ctx.why();

    expect(why.waiting).toEqual([
      { reason: 'checks_pending', head: A, text: `waiting for CI on ${A}` },
    ]);
    expect(await ctx.tables()).toEqual(before);
  });

  it('uses the shadow column in shadow mode', async () => {
    const ctx = await setup({ mode: 'shadow', complete: true, pr: ready });
    await ctx.store.db.updateTable('task').set({ shadow_column: 'qa' }).execute();

    const why = await ctx.why();

    expect(why).toMatchObject({ column: 'qa', dispatcher: 'shadow', turn: null });
    expect((await ctx.task()).column).toBe('review');
  });

  it('reports a missing PR snapshot as a hold', async () => {
    const ctx = await setup({ mode: 'on', complete: true });
    await ctx.store.db.deleteFrom('pr_snapshot').execute();
    const before = await ctx.tables();

    const why = await ctx.why();

    expect(why.holds).toContain('pr_snapshot_missing');
    expect(Object.keys(why)[0]).toBe('waitsFor');
    expect(why.waitsFor).toEqual({
      kind: 'board',
      text: 'the first poll of the linked PR',
      actor: null,
    });
    expect(why.gates).toEqual([]);
    expect(why.checksWaivedBy).toBeNull();
    expect(await ctx.tables()).toEqual(before);
  });

  it('leaves why out without the flag', async () => {
    const ctx = await setup();
    const query = createQuery({
      store: ctx.store,
      clock: { now: () => Date.parse(AT) },
      config: ctx.config,
    });
    const registry = createOperationRegistry({
      config: ctx.config,
      clock: { now: () => Date.parse(AT) },
      completeSince: new Map(),
    });
    expect(await query(registry['task.get'], { task: 'o/r#9' }, 'operator')).not.toHaveProperty(
      'why',
    );
  });
});

describe('task.move', () => {
  const pairs = [
    ['todo', 'triage'],
    ['todo', 'ready-for-dev'],
    ['triage', 'todo'],
    ['triage', 'ready-for-dev'],
    ['ready-for-dev', 'todo'],
    ['ready-for-dev', 'triage'],
    ['todo', 'todo'],
  ] as const;
  it.each(
    pairs.flatMap(([from, to]) => (['on', 'shadow'] as const).map((mode) => ({ from, to, mode }))),
  )(
    'manually moves $from to $to in $mode with exact reason and replay',
    async ({ from, to, mode }) => {
      const ctx = await setup({ column: from, mode });
      const triage = ctx.config.projects[0]?.columns.find((column) => column.id === 'triage');
      if (triage === undefined) throw new Error('Missing triage');
      triage.enabled = true;
      await ctx.store.db.deleteFrom('link').execute();
      const reason = '  literal  reason\t\r\n<script> <!chan\u006eel> <@U123> *bold* `code` &  ';
      const before = await ctx.task();
      const result = await ctx.manual(to, reason);
      expect(result).toMatchObject({ from, to, column: to, settled: [], task: { column: to } });
      expect(await ctx.task()).toMatchObject({
        column: to,
        column_epoch: before.column_epoch + 1,
        ...(mode === 'shadow' ? { shadow_column: to } : {}),
      });
      expect((await ctx.events()).filter((event) => event.kind === 'task_manually_moved')).toEqual([
        { kind: 'task_manually_moved', payload: { from, to, reason } },
      ]);
      expect((await ctx.why()).moves.at(-1)).toMatchObject({
        kind: 'task_manually_moved',
        actor: 'operator',
        reason: 'manual',
        text: reason,
      });
      expect((await ctx.history()).at(-1)).toMatchObject({
        actor: 'operator',
        kind: 'task_manually_moved',
        summary: `Manually moved ${from} → ${to}: ${reason}`.replace(/\s+/g, ' ').trim(),
      });
      const after = await ctx.tables();
      expect(await ctx.manual(to, reason)).toEqual(result);
      expect(await ctx.tables()).toEqual(after);
      for (const change of [
        { column: from === to ? ('triage' as const) : from, reason, mode: 'manual' as const },
        { column: to, reason: 'Different', mode: 'manual' as const },
        { column: to, reason, mode: 'correct' as const },
      ])
        await expect(
          ctx.manual(change.column, change.reason, 'manual-1', 'operator', change.mode),
        ).rejects.toMatchObject({ code: 'idempotency_key_mismatch' });
      expect(await ctx.store.db.selectFrom('turn').selectAll().execute()).toEqual([]);
      expect(await ctx.store.db.selectFrom('submission').selectAll().execute()).toEqual([]);
    },
  );
  it.each(['<missing>', '', '   '])('requires explicit manual key %j', async (key) => {
    const ctx = await setup({ column: 'todo' });
    const before = await ctx.tables();
    await expect(ctx.manual('ready-for-dev', 'Ready.', key)).rejects.toMatchObject({
      code: 'usage',
    });
    expect(await ctx.tables()).toEqual(before);
  });
  it.each(['', ' \t\r\n', 'x'.repeat(20_001)])(
    'rejects invalid manual reason of length %s',
    async (reason) => {
      const ctx = await setup({ column: 'todo' });
      await expect(ctx.manual('ready-for-dev', reason)).rejects.toMatchObject({ code: 'usage' });
    },
  );
  it('accepts the 20,000-unit reason boundary', async () => {
    const ctx = await setup({ column: 'todo' });
    await ctx.store.db.deleteFrom('link').execute();
    await ctx.manual('ready-for-dev', 'x'.repeat(20_000));
    expect((await ctx.why()).moves.at(-1)?.text).toHaveLength(20_000);
  });
  it.each(['dev', 'done', 'triage'] as const)(
    'refuses non-group or disabled target %s',
    async (column) => {
      const ctx = await setup({ column: 'todo' });
      const before = await ctx.tables();
      await expect(ctx.manual(column)).rejects.toMatchObject({ code: 'move_outside_todo_group' });
      expect(await ctx.tables()).toEqual(before);
    },
  );
  it.each(['dev', 'done'] as const)('refuses non-group source %s', async (column) => {
    const ctx = await setup({ column });
    await expect(ctx.manual('todo')).rejects.toMatchObject({ code: 'move_outside_todo_group' });
  });
  it.each(['pr', 'conflict', 'worker'] as const)(
    'refuses started work through %s without writes',
    async (kind) => {
      const ctx = await setup({ column: 'todo' });
      if (kind === 'worker')
        await ctx.store.db.deleteFrom('link').where('entity', '=', 'pr').execute();
      else {
        await ctx.store.db.deleteFrom('link').where('entity', '=', 'session').execute();
        if (kind === 'conflict')
          await ctx.store.db
            .updateTable('link')
            .set({ pr_state: 'conflict' })
            .where('entity', '=', 'pr')
            .execute();
      }
      const before = await ctx.tables();
      await expect(ctx.manual('ready-for-dev')).rejects.toMatchObject({ code: 'work_started' });
      expect(await ctx.tables()).toEqual(before);
    },
  );
  it.each(['ended', 'banned'] as const)('ignores %s workers', async (kind) => {
    const ctx = await setup({ column: 'todo' });
    await ctx.store.db.deleteFrom('link').where('entity', '=', 'pr').execute();
    if (kind === 'banned')
      await ctx.store.db
        .updateTable('link')
        .set({ banned: 1 })
        .where('role', '=', 'worker')
        .execute();
    else
      await ctx.store.db
        .updateTable('session_snapshot')
        .set({ ended_at: AT, state: 'ended' })
        .where('id', '=', 'worker-1')
        .execute();
    await expect(ctx.manual('ready-for-dev')).resolves.toMatchObject({ column: 'ready-for-dev' });
  });
  const mirrorReady = (ctx: Awaited<ReturnType<typeof setup>>) => {
    for (const column of ctx.config.projects[0]?.columns ?? []) {
      if (column.id === 'triage') column.enabled = true;
      if (column.id === 'ready-for-dev')
        column.source = { type: 'tracker', project: 'acme/7', field: 'Status', value: 'Ready' };
    }
  };
  it.each([
    ['todo', 'ready-for-dev'],
    ['triage', 'ready-for-dev'],
    ['ready-for-dev', 'todo'],
    ['ready-for-dev', 'triage'],
  ] as const)(
    'refuses column_mirrored from %s to %s with a mirrored ready-for-dev',
    async (from, to) => {
      // The open PR and worker stay linked: the mirror refusal comes before work_started.
      const ctx = await setup({ column: from });
      mirrorReady(ctx);
      const before = await ctx.tables();
      await expect(ctx.manual(to)).rejects.toMatchObject({
        code: 'column_mirrored',
        hint: 'Change the status of o/r#9 in GitHub Project acme/7 (Status) instead.',
      });
      expect(await ctx.tables()).toEqual(before);
    },
  );
  it.each([
    ['todo', 'triage'],
    ['triage', 'todo'],
  ] as const)('still moves %s to %s with a mirrored ready-for-dev', async (from, to) => {
    const ctx = await setup({ column: from });
    mirrorReady(ctx);
    await ctx.store.db.deleteFrom('link').execute();
    await expect(ctx.manual(to)).resolves.toMatchObject({ column: to });
  });
  it('still corrects into and out of a mirrored ready-for-dev', async () => {
    const ctx = await setup({ column: 'todo', mode: 'on' });
    mirrorReady(ctx);
    await ctx.store.db.deleteFrom('link').execute();
    await ctx.manual('ready-for-dev', 'Fix.', 'correct-1', 'operator', 'correct');
    expect(await ctx.task()).toMatchObject({ column: 'ready-for-dev' });
    await ctx.manual('todo', 'Back.', 'correct-2', 'operator', 'correct');
    expect(await ctx.task()).toMatchObject({ column: 'todo' });
  });
  it.each([WORKER_1, REV_1])('refuses manual moves by %s', async (actor) => {
    const ctx = await setup({ column: 'todo' });
    await expect(ctx.manual('ready-for-dev', 'Ready.', 'manual-1', actor)).rejects.toMatchObject({
      code: 'forbidden',
    });
  });
  it.each(['qa', 'operator', 'none'] as const)(
    'correction into QA clears confirmed and pending QA with executor %s',
    async (qaOrchestrator) => {
      const ctx = await setup({
        column: 'qa',
        qaOrchestrator,
        mode: 'on',
        complete: true,
        pr: {
          requiredChecks: [{ name: 'ci', state: 'success', completedAt: AT }],
          feedback: [],
          feedbackComplete: true,
        },
      });
      await ctx.openTurn();
      await ctx.submitted('dev', A, WORKER_1);
      await ctx.submitted('review', A, REV_1);
      await ctx.submitted('qa', A, QA_1);
      await ctx.submitted('qa', B, QA_1);
      await ctx.store.db
        .updateTable('submission')
        .set({ pending_until: '2026-11-04T08:03:00.000Z' })
        .where('commit_sha', '=', B)
        .execute();
      const before = await ctx.task();
      await ctx.move('qa');
      expect(
        await ctx.store.db
          .selectFrom('submission')
          .select(['column', 'voided_at'])
          .orderBy('id')
          .execute(),
      ).toEqual([
        { column: 'dev', voided_at: null },
        { column: 'review', voided_at: null },
        { column: 'qa', voided_at: AT },
        { column: 'qa', voided_at: AT },
      ]);
      expect(await ctx.turn()).toMatchObject({ closed_reason: 'corrected' });
      expect((await ctx.task()).left_moves).toBe(before.left_moves);
      expect(
        await returnCounts(
          ctx.store.db,
          1,
          'qa',
          ctx.config.projects[0] ?? { columns: [], operatorGithubLogin: '' },
        ),
      ).toEqual({ cycle: 0, course: 0 });
      const turns = await ctx.store.db
        .selectFrom('turn')
        .select(['column', 'closed_reason'])
        .orderBy('id')
        .execute();
      expect(turns.filter((turn) => turn.column === 'qa')).toHaveLength(2);
      expect((await ctx.task()).column).toBe('qa');
      const actor = qaOrchestrator === 'qa' ? QA_1 : 'operator';
      await expect(ctx.submit(actor, A, 'late-after-correction')).rejects.toMatchObject({
        code: 'turn_closed',
      });
      await ctx.observe(B);
      expect(
        await ctx.store.db
          .selectFrom('submission')
          .select(['pending_until', 'voided_at'])
          .where('column', '=', 'qa')
          .where('commit_sha', '=', B)
          .executeTakeFirstOrThrow(),
      ).toEqual({
        pending_until: '2026-11-04T08:03:00.000Z',
        voided_at: AT,
      });
    },
  );

  it('corrects a wrong Done after the merged PR is unlinked', async () => {
    const ctx = await setup({
      column: 'done',
      mode: 'on',
      complete: true,
      pr: { state: 'merged' },
    });
    await ctx.openTurn();
    await ctx.submitted('dev', A, WORKER_1);
    await ctx.submitted('review', A, REV_1);
    await ctx.submitted('qa', A, QA_1);
    await ctx.unlinkPr();
    const epoch = (await ctx.task()).column_epoch;
    const seen = (await ctx.events()).length;

    const result = await ctx.move('dev');

    expect(result).toEqual({
      task: { key: 'o/r#9', project: 'proj', column: 'dev', membership: 'active' },
      from: 'done',
      to: 'dev',
      column: 'dev',
      settled: [],
    });
    expect(await ctx.task()).toMatchObject({
      column: 'dev',
      column_epoch: epoch + 1,
      left_moves: 0,
      last_change_at: AT,
    });
    expect(
      await ctx.store.db
        .selectFrom('turn')
        .select(['column', 'closed_reason'])
        .orderBy('id')
        .execute(),
    ).toEqual([
      { column: 'done', closed_reason: 'corrected' },
      { column: 'dev', closed_reason: null },
    ]);
    expect(
      await ctx.store.db
        .selectFrom('submission')
        .select(['column', 'voided_at'])
        .orderBy('id')
        .execute(),
    ).toEqual([
      { column: 'dev', voided_at: AT },
      { column: 'review', voided_at: null },
      { column: 'qa', voided_at: null },
    ]);
    const events = (await ctx.events()).slice(seen);
    expect(events[0]).toEqual({
      kind: 'turn_closed',
      payload: { turn: 'T1', outcome: 'corrected' },
    });
    expect(events[1]).toEqual({
      kind: 'task_corrected',
      payload: { from: 'done', to: 'dev', reason: 'The board moved it wrongly.', shadow: false },
    });
    expect(events.map((event) => event.kind)).not.toContain('task_moved');
  });

  it('writes only the shadow column in shadow mode', async () => {
    const ctx = await setup({ mode: 'shadow', complete: true });
    const before = await ctx.task();

    const result = await ctx.move('dev');

    expect(result).toMatchObject({ from: 'review', to: 'dev', column: 'dev', settled: [] });
    expect(await ctx.task()).toMatchObject({
      column: 'review',
      shadow_column: 'dev',
      column_epoch: before.column_epoch,
    });
    expect((await ctx.events()).at(-1)).toEqual({
      kind: 'task_corrected',
      payload: { from: 'review', to: 'dev', reason: 'The board moved it wrongly.', shadow: true },
    });
  });

  // A refusal on a merged PR with a done ticket: `a correction with` in dispatch.test.ts.
  it('corrects a task with a merged PR when the gates leave it in the corrected column', async () => {
    const ctx = await setup({
      column: 'done',
      mode: 'on',
      complete: true,
      pr: { state: 'merged' },
    });

    const result = await ctx.move('dev');

    expect(result).toMatchObject({ from: 'done', to: 'dev', column: 'dev', settled: [] });
  });

  it('refuses a column the project does not enable', async () => {
    const ctx = await setup({ mode: 'on', complete: true });
    const before = await ctx.tables();

    await expect(ctx.move('product-review')).rejects.toMatchObject({
      code: 'move_not_allowed',
      hint: expect.stringContaining('review, qa') as unknown,
    });
    expect(await ctx.tables()).toEqual(before);
  });

  it('denies a worker with the operator-only hint and no change', async () => {
    const ctx = await setup({ mode: 'on', complete: true });
    const seen = (await ctx.events()).length;
    const unchanged = await ctx.tables();

    await expect(ctx.move('dev', WORKER_1)).rejects.toMatchObject({
      code: 'forbidden',
      hint: 'Allowed role: operator.',
    });

    expect((await ctx.events()).slice(seen).map((event) => event.kind)).toEqual([
      'operation_denied',
    ]);
    expect(withoutEvents(await ctx.tables())).toEqual(withoutEvents(unchanged));
  });
});

describe('board-wide column orchestrator', () => {
  const BR_1: ActorId = 'agent:br/br-1';
  const PROJECTS = ['alpha', 'beta'] as const;
  type Project = (typeof PROJECTS)[number];
  const sourceOf = (project: Project) => `github:${project}:${project}/r`;
  const prOf = (project: Project, headSha: string) =>
    prFact(headSha, { repo: `${project}/r`, url: `https://github.com/${project}/r/pull/7` });

  /** Review turns T1 (alpha) and T2 (beta); `br` reviews board-wide, alpha may bind its own. */
  async function wide(alphaReview: 'none' | 'rev' = 'none') {
    const config = configSchema.parse({
      projects: PROJECTS.map((id) => ({
        id,
        tracker: { type: 'github-issues', repo: `${id}/r`, label: 'board' },
        repos: [`${id}/r`],
        operatorGithubLogin: 'operator',
        spurProjects:
          id === 'alpha' && alphaReview === 'rev' ? [{ name: 'rev', role: 'orchestrator' }] : [],
        columns: [
          { id: 'todo' },
          { id: 'dev' },
          { id: 'review', orchestrator: id === 'alpha' ? alphaReview : 'none' },
          { id: 'done' },
        ],
      })),
      spurProjects: [{ name: 'br', role: 'orchestrator', columns: ['review'] }],
      operator: { slack: 'operator' },
      slack: SLACK_ON,
      digest: { tz: 'UTC' },
    });
    const clock = { now: () => Date.parse(AT) };
    const store = openTempStore('board-turn-wide-').store;
    stores.push(store);
    await store.transaction(async (trx) => {
      for (const [index, project] of PROJECTS.entries()) {
        await trx
          .insertInto('task')
          .values({
            project,
            tracker_kind: 'github-issues',
            tracker_id: `${project}/r#9`,
            key: `${project}/r#9`,
            membership: 'active',
            archive_reason: null,
            column: 'review',
            shadow_column: null,
            created_at: AT,
            last_change_at: null,
            terminal_at: null,
            archive_slot_at: null,
          })
          .execute();
        await trx
          .insertInto('link')
          .values({
            task_id: index + 1,
            entity: 'pr',
            repo: `${project}/r`,
            number: 7,
            pr_state: 'active',
            session_id: null,
            role: null,
            source: 'manual',
            created_at: AT,
            ticket_key: null,
            pr_open: 1,
          })
          .execute();
      }
      for (const [id, project] of [
        ['br-1', 'br'],
        ['rev-1', 'rev'],
      ] as const) {
        await trx
          .insertInto('session_snapshot')
          .values({
            id,
            spur_project: project,
            branch: null,
            pr: null,
            raw_state: 'running',
            state: 'waiting',
            first_seen: AT,
            last_seen: AT,
            ended_at: null,
            end_reason: null,
            detail: JSON.stringify({
              id,
              spurProject: project,
              branch: null,
              pr: null,
              links: {},
              lifecycle: 'running',
              health: 'waiting',
              healthSince: AT,
              lastActivityAt: null,
              endedAt: null,
              endReason: null,
            }),
            source: 'spur',
            observed_at: AT,
            absent_since: null,
          })
          .execute();
      }
    });
    const core = createObservationCore({ store, config, clock });
    const observe = (project: Project, headSha: string) =>
      core.observe(sourceOf(project), {
        batch: {
          source: sourceOf(project),
          observedAt: AT,
          complete: false,
          items: [{ kind: 'pr', facts: prOf(project, headSha) }],
          entities: [],
        },
        effectiveComplete: false,
        state: { gone: [] },
        outcomes: [],
      });
    for (const project of PROJECTS) await observe(project, A);
    const pollPr: PollPr = async (source) => {
      const project = PROJECTS.find((id) => sourceOf(id) === source);
      if (project === undefined) throw new Error(`Unexpected poll of ${source}`);
      await observe(project, B);
      return ok({ status: 'ok' as const, facts: prOf(project, B), observedAt: AT });
    };
    const registry = createOperationRegistry({
      config,
      clock,
      completeSince: new Map(),
      prPoller: () => pollPr,
    });
    const apply = createApply({ store, clock, config });
    const query = createQuery({ store, clock, config });
    await scanTransaction(store, config, async (trx) => {
      for (const task of await trx.selectFrom('task').selectAll().orderBy('id').execute()) {
        await openTurn(trx, { task, reason: 'Review', handed: [], at: new Date(AT), config });
      }
    });
    return {
      config,
      inbox: async (actor: ActorId) =>
        (await query(registry['inbox.get'], {}, actor)).turns.map((turn) => turn.id),
      ack: (actor: ActorId, turn: string) =>
        apply(registry['inbox.ack'], { entries: [{ id: turn }] }, actor, `ack-${actor}-${turn}`),
      submit: (actor: ActorId, turn: string) =>
        apply(registry['task.submit'], { turn, sha: B }, actor, `submit-${turn}`),
      return: (actor: ActorId, turn: string) =>
        apply(
          registry['task.return'],
          { turn, reason: 'Handle the empty list.' },
          actor,
          `return-${turn}`,
        ),
    };
  }

  it.each(PROJECTS)(
    'lets one br session take both review turns, submit on %s and return the other',
    async (submitted) => {
      const ctx = await wide();
      const turnOf = { alpha: 'T1', beta: 'T2' } as const;
      const returned = submitted === 'alpha' ? 'beta' : 'alpha';
      expect(ctx.config.projects.map((project) => project.columns[2]?.orchestrator)).toEqual([
        'br',
        'br',
      ]);
      expect(await ctx.inbox(BR_1)).toEqual(['T1', 'T2']);
      await expect(ctx.ack(BR_1, 'T1')).resolves.toBeDefined();
      await expect(ctx.ack(BR_1, 'T2')).resolves.toBeDefined();

      await expect(ctx.submit(BR_1, turnOf[submitted])).resolves.toMatchObject({
        task: { key: `${submitted}/r#9`, project: submitted },
        turn: turnOf[submitted],
        sha: B,
        status: 'confirmed',
      });
      await expect(ctx.return(BR_1, turnOf[returned])).resolves.toMatchObject({
        task: { key: `${returned}/r#9`, column: 'dev' },
        block: { author: BR_1, addressee: 'worker' },
      });
    },
  );

  it("leaves a project's own review binding to it and keeps br out of that project", async () => {
    const ctx = await wide('rev');
    expect(ctx.config.projects.map((project) => project.columns[2]?.orchestrator)).toEqual([
      'rev',
      'br',
    ]);
    expect(await ctx.inbox(BR_1)).toEqual(['T2']);
    await expect(ctx.ack(BR_1, 'T1')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(ctx.ack(REV_1, 'T1')).resolves.toBeDefined();
    await expect(ctx.ack(BR_1, 'T2')).resolves.toBeDefined();
  });
});

describe('operator takeover', () => {
  const OPERATORS: readonly ActorId[] = ['operator', OPS_1];

  /** The kinds of the journal rows after the first `seen`. */
  const eventsSince = async (ctx: Awaited<ReturnType<typeof setup>>, seen: number) =>
    (await ctx.events()).slice(seen).map((event) => event.kind);
  const actorOf = (actor: ActorId) =>
    actor === 'operator'
      ? { actor: 'operator', actor_ref: null }
      : { actor: 'agent', actor_ref: JSON.stringify({ project: 'ops', session: 'ops-1' }) };
  const closedRows = async (ctx: Awaited<ReturnType<typeof setup>>) =>
    ctx.store.db
      .selectFrom('event')
      .select(['actor', 'actor_ref'])
      .where('kind', '=', 'turn_closed')
      .execute();
  const closedHistory = async (ctx: Awaited<ReturnType<typeof setup>>) =>
    (await ctx.history())
      .filter((event) => event.kind === 'turn_closed')
      .map((event) => [event.actor, event.summary]);

  it.each(OPERATORS)(
    '%s takes an untaken or a taken turn and submits it with a basis',
    async (actor) => {
      const untaken = await setup();
      await untaken.openTurn();
      await expect(untaken.ack(actor)).resolves.toMatchObject({ acked: ['T1'] });
      expect(await untaken.turn()).toMatchObject({ acked_by: actor, acked_at: AT });
      expect((await untaken.turnNotice(1)).acked_at).toBe(AT);
      expect(
        await untaken.store.db
          .selectFrom('event')
          .select(['actor', 'actor_ref', 'payload'])
          .where('kind', '=', 'turn_taken')
          .execute(),
      ).toEqual([{ ...actorOf(actor), payload: JSON.stringify({ turn: 'T1', taker: actor }) }]);

      const ctx = await taken();
      await expect(ctx.ack(actor)).resolves.toMatchObject({ acked: ['T1'] });
      expect((await ctx.turn()).acked_by).toBe(actor);
      await expect(ctx.submit(REV_1, A, 'rev-early')).rejects.toMatchObject({
        code: 'not_turn_taker',
      });
      ctx.commits(A);
      await expect(
        ctx.submit(actor, A, 'op-submit', 'T1', { basis: 'skipped', reason: 'Checked by hand.' }),
      ).resolves.toMatchObject({ turn: 'T1', status: 'confirmed' });
      expect(ctx.calls).toHaveLength(1);
      expect(await ctx.store.db.selectFrom('submission').selectAll().execute()).toMatchObject([
        { author: actor, commit_sha: A, basis: 'skipped' },
      ]);
      expect(await ctx.turn()).toMatchObject({ closed_at: AT, closed_reason: 'submitted' });
      await expect(ctx.submit(REV_1, A, 'late')).rejects.toMatchObject({ code: 'turn_closed' });
      await expect(ctx.return(REV_1, 'late-r')).rejects.toMatchObject({ code: 'turn_closed' });
    },
  );

  it.each(OPERATORS)('%s is named as the closer of a submitted turn', async (actor) => {
    const ctx = await taken();
    await ctx.ack(actor);
    ctx.commits(A);
    await ctx.submit(actor, A, 'op-submit');
    expect(await closedRows(ctx)).toEqual([actorOf(actor)]);
    expect(await closedHistory(ctx)).toEqual([[actor, 'Turn T1 closed: submitted']]);
  });

  it.each(OPERATORS)('%s returns a taken-over turn and is named as its closer', async (actor) => {
    const ctx = await taken();
    await ctx.ack(actor);
    await expect(ctx.return(actor, 'op-return')).resolves.toMatchObject({
      task: { key: 'o/r#9', column: 'dev' },
      block: { id: 'B1', author: actor, addressee: 'worker' },
    });
    expect(await ctx.turn()).toMatchObject({ closed_reason: 'returned' });
    expect(await closedRows(ctx)).toEqual([actorOf(actor)]);
    expect(await closedHistory(ctx)).toEqual([[actor, 'Turn T1 closed: returned']]);
    await expect(ctx.submit(REV_1, A, 'late')).rejects.toMatchObject({ code: 'turn_closed' });
    await expect(ctx.return(REV_1, 'late-r')).rejects.toMatchObject({ code: 'turn_closed' });
  });

  it('refuses a worker and another column orchestrator with forbidden', async () => {
    const untaken = await setup();
    await untaken.openTurn();
    const before = await untaken.tables();
    const seenUntaken = (await untaken.events()).length;
    for (const actor of [WORKER_1, QA_1]) {
      await expect(untaken.ack(actor)).rejects.toMatchObject({ code: 'forbidden' });
    }
    expect(await eventsSince(untaken, seenUntaken)).toEqual([]);
    expect(await untaken.tables()).toEqual(before);

    const ctx = await taken();
    const held = await ctx.tables();
    const seen = (await ctx.events()).length;
    for (const actor of [WORKER_1, QA_1]) {
      await expect(ctx.ack(actor)).rejects.toMatchObject({ code: 'forbidden' });
    }
    expect(await eventsSince(ctx, seen)).toEqual([]);
    const hint = 'Allowed role: task-worker, column-orchestrator, operator.';
    await expect(ctx.submit(QA_1, A, 'qa-submit')).rejects.toMatchObject({
      code: 'forbidden',
      hint,
    });
    expect(await eventsSince(ctx, seen)).toEqual(['operation_denied']);
    await expect(ctx.return(QA_1, 'qa-return')).rejects.toMatchObject({ code: 'forbidden', hint });
    expect(await eventsSince(ctx, seen)).toEqual(['operation_denied', 'operation_denied']);
    expect(ctx.calls).toHaveLength(0);
    expect(withoutEvents(await ctx.tables())).toEqual(withoutEvents(held));
  });

  it('keeps the bare operator to turns', async () => {
    const ctx = await taken();
    const notice = await ctx.turnNotice(1);
    const ring = `N${String(notice.id)}`;
    const seen = (await ctx.events()).length;
    const unchanged = await ctx.tables();
    await expect(ctx.ack('operator', ring)).rejects.toMatchObject({
      code: 'forbidden',
      hint: expect.stringContaining('T<number>') as unknown,
    });
    expect(await eventsSince(ctx, seen)).toEqual(['operation_denied']);
    expect(withoutEvents(await ctx.tables())).toEqual(withoutEvents(unchanged));
    expect((await ctx.turn()).acked_by).toBe(REV_1);

    await expect(ctx.return('operator', 'r0')).rejects.toMatchObject({ code: 'not_turn_taker' });
    expect(await eventsSince(ctx, seen)).toEqual(['operation_denied']);

    await expect(ctx.return(REV_1, 'r1')).resolves.toMatchObject({ block: { id: 'B1' } });
    const returned = (await ctx.events()).length;
    await expect(ctx.ack('operator', 'B1')).rejects.toMatchObject({ code: 'forbidden' });
    expect(await eventsSince(ctx, returned)).toEqual(['operation_denied']);
    const denied = (await ctx.events()).length;
    await expect(ctx.ack('operator', 'B999')).rejects.toMatchObject({ code: 'not_found' });
    await expect(ctx.submit('operator', A, 'shadow', 'o/r#9')).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(await eventsSince(ctx, denied)).toEqual([]);

    const worker = await setup({ column: 'dev' });
    await worker.openTurn();
    expect((await worker.turn()).role).toBe('worker');
    const workerSeen = (await worker.events()).length;
    await expect(worker.ack('operator')).rejects.toMatchObject({ code: 'forbidden' });
    expect(await eventsSince(worker, workerSeen)).toEqual([]);
    await worker.ack(WORKER_1);
    await expect(worker.ack('operator')).rejects.toMatchObject({ code: 'not_found' });
  });

  describe('operator turns', () => {
    const BINDINGS = ['none', 'operator'] as const;
    const cases = BINDINGS.flatMap((binding) => OPERATORS.map((actor) => ({ binding, actor })));

    it.each(cases)(
      '$actor takes an untaken $binding Review operator turn and submits it with a basis',
      async ({ binding, actor }) => {
        const ctx = await setup({ reviewOrchestrator: binding });
        await ctx.openTurn();
        expect((await ctx.turn()).role).toBe('operator');
        await expect(ctx.ack(actor)).resolves.toMatchObject({ acked: ['T1'] });
        expect(await ctx.turn()).toMatchObject({ acked_by: actor, acked_at: AT });
        expect(
          await ctx.store.db
            .selectFrom('event')
            .select(['actor', 'actor_ref', 'payload'])
            .where('kind', '=', 'turn_taken')
            .execute(),
        ).toEqual([{ ...actorOf(actor), payload: JSON.stringify({ turn: 'T1', taker: actor }) }]);
        ctx.commits(A);
        await expect(
          ctx.submit(actor, A, 'op-submit', 'T1', { basis: 'skipped', reason: 'Checked by hand.' }),
        ).resolves.toMatchObject({ turn: 'T1', status: 'confirmed' });
        expect(await ctx.store.db.selectFrom('submission').selectAll().execute()).toMatchObject([
          { author: actor, commit_sha: A, basis: 'skipped' },
        ]);
        expect(await closedRows(ctx)).toEqual([actorOf(actor)]);
      },
    );

    it.each(BINDINGS)(
      'lets the other operator re-take a taken %s operator turn',
      async (binding) => {
        const ctx = await setup({ reviewOrchestrator: binding });
        await ctx.openTurn();
        await ctx.ack('operator');
        await expect(ctx.ack(OPS_1)).resolves.toMatchObject({ acked: ['T1'] });
        expect((await ctx.turn()).acked_by).toBe(OPS_1);
      },
    );

    it.each(cases)('$actor returns a $binding operator turn to Dev', async ({ binding, actor }) => {
      const ctx = await setup({ reviewOrchestrator: binding });
      await ctx.openTurn();
      await ctx.ack(actor);
      await expect(ctx.return(actor, 'op-return')).resolves.toMatchObject({
        task: { key: 'o/r#9', column: 'dev' },
        block: { id: 'B1', author: actor, addressee: 'worker' },
      });
      expect(await ctx.turn()).toMatchObject({ closed_reason: 'returned' });
      expect(await closedRows(ctx)).toEqual([actorOf(actor)]);
    });

    it.each(OPERATORS)(
      "passes an unbound Review on %s's submit, not on the worker's Dev submit",
      async (actor) => {
        const green = { name: 'ci', state: 'success' as const, completedAt: AT };
        const ctx = await setup({
          reviewOrchestrator: 'none',
          mode: 'on',
          complete: true,
          pr: { requiredChecks: [green], feedback: [], feedbackComplete: true },
        });
        await ctx.submitted('dev', A, WORKER_1);
        ctx.commits(A);
        await ctx.openTurn();
        expect((await ctx.turn()).role).toBe('operator');
        await ctx.ack(actor);
        await expect(ctx.submit(actor, A, 'op-submit')).resolves.toMatchObject({
          status: 'confirmed',
          task: { column: 'qa' },
        });
        const open = await ctx.store.db
          .selectFrom('turn')
          .select('role')
          .where('closed_at', 'is', null)
          .execute();
        expect(open).toEqual([{ role: 'orchestrator:qa' }]);
      },
    );

    it.each(BINDINGS)(
      "refuses an ack of a %s operator turn by another project's operator with forbidden",
      async (binding) => {
        const ctx = await setup({ reviewOrchestrator: binding, otherProject: true });
        await ctx.openTurn();
        expect((await ctx.turn()).role).toBe('operator');
        const unchanged = await ctx.tables();
        await expect(ctx.ack('agent:other-ops/other-ops-1')).rejects.toMatchObject({
          code: 'forbidden',
        });
        expect(withoutEvents(await ctx.tables())).toEqual(withoutEvents(unchanged));
        await expect(ctx.ack(OPS_1)).resolves.toMatchObject({ acked: ['T1'] });
      },
    );

    it('rings no operator session that ends its own wait, and rings it once when the token ends it', async () => {
      const ctx = await setup({ reviewOrchestrator: 'operator' });
      await ctx.openTurn();
      await ctx.ack(OPS_1);
      await ctx.wait(OPS_1, 'wait-1', 30, 'operator check');
      await expect(ctx.endWait(OPS_1, 'end-1')).resolves.toEqual({ turn: 'T1', waits: 1 });
      expect(await endRings(ctx)).toEqual([]);
      await ctx.wait(OPS_1, 'wait-2', 30, 'operator check');
      await ctx.endWait('operator', 'end-2');
      expect(await endRings(ctx)).toEqual([`turn:1:ended:ops-1:${AT}`]);
    });

    it.each(BINDINGS)(
      'refuses a worker ack of a %s operator turn with not_found',
      async (binding) => {
        const ctx = await setup({ reviewOrchestrator: binding });
        await ctx.openTurn();
        const unchanged = await ctx.tables();
        await expect(ctx.ack(WORKER_1)).rejects.toMatchObject({ code: 'not_found' });
        expect(withoutEvents(await ctx.tables())).toEqual(withoutEvents(unchanged));
      },
    );
  });
});

describe('task.wait', () => {
  const REASON = 'waiting for a free test stand';
  const WAKES = new Date(Date.parse(AT) + 30 * 60_000).toISOString();
  const WAIT = { reason: REASON, since: AT, wakesAt: WAKES };
  /** The `turn_wait_ended` payloads, oldest first. */
  const ends = async (ctx: Awaited<ReturnType<typeof setup>>) =>
    (await ctx.events()).filter((event) => event.kind === 'turn_wait_ended');

  it('starts a wait for the taker, the operator after a takeover included', async () => {
    const ctx = await taken();
    await expect(ctx.wait(REV_1, 'wait-1', 30, REASON)).resolves.toEqual({
      turn: 'T1',
      wait: WAIT,
      waits: 1,
    });
    expect(await ctx.turn()).toMatchObject({
      wait_reason: REASON,
      wait_since: AT,
      wait_until: WAKES,
      wait_count: 1,
      waited_ms: 0,
    });
    expect((await ctx.events()).filter((event) => event.kind === 'turn_wait_started')).toEqual([
      {
        kind: 'turn_wait_started',
        payload: { turn: 'T1', reason: REASON, until: WAKES, waits: 1 },
      },
    ]);

    const operator = await taken();
    await operator.ack('operator');
    await expect(operator.wait('operator', 'wait-op', 5, 'operator check')).resolves.toMatchObject({
      turn: 'T1',
      waits: 1,
    });
  });

  it('replaces an active wait and keeps the count', async () => {
    const ctx = await taken();
    await ctx.wait(REV_1, 'wait-1', 30, REASON);
    await expect(ctx.wait(REV_1, 'wait-2', 10, 'a shorter wait')).resolves.toMatchObject({
      waits: 2,
      wait: { reason: 'a shorter wait' },
    });
    expect(await ends(ctx)).toEqual([
      {
        kind: 'turn_wait_ended',
        payload: { turn: 'T1', outcome: 'closed', waitedMs: 0, waits: 1 },
      },
    ]);
  });

  it('refuses a non-holder, a closed or archived turn and bad input, writing nothing', async () => {
    const untaken = await setup();
    await untaken.openTurn();
    const fresh = await untaken.tables();
    await expect(untaken.wait(REV_1, 'w', 30, REASON)).rejects.toMatchObject({
      code: 'not_turn_taker',
    });
    expect(await untaken.tables()).toEqual(fresh);

    const ctx = await taken();
    const before = await ctx.tables();
    await expect(ctx.wait(REV_2, 'w', 30, REASON)).rejects.toMatchObject({
      code: 'not_turn_taker',
    });
    for (const [minutes, reason] of [
      [0, REASON],
      [121, REASON],
      [1.5, REASON],
      [30, '   '],
      [30, 'x'.repeat(201)],
    ] as const) {
      await expect(ctx.wait(REV_1, `w-${String(minutes)}`, minutes, reason)).rejects.toMatchObject({
        code: 'usage',
      });
    }
    expect(await ctx.tables()).toEqual(before);

    const earlier = await taken();
    await earlier.store.transaction(async (trx) => {
      await trx.updateTable('task').set({ column_epoch: 1 }).execute();
    });
    const visit = await earlier.tables();
    await expect(earlier.wait(REV_1, 'w', 30, REASON)).rejects.toMatchObject({
      code: 'turn_closed',
    });
    expect(await earlier.tables()).toEqual(visit);

    const closed = await taken();
    await scanTransaction(closed.store, closed.config, (trx) =>
      closeTurns(trx, { taskId: 1, reason: 'moved', at: new Date(AT) }),
    );
    const shut = await closed.tables();
    await expect(closed.wait(REV_1, 'w', 30, REASON)).rejects.toMatchObject({
      code: 'turn_closed',
    });
    expect(await closed.tables()).toEqual(shut);

    const archived = await taken();
    await archived.store.db.updateTable('task').set({ membership: 'archived' }).execute();
    const gone = await archived.tables();
    await expect(archived.wait(REV_1, 'w', 30, REASON)).rejects.toMatchObject({
      code: 'task_archived',
    });
    expect(await archived.tables()).toEqual(gone);
  });

  it.each<[string, (ctx: Awaited<ReturnType<typeof setup>>) => Promise<unknown>, string]>([
    [
      'a submit',
      (ctx) => {
        ctx.commits(A);
        return ctx.submit(REV_1, A, 'submit-1');
      },
      'submitted',
    ],
    ['a return', (ctx) => ctx.return(REV_1, 'return-1'), 'closed'],
    ['a correction', (ctx) => ctx.move('qa'), 'closed'],
    [
      'an archive',
      (ctx) =>
        scanTransaction(
          ctx.store,
          ctx.config,
          async (trx) => {
            const task = await trx.selectFrom('task').selectAll().executeTakeFirstOrThrow();
            await archiveTask(trx, { task, reason: 'done', actor: 'operator', at: AT });
          },
          { now: () => Date.parse(AT) },
        ),
      'closed',
    ],
    ['a takeover', (ctx) => ctx.ack(REV_2), 'closed'],
    ['an operator takeover', (ctx) => ctx.ack('operator'), 'closed'],
  ])('ends the wait on %s', async (name, end, outcome) => {
    // A correction closes the turn only with the dispatcher on.
    const ctx = await taken(name === 'a correction' ? { mode: 'on' } : {});
    await ctx.wait(REV_1, 'wait-1', 30, REASON);
    await end(ctx);
    expect((await ctx.store.db.selectFrom('turn').select('wait_until').execute())[0]).toEqual({
      wait_until: null,
    });
    expect((await ends(ctx)).at(-1)?.payload).toMatchObject({ turn: 'T1', outcome });
  });

  it('ends the active wait for the operator and replays a repeat with the same key', async () => {
    for (const actor of ['operator', OPS_1] as const) {
      const ctx = await taken();
      await ctx.wait(REV_1, 'wait-1', 30, REASON);
      await expect(ctx.endWait(actor, 'end-1')).resolves.toEqual({ turn: 'T1', waits: 1 });
      expect(await ctx.turn()).toMatchObject({
        wait_until: null,
        wait_ended_at: AT,
        wait_count: 1,
        waited_ms: 0,
        acked_by: REV_1,
        closed_at: null,
      });
      expect(await ends(ctx)).toEqual([
        {
          kind: 'turn_wait_ended',
          payload: { turn: 'T1', outcome: 'ended', waitedMs: 0, waits: 1 },
        },
      ]);
      expect(await endRings(ctx)).toEqual([`turn:1:ended:rev-1:${AT}`]);
      const after = await ctx.tables();
      await expect(ctx.endWait(actor, 'end-1')).resolves.toEqual({ turn: 'T1', waits: 1 });
      expect(await ctx.tables()).toEqual(after);
    }
  });

  it('refuses an end by a non-operator, with no wait, on a closed or archived turn and with bad input, writing nothing', async () => {
    const refuses = async (
      ctx: Awaited<ReturnType<typeof setup>>,
      call: () => Promise<unknown>,
      code: string,
    ) => {
      const before = await ctx.tables();
      await expect(call()).rejects.toMatchObject({ code });
      // A denied grant journals only `operation_denied`.
      expect(withoutEvents(await ctx.tables())).toEqual(withoutEvents(before));
      if (code !== 'forbidden') expect(await ctx.tables()).toEqual(before);
    };

    const ctx = await taken();
    await ctx.wait(REV_1, 'wait-1', 30, REASON);
    await refuses(ctx, () => ctx.endWait(REV_1, 'e-holder'), 'not_operator');
    await refuses(ctx, () => ctx.endWait(REV_2, 'e-other'), 'not_operator');
    await refuses(ctx, () => ctx.endWait(WORKER_1, 'e-worker'), 'not_operator');
    await refuses(ctx, () => ctx.endWait(QA_1, 'e-qa'), 'forbidden');
    await refuses(ctx, () => ctx.endWait('operator', 'e-for', { end: true, for: 5 }), 'usage');
    await refuses(
      ctx,
      () => ctx.endWait('operator', 'e-reason', { end: true, reason: REASON }),
      'usage',
    );
    await refuses(ctx, () => ctx.endWait('operator', 'e-none', {}), 'usage');
    await refuses(ctx, () => ctx.endWait('operator', 'e-false', { end: false }), 'usage');

    const notTaken = await setup();
    await notTaken.openTurn();
    await refuses(notTaken, () => notTaken.endWait('operator', 'e-1'), 'no_active_wait');
    const notWaiting = await taken();
    await refuses(notWaiting, () => notWaiting.endWait('operator', 'e-1'), 'no_active_wait');

    const missing = await setup();
    await refuses(missing, () => missing.endWait('operator', 'e-1'), 'not_found');

    const earlier = await taken();
    await earlier.wait(REV_1, 'wait-1', 30, REASON);
    await earlier.store.transaction(async (trx) => {
      await trx.updateTable('task').set({ column_epoch: 1 }).execute();
    });
    await refuses(earlier, () => earlier.endWait('operator', 'e-1'), 'turn_closed');

    const closed = await taken();
    await closed.wait(REV_1, 'wait-1', 30, REASON);
    await scanTransaction(closed.store, closed.config, (trx) =>
      closeTurns(trx, { taskId: 1, reason: 'moved', at: new Date(AT) }),
    );
    await refuses(closed, () => closed.endWait('operator', 'e-1'), 'turn_closed');

    const archived = await taken();
    await archived.wait(REV_1, 'wait-1', 30, REASON);
    await archived.store.db.updateTable('task').set({ membership: 'archived' }).execute();
    await refuses(archived, () => archived.endWait('operator', 'e-1'), 'task_archived');
  });

  it('shows the wait in status, task.get, why and the holder inbox', async () => {
    const ctx = await taken();
    await ctx.wait(REV_1, 'wait-1', 30, REASON);
    const row = (await ctx.status()).tasks.find((task) => task.key === 'o/r#9');
    expect(row?.turn?.wait).toEqual(WAIT);
    expect((await ctx.get()).turn?.wait).toEqual(WAIT);
    expect((await ctx.why()).turn?.wait).toEqual(WAIT);
    expect((await ctx.inbox(REV_1)).turns.map((turn) => turn.wait)).toEqual([WAIT]);
  });

  it('lists the wait start and end before the close in history', async () => {
    const ctx = await taken();
    await ctx.wait(REV_1, 'wait-1', 30, REASON);
    await ctx.endWait('operator', 'end-1');
    await ctx.wait(REV_1, 'wait-2', 30, REASON);
    ctx.commits(A);
    await ctx.submit(REV_1, A, 'submit-1');
    const kinds = ['turn_wait_started', 'turn_wait_ended', 'turn_closed'];
    const history = (await ctx.history()).filter((event) => kinds.includes(event.kind));
    expect(history.map((event) => event.summary)).toEqual([
      `Turn T1 waits until ${formatInstant(WAKES, 'UTC')}: ${REASON}`,
      'Turn T1 wait ended: ended',
      `Turn T1 waits until ${formatInstant(WAKES, 'UTC')}: ${REASON}`,
      'Turn T1 wait ended: submitted',
      'Turn T1 closed: submitted',
    ]);
    expect(history[1]).toMatchObject({ actor: 'operator' });
  });
});
