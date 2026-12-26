import { browserOperations } from '@spur-board/contracts/browser';
import { describe, expect, it } from 'vitest';
import { pendingSubmission, prStatus, submitView } from '../src/board/card.ts';
import type { BoardRow } from '../src/board/model.ts';
import { prLink, prSummary, row, status, turn } from './board-fixtures.ts';

const SHA = 'a'.repeat(40);
const AT = '2026-11-15T14:00:00.000Z';
const UNTIL = '2026-11-15T14:30:00.000Z';
const NOW = Date.parse('2026-11-15T14:05:00.000Z');

/** A pending Dev submission of `SHA` at `AT`, bound at `UNTIL`, unless `extra` says otherwise. */
const submission = (extra: Record<string, unknown> = {}) => ({
  column: 'dev',
  sha: SHA,
  at: AT,
  basis: 'tested',
  from: null,
  testedOrigin: null,
  reason: null,
  pending: true,
  voided: false,
  pendingUntil: UNTIL,
  ...extra,
});
/** `submission(extra)` with no `pendingUntil` key, as a submit that is not pending reads. */
const unbound = (extra: Record<string, unknown> = {}) =>
  Object.fromEntries(Object.entries(submission(extra)).filter(([key]) => key !== 'pendingUntil'));

/** A Dev row parsed as `status.get` returns it. */
function parsedRow(extra: Record<string, unknown>): BoardRow {
  const [parsed] = browserOperations['status.get'].output.parse(
    status([row('ex/repo#7', 'dev', extra)]),
  ).tasks;
  if (parsed === undefined) throw new Error('no row');
  return parsed;
}

/**
 * Row fields of a linked PR in `state`, its head `SHA`, and a pending submit of `submitted`. The
 * summary carries no head, so a merge on the submitted SHA and one on another SHA read the same
 * to the card.
 */
const shownPr = (state: string, submitted = SHA) => ({
  links: { ticket: null, prs: [prLink(1)], sessions: [] },
  prSummary: [prSummary({ state })],
  submission: submission({ sha: submitted }),
});

const confirming = {
  kind: 'submit',
  sha: SHA,
  short: 'aaaaaaa',
  tail: 'confirming · 5m',
  tone: 'unknown',
  hollow: true,
  label: `Submit ${SHA} pending confirmation, submitted 14:00 15/11/26`,
};

describe('task card submit line', () => {
  it('keeps pendingUntil through the status.get parse', () => {
    expect(parsedRow({ submission: submission() }).submission?.pendingUntil).toBe(UNTIL);
  });

  it('a pending submit of the row column waits to be confirmed until the bound passes', () => {
    const pending = parsedRow({ submission: submission() });
    expect(submitView(pending, NOW)).toEqual(confirming);
    // At the bound it still confirms; only past it does it read as overdue.
    expect(submitView(pending, Date.parse(UNTIL))).toMatchObject({
      kind: 'submit',
      tail: 'confirming · 30m',
    });
    expect(submitView(pending, Date.parse(UNTIL) + 600_000)).toEqual({
      ...confirming,
      kind: 'overdue',
      tail: 'not confirmed · 40m',
      tone: 'warn',
      label: `${confirming.label}; the confirmation window passed at 14:30 15/11/26`,
    });
  });

  it('without a bound or a good read the line stays neutral', () => {
    const parsed = parsedRow({ submission: unbound() });
    expect(parsed.submission).not.toHaveProperty('pendingUntil');
    expect(submitView(parsed, NOW + 86_400_000)).toMatchObject({ kind: 'submit', tone: 'unknown' });
    expect(submitView(parsedRow({ submission: submission() }), undefined)).toEqual({
      ...confirming,
      tail: 'confirming · —',
    });
  });

  it.each([
    ['another column', { submission: submission({ column: 'review' }) }],
    // Still pending, so only the voided guard drops it.
    ['a voided submit', { submission: submission({ voided: true }) }],
    ['a confirmed submit', { submission: unbound({ pending: false }) }],
    ['no submission', { submission: null }],
    ['an absent submission', {}],
    ['an open turn', { submission: submission(), turn: turn() }],
    ['a shown PR merged at the submitted SHA', shownPr('merged')],
    ['a shown PR merged at another SHA', shownPr('merged', 'b'.repeat(40))],
  ])('%s adds no line', (_, extra) => {
    const parsed = parsedRow(extra);
    expect(pendingSubmission(parsed)).toBeNull();
    expect(submitView(parsed, NOW)).toBeNull();
  });

  it('a pending submit shows no PR yet until a PR is linked', () => {
    expect(prStatus(parsedRow({ submission: submission() }))).toEqual({ kind: 'placeholder' });
    expect(prStatus(parsedRow({ submission: submission({ column: 'review' }) }))).toEqual({
      kind: 'none',
    });
    const linked = { links: { ticket: null, prs: [prLink(1)], sessions: [] } };
    const withPr = parsedRow({ ...linked, prSummary: [prSummary()], submission: submission() });
    expect(prStatus(withPr)).toEqual(prStatus(parsedRow({ ...linked, prSummary: [prSummary()] })));
    expect(prStatus(withPr).kind).toBe('cells');
  });

  it('keeps the summary state through the parse; only a merged shown PR drops the line', () => {
    const merged = parsedRow(shownPr('merged'));
    expect(merged.prSummary?.[0]?.state).toBe('merged');
    expect(prStatus(merged).kind).toBe('cells');
    expect(submitView(parsedRow(shownPr('closed')), NOW)).toEqual(confirming);
  });
});
