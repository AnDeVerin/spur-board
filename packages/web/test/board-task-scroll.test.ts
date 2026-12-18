// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { block, comment, daemon, envelope, taskGet } from './board-fixtures.ts';
import taskStyles from '../src/board/TaskView.module.css';
import { mount, mountEachTest, one, press, settle } from './board-harness.ts';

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

const scroller = () => {
  const found = document.querySelector<HTMLElement>('[role="dialog"] > [tabindex="0"]');
  if (!found) throw new Error('no panel body');
  return found;
};
/** A section by its title, the comment form, or a block or comment by its id. */
const part = (name: string) => {
  const found =
    name === 'form'
      ? [...scroller().querySelectorAll('form')].at(-1)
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
    return ITEM + (element.textContent.includes('… Show all') ? SHOW_ALL : 0);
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
    let top = naturalTop(this);
    const section = this.parentElement;
    if (sticky(this) && section) top = Math.min(Math.max(top, TOP), top + height(section) - HEADER);
    return new DOMRect(0, top, 100, height(this));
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
const b13Closes = { blocks: [...shut, b12, block({ id: 'B13', ...closed, ...at(13) })] };

interface Row {
  /** Where the panel is scrolled to. */
  position: string;
  /** The part that sets the position, and its y below the top of the panel; none is the top. */
  to?: [string, number];
  arrival: string;
  after: Record<string, unknown>;
  /** The item that stays at the same y, or `scrollTop` when the panel must not scroll. */
  keeps: string;
  noBlocks?: boolean;
  native?: boolean;
}
const row = (
  position: string,
  to: Row['to'] | undefined,
  arrival: string,
  after: Row['after'],
  keeps: string,
  extra: Pick<Row, 'noBlocks' | 'native'> = {},
): Row => ({ position, ...(to ? { to } : {}), arrival, after, keeps, ...extra });

describe('reading place without native scroll anchoring', () => {
  // An item at 22 is cut by a stuck header, which ends at 32.
  it.each([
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
    row('native anchoring', ['C2', 22], 'both', { ...aBlock, ...aComment }, 'scrollTop', {
      native: true,
    }),
    row('the empty line cut', ['Comments', 53], 'the first block', theFirstBlock, 'form', {
      noBlocks: true,
    }),
    row('the empty line whole', ['Comments', 58], 'the first block', theFirstBlock, 'scrollTop', {
      noBlocks: true,
    }),
    row('B13 cut', ['B13', 22], 'B13 closing', b13Closes, 'scrollTop'),
    row('B13 whole', ['B13', 37], 'B13 closing', b13Closes, 'scrollTop'),
    row('mid Blocks', ['B12', 22], 'B13 closing', b13Closes, 'B12'),
  ])(
    '$position, $arrival: $keeps stays',
    async ({ to, after, keeps, noBlocks = false, native = false }) => {
      vi.stubGlobal('CSS', { supports: () => native });
      stubLayout();
      const start = { blocks: noBlocks ? [] : blocks, comments };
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
      if (to) scroller().scrollTop = y(part(to[0])) - TOP - to[1];
      // At the top Blocks comes first, so only the rule for the top keeps the panel from scrolling.
      else {
        const lists = part('Blocks').parentElement;
        for (const above of lists?.parentElement?.children ?? [])
          if (above !== lists) above.toggleAttribute('hidden', true);
      }

      const { scrollTop } = scroller();
      const kept = keeps === 'scrollTop' ? undefined : part(keeps);
      const place = kept && y(kept);
      d.routes['task.get'] = () => Promise.resolve(envelope(taskGet({ ...start, ...after })));
      d.send('event: reset\ndata: {}\n\n');
      await settle();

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
