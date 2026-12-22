import type { ActorId, ColumnId } from '@spur-board/contracts';
import { emit, type Trx } from '../../src/app/board-utils.ts';
import { sampleRows } from '../store/sample-rows.ts';
import {
  DEV_KEY,
  FOREIGN,
  FOREIGN_KEY,
  FOREIGN_SOURCE,
  HEAD,
  HOLD_BLOCK,
  NOTE,
  OLD_HEAD,
  OWN_HEAD,
  OWN_MIRROR,
  OWN_PR,
  OWN_SOURCE,
  OWN_TRACKER,
  prFacts,
  PRIVATE,
  RETURN_BLOCK,
  REVIEWS_KEY,
  SHARED_PR,
  SHARED_SOURCE,
} from './integration-fixture.ts';

// The rows of the two-project board that `integration-fixture.ts` describes.

const TAKER: ActorId = `agent:pool/${PRIVATE.taker}`;
const REVIEWER: ActorId = `agent:qa/${PRIVATE.reviewer}`;
const AGENT_REVIEW = 'agent-review' as ColumnId;

async function seedTasks(trx: Trx) {
  const task = {
    ...sampleRows.task,
    membership: 'active' as const,
    archive_reason: null,
    shadow_column: null,
    column_epoch: 1,
    left_moves: 0,
    merged_past_gate: 0 as const,
    created_at: '2026-11-04T04:00:00.000Z',
    last_change_at: '2026-11-04T04:00:00.000Z',
    reopened_at: null,
    round_queued: 0 as const,
  };
  await trx
    .insertInto('task')
    .values([
      {
        ...task,
        id: 1,
        project: 'a',
        key: DEV_KEY,
        tracker_id: '1',
        column: 'dev',
        column_epoch: 2,
      },
      {
        ...task,
        id: 2,
        project: 'a',
        key: REVIEWS_KEY,
        tracker_kind: 'pr',
        tracker_id: null,
        column: AGENT_REVIEW,
        flow: 'reviews',
      },
      { ...task, id: 3, project: 'b', key: FOREIGN_KEY, tracker_id: '1', column: 'dev' },
    ])
    .execute();
}

async function seedFacts(trx: Trx) {
  const prs = [
    { facts: SHARED_PR, source: FOREIGN_SOURCE },
    { facts: OWN_PR, source: OWN_SOURCE },
    { facts: prFacts({ number: FOREIGN.pr, title: FOREIGN.title }), source: FOREIGN_SOURCE },
    {
      facts: prFacts({ number: FOREIGN.unlinkedPr, title: 'unlinked in the shared repository' }),
      source: SHARED_SOURCE,
    },
  ];
  for (const { facts, source } of prs)
    await trx
      .insertInto('pr_snapshot')
      .values({
        ...sampleRows.pr_snapshot,
        repo: facts.repo,
        number: facts.number,
        head_sha: facts.headSha,
        head_branch: facts.headBranch,
        state: facts.state,
        detail: JSON.stringify(facts),
        source,
        observed_at: '2026-11-04T07:50:00.000Z',
        merged_seen_at: null,
      })
      .execute();
  const link = { ...sampleRows.link, created_at: '2026-11-04T04:10:00.000Z' };
  await trx
    .insertInto('link')
    .values([
      { ...link, id: 1, task_id: 1, repo: 'o/shared', number: 7 },
      { ...link, id: 2, task_id: 2, repo: 'o/own', number: 5 },
      { ...link, id: 3, task_id: 3, repo: 'o/shared', number: FOREIGN.pr },
      {
        ...link,
        id: 4,
        task_id: 1,
        entity: 'session',
        repo: null,
        number: null,
        pr_state: null,
        pr_open: null,
        session_id: PRIVATE.taker,
        role: 'worker',
      },
    ])
    .execute();
  for (const id of [PRIVATE.taker, PRIVATE.unlinkedSession])
    await trx
      .insertInto('session_snapshot')
      .values({
        ...sampleRows.session_snapshot,
        id,
        spur_project: 'pool',
        ended_at: null,
        end_reason: null,
        absent_since: null,
        finished_at: null,
        detail: JSON.stringify({
          id,
          spurProject: 'pool',
          branch: null,
          pr: null,
          links: {},
          lifecycle: 'running',
          health: 'working',
          healthSince: '2026-11-04T07:00:00.000Z',
          lastActivityAt: null,
          endedAt: null,
          endReason: null,
        }),
      })
      .execute();
  await trx
    .insertInto('ticket_snapshot')
    .values({
      ...sampleRows.ticket_snapshot,
      task_id: 1,
      status: 'open',
      detail: JSON.stringify({
        trackerId: 'tracker-a',
        id: 'node-1',
        key: DEV_KEY,
        title: 'Uploads fail',
        status: 'open',
        assignee: null,
        sprint: null,
        labels: [],
        inFilter: true,
        url: PRIVATE.ticketUrl,
        updatedAt: '2026-11-04T04:00:00.000Z',
      }),
    })
    .execute();
  for (const source of ['spur', OWN_TRACKER, OWN_MIRROR, SHARED_SOURCE, FOREIGN_SOURCE, OWN_SOURCE])
    await trx
      .insertInto('source_state')
      .values({
        ...sampleRows.source_state,
        source,
        last_complete_at: '2026-11-04T07:58:00.000Z',
        observed_at: '2026-11-04T07:59:00.000Z',
      })
      .execute();
}

const turn = {
  ...sampleRows.turn,
  acked_by: null,
  acked_at: null,
  closed_at: null,
  closed_reason: null,
  started_by: null,
  cancel_confirmed_at: null,
};
const closedBlock = { ...sampleRows.block, repeat_of: null, target_column: null };

/** The dev task: a turn a return closed, then a taken one whose holder waits, under a hold. */
async function seedDevTask(trx: Trx) {
  await trx
    .insertInto('turn')
    .values([
      {
        ...turn,
        id: 1,
        task_id: 1,
        column: 'review',
        epoch: 1,
        role: 'orchestrator:review',
        reason: PRIVATE.closed,
        acked_by: REVIEWER,
        acked_at: '2026-11-04T05:05:00.000Z',
        closed_at: '2026-11-04T05:30:00.000Z',
        closed_reason: 'returned',
        created_at: '2026-11-04T05:00:00.000Z',
        head_sha: OLD_HEAD,
      },
      {
        ...turn,
        id: 2,
        task_id: 1,
        column: 'dev',
        epoch: 2,
        role: 'worker',
        reason: PRIVATE.opened,
        acked_by: TAKER,
        acked_at: '2026-11-04T05:35:00.000Z',
        created_at: '2026-11-04T05:30:00.000Z',
        head_sha: HEAD,
        wait_reason: PRIVATE.wait,
        wait_since: '2026-11-04T07:40:00.000Z',
        wait_until: '2026-11-04T09:00:00.000Z',
        wait_count: 1,
      },
    ])
    .execute();
  await trx
    .insertInto('block')
    .values([
      {
        ...closedBlock,
        id: HOLD_BLOCK,
        task_id: 1,
        type: 'hold',
        reason: PRIVATE.hold,
        author: TAKER,
        addressee_role: 'worker',
        state: 'open',
        outcome: null,
        outcome_reason: null,
        unblocked_by: null,
        unblocked_at: null,
        created_at: '2026-11-04T07:30:00.000Z',
      },
      {
        ...closedBlock,
        id: RETURN_BLOCK,
        task_id: 1,
        type: 'code',
        reason: PRIVATE.returned,
        author: REVIEWER,
        addressee_role: 'worker',
        state: 'unblocked',
        created_at: '2026-11-04T05:30:00.000Z',
      },
    ])
    .execute();
  await trx
    .insertInto('submission')
    .values({
      ...sampleRows.submission,
      id: 1,
      task_id: 1,
      column: 'dev',
      epoch: 1,
      commit_sha: OLD_HEAD,
      author: TAKER,
      submitted_at: '2026-11-04T04:50:00.000Z',
      note: null,
      pr_repo: 'o/shared',
      pr_number: 7,
      basis: 'tested',
      basis_reason: PRIVATE.submission,
    })
    .execute();
  const at = (time: string) => `2026-11-04T${time}:00.000Z`;
  await emit(trx, 'block_opened', 'a', 1, at('04:10'), {
    block: PRIVATE.holdBlock,
    type: 'hold',
    addressee: 'worker',
  });
  await emit(
    trx,
    'task_manually_moved',
    'a',
    1,
    at('04:20'),
    { from: 'todo', to: 'ready-for-dev', reason: PRIVATE.manual },
    'operator',
  );
  await emit(trx, 'task_moved', 'a', 1, at('04:51'), {
    from: 'dev',
    to: 'review',
    reason: 'gate_passed',
  });
  await emit(trx, 'turn_opened', 'a', 1, at('05:00'), {
    turn: 'T1',
    column: 'review',
    addressee: 'orchestrator:review',
    reason: PRIVATE.closed,
  });
  await emit(trx, 'turn_taken', 'a', 1, at('05:05'), { turn: 'T1', taker: REVIEWER }, REVIEWER);
  await emit(trx, 'turn_closed', 'a', 1, at('05:30'), { turn: 'T1', outcome: 'returned' });
  await emit(
    trx,
    'task_moved',
    'a',
    1,
    at('05:30'),
    { from: 'review', to: 'dev', turn: 'T1', block: PRIVATE.returnBlock },
    REVIEWER,
  );
  await emit(trx, 'turn_opened', 'a', 1, at('05:30'), {
    turn: 'T2',
    column: 'dev',
    addressee: 'worker',
    reason: PRIVATE.opened,
  });
  await emit(trx, 'turn_taken', 'a', 1, at('05:35'), { turn: 'T2', taker: TAKER }, TAKER);
  await emit(trx, 'head_moved', 'a', 1, at('07:00'), {
    repo: 'o/shared',
    pr: 7,
    from: OLD_HEAD,
    to: HEAD,
  });
}

/** The reviews task: a reported round, then one whose reported review GitHub does not show. */
async function seedReviewsTask(trx: Trx) {
  const round = {
    ...turn,
    task_id: 2,
    column: AGENT_REVIEW,
    role: 'orchestrator:agent-review' as const,
    reason: PRIVATE.closed,
    acked_by: REVIEWER,
    closed_reason: 'submitted' as const,
    head_sha: OWN_HEAD,
  };
  await trx
    .insertInto('turn')
    .values([
      {
        ...round,
        id: 3,
        epoch: 1,
        seq: 1,
        created_at: '2026-11-04T05:10:00.000Z',
        acked_at: '2026-11-04T05:11:00.000Z',
        closed_at: '2026-11-04T05:21:00.000Z',
        started_by: 'request',
      },
      {
        ...round,
        id: 4,
        epoch: 1,
        seq: 2,
        created_at: '2026-11-04T06:00:00.000Z',
        acked_at: '2026-11-04T06:01:00.000Z',
        closed_at: '2026-11-04T06:20:00.000Z',
        started_by: 're_request',
      },
    ])
    .execute();
  const report = { ...sampleRows.review_report, author: REVIEWER, reported_sha: OWN_HEAD };
  await trx
    .insertInto('review_report')
    .values([
      {
        ...report,
        id: 1,
        turn_id: 3,
        review_id: 'PRR_round',
        note: NOTE,
        reported_at: '2026-11-04T05:21:00.000Z',
      },
      {
        ...report,
        id: 2,
        turn_id: 4,
        verdict: 'approve',
        p1: 0,
        p3: 0,
        review_id: 'PRR_gone',
        note: null,
        reported_at: '2026-11-04T06:20:00.000Z',
      },
    ])
    .execute();
  await emit(trx, 'turn_opened', 'a', 2, '2026-11-04T05:10:00.000Z', {
    turn: 'T3',
    column: 'agent-review',
    addressee: 'orchestrator:agent-review',
    reason: PRIVATE.closed,
    startedBy: 'request',
  });
  await emit(
    trx,
    'review_reported',
    'a',
    2,
    '2026-11-04T05:21:00.000Z',
    {
      turn: 'T3',
      sha: OWN_HEAD,
      verdict: 'request_changes',
      p1: 1,
      p2: 0,
      p3: 2,
      late: false,
      reviewId: 'PRR_round',
      note: NOTE,
    },
    REVIEWER,
  );
}

/** Both projects' tasks with everything they hold. */
export async function seedBoard(trx: Trx): Promise<void> {
  await seedTasks(trx);
  await seedFacts(trx);
  await seedDevTask(trx);
  await seedReviewsTask(trx);
}
