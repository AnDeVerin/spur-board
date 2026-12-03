// The task view of a review request and the four stalled reviews of the inbox on fixture data: the
// states the `reviews-board` scenario does not hold.
import { boardOf, request, type Request } from './reviews-board.ts';

// The clock shift before the second group outlasts `waitAfterMs` and `cancelAfterMs`, so each of
// these has its stalled-review item.
const STALLED: readonly Request[] = [
  request('stalled-wait', 'agent-review', 'Cache invalidation for the product list', []),
  request('stalled-unreported', 'agent-review', 'Dark theme for the settings page', [
    'take',
    'unreported',
  ]),
  request('stalled-missing', 'approved', 'Typed errors in the billing client', [
    'take',
    { unposted: [0, 0, 0] },
  ]),
  request('cancelling', 'agent-review', 'Move checkout totals to the pricing service', [
    'take',
    'takeOver',
  ]),
];

const FRESH: readonly Request[] = [
  request('note', 'author', 'Fix the flaky retry in the upload queue', [
    'take',
    { round: [1, 2, 1] },
    'again',
    'take',
    {
      round: [0, 1, 1],
      note: 'the author objected to 1 P2; 2 findings from round 1 are still open',
    },
  ]),
  request('cancelled', 'yours', 'Split the cart totals from the price list', [
    'take',
    'takeOver',
    'confirm',
  ]),
  request('cancelled-late', 'yours', 'Round the checkout totals once', [
    'take',
    'takeOver',
    { late: [0, 2, 0] },
    'confirm',
  ]),
];

export const reviewTask = boardOf(
  'review-task',
  'Review requests for the task view: one with a reviewer note, one being cancelled, one cancelled, one whose verdict went out before the stop, and the four stalled reviews of the inbox. Reviews flow on, stand-qa bound.',
  'on',
  [STALLED, FRESH],
);
