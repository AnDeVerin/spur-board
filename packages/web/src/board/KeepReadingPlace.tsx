import { Component, createRef, type ReactNode } from 'react';

/** What the reader sees first, with its place before a commit. */
interface Place {
  scroller: HTMLElement;
  anchor: Element;
  top: number;
  /** The list items after the anchor: one that now comes before it means the anchor moved. */
  after: Element[];
}

function scrollerOf(element: Element | null): HTMLElement | undefined {
  for (let node = element?.parentElement; node; node = node.parentElement)
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
  return undefined;
}

/**
 * The first element of `parent` in view below `edge`, as the browser picks its own scroll anchor:
 * one wholly in view counts as it is, one cut by the edge is searched for its first part in view.
 * A list item or the comment form is not split. A stuck section header covers what is under it.
 */
function firstInView(parent: Element, edge: number): Element | undefined {
  let visible = edge;
  for (const child of parent.children) {
    const { top, bottom } = child.getBoundingClientRect();
    if (getComputedStyle(child).position === 'sticky') visible = Math.max(visible, bottom);
    else if (bottom > visible)
      return top >= visible || child.matches('article, form')
        ? child
        : (firstInView(child, visible) ?? child);
  }
  return undefined;
}

function readingPlace(inside: Element | null): Place | null {
  const scroller = scrollerOf(inside);
  if (!scroller) return null;
  const anchor = firstInView(scroller, scroller.getBoundingClientRect().top);
  if (!anchor) return null;
  const after: Element[] = [];
  if (anchor.matches('article'))
    for (let next = anchor.nextElementSibling; next; next = next.nextElementSibling)
      after.push(next);
  return { scroller, anchor, top: anchor.getBoundingClientRect().top, after };
}

function restore({ scroller, anchor, top, after }: Place): void {
  const moved = after.some(
    (item) =>
      item.isConnected && anchor.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_PRECEDING,
  );
  // A block that closed while it was read went to the closed group: the view does not follow it.
  if (!anchor.isConnected || moved) return;
  const shift = anchor.getBoundingClientRect().top - top;
  if (shift !== 0) scroller.scrollTop += shift;
}

/**
 * Keeps what the reader sees in place when a new `value` puts items above it, in a browser
 * without scroll anchoring (Safari 26 and older). Elsewhere it does nothing. Like the browser's
 * own anchoring, it leaves a panel scrolled to its very top alone. A class, because only
 * `getSnapshotBeforeUpdate` reads the layout right before the commit changes it.
 */
export class KeepReadingPlace extends Component<{ value: unknown; children: ReactNode }> {
  private readonly root = createRef<HTMLDivElement>();

  override getSnapshotBeforeUpdate(previous: { value: unknown }): Place | null {
    if (previous.value === this.props.value || CSS.supports('overflow-anchor', 'auto')) return null;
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
    return <div ref={this.root}>{this.props.children}</div>;
  }
}
