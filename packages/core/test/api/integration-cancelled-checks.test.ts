import type { CheckState } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import { createQuery } from '../../src/index.ts';
import { emit } from '../../src/app/board-utils.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import {
  approvedToken,
  DEV_KEY,
  HEAD,
  integrationApp,
  integrationConfig as config,
  seededStore,
  valueOf,
} from '../support/integration.ts';

// A `checks_changed` event keeps how the project that polled counts cancelled checks. An
// integration reads the checks alone, and never that count.

const DONE = '2026-11-04T07:10:00.000Z';
const run = (name: string) => ({ name, completedAt: DONE });
const lists = (checks: Record<string, CheckState>) =>
  JSON.stringify([Object.entries(checks).map(([name, state]) => ({ ...run(name), state })), []]);

interface History {
  events: { kind: string; summary: string }[];
}

/** The `checks_changed` lines an integration and the operator read of one event. */
async function lines(payload: {
  from: string | null;
  to: string;
  waiting?: ReturnType<typeof run>[];
  confirmed?: ReturnType<typeof run>[];
}) {
  const store = await seededStore();
  await approvedToken(store);
  await scanTransaction(store, config, (trx) =>
    emit(trx, 'checks_changed', 'a', 1, '2026-11-04T07:30:00.000Z', {
      repo: 'o/shared',
      pr: 7,
      sha: HEAD,
      ...payload,
    }),
  );
  const { call, clock, registry } = integrationApp(store);
  const query = createQuery({ store, clock, config });
  const input = { task: DEV_KEY };
  const texts = ({ events }: History) =>
    events.filter(({ kind }) => kind === 'checks_changed').map(({ summary }) => summary);
  return {
    integration: texts(valueOf(await call('task.history', input)) as History),
    operator: texts(await query(registry['task.history'], input, 'operator')),
  };
}

describe('a cancelled check in the history an integration reads', () => {
  it.each<[string, Record<string, CheckState>, string]>([
    ['only cancelled', { lint: 'cancelled' }, '0/1 green; 1 cancelled: lint'],
    ['only failed', { unit: 'failure' }, '1 failed: unit'],
    [
      'failed and cancelled',
      { unit: 'failure', lint: 'cancelled' },
      '1 failed: unit; 1 cancelled: lint',
    ],
    [
      'green, pending and cancelled',
      { unit: 'success', docs: 'pending', lint: 'cancelled' },
      '1/3 green, 1 pending; 1 cancelled: lint',
    ],
    ['green and pending', { unit: 'success', docs: 'pending' }, '1/2 green, 1 pending'],
    [
      'more cancelled than a line names',
      { a: 'cancelled', b: 'cancelled', c: 'cancelled', d: 'cancelled' },
      '0/4 green; 4 cancelled: a, b, c +1 more',
    ],
    ['none', {}, 'none'],
  ])('%s', async (_name, checks, text) => {
    const cancelled = Object.keys(checks)
      .filter((name) => checks[name] === 'cancelled')
      .map(run);
    const change = { from: 'before', to: lists(checks) };
    // The same line whatever the polling project counted.
    for (const counted of [{}, { waiting: cancelled }, { confirmed: cancelled }])
      expect((await lines({ ...change, ...counted })).integration).toEqual([
        `Checks on o/shared#7: ${text}`,
      ]);
  });

  it('leaves out a row a poll wrote only to confirm a cancelled check', async () => {
    const checks = lists({ lint: 'cancelled' });
    const { integration, operator } = await lines({
      from: checks,
      to: checks,
      confirmed: [run('lint')],
    });
    expect(integration).toEqual([]);
    expect(operator).toEqual([
      'Checks on o/shared#7: 1 failed: lint; lint cancelled, now counts as red',
    ]);
  });
});
