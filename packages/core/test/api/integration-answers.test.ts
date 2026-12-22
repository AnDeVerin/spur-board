import { INTEGRATION_HISTORY_KINDS } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import {
  DEV_KEY,
  HEAD,
  NOTE,
  OLD_HEAD,
  OWN_HEAD,
  REVIEWS_KEY,
  scoped,
  valueOf,
} from '../support/integration.ts';

// Each answer equals a whole expected object, so a dropped, renamed or added field fails.

const checksSummary = {
  checks: { pass: 1, fail: 0, pending: 0 },
  mergeable: 'mergeable',
  threads: { unresolved: 0, total: 0 },
  draft: false,
  factAt: '2026-11-04T07:50:00.000Z',
  unconfirmed: true,
};
const approvals = [
  {
    author: 'approver-login',
    sha: HEAD,
    onHead: true,
    commitsAfter: 0,
    changedAfter: [],
    watchedAfter: [],
  },
];
const commonFacts = {
  author: 'author-login',
  state: 'open',
  draft: false,
  mergeable: 'mergeable',
  mergeState: 'clean',
  requiredChecks: [],
  checks: [{ name: 'unit', state: 'success', completedAt: '2026-11-04T07:10:00.000Z' }],
  reviewThreads: [],
  reviewRequests: [],
  updatedAt: '2026-11-04T07:20:00.000Z',
  feedback: [],
  feedbackComplete: true,
};
const devFacts = {
  ...commonFacts,
  repo: 'o/shared',
  number: 7,
  url: 'https://github.com/o/shared/pull/7',
  title: 'Retry the upload',
  headSha: HEAD,
  headBranch: 'retry-upload',
  reviews: [
    {
      reviewer: 'approver-login',
      state: 'approved',
      commitSha: HEAD,
      submittedAt: '2026-11-04T07:15:00.000Z',
    },
  ],
};
const ownFacts = {
  ...commonFacts,
  repo: 'o/own',
  number: 5,
  url: 'https://github.com/o/own/pull/5',
  title: 'Add a cache',
  headSha: OWN_HEAD,
  headBranch: 'add-cache',
  reviews: [],
};
const devRow = {
  key: DEV_KEY,
  project: 'a',
  column: 'dev',
  turn: { id: 'T2', column: 'dev', head: HEAD },
  prSummary: [
    {
      repo: 'o/shared',
      number: 7,
      ...checksSummary,
      reviewsOnHead: { approved: ['approver-login'], changesRequested: [] },
      approvals,
    },
  ],
  links: { prs: [{ repo: 'o/shared', number: 7, url: 'https://github.com/o/shared/pull/7' }] },
};
const reviewsRow = {
  key: REVIEWS_KEY,
  project: 'a',
  column: 'agent-review',
  turn: null,
  prSummary: [
    {
      repo: 'o/own',
      number: 5,
      ...checksSummary,
      reviewsOnHead: { approved: [], changesRequested: [] },
    },
  ],
  links: { prs: [{ repo: 'o/own', number: 5, url: 'https://github.com/o/own/pull/5' }] },
};
const status = {
  sources: ['github-issues:a:o/a-tracker', 'github:a:o/shared', 'github:a:o/own'].map((source) => ({
    source,
    project: 'a',
    observedAt: '2026-11-04T07:59:00.000Z',
    lastCompleteAt: '2026-11-04T07:58:00.000Z',
    stale: false,
    warmingUp: false,
  })),
  daemon: { version: '9.9.9' },
};
const met = (condition: string) => ({ condition, state: 'met', reason: null });
const failed = (condition: string, reason: string) => ({ condition, state: 'failed', reason });
const gate = (
  column: string,
  ok: boolean,
  conditions: unknown[] = [],
  patch: Record<string, unknown> = {},
) => ({ column, enabled: true, ok, blockedIn: 'dev', conditions, ...patch });

describe('answers', () => {
  it('lists each task with its turn and pull requests, and the sources of the project', async () => {
    const { call } = await scoped();
    expect(valueOf(await call('status.get', {}))).toEqual({
      tasks: [devRow, reviewsRow],
      ...status,
    });
  });

  it('adds pull request facts and the review state with detail', async () => {
    const { call } = await scoped();
    expect(valueOf(await call('status.get', { detail: true }))).toEqual({
      tasks: [
        {
          ...devRow,
          prs: [devFacts],
        },
        {
          ...reviewsRow,
          prs: [ownFacts],
          review: {
            owner: 'agent',
            enteredAt: '2026-11-04T04:00:00.000Z',
            round: 2,
            due: null,
            waitsSince: null,
            headMoved: false,
            verdict: { state: 'approved', by: 'operator', findings: null, boardOnly: false },
            requestedAt: '2026-11-04T05:00:00.000Z',
            reviewer: 'our-reviewer',
            roundRefusals: [],
          },
        },
      ],
      ...status,
    });
  });

  it('explains a dev task with its turns, submission, gates and moves', async () => {
    const { call } = await scoped();
    expect(valueOf(await call('task.get', { task: DEV_KEY, why: true, detail: true }))).toEqual({
      task: { key: DEV_KEY, project: 'a', column: 'dev' },
      submission: {
        column: 'dev',
        sha: OLD_HEAD,
        at: '2026-11-04T04:50:00.000Z',
        basis: 'tested',
        from: null,
        testedOrigin: null,
        pending: false,
        voided: false,
      },
      links: [{ ref: 'o/shared#7', state: 'open', approvals }],
      turn: {
        id: 'T2',
        column: 'dev',
        addressee: 'worker',
        at: '2026-11-04T05:30:00.000Z',
        head: HEAD,
        takenAt: '2026-11-04T05:35:00.000Z',
        closedAt: null,
        outcome: null,
      },
      turns: [
        {
          id: 'T1',
          column: 'review',
          addressee: 'orchestrator:review',
          at: '2026-11-04T05:00:00.000Z',
          head: OLD_HEAD,
          takenAt: '2026-11-04T05:05:00.000Z',
          closedAt: '2026-11-04T05:30:00.000Z',
          outcome: 'returned',
        },
      ],
      why: {
        column: 'dev',
        dispatcher: 'on',
        holds: ['on_hold'],
        gates: [
          gate('todo', true, [], { blockedIn: null }),
          gate('triage', true, [], { blockedIn: null, enabled: false }),
          gate('ready-for-dev', true, [], { blockedIn: null }),
          gate('dev', false, [
            met('pr_open'),
            met('not_draft'),
            met('checks_green'),
            met('no_conflict'),
            met('external_comments_handled'),
            met('comment_history_read'),
            met('threads_resolved'),
            failed('submit_on_head', 'no_submit_on_head'),
          ]),
          gate('review', false, [failed('review_on_head', 'no_review_on_head')]),
          gate('product-review', false, [failed('review_on_head', 'no_review_on_head')]),
          gate('external-review', true, [met('approved')]),
          gate('qa', false, [failed('submit_on_head', 'no_submit_on_head')]),
          gate('ready-to-merge', false, [failed('merged', 'not_merged')]),
          gate('done', true, [], { waitsFor: 'merge of o/shared#7, then the ticket to close' }),
        ],
        checksWaivedBy: null,
        waitsFor: {
          kind: 'answer',
          text: 'answer from outside the Board, on hold since 2026-11-04 07:30 (a human)',
          actor: 'human',
        },
        moves: [
          {
            at: '2026-11-04T04:20:00.000Z',
            kind: 'task_manually_moved',
            from: 'todo',
            to: 'ready-for-dev',
            reason: 'manual',
            gate: [],
          },
          {
            at: '2026-11-04T04:51:00.000Z',
            kind: 'task_moved',
            from: 'dev',
            to: 'review',
            reason: 'gate_passed',
            gate: [],
          },
          {
            at: '2026-11-04T05:30:00.000Z',
            kind: 'task_moved',
            from: 'review',
            to: 'dev',
            reason: 'returned',
            gate: [],
          },
        ],
      },
    });
  });

  it('adds the stored facts and summary of each pull request of the task, on request', async () => {
    const { call, pollPr } = await scoped();
    const plain = valueOf(await call('task.get', { task: DEV_KEY })) as object;
    expect(plain).not.toHaveProperty('prFacts');
    expect(valueOf(await call('task.get', { task: DEV_KEY, includePrFacts: true }))).toEqual({
      ...plain,
      prFacts: [{ repo: 'o/shared', number: 7, facts: devFacts, summary: devRow.prSummary[0] }],
    });
    expect(valueOf(await call('task.get', { task: REVIEWS_KEY, includePrFacts: true }))).toEqual(
      expect.objectContaining({
        prFacts: [{ repo: 'o/own', number: 5, facts: ownFacts, summary: reviewsRow.prSummary[0] }],
      }),
    );
    expect(pollPr).not.toHaveBeenCalled();
  });

  it('lists the rounds of a reviews task, its own reviews and the missing one', async () => {
    const { call } = await scoped();
    const round = {
      column: 'agent-review',
      addressee: 'orchestrator:agent-review',
      head: OWN_HEAD,
      outcome: 'submitted',
    };
    const report = { sha: OWN_HEAD, p2: 0, late: false };
    expect(valueOf(await call('task.get', { task: REVIEWS_KEY, detail: true }))).toEqual({
      task: { key: REVIEWS_KEY, project: 'a', column: 'agent-review' },
      submission: null,
      links: [{ ref: 'o/own#5', state: 'open' }],
      turn: null,
      turns: [
        {
          ...round,
          id: 'T4',
          at: '2026-11-04T06:00:00.000Z',
          takenAt: '2026-11-04T06:01:00.000Z',
          closedAt: '2026-11-04T06:20:00.000Z',
        },
        {
          ...round,
          id: 'T3',
          at: '2026-11-04T05:10:00.000Z',
          takenAt: '2026-11-04T05:11:00.000Z',
          closedAt: '2026-11-04T05:21:00.000Z',
        },
      ],
      rounds: [
        {
          number: 1,
          turn: 'T3',
          head: OWN_HEAD,
          startedBy: 'request',
          startedAt: '2026-11-04T05:10:00.000Z',
          endedAt: '2026-11-04T05:21:00.000Z',
          outcome: 'submitted',
          report: {
            ...report,
            verdict: 'request_changes',
            p1: 1,
            p3: 2,
            note: NOTE,
            reviewId: 'PRR_round',
            url: 'https://github.com/o/own/pull/5#pullrequestreview-1',
            at: '2026-11-04T05:21:00.000Z',
            boardOnly: false,
            postedAt: '2026-11-04T05:20:00.000Z',
          },
        },
        {
          number: 2,
          turn: 'T4',
          head: OWN_HEAD,
          startedBy: 're_request',
          startedAt: '2026-11-04T06:00:00.000Z',
          endedAt: '2026-11-04T06:20:00.000Z',
          outcome: 'submitted',
          report: {
            ...report,
            verdict: 'approve',
            p1: 0,
            p3: 0,
            note: null,
            reviewId: 'PRR_gone',
            url: null,
            at: '2026-11-04T06:20:00.000Z',
            boardOnly: true,
          },
        },
      ],
      ownReviews: [
        {
          state: 'approved',
          head: OWN_HEAD,
          at: '2026-11-04T06:30:00.000Z',
          url: 'https://github.com/o/own/pull/5#pullrequestreview-3',
        },
      ],
      missingRounds: [2],
    });
  });

  it('lists the allowed events of a task without who acted or why', async () => {
    const { call } = await scoped();
    const at = (time: string) => `2026-11-04T${time}:00.000Z`;
    expect(INTEGRATION_HISTORY_KINDS).not.toContain('block_opened');
    expect(valueOf(await call('task.history', { task: DEV_KEY }))).toEqual({
      task: { key: DEV_KEY, project: 'a', column: 'dev' },
      events: [
        { at: at('04:51'), kind: 'task_moved', summary: 'Moved dev → review: gate_passed' },
        {
          at: at('05:00'),
          kind: 'turn_opened',
          summary: 'Turn T1 opened in review for orchestrator:review',
        },
        { at: at('05:05'), kind: 'turn_taken', summary: 'Turn T1 taken' },
        { at: at('05:30'), kind: 'turn_closed', summary: 'Turn T1 closed: returned' },
        { at: at('05:30'), kind: 'task_moved', summary: 'Moved review → dev' },
        { at: at('05:30'), kind: 'turn_opened', summary: 'Turn T2 opened in dev for worker' },
        { at: at('05:35'), kind: 'turn_taken', summary: 'Turn T2 taken' },
        { at: at('07:00'), kind: 'head_moved', summary: 'New head aaaaaaa on o/shared#7' },
      ],
    });
    expect(valueOf(await call('task.history', { task: REVIEWS_KEY }))).toEqual({
      task: { key: REVIEWS_KEY, project: 'a', column: 'agent-review' },
      events: [
        {
          at: at('05:10'),
          kind: 'turn_opened',
          summary: 'Turn T3 opened in agent-review for orchestrator:agent-review (request)',
        },
        {
          at: at('05:21'),
          kind: 'review_reported',
          summary: `Review report T3 on ccccccc: request_changes, P1 1, P2 0, P3 2, accepted — ${NOTE}`,
        },
      ],
    });
  });
});
