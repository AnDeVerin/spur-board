import { describe, expect, it } from 'vitest';
import { EVENT_VERSION, REVIEWS_MOVE_REASONS, parseEvent, type EventKind } from '../src/index.ts';

// The reviews flow widens only `task_shadow_moved`; every other move stays on dev columns.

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

  it.each(['task_moved', 'task_corrected', 'task_manually_moved', 'task_mirror_moved'] as const)(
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
