// @vitest-environment happy-dom
// A session provider's button leaves the bar once the source is ok again. Closing the panel it
// opened then returns focus to the services trigger, since the opener is gone.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import {
  daemon,
  envelope,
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

it('returns focus to the services trigger after the provider button that opened it goes', async () => {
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
  expect(dialog()?.querySelector(`[data-box="${PROVIDER}"]`)).not.toBeNull();
  d.routes['status.get'] = () => Promise.resolve(envelope(board(provider())));
  d.send('event: status\ndata: {}\n\n');
  await settle();
  expect(buttons().some((item) => item.getAttribute('aria-label')?.startsWith('provider'))).toBe(
    false,
  );
  act(() => {
    dialog()?.querySelector<HTMLElement>('[aria-label="Close"]')?.click();
  });
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(button('services'));
});
