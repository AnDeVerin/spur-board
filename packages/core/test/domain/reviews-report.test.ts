import { type PrFacts, type RoundStarter } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import {
  namesReview,
  reviewsFacts,
  reviewsPlacement,
  roundStarter,
  type ReviewsFacts,
  type ReviewsPlacement,
  type RoundReport,
} from '../../src/domain/reviews-rules.ts';
import {
  A,
  AGENT,
  B,
  C,
  OURS,
  T1,
  T2,
  T3,
  T4,
  infra,
  me,
  pending,
  placed,
  pr,
  requested,
  review,
  team,
  type Review,
} from './reviews-rules-fixtures.ts';

// The accepted round report over the facts: it stands for its own review only, and the newest
// verdict of ours by time places the task. Login `me`; heads A, B and C; T1 < T2 < T3 < T4.

const report = (patch: Partial<RoundReport> = {}): RoundReport => ({
  verdict: 'request_changes',
  reviewId: 'PRR_1',
  commitSha: A,
  at: T3,
  ...patch,
});
const read = (patch: Partial<PrFacts>, accepted?: RoundReport): ReviewsFacts => {
  const facts = reviewsFacts(pr({ requestEvents: [requested(T1)], ...patch }), OURS, accepted);
  if (facts === null) throw new Error('expected round facts');
  return facts;
};
const named = (state: Review['state'], at = T2, sha = A): Review => ({
  ...review(state, sha, at),
  id: 'PRR_1',
  url: 'https://github.com/o/r/pull/12#pullrequestreview-2001',
});

describe('reviewsFacts with a report', () => {
  const asReported = { state: 'changes_requested' as const, commitSha: A, submittedAt: T2 };
  it.each<[string, Review[], RoundReport, ReviewsFacts['ownReviews']]>([
    ['a node id match takes the reported verdict', [named('commented')], report(), [asReported]],
    [
      'a numeric id match by the URL suffix',
      [named('commented')],
      report({ reviewId: '2001' }),
      [asReported],
    ],
    [
      'the reported commit',
      [named('approved', T2, B)],
      report({ verdict: 'approve' }),
      [{ ...asReported, state: 'approved' }],
    ],
    [
      'a dismissed review stays dismissed',
      [named('dismissed')],
      report({ verdict: 'approve' }),
      [{ ...asReported, state: 'dismissed' }],
    ],
    [
      'no match adds the review at the report time, in time order',
      [review('approved', B, T2), review('commented', B, T4)],
      report(),
      [
        { state: 'approved', commitSha: B, submittedAt: T2 },
        { state: 'changes_requested', commitSha: A, submittedAt: T3 },
        { state: 'commented', commitSha: B, submittedAt: T4 },
      ],
    ],
    [
      'only its own review of several, the reported one not last',
      [named('commented', T1), review('approved', B, T2)],
      report({ commitSha: C }),
      [
        { state: 'changes_requested', commitSha: C, submittedAt: T1 },
        { state: 'approved', commitSha: B, submittedAt: T2 },
      ],
    ],
    [
      'a skip changes no review, with a review id too',
      [named('commented')],
      report({ verdict: 'skipped' }),
      [{ ...asReported, state: 'commented' }],
    ],
  ])('%s', (_name, ownReviews, accepted, expected) => {
    const facts = read({ ownReviews }, accepted);
    expect(facts.ownReviews).toEqual(expected);
    expect(facts.skipped).toEqual(
      accepted.verdict === 'skipped' ? { commitSha: A, at: T3 } : undefined,
    );
  });

  it('reads no skip without a report', () => {
    expect(read({})).not.toHaveProperty('skipped');
  });

  it.each<[string, Review[], RoundReport, ReviewsPlacement]>([
    ['the reported verdict alone', [], report(), placed('author', 'verdict')],
    [
      'a newer verdict of ours wins',
      [named('commented'), review('approved', A, T4)],
      report(),
      placed('approved', 'verdict'),
    ],
    [
      'an older verdict of ours does not',
      [review('approved', A, T1), named('commented')],
      report(),
      placed('author', 'verdict'),
    ],
    [
      'a newer comment changes nothing',
      [named('commented'), review('commented', A, T4)],
      report({ verdict: 'approve' }),
      placed('approved', 'verdict'),
    ],
    [
      'a dismissal of the reported approval on the head',
      [named('dismissed')],
      report({ verdict: 'approve' }),
      placed('author', 'approval_dismissed'),
    ],
  ])('places by %s', (_name, ownReviews, accepted, expected) => {
    // The request stays pending until GitHub shows the review; a later review answers it.
    const facts = read({ ownReviews, reviewRequests: pending() }, accepted);
    expect(reviewsPlacement(facts, AGENT)).toEqual(expected);
  });

  it('starts a round for a request made after the reported review', () => {
    const facts = read(
      { reviewRequests: pending(), requestEvents: [requested(T1), requested(T4)] },
      report(),
    );
    expect(reviewsPlacement(facts, AGENT)).toEqual(
      placed('agent-review', 'review_due', { roundDue: true }),
    );
  });
});

describe('namesReview', () => {
  it('matches a number only as the whole suffix of the URL', () => {
    expect(namesReview('2001', named('approved'))).toBe(true);
    expect(namesReview('001', named('approved'))).toBe(false);
    expect(namesReview('2001', review('approved', A, T1))).toBe(false);
    expect(namesReview('prr_1', named('approved'))).toBe(false);
  });
});

describe('roundStarter', () => {
  const skip = report({ verdict: 'skipped', reviewId: null });
  it.each<[string, Partial<PrFacts>, RoundReport | undefined, RoundStarter]>([
    ['a first request', { reviewRequests: pending() }, undefined, 'request'],
    [
      'a request without its event',
      { reviewRequests: pending(), requestEvents: [] },
      undefined,
      'request',
    ],
    [
      'the same reviewer requested twice',
      { reviewRequests: pending(), requestEvents: [requested(T1), requested(T2)] },
      undefined,
      're_request',
    ],
    [
      'a first request of a second reviewer, each asked once',
      {
        reviewRequests: [...pending(team), ...pending(infra)],
        requestEvents: [requested(T1, team), requested(T2, infra)],
      },
      undefined,
      'request',
    ],
    [
      'a request of another reviewer after a review of ours',
      {
        reviewRequests: pending(team),
        requestEvents: [requested(T1, me), requested(T3, team)],
        ownReviews: [review('approved', A, T2)],
      },
      undefined,
      're_request',
    ],
    [
      'a request after a skip',
      { reviewRequests: pending(), requestEvents: [requested(T4)] },
      skip,
      're_request',
    ],
    [
      'a new head after our approval',
      { headSha: B, ownReviews: [review('approved', A, T2)] },
      undefined,
      'new_commit',
    ],
    ['a new head after a skip', { headSha: B, reviewRequests: pending() }, skip, 'new_commit'],
  ])('%s', (_name, patch, accepted, expected) => {
    expect(roundStarter(read(patch, accepted))).toBe(expected);
  });
});
