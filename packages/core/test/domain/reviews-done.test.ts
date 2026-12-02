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
  pending,
  placed,
  removed,
  requested,
  review,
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
