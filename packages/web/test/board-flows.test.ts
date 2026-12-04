// @vitest-environment happy-dom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { quiet } from '../src/ds/index.ts';
import {
  config,
  daemon,
  deferred,
  envelope,
  failure,
  inbox,
  never,
  row,
  status,
} from './board-fixtures.ts';
import { all, container, mount, mountEachTest, one, press, settle } from './board-harness.ts';
import { describeAnswer } from './reviews-fixtures.ts';

mountEachTest();

type Mode = 'on' | 'shadow';
/** The fixture config with project `a` on both flows; `b` keeps its one dev flow. */
const twoFlows = (dev: Mode = 'on', reviews: Mode = 'on') => ({
  ...config,
  projects: config.projects.map((project) =>
    project.id === 'a'
      ? {
          ...project,
          dispatcher: { mode: dev },
          flows: [
            { id: 'dev' as const, mode: dev },
            { id: 'reviews' as const, mode: reviews },
          ],
        }
      : project,
  ),
});
const withTwoFlows = (dev?: Mode, reviews?: Mode) => {
  const d = daemon();
  d.routes['config.get'] = () => Promise.resolve(envelope(twoFlows(dev, reviews)));
  return d;
};

const button = (text: string) => {
  const found = all('button').find((b) => b.textContent.includes(text));
  if (!(found instanceof HTMLButtonElement)) throw new Error(`no button ${text}`);
  return found;
};
// The switcher precedes the flow tabs, so the first disclosing button is the switcher.
const trigger = () => one('header button[aria-controls]');
const tablist = () => container().querySelector('[role="tablist"][aria-label="Flow"]');
const tab = (name: 'Dev' | 'Reviews') => {
  // The Reviews tab may carry its count after the name.
  const found = all('[role="tab"]').find((item) => item.textContent.replace(/\d+$/, '') === name);
  if (!found) throw new Error(`no tab ${name}`);
  return found;
};
const panels = () => all('[role="tabpanel"]');
// The figures line of Reviews is a status too, a paragraph; a banner is not.
const banners = () => all('[role="alert"], [role="status"]:not(p)');
const links = () => all('main a');
const pop = (url: string) => {
  act(() => {
    history.replaceState(null, '', url);
    dispatchEvent(new PopStateEvent('popstate'));
  });
};
const TITLE = 'Nobody is waiting for your review';
const TEXT = 'Review requests appear here.';
const REVIEWS_SHADOW = 'Shadow mode: cards are tracked, the agent does not review';
const DEV_SHADOW = 'Shadow mode: the board computes columns and turns but does not act.';

describe('flow tabs', () => {
  it('header order: logo, switcher, flow tabs, search, live, inbox', async () => {
    mount(withTwoFlows());
    await settle();
    const order = [
      one('header [title="spur-board"]'),
      trigger(),
      one('[role="tablist"][aria-label="Flow"]'),
      one('input[aria-label="Filter tasks"]'),
      one('[title="Live updates"]'),
      button('inbox'),
    ];
    for (const [index, element] of order.slice(1).entries())
      expect(
        order[index]?.compareDocumentPosition(element) ?? 0,
        `${String(index)} before ${String(index + 1)}`,
      ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(all('[role="tab"]').map((item) => item.textContent)).toEqual(['Dev', 'Reviews']);
    // No request waits, so the Reviews tab carries no count.
    expect(tab('Reviews').getAttribute('aria-label')).toBeNull();
    expect(one('header').textContent).not.toContain('dispatcher');
  });

  it('one flow: no tabs, and a stale ?flow=reviews shows Dev without a rewrite', async () => {
    history.replaceState(null, '', '/?flow=reviews');
    mount(daemon());
    await settle();
    expect(tablist()).toBeNull();
    expect(panels()).toEqual([]);
    expect(links().length).toBeGreaterThan(0);
    expect(container().textContent).not.toContain(TITLE);
    expect(location.search).toBe('?flow=reviews');
  });

  it('reviews panel: the empty state, no cards, no skeletons and no count', async () => {
    mount(withTwoFlows());
    await settle();
    press(tab('Reviews'), 'click');
    const [panel] = panels();
    expect(panel?.textContent).toContain(TITLE);
    expect(panel?.textContent).toContain(TEXT);
    expect(links()).toEqual([]);
    expect(all('[data-skeleton]')).toEqual([]);
    expect(tab('Reviews').getAttribute('aria-label')).toBeNull();
  });

  it('a reviews task gives no Dev card and no unknown columns; Reviews shows it', async () => {
    const d = withTwoFlows();
    d.routes['status.get'] = () =>
      Promise.resolve(
        envelope(
          status([row('ex/repo#7', 'dev'), row('o/r#12', 'agent-review', { ticket: null })]),
        ),
      );
    d.routes['columns.describe'] = () => Promise.resolve(envelope(describeAnswer()));
    mount(d);
    await settle();
    expect(links().map((link) => link.title)).toContain('ex/repo#7');
    expect(links().map((link) => link.title)).not.toContain('o/r#12');
    expect(container().textContent).not.toContain('#12');
    expect(container().textContent).not.toContain('unknown columns');
    press(tab('Reviews'), 'click');
    expect(panels()[0]?.textContent).not.toContain(TITLE);
    // The card and, beside it, its number's link to the pull request.
    expect(links().map((link) => link.title)).toEqual(['o/r#12', 'Open o/r#12 on GitHub']);
  });

  it('only reviews tasks: the Dev tab shows its empty state', async () => {
    const d = withTwoFlows();
    d.routes['status.get'] = () =>
      Promise.resolve(envelope(status([row('o/r#12', 'agent-review', { ticket: null })])));
    mount(d);
    await settle();
    expect(panels()[0]?.textContent).toContain('No tasks in a yet');
    expect(container().textContent).not.toContain('unknown columns');
  });

  it('a reviews task in Done gives no Dev card', async () => {
    const d = withTwoFlows();
    d.routes['status.get'] = () =>
      Promise.resolve(
        envelope(
          status([
            row('ex/repo#7', 'done'),
            row('o/r#12', 'done', { ticket: null, flow: 'reviews', doneReason: 'merged' }),
          ]),
        ),
      );
    mount(d);
    await settle();
    expect(links().map((link) => link.title)).toContain('ex/repo#7');
    expect(links().map((link) => link.title)).not.toContain('o/r#12');
    expect(container().textContent).not.toContain('#12');
  });

  it('only reviews tasks in Done: the Dev tab shows its empty state', async () => {
    const d = withTwoFlows();
    d.routes['status.get'] = () =>
      Promise.resolve(
        envelope(
          status([row('o/r#12', 'done', { ticket: null, flow: 'reviews', doneReason: 'closed' })]),
        ),
      );
    mount(d);
    await settle();
    expect(panels()[0]?.textContent).toContain('No tasks in a yet');
    expect(links()).toEqual([]);
  });

  it('reviews panel while status.get is pending: skeletons and aria-busy', async () => {
    history.replaceState(null, '', '/?flow=reviews');
    const d = withTwoFlows();
    d.routes['status.get'] = never;
    mount(d);
    await settle();
    expect(tab('Reviews').getAttribute('aria-selected')).toBe('true');
    expect(panels()[0]?.textContent).not.toContain(TITLE);
    expect(all('[data-skeleton]')).toHaveLength(4);
    expect(one('main').getAttribute('aria-busy')).toBe('true');
  });

  it('reviews panel after status.get failed: the error banner and no empty state', async () => {
    history.replaceState(null, '', '/?flow=reviews');
    const d = withTwoFlows();
    d.routes['status.get'] = failure;
    mount(d);
    await settle();
    expect(panels()[0]?.textContent).toBe('');
    const alert = banners().find((banner) => banner.getAttribute('role') === 'alert');
    expect(alert?.textContent).toContain('does not answer');
  });

  it('no tabs while config.get has failed', async () => {
    history.replaceState(null, '', '/?flow=reviews');
    const d = withTwoFlows();
    d.routes['config.get'] = failure;
    mount(d);
    await settle();
    expect(tablist()).toBeNull();
    expect(panels()).toEqual([]);
  });

  it('flow in the URL and Back; the inbox keeps the flow', async () => {
    const storage = mount(withTwoFlows());
    await settle();
    expect(tab('Dev').getAttribute('aria-selected')).toBe('true');
    press(tab('Reviews'), 'click');
    expect(location.search).toBe('?flow=reviews');
    expect(tab('Reviews').getAttribute('aria-selected')).toBe('true');
    expect(panels()[0]?.getAttribute('aria-labelledby')).toBe(tab('Reviews').id);
    expect(storage.get('board-project')).toBeUndefined();
    expect(trigger().textContent).toBe('a');

    pop('/');
    await settle();
    expect(tab('Dev').getAttribute('aria-selected')).toBe('true');
    expect(links().length).toBeGreaterThan(0);

    press(tab('Reviews'), 'click');
    press(button('inbox'), 'click');
    await settle();
    expect(location.search).toBe('?flow=reviews&open=inbox');
    const close = document.querySelector('[aria-label="Close"]');
    if (!close) throw new Error('no inbox close');
    press(close, 'click');
    await settle();
    expect(location.search).toBe('?flow=reviews');
    expect(tab('Reviews').getAttribute('aria-selected')).toBe('true');
  });

  it('Dev writes no flow param, and the shown tab pushes no entry', async () => {
    mount(withTwoFlows());
    await settle();
    press(tab('Reviews'), 'click');
    press(tab('Dev'), 'click');
    expect(location.search).toBe('');
    const pushed = vi.spyOn(history, 'pushState');
    press(tab('Dev'), 'click');
    expect(pushed).not.toHaveBeenCalled();
    pushed.mockRestore();
  });

  it('leaving for a one-flow project drops the flow without a history entry', async () => {
    mount(withTwoFlows());
    await settle();
    press(tab('Reviews'), 'click');
    expect(location.search).toBe('?flow=reviews');
    const pushed = vi.spyOn(history, 'pushState');
    press(trigger(), 'click');
    press(button('b · Dev'), 'click');
    await settle();
    expect(location.search).toBe('');
    expect(pushed).not.toHaveBeenCalled();
    expect(tablist()).toBeNull();
    press(trigger(), 'click');
    press(button('a · Dev, Reviews'), 'click');
    await settle();
    expect(tab('Dev').getAttribute('aria-selected')).toBe('true');
    expect(location.search).toBe('');
    expect(pushed).not.toHaveBeenCalled();
    pushed.mockRestore();
  });

  it('a System block from the inbox keeps the flow: its project is not a configured one', async () => {
    const d = withTwoFlows();
    const system = inbox(1);
    d.routes['inbox.operator'] = () =>
      Promise.resolve(
        envelope({
          ...system,
          items: system.items.map((item) => ({ ...item, project: '_board' })),
        }),
      );
    const storage = mount(d);
    await settle();
    press(tab('Reviews'), 'click');
    press(button('inbox'), 'click');
    await settle();
    const row = document.querySelector('[data-inbox-id="B1"]');
    if (!row) throw new Error('no inbox row');
    press(row, 'click');
    await settle();
    expect(location.search).toBe('?flow=reviews&open=block%3AB1');
    const closes = () => [...document.querySelectorAll('[role="dialog"] [aria-label="Close"]')];
    const last = closes().at(-1);
    if (!last) throw new Error('no block close');
    press(last, 'click');
    await settle();
    expect(location.search).toBe('?flow=reviews&open=inbox');
    const close = closes().at(-1);
    if (!close) throw new Error('no inbox close');
    press(close, 'click');
    await settle();
    expect(location.search).toBe('?flow=reviews');
    expect(tab('Reviews').getAttribute('aria-selected')).toBe('true');
    expect(storage.get('board-project')).toBeUndefined();
  });

  it('deep link waits for the config', async () => {
    history.replaceState(null, '', '/?flow=reviews');
    const d = withTwoFlows();
    const held = deferred();
    d.routes['config.get'] = () => held.promise;
    mount(d);
    await settle();
    expect(tablist()).toBeNull();
    expect(one('main').getAttribute('aria-busy')).toBe('true');
    expect(all('[data-skeleton]')).toHaveLength(4);
    held.resolve(envelope(twoFlows()));
    await settle();
    expect(tab('Reviews').getAttribute('aria-selected')).toBe('true');
    expect(panels()[0]?.textContent).toContain(TITLE);
    expect(location.search).toBe('?flow=reviews');
  });

  it.each([
    ['shadow', 'shadow'],
    ['on', 'shadow'],
  ] as const)('shadow line per flow: dev %s, reviews %s', async (dev, reviews) => {
    mount(withTwoFlows(dev, reviews));
    await settle();
    const texts = () => banners().map((banner) => banner.textContent);
    expect(texts()).toEqual(dev === 'shadow' ? [DEV_SHADOW] : []);
    press(tab('Reviews'), 'click');
    expect(texts()).toEqual([REVIEWS_SHADOW]);
  });

  it('switcher names the flows of each project in a quiet item', async () => {
    mount(withTwoFlows());
    await settle();
    press(trigger(), 'click');
    const items = all('header li');
    expect(items.map((item) => item.textContent)).toEqual(['a · Dev, Reviews', 'b · Dev']);
    for (const item of items) expect(item.classList).toContain(quiet);
    // The trigger still reads the project id alone.
    expect(trigger().textContent).toBe('a');
  });

  it('keyboard: one Tab stop on the selected tab, which controls the panel', async () => {
    mount(withTwoFlows());
    await settle();
    expect(tab('Dev').tabIndex).toBe(0);
    expect(tab('Reviews').tabIndex).toBe(-1);
    const [panel] = panels();
    expect(tab('Dev').getAttribute('aria-controls')).toBe(panel?.id);
    expect(panel?.getAttribute('aria-labelledby')).toBe(tab('Dev').id);
    press(tab('Dev'), 'keydown', { key: 'ArrowRight' });
    await settle();
    expect(tab('Reviews').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tab('Reviews'));
    expect(location.search).toBe('?flow=reviews');
  });
});
