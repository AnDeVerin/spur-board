// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { block, comment, daemon, envelope, taskGet } from './board-fixtures.ts';
import { mount, mountEachTest, one, press, settle } from './board-harness.ts';

mountEachTest();
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const TOP = 50;
const HEADER = 30;
const FORM = 80;
const ITEM = 100;
const SHOW_ALL = 20;

const inDialog = (selector: string) => {
  const found = document.querySelector<HTMLElement>(`[role="dialog"] ${selector}`);
  if (!found) throw new Error(`no ${selector}`);
  return found;
};
const scroller = () => inDialog('> [tabindex="0"]');
const item = (id: string) => {
  const found = [...document.querySelectorAll('[role="dialog"] article')].find((article) =>
    [article.querySelector('strong')?.textContent, article.textContent.split(' · ')[0]].includes(
      id,
    ),
  );
  if (!found) throw new Error(`no item ${id}`);
  return found;
};
const sticky = (element: Element) => (element as HTMLElement).style.position === 'sticky';

/** happy-dom has no layout: elements stack, with fixed heights for headers, items and the form. */
function height(element: Element): number {
  if (element.hasAttribute('hidden')) return 0;
  if (sticky(element)) return HEADER;
  if (element.matches('form')) return FORM;
  if (element.matches('article'))
    return ITEM + (element.textContent.includes('… Show all') ? SHOW_ALL : 0);
  if (element.children.length === 0) return 10;
  return [...element.children].reduce((sum, child) => sum + height(child), 0);
}
function naturalTop(element: Element): number {
  if (element === scroller()) return TOP;
  const parent = element.parentElement;
  if (!parent) return 0;
  let top = naturalTop(parent) - (parent === scroller() ? parent.scrollTop : 0);
  for (const child of parent.children) {
    if (child === element) break;
    top += height(child);
  }
  return top;
}
function stubLayout() {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const top = sticky(this) ? Math.max(naturalTop(this), TOP) : naturalTop(this);
    return new DOMRect(0, top, 100, height(this));
  });
}
const y = (element: Element) => element.getBoundingClientRect().top;

const at = (minute: number) => ({ at: `2026-11-15T13:${String(minute)}:00.000Z` });
const closed = { state: 'unblocked', outcome: 'done', answeredVia: 'web' };
const open = [block({ id: 'B12', ...at(12) }), block({ id: 'B13', ...at(13) })];
const shut = [
  block({ id: 'B10', ...closed, ...at(10) }),
  block({ id: 'B11', ...closed, ...at(11) }),
];
const comments = [
  comment({ id: 'C1', ...at(21) }),
  comment({ id: 'C2', ...at(22) }),
  comment({ id: 'C3', ...at(23) }),
];
const newOpen = block({ id: 'B20', ...at(50) });
const newShut = block({ id: 'B21', ...closed, ...at(51) });
const newComment = comment({ id: 'C9', ...at(52) });
const before = { blocks: [...shut, ...open], comments };

/** Opens the task, then scrolls `target` to `past` pixels above the stuck header's lower edge. */
async function reading(target: () => Element, past: number, native = false, start = before) {
  vi.stubGlobal('CSS', { supports: () => native });
  stubLayout();
  const d = daemon();
  d.routes['task.get'] = () => Promise.resolve(envelope(taskGet(start)));
  mount(d, {}, () => Date.parse('2026-11-15T14:00:00.000Z'));
  await settle();
  press(one('main a[title="ex/repo#7"]'), 'click');
  await settle();
  scroller().style.overflowY = 'auto';
  for (const header of document.querySelectorAll<HTMLElement>('[role="dialog"] section > [title]'))
    header.style.position = 'sticky';
  scroller().scrollTop = naturalTop(target()) - TOP - HEADER + past;
  return async (after: Record<string, unknown>) => {
    d.routes['task.get'] = () => Promise.resolve(envelope(taskGet({ ...start, ...after })));
    d.send('event: reset\ndata: {}\n\n');
    await settle();
  };
}

describe('reading place without native scroll anchoring', () => {
  it.each([
    { name: 'a comment arrives', read: 'C2', after: { comments: [...comments, newComment] } },
    {
      name: 'a comment arrives with the form just under the stuck header',
      read: 'C3',
      past: 0,
      after: { comments: [...comments, newComment] },
    },
    {
      name: 'an open block arrives',
      read: 'B12',
      after: { blocks: [...before.blocks, newOpen] },
    },
    {
      name: 'an open block arrives while a closed one is read',
      read: 'B10',
      after: { blocks: [...before.blocks, newOpen] },
    },
    {
      name: 'a closed block arrives and drops its Show all after it is measured',
      read: 'B10',
      after: { blocks: [...before.blocks, newShut] },
    },
    {
      name: 'several items arrive in one re-read',
      read: 'C1',
      after: {
        blocks: [...before.blocks, newOpen, newShut],
        comments: [...comments, newComment],
      },
    },
    {
      name: 'a block arrives with only the end of Blocks left above Comments',
      read: 'C3',
      past: -100,
      after: { blocks: [...before.blocks, newOpen] },
    },
    {
      name: 'the first block replaces an empty line cut by the stuck header',
      read: 'C3',
      past: -115,
      start: { ...before, blocks: [] },
      after: { blocks: [newOpen] },
    },
    {
      name: 'an open block above closes and goes below',
      read: 'B12',
      after: { blocks: [...shut, open[0], block({ id: 'B13', ...closed, ...at(13) })] },
    },
  ])('$name: $read stays at the same y', async ({ read, past = 10, start, after }) => {
    const reread = await reading(() => item(read), past, false, start);
    const node = item(read);
    const place = y(node);
    const { scrollTop } = scroller();
    await reread(after);
    expect(item(read)).toBe(node);
    expect(y(node)).toBe(place);
    expect(scroller().scrollTop).not.toBe(scrollTop);
  });

  const arrivals = { blocks: [...before.blocks, newOpen], comments: [...comments, newComment] };
  it.each([
    {
      name: 'the browser anchors by itself',
      target: () => item('C2'),
      native: true,
      after: arrivals,
    },
    {
      name: 'the form is in view',
      target: () => inDialog('section > div > div > div:has(> form)'),
      after: { comments: arrivals.comments },
    },
    {
      name: 'the lists are below the top of the view',
      target: () => inDialog('section'),
      after: arrivals,
    },
    {
      name: 'the first block replaces an empty line wholly in view',
      target: () => item('C3'),
      past: -120,
      start: { ...before, blocks: [] },
      after: { blocks: [newOpen] },
    },
    {
      name: 'the block being read closes and changes its group',
      target: () => item('B13'),
      after: { blocks: [...shut, open[0], block({ id: 'B13', ...closed, ...at(13) })] },
    },
  ])('$name: scrollTop does not change', async ({ target, past = 40, native, start, after }) => {
    const reread = await reading(target, past, native, start);
    const { scrollTop } = scroller();
    expect(scrollTop).toBeGreaterThan(0);
    await reread(after);
    expect(scroller().scrollTop).toBe(scrollTop);
  });

  it('at scrollTop 0 an arriving item pushes the rest down', async () => {
    const reread = await reading(() => item('B13'), 0);
    scroller().scrollTop = 0;
    const place = y(item('B13'));
    await reread(arrivals);
    expect(scroller().scrollTop).toBe(0);
    expect(y(item('B13'))).toBe(place + ITEM);
  });
});
