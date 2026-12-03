import { DOCUMENT } from '@angular/common';
import { Service, inject } from '@angular/core';

/** One-off waits for interface timing: the rest before a tooltip opens, the moment it lingers after. */
@Service()
export class Delays {
  private readonly win = inject(DOCUMENT).defaultView;

  /** Runs `fn` once after `ms` and returns a way to cancel it. Without a window it never runs. */
  after(ms: number, fn: () => void): () => void {
    const win = this.win;
    if (!win) return () => undefined;
    const id = win.setTimeout(fn, ms);
    return () => {
      win.clearTimeout(id);
    };
  }
}
