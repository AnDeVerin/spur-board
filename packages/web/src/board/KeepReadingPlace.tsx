import { Component, createRef, type ReactNode } from 'react';
import styles from './TaskView.module.css';

/** What the reader sees first, with its place before a commit. */
interface Place {
  scroller: HTMLElement;
  /** The anchor; when it is cut, also the next one, in case the commit replaces the anchor. */
  anchors: { element: Element; top: number }[];
  /** The list items after the anchor: one that now comes before it means the anchor moved. */
  after: Element[];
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

function readingPlace(lists: Element | null): Place | null {
  const scroller = scrollerOf(lists);
  // At its very top the panel stays there, as with the browser's own anchoring; History, shown
  // while the lists are hidden, is the browser's.
  if (!scroller || scroller.scrollTop <= 0 || lists?.closest('[hidden]')) return null;
  const [first, next] = inView(scroller, scroller.getBoundingClientRect().top);
  if (!first) return null;
  // Outside the lists the browser keeps its own anchor in place where it can.
  if (!lists?.contains(first.element) && CSS.supports('overflow-anchor', 'auto')) return null;
  const anchors = first.cut && next ? [first, next] : [first];
  const after: Element[] = [];
  if (first.element.matches('article'))
    for (let item = first.element.nextElementSibling; item; item = item.nextElementSibling)
      after.push(item);
  return { scroller, anchors, after };
}

function restore({ scroller, anchors, after }: Place): void {
  const anchor = anchors.find(({ element }) => element.isConnected);
  // Nothing to hold once the commit hid the lists for History.
  if (!anchor || anchor.element.closest('[hidden]')) return;
  // A block that closed while it was read went to the closed group: the view does not follow it.
  const moved = after.some(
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
 * a render of the task view adds or grows something above it. The browser's scroll anchoring is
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
