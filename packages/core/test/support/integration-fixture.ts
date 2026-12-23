import { COLUMNS, configSchema, prSourceId, type PrFacts } from '@spur-board/contracts';
import { SLACK_ON } from './config.ts';

// A board of two projects, `a` and `b`, that share a repository and a Spur project. An integration
// token is scoped to `a`. `a` holds a dev task on a pull request of the shared repository and a
// reviews task on one of its own; every private text and every fact of `b` is a constant here, so a
// test can look for it in an answer.

export const PORT = 4312;
export const HOST = `127.0.0.1:${String(PORT)}`;
export const NOW = '2026-11-04T08:00:00.000Z';
export const DEV_KEY = 'o/a-tracker#1';
export const REVIEWS_KEY = 'o/own#5';
export const FOREIGN_KEY = 'o/b-tracker#1';
export const HEAD = 'a'.repeat(40);
export const OLD_HEAD = 'b'.repeat(40);
export const OWN_HEAD = 'c'.repeat(40);
/** Kept in answers: the issue lists review rounds with their reports. */
export const NOTE = 'two findings in the retry path';

export const HOLD_BLOCK = 9001;
export const RETURN_BLOCK = 9002;

/** Every text of `a` an answer must not hold: ids of sessions and blocks, and given reasons. */
export const PRIVATE = {
  taker: 'sess-taker',
  reviewer: 'sess-reviewer',
  unlinkedSession: 'sess-unlinked',
  holdBlock: `B${String(HOLD_BLOCK)}`,
  returnBlock: `B${String(RETURN_BLOCK)}`,
  hold: 'reason-of-the-hold',
  wait: 'reason-of-the-wait',
  returned: 'reason-of-the-return',
  opened: 'reason-of-the-open-turn',
  closed: 'reason-of-the-closed-turn',
  manual: 'reason-of-the-manual-move',
  submission: 'reason-of-the-submission',
  ticketUrl: 'https://github.com/o/a-tracker/issues/1',
} as const;

/** What names project `b`: its task key, its pull requests and the unlinked one. */
export const FOREIGN = {
  key: FOREIGN_KEY,
  pr: 80_808,
  unlinkedPr: 90_909,
  title: 'title of project b',
} as const;

export const integrationConfig = configSchema.parse({
  projects: [
    {
      id: 'a',
      tracker: { type: 'github-issues', repo: 'o/a-tracker', milestone: 'M1' },
      repos: ['o/shared', 'o/own'],
      operatorGithubLogin: 'operator-login',
      dispatcher: { mode: 'on' },
      // The default columns, with a GitHub Project mirror: a source integrations never see.
      columns: COLUMNS.map(({ id, defaultEnabled: enabled }) => ({
        id,
        enabled,
        ...(id === 'ready-for-dev'
          ? { source: { type: 'tracker', project: 'o/12', field: 'Status', value: 'Ready' } }
          : {}),
      })),
      spurProjects: [
        { name: 'pool', role: 'worker' },
        { name: 'qa', role: 'orchestrator' },
      ],
      flows: { reviews: { mode: 'on', orchestrator: 'qa', reviewerLogin: 'our-reviewer' } },
    },
    {
      id: 'b',
      tracker: { type: 'github-issues', repo: 'o/b-tracker', milestone: 'M1' },
      repos: ['o/shared'],
      operatorGithubLogin: 'operator-login',
      spurProjects: [{ name: 'pool', role: 'worker' }],
    },
  ],
  operator: { slack: 'operator' },
  slack: SLACK_ON,
  digest: { tz: 'UTC' },
  // Tests here send hundreds of calls from one token and one address at a frozen time; the rate
  // limits have their own tests in integration-limits.test.ts.
  integrations: {
    limits: { integrationRequestsPerMinute: 100_000, sourceRequestsPerMinute: 100_000 },
  },
});

export const SHARED_SOURCE = prSourceId('a', 'o/shared');
export const FOREIGN_SOURCE = prSourceId('b', 'o/shared');
export const OWN_SOURCE = prSourceId('a', 'o/own');
export const OWN_TRACKER = 'github-issues:a:o/a-tracker';
export const OWN_MIRROR = 'github-project:a:o/12';

export function prFacts(patch: Partial<PrFacts>): PrFacts {
  const repo = patch.repo ?? 'o/shared';
  const number = patch.number ?? 7;
  return {
    repo,
    number,
    url: `https://github.com/${repo}/pull/${String(number)}`,
    title: 'Retry the upload',
    author: 'author-login',
    headSha: HEAD,
    headBranch: 'retry-upload',
    state: 'open',
    draft: false,
    mergeable: 'mergeable',
    mergeState: 'clean',
    requiredChecks: [],
    checks: [{ name: 'unit', state: 'success', completedAt: '2026-11-04T07:10:00.000Z' }],
    reviews: [],
    reviewThreads: [],
    reviewRequests: [],
    feedback: [],
    feedbackComplete: true,
    ticketKeys: [],
    updatedAt: '2026-11-04T07:20:00.000Z',
    ...patch,
  };
}

/** The dev task's pull request, as project `b` polled it last. */
export const SHARED_PR = prFacts({
  reviews: [
    {
      reviewer: 'approver-login',
      state: 'approved',
      commitSha: HEAD,
      submittedAt: '2026-11-04T07:15:00.000Z',
    },
  ],
  ticketKeys: [FOREIGN.key],
  foundBy: 'author',
  requestEvents: [],
  ownReviews: [],
});

/** The reviews task's pull request: an operator's review, and no review `PRR_gone`. */
export const OWN_PR = prFacts({
  repo: 'o/own',
  number: 5,
  title: 'Add a cache',
  headBranch: 'add-cache',
  headSha: OWN_HEAD,
  foundBy: 'review',
  requestEvents: [
    {
      type: 'requested',
      reviewer: { kind: 'user', id: 'our-reviewer' },
      at: '2026-11-04T05:00:00.000Z',
    },
  ],
  ownReviews: [
    {
      id: 'PRR_round',
      state: 'changes_requested',
      commitSha: OWN_HEAD,
      submittedAt: '2026-11-04T05:20:00.000Z',
      url: 'https://github.com/o/own/pull/5#pullrequestreview-1',
    },
    {
      id: 'PRR_operator',
      state: 'approved',
      commitSha: OWN_HEAD,
      submittedAt: '2026-11-04T06:30:00.000Z',
      url: 'https://github.com/o/own/pull/5#pullrequestreview-3',
    },
  ],
});
