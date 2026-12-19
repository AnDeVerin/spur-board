// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  block,
  comment,
  daemon,
  deferred,
  envelope,
  historyEvent,
  problem,
  taskGet,
  taskHistory,
} from './board-fixtures.ts';
import taskStyles from '../src/board/TaskView.module.css';
import { mount, mounted, mountEachTest, one, press, settle } from './board-harness.ts';

mountEachTest();
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// The px of the real styles, with small heights for the parts that depend on text.
const TOP = 50;
const VIEW = 200;
const HEADER = 32;
const FORM = 40;
const FIELD = 20;
const REPLY = 30;
const ITEM = 40;
const SHOW_ALL = 20;
const GAP = 12;
const PADDING = { body: [8, 16], form: [8, 8], none: [0, 0] } as const;

const scroller = () => {
  const found = document.querySelector<HTMLElement>('[role="dialog"] > [tabindex="0"]');
  if (!found) throw new Error('no panel body');
  return found;
};
/**
 * A section by its title, the comment form, a block or comment by its id, the first Why row, or the
 * text field of one of these (`B13 field`).
 */
const part = (name: string): Element => {
  if (name.endsWith(' field')) {
    const field = part(name.slice(0, -6)).querySelector('textarea');
    if (!field) throw new Error(`no ${name}`);
    return field;
  }
  const found =
    name === 'form'
      ? [...scroller().querySelectorAll('form')].at(-1)
      : name === 'a Why row'
        ? part('Why it is here').querySelector('[data-status]')
        : [...scroller().querySelectorAll('section, article')].find((element) =>
            element.localName === 'section'
              ? element.firstElementChild?.textContent.startsWith(name)
              : element.querySelector('strong')?.textContent === name ||
                element.textContent.startsWith(`${name} · `),
          );
  if (!found) throw new Error(`no ${name}`);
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
    return (
      ITEM +
      (element.textContent.includes('… Show all') ? SHOW_ALL : 0) +
      REPLY * element.querySelectorAll(`:not([hidden]) > .${taskStyles.reply ?? ''}`).length
    );
  const { children } = element;
  if (children.length === 0) return 10;
  const [above, below] = padding(element);
  return [...children].reduce(
    (sum, child) => sum + height(child),
    above + below + gap(element) * (children.length - 1),
  );
}
function naturalTop(element: Element): number {
  if (element === scroller()) return TOP;
  const parent = element.parentElement;
  if (!parent) return 0;
  let top = naturalTop(parent) + padding(parent)[0];
  if (parent === scroller()) top -= parent.scrollTop;
  for (const child of parent.children) {
    // happy-dom hands out a form as a proxy or as itself; the comment form is first in its box.
    if (child === element || child.localName === 'form') break;
    top += height(child) + gap(parent);
  }
  return top;
}
function stubLayout() {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.closest('[hidden]')) return new DOMRect();
    if (this === scroller()) return new DOMRect(0, TOP, 100, VIEW);
    // A block's field is at its end, under the replies; the comment field is first in its form.
    if (this.matches('textarea')) {
      const box = this.closest('article');
      const end = box && naturalTop(box) + height(box);
      return new DOMRect(0, end === null ? naturalTop(part('form')) : end - FIELD, 100, FIELD);
    }
    let top = naturalTop(this);
    const section = this.parentElement;
    if (sticky(this) && section) top = Math.min(Math.max(top, TOP), top + height(section) - HEADER);
    return new DOMRect(0, top, 100, height(this));
  });
}
/** The browser's `nearest`: no scroll for a part in view below the scroll padding. */
function stubScrollIntoView() {
  vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (
    this: Element,
    options,
  ) {
    expect(options).toEqual({ block: 'nearest' });
    const { top, bottom } = this.getBoundingClientRect();
    if (top < TOP + HEADER) scroller().scrollTop -= TOP + HEADER - top;
    else if (bottom > TOP + VIEW) scroller().scrollTop += bottom - TOP - VIEW;
  });
}
const y = (element: Element) => element.getBoundingClientRect().top;

const at = (minute: number) => ({ at: `2026-11-15T13:${String(minute)}:00.000Z` });
const closed = { state: 'unblocked', outcome: 'done', answeredVia: 'web' };
// On screen: B13 and B12 open, B11 and B10 closed; then the form, C3, C2 and C1.
const b12 = block({ id: 'B12', ...at(12) });
const shut = [
  block({ id: 'B10', ...closed, ...at(10) }),
  block({ id: 'B11', ...closed, ...at(11) }),
];
const blocks = [...shut, b12, block({ id: 'B13', ...at(13) })];
const comments = [
  comment({ id: 'C1', ...at(21) }),
  comment({ id: 'C2', ...at(22) }),
  comment({ id: 'C3', ...at(23) }),
];

const aBlock = { blocks: [...blocks, block({ id: 'B20', ...at(50) })] };
const aClosedBlock = { blocks: [...blocks, block({ id: 'B21', ...closed, ...at(51) })] };
const theFirstBlock = { blocks: [block({ id: 'B20', ...at(50) })] };
const aComment = { comments: [...comments, comment({ id: 'C9', ...at(52) })] };
const aLink = { links: [...taskGet().links, { kind: 'session', ref: 's2', role: 'worker' }] };
const aReplyTo = (id: string) => ({
  comments: [...comments, comment({ id: 'C9', block: id, ...at(52) })],
});
const b13Closes = { blocks: [...shut, b12, block({ id: 'B13', ...closed, ...at(13) })] };

/** Opens the task on a fake daemon that answers `start`. */
async function openTask(start: Record<string, unknown>, native = false) {
  vi.stubGlobal('CSS', { supports: () => native });
  stubLayout();
  const d = daemon();
  d.routes['task.get'] = () => Promise.resolve(envelope(taskGet(start)));
  mount(d, {}, () => Date.parse('2026-11-15T14:00:00.000Z'));
  await settle();
  press(one('main a[title="ex/repo#7"]'), 'click');
  await settle();
  // The styles the component reads, which happy-dom does not get from the stylesheets.
  scroller().style.overflowY = 'auto';
  for (const header of scroller().querySelectorAll<HTMLElement>('section > [title]'))
    header.style.position = 'sticky';
  return d;
}
/** Re-reads the task with `after`. */
const reread = async (
  d: Awaited<ReturnType<typeof openTask>>,
  start: Record<string, unknown>,
  after: Record<string, unknown>,
) => {
  d.routes['task.get'] = () => Promise.resolve(envelope(taskGet({ ...start, ...after })));
  d.send('event: reset\ndata: {}\n\n');
  await settle();
};
const tab = (name: string) => {
  const found = [...document.querySelectorAll('[role="tab"]')].find(
    (candidate) => candidate.textContent === name,
  );
  if (!found) throw new Error(`no ${name} tab`);
  return found;
};
/** Scrolls the panel until the part is `below` px under its top. */
const scrollTo = (name: string, below: number) => {
  scroller().scrollTop = y(part(name)) - TOP - below;
};

interface Row {
  /** Where the panel is scrolled to. */
  position: string;
  /** The part that sets the position, and its y below the top of the panel; none is the top. */
  to?: [string, number];
  arrival: string;
  after: Record<string, unknown>;
  /** The item that stays at the same y, or `scrollTop` when the panel must not scroll. */
  keeps: string;
  /** The blocks before the arrival; the four above when not given. */
  from?: unknown[];
  /** Instead of `keeps`, where the browser anchors what is outside Blocks and Comments. */
  nativeKeeps?: string;
}
const row = (
  position: string,
  to: Row['to'] | undefined,
  arrival: string,
  after: Row['after'],
  keeps: string,
  extra: Pick<Row, 'from' | 'nativeKeeps'> = {},
): Row => ({ position, ...(to ? { to } : {}), arrival, after, keeps, ...extra });

describe('reading place', () => {
  // An item at 22 is cut by a stuck header, which ends at 32.
  const positions = [
    row('the top, Blocks first', undefined, 'a block', aBlock, 'scrollTop'),
    row('the top, Blocks first', undefined, 'a comment', aComment, 'scrollTop'),
    row('Why in view above Blocks', ['Blocks', 60], 'a block', aBlock, 'scrollTop'),
    row('Blocks header before it sticks', ['Blocks', 10], 'a block', aBlock, 'B13'),
    row('Blocks header before it sticks', ['Blocks', 10], 'a comment', aComment, 'scrollTop'),
    row('Blocks header just stuck', ['Blocks', -3], 'a block', aBlock, 'B13'),
    row('Blocks header just stuck', ['Blocks', -3], 'a comment', aComment, 'scrollTop'),
    row('mid Blocks', ['B12', 22], 'a block', aBlock, 'B12'),
    row('mid Blocks', ['B12', 22], 'a comment', aComment, 'scrollTop'),
    // The new closed block loses its "Show all" in a second render, once it is measured.
    row('mid Blocks, a closed one', ['B10', 22], 'a closed block', aClosedBlock, 'B10'),
    row('only the end of Blocks left', ['Comments', 20], 'a block', aBlock, 'form'),
    row('Comments header before it sticks', ['Comments', 10], 'a comment', aComment, 'scrollTop'),
    row('Comments header just stuck', ['Comments', -3], 'a block', aBlock, 'form'),
    row('Comments header just stuck', ['Comments', -3], 'a comment', aComment, 'scrollTop'),
    row('the form cut', ['form', 22], 'a comment', aComment, 'scrollTop'),
    row('only the padding of the form left', ['C3', 36], 'a comment', aComment, 'C3'),
    row('mid Comments', ['C2', 22], 'a block', aBlock, 'C2'),
    row('mid Comments', ['C2', 22], 'a comment', aComment, 'C2'),
    row('mid Comments', ['C2', 22], 'both', { ...aBlock, ...aComment }, 'C2'),
    row(
      'Blocks header 20px below the edge, one open block',
      ['Blocks', 20],
      'a block',
      { blocks: [b12, block({ id: 'B20', ...at(50) })] },
      'B12',
      { from: [b12] },
    ),
    // Outside the two lists the browser corrects by itself where it can, so the panel must not.
    row('a Why row first', ['a Why row', 37], 'a link above it', aLink, 'a Why row', {
      nativeKeeps: 'scrollTop',
    }),
    row('mid Comments', ['C2', 22], 'a link above Why', aLink, 'C2'),
    row('the empty line cut', ['Comments', 53], 'the first block', theFirstBlock, 'form', {
      from: [],
    }),
    row('the empty line whole', ['Comments', 58], 'the first block', theFirstBlock, 'scrollTop', {
      from: [],
    }),
    row('B13 cut', ['B13', 22], 'B13 closing', b13Closes, 'scrollTop'),
    row('B13 whole', ['B13', 37], 'B13 closing', b13Closes, 'scrollTop'),
    row('mid Blocks', ['B12', 22], 'B13 closing', b13Closes, 'B12'),
  ];
  it.each([
    ...positions.map((each) => ({ ...each, native: false })),
    ...positions.map((each) => ({ ...each, native: true, keeps: each.nativeKeeps ?? each.keeps })),
  ])(
    '$position, $arrival, native=$native: $keeps stays',
    async ({ to, after, keeps, from = blocks, native }) => {
      const start = { blocks: from, comments };
      const d = await openTask(start, native);
      if (to) scrollTo(...to);
      // At the top Blocks comes first, so only the rule for the top keeps the panel from scrolling.
      else {
        const lists = part('Blocks').parentElement;
        for (const above of lists?.parentElement?.children ?? [])
          if (above !== lists) above.toggleAttribute('hidden', true);
      }

      const { scrollTop } = scroller();
      const kept = keeps === 'scrollTop' ? undefined : part(keeps);
      const place = kept && y(kept);
      await reread(d, start, after);

      if (!kept) {
        expect(scroller().scrollTop).toBe(scrollTop);
        return;
      }
      expect(kept.isConnected).toBe(true);
      expect(y(kept)).toBe(place);
      expect(scroller().scrollTop).not.toBe(scrollTop);
    },
  );
});

describe('reading place with a text field in use', () => {
  const b12Closes = {
    blocks: [
      ...shut,
      block({ id: 'B12', ...closed, ...at(12) }),
      block({ id: 'B13', ...at(13) }),
      block({ id: 'B20', ...at(50) }),
    ],
  };
  // The view goes from the stuck header's lower edge, 32, to 200. A field is 20 high.
  const cases = [
    { field: 'B13 field', below: 100, arrival: 'a reply', after: aReplyTo('B13') },
    { field: 'B13 field', below: 13, arrival: 'a reply', after: aReplyTo('B13') },
    { field: 'B13 field', below: 199, arrival: 'a reply', after: aReplyTo('B13') },
    { field: 'B11 field', below: 100, arrival: 'a reply', after: aReplyTo('B11') },
    { field: 'form field', below: 100, arrival: 'a reply to B10', after: aReplyTo('B10') },
    // Out of view, or not in use: the first visible item.
    {
      field: 'B11 field',
      below: 12,
      arrival: 'a block between B11 and B10',
      after: { blocks: [...blocks, block({ id: 'B21', ...closed, ...at(10) })] },
      keeps: 'B10',
    },
    { field: 'B13 field', below: 12, arrival: 'a reply', after: aReplyTo('B13'), keeps: 'B12' },
    {
      field: 'B13 field',
      below: 200,
      arrival: 'a reply',
      after: aReplyTo('B13'),
      keeps: 'scrollTop',
    },
    {
      field: 'B13 field',
      below: 100,
      arrival: 'a reply',
      after: aReplyTo('B13'),
      keeps: 'scrollTop',
      unused: true,
    },
    // The question is answered elsewhere, so its field goes: the first visible item again.
    {
      field: 'B12 field',
      below: 84,
      arrival: 'B12 closing and a block',
      after: b12Closes,
      keeps: 'B13',
    },
    {
      field: 'B13 field',
      below: 60,
      arrival: 'B13 closing',
      after: b13Closes,
      keeps: 'scrollTop',
    },
  ];
  it.each(
    cases.flatMap(({ keeps, unused = false, ...each }) =>
      [false, true].map((native) => ({ ...each, keeps: keeps ?? each.field, unused, native })),
    ),
  )(
    '$field at $below, $arrival, unused=$unused, native=$native: $keeps stays',
    async ({ field, below, after, keeps, unused, native }) => {
      const start = { blocks, comments };
      const d = await openTask(start, native);
      if (field === 'B11 field') {
        const open = [...part('B11').querySelectorAll('button')].find(
          (button) => button.textContent === 'Follow up',
        );
        if (!open) throw new Error('no Follow up');
        press(open, 'click');
      }
      const input = part(field) as HTMLTextAreaElement;
      if (unused) input.blur();
      else input.focus();
      scrollTo(field, below);
      const { scrollTop } = scroller();
      const kept = keeps === 'scrollTop' ? undefined : part(keeps);
      const place = kept && y(kept);
      await reread(d, start, after);
      if (kept) {
        expect(kept.isConnected).toBe(true);
        expect(y(kept)).toBe(place);
        expect(scroller().scrollTop).not.toBe(scrollTop);
      } else expect(scroller().scrollTop).toBe(scrollTop);
    },
  );
});

describe('reading place without a re-read', () => {
  it('keeps the comment when a failed read puts a banner above', async () => {
    const d = await openTask({ blocks, comments }, true);
    scrollTo('C2', 22);
    const { scrollTop } = scroller();
    d.routes['task.get'] = () => problem('unexpected', 500);
    act(() => {
      mounted().retry();
    });
    await settle();
    expect(scroller().textContent).toContain('Could not load the task.');
    expect(y(part('C2'))).toBe(TOP + 22);
    expect(scroller().scrollTop).toBeGreaterThan(scrollTop);
  });

  it.each([false, true])('does not scroll when History shows (native=%s)', async (native) => {
    await openTask({ blocks, comments }, native);
    scrollTo('C2', 22);
    const { scrollTop } = scroller();
    for (const name of ['History', 'Now']) {
      press(tab(name), 'click');
      await settle();
      expect(scroller().scrollTop).toBe(scrollTop);
    }
  });

  it('leaves History alone when an event arrives above', async () => {
    const d = await openTask({ blocks, comments });
    press(tab('History'), 'click');
    await settle();
    scroller().scrollTop = 60;
    const { events } = taskHistory();
    const added = historyEvent('2026-11-15T15:00:00.000Z', 'comment_added', 'operator', 'Later.');
    d.routes['task.history'] = () => Promise.resolve(envelope(taskHistory([...events, added])));
    d.send('event: reset\ndata: {}\n\n');
    await settle();
    expect(scroller().textContent).toContain('Later.');
    expect(scroller().scrollTop).toBe(60);
  });
});

describe('the sent comment', () => {
  const C9 = comment({ id: 'C9', ...at(52) });
  const typeDraft = (text: string) => {
    const field = part('form').querySelector('textarea');
    if (!field) throw new Error('no comment field');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
        field,
        text,
      );
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    return field;
  };
  /** Sends a comment with the form `below` px under the top of the panel; the send is held. */
  async function sending(below: number) {
    stubScrollIntoView();
    const d = await openTask({ blocks, comments });
    const held = deferred();
    d.routes['comment.add'] = () => held.promise;
    const field = typeDraft('sent');
    field.focus();
    scrollTo('form', below);
    act(() => {
      part('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await settle();
    // The re-read shows C9 in every case, also when it is someone else's.
    d.routes['task.get'] = () => Promise.resolve(envelope(taskGet({ blocks, ...aComment })));
    return { d, held, field, scrollTop: scroller().scrollTop };
  }
  // The form is 40 high in a view of 200: at 155 a comment under it starts below the view.
  const BOTTOM = 155;

  it('comes into view from below it, with the next draft and the focus kept', async () => {
    const { held, field, scrollTop } = await sending(BOTTOM);
    typeDraft('next');
    held.resolve(envelope({ comment: C9 }));
    await settle();
    expect(y(part('C9')) + ITEM).toBe(TOP + VIEW);
    expect(scroller().scrollTop).toBeGreaterThan(scrollTop);
    expect(field.value).toBe('next');
    expect(document.activeElement).toBe(field);
  });

  it.each([
    { focus: 'nothing', scrolls: true },
    { focus: 'the panel', scrolls: false },
    { focus: 'an answer field', scrolls: false },
  ])('with the focus on $focus, scrolls: $scrolls', async ({ focus, scrolls }) => {
    const { held, field, scrollTop } = await sending(BOTTOM);
    if (focus === 'nothing') field.blur();
    else if (focus === 'the panel') scroller().focus();
    else part('B13').querySelector('textarea')?.focus();
    const { activeElement } = document;
    expect(activeElement).not.toBe(field);
    held.resolve(envelope({ comment: C9 }));
    await settle();
    expect(scroller().scrollTop > scrollTop).toBe(scrolls);
    expect(document.activeElement).toBe(activeElement);
  });

  it('does not scroll the panel when it is in view', async () => {
    const { held, scrollTop } = await sending(60);
    held.resolve(envelope({ comment: C9 }));
    await settle();
    expect(part('C9').isConnected).toBe(true);
    expect(scroller().scrollTop).toBe(scrollTop);
  });

  it("does not scroll the panel for someone else's comment or a failed send", async () => {
    const { d, held, scrollTop } = await sending(BOTTOM);
    d.send('event: reset\ndata: {}\n\n');
    await settle();
    expect(part('C9').isConnected).toBe(true);
    expect(scroller().scrollTop).toBe(scrollTop);
    held.resolve(await problem('outcome_unknown', 500));
    await settle();
    expect(part('form').textContent).toContain('outcome_unknown');
    expect(scroller().scrollTop).toBe(scrollTop);
  });

  it('does not scroll the panel once History shows', async () => {
    const { held, scrollTop } = await sending(BOTTOM);
    press(tab('History'), 'click');
    held.resolve(envelope({ comment: C9 }));
    await settle();
    expect(part('C9').isConnected).toBe(true);
    expect(scroller().scrollTop).toBe(scrollTop);
  });
});
