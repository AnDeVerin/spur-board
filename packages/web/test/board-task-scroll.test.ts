// @vitest-environment happy-dom
import { createElement, type ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { block, comment, daemon, envelope, never, parsedTask, taskGet } from './board-fixtures.ts';
import { createBoardData } from '../src/board/data.ts';
import { TaskView } from '../src/board/TaskView.tsx';
import taskStyles from '../src/board/TaskView.module.css';
import { mount, mountEachTest, one, press, renderInto, settle } from './board-harness.ts';

mountEachTest();
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// The px of the real styles, with small heights for the parts that depend on text.
const TOP = 50;
const HEADER = 32;
const FORM = 40;
const ITEM = 40;
const SHOW_ALL = 20;
const GAP = 12;
const PADDING = { body: [8, 16], form: [8, 8], none: [0, 0] } as const;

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

/** A section body and the box around the comment form are padded. */
const padding = (element: Element) =>
  PADDING[
    element.parentElement?.localName === 'section'
      ? 'body'
      : element.firstElementChild?.localName === 'form'
        ? 'form'
        : 'none'
  ];
/** Blocks are spaced boxes; comments touch. */
const gap = (element: Element) => (element.classList.contains(taskStyles.blocks ?? '') ? GAP : 0);

/**
 * happy-dom has no layout: elements stack, with fixed heights for headers, items and the form, the
 * paddings and gaps above, and section headers that stick until their section ends.
 */
function height(element: Element): number {
  if (element.hasAttribute('hidden')) return 0;
  if (sticky(element)) return HEADER;
  if (element.matches('form')) return FORM;
  if (element.matches('article'))
    return ITEM + (element.textContent.includes('… Show all') ? SHOW_ALL : 0);
  const { children } = element;
  if (children.length === 0) return 10;
  const [above, below] = padding(element);
  return [...children].reduce(
    (sum, child) => sum + height(child),
    above + below + gap(element) * (children.length - 1),
  );
}
/** Offsets from the top of the panel content, laid out again when its text changes. */
const offsets = new Map<Element, number>();
let laidOut = '';
function offset(element: Element): number {
  const text = scroller().textContent;
  if (text !== laidOut) {
    offsets.clear();
    place(scroller(), 0);
    laidOut = text;
  }
  const own = offsets.get(element);
  if (own !== undefined) return own;
  // happy-dom hands out a form as a proxy or as itself, so it is found by its box.
  if (element.localName === 'form' && element.parentElement)
    return offset(element.parentElement) + padding(element.parentElement)[0];
  throw new Error(`no place for ${element.outerHTML.slice(0, 80)}`);
}
function place(element: Element, at: number): void {
  offsets.set(element, at);
  let top = at + padding(element)[0];
  for (const child of element.children) {
    place(child, top);
    top += height(child) + gap(element);
  }
}
const naturalTop = (element: Element) =>
  TOP + (element === scroller() ? 0 : offset(element) - scroller().scrollTop);
function stubLayout() {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const own = height(this);
    let top = naturalTop(this);
    const section = this.parentElement;
    if (sticky(this) && section) top = Math.min(Math.max(top, TOP), top + height(section) - HEADER);
    return new DOMRect(0, top, 100, own);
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

/** The styles the component reads, which happy-dom does not get from the stylesheets. */
function styleScroll() {
  scroller().style.overflowY = 'auto';
  for (const header of document.querySelectorAll<HTMLElement>('[role="dialog"] section > [title]'))
    header.style.position = 'sticky';
  laidOut = '';
}

/** The task view alone, for many re-reads: `show` renders it with another `task.get` answer. */
async function taskView(start: Record<string, unknown>) {
  vi.stubGlobal('CSS', { supports: () => false });
  stubLayout();
  const data = createBoardData({
    fetch: never,
    storage: () => ({ getItem: () => null, setItem: () => undefined }),
    now: () => 0,
  });
  const props: Omit<ComponentProps<typeof TaskView>, 'task'> = {
    history: undefined,
    title: { state: 'none' },
    row: undefined,
    columns: [],
    spurUiOrigin: null,
    ticketBrowseBase: null,
    now: Date.parse('2026-11-15T14:00:00.000Z'),
    statusReadAt: undefined,
    offline: false,
    config: undefined,
    unavailable: undefined,
    moveIntent: data.moveIntent,
    moveUnavailable: undefined,
    notice: null,
    answerIntent: data.answerIntent,
    followUpIntent: data.followUpIntent,
    commentIntent: data.commentIntent,
    submitTurnIntent: data.submitTurnIntent,
    returnTurnIntent: data.returnTurnIntent,
    endWaitIntent: data.endWaitIntent,
    takeOverIntent: data.takeOverIntent,
    roundAsks: data.roundAsks,
    reviewUnavailable: undefined,
    described: undefined,
    drafts: data.drafts,
    refreshTask: data.refreshTask,
    sections: { get: (_, fallback) => fallback, set: () => undefined },
    onClose: () => undefined,
    onRetry: () => undefined,
    onHistory: () => undefined,
    onRetryHistory: () => undefined,
  };
  const show = async (answer: Record<string, unknown>) => {
    const value = parsedTask({}, answer);
    await renderInto(
      createElement(TaskView, {
        ...props,
        task: { key: value.task.key, state: 'ready', value, retrying: false },
      }),
    );
  };
  await show(start);
  styleScroll();
  return show;
}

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
  styleScroll();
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
      name: 'an open block arrives with the first one wholly in view under the stuck header',
      read: 'B13',
      past: -5,
      after: { blocks: [...before.blocks, newOpen] },
    },
    {
      name: 'a block arrives with only the end of Blocks left above Comments',
      read: 'C3',
      past: -84,
      after: { blocks: [...before.blocks, newOpen] },
    },
    {
      name: 'the first block replaces an empty line cut by the stuck header',
      read: 'C3',
      past: -117,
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
      past: -122,
      start: { ...before, blocks: [] },
      after: { blocks: [newOpen] },
    },
    {
      name: 'the block being read closes and changes its group',
      target: () => item('B13'),
      after: { blocks: [...shut, open[0], block({ id: 'B13', ...closed, ...at(13) })] },
    },
    {
      name: 'the block being read closes while it is wholly in view under the stuck header',
      target: () => item('B13'),
      past: -5,
      after: { blocks: [...shut, open[0], block({ id: 'B13', ...closed, ...at(13) })] },
    },
  ])('$name: scrollTop does not change', async ({ target, past = 20, native, start, after }) => {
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
    expect(y(item('B13'))).toBe(place + ITEM + GAP);
  });

  /** The Blocks and Comments sections, and what a reader reads in each, in screen order. */
  const lists = () =>
    [...document.querySelectorAll('[role="dialog"] section')].slice(-2).map((section) => ({
      section,
      items: [
        ...section.querySelectorAll(
          `article, .${taskStyles.item ?? ''} > form, p.${taskStyles.empty ?? ''}`,
        ),
      ].filter((found) => found.parentElement?.closest('article') === null),
    }));
  /**
   * What has to stay in place at the current offset, by the first of the two sections with a part
   * in view:
   * - not cut by the panel edge: the section itself. Its header does not stick, so an item that
   *   arrives inside it arrives in view, and only one that arrives above it is corrected;
   * - cut: its first item with a part below the stuck header, also when that item is wholly in
   *   view and only the padding or the gap above it lies under the header;
   * - cut, with only its bottom padding left: the next section decides.
   */
  function kept(): { target: Element; next?: Element | undefined; whole: boolean } {
    const [blocks, below] = lists();
    for (const list of [blocks, below]) {
      if (!list) break;
      if (y(list.section) >= TOP) return { target: list.section, whole: true };
      const header = list.section.firstElementChild?.getBoundingClientRect().bottom ?? TOP;
      const target = list.items.find((found) => found.getBoundingClientRect().bottom > header);
      if (target) return { target, next: below?.section, whole: y(target) >= header };
    }
    throw new Error('nothing in view');
  }

  const starts = [
    { start: before, from: 'blocks' },
    { start: { ...before, blocks: [] }, from: 'no blocks' },
  ];
  it.each(
    starts.flatMap(({ start, from }) =>
      [
        { arrival: 'a comment', after: { comments: arrivals.comments } },
        { arrival: 'an open block', after: { blocks: [...start.blocks, newOpen] } },
        { arrival: 'a closed block', after: { blocks: [...start.blocks, newShut] } },
        {
          arrival: 'an open block and a comment',
          after: { blocks: [...start.blocks, newOpen], comments: arrivals.comments },
        },
      ].map((row) => ({ ...row, start, from })),
    ),
  )(
    'every offset, $arrival on a task with $from: what is read stays at the same y',
    async ({ start, after }) => {
      const show = await taskView(start);
      const end = naturalTop(item('C1')) + scroller().scrollTop - TOP;
      const wrong: string[] = [];
      for (let offset = 0; offset <= end; offset++) {
        scroller().scrollTop = offset;
        const { target, next, whole } = kept();
        const tops = new Map([target, ...(next ? [next] : [])].map((found) => [found, y(found)]));
        await show({ ...start, ...after });
        // The first block replaces the empty line: cut by the header, the next section stays; in
        // view, the block arrives in view and `scrollTop` stays.
        const held = target.isConnected ? target : whole ? undefined : next;
        const moved = held ? y(held) - (tops.get(held) ?? NaN) : scroller().scrollTop - offset;
        if (moved !== 0) wrong.push(`${String(offset)}: ${String(moved)}`);
        await show(start);
      }
      expect(wrong).toEqual([]);
    },
    60_000,
  );
});
