import { Component, createRef, type ReactNode } from 'react';
import styles from './TaskView.module.css';

/** An element with its place before a commit. */
interface Anchor {
  element: Element;
  top: number;
  /** The list items after a list item: one that now comes before it means the item moved. */
  after?: Element[];
}
/** What the reader sees first or types in, with its place before a commit. */
interface Place {
  scroller: HTMLElement;
  /** In order of use: the next one counts when the commit drops the ones before it. */
  anchors: Anchor[];
}

function scrollerOf(element: Element | null): HTMLElement | undefined {
  for (let node = element?.parentElement; node; node = node.parentElement)
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
  return undefined;
}

/**
 * The items of `parent` in view below `edge`, in document order: a list item, a form or an element
 * without children. A section or a box around items never counts, as an item can arrive inside it.
 * A section header is skipped, and covers what is under it when it sticks. `cut` tells that the
 * edge or the header hides the start.
 */
function* inView(
  parent: Element,
  edge: number,
): Generator<{ element: Element; top: number; cut: boolean }> {
  let visible = edge;
  for (const element of parent.children) {
    const { top, bottom } = element.getBoundingClientRect();
    if (getComputedStyle(element).position === 'sticky') visible = Math.max(visible, bottom);
    else if (bottom <= visible) continue;
    else if (element.children.length === 0 || element.matches('article, form'))
      yield { element, top, cut: top < visible };
    else yield* inView(element, visible);
  }
}

/** The text field of `lists` that has the focus, when a part of it is in view. */
function fieldInUse(lists: Element | null, view: DOMRect): Anchor | undefined {
  const element = document.activeElement;
  if (!element?.matches('textarea, input') || !lists?.contains(element)) return undefined;
  const { top, bottom } = element.getBoundingClientRect();
  const header = element.closest('section')?.firstElementChild?.getBoundingClientRect();
  return bottom > Math.max(view.top, header?.bottom ?? 0) && top < view.bottom
    ? { element, top }
    : undefined;
}

/** The first visible item; none when it is the browser's to keep in place. */
function firstItem(lists: Element | null, scroller: Element, edge: number): Anchor[] {
  const [first, next] = inView(scroller, edge);
  if (!first) return [];
  // Outside the lists the browser keeps its own anchor in place where it can.
  if (!lists?.contains(first.element) && CSS.supports('overflow-anchor', 'auto')) return [];
  const after: Element[] = [];
  if (first.element.matches('article'))
    for (let item = first.element.nextElementSibling; item; item = item.nextElementSibling)
      after.push(item);
  // A cut item may be one the commit replaces, as the first block does the empty line.
  return [{ ...first, after }, ...(first.cut && next ? [next] : [])];
}

function readingPlace(lists: Element | null): Place | null {
  const scroller = scrollerOf(lists);
  // At its very top the panel stays there, as with the browser's own anchoring; History, shown
  // while the lists are hidden, is the browser's.
  if (!scroller || scroller.scrollTop <= 0 || lists?.closest('[hidden]')) return null;
  const view = scroller.getBoundingClientRect();
  const field = fieldInUse(lists, view);
  return {
    scroller,
    anchors: [...(field ? [field] : []), ...firstItem(lists, scroller, view.top)],
  };
}

function restore({ scroller, anchors }: Place): void {
  const anchor = anchors.find(({ element }) => element.isConnected);
  // Nothing to hold once the commit hid the lists for History.
  if (!anchor || anchor.element.closest('[hidden]')) return;
  // A block that closed while it was read went to the closed group: the view does not follow it.
  const moved = anchor.after?.some(
    (item) =>
      item.isConnected &&
      anchor.element.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_PRECEDING,
  );
  if (moved) return;
  const shift = anchor.element.getBoundingClientRect().top - anchor.top;
  if (shift !== 0) scroller.scrollTop += shift;
}

/**
 * Wraps the Blocks and Comments lists and keeps the first visible item of the panel in place when
 * a render of the task view adds or grows something above it. A text field in use in the lists and
 * in view comes before that item: a reply above it in its own block must not move it. The browser's scroll anchoring is
 * off inside (`.lists`): it may anchor on a box, and an item that arrives in that box then pushes
 * down the one being read. When the first visible item is above the lists, the browser keeps it
 * in place, and this does so only in a browser without scroll anchoring (Safari 26 and older).
 * What a part of the lists changes by itself, such as a block unfolding, is not corrected.
 * A class, because only `getSnapshotBeforeUpdate` reads the layout right before the commit.
 */
export class KeepReadingPlace extends Component<{ children: ReactNode }> {
  private readonly root = createRef<HTMLDivElement>();

  override getSnapshotBeforeUpdate(): Place | null {
    return readingPlace(this.root.current);
  }

  override componentDidUpdate(_props: unknown, _state: unknown, place: Place | null): void {
    // Before paint, but after the render in which a new closed block drops an unneeded "Show all".
    if (place)
      queueMicrotask(() => {
        restore(place);
      });
  }

  override render(): ReactNode {
    return (
      <div ref={this.root} className={styles.lists}>
        {this.props.children}
      </div>
    );
  }
}
