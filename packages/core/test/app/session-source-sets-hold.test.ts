import type { SessionFacts } from '@spur-board/contracts';
import { describe, expect, it } from 'vitest';
import {
  boardConfig,
  DEMO,
  REMOTE,
  session,
  twoSources,
  type Board,
} from '../support/two-sources.ts';

// The ring hold of a provider session: `remote`'s worker project `far` takes its sessions from
// `sessions:provider`; `demo` stays on Spur. The send follows the state of the provider's latest
// poll; the steps that end or restart a series follow the smoothed health, as for Spur.

const PROVIDER = 'sessions:provider';
const provided = () => boardConfig({ sources: [{ name: 'provider' }], remote: 'provider' });
const far = (id: string, patch: Partial<SessionFacts> = {}) => session(id, 'far', REMOTE, patch);
const local = (id: string, patch: Partial<SessionFacts> = {}) => session(id, 'worker', DEMO, patch);
const working = { health: 'working' } as const;

const rungTo = (board: Board, id: string) => board.sent.filter(([to]) => to === id).length;
const snapshot = (board: Board, id: string) =>
  board.store.db
    .selectFrom('session_snapshot')
    .select(['observed_at', 'detail'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
const putMeta = (board: Board, key: string, value: string) =>
  board.store.db
    .insertInto('meta')
    .values({ key, value })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
    .execute();

/** Both workers linked to their tasks with open Dev turns, after the provider's `reported` poll. */
async function linked(
  board: Board,
  provider: Partial<SessionFacts>,
  reported?: 'working' | 'waiting',
) {
  await board.ticket(DEMO);
  await board.github('demo');
  await board.ticket(REMOTE);
  await board.github('remote');
  await board.sessions('spur', [local('worker-1', working)]);
  await board.sessions(PROVIDER, [far('provider-1', provider)]);
  await board.sessions(
    PROVIDER,
    [far('provider-1', provider)],
    [],
    reported === undefined ? {} : { 'provider-1': reported },
  );
  await board.tick();
}

describe('a provider session is held by the state of its latest poll', () => {
  it('rings a provider session whose latest poll read waiting while its health still reads working', async () => {
    const board = twoSources(provided());
    await linked(board, working, 'waiting');
    await board.ring();
    expect(rungTo(board, 'provider-1')).toBe(1);
    expect(rungTo(board, 'worker-1')).toBe(0);
  });

  it('holds a provider session whose latest poll read working while its health reads waiting, until a poll reads waiting', async () => {
    const board = twoSources(provided());
    await linked(board, {}, 'working');
    await board.ring();
    expect(rungTo(board, 'provider-1')).toBe(0);
    await board.sessions(PROVIDER, [far('provider-1')], [], { 'provider-1': 'waiting' });
    await board.ring();
    expect(rungTo(board, 'provider-1')).toBe(1);
  });

  it('rings a provider session whose latest poll read working while its provider is blind', async () => {
    const board = twoSources(provided());
    await linked(board, working, 'working');
    await board.blind(PROVIDER);
    await board.ring();
    expect(rungTo(board, 'provider-1')).toBe(1);
  });

  it('holds by health when the snapshot is from a later poll than the reported state', async () => {
    const board = twoSources(provided());
    await linked(board, working, 'waiting');
    const { detail } = await snapshot(board, 'provider-1');
    await board.store.db
      .updateTable('session_snapshot')
      .set({
        observed_at: board.at(),
        detail: JSON.stringify({ ...(JSON.parse(detail) as object), health: 'working' }),
      })
      .where('id', '=', 'provider-1')
      .execute();
    await board.ring();
    expect(rungTo(board, 'provider-1')).toBe(0);
  });

  it.each([
    ['text that is not JSON', 'not json'],
    ['a value of the wrong shape', '{"state":"waiting"}'],
  ])('holds by health when the reported state row holds %s', async (_name, value) => {
    const board = twoSources(provided());
    await linked(board, working);
    await putMeta(board, 'session_reported_state:provider-1', value);
    await board.ring();
    expect(rungTo(board, 'provider-1')).toBe(0);
    await board.sessions(PROVIDER, [far('provider-1')]);
    await board.ring();
    expect(rungTo(board, 'provider-1')).toBe(1);
  });

  it('holds a working Spur session by its health whatever a reported state row says', async () => {
    const board = twoSources(provided());
    await linked(board, {});
    const { observed_at } = await snapshot(board, 'worker-1');
    const value = JSON.stringify({ state: 'waiting', observedAt: observed_at });
    await putMeta(board, 'session_reported_state:worker-1', value);
    await board.ring();
    expect(rungTo(board, 'provider-1')).toBe(1);
    expect(rungTo(board, 'worker-1')).toBe(0);
  });
});

type Step = 'the third-ring unanswered end' | 'the queued-ring deadline end' | 'the restart';
interface Row {
  step: Step;
  reported: 'waiting' | 'working';
  health: 'working' | 'waiting';
  /** What the release does: the series ends, or the exhausted series restarts. */
  acts: boolean;
}

// Each step decides by the smoothed health, as the release does, whatever the latest poll read.
const ROWS: Row[] = (
  ['the third-ring unanswered end', 'the queued-ring deadline end', 'the restart'] as const
).flatMap((step) => [
  { step, reported: 'waiting', health: 'working', acts: false },
  { step, reported: 'working', health: 'waiting', acts: true },
]);

describe('the steps that end or restart a series follow the smoothed health', () => {
  it.each(ROWS)(
    '$step at reported $reported and health $health: acts $acts',
    async ({ step, reported, health, acts }) => {
      const board = twoSources(provided());
      await linked(board, {});
      await board.ring();
      expect(rungTo(board, 'provider-1')).toBe(1);
      const notice = () =>
        board.store.db
          .selectFrom('notification')
          .selectAll()
          .where('kind', '=', 'turn')
          .where('task_id', '=', (eb) =>
            eb.selectFrom('task').select('id').where('key', '=', REMOTE),
          )
          .executeTakeFirstOrThrow();
      const { id } = await notice();
      const setNotice = (rings: number, nextAt: string) =>
        board.store.db
          .updateTable('notification')
          .set({ rings, next_at: nextAt })
          .where('id', '=', id)
          .execute();
      const notReading = async () =>
        (await board.items()).filter(({ item_key }) => item_key.startsWith('worker_not_reading:'));
      const undelivered = async () =>
        (
          await board.store.db
            .selectFrom('event')
            .select('id')
            .where('kind', '=', 'doorbell_undelivered')
            .execute()
        ).length;
      const state = { health, healthSince: board.at() } as const;
      const report = { [step === 'the restart' ? 'provider-2' : 'provider-1']: reported };

      if (step === 'the restart') {
        // Ring 3 went unanswered while provider-1 was idle; provider-2 is the new worker.
        await setNotice(3, board.at());
        await board.ring();
        expect((await notice()).exhausted_at).not.toBeNull();
        expect(await notReading()).toHaveLength(1);
        await board.sessions(PROVIDER, [far('provider-1'), far('provider-2', state)], [], report);
        await board.link(REMOTE, 'provider-2');
        await board.ring();
        const after = await notice();
        expect([after.exhausted_at === null, after.recipient_session]).toEqual(
          acts ? [true, 'provider-2'] : [false, 'provider-1'],
        );
        expect(await notReading()).toHaveLength(acts ? 0 : 1);
        return;
      }
      if (step === 'the third-ring unanswered end') {
        await setNotice(3, board.at());
        await board.sessions(PROVIDER, [far('provider-1', state)], [], report);
      } else {
        // Ring 1 still waits in the provider's queue past the window ring 3 would have closed.
        await setNotice(1, new Date(0).toISOString());
        const queuedRings = [{ notification: id, ring: 1 }];
        await board.sessions(PROVIDER, [far('provider-1', { ...state, queuedRings })], [], report);
      }
      await board.ring();
      expect((await notice()).exhausted_at !== null).toBe(acts);
      expect(await notReading()).toHaveLength(acts ? 1 : 0);
      expect(await undelivered()).toBe(acts ? 1 : 0);
      expect(rungTo(board, 'provider-1')).toBe(1);
    },
  );
});
