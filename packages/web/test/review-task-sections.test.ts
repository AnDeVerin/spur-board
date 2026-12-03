// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountEachTest } from './board-harness.ts';
import { dialog, open, section } from './review-task-harness.ts';
import { openRound, request, requestGet, round } from './reviews-fixtures.ts';

// What the task view showed of a review request before its Overview, and still shows after Rounds.

mountEachTest();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const KEY_PR = { kind: 'pr', ref: 'ex/repo#12', role: null, state: 'open' };
const APPROVAL = {
  author: 'dana',
  sha: 'a'.repeat(40),
  onHead: false,
  commitsAfter: 2,
  changedAfter: ['back/'],
  watchedAfter: ['back/'],
};
const SUBMISSION = {
  column: 'agent-review',
  at: '2026-11-29T11:00:00.000Z',
  sha: 'b'.repeat(40),
  basis: 'tested',
  from: null,
  testedOrigin: null,
  reason: null,
  pending: false,
  voided: false,
};
const SESSION = { kind: 'session', ref: 'sess-9', role: 'worker' };

const titles = () =>
  [...dialog().querySelectorAll('section [id$="-title"]')].map((title) => title.textContent);
const chips = () =>
  [...dialog().querySelectorAll('[data-kind]')].map((chip) => chip.textContent.trim());

describe('the sections a review request keeps from the task view', () => {
  it.each<[string, Record<string, unknown>, string[], string[]]>([
    [
      'with data',
      {
        links: [{ ...KEY_PR, approvals: [APPROVAL] }, SESSION],
        submission: SUBMISSION,
      },
      ['Facts', 'Rounds', 'Why it is here', 'Turn', 'Approvals', 'Latest submission'],
      ['session sess-9'],
    ],
    [
      'no submission yet',
      { submission: null },
      ['Facts', 'Rounds', 'Why it is here', 'Turn', 'Latest submission'],
      [],
    ],
    ['without data', {}, ['Facts', 'Rounds', 'Why it is here', 'Turn'], []],
  ])('%s', async (_name, extra, shown, links) => {
    const turn = openRound('T1');
    const rounds = [round({ outcome: null, endedAt: null })];
    await open(requestGet('agent-review', {}, { turn, rounds, ...extra }), [
      request(12, 'agent-review'),
    ]);
    const all = titles();
    // In the order the task view had them, after Rounds and before Blocks and Comments.
    expect(all.filter((title) => title !== 'Blocks' && title !== 'Comments')).toEqual(shown);
    expect(all.indexOf('Rounds')).toBeLessThan(all.indexOf('Turn'));
    expect(section('Approvals')?.textContent ?? '').toContain(links.length > 0 ? 'dana' : '');
    expect(section('Latest submission')?.textContent ?? '').toContain(
      'submission' in extra && extra['submission'] === null ? 'No submissions yet' : '',
    );
    // The request's own pull request is "Open on GitHub"; other links keep their chips.
    expect(chips()).toEqual(links);
    expect(dialog().querySelector('a[aria-label="Open on GitHub, ex/repo #12"]')).not.toBeNull();
  });
});
