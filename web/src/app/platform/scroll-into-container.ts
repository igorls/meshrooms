const SCROLLABLE_OVERFLOW = new Set(['auto', 'scroll', 'overlay']);

/**
 * Scrolls only the nearest overflowing ancestor element (never `document`/`window`) just enough to bring `el` into view
 * vertically (`block: 'nearest'` semantics).
 *
 * Unlike `Element.prototype.scrollIntoView`, this cannot scroll outer layout shells or the document viewport.
 */
export function scrollIntoNearestContainer(el: HTMLElement): void {
  const win = el.ownerDocument.defaultView;
  if (!win) return;

  let container = el.parentElement;
  while (
    container &&
    container !== el.ownerDocument.body &&
    container !== el.ownerDocument.documentElement
  ) {
    const overflowY = win.getComputedStyle(container).overflowY;
    if (SCROLLABLE_OVERFLOW.has(overflowY) && container.scrollHeight > container.clientHeight) {
      const elRect = el.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();
      const visibleTop = containerRect.top + container.clientTop;
      const visibleBottom = visibleTop + container.clientHeight;
      if (elRect.top < visibleTop) {
        container.scrollTop += elRect.top - visibleTop;
      } else if (elRect.bottom > visibleBottom) {
        container.scrollTop += elRect.bottom - visibleBottom;
      }
      return;
    }
    container = container.parentElement;
  }
}
