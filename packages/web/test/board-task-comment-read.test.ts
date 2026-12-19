// @vitest-environment happy-dom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import cardStyles from '../src/board/Card.module.css';
import { REREAD_LIMIT_MS } from '../src/board/turn-model.ts';
import { focusRing } from '../src/ds/index.ts';
import {
  comment,
  config,
  deferred,
  envelope,
  failure,
  never,
  problem,
  taskGet,
} from './board-fixtures.ts';
import { goOffline, mountEachTest, press, settle } from './board-harness.ts';
import { dialog, open as openTask, reread, setTask } from './board-turn-harness.ts';

mountEachTest();

const NOW = Date.parse('2026-11-15T14:00:00.000Z');
const ORCHESTRATOR = 'orchestrator:agent-review';
const AUTHOR = 'rev / rev-1';
const TO_OPERATOR = { author: 'agent:rev/rev-1', unreadBy: ['operator'] };
const OFFLINE = 'Cannot mark as read while the board is unavailable.';
const UNSHOWN = 'Marked as read. Could not refresh the task.';
const STALE = 'This comment changed. Read it again, then mark it as read.';
const FAILED = 'Could not mark the comment as read: ';

/** The task with comment C1 in the given state. */
const task = (extra: Record<string, unknown>) => taskGet({ comments: [comment(extra)] });
const waiting = (revision = 1) => task({ ...TO_OPERATOR, revision });
const read = (revision = 1) =>
  task({ ...TO_OPERATOR, revision, ackedRevision: revision, unreadBy: [] });

const open = async (answer: unknown) => {
  const opened = await openTask(answer, undefined, () => NOW);
  return { ...opened, acks: () => opened.calls.filter(({ op }) => op === 'inbox.ack') };
};
/** The comment by its id, which its accessible name starts with. */
const item = (id = 'C1') => {
  const found = [...dialog().querySelectorAll<HTMLElement>('article')].find((article) =>
    named(article).startsWith(`${id} · `),
  );
  if (!found) throw new Error(`no comment ${id}`);
  return found;
};
const named = (element: Element, attribute = 'aria-labelledby') =>
  (element.getAttribute(attribute) ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ');
/** The parts of the line: mark, names, author and age, without the control. */
const line = (id?: string) =>
  [...(item(id).firstElementChild?.children ?? [])]
    .filter((part) => !part.querySelector('button'))
    .map((part) => part.textContent);
const control = () => item().querySelector('button');
const button = () => {
  const found = control();
  if (!found) throw new Error('no control');
  return found;
};
const busy = () => button().getAttribute('aria-busy') === 'true';
const click = async () => {
  press(button(), 'click');
  await settle();
};
const alert = () => item().querySelector('[role="alert"]')?.textContent;
/** The hidden status line of the comment. */
const hiddenStatus = () => item().querySelector(`.${cardStyles.hidden ?? ''}`);
const announced = () => {
  const found = hiddenStatus();
  expect(found?.getAttribute('role')).toBe('status');
  return found?.textContent;
};
/** The visible status line of an acknowledged comment whose read failed. */
const message = () =>
  item().querySelector(`[role="status"]:not(.${cardStyles.hidden ?? ''})`)?.textContent;

describe('the mark of a task comment', () => {
  it('says new with every name it waits for, read, or nothing', async () => {
    const { d, calls } = await open(
      taskGet({
        comments: [
          comment({ id: 'C1', unreadBy: ['agent:worker/s1', 'agent:other/s2'] }),
          comment({ id: 'C2', unreadBy: [], ackedRevision: 1 }),
          comment({ id: 'C3' }),
          comment({ id: 'C4', unreadBy: [ORCHESTRATOR] }),
          comment({ id: 'C5', ...TO_OPERATOR }),
        ],
      }),
    );
    d.routes['config.get'] = () =>
      Promise.resolve(
        envelope({
          ...config,
          projects: config.projects.map((project) => ({
            ...project,
            spurProjects: [{ name: 'worker', role: 'worker', displayName: 'Builder' }],
          })),
        }),
      );
    d.send('event: reset\ndata: {}\n\n');
    await settle();
    expect(line('C1')).toEqual(['new', 'C1 · you · 30m', 'waiting for Builder / s1, other / s2']);
    expect(line('C2')).toEqual(['read', 'C2 · you · 30m']);
    expect(line('C3')).toEqual(['C3 · you · 30m']);
    expect(line('C4')).toEqual(['new', 'C4 · you · 30m', `waiting for ${ORCHESTRATOR}`]);
    expect(line('C5')).toEqual(['new', `C5 · ${AUTHOR} · 30m`, 'waiting for you']);
    expect(
      ['C1', 'C2', 'C3', 'C4', 'C5'].map((id) => item(id).querySelector('button')?.textContent),
    ).toEqual([undefined, undefined, undefined, undefined, 'Mark as read']);
    expect(named(item('C5').querySelector('button') ?? item('C5'), 'aria-describedby')).toBe(
      `C5 · ${AUTHOR} · 30m`,
    );
    // Opening and re-reading the panel acknowledges nothing.
    expect(calls).toEqual([]);
  });

  it('takes the mark from unreadBy alone, whatever the revisions say', async () => {
    await open(
      taskGet({
        comments: [
          comment({ id: 'C1', revision: 2, ackedRevision: 1, unreadBy: [] }),
          comment({ id: 'C2', revision: 1, ackedRevision: 1 }),
        ],
      }),
    );
    expect(line('C1')[0]).toBe('read');
    expect(line('C2')).toEqual(['C2 · you · 30m']);
  });

  it('turns read when someone else acks, with no announcement', async () => {
    const unread = { unreadBy: ['agent:worker/s1'] };
    const { d, calls } = await open(task(unread));
    expect(line()[0]).toBe('new');
    await reread(d, task({ unreadBy: [], ackedRevision: 1 }));
    expect(line()).toEqual(['read', 'C1 · you · 30m']);
    expect(announced()).toBe('');
    expect(calls).toEqual([]);
  });
});

describe('Mark as read', () => {
  it('sends one ack of the shown revision, busy until the task is re-read', async () => {
    const { d, acks } = await open(waiting(3));
    const ack = deferred();
    const answer = deferred();
    d.routes['inbox.ack'] = () => ack.promise;
    d.routes['task.get'] = () => answer.promise;
    button().focus();
    await click();
    await click();
    expect(button().textContent).toBe('Marking as read');
    expect(busy()).toBe(true);
    expect(document.activeElement).toBe(button());
    expect(acks()).toEqual([
      {
        op: 'inbox.ack',
        input: { entries: [{ id: 'C1', revision: 3 }] },
        key: expect.any(String) as unknown,
      },
    ]);
    ack.resolve(envelope({ acked: ['C1'] }));
    await settle();
    expect(busy()).toBe(true);
    expect(announced()).toBe('');
    const status = hiddenStatus();
    answer.resolve(envelope(read(3)));
    await settle();
    expect(line()[0]).toBe('read');
    expect(control()).toBeNull();
    expect(announced()).toBe('Marked as read.');
    expect(hiddenStatus()).toBe(status);
    expect(acks()).toHaveLength(1);
  });

  it('hands focus to the comment for as long as it stays there', async () => {
    const { d } = await open(waiting());
    expect(item().hasAttribute('tabindex')).toBe(false);
    setTask(d, read());
    button().focus();
    await click();
    expect(document.activeElement).toBe(item());
    expect(item().classList.contains(focusRing)).toBe(true);
    expect(item().getAttribute('tabindex')).toBe('-1');
    expect(named(item())).toBe(`C1 · ${AUTHOR} · 30m`);
    act(() => {
      item().blur();
    });
    expect(item().hasAttribute('tabindex')).toBe(false);
  });

  it('never moves focus that is elsewhere', async () => {
    const { d } = await open(waiting());
    setTask(d, read());
    const field = dialog().querySelector('textarea');
    field?.focus();
    await click();
    expect(control()).toBeNull();
    expect(document.activeElement).toBe(field);
  });

  it("hands focus over without an announcement on someone else's ack", async () => {
    const { d } = await open(waiting());
    button().focus();
    await reread(d, read());
    expect(document.activeElement).toBe(item());
    expect(announced()).toBe('');
  });

  it('announces an ack whose answer comes after a read that shows it', async () => {
    const { d } = await open(waiting());
    const ack = deferred();
    d.routes['inbox.ack'] = () => ack.promise;
    await click();
    await reread(d, read());
    expect(control()).toBeNull();
    expect(announced()).toBe('');
    ack.resolve(envelope({ acked: ['C1'] }));
    await settle();
    expect(announced()).toBe('Marked as read.');
  });

  it('offers a fresh control when the comment was edited after the ack', async () => {
    const { d, acks } = await open(waiting());
    setTask(d, waiting(2));
    await click();
    expect(line()[0]).toBe('new');
    expect(button().textContent).toBe('Mark as read');
    expect(busy()).toBe(false);
    expect(message()).toBeUndefined();
    expect(announced()).toBe('');
    setTask(d, read(2));
    await click();
    expect(acks().map(({ input }) => input)).toEqual([
      { entries: [{ id: 'C1', revision: 1 }] },
      { entries: [{ id: 'C1', revision: 2 }] },
    ]);
    expect(announced()).toBe('Marked as read.');
    await reread(d, waiting(3));
    expect(announced()).toBe('');
  });
});

describe('an edit that arrives while the ack is in flight', () => {
  it('gives the new revision a fresh control, and the old answer does not mark it read', async () => {
    const { d, acks } = await open(waiting());
    const accepted = d.routes['inbox.ack'];
    const ack = deferred();
    d.routes['inbox.ack'] = () => ack.promise;
    await click();
    expect(busy()).toBe(true);
    const fresh = () => {
      expect(line()[0]).toBe('new');
      expect(button().textContent).toBe('Mark as read');
      expect(busy()).toBe(false);
      expect(message()).toBeUndefined();
      expect(alert()).toBeUndefined();
      expect(announced()).toBe('');
    };
    await reread(d, waiting(2));
    fresh();
    ack.resolve(envelope({ acked: ['C1'] }));
    await settle();
    fresh();
    d.routes['inbox.ack'] = accepted;
    setTask(d, read(2));
    await click();
    const [first, second] = acks();
    expect(acks()).toHaveLength(2);
    expect(second?.input).toEqual({ entries: [{ id: 'C1', revision: 2 }] });
    expect(second?.key).not.toBe(first?.key);
    expect(line()[0]).toBe('read');
    expect(announced()).toBe('Marked as read.');
  });
});

describe('Mark as read while the board is unavailable', () => {
  it('is disabled with the reason and hands focus over', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { d, acks } = await open(waiting());
    button().focus();
    await goOffline(d);
    expect(button().disabled).toBe(true);
    expect(item().textContent).toContain(OFFLINE);
    expect(named(button(), 'aria-describedby')).toBe(`C1 · ${AUTHOR} · 30m ${OFFLINE}`);
    expect(alert()).toBeUndefined();
    expect(document.activeElement).toBe(item());
    await click();
    expect(acks()).toEqual([]);
  });

  it('keeps the reason instead of a banner for a send the lost board cut off', async () => {
    const { d, acks } = await open(waiting());
    d.routes['inbox.ack'] = () => Promise.reject(new TypeError('fetch failed'));
    await click();
    expect(alert()).toBe(`${FAILED}the request failed.`);
    const statusGet = d.routes['status.get'];
    d.routes['status.get'] = failure;
    await reread(d, waiting());
    expect(item().textContent).toContain(OFFLINE);
    expect(alert()).toBeUndefined();
    d.routes['status.get'] = statusGet;
    await reread(d, waiting());
    expect(item().textContent).not.toContain(OFFLINE);
    expect(button().disabled).toBe(false);
    expect(acks()).toHaveLength(1);
  });
});

describe('a failed Mark as read', () => {
  it('says why, re-reads the task and retries with the same key', async () => {
    const { d, acks } = await open(waiting());
    const answer = d.routes['inbox.ack'];
    const reads = vi.fn(d.routes['task.get']);
    d.routes['task.get'] = reads;
    d.routes['inbox.ack'] = () => problem('unexpected', 500);
    await click();
    expect(alert()).toBe(`${FAILED}unexpected`);
    expect(button().textContent).toBe('Mark as read');
    expect(button().disabled).toBe(false);
    expect(busy()).toBe(false);
    expect(reads).toHaveBeenCalledTimes(1);
    const again = deferred();
    d.routes['inbox.ack'] = () => again.promise;
    await click();
    expect(alert()).toBeUndefined();
    d.routes['inbox.ack'] = answer;
    setTask(d, read());
    again.resolve(envelope({ acked: ['C1'] }));
    await settle();
    const [first, second] = acks();
    expect(second).toEqual(first);
    expect(acks()).toHaveLength(2);
    expect(line()[0]).toBe('read');
  });

  it('keeps the key after a lost reply', async () => {
    const { d, acks } = await open(waiting());
    d.routes['inbox.ack'] = () => Promise.reject(new TypeError('fetch failed'));
    await click();
    await click();
    expect(acks()).toHaveLength(2);
    expect(acks()[1]?.key).toBe(acks()[0]?.key);
  });

  it('goes with the control once the comment is not for the operator, and stays gone', async () => {
    const { d } = await open(waiting());
    d.routes['inbox.ack'] = () => problem('forbidden', 403);
    setTask(d, task({ unreadBy: [ORCHESTRATOR] }));
    await click();
    expect(control()).toBeNull();
    expect(alert()).toBeUndefined();
    await reread(d, waiting());
    expect(button().textContent).toBe('Mark as read');
    expect(alert()).toBeUndefined();
  });
});

describe('Mark as read on an edited comment', () => {
  it('stays busy until the new text shows, then sends its revision with a new key', async () => {
    const { d, acks } = await open(waiting());
    const accepted = d.routes['inbox.ack'];
    const answer = deferred();
    d.routes['inbox.ack'] = () => problem('stale_comment_revision', 409);
    d.routes['task.get'] = () => answer.promise;
    await click();
    expect(busy()).toBe(true);
    expect(alert()).toBe(STALE);
    answer.resolve(
      envelope(task({ ...TO_OPERATOR, revision: 2, ackedRevision: null, text: 'New text' })),
    );
    await settle();
    expect(item().textContent).toContain('New text');
    expect(line()[0]).toBe('new');
    expect(busy()).toBe(false);
    expect(button().textContent).toBe('Mark as read');
    expect(alert()).toBe(STALE);
    d.routes['inbox.ack'] = accepted;
    setTask(d, read(2));
    await click();
    const [first, second] = acks();
    expect(second?.input).toEqual({ entries: [{ id: 'C1', revision: 2 }] });
    expect(second?.key).not.toBe(first?.key);
    expect(line()[0]).toBe('read');
    expect(alert()).toBeUndefined();
  });

  it('adds that the re-read failed, and a press repeats it without acking the new text', async () => {
    const { d, acks } = await open(waiting());
    d.routes['inbox.ack'] = () => problem('stale_comment_revision', 409);
    d.routes['task.get'] = failure;
    await click();
    expect(alert()).toBe(`${STALE} Could not refresh the task.`);
    expect(busy()).toBe(false);
    expect(button().disabled).toBe(false);
    setTask(d, waiting(2));
    await click();
    expect(acks().map(({ input }) => input)).toEqual([
      { entries: [{ id: 'C1', revision: 1 }] },
      { entries: [{ id: 'C1', revision: 1 }] },
    ]);
    expect(line()[0]).toBe('new');
    expect(alert()).toBe(STALE);
  });
});

describe('an ack the panel could not show', () => {
  it('gives way to Refresh task, which keeps focus and only re-reads', async () => {
    const { d, acks } = await open(waiting());
    const reads = vi.fn(failure);
    d.routes['task.get'] = reads;
    button().focus();
    await click();
    expect(button().textContent).toBe('Refresh task');
    expect(document.activeElement).toBe(button());
    expect(busy()).toBe(false);
    expect(message()).toBe(UNSHOWN);
    expect(alert()).toBeUndefined();
    expect(reads).toHaveBeenCalledTimes(1);
    await click();
    expect(reads).toHaveBeenCalledTimes(2);
    expect(message()).toBe(UNSHOWN);
    const answer = deferred();
    d.routes['task.get'] = () => answer.promise;
    await click();
    expect(button().textContent).toBe('Refreshing task');
    expect(busy()).toBe(true);
    answer.resolve(envelope(read()));
    await settle();
    expect(line()[0]).toBe('read');
    expect(control()).toBeNull();
    expect(message()).toBeUndefined();
    expect(announced()).toBe('Marked as read.');
    expect(document.activeElement).toBe(item());
    expect(acks()).toHaveLength(1);
  });

  it('does so for a re-read over the limit, until any read shows the ack', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { d, acks } = await open(waiting());
    const late = deferred();
    d.routes['task.get'] = () => late.promise;
    await click();
    await act(() => vi.advanceTimersByTimeAsync(REREAD_LIMIT_MS - 1));
    expect(busy()).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1));
    await settle();
    expect(button().textContent).toBe('Refresh task');
    expect(message()).toBe(UNSHOWN);
    late.resolve(envelope(read()));
    await settle();
    expect(control()).toBeNull();
    expect(message()).toBeUndefined();
    expect(announced()).toBe('Marked as read.');
    expect(acks()).toHaveLength(1);
  });

  it('can still be refreshed while live updates are lost', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { d, acks } = await open(waiting());
    d.routes['task.get'] = never;
    await click();
    await goOffline(d);
    expect(item().textContent).toContain(OFFLINE);
    await act(() => vi.advanceTimersByTimeAsync(REREAD_LIMIT_MS));
    await settle();
    expect(button().textContent).toBe('Refresh task');
    expect(button().disabled).toBe(false);
    expect(item().textContent).not.toContain(OFFLINE);
    expect(acks()).toHaveLength(1);
  });
});
