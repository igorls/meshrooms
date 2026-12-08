/**
 * Media queries read through the window's `matchMedia`, for the places where it can be missing or fail: an old
 * embedded webview without it, a hidden frame where some engines return null, a server or test context.
 */

/** The window's list for `query`, or null when the window cannot answer it. */
export function mediaQuery(win: Window | null | undefined, query: string): MediaQueryList | null {
  if (!win || typeof win.matchMedia !== 'function') return null;
  try {
    // Typed as never null, but some engines return null in a hidden frame.
    const list: MediaQueryList | null = win.matchMedia(query);
    return list;
  } catch {
    return null;
  }
}

/** Whether `query` matches now; `fallback` when the window cannot answer it. */
export function mediaMatches(win: Window | null | undefined, query: string, fallback = false): boolean {
  return mediaQuery(win, query)?.matches ?? fallback;
}

/**
 * Calls `onChange` with the new answer whenever `list` changes, and returns the function that stops it. A list that
 * cannot be listened to keeps its first answer.
 */
export function onMediaChange(list: MediaQueryList, onChange: (matches: boolean) => void): () => void {
  if (typeof list.addEventListener !== 'function') return () => undefined;
  const listener = (event: MediaQueryListEvent): void => {
    onChange(event.matches);
  };
  list.addEventListener('change', listener);
  return () => {
    list.removeEventListener('change', listener);
  };
}
