// @vitest-environment happy-dom
// A session provider's button and box stay in place when the source turns ok again, so closing
// the panel it opened returns focus to it; the bar marks the version for the narrow rule only
// while it has a provider button.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import styles from '../src/board/StatusBar.module.css';
import {
  daemon,
  envelope,
  failure,
  HEALTHY,
  hello,
  polled,
  PR,
  SLACK_UP,
  status,
} from './board-fixtures.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  container.id = 'root';
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => {
    root.unmount();
  });
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  history.replaceState(null, '', '/');
});

async function settle() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
  });
}
const PROVIDER = 'sessions:provider';
const provider = (extra: Record<string, unknown> = {}) =>
  polled(PROVIDER, { project: null, ...extra });
const board = (source: Record<string, unknown>) =>
  status(undefined, [polled('spur'), source, polled(PR)], {
    services: HEALTHY,
    transport: [SLACK_UP],
  });
const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('footer button')];
const button = (name: string) => {
  const found = buttons().find((item) => item.getAttribute('aria-label')?.split(':')[0] === name);
  if (!found) throw new Error(`no bar button ${name}`);
  return found;
};
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');

it('keeps the provider button and box when the source turns ok', async () => {
  const d = daemon();
  const blind = provider({ blindReason: 'stale', stale: true, healthySince: null });
  d.routes['status.get'] = () => Promise.resolve(envelope(board(blind)));
  vi.stubGlobal('fetch', d.fetcher);
  act(() => {
    root.render(createElement(App));
  });
  d.send(hello);
  await settle();
  const opener = button('provider');
  expect(opener.getAttribute('aria-label')).toBe('provider: blind: stale');
  act(() => {
    opener.focus();
    opener.click();
  });
  await settle();
  const before = dialog()?.querySelector(`[data-box="${PROVIDER}"]`);
  expect(before).not.toBeNull();
  const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView');
  const calls = scrolled.mock.calls.length;
  d.routes['status.get'] = () => Promise.resolve(envelope(board(provider())));
  d.send('event: status\ndata: {}\n\n');
  await settle();
  expect(button('provider')).toBe(opener);
  expect(opener.getAttribute('aria-label')).toBe('provider: polling');
  const after = dialog()?.querySelector(`[data-box="${PROVIDER}"]`);
  expect(after).toBe(before);
  expect(after?.textContent).toContain('polling');
  expect(scrolled.mock.calls.length).toBe(calls);
  act(() => {
    dialog()?.querySelector<HTMLElement>('[aria-label="Close"]')?.click();
  });
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it('marks the version for the narrow rule only while the bar has a provider button', async () => {
  const d = daemon();
  const plain = status(undefined, [polled('spur'), polled(PR)], {
    services: HEALTHY,
    transport: [SLACK_UP],
  });
  d.routes['status.get'] = () => Promise.resolve(envelope(plain));
  vi.stubGlobal('fetch', d.fetcher);
  act(() => {
    root.render(createElement(App));
  });
  d.send(hello);
  await settle();
  const version = () => container.querySelector('footer')?.lastElementChild;
  expect(version()?.textContent).toMatch(/^board /);
  expect(version()?.hasAttribute('class')).toBe(false);
  d.routes['status.get'] = () => Promise.resolve(envelope(board(provider())));
  d.send('event: status\ndata: {}\n\n');
  await settle();
  expect(button('provider').getAttribute('aria-label')).toBe('provider: polling');
  expect(version()?.textContent).toMatch(/^board /);
  expect(version()?.classList.contains(styles.version ?? 'missing')).toBe(true);
  d.routes['status.get'] = failure;
  d.send('event: status\ndata: {}\n\n');
  await settle();
  expect(button('provider').getAttribute('aria-label')).toBe('provider: unknown');
  expect(version()?.classList.contains(styles.version ?? 'missing')).toBe(true);
});
