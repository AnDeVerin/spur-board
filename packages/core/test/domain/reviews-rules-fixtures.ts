import { type PrFacts } from '@spur-board/contracts';
import {
  reviewsFacts,
  type Ours,
  type ReviewsFacts,
  type ReviewsOptions,
  type ReviewsPlacement,
} from '../../src/domain/reviews-rules.ts';

// Shared facts of the reviews round rule tests.

export const A = 'a'.repeat(40);
export const B = 'b'.repeat(40);
export const C = 'c'.repeat(40);
export const T1 = '2026-11-04T08:00:00.000Z';
export const T2 = '2026-11-04T09:00:00.000Z';
export const T3 = '2026-11-04T10:00:00.000Z';
export const T4 = '2026-11-04T11:00:00.000Z';
export const OURS: Ours = { login: 'me', teams: ['core', 'infra'] };

export type Request = NonNullable<PrFacts['requestEvents']>[number];
export type Review = NonNullable<PrFacts['ownReviews']>[number];

export const me = { kind: 'user', id: 'me' } as const;
export const team = { kind: 'team', id: 'core' } as const;
export const infra = { kind: 'team', id: 'infra' } as const;
export const requested = (at: string, reviewer: Request['reviewer'] = me): Request => ({
  type: 'requested',
  reviewer,
  at,
});
export const removed = (at: string, reviewer: Request['reviewer'] = me): Request => ({
  type: 'removed',
  reviewer,
  at,
});
export const review = (state: Review['state'], commitSha: string, submittedAt: string): Review => ({
  id: `review-${submittedAt}`,
  state,
  commitSha,
  submittedAt,
});

export function pr(patch: Partial<PrFacts> = {}): PrFacts {
  return {
    repo: 'o/r',
    number: 12,
    url: 'https://github.com/o/r/pull/12',
    title: 'A teammate change',
    author: 'teammate',
    headSha: A,
    headBranch: 'teammate-change',
    state: 'open',
    draft: false,
    mergeable: 'mergeable',
    mergeState: 'clean',
    requiredChecks: [],
    checks: [],
    reviews: [],
    reviewThreads: [],
    reviewRequests: [],
    requestEvents: [],
    ownReviews: [],
    ticketKeys: [],
    updatedAt: T1,
    feedback: [],
    feedbackComplete: true,
    foundBy: 'review',
    ...patch,
  };
}

export const pending = (reviewer: { kind: 'user' | 'team' | 'bot'; id: string } = me) => [
  { ...reviewer, asCodeOwner: false },
];

export function facts(patch: Partial<PrFacts>): ReviewsFacts {
  const read = reviewsFacts(pr(patch), OURS);
  if (read === null) throw new Error('expected round facts');
  return read;
}

export const AGENT: ReviewsOptions = {
  roundOnNewHeadAfterApprove: true,
  owner: 'agent',
  roundRunning: false,
};
export const placed = (
  column: ReviewsPlacement['column'],
  reason: ReviewsPlacement['reason'],
  rest: Partial<Pick<ReviewsPlacement, 'roundDue' | 'headMoved' | 'draftHeld'>> = {},
): ReviewsPlacement => ({
  column,
  reason,
  roundDue: false,
  headMoved: false,
  draftHeld: false,
  ...rest,
});
