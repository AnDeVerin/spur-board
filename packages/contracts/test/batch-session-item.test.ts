import { describe, expect, it } from 'vitest';
import { batchSchema } from '../src/index.ts';

// The session item's `reportedState`, apart from adapters.test.ts, which is at its line cap.

const facts = {
  id: 'prov-1',
  spurProject: 'remote',
  branch: null,
  pr: null,
  links: {},
  lifecycle: 'running',
  health: 'working',
  healthSince: '2026-11-01T11:50:00Z',
  lastActivityAt: null,
  endedAt: null,
  endReason: null,
};

const batch = (reportedState: unknown) => ({
  source: 'sessions:provider',
  observedAt: '2026-11-01T12:00:00Z',
  complete: true,
  items: [{ kind: 'session', facts, ...(reportedState === undefined ? {} : { reportedState }) }],
  entities: [],
});

describe('a session item with a reported state', () => {
  it.each(['working', 'thinking'])('parses the known or unknown state %s', (state) => {
    expect(batchSchema.parse(batch(state)).items).toEqual([
      { kind: 'session', facts, reportedState: state },
    ]);
  });

  it('parses an item without one and rejects an empty one', () => {
    expect(batchSchema.parse(batch(undefined)).items[0]).not.toHaveProperty('reportedState');
    expect(batchSchema.safeParse(batch('')).success).toBe(false);
  });
});
