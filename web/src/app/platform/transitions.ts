import { DOCUMENT } from '@angular/common';
import { Service, inject } from '@angular/core';

/** The longest a leaving surface is waited for: past this it goes anyway (a hidden tab's animations stand still). */
const SETTLE_CAP_MS = 700;

/** Waits for elements' own CSS transitions, for surfaces that leave the page only once they have finished moving. */
@Service()
export class Transitions {
  private readonly win = inject(DOCUMENT).defaultView;

  /**
   * Calls `done` once the transitions now running on these elements themselves have ended: right after the current
   * turn when there are none (a hidden element, a DOM without animations). Returns a way to call it off.
   */
  whenSettled(elements: readonly Element[], done: () => void): () => void {
    const win = this.win;
    // Reading the animations applies pending style changes first, so a state set a line earlier already counts.
    const running = elements
      .flatMap(el => (typeof el.getAnimations === 'function' ? el.getAnimations() : []))
      .filter(animation => animation.playState === 'running' || animation.pending);
    let over = false;
    let timer: number | undefined;
    const finish = (): void => {
      if (over) return;
      over = true;
      if (timer !== undefined) win?.clearTimeout(timer);
      done();
    };
    // Never in the caller's own turn: whoever asked is often in the middle of rendering the surface that leaves.
    if (win && running.length > 0) timer = win.setTimeout(finish, SETTLE_CAP_MS);
    void Promise.allSettled(running.map(animation => animation.finished)).then(finish);

    return () => {
      over = true;
      if (timer !== undefined) win?.clearTimeout(timer);
    };
  }
}
