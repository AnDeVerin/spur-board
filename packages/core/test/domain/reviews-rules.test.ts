import { type PrFacts } from '@spur-board/contracts';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  isOurs,
  reviewsConditionText,
  reviewsFacts,
  reviewsPlacement,
  roundSettled,
  type Ours,
  type ReviewsFacts,
  type ReviewsOptions,
  type ReviewsPlacement,
} from '../../src/domain/reviews-rules.ts';
import {
  A,
  B,
  C,
  T1,
  T2,
  T3,
  T4,
  OURS,
  type Request,
  type Review,
  me,
  team,
  infra,
  requested,
  removed,
  review,
  pr,
  pending,
  facts,
  AGENT,
  placed,
} from './reviews-rules-fixtures.ts';

describe('isOurs', () => {
  it('matches a team by slug in teams and any other kind by login, without case', () => {
    expect(isOurs({ kind: 'team', id: 'Core' }, OURS)).toBe(true);
    expect(isOurs({ kind: 'user', id: 'ME' }, OURS)).toBe(true);
    expect(isOurs({ kind: 'bot', id: 'me' }, OURS)).toBe(true);
    expect(isOurs({ kind: 'team', id: 'me' }, OURS)).toBe(false);
    expect(isOurs({ kind: 'user', id: 'core' }, OURS)).toBe(false);
    expect(isOurs({ kind: 'user', id: 'teammate' }, OURS)).toBe(false);
  });
});

describe('reviewsFacts', () => {
  it('keeps the pending requests, request events and reviews that are ours', () => {
    const read = reviewsFacts(
      pr({
        headSha: A.toUpperCase(),
        draft: true,
        state: 'open',
        reviewRequests: [
          { kind: 'user', id: 'Me', asCodeOwner: false },
          { kind: 'team', id: 'CORE', asCodeOwner: true },
          { kind: 'team', id: 'other', asCodeOwner: false },
          { kind: 'bot', id: 'copilot-pull-request-reviewer', asCodeOwner: false },
          { reviewer: 'me', asCodeOwner: false },
        ],
        requestEvents: [
          requested(T1),
          requested(T1, { kind: 'user', id: 'teammate' }),
          removed(T2, { kind: 'team', id: 'Core' }),
        ],
        ownReviews: [review('changes_requested', A.toUpperCase(), T3)],
      }),
      OURS,
    );
    expect(read).toEqual({
      state: 'open',
      draft: true,
      headSha: A,
      requests: [
        { kind: 'user', id: 'Me' },
        { kind: 'team', id: 'CORE' },
      ],
      requestEvents: [
        { type: 'requested', reviewer: me, at: T1 },
        { type: 'removed', reviewer: { kind: 'team', id: 'Core' }, at: T2 },
      ],
      ownReviews: [{ state: 'changes_requested', commitSha: A, submittedAt: T3 }],
    });
  });

  it('reads a review request from a bot login as ours', () => {
    const bot: Ours = { login: 'review-bot', teams: [] };
    const read = reviewsFacts(
      pr({ reviewRequests: pending({ kind: 'bot', id: 'Review-Bot' }) }),
      bot,
    );
    expect(read?.requests).toEqual([{ kind: 'bot', id: 'Review-Bot' }]);
  });

  it.each([
    ['request events', { requestEvents: undefined }],
    ['own reviews', { ownReviews: undefined }],
  ])('is null without %s', (_name, patch: Partial<PrFacts>) => {
    expect(reviewsFacts(pr(patch), OURS)).toBeNull();
  });
});

describe('reviews-rules source', () => {
  it('reads no operatorGithubLogin and no dev helper', () => {
    const source = readFileSync(
      new URL('../../src/domain/reviews-rules.ts', import.meta.url),
      'utf8',
    );
    expect(source).not.toContain('operatorGithubLogin');
    const imports = [...source.matchAll(/from '([^']+)'/g)].map((match) => match[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect(new Set(imports)).toEqual(new Set(['@spur-board/contracts']));
  });
});

// One row per case of the issue, each with its variants. Login `me`, team `core`; heads A and B;
// T1 < T2 < T3 < T4. Only a `commented` review of ours holds (case 6), so a task can stay in
// Review: the owner rules of #960 refine it.
type Case = [ReviewsFacts, ReviewsOptions, ReviewsPlacement];
const approvedThenB = facts({
  headSha: B,
  requestEvents: [requested(T1)],
  ownReviews: [review('approved', A, T2)],
});
const dismissedThenB = facts({
  headSha: B,
  requestEvents: [requested(T1)],
  ownReviews: [review('dismissed', A, T2)],
});
// Changes requested on A, then an approval on B dismissed by a push to head C.
const approvalDismissedOverChanges = facts({
  headSha: C,
  requestEvents: [requested(T1)],
  ownReviews: [review('changes_requested', A, T2), review('dismissed', B, T3)],
});
// An approval on A, then a comment of ours on A; a push to B dismisses the approval.
const dismissedThenComment = facts({
  headSha: B,
  requestEvents: [requested(T1)],
  ownReviews: [review('dismissed', A, T2), review('commented', A, T3)],
});
const changesThenB = facts({
  headSha: B,
  requestEvents: [requested(T1)],
  ownReviews: [review('changes_requested', A, T2)],
});
const OFF: ReviewsOptions = { ...AGENT, roundOnNewHeadAfterApprove: false };
/** Requested at T1, dismissed on the head at T2, then our `answers`. */
const dismissedOnHead = (answers: Review[] = []) =>
  facts({ requestEvents: [requested(T1)], ownReviews: [review('dismissed', A, T2), ...answers] });
/** Dismissed on the head at T2, then requested again at T3 and answered by `answers`. */
const reAsked = (answers: Review[], reviewRequests: PrFacts['reviewRequests'] = []) =>
  facts({
    reviewRequests,
    requestEvents: [requested(T1), requested(T3)],
    ownReviews: [review('dismissed', A, T2), ...answers],
  });
/** Requested at T1 and withdrawn at T4, with our reviews in between. */
const withdrawn = (ownReviews: Review[], headSha = A, reviewer: Request['reviewer'] = me) =>
  facts({ headSha, requestEvents: [requested(T1, reviewer), removed(T4, reviewer)], ownReviews });
/** The team request to us made at T1 and removed at T2, then a request to our login at T3. */
const teamThenLogin = (ownReviews: Review[]) =>
  facts({ requestEvents: [requested(T1, team), removed(T2, team), requested(T3)], ownReviews });
const IN_DONE: ReviewsOptions = { ...AGENT, inDone: true };
const changesOnA = facts({
  requestEvents: [requested(T1)],
  ownReviews: [review('changes_requested', A, T2)],
});
const onlyComment = facts({
  requestEvents: [requested(T1)],
  ownReviews: [review('commented', A, T2)],
});
const ROWS: [string, Case[]][] = [
  [
    'first request',
    [
      [
        facts({ reviewRequests: pending(), requestEvents: [requested(T1)] }),
        AGENT,
        placed('agent-review', 'review_due', { roundDue: true }),
      ],
      [
        facts({ reviewRequests: pending(), requestEvents: [requested(T1)] }),
        { ...AGENT, owner: 'operator' },
        placed('yours', 'review_due'),
      ],
      [
        facts({
          reviewRequests: pending({ kind: 'team', id: 'Core' }),
          requestEvents: [requested(T1, { kind: 'team', id: 'Core' })],
        }),
        AGENT,
        placed('agent-review', 'review_due', { roundDue: true }),
      ],
    ],
  ],
  [
    're-request on the same head',
    [
      [
        facts({
          reviewRequests: pending(),
          requestEvents: [requested(T1), requested(T3)],
          ownReviews: [review('changes_requested', A, T2)],
        }),
        AGENT,
        placed('agent-review', 'review_due', { roundDue: true }),
      ],
    ],
  ],
  [
    'request removed and added within one poll',
    [
      [
        facts({
          reviewRequests: pending(team),
          requestEvents: [requested(T1, team), removed(T3, team), requested(T4, team)],
          ownReviews: [review('changes_requested', A, T2)],
        }),
        AGENT,
        placed('agent-review', 'review_due', { roundDue: true }),
      ],
      // Control: without the removal and the new request the review answers the request.
      [
        facts({
          reviewRequests: pending(team),
          requestEvents: [requested(T1, team)],
          ownReviews: [review('changes_requested', A, T2)],
        }),
        AGENT,
        placed('author', 'verdict'),
      ],
      // Another team of ours requested and removed after our review: the request to `core` stays
      // answered, each request is matched to the latest request event of its own reviewer.
      [
        facts({
          reviewRequests: pending(team),
          requestEvents: [requested(T1, team), requested(T3, infra), removed(T4, infra)],
          ownReviews: [review('changes_requested', A, T2)],
        }),
        AGENT,
        placed('author', 'verdict'),
      ],
      // The request to `core` made again after our review is due, whatever `infra` did.
      [
        facts({
          reviewRequests: pending(team),
          requestEvents: [requested(T1, infra), requested(T3, team), removed(T4, infra)],
          ownReviews: [review('changes_requested', A, T2)],
        }),
        AGENT,
        placed('agent-review', 'review_due', { roundDue: true }),
      ],
    ],
  ],
  [
    'approval then new head',
    [
      [
        approvedThenB,
        AGENT,
        placed('agent-review', 'review_due', { roundDue: true, headMoved: true }),
      ],
      [approvedThenB, OFF, placed('approved', 'verdict', { headMoved: true })],
      // A push dismisses our stale approval: our latest review is dismissed on another commit.
      [
        dismissedThenB,
        AGENT,
        placed('agent-review', 'review_due', { roundDue: true, headMoved: true }),
      ],
      [dismissedThenB, OFF, placed(null, null, { headMoved: true })],
      // The dismissed approval hides our older changes requested: no fall back to Author.
      [
        approvalDismissedOverChanges,
        AGENT,
        placed('agent-review', 'review_due', { roundDue: true, headMoved: true }),
      ],
      [approvalDismissedOverChanges, OFF, placed(null, null, { headMoved: true })],
      // A later comment of ours neither decides nor hides the dismissed approval.
      [
        dismissedThenComment,
        AGENT,
        placed('agent-review', 'review_due', { roundDue: true, headMoved: true }),
      ],
      [dismissedThenComment, OFF, placed(null, null, { headMoved: true })],
      // A dismissed review on the head makes no round due; it goes to Author.
      [dismissedOnHead(), AGENT, placed('author', 'approval_dismissed')],
    ],
  ],
  [
    'approval dismissed on the head',
    [
      [dismissedOnHead(), OFF, placed('author', 'approval_dismissed')],
      // A new request after the dismissal makes a round due.
      [reAsked([], pending()), AGENT, placed('agent-review', 'review_due', { roundDue: true })],
      // A dismissed review hides our older changes requested on the head as well.
      [
        facts({
          requestEvents: [requested(T1)],
          ownReviews: [review('changes_requested', A, T2), review('dismissed', A, T3)],
        }),
        AGENT,
        placed('author', 'approval_dismissed'),
      ],
      // A new verdict of ours on the head places the task without a new request.
      [dismissedOnHead([review('approved', A, T3)]), AGENT, placed('approved', 'verdict')],
      // A request after the dismissal opens a new round: only a comment holds, as before #983.
      [reAsked([review('commented', A, T4)]), AGENT, placed(null, null)],
      [reAsked([review('commented', A, T4)]), OFF, placed(null, null)],
      [reAsked([review('approved', A, T4)]), AGENT, placed('approved', 'verdict')],
      [reAsked([review('changes_requested', A, T4)]), AGENT, placed('author', 'verdict')],
    ],
  ],
  [
    'changes requested then new head',
    [
      [changesThenB, AGENT, placed('author', 'verdict', { headMoved: true })],
      [changesThenB, OFF, placed('author', 'verdict', { headMoved: true })],
    ],
  ],
  [
    'draft without a round',
    [
      [
        facts({ draft: true, reviewRequests: pending(), requestEvents: [requested(T1)] }),
        AGENT,
        placed('agent-review', 'review_due', { draftHeld: true }),
      ],
    ],
  ],
  [
    'draft after a round',
    [
      [
        facts({
          draft: true,
          requestEvents: [requested(T1)],
          ownReviews: [review('changes_requested', A, T2)],
        }),
        AGENT,
        placed('author', 'verdict'),
      ],
      // A running round finishes: a draft does not interrupt it.
      [
        facts({ draft: true, reviewRequests: pending(), requestEvents: [requested(T1)] }),
        { ...AGENT, roundRunning: true },
        placed('agent-review', 'review_due'),
      ],
    ],
  ],
  [
    'request withdrawn',
    [
      [
        facts({ requestEvents: [requested(T1), removed(T2)] }),
        AGENT,
        placed('done', 'request_withdrawn'),
      ],
      // Judged per reviewer: `infra` withdrawn with no review since its request ends the task,
      // though our review answered the earlier request to `core`.
      [
        facts({
          requestEvents: [requested(T1, team), requested(T3, infra), removed(T4, infra)],
          ownReviews: [review('changes_requested', A, T2)],
        }),
        AGENT,
        placed('done', 'request_withdrawn'),
      ],
      // A request of `infra` answered by our review and removed later is not withdrawn.
      [
        facts({
          requestEvents: [requested(T1, infra), removed(T3, infra)],
          ownReviews: [review('changes_requested', A, T2)],
        }),
        AGENT,
        placed('author', 'verdict'),
      ],
      // A request after our approval and a new head, withdrawn before our review, ends the task
      // even with a round due on the new head.
      [
        facts({
          headSha: B,
          requestEvents: [requested(T1), requested(T3), removed(T4)],
          ownReviews: [review('approved', A, T2)],
        }),
        AGENT,
        placed('done', 'request_withdrawn', { headMoved: true }),
      ],
      // After our review the verdict stands.
      [
        facts({
          requestEvents: [requested(T1), removed(T3)],
          ownReviews: [review('changes_requested', A, T2)],
        }),
        AGENT,
        placed('author', 'verdict'),
      ],
      // A comment is no verdict: the request answered only by comments and withdrawn ends it.
      [withdrawn([review('commented', A, T2)]), AGENT, placed('done', 'request_withdrawn')],
      [
        withdrawn([review('commented', A, T2), review('commented', A, T3)]),
        AGENT,
        placed('done', 'request_withdrawn'),
      ],
      [withdrawn([review('approved', A, T2)]), AGENT, placed('approved', 'verdict')],
      // A dismissed review was a verdict when given: the withdrawal does not end the task.
      [withdrawn([review('dismissed', A, T2)]), AGENT, placed('author', 'approval_dismissed')],
      // An approval dismissed by a push, then the request withdrawn: the new-head rule as today.
      [
        withdrawn([review('dismissed', A, T2)], B),
        AGENT,
        placed('agent-review', 'review_due', { roundDue: true, headMoved: true }),
      ],
      [withdrawn([review('dismissed', A, T2)], B), OFF, placed(null, null, { headMoved: true })],
      [
        withdrawn([review('commented', A, T2)], A, team),
        AGENT,
        placed('done', 'request_withdrawn'),
      ],
      // A removal followed by a later request to us is no withdrawal: that request opens the round.
      [teamThenLogin([review('commented', A, T4)]), AGENT, placed(null, null)],
      [teamThenLogin([review('approved', A, T4)]), AGENT, placed('approved', 'verdict')],
      [
        facts({
          reviewRequests: pending(team),
          requestEvents: [requested(T1), removed(T2), requested(T3, team)],
        }),
        AGENT,
        placed('agent-review', 'review_due', { roundDue: true }),
      ],
    ],
  ],
  [
    'pull request merged before any round',
    [
      [
        facts({ state: 'merged', reviewRequests: pending(), requestEvents: [requested(T1)] }),
        AGENT,
        placed('done', 'merged_before_review'),
      ],
    ],
  ],
  [
    'merged after a review of ours',
    [
      [
        facts({
          state: 'merged',
          requestEvents: [requested(T1)],
          ownReviews: [review('commented', A, T2)],
        }),
        AGENT,
        placed('done', 'merged'),
      ],
      // A merge ends a task in Done the same way.
      [
        facts({
          state: 'merged',
          requestEvents: [requested(T1)],
          ownReviews: [review('approved', A, T2)],
        }),
        IN_DONE,
        placed('done', 'merged'),
      ],
    ],
  ],
  [
    'reopened from Done',
    [
      [changesOnA, IN_DONE, placed('author', 'verdict')],
      [
        facts({ requestEvents: [requested(T1)], ownReviews: [review('approved', A, T2)] }),
        IN_DONE,
        placed('approved', 'verdict'),
      ],
      [
        facts({
          reviewRequests: pending(),
          requestEvents: [requested(T1), requested(T3)],
          ownReviews: [review('changes_requested', A, T2)],
        }),
        IN_DONE,
        placed('agent-review', 'review_due', { roundDue: true }),
      ],
      [onlyComment, IN_DONE, placed('agent-review', 'no_verdict')],
      // Control: outside Done only a comment of ours holds.
      [onlyComment, AGENT, placed(null, null)],
      [
        dismissedThenB,
        { ...OFF, inDone: true },
        placed('agent-review', 'no_verdict', { headMoved: true }),
      ],
      [
        facts({ requestEvents: [requested(T1), removed(T2)] }),
        IN_DONE,
        placed('done', 'request_withdrawn'),
      ],
    ],
  ],
];

describe('reviewsPlacement', () => {
  it.each(ROWS)('%s', (_name, cases) => {
    for (const [input, options, expected] of cases)
      expect(reviewsPlacement(input, options)).toEqual(expected);
  });

  it('reads a pending request with no request event as answered by any review of ours', () => {
    const base = { reviewRequests: pending(), requestEvents: [] };
    expect(
      reviewsPlacement(facts({ ...base, ownReviews: [review('changes_requested', A, T2)] }), AGENT),
    ).toEqual(placed('author', 'verdict'));
    expect(reviewsPlacement(facts({ ...base, ownReviews: [] }), AGENT)).toEqual(
      placed('agent-review', 'review_due', { roundDue: true }),
    );
  });

  it('holds after only a comment of ours, and ends a closed pull request', () => {
    expect(
      reviewsPlacement(
        facts({ requestEvents: [requested(T1)], ownReviews: [review('commented', A, T2)] }),
        AGENT,
      ),
    ).toEqual(placed(null, null));
    expect(reviewsPlacement(facts({ state: 'closed' }), AGENT)).toEqual(placed('done', 'closed'));
  });

  it('counts a review only when it was submitted after the request', () => {
    expect(
      reviewsPlacement(
        facts({
          reviewRequests: pending(),
          requestEvents: [requested(T2)],
          ownReviews: [review('changes_requested', A, T2)],
        }),
        AGENT,
      ),
    ).toEqual(placed('agent-review', 'review_due', { roundDue: true }));
  });
});

describe('roundSettled', () => {
  // A round whose turn opened at T2 and closed at T3.
  const round = { openedAt: T2, closedAt: T3 };
  it.each([
    ['a review of ours after the turn opened', { ownReviews: [review('commented', A, T3)] }, true],
    ['a review of ours as the turn opened', { ownReviews: [review('approved', A, T2)] }, true],
    ['a review of ours before the turn opened', { ownReviews: [review('approved', A, T1)] }, false],
    [
      'a request to us after the turn closed',
      { requestEvents: [requested(T1), requested(T4)] },
      true,
    ],
    ['a request to us as the turn closed', { requestEvents: [requested(T3)] }, false],
    ['a removal after the turn closed', { requestEvents: [requested(T1), removed(T4)] }, false],
    ['nothing new', { requestEvents: [requested(T1)] }, false],
  ] satisfies [string, Partial<PrFacts>, boolean][])('%s', (_name, patch, settled) => {
    expect(roundSettled(facts(patch), round)).toBe(settled);
  });
});

describe('reviewsConditionText', () => {
  it('names the setting of a new head after approval as it is', () => {
    const on = reviewsConditionText('new_head_after_approve', { roundOnNewHeadAfterApprove: true });
    const off = reviewsConditionText('new_head_after_approve', {
      roundOnNewHeadAfterApprove: false,
    });
    expect(on).not.toEqual(off);
    expect(off).toContain('false');
  });

  it('names the dismissed approval and the verdicts a withdrawal counts', () => {
    const settings = { roundOnNewHeadAfterApprove: true };
    const dismissed = reviewsConditionText('approval_dismissed', settings);
    expect(dismissed).toContain('dismissed');
    expect(dismissed).toContain('a new verdict of ours, a new request or');
    expect(dismissed).toContain('roundOnNewHeadAfterApprove is false, a new head');
    expect(reviewsConditionText('request_withdrawn', settings)).toContain(
      'no approval or changes requested of ours',
    );
  });
});
