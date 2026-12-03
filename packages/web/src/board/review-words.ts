// The fixed words of a review round in the task view: findings, verdicts, starters and endings.
import type { ChipTone } from '../ds/index.ts';
import type { BoardTask } from './data.ts';

type Round = NonNullable<BoardTask['rounds']>[number];
type Report = NonNullable<Round['report']>;
type OwnReview = NonNullable<BoardTask['ownReviews']>[number];

/** Findings as the reviewer counts them: P1 and P2 block, P3 does not. */
export function findingsText({ p1, p2, p3 }: Pick<Report, 'p1' | 'p2' | 'p3'>): string {
  const blockers = p1 + p2;
  const levels = [p1 > 0 ? `${String(p1)} P1` : '', p2 > 0 ? `${String(p2)} P2` : ''];
  const parts = [
    blockers > 0
      ? `${String(blockers)} ${blockers === 1 ? 'blocker' : 'blockers'}: ${levels.filter(Boolean).join(', ')}`
      : '',
    p3 > 0 ? `${String(p3)} P3` : '',
  ];
  return parts.filter(Boolean).join(' · ') || 'no findings';
}

export const VERDICT_CHIPS: Readonly<Record<Report['verdict'], { tone: ChipTone; text: string }>> =
  {
    approve: { tone: 'ready', text: 'approved' },
    request_changes: { tone: 'default', text: 'changes requested' },
    skipped: { tone: 'default', text: 'skipped: trivial change' },
  };
export const OWN_CHIPS: Readonly<Record<OwnReview['state'], { tone: ChipTone; text: string }>> = {
  approved: VERDICT_CHIPS.approve,
  changes_requested: VERDICT_CHIPS.request_changes,
  dismissed: { tone: 'default', text: 'review dismissed' },
};
export const STARTERS: Readonly<Record<NonNullable<Round['startedBy']>, string>> = {
  request: 'request',
  re_request: 're-request',
  new_commit: 'new commit',
  operator: 'operator',
};
/** How a round with no report ended. */
export const ENDINGS: Readonly<Record<NonNullable<Round['outcome']>, string>> = {
  submitted: 'submitted without a report',
  cancelled: 'cancelled by take-over · no verdict',
  moved: 'ended without a verdict',
  returned: 'ended without a verdict',
  corrected: 'ended without a verdict',
  rerouted: 'ended without a verdict',
  mode_changed: 'ended: the flow mode changed · no verdict',
  archived: 'ended: the task was archived · no verdict',
};
