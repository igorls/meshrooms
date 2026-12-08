import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { COARSE_POINTER, COMPACT_VIEWPORT, PANE_BESIDE } from './breakpoints';
import { LayoutState } from './layout-state';
import { mediaMatches } from './media-query';

/** A list whose answer the test changes; a `silent` list cannot be listened to. */
function controllableList(query: string, matches: boolean, silent = false) {
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const list = {
    matches,
    media: query,
    onchange: null,
    ...(silent
      ? {}
      : {
          addEventListener: (_type: string, fn: (event: MediaQueryListEvent) => void) => listeners.add(fn),
          removeEventListener: (_type: string, fn: (event: MediaQueryListEvent) => void) => listeners.delete(fn),
        }),
    dispatchEvent: () => false,
  };
  return {
    list: list as unknown as MediaQueryList,
    listeners,
    set(next: boolean) {
      list.matches = next;
      for (const fn of [...listeners]) fn({ matches: next, media: query } as MediaQueryListEvent);
    },
  };
}

describe('LayoutState', () => {
  it('keeps the desktop layout where the window has no matchMedia', () => {
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: undefined });
    const layout = TestBed.inject(LayoutState);
    expect(layout.viewportCompact()).toBe(false);
    expect(layout.paneBeside()).toBe(true);
    expect(layout.coarse()).toBe(false);
    expect(layout.reducedMotion()).toBe(false);
    expect(mediaMatches(window, COMPACT_VIEWPORT, true)).toBe(true);
  });

  it('keeps the desktop layout where matchMedia throws or answers null', () => {
    vi.spyOn(window, 'matchMedia').mockImplementation(() => {
      throw new Error('not here');
    });
    expect(TestBed.inject(LayoutState).paneBeside()).toBe(true);

    TestBed.resetTestingModule();
    vi.spyOn(window, 'matchMedia').mockImplementation(() => null as unknown as MediaQueryList);
    const layout = TestBed.inject(LayoutState);
    expect(layout.paneBeside()).toBe(true);
    expect(layout.viewportCompact()).toBe(false);
  });

  it('follows the queries as they change, and stops listening when destroyed', () => {
    const compact = controllableList(COMPACT_VIEWPORT, true);
    const beside = controllableList(PANE_BESIDE, false);
    const coarse = controllableList(COARSE_POINTER, false, true);
    vi.spyOn(window, 'matchMedia').mockImplementation(query => {
      if (query === COMPACT_VIEWPORT) return compact.list;
      if (query === PANE_BESIDE) return beside.list;
      if (query === COARSE_POINTER) return coarse.list;
      return controllableList(query, false).list;
    });
    const layout = TestBed.inject(LayoutState);
    expect(layout.viewportCompact()).toBe(true);
    expect(layout.compact()).toBe(true);
    expect(layout.paneBeside()).toBe(false);

    compact.set(false);
    beside.set(true);
    expect(layout.viewportCompact()).toBe(false);
    expect(layout.paneBeside()).toBe(true);
    // A list that cannot be listened to keeps its first answer.
    coarse.set(true);
    expect(layout.coarse()).toBe(false);

    TestBed.resetTestingModule();
    expect(compact.listeners.size).toBe(0);
    expect(beside.listeners.size).toBe(0);
  });
});
