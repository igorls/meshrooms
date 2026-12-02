import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, inject } from '@angular/core';

/** How long an element stays in view before it counts as seen, so one scrolled past does not. */
const DWELL_MS = 280;
/** After the page comes back into view, the wait before anything is told: the person has only just looked. */
const RETURN_MS = 450;
/** The gap between elements that are due together. */
const STAGGER_MS = 130;
/** The most that are told to animate in one go; any more that are due are told not to. */
const MAX_TOGETHER = 6;

interface Watched {
  readonly seen: (animate: boolean) => void;
  readonly eager: boolean;
  inView: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Tells an element when its reader can see it: it is on screen, has stayed there a moment, and the page is the
 * visible one. Elements due together are told in reading order, a beat apart. Reaction chips use it to play a
 * landing the first time it can be watched.
 */
@Service()
export class Sight {
  private readonly doc = inject(DOCUMENT);
  private readonly watched = new Map<Element, Watched>();
  private readonly due = new Set<Element>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly observer =
    typeof IntersectionObserver === 'undefined'
      ? undefined
      : new IntersectionObserver(
          entries => {
            for (const entry of entries) this.report(entry.target, entry.isIntersecting);
          },
          { threshold: 0.6 }
        );

  constructor() {
    const onVisibility = () => {
      if (!this.doc.hidden && this.due.size > 0) this.flushIn(RETURN_MS);
    };
    this.doc.addEventListener('visibilitychange', onVisibility);
    inject(DestroyRef).onDestroy(() => {
      this.doc.removeEventListener('visibilitychange', onVisibility);
      this.observer?.disconnect();
      clearTimeout(this.flushTimer);
    });
  }

  /**
   * Calls `seen` once when `el` is in its reader's view, with whether to animate. An `eager` element answers the
   * reader's own action, so it does not wait out the dwell. Returns a function that stops watching.
   */
  watch(el: Element, seen: (animate: boolean) => void, eager = false): () => void {
    this.watched.set(el, { seen, eager, inView: false, timer: undefined });
    if (this.observer) this.observer.observe(el);
    else this.report(el, true);
    return () => {
      const entry = this.watched.get(el);
      if (entry) clearTimeout(entry.timer);
      this.watched.delete(el);
      this.due.delete(el);
      this.observer?.unobserve(el);
    };
  }

  private report(el: Element, inView: boolean): void {
    const entry = this.watched.get(el);
    if (!entry || entry.inView === inView) return;
    entry.inView = inView;
    clearTimeout(entry.timer);
    if (!inView) {
      this.due.delete(el);
      return;
    }
    entry.timer = setTimeout(
      () => {
        this.due.add(el);
        if (!this.doc.hidden) this.flushIn(0);
      },
      entry.eager ? 0 : DWELL_MS
    );
  }

  private flushIn(ms: number): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flush();
    }, ms);
  }

  private flush(): void {
    if (this.doc.hidden) return;
    const batch = [...this.due].sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    this.due.clear();
    const quiet = Math.max(0, batch.length - MAX_TOGETHER);
    batch.forEach((el, i) => {
      const entry = this.watched.get(el);
      if (!entry) return;
      this.watched.delete(el);
      this.observer?.unobserve(el);
      if (i < quiet) entry.seen(false);
      else if (i === quiet) entry.seen(true);
      else setTimeout(() => { entry.seen(true); }, (i - quiet) * STAGGER_MS);
    });
  }
}
