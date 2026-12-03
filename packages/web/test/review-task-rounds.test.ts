import { describe, expect, it } from 'vitest';
import { roundLines } from '../src/board/review-task-model.ts';
import {
  ago,
  LATE,
  NOW,
  openRound,
  report,
  REVIEW_URL,
  round,
  parsedRequest as get,
} from './reviews-fixtures.ts';

// What a line of Rounds says of a review on GitHub and of commits. `NOW` is 12:00 UTC.

const OPEN = { outcome: null, endedAt: null };
const TAKEN = { turn: openRound('T1') };
const CANCELLED = { outcome: 'cancelled' };
const FINDINGS = '2 blockers: 1 P1, 1 P2 · 3 P3';
const line = (
  entry: Record<string, unknown>,
  extra: Record<string, unknown> = {},
  task: Record<string, unknown> = {},
) => {
  const [first] = roundLines(get('author', task, { rounds: [round(entry)], ...extra }), NOW);
  if (!first) throw new Error('no line');
  return first;
};

describe('a line of Rounds', () => {
  const pr = (state: string, ref = 'ex/repo#12') => ({
    links: [{ kind: 'pr', ref, role: null, state }],
  });
  // Polls skip an ended pull request, so nothing may ever look for the review.
  it.each<[string, Record<string, unknown>, Record<string, unknown>, string]>([
    ['merged', { doneReason: 'merged' }, {}, ''],
    ['closed', { doneReason: 'closed' }, {}, ''],
    ['merged before a review', { doneReason: 'merged_before_review' }, {}, ''],
    ['merged by its link', {}, pr('merged'), ''],
    ['closed by its link', {}, pr('closed'), ''],
    ['another one merged', {}, pr('merged', 'ex/repo#13'), ' yet'],
    ['closed, its state not read', { doneReason: 'closed' }, { links: [] }, ''],
    ['closed and open again', { doneReason: 'closed' }, pr('open'), ' yet'],
    ['the request withdrawn, still open', { doneReason: 'request_withdrawn' }, {}, ' yet'],
  ])('a report not seen on GitHub, %s', (_name, task, extra, yet) => {
    expect(line({ report: report({ postedAt: undefined }) }, extra, task)).toMatchObject({
      links: [],
      missing: null,
      words: [FINDINGS, `not seen on GitHub${yet}`],
    });
  });

  // Round 1 started on aaaaaaa; a push lets its report or an unreported review be on another commit.
  const B = 'b'.repeat(40);
  const UNREPORTED = { state: 'approved', head: B, at: ago(3), url: REVIEW_URL };
  it.each<[string, Record<string, unknown>, string | null, string]>([
    ['report on the same commit', { report: report() }, 'aaaaaaa', ''],
    ['report on another commit', { report: report({ sha: B }) }, 'bbbbbbb', ' on aaaaaaa'],
    [
      'skip of another commit',
      { report: report({ verdict: 'skipped', sha: B }) },
      'bbbbbbb',
      ' on aaaaaaa',
    ],
    ['no report', {}, 'aaaaaaa', ''],
    [
      'late report',
      { ...CANCELLED, report: report({ ...LATE, sha: B }) },
      'bbbbbbb',
      ' on aaaaaaa',
    ],
    [
      'late report, running',
      { ...OPEN, report: report({ ...LATE, sha: B }) },
      'bbbbbbb',
      ' on aaaaaaa',
    ],
    [
      'unreported, same commit',
      { ...OPEN, unreported: { ...UNREPORTED, head: 'a'.repeat(40) } },
      'aaaaaaa',
      '',
    ],
    ['unreported, another commit', { ...OPEN, unreported: UNREPORTED }, 'bbbbbbb', ' on aaaaaaa'],
    ['start not known', { head: null, report: report({ sha: B }) }, 'bbbbbbb', ''],
    ['neither known', { head: null }, null, ''],
  ])('the commit beside the verdict: %s', (_name, entry, head, from) => {
    const shown = line(entry, TAKEN);
    expect(shown.head).toBe(head);
    expect(shown.sub.endsWith(` · started by request${from}`)).toBe(true);
    if (from !== '')
      expect(line({ ...entry, startedBy: null }, TAKEN).sub).toMatch(/ · started on aaaaaaa$/);
  });
});
