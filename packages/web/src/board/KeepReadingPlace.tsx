import { Component, createRef, type ReactNode } from 'react';

/** What the reader sees first, with its place before a commit. */
interface Place {
  scroller: HTMLElement;
  /** The anchor, then the next part in view in case the commit drops the anchor. */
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
 * The parts of `parent` in view below `edge`, in document order. An element wholly in view counts
 * as it is; one cut by the edge is searched for its own parts, and skipped when only its padding
 * is in view. A list item, a form or an element without children is not split. A stuck section
 * header covers what is under it.
 */
function* inView(parent: Element, edge: number): Generator<Element> {
  let visible = edge;
  for (const element of parent.children) {
    const { top, bottom } = element.getBoundingClientRect();
    if (getComputedStyle(element).position === 'sticky') visible = Math.max(visible, bottom);
    else if (bottom <= visible) continue;
    else if (top >= visible || element.children.length === 0 || element.matches('article, form'))
      yield element;
    else yield* inView(element, visible);
  }
}

function readingPlace(inside: Element | null): Place | null {
  const scroller = scrollerOf(inside);
  if (!scroller) return null;
  const [first, next] = inView(scroller, scroller.getBoundingClientRect().top);
  if (!first) return null;
  const anchors = [first, ...(next ? [next] : [])].map((element) => ({
    element,
    top: element.getBoundingClientRect().top,
  }));
  const after: Element[] = [];
  if (first.matches('article'))
    for (let item = first.nextElementSibling; item; item = item.nextElementSibling)
      after.push(item);
  return { scroller, anchors, after };
}

function restore({ scroller, anchors, after }: Place): void {
  const anchor = anchors.find(({ element }) => element.isConnected);
  if (!anchor) return;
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
