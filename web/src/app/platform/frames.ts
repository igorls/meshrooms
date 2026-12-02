import { DOCUMENT } from '@angular/common';
import { Service, inject } from '@angular/core';

/** Animation frames for work that writes straight to elements (a pointer-driven effect, a retried focus). */
@Service()
export class Frames {
  private readonly win = inject(DOCUMENT).defaultView;

  /** Runs `fn` before the next paint and returns a way to cancel it. Without a window it never runs. */
  next(fn: () => void): () => void {
    const win = this.win;
    if (!win) return () => undefined;
    const id = win.requestAnimationFrame(fn);
    return () => {
      win.cancelAnimationFrame(id);
    };
  }
}
