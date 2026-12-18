import { Component, createRef, type ReactNode } from 'react';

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

function readingPlace(inside: Element | null): Place | null {
  const scroller = scrollerOf(inside);
  // At its very top the panel stays there, as with the browser's own anchoring.
  if (!scroller || scroller.scrollTop <= 0) return null;
  const [first, next] = inView(scroller, scroller.getBoundingClientRect().top);
  if (!first) return null;
  const anchors = first.cut && next ? [first, next] : [first];
  const after: Element[] = [];
  if (first.element.matches('article'))
    for (let item = first.element.nextElementSibling; item; item = item.nextElementSibling)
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
 * without scroll anchoring (Safari 26 and older). Elsewhere it does nothing. A class, because only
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
