import { type PrFacts, type RoundStarter } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import {
  namesReview,
  reviewOrigin,
  reviewsFacts,
  reviewsPlacement,
  roundStarter,
  type NamedReport,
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
  removed,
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
      [named('commented', T1, B), review('approved', B, T2)],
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

  // GitHub carries a review to a new head on a base merge: one it shows on the head keeps that
  // commit, one on any other commit takes the reported one.
  it.each<[string, Partial<PrFacts>, RoundReport, ReviewsFacts['ownReviews']]>([
    [
      'a review GitHub shows on the head keeps the head',
      { headSha: B, ownReviews: [named('commented', T2, B)] },
      report(),
      [{ ...asReported, commitSha: B }],
    ],
    [
      'a review on neither the head nor the reported commit takes the reported one',
      { headSha: C, ownReviews: [named('commented', T2, B)] },
      report(),
      [asReported],
    ],
    [
      'a skip that names a review on the head keeps the reported commit as the skip',
      { headSha: B, ownReviews: [named('commented', T2, B)] },
      report({ verdict: 'skipped' }),
      [{ ...asReported, state: 'commented', commitSha: B }],
    ],
  ])('%s', (_name, patch, accepted, expected) => {
    const facts = read(patch, accepted);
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

  // A report on A; the head is B, by a base merge that carried the review or a push that left it.
  it.each<[string, Review, RoundReport, ReviewsPlacement]>([
    [
      'a carried approval',
      named('commented', T2, B),
      report({ verdict: 'approve' }),
      placed('approved', 'verdict'),
    ],
    [
      'an approval left on the reported commit',
      named('commented', T2, A),
      report({ verdict: 'approve' }),
      placed('agent-review', 'review_due', { roundDue: true, headMoved: true }),
    ],
    ['carried changes requested', named('commented', T2, B), report(), placed('author', 'verdict')],
    [
      'changes requested left on the reported commit',
      named('commented', T2, A),
      report(),
      placed('author', 'verdict', { headMoved: true }),
    ],
    [
      'a carried dismissed approval',
      named('dismissed', T2, B),
      report({ verdict: 'approve' }),
      placed('author', 'approval_dismissed'),
    ],
  ])('places a new head by %s', (_name, own, accepted, expected) => {
    const facts = read({ headSha: B, ownReviews: [own], reviewRequests: pending() }, accepted);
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

describe('reviewOrigin', () => {
  const late: NamedReport = { reviewId: '2001', late: true };
  const accepted: NamedReport = { reviewId: 'PRR_1', late: false };
  const other: NamedReport = { reviewId: 'PRR_2', late: false };
  const skip: NamedReport = { reviewId: null, late: false };
  it.each<[string, NamedReport[], string | null, ReturnType<typeof reviewOrigin>]>([
    ['named by an accepted report', [other, accepted], null, 'agent'],
    ['named by a late report', [late], null, 'agent'],
    ['named by a late report of a running round', [late], T1, 'agent'],
    ['unnamed with no round running', [other, skip], null, 'operator'],
    ['unnamed after the first take of the running round', [other, skip], T1, 'awaited'],
    ['unnamed at the moment of the first take', [], T2, 'awaited'],
    ['unnamed before the first take', [], T3, 'operator'],
  ])('%s', (_name, reports, roundSince, expected) => {
    expect(reviewOrigin(named('approved'), reports, roundSince)).toBe(expected);
  });
});

describe('a task the operator reviews', () => {
  const late: NamedReport = { reviewId: '2001', late: true };
  const L = named('approved', T3);
  const placedWith = (
    patch: Partial<PrFacts>,
    reports: NamedReport[],
    accepted?: RoundReport,
  ): ReviewsPlacement => {
    const facts = reviewsFacts(
      pr({ requestEvents: [requested(T1)], ...patch }),
      OURS,
      accepted,
      reports,
    );
    if (facts === null) throw new Error('expected round facts');
    return reviewsPlacement(facts, { ...AGENT, owner: 'operator' });
  };
  const yours = placed('yours', 'review_due');
  const withTeam = {
    requestEvents: [requested(T1), requested(T1, team), removed(T2, team)],
    ownReviews: [L],
  };

  it.each<[string, Partial<PrFacts>, NamedReport[], RoundReport | undefined, ReviewsPlacement]>([
    [
      'control: unreported, it counts',
      { ownReviews: [L] },
      [],
      undefined,
      placed('approved', 'verdict'),
    ],
    [
      'a late review is dropped and its request pending again',
      { ownReviews: [L] },
      [late],
      undefined,
      yours,
    ],
    [
      'a later verdict of the operator wins',
      { ownReviews: [L, review('changes_requested', A, T4)] },
      [late],
      undefined,
      placed('author', 'verdict'),
    ],
    ['a removed team request beside the answered one', withTeam, [late], undefined, yours],
    [
      'a request an earlier kept review answered stays answered',
      {
        requestEvents: [requested(T1), requested(T4, team), removed(T4, team)],
        ownReviews: [review('approved', A, T2), L],
      },
      [late],
      undefined,
      placed('done', 'request_withdrawn'),
    ],
    [
      'a kept comment answered the request too',
      { ownReviews: [review('commented', A, T2), L] },
      [late],
      undefined,
      placed(null, null),
    ],
    [
      'a withdrawn request does not come back',
      { requestEvents: [requested(T1), removed(T2)], ownReviews: [L] },
      [late],
      undefined,
      placed('done', 'request_withdrawn'),
    ],
    [
      'no event names the answered request',
      { requestEvents: [], ownReviews: [L] },
      [late],
      undefined,
      placed(null, null),
    ],
    [
      'a request after the late review is due once',
      { requestEvents: [requested(T1), requested(T4)], reviewRequests: pending(), ownReviews: [L] },
      [late],
      undefined,
      yours,
    ],
    [
      'a merge with only the late review',
      { state: 'merged', ownReviews: [L] },
      [late],
      undefined,
      placed('done', 'merged_before_review'),
    ],
    [
      'accepted by its node id and late by its number, it counts',
      { ownReviews: [L] },
      [late, { reviewId: 'PRR_1', late: false }],
      report({ verdict: 'approve' }),
      placed('approved', 'verdict'),
    ],
    [
      'it counts also when a newer accepted report names another review',
      { ownReviews: [review('commented', A, T2), L] },
      [late, { reviewId: 'PRR_1', late: false }, { reviewId: `review-${T2}`, late: false }],
      report({ reviewId: `review-${T2}`, commitSha: A }),
      placed('approved', 'verdict'),
    ],
    [
      'accepted and late, a dismissed review stays dismissed',
      { ownReviews: [named('dismissed', T3)] },
      [late, { reviewId: 'PRR_1', late: false }],
      report({ verdict: 'approve' }),
      placed('author', 'approval_dismissed'),
    ],
  ])('%s', (_name, patch, reports, accepted, expected) => {
    expect(placedWith(patch, reports, accepted)).toEqual(expected);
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
    [
      'a new head after a reported approval left on its commit',
      { headSha: B, ownReviews: [named('commented', T2, A)] },
      report({ verdict: 'approve' }),
      'new_commit',
    ],
    ['a new head after a skip', { headSha: B, reviewRequests: pending() }, skip, 'new_commit'],
  ])('%s', (_name, patch, accepted, expected) => {
    expect(roundStarter(read(patch, accepted))).toBe(expected);
  });
});
