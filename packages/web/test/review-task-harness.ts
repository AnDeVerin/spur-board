import { act } from 'react';
import { vi } from 'vitest';
import { envelope, hello, type Daemon } from './board-fixtures.ts';
import { mount, mounted, press, remount, settle } from './board-harness.ts';
import type { UpdateOptions } from '../src/board/update.ts';
import { NOW, request, requestGet, reviewsDaemon } from './reviews-fixtures.ts';

// The open task view of request #12, for a happy-dom test file that fakes the timers.

export const KEY = 'ex/repo#12';

export const dialog = () => {
  const found = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!found) throw new Error('no task view');
  return found;
};
export const said = () => dialog().textContent;
export const buttons = (label: string) =>
  [...dialog().querySelectorAll('button')].filter((item) => item.textContent === label);
export const button = (label: string) => {
  const [found] = buttons(label);
  if (!found) throw new Error(`no ${label} button`);
  return found;
};
export const group = () => {
  const found = dialog().querySelector<HTMLElement>('[role="group"][aria-label="Actions"]');
  if (!found) throw new Error('no actions');
  return found;
};
export const section = (title: string) =>
  [...dialog().querySelectorAll('section')].find(
    (item) => item.querySelector('[id$="-title"]')?.textContent === title,
  );
export const tabNames = () =>
  [...dialog().querySelectorAll('[role="tab"]')].map((t) => t.textContent);
export const describedBy = (element: Element) =>
  document.getElementById(element.getAttribute('aria-describedby') ?? '')?.textContent.trim();
export const statusLine = () => group().querySelector('p[role="status"]')?.textContent;
export const form = () => group().querySelector('form');
export const area = () => {
  const found = group().querySelector('textarea');
  if (!found) throw new Error('no reason field');
  return found;
};
export const type = (text: string) => {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
      area(),
      text,
    );
    area().dispatchEvent(new Event('input', { bubbles: true }));
  });
};
export const click = async (label: string) => {
  const target = button(label);
  act(() => {
    target.focus();
  });
  press(target, 'click');
  await settle();
};
/** Escape on the focused element, as a browser sends it. */
export const escape = async (init: Record<string, unknown> = {}) => {
  press(document.activeElement ?? document.body, 'keydown', {
    key: 'Escape',
    cancelable: true,
    ...init,
  });
  await settle();
};

/**
 * Opens request #12 by its link; `rows` are the status rows, the request itself by default.
 * `reload` is the same page loaded again, with the session storage of `update`.
 */
export async function open(
  answer: unknown = requestGet('author'),
  rows: ReturnType<typeof request>[] = [request(12, 'author')],
  setup: (d: Daemon) => void = () => undefined,
  update?: UpdateOptions,
) {
  history.replaceState(null, '', `/?flow=reviews&open=${encodeURIComponent(KEY)}`);
  const d = reviewsDaemon({ rows, figures: [0, 0] });
  d.routes['task.get'] = () => Promise.resolve(envelope(answer));
  setup(d);
  const writes: { op: string; input: unknown; key: unknown }[] = [];
  const fetcher: typeof fetch = (url, init) => {
    const op = (url instanceof Request ? url.url : url.toString()).replace('/v1/ops/', '');
    if (op.startsWith('review.'))
      writes.push({
        op,
        ...(JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
          input: unknown;
          key: unknown;
        }),
      });
    return d.fetcher(url, init);
  };
  const load = async () => {
    mount({ ...d, fetcher }, {}, () => NOW, update);
    await settle();
  };
  await load();
  const reload = async () => {
    mounted().stop();
    remount();
    await load();
    d.send(hello);
    await settle();
  };
  return { d, writes, reload };
}
/** The stream names the task; both reads run after the client's 400 ms debounce. */
export async function invalidate(d: Daemon) {
  d.send(`event: invalidate\ndata: {"projects":["a"],"tasks":["${KEY}"]}\n\n`);
  await settle();
  await act(() => vi.advanceTimersByTimeAsync(400));
  await settle();
}
