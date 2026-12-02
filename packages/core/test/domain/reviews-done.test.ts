import { type PrFacts } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import {
  reviewsPlacement,
  roundSettled,
  type ReviewsFacts,
  type ReviewsOptions,
  type ReviewsPlacement,
} from '../../src/domain/reviews-rules.ts';
import {
  A,
  AGENT,
  B,
  T1,
  T2,
  T3,
  T4,
  facts,
  me,
  pending,
  placed,
  removed,
  requested,
  review,
  team,
} from './reviews-rules-fixtures.ts';

// Done is not final in the reviews flow: a task in Done (`inDone`) is placed anew by the round
// rules, and after a round the next one waits for the facts to answer it (`roundSettled`). Login
// `me`; heads A and B; T1 < T2 < T3 < T4.

const IN_DONE: ReviewsOptions = { ...AGENT, inDone: true };
const onlyComment = facts({
  requestEvents: [requested(T1)],
  ownReviews: [review('commented', A, T2)],
});

describe('reviewsPlacement of a task in Done', () => {
  it.each<[string, ReviewsFacts, ReviewsOptions, ReviewsPlacement]>([
    [
      'our changes requested: Author',
      facts({ requestEvents: [requested(T1)], ownReviews: [review('changes_requested', A, T2)] }),
      IN_DONE,
      placed('author', 'verdict'),
    ],
    [
      'our approval on the head: Approved',
      facts({ requestEvents: [requested(T1)], ownReviews: [review('approved', A, T2)] }),
      IN_DONE,
      placed('approved', 'verdict'),
    ],
    [
      'a pending re-request: Review, a round due',
      facts({
        reviewRequests: pending(),
        requestEvents: [requested(T1), requested(T3)],
        ownReviews: [review('changes_requested', A, T2)],
      }),
      IN_DONE,
      placed('agent-review', 'review_due', { roundDue: true }),
    ],
    [
      'only a comment of ours: Review, no verdict',
      onlyComment,
      IN_DONE,
      placed('agent-review', 'no_verdict'),
    ],
    [
      'only a comment of ours on a task the operator reviews: Yours, no verdict',
      onlyComment,
      { ...IN_DONE, owner: 'operator' },
      placed('yours', 'no_verdict'),
    ],
    ['control: outside Done only a comment of ours holds', onlyComment, AGENT, placed(null, null)],
    [
      'a dismissed verdict with no round on a new head: Review, no verdict',
      facts({
        headSha: B,
        requestEvents: [requested(T1)],
        ownReviews: [review('dismissed', A, T2)],
      }),
      { ...IN_DONE, roundOnNewHeadAfterApprove: false },
      placed('agent-review', 'no_verdict', { headMoved: true }),
    ],
    [
      'our approval dismissed on the head: Author, not no verdict',
      facts({ requestEvents: [requested(T1)], ownReviews: [review('dismissed', A, T2)] }),
      IN_DONE,
      placed('author', 'approval_dismissed'),
    ],
    [
      'the request withdrawn: stays in Done',
      facts({ requestEvents: [requested(T1), removed(T2)] }),
      IN_DONE,
      placed('done', 'request_withdrawn'),
    ],
    [
      'the request withdrawn after only a comment of ours: stays in Done',
      facts({
        requestEvents: [requested(T1), removed(T3)],
        ownReviews: [review('commented', A, T2)],
      }),
      IN_DONE,
      placed('done', 'request_withdrawn'),
    ],
    [
      'the request withdrawn after our approval: Approved',
      facts({
        requestEvents: [requested(T1), removed(T3)],
        ownReviews: [review('approved', A, T2)],
      }),
      IN_DONE,
      placed('approved', 'verdict'),
    ],
    [
      'merged after a review of ours: stays in Done',
      facts({
        state: 'merged',
        requestEvents: [requested(T1)],
        ownReviews: [review('approved', A, T2)],
      }),
      IN_DONE,
      placed('done', 'merged'),
    ],
  ])('%s', (_name, input, options, expected) => {
    expect(reviewsPlacement(input, options)).toEqual(expected);
  });
});

describe('reviewsPlacement after a skip of the head A at T2', () => {
  const skipped = { commitSha: A, at: T2 };
  const after = (patch: Partial<PrFacts>): ReviewsFacts => ({
    ...facts({ requestEvents: [requested(T1)], ...patch }),
    skipped,
  });
  const due = (rest = {}) => placed('agent-review', 'review_due', { roundDue: true, ...rest });
  const DONE = placed('done', 'skipped');
  const approval = [review('approved', A, T1)];
  const commentOn = (sha: string, at = T3) => [review('commented', sha, at)];
  it.each<[string, ReviewsFacts, ReviewsPlacement]>([
    ['the request still pending: Done', after({ reviewRequests: pending() }), DONE],
    ['no request pending: Done', after({}), DONE],
    ['a comment before the skip: Done', after({ ownReviews: commentOn(A, T1) }), DONE],
    ['a comment after the skip on the same head: Done', after({ ownReviews: commentOn(A) }), DONE],
    ['an approval before the skip: Done', after({ ownReviews: [review('approved', A, T1)] }), DONE],
    ['a new head: due', after({ headSha: B, reviewRequests: pending() }), due()],
    ['a new head after a comment: due', after({ headSha: B, ownReviews: commentOn(A) }), due()],
    [
      'only a comment of ours on the new head: no further round',
      after({ headSha: B, ownReviews: commentOn(B) }),
      placed('agent-review', 'no_verdict'),
    ],
    [
      'the head after a comment-only one: due again',
      after({ headSha: 'd'.repeat(40), ownReviews: commentOn(B) }),
      due(),
    ],
    [
      'a later request: due',
      after({ reviewRequests: pending(), requestEvents: [requested(T1), requested(T3)] }),
      due(),
    ],
    [
      'a comment answered the later request: the skip no longer stands',
      after({
        reviewRequests: pending(),
        requestEvents: [requested(T1), requested(T3)],
        ownReviews: commentOn(A, T4),
      }),
      placed('agent-review', 'no_verdict'),
    ],
    [
      'a later team request, withdrawn: the skip stands',
      after({
        reviewRequests: pending(),
        requestEvents: [requested(T1, me), requested(T3, team), removed(T4, team)],
      }),
      DONE,
    ],
    [
      'a later verdict of ours: Author',
      after({ ownReviews: [review('changes_requested', A, T3)] }),
      placed('author', 'verdict'),
    ],
    [
      'the request withdrawn: request_withdrawn',
      after({ requestEvents: [requested(T1), removed(T3)] }),
      placed('done', 'request_withdrawn'),
    ],
    ['merged: merged', after({ state: 'merged' }), placed('done', 'merged')],
    [
      'merged on a head nobody looked at: merged_before_review',
      after({ state: 'merged', headSha: B }),
      placed('done', 'merged_before_review'),
    ],
  ])('%s', (_name, input, expected) => {
    expect(reviewsPlacement(input, IN_DONE)).toEqual(expected);
  });

  it('holds outside Done once a comment answered the later request', () => {
    const answered = after({
      requestEvents: [requested(T1), requested(T3)],
      ownReviews: commentOn(A, T4),
    });
    expect(reviewsPlacement(answered, AGENT)).toEqual(placed(null, null));
  });

  const withdrawn = { requestEvents: [requested(T1), removed(T3)] };
  it.each<[string, ReviewsFacts, string, ReviewsPlacement]>([
    ['skip', after({ reviewRequests: pending() }), T3, placed('yours', 'review_due')],
    ['skip, nothing pending', after({}), T3, placed('yours', 'no_verdict')],
    ['skip, approved', after({ ownReviews: approval }), T3, placed('approved', 'verdict')],
    ['skip, merged', after({ state: 'merged' }), T3, placed('done', 'merged')],
    ['withdrawal before', facts(withdrawn), T4, placed('yours', 'no_verdict')],
    ['withdrawal at the same time', facts(withdrawn), T3, placed('yours', 'no_verdict')],
    ['withdrawal after', facts(withdrawn), T2, placed('done', 'request_withdrawn')],
    ['withdrawal and skip', after(withdrawn), T4, placed('yours', 'no_verdict')],
  ])(
    'does not bind the operator by an exit before the take-over: %s',
    (_name, read, takenOverAt, expected) => {
      const options = { ...IN_DONE, owner: 'operator' } as const;
      expect(reviewsPlacement({ ...read, takenOverAt }, options)).toEqual(expected);
    },
  );

  it('settles the round whose turn opened at or before the skip', () => {
    expect(roundSettled(after({}), { openedAt: T2, closedAt: T3 })).toBe(true);
    expect(roundSettled(after({}), { openedAt: T3, closedAt: T4 })).toBe(false);
  });
});

describe('roundSettled', () => {
  // A round whose turn opened at T2 and closed at T3.
  const round = { openedAt: T2, closedAt: T3 };
  it.each<[string, Partial<PrFacts>, boolean]>([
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
  ])('%s', (_name, patch, settled) => {
    expect(roundSettled(facts(patch), round)).toBe(settled);
  });
});
