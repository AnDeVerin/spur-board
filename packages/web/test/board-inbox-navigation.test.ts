// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { InboxPanel } from '../src/board/InboxPanel.tsx';
import type { BoardSnapshot } from '../src/board/data.ts';
import { createRoot } from 'react-dom/client';
import { focusRing, quiet } from '../src/ds/index.ts';
import { describe, expect, it, vi } from 'vitest';
import { config, daemon, deferred, envelope, failure, inbox, taskGet } from './board-fixtures.ts';
import { mount, mountEachTest, press, settle } from './board-harness.ts';
import { requestGet } from './reviews-fixtures.ts';

mountEachTest();
const dialogs = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')];
const find = (selector: string) => {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`missing ${selector}`);
  return element;
};

describe('inbox task navigation without configuration', () => {
  it.each([undefined, 'javascript:alert(1)', '/relative', 'https://example.test/run'])(
    'inbox native link semantics for URL %s in active and handled rows',
    (url) => {
      const base = {
        id: 'I1',
        project: '_board',
        kind: 'board_observation' as const,
        severity: 'failure' as const,
        text: 'Run failed',
        at: '2026-11-04T08:00:00.000Z',
        task: null,
        ...(url === undefined ? {} : { url }),
      };
      const snapshot: BoardSnapshot = {
        config: undefined,
        project: undefined,
        status: undefined,
        inbox: {
          items: [base, { ...base, id: 'I3', task: 'ex/repo#7' }],
          handled: [{ ...base, id: 'I2', handledAt: base.at }],
        },
        readFailed: false,
        unreadable: false,
        update: undefined,
        stream: 'offline',
        everLive: false,
        lastGoodAt: undefined,
        retrying: false,
        task: undefined,
        history: undefined,
      };
      // Direct renderer fixture deliberately bypasses the API schema to reach URL defense.
      const target = document.createElement('div');
      document.body.append(target);
      const root = createRoot(target);
      act(() => {
        root.render(
          createElement(InboxPanel, {
            snapshot,
            now: 0,
            onClose: () => undefined,
            onOpen: () => undefined,
            onColumnHelp: () => undefined,
            noSessionClick: () => 'task' as const,
            closeItem: () => ({ run: () => Promise.resolve() }),
          }),
        );
      });
      try {
        const host = document;
        for (const id of ['I1', 'I2']) {
          const row = host.querySelector(`[data-inbox-id="${id}"]`);
          expect(row?.className).toContain(focusRing);
          expect(row?.className).toContain(quiet);
          if (url === 'https://example.test/run') {
            expect(row?.tagName).toBe('A');
            expect(row?.getAttribute('href')).toBe(url);
            expect(row?.getAttribute('target')).toBe('_blank');
            expect(row?.getAttribute('rel')).toBe('noopener noreferrer');
          } else {
            expect(row?.tagName).toBe('DIV');
            expect(row?.getAttribute('tabindex')).toBe('0');
            expect(row?.hasAttribute('href')).toBe(false);
          }
        }
        const task = host.querySelector('[data-inbox-id="I3"]');
        expect(task?.tagName).toBe('A');
        expect(task?.getAttribute('href')).toBe('?open=ex%2Frepo%237');
        expect(task?.hasAttribute('target')).toBe(false);
      } finally {
        act(() => {
          root.unmount();
        });
        target.remove();
      }
    },
  );
  it('task-less block rows, active and handled, link the block panel in place', () => {
    const base = {
      id: 'B1',
      project: 'a',
      kind: 'block' as const,
      severity: 'attention' as const,
      text: 'Pick one',
      at: '2026-11-15T14:00:00.000Z',
      task: null,
    };
    const snapshot: BoardSnapshot = {
      config: undefined,
      project: undefined,
      status: undefined,
      inbox: { items: [base], handled: [{ ...base, id: 'B2', handledAt: base.at }] },
      readFailed: false,
      unreadable: false,
      update: undefined,
      stream: 'live',
      everLive: true,
      lastGoodAt: undefined,
      retrying: false,
      task: undefined,
      history: undefined,
    };
    const onOpen = vi.fn();
    const target = document.createElement('div');
    document.body.append(target);
    const root = createRoot(target);
    act(() => {
      root.render(
        createElement(InboxPanel, {
          snapshot,
          now: 0,
          onClose: () => undefined,
          onOpen,
          onColumnHelp: () => undefined,
          noSessionClick: () => 'task' as const,
          closeItem: () => ({ run: () => Promise.resolve() }),
        }),
      );
    });
    try {
      for (const id of ['B1', 'B2']) {
        const row = find(`[data-inbox-id="${id}"]`);
        expect(row.tagName).toBe('A');
        expect(row.getAttribute('href')).toBe(`?open=block%3A${id}`);
        expect(row.hasAttribute('target')).toBe(false);
        expect(row.className).toContain(focusRing);
        expect(row.className).toContain(quiet);
        for (const key of ['ctrlKey', 'metaKey']) {
          const event = new MouseEvent('click', {
            bubbles: true,
            cancelable: true,
            button: 0,
            [key]: true,
          });
          act(() => {
            row.dispatchEvent(event);
          });
          expect(event.defaultPrevented).toBe(false);
        }
      }
      expect(onOpen).not.toHaveBeenCalled();
      press(find('[data-inbox-id="B2"]'), 'click');
      expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'B2', task: null }));
    } finally {
      act(() => {
        root.unmount();
      });
      target.remove();
    }
  });
  const cases = ['pending', 'failed'].flatMap((configState) =>
    ['click', 'restored'].flatMap((opener) =>
      ['stay', 'close', 'navigate'].map((next) => ({ configState, opener, next })),
    ),
  );
  it.each(cases)(
    '$configState config / $opener task / $next before config arrives',
    async ({ configState, opener, next }) => {
      history.replaceState(
        opener === 'restored' ? { inbox: true, project: 'b' } : null,
        '',
        opener === 'restored' ? '/?open=ex%2Frepo%237' : '/?open=inbox',
      );
      const d = daemon();
      const held = deferred();
      d.routes['config.get'] = configState === 'pending' ? () => held.promise : failure;
      d.routes['inbox.operator'] = () =>
        Promise.resolve(
          envelope({
            items: [{ ...inbox(1).items[0], project: 'b', task: 'ex/repo#7' }],
            handled: [],
          }),
        );
      const readTask = vi.fn(() =>
        Promise.resolve(envelope(taskGet({ task: { ...taskGet().task, project: 'b' } }))),
      );
      d.routes['task.get'] = readTask;
      const storage = mount(d);
      await settle();
      if (opener === 'click') press(find('[data-inbox-id="B1"]'), 'click');
      await settle();
      expect(readTask).toHaveBeenCalledOnce();
      expect(dialogs()).toHaveLength(2);
      expect(dialogs().at(-1)?.textContent).toContain('#7');
      expect(storage.get('board-project')).toBeUndefined();
      if (next === 'close') {
        const close = dialogs().at(-1)?.querySelector('[aria-label="Close"]');
        if (!close) throw new Error('missing task close');
        press(close, 'click');
      } else if (next === 'navigate') {
        act(() => {
          history.replaceState(null, '', '/?open=services');
          dispatchEvent(new PopStateEvent('popstate'));
        });
      }
      await settle();
      if (configState === 'pending') held.resolve(envelope(config));
      else {
        d.routes['config.get'] = () => Promise.resolve(envelope(config));
        d.send('event: reset\ndata: {}\n\n');
      }
      await settle();
      expect(storage.get('board-project')).toBe(next === 'stay' ? 'b' : undefined);
      expect(find('header button[aria-controls]').textContent).toBe(next === 'stay' ? 'b' : 'a');
      expect(dialogs()).toHaveLength(next === 'stay' ? 2 : next === 'close' ? 1 : 0);
      expect(location.search).toBe(
        next === 'stay'
          ? '?open=ex%2Frepo%237'
          : next === 'close'
            ? '?open=inbox'
            : '?open=services',
      );
    },
  );
});

describe('entries of reviews tasks', () => {
  const KEY = 'ex/repo#12';
  const ACTION = 'what to do';
  const entry = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    project: 'b',
    kind: 'board_observation',
    severity: 'attention',
    text: `ex/repo#12: what happened: ${ACTION}`,
    action: ACTION,
    at: '2026-11-15T14:00:00.000Z',
    task: KEY,
    ...extra,
  });
  const reviews = { flow: 'reviews' };
  /** Project `a` on its Dev tab with the inbox open; `b` has both flows. */
  async function openInbox(items: unknown[], handled: unknown[] = [], search = '') {
    history.replaceState(null, '', `/${search}`);
    const d = daemon();
    d.routes['config.get'] = () =>
      Promise.resolve(
        envelope({
          ...config,
          projects: config.projects.map((project) => ({
            ...project,
            flows: [
              { id: 'dev', mode: 'on' },
              { id: 'reviews', mode: 'on' },
            ],
          })),
        }),
      );
    d.routes['inbox.operator'] = () => Promise.resolve(envelope({ items, handled }));
    d.routes['task.get'] = () =>
      Promise.resolve(envelope(requestGet('agent-review', { project: 'b' })));
    const storage = mount(d, { 'board-project': 'a' });
    await settle();
    const trigger = [...document.querySelectorAll('header button')].find((item) =>
      item.textContent.includes('inbox'),
    );
    if (!trigger) throw new Error('no inbox button');
    press(trigger, 'click');
    await settle();
    return storage;
  }
  const selected = () =>
    document.querySelector('header [role="tab"][aria-selected="true"]')?.textContent;

  it('shows the four stalled-review items by title, with the daemon text, action and Open #N', async () => {
    const kinds = [
      ['wait', 'Review request waits without a round'],
      ['unreported', 'A review is on GitHub but the reviewer did not submit it to the board'],
      ['missing', 'A round was submitted but no review is on GitHub'],
      ['cancel', 'Cancellation not confirmed'],
    ] as const;
    const items = kinds.map(([stalledReview], index) =>
      entry(`I${String(index + 1)}`, { ...reviews, stalledReview }),
    );
    await openInbox(items, [{ ...items[0], id: 'I9', handledAt: '2026-11-15T15:00:00.000Z' }]);
    for (const [index, [, title]] of kinds.entries()) {
      const row = find(`[data-inbox-id="I${String(index + 1)}"]`);
      expect(row.textContent).toContain(`${title}ex/repo#12: what happened${ACTION}Open #12`);
    }
    const handled = find('[data-inbox-id="I9"]');
    expect(handled.textContent).toContain('ex/repo#12: what happened');
    for (const text of [ACTION, 'Open #12']) expect(handled.textContent).not.toContain(text);
    expect(handled.getAttribute('href')).toBe('?open=ex%2Frepo%2312');
  });

  it('switches to the project and the Reviews tab, then opens the task; Back restores Dev', async () => {
    const storage = await openInbox([entry('I1', { ...reviews, stalledReview: 'wait' })]);
    expect(selected()).toBe('Dev');
    const search = location.search;
    press(find('[data-inbox-id="I1"]'), 'click');
    await settle();
    expect(location.search).toBe('?flow=reviews&open=ex%2Frepo%2312');
    expect(history.state).toEqual({ inbox: true, project: 'b' });
    expect(storage.get('board-project')).toBe('b');
    expect(selected()).toContain('Reviews');
    expect(dialogs().at(-1)?.textContent).toContain('#12');
    act(() => {
      history.replaceState(null, '', `/${search}`);
      dispatchEvent(new PopStateEvent('popstate'));
    });
    await settle();
    expect(selected()).toBe('Dev');
    expect(dialogs()).toHaveLength(1);
  });

  it.each([
    ['', '?open=ex%2Frepo%2312', 'Dev'],
    ['?flow=reviews', '?flow=reviews&open=ex%2Frepo%2312', 'Reviews'],
  ])('an entry with no flow keeps the URL flow of "%s"', async (search, next, tab) => {
    await openInbox([entry('I1')], [], search);
    press(find('[data-inbox-id="I1"]'), 'click');
    await settle();
    expect(location.search).toBe(next);
    expect(selected()).toContain(tab);
  });
});
