import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const skill = read('../spur-board/SKILL.md');
// Line breaks of the page do not matter to a phrase.
const reviewFlow = read('../spur-board/references/review-flow.md').replace(/\s+/g, ' ');

describe('review flow skill page', () => {
  it('is linked from the skill', () => {
    expect(skill).toContain('(references/review-flow.md)');
  });

  // Each row: one part of the turn checklist, as phrases that must appear in this order.
  it.each([
    [
      '1. take',
      [
        '1. Take it.',
        '`board inbox ack <entries>`',
        'held by a live session',
        'holder session has ended',
        'replacement retakes it',
      ],
    ],
    [
      '2. confirm the take',
      [
        '2. Re-read `board inbox`.',
        'open, with `taken.by` your own session',
        '`acked` lists every ID',
      ],
    ],
    [
      '3. one reviewer, no second review',
      [
        '3. Keep at most one reviewer per turn',
        'none is running for the turn',
        "on the turn's `head`",
        "pull request's current head",
        'report that review with the commit it names',
      ],
    ],
    [
      '4. start',
      ["4. Start the reviewer on the pull request's current head", 'outside your own session turn'],
    ],
    [
      '5. before posting',
      [
        '5. Before the reviewer posts, re-read `board inbox`',
        'current head on GitHub',
        'If the head moved, post nothing and review the new head',
      ],
    ],
    [
      'report',
      [
        '6. Once it posts, report it',
        '`board report <turn> <sha>`',
        '`--note` is optional',
        'earlier findings',
      ],
    ],
    [
      'cancellation',
      [
        'was cancelled',
        '`cancellations`',
        'holder of the turn reports',
        '`board review cancelled <turn>`',
        'not the holder',
        'confirms anyway',
        'Never post a review after the turn was cancelled',
        'confirm any turn under `cancellations` once its reviewer stopped',
      ],
    ],
  ])('pins step %s in order', (_step, phrases) => {
    let at = 0;
    for (const phrase of phrases) {
      const found = reviewFlow.indexOf(phrase, at);
      expect(found, phrase).toBeGreaterThanOrEqual(0);
      at = found + phrase.length;
    }
  });
});
