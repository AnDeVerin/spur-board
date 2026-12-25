import { afterEach, describe, expect, it } from 'vitest';
import {
  CUR,
  KEY,
  noticeBoard,
  sessionFacts,
  type NoticeBoard,
  type NoticeOptions,
} from '../support/column-notices.ts';

const boards: NoticeBoard[] = [];
afterEach(async () => {
  for (const board of boards.splice(0)) await board.close();
});

const DAY = 24 * 60 * 60 * 1_000;
const CUR_2 = 'agent:cur/cur-2' as const;

/** The board with the task in todo and complete tracker, GitHub and Spur polls. */
async function started(options: NoticeOptions, sessions = [sessionFacts('cur-1', 'cur')]) {
  const b = noticeBoard(options);
  boards.push(b);
  await b.ticket();
  await b.github();
  await b.spur(sessions);
  await b.tick();
  expect((await b.task()).column).toBe('todo');
  return b;
}

const nothingWritten = async (b: NoticeBoard) => {
  expect(await b.notices()).toEqual([]);
  expect(await b.systemComments()).toEqual([]);
  expect(await b.markers()).toEqual([]);
};

describe('column notices', () => {
  it('raises no notice, comment or meta row without notify', async () => {
    const mirrored = await started({ mirror: true });
    await mirrored.mirror('ready');
    expect((await mirrored.task()).column).toBe('ready-for-dev');
    await mirrored.tick();
    await nothingWritten(mirrored);
    const manual = await started({});
    await manual.move('ready-for-dev');
    await manual.tick();
    await manual.ticket('closed');
    await manual.github();
    await manual.spur([]);
    expect((await manual.task()).column).toBe('done');
    await manual.tick();
    await nothingWritten(manual);
  });

  it('rings the recipient once for a task the mirror moves into ready-for-dev', async () => {
    const b = await started({ mirror: true, ready: 'cur' });
    await b.mirror('ready');
    expect(await b.notices()).toMatchObject([{ role: 'curator', acked_at: null }]);
    await b.ring();
    await b.ring();
    expect(await b.sends()).toMatchObject([
      {
        session: 'cur-1',
        ring: 1,
        text: expect.stringContaining(`${KEY} ready-for-dev notice`) as unknown,
      },
    ]);
    expect((await b.systemComments()).map((c) => c.text)).toEqual([
      `Ready to start: ${KEY} entered ready-for-dev.`,
    ]);
  });

  it('rings the recipient once for a task moved by hand into ready-for-dev', async () => {
    const b = await started({ ready: 'cur' });
    await b.move('ready-for-dev');
    await b.tick();
    await b.ring();
    await b.tick();
    await b.ring();
    expect(await b.notices()).toHaveLength(1);
    expect(await b.sends()).toMatchObject([{ session: 'cur-1', ring: 1 }]);
  });

  it('withdraws an unread ready-for-dev notice when the task leaves the column', async () => {
    const b = await started({ ready: 'cur' });
    await b.move('ready-for-dev');
    await b.tick();
    await b.ring();
    expect(await b.inbox(CUR)).toHaveLength(1);
    await b.move('todo');
    expect((await b.notices())[0]?.acked_at).not.toBeNull();
    expect(await b.systemComments()).toMatchObject([{ revision: 1, acked_revision: 1 }]);
    expect(await b.inbox(CUR)).toEqual([]);
  });

  it('raises one notice per visit and a new one on the next visit', async () => {
    const b = await started({ ready: 'cur' });
    await b.move('ready-for-dev');
    for (let i = 0; i < 3; i += 1) await b.tick();
    expect(await b.notices()).toHaveLength(1);
    await b.move('todo');
    await b.move('ready-for-dev');
    await b.tick();
    await b.tick();
    const notices = await b.notices();
    expect(notices).toHaveLength(2);
    expect(notices.map((n) => n.acked_at === null)).toEqual([false, true]);
    expect(await b.systemComments()).toHaveLength(2);
  });

  it('raises worker_not_reading after three unread notice rings', async () => {
    const b = await started({ ready: 'cur' });
    await b.move('ready-for-dev');
    await b.tick();
    for (let ring = 0; ring < 3; ring += 1) {
      await b.ring();
      await b.deliver();
      b.wait(DAY);
    }
    await b.ring();
    const [notice] = await b.notices();
    expect(notice?.exhausted_at).not.toBeNull();
    expect(await b.openItems()).toEqual([
      {
        kind: 'worker_not_reading',
        item_key: `worker_not_reading:${notice?.source_key ?? ''}`,
        text: `curator cur-1 is not reading notice N${String(notice?.id)} (ready-for-dev) on ${KEY}`,
      },
    ]);
    await b.move('todo');
    expect(await b.openItems()).toEqual([]);
  });

  it('raises notice-no-session after noRecipientAfterMs without a recipient session', async () => {
    const b = await started({ ready: 'cur', noRecipientAfterMs: 600_000 }, []);
    await b.move('ready-for-dev');
    await b.tick();
    const [notice] = await b.notices();
    expect(await b.openItems()).toEqual([]);
    b.wait(420_000);
    await b.spur([]);
    expect(await b.openItems()).toEqual([]);
    b.wait(60_000);
    await b.spur([]);
    expect(await b.openItems()).toEqual([
      {
        kind: 'board_observation',
        item_key: 'notice-no-session:proj:ready-for-dev',
        text: `proj ready-for-dev: notices wait for a live session of Spur project cur; oldest ${KEY} since ${notice?.created_at ?? ''}`,
      },
    ]);
    await b.spur([sessionFacts('cur-1', 'cur')]);
    expect(await b.openItems()).toEqual([]);
  });

  it('holds notice-no-session while the recipient source is unobserved', async () => {
    const b = noticeBoard({ ready: 'cur' });
    boards.push(b);
    await b.ticket();
    await b.github();
    await b.tick();
    await b.move('ready-for-dev');
    await b.tick();
    b.wait(DAY);
    await b.tick();
    expect(await b.notices()).toHaveLength(1);
    expect(await b.openItems()).toEqual([]);
    await b.spur([]);
    expect(await b.openItems()).toMatchObject([
      { item_key: 'notice-no-session:proj:ready-for-dev' },
    ]);
    b.wait(DAY);
    await b.tick();
    expect(await b.openItems()).toMatchObject([
      { item_key: 'notice-no-session:proj:ready-for-dev' },
    ]);
  });

  it("lists the notice in the recipient's inbox.get with task key and column; N and C acks by any session of the notify project clear it; a worker ack is forbidden", async () => {
    const b = await started({ ready: 'cur' }, [
      sessionFacts('cur-1', 'cur'),
      sessionFacts('cur-2', 'cur'),
      sessionFacts('worker-2', 'worker', { links: {} }),
    ]);
    await b.move('ready-for-dev');
    await b.tick();
    await b.ring();
    await b.deliver();
    const [listed] = await b.inbox(CUR);
    expect(listed).toMatchObject({
      task: KEY,
      author: 'system',
      text: expect.stringContaining('ready-for-dev') as unknown,
    });
    expect(await b.inbox(CUR_2)).toEqual([]);
    const unreadBy = async (id: string) =>
      (await b.comments()).find((comment) => comment.id === id)?.unreadBy;
    expect(await unreadBy(listed?.id ?? '')).toEqual([CUR]);
    const [first] = await b.notices();
    const ring = `N${String(first?.id)}`;
    await expect(b.ack('agent:worker/worker-2', ring)).rejects.toMatchObject({ code: 'forbidden' });
    await b.ack(CUR, ring);
    expect(await unreadBy(listed?.id ?? '')).toEqual([]);
    expect(await b.inbox(CUR)).toEqual([]);

    await b.move('todo');
    await b.move('ready-for-dev');
    await b.tick();
    await b.ring();
    const [, second] = await b.notices();
    const comment = `C${String(second?.comment_id)}`;
    expect(await b.inbox(CUR_2)).toEqual([]);
    await b.ack(CUR_2, comment, 1);
    expect((await b.notices())[1]?.acked_at).not.toBeNull();
    expect(await unreadBy(comment)).toEqual([]);
    expect(await b.history()).toEqual(
      expect.arrayContaining(['comment_added', 'doorbell_rung', 'doorbell_read']),
    );
  });

  it('rings nothing when a mode switch to on moves a task into a notify column, and rings its next entry', async () => {
    const b = await started({ mode: 'shadow', ready: 'cur' });
    await b.store.db
      .updateTable('task')
      .set({ shadow_column: 'ready-for-dev' })
      .where('key', '=', KEY)
      .execute();
    await b.tick();
    b.restart({ ready: 'cur' });
    await b.tick();
    expect((await b.task()).column).toBe('ready-for-dev');
    expect(await b.notices()).toMatchObject([
      { comment_id: null, acked_at: expect.any(String) as unknown },
    ]);
    await b.ring();
    expect(await b.systemComments()).toEqual([]);
    expect(await b.sends()).toEqual([]);
    await b.move('todo');
    await b.move('ready-for-dev');
    await b.tick();
    await b.ring();
    expect((await b.notices()).filter((n) => n.acked_at === null)).toHaveLength(1);
    expect(await b.sends()).toHaveLength(1);
  });

  it('seeds tasks already in the column when notify is first seen', async () => {
    const b = await started({});
    await b.move('ready-for-dev');
    await b.tick();
    b.restart({ ready: 'cur' });
    await b.tick();
    await b.ring();
    expect(await b.notices()).toMatchObject([
      { comment_id: null, acked_at: expect.any(String) as unknown },
    ]);
    expect(await b.markers()).toMatchObject([{ key: 'column_notice:proj:ready-for-dev' }]);
    expect(await b.sends()).toEqual([]);
    await b.move('todo');
    await b.move('ready-for-dev');
    await b.tick();
    await b.ring();
    expect(await b.sends()).toHaveLength(1);
  });

  it.each([
    ['notify is removed', {}],
    ['the mode leaves on', { mode: 'shadow', ready: 'cur' }],
  ] as const)('withdraws open notices when %s', async (_name, next) => {
    const b = await started({ ready: 'cur' });
    await b.move('ready-for-dev');
    await b.tick();
    await b.ring();
    expect(await b.inbox(CUR)).toHaveLength(1);
    b.restart(next);
    await b.tick();
    expect((await b.notices())[0]?.acked_at).not.toBeNull();
    expect(await b.systemComments()).toMatchObject([{ acked_revision: 1 }]);
    expect(await b.markers()).toEqual([]);
  });

  it('routes only to a linked orchestrator session of the notify project', async () => {
    const b = await started({ ready: 'cur' }, [
      sessionFacts('cur-1', 'cur'),
      sessionFacts('cur-2', 'cur'),
      sessionFacts('orch-1', 'orch'),
    ]);
    const task = await b.task();
    const link = (session: string) =>
      b.store.db
        .insertInto('link')
        .values({
          task_id: task.id,
          entity: 'session',
          repo: null,
          number: null,
          pr_state: null,
          pr_open: null,
          session_id: session,
          role: 'orchestrator',
          source: 'manual',
          banned: 0,
          created_at: b.at(),
          ticket_key: null,
          reopen_hidden_at: null,
          reopen_pending_at: null,
        })
        .execute();
    await link('orch-1');
    await b.move('ready-for-dev');
    await b.tick();
    await b.ring();
    expect((await b.sends()).map((send) => send.session)).toEqual(['cur-1']);
    await link('cur-2');
    await b.move('todo');
    await b.move('ready-for-dev');
    await b.tick();
    await b.ring();
    expect((await b.sends()).map((send) => send.session)).toEqual(['cur-1', 'cur-2']);
  });
});
