import { describe, expect, it } from 'vitest';
import {
  ADDRESSEE_ROLES,
  EVENT_VERSION,
  REVIEWS_DONE_REASONS,
  REVIEWS_MOVE_REASONS,
  ROUND_STARTERS,
  parseEvent,
  type EventKind,
} from '../src/index.ts';

// The reviews flow widens `task_shadow_moved`, `task_moved`, `turn_opened`, `task_submitted`
// and `task_added`, and adds `review_reported` and the operator's actions; corrections, manual and mirror moves and reorders stay on dev columns.

const base = {
  id: 'evt-1',
  at: '2026-01-05T09:30:00.000Z',
  project: 'web',
  taskId: 'example-org/web#7',
  actor: 'system',
  v: EVENT_VERSION,
} as const;

const status = (kind: EventKind, payload: Record<string, unknown>) =>
  parseEvent({ ...base, kind, payload }).status;

describe('reviews moves', () => {
  it('reads a task_shadow_moved between reviews columns with each reviews reason', () => {
    for (const reason of REVIEWS_MOVE_REASONS)
      expect(status('task_shadow_moved', { from: 'agent-review', to: 'done', reason })).toBe('ok');
    expect(status('task_shadow_moved', { from: 'author', to: 'done', reason: 'merged' })).toBe(
      'ok',
    );
    expect(
      status('task_shadow_moved', { from: 'author', to: 'agent-review', reason: 'verdict' }),
    ).toBe('ok');
  });

  it('still rejects an unknown shadow move reason', () => {
    expect(
      status('task_shadow_moved', { from: 'agent-review', to: 'author', reason: 'sideways' }),
    ).toBe('invalid');
    expect(status('task_shadow_moved', { from: 'dev', to: 'review', reason: 'sideways' })).toBe(
      'invalid',
    );
  });

  it('reads a task_moved between reviews columns with each reviews reason', () => {
    for (const reason of REVIEWS_MOVE_REASONS)
      expect(status('task_moved', { from: 'agent-review', to: 'done', reason })).toBe('ok');
    expect(status('task_moved', { from: 'done', to: 'author', reason: 'verdict' })).toBe('ok');
    expect(status('task_moved', { from: 'agent-review', to: 'done', reason: 'merged' })).toBe('ok');
    expect(status('task_moved', { from: 'agent-review', to: 'author', reason: 'sideways' })).toBe(
      'invalid',
    );
  });

  it('names every done reason as a reviews or dev move reason', () => {
    const reasons: readonly string[] = [...REVIEWS_MOVE_REASONS, 'merged'];
    for (const reason of REVIEWS_DONE_REASONS) expect(reasons).toContain(reason);
  });

  it('reads an agent-review turn opened for its orchestrator and its submit', () => {
    expect(ADDRESSEE_ROLES).toContain('orchestrator:agent-review');
    const turn = { turn: 'T1', column: 'agent-review', reason: 'review due on abc1234' };
    expect(status('turn_opened', { ...turn, addressee: 'orchestrator:agent-review' })).toBe('ok');
    expect(status('turn_opened', { ...turn, column: 'yours', addressee: 'operator' })).toBe('ok');
    expect(status('turn_opened', { ...turn, addressee: 'orchestrator:author' })).toBe('invalid');
    expect(status('task_submitted', { turn: 'T1', column: 'agent-review', sha: 'abc1234' })).toBe(
      'ok',
    );
  });

  it('reads a turn_opened with and without what started its round', () => {
    const turn = { turn: 'T1', column: 'agent-review', addressee: 'orchestrator:agent-review' };
    const opened = { ...turn, reason: 'review due on abc1234' };
    expect(status('turn_opened', opened)).toBe('ok');
    for (const startedBy of ROUND_STARTERS)
      expect(status('turn_opened', { ...opened, startedBy })).toBe('ok');
    expect(status('turn_opened', { ...opened, startedBy: 'sideways' })).toBe('invalid');
  });

  it("reads a review_submitted with and without the operator's mark", () => {
    const review = { repo: 'o/r', pr: 12, reviewer: 'agent-bot', state: 'approved' };
    expect(status('review_submitted', review)).toBe('ok');
    expect(status('review_submitted', { ...review, operatorReview: true })).toBe('ok');
    expect(status('review_submitted', { ...review, operatorReview: false })).toBe('invalid');
  });

  it('reads the reason of a revived reviews task_added and rejects another', () => {
    const added = { column: 'author', repo: 'o/r', pr: 12 };
    expect(status('task_added', { ...added, reason: 'verdict', reopened: true })).toBe('ok');
    expect(status('task_added', { ...added, reason: 'review_due' })).toBe('ok');
    expect(status('task_added', { ...added, reason: 'gate_passed' })).toBe('invalid');
  });

  it('reads what started the round of a revived task_added', () => {
    const added = { column: 'agent-review', repo: 'o/r', pr: 12, reason: 'review_due' };
    expect(status('task_added', { ...added, startedBy: 'new_commit' })).toBe('ok');
    expect(status('task_added', { ...added, startedBy: 'sideways' })).toBe('invalid');
  });

  it('reads a review_reported with and without review id and note, and no bad count', () => {
    const report = { turn: 'T1', sha: 'abc1234', verdict: 'skipped', p1: 0, p2: 0, p3: 0 };
    expect(status('review_reported', { ...report, late: true })).toBe('ok');
    expect(
      status('review_reported', { ...report, late: false, reviewId: 'PRR_1', note: 'typo' }),
    ).toBe('ok');
    expect(status('review_reported', report)).toBe('invalid');
    expect(status('review_reported', { ...report, late: false, p1: -1 })).toBe('invalid');
    expect(status('review_reported', { ...report, late: false, verdict: 'comment' })).toBe(
      'invalid',
    );
  });

  it("reads the operator's actions with and without their turn", () => {
    expect(status('turn_closed', { turn: 'T1', outcome: 'cancelled' })).toBe('ok');
    expect(status('review_taken_over', { reason: 'mine' })).toBe('ok');
    expect(status('review_taken_over', { reason: 'mine', turn: 'T1' })).toBe('ok');
    expect(status('review_taken_over', { turn: 'T1' })).toBe('invalid');
    expect(status('review_round_requested', { queued: false })).toBe('ok');
    expect(status('review_round_requested', { queued: true, turn: 'T1' })).toBe('ok');
    expect(status('review_round_requested', { turn: 'T1' })).toBe('invalid');
    expect(status('review_cancel_confirmed', { turn: 'T1' })).toBe('ok');
    expect(status('review_cancel_confirmed', {})).toBe('invalid');
  });

  it('keeps skipped as a done reason', () => {
    expect(REVIEWS_DONE_REASONS).toContain('skipped');
  });

  it.each(['task_corrected', 'task_manually_moved', 'task_mirror_moved'] as const)(
    'keeps %s on dev columns',
    (kind) => {
      const payload = { from: 'agent-review', to: 'author', reason: 'verdict', source: 'x' };
      expect(status(kind, payload)).toBe('invalid');
    },
  );

  it('keeps task_reordered on dev columns', () => {
    expect(status('task_reordered', { column: 'author', from: 1, to: 2 })).toBe('invalid');
    expect(status('task_reordered', { column: 'dev', from: 1, to: 2 })).toBe('ok');
  });
});
