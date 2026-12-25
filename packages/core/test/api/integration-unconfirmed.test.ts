import { prSourceId, type OPERATIONS } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { createQuery, type Store } from '../../src/index.ts';
import { scanTransaction } from '../../src/app/secrets.ts';
import { sampleRows } from '../store/sample-rows.ts';
import {
  approvedToken,
  DEV_KEY,
  FOREIGN_SOURCE,
  integrationApp,
  integrationConfig as config,
  NOW,
  prFacts,
  seededStore,
  SHARED_SOURCE,
  valueOf,
} from '../support/integration.ts';

// Project `b`, outside the token, polled the shared pull request o/shared#7 of the dev task of `a`
// last. What the Board knows of the source of `b` must not show in the `unconfirmed` of `a`.

type Output<Id extends string> = z.output<
  Extract<(typeof OPERATIONS)[number], { id: Id }>['output']
>;

const FRESH = '2026-11-04T07:59:50.000Z';
const OLD = '2026-11-04T07:00:00.000Z';

async function board() {
  const store = await seededStore();
  await approvedToken(store);
  const { call, clock, registry } = integrationApp(store);
  const query = createQuery({ store, clock, config });
  /** `unconfirmed` of `repo`#`number` in `status.get` and in `task.get`, which must agree. */
  const read = (
    status: Pick<Output<'status.get'>, 'tasks'>,
    task: Pick<Output<'task.get'>, 'prFacts'>,
    repo: string,
    number: number,
  ) => {
    const row = status.tasks.find(({ key }) => key === DEV_KEY);
    const [inStatus, inTask] = [
      row?.prSummary?.find((pr) => pr.repo === repo && pr.number === number),
      task.prFacts?.find((pr) => pr.repo === repo && pr.number === number)?.summary,
    ];
    expect(inStatus?.unconfirmed).toBeTypeOf('boolean');
    expect(inTask?.unconfirmed).toBe(inStatus?.unconfirmed);
    return inStatus?.unconfirmed;
  };
  const taskInput = { task: DEV_KEY, includePrFacts: true };
  const integration = async (repo = 'o/shared', number = 7) =>
    read(
      valueOf(await call('status.get', {})) as Output<'status.get'>,
      valueOf(await call('task.get', taskInput)) as Output<'task.get'>,
      repo,
      number,
    );
  const operator = async (repo = 'o/shared', number = 7) =>
    read(
      await query(registry['status.get'], {}, 'operator'),
      await query(registry['task.get'], taskInput, 'operator'),
      repo,
      number,
    );
  await observedAt(store, FRESH);
  return { store, integration, operator };
}

const observedAt = (store: Store, at: string) =>
  store.db.updateTable('pr_snapshot').set({ observed_at: at }).execute();
const blind = (store: Store, source: string, reason: string | null) =>
  store.db
    .updateTable('source_state')
    .set({ blind_reason: reason })
    .where('source', '=', source)
    .execute();
const drop = (store: Store, source: string) =>
  store.db.deleteFrom('source_state').where('source', '=', source).execute();

describe('unconfirmed of a shared pull request', () => {
  it('does not follow the source of the project that polled it last', async () => {
    const { store, integration, operator } = await board();
    expect([await integration(), await operator()]).toEqual([false, false]);
    await blind(store, FOREIGN_SOURCE, 'auth');
    expect([await integration(), await operator()]).toEqual([false, true]);
    await drop(store, FOREIGN_SOURCE);
    expect([await integration(), await operator()]).toEqual([false, true]);
  });

  it('follows the source of its own project and the age of the snapshot', async () => {
    const { store, integration, operator } = await board();
    await blind(store, SHARED_SOURCE, 'config');
    expect([await integration(), await operator()]).toEqual([true, false]);
    await blind(store, SHARED_SOURCE, null);
    expect(await integration()).toBe(false);
    await observedAt(store, OLD);
    expect([await integration(), await operator()]).toEqual([true, true]);
    await observedAt(store, FRESH);
    await drop(store, SHARED_SOURCE);
    expect([await integration(), await operator()]).toEqual([true, false]);
  });

  it('is always true for a repository its own project does not list', async () => {
    const { store, integration, operator } = await board();
    const facts = prFacts({ repo: 'o/elsewhere', number: 8 });
    const source = prSourceId('b', 'o/elsewhere');
    await scanTransaction(store, config, async (trx) => {
      await trx
        .insertInto('pr_snapshot')
        .values({
          ...sampleRows.pr_snapshot,
          repo: facts.repo,
          number: facts.number,
          detail: JSON.stringify(facts),
          source,
          observed_at: FRESH,
          merged_seen_at: null,
        })
        .execute();
      await trx
        .insertInto('link')
        .values({
          ...sampleRows.link,
          id: 11,
          task_id: 1,
          repo: facts.repo,
          number: facts.number,
          pr_state: 'conflict',
        })
        .execute();
      // The row of a repository `a` listed once is no source of `a` either.
      for (const id of [source, prSourceId('a', 'o/elsewhere')])
        await trx
          .insertInto('source_state')
          .values({ ...sampleRows.source_state, source: id, last_complete_at: NOW })
          .execute();
    });
    expect(await integration(facts.repo, 8)).toBe(true);
    expect(await operator(facts.repo, 8)).toBe(false);
    await blind(store, source, 'auth');
    expect(await integration(facts.repo, 8)).toBe(true);
    expect(await operator(facts.repo, 8)).toBe(true);
  });
});

describe('state of a merged pull request', () => {
  it('shows only in the operator status.get while the submit is pending', async () => {
    const store = await seededStore();
    await approvedToken(store);
    const { call, clock, registry } = integrationApp(store);
    const query = createQuery({ store, clock, config });
    const taskInput = { task: DEV_KEY, includePrFacts: true };
    /** The `state` of o/shared#7 in `status.get` and in `task.get` prFacts; `-` when absent. */
    const states = (
      status: Pick<Output<'status.get'>, 'tasks'>,
      task: Pick<Output<'task.get'>, 'prFacts' | 'submission'>,
    ) => {
      expect(task.submission).not.toHaveProperty('pendingUntil');
      return [
        status.tasks.find(({ key }) => key === DEV_KEY)?.prSummary?.find((pr) => pr.number === 7),
        task.prFacts?.find((pr) => pr.number === 7)?.summary,
      ].map((summary) => {
        if (summary == null) throw new Error('no summary of o/shared#7');
        return 'state' in summary ? summary.state : '-';
      });
    };
    const operator = async () =>
      states(
        await query(registry['status.get'], {}, 'operator'),
        await query(registry['task.get'], taskInput, 'operator'),
      );
    const integration = async () =>
      states(
        valueOf(await call('status.get', {})) as Output<'status.get'>,
        valueOf(await call('task.get', taskInput)) as Output<'task.get'>,
      );
    const none = [
      ['-', '-'],
      ['-', '-'],
    ];
    expect([await operator(), await integration()]).toEqual(none);
    await store.db
      .updateTable('pr_snapshot')
      .set({ detail: JSON.stringify(prFacts({ state: 'merged' })) })
      .where('number', '=', 7)
      .execute();
    // The seeded submit is confirmed: a merged PR adds no key.
    expect([await operator(), await integration()]).toEqual(none);
    await store.db
      .updateTable('submission')
      .set({ pending_until: '2026-11-04T09:00:00.000Z' })
      .where('id', '=', 1)
      .execute();
    expect(
      (await query(registry['status.get'], {}, 'operator')).tasks.find(({ key }) => key === DEV_KEY)
        ?.submission?.pendingUntil,
    ).toBe('2026-11-04T09:00:00.000Z');
    expect([await operator(), await integration()]).toEqual([
      ['merged', '-'],
      ['-', '-'],
    ]);
  });
});
