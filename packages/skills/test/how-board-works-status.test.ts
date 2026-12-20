import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Kept apart from how-board-works.test.ts, which is at the max-lines limit.
describe('how the Board works guide: status fields', () => {
  it('describes checks and approvals in the prSummary paragraph', () => {
    const index = readFileSync(
      new URL('../../../docs/how-board-works-status.md', import.meta.url),
      'utf8',
    );
    const start = index.indexOf('`prSummary` is an array');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = index.indexOf('\n\n', start);
    const paragraph = index.slice(start, end < 0 ? undefined : end).replace(/\s+/g, ' ');
    for (const clause of [
      'otherwise all reported checks except skipped',
      'success, neutral and a skipped required check pass',
      'for gate explanations.',
      'approvals',
      'changedAfter',
      'watchedAfter',
      'approvalWatch',
      'notCounted',
    ])
      expect(paragraph).toContain(clause);
  });
});
