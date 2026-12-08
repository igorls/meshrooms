import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, computed, inject, signal } from '@angular/core';
import {
  COARSE_POINTER,
  COMPACT_VIEWPORT,
  PANE_BESIDE,
  PANE_NARROW_PX,
  REDUCED_MOTION,
} from './breakpoints';
import { mediaQuery, onMediaChange } from './media-query';

@Service()
export class LayoutState {
  private readonly doc = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);

  private readonly _viewportCompact = signal(false);
  private readonly _paneBeside = signal(true);
  private readonly _coarse = signal(false);
  private readonly _reducedMotion = signal(false);
  private readonly _paneNarrow = signal(false);

  readonly viewportCompact = this._viewportCompact.asReadonly();
  readonly paneBeside = this._paneBeside.asReadonly();
  readonly coarse = this._coarse.asReadonly();
  readonly reducedMotion = this._reducedMotion.asReadonly();
  readonly paneNarrow = this._paneNarrow.asReadonly();
  readonly compact = computed(() => this._viewportCompact() || this._paneNarrow());

  constructor() {
    this.watchQuery(COMPACT_VIEWPORT, v => {
      this._viewportCompact.set(v);
    }, false);
    this.watchQuery(PANE_BESIDE, v => {
      this._paneBeside.set(v);
    }, true);
    this.watchQuery(COARSE_POINTER, v => {
      this._coarse.set(v);
    }, false);
    this.watchQuery(REDUCED_MOTION, v => {
      this._reducedMotion.set(v);
    }, false);
  }

  observeRoomPane(element: HTMLElement): () => void {
    const win = this.doc.defaultView as (Window & { ResizeObserver?: typeof ResizeObserver }) | null;
    if (!win?.ResizeObserver) {
      return () => undefined;
    }
    const observer = new win.ResizeObserver(entries => {
      const entry = entries.at(0);
      if (!entry) return;
      this._paneNarrow.set(entry.contentRect.width < PANE_NARROW_PX);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      this._paneNarrow.set(false);
    };
  }

  /** Calls `onWidth` with the element's width now and whenever it changes; returns the function that stops it. */
  observeWidth(element: HTMLElement, onWidth: (width: number) => void): () => void {
    const win = this.doc.defaultView as (Window & { ResizeObserver?: typeof ResizeObserver }) | null;
    if (!win?.ResizeObserver) {
      return () => undefined;
    }
    const observer = new win.ResizeObserver(entries => {
      const entry = entries.at(0);
      if (entry) onWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }

  /** Follows `query`; without a window or a working `matchMedia`, the layout stays at `fallback`. */
  private watchQuery(query: string, set: (matches: boolean) => void, fallback: boolean): void {
    const mql = mediaQuery(this.doc.defaultView, query);
    if (!mql) {
      set(fallback);
      return;
    }
    set(mql.matches);
    this.destroyRef.onDestroy(onMediaChange(mql, set));
  }
}
