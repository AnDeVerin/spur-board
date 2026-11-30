// Review requesters and the facts of a reviews-flow source: the review request events and the
// reviews of the flow's reviewer.
import { REVIEW_STATES, assertNever, type PrFacts, type ReviewerKind } from '@spur-board/contracts';
import { z } from 'zod';

const loginReviewer = <T extends string>(type: T) =>
  z.object({ __typename: z.literal(type), login: z.string() });
const slugReviewer = <T extends string>(type: T) =>
  z.object({ __typename: z.literal(type), slug: z.string() });
// A requested team the token cannot see arrives as null, with no error.
export const reviewerWire = z
  .discriminatedUnion('__typename', [
    loginReviewer('User'),
    loginReviewer('Mannequin'),
    loginReviewer('Bot'),
    slugReviewer('Team'),
    slugReviewer('EnterpriseTeam'),
  ])
  .nullable();
type ReviewerWire = NonNullable<z.output<typeof reviewerWire>>;

// A Mannequin is GitHub's placeholder for an imported user.
export function reviewer(wire: ReviewerWire): { kind: ReviewerKind; id: string } {
  switch (wire.__typename) {
    case 'User':
    case 'Mannequin':
      return { kind: 'user', id: wire.login };
    case 'Bot':
      return { kind: 'bot', id: wire.login };
    case 'Team':
    case 'EnterpriseTeam':
      return { kind: 'team', id: wire.slug };
    default:
      return assertNever(wire);
  }
}

const eventWire = <T extends string>(type: T) =>
  z.object({
    __typename: z.literal(type),
    // Same check as the fact's `at`, so a bad time fails this PR's read.
    createdAt: z.iso.datetime(),
    requestedReviewer: reviewerWire,
  });
// The review request events, oldest first. A null node or a null reviewer (one the token may not
// see) is dropped, never a failure: a removed request stays in the timeline for good.
export const timelineWire = z.object({
  nodes: z.array(
    z
      .discriminatedUnion('__typename', [
        eventWire('ReviewRequestedEvent'),
        eventWire('ReviewRequestRemovedEvent'),
      ])
      .nullable(),
  ),
});
type TimelineNode = z.output<typeof timelineWire>['nodes'][number];

export function requestEventsOf(
  nodes: readonly TimelineNode[],
): NonNullable<PrFacts['requestEvents']> {
  return nodes.flatMap((node) =>
    node === null || node.requestedReviewer === null
      ? []
      : [
          {
            type: node.__typename === 'ReviewRequestedEvent' ? 'requested' : 'removed',
            reviewer: reviewer(node.requestedReviewer),
            at: node.createdAt,
          },
        ],
  );
}

/** The review fields `ownReviewsOf` reads, as `reviewWire` in prBatch.ts parses them. */
interface OwnReviewWire {
  id: string;
  author: { login: string } | null;
  state: string;
  commit: { oid: string } | null;
  submittedAt?: string | null | undefined;
  url?: string | undefined;
}
/**
 * Every submitted review by `login`, in any letter case, oldest first. A pending review, an
 * unknown state and a review without a commit are left out; a review without a URL keeps none.
 */
export function ownReviewsOf(
  reviews: readonly OwnReviewWire[],
  login: string,
): NonNullable<PrFacts['ownReviews']> {
  const own = login.toLowerCase();
  return reviews
    .flatMap((node) => {
      const state = REVIEW_STATES.find((known) => known === node.state.toLowerCase());
      if (node.submittedAt == null || node.commit === null || state === undefined) return [];
      if (node.author?.login.toLowerCase() !== own) return [];
      return [
        {
          id: node.id,
          state,
          commitSha: node.commit.oid,
          submittedAt: node.submittedAt,
          ...(node.url === undefined ? {} : { url: node.url }),
        },
      ];
    })
    .sort(
      (a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt) || (a.id < b.id ? -1 : 1),
    );
}
