// The review requests of a fake GitHub pull request: the request verbs and their timeline events.
import type { RouteResult } from '../control.ts';
import type { Pr, Verb } from './github-pr-control.ts';
import { pageBack } from './github-pr-paging.ts';
import type { Args, WireObject } from './graphql.ts';

type Reviewer = NonNullable<Pr['reviewRequests'][number]['requestedReviewer']>;
type RequestVerb = Extract<Verb, { verb: 'request-review' | 'remove-review-request' }>;

/** `org/slug` names a team, anything else a user's login. */
function reviewerOf(text: string): Reviewer {
  const slash = text.indexOf('/');
  return slash === -1
    ? { __typename: 'User', login: text }
    : { __typename: 'Team', slug: text.slice(slash + 1) };
}

/** The same login, or the same team slug; a null reviewer matches nothing. */
function sameReviewer(pending: Reviewer | null, reviewer: Reviewer): boolean {
  if (pending === null) return false;
  if ('login' in pending) return 'login' in reviewer && pending.login === reviewer.login;
  return 'slug' in reviewer && pending.slug === reviewer.slug;
}

/** Without seeded events, each pending request was made when the PR was last updated. */
export function createdRequestEvents(pr: Pr): Pr['requestEvents'] {
  return pr.reviewRequests.map(({ requestedReviewer }) => ({
    __typename: 'ReviewRequestedEvent',
    requestedReviewer: requestedReviewer === null ? null : { ...requestedReviewer },
    createdAt: pr.updatedAt,
  }));
}

/** 409 to requesting a pending reviewer again, 404 to removing one not pending; else nothing. */
export function requestRefusal(pr: Pr, command: Verb, name: string): RouteResult | undefined {
  if (command.verb !== 'request-review' && command.verb !== 'remove-review-request')
    return undefined;
  const reviewer = reviewerOf(command.reviewer);
  const pending = pr.reviewRequests.some(({ requestedReviewer }) =>
    sameReviewer(requestedReviewer, reviewer),
  );
  if (command.verb === 'request-review' && pending)
    return { status: 409, body: { error: `${command.reviewer} is already requested on ${name}.` } };
  if (command.verb === 'remove-review-request' && !pending)
    return { status: 404, body: { error: `${command.reviewer} is not requested on ${name}.` } };
  return undefined;
}

/** Adds or drops the pending request, with its event at `at`; `requestRefusal` has passed. */
export function applyRequest(pr: Pr, command: RequestVerb, at: string): void {
  const reviewer = reviewerOf(command.reviewer);
  const matches = ({ requestedReviewer }: Pr['reviewRequests'][number]) =>
    sameReviewer(requestedReviewer, reviewer);
  if (command.verb === 'request-review') {
    pr.reviewRequests = [...pr.reviewRequests, { requestedReviewer: reviewer, asCodeOwner: false }];
    pr.requestEvents = [
      ...pr.requestEvents,
      { __typename: 'ReviewRequestedEvent', requestedReviewer: reviewer, createdAt: at },
    ];
    return;
  }
  // The removed event names the pending entry, with its own type.
  const removed = pr.reviewRequests.find(matches);
  pr.reviewRequests = pr.reviewRequests.filter((entry) => !matches(entry));
  pr.requestEvents = [
    ...pr.requestEvents,
    {
      __typename: 'ReviewRequestRemovedEvent',
      requestedReviewer: removed?.requestedReviewer ?? reviewer,
      createdAt: at,
    },
  ];
}

/** `timelineItems`, newest last; only the two request event types are stored, and the shape
 * check pins `itemTypes`. */
export function timelineView(pr: Pr, args: Args): WireObject {
  const n = String(pr.number);
  const events = pr.requestEvents.map((event, i) => ({
    id: `${event.__typename === 'ReviewRequestedEvent' ? 'RRE' : 'RRRE'}_${n}_${String(i)}`,
    ...event,
  }));
  return pageBack('timelineItems', events, args);
}
