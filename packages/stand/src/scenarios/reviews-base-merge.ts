// A merge of the base into an approved pull request, with and without GitHub carrying the reviews
// on the old head over to the merge.
import { boardOf, request, type Request } from './reviews-board.ts';

// The operator approves on GitHub during the round, then the round approves after a base merge,
// and a second base merge follows.
const APPROVED_TWICE = (move: 'carry' | 'keep') =>
  [
    'take',
    { own: 'APPROVED' },
    { baseMerge: move },
    { round: [0, 0, 0] },
    { baseMerge: move },
  ] as const;

const REQUESTS: readonly Request[] = [
  request('carried', 'approved', 'Typed errors in the billing client', APPROVED_TWICE('carry')),
  request('kept', 'agent-review', 'Paginate the audit log export', APPROVED_TWICE('keep')),
  request('lone-carried', 'approved', 'Index for the orders-by-customer query', [
    'take',
    { round: [0, 0, 0] },
    { baseMerge: 'carry' },
  ]),
];

export const reviewsBaseMerge = boardOf(
  'reviews-base-merge',
  'Approved review requests after a merge of the base into the PR: one whose reviews GitHub carries to each merge, one whose reviews stay on the old head, and a lone reported approval carried to the merge that stays Approved. Reviews flow on, stand-qa bound.',
  'on',
  [REQUESTS],
);
