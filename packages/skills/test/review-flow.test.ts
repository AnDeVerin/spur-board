import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const skill = read('../spur-board/SKILL.md');
const reviewFlow = read('../spur-board/references/review-flow.md');

describe('review flow skill page', () => {
  it('is linked from the skill and covers a review turn from take to cancellation', () => {
    expect(skill).toContain('(references/review-flow.md)');
    for (const text of [
      'board inbox ack <entries>',
      'board report <turn> <sha>',
      'board review cancelled <turn>',
      'cancellations',
      'was cancelled',
    ])
      expect(reviewFlow).toContain(text);
    expect(reviewFlow).toMatch(/[Nn]ever post[\s\S]*cancelled/);
    expect(reviewFlow).toMatch(/--note[\s\S]*earlier\s+findings/);
    expect(reviewFlow).toMatch(/at most one reviewer per turn/);
    expect(reviewFlow).toMatch(/holder session has ended[\s\S]*replacement retakes it/);
    expect(reviewFlow).toMatch(/under `acked`[\s\S]*`alreadyHandled`[\s\S]*has closed/);
    expect(reviewFlow).toMatch(/Before the reviewer posts, re-read `board inbox`/);
  });
});
