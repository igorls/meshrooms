/** The visible viewport losing more than this much height, at the same width, is an on-screen keyboard. */
const KEYBOARD_MIN_PX = 150;

/**
 * Marks `host` with `data-keyboard` while an on-screen keyboard is up, so a phone layout can give the keyboard's
 * height back to what is being typed into. Returns the function that stops watching.
 *
 * A keyboard takes its height from the visible viewport and leaves the width alone. That holds on Android, where the
 * page is resized for the keyboard, and on iOS, where the page is only covered. The tallest the viewport has been at
 * the current width is what it is without a keyboard; a turned phone is a new width and starts over. Focus is never
 * the sign: a field can keep the caret after the keyboard has been put away.
 */
export function watchKeyboard(host: HTMLElement): () => void {
  const viewport = host.ownerDocument.defaultView?.visualViewport;
  if (!viewport) return () => undefined;

  let fullHeight = 0;
  let fullWidth = 0;
  const read = (): void => {
    const width = Math.round(viewport.width);
    if (width !== fullWidth) {
      fullWidth = width;
      fullHeight = 0;
    }
    fullHeight = Math.max(fullHeight, viewport.height);
    host.toggleAttribute('data-keyboard', fullHeight - viewport.height > KEYBOARD_MIN_PX);
  };

  read();
  viewport.addEventListener('resize', read);
  return () => {
    viewport.removeEventListener('resize', read);
    host.removeAttribute('data-keyboard');
  };
}
