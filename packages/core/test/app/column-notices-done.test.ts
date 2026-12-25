import { afterEach, describe, expect, it } from 'vitest';
import {
  CUR,
  ended,
  noticeBoard,
  sessionFacts,
  WORKER,
  type NoticeBoard,
} from '../support/column-notices.ts';

// Column notices on done: raised once no worker is left to wrap up (`workerGone`).

const boards: NoticeBoard[] = [];
afterEach(async () => {
  for (const board of boards.splice(0)) await board.close();
});

const CURATOR = sessionFacts('cur-1', 'cur');
const LIVE = sessionFacts('worker-1', 'worker');

/** The task on the board, then its ticket closed with no PR: the next Spur poll moves it. */
async function closedNoWorker() {
  const b = noticeBoard({ done: 'cur' });
  boards.push(b);
  await b.ticket();
  await b.github();
  await b.spur([CURATOR]);
  await b.tick();
  await b.ticket('closed');
  await b.github();
  return b;
}

/** The worker's Dev turn taken and its PR merged and the ticket closed: Done with a wrap-up. */
async function inDone() {
  const b = noticeBoard({ done: 'cur' });
  boards.push(b);
  await b.ticket();
  await b.github();
  await b.spur([LIVE, CURATOR]);
  const dev = (await b.turns()).find((row) => row.column === 'dev');
  await b.ack(WORKER, `T${String(dev?.id)}`);
  await b.pr('open');
  await b.pr('merged');
  await b.ticket('closed');
  expect((await b.task()).column).toBe('done');
  return b;
}

const wrapUp = async (b: NoticeBoard) => {
  const turn = (await b.turns()).find((row) => row.column === 'done' && row.closed_at === null);
  expect(turn).toMatchObject({ role: 'worker', reason: 'done: wrap up' });
  return turn?.id ?? 0;
};

describe('done column notices', () => {
  it('raises the done notice in the pass that moves a task with no live worker into done', async () => {
    const b = await closedNoWorker();
    expect(await b.notices()).toEqual([]);
    await b.spur([CURATOR]);
    expect((await b.task()).column).toBe('done');
    expect(await b.notices()).toMatchObject([{ role: 'curator', acked_at: null }]);
    expect((await b.systemComments()).map((comment) => comment.text)).toEqual([
      'Done: o/r#9 is in done and no live worker is linked.',
    ]);
    await b.ring();
    expect(await b.sends()).toMatchObject([
      { session: 'cur-1', text: expect.stringContaining('o/r#9 done notice') as unknown },
    ]);
  });

  it('raises the done notice only after the wrap-up turn closed and the worker session ended', async () => {
    const b = await inDone();
    const turn = await wrapUp(b);
    expect(await b.notices()).toEqual([]);
    await b.ack(WORKER, `T${String(turn)}`);
    await b.tick();
    expect(await b.notices()).toEqual([]);
    await b.spur([ended('worker-1', 'worker'), CURATOR]);
    expect((await b.turns()).find((row) => row.id === turn)).toMatchObject({
      closed_reason: 'moved',
    });
    expect(await b.notices()).toMatchObject([{ acked_at: null }]);
    await b.tick();
    expect(await b.notices()).toHaveLength(1);
  });

  // Every automatic archive of a Done task: each `poll` is a pass that archives it when nothing
  // holds it. The operator's manual archive is not held.
  it.each([
    {
      path: 'the weekly Done archive slot',
      start: (b: NoticeBoard) => {
        b.wait(8 * 24 * 60 * 60 * 1000);
      },
      poll: async (b: NoticeBoard, sessions: Parameters<NoticeBoard['spur']>[0]) => {
        await b.github();
        await b.spur(sessions);
        await b.tick();
      },
    },
    {
      path: 'the archive of a task out of the tracker filter',
      start: () => undefined,
      poll: async (b: NoticeBoard, sessions: Parameters<NoticeBoard['spur']>[0]) => {
        // Twice: archiving needs every source complete after the task's last change.
        for (let round = 0; round < 2; round += 1) {
          await b.spur(sessions);
          await b.github();
          await b.ticket('closed', false);
          await b.tick();
        }
      },
    },
  ])('$path waits until the done notice is raised and read', async ({ start, poll }) => {
    const b = await inDone();
    const turn = await wrapUp(b);
    await b.ack(WORKER, `T${String(turn)}`);
    const archived = async () => (await b.task()).membership === 'archived';
    start(b);
    // The worker still wraps up: no notice yet, so no archive.
    await poll(b, [LIVE, CURATOR]);
    expect(await archived()).toBe(false);
    // The worker ended: the notice is raised, and unread it still holds the archive.
    await poll(b, [ended('worker-1', 'worker'), CURATOR]);
    const [notice] = await b.notices();
    expect(notice).toMatchObject({ acked_at: null });
    expect(await archived()).toBe(false);
    await b.ack(CUR, `N${String(notice?.id)}`);
    await poll(b, [ended('worker-1', 'worker'), CURATOR]);
    expect(await archived()).toBe(true);
  });

  it('raises no done notice while the worker session stays live and raises the stuck-turn item as before', async () => {
    const b = await inDone();
    const turn = await wrapUp(b);
    await b.ack(WORKER, `T${String(turn)}`);
    b.wait(b.config().health.idleInDevAfterMs);
    await b.spur([LIVE, CURATOR]);
    await b.tick();
    // A failed reminder, as a rejected send leaves it.
    await b.store.db
      .updateTable('notification')
      .set({ exhausted_at: b.at() })
      .where('kind', '=', 'turn_reminder')
      .execute();
    await b.spur([LIVE, CURATOR]);
    await b.tick();
    expect(await b.notices()).toEqual([]);
    expect((await b.openItems()).map(({ kind, item_key }) => ({ kind, item_key }))).toEqual([
      { kind: 'anomaly', item_key: `stuck-turn:${String(turn)}` },
    ]);
  });
});
