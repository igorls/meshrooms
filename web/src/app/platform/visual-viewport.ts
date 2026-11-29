import { DOCUMENT } from '@angular/common';
import { Service, inject } from '@angular/core';

@Service()
export class VisualViewport {
  private readonly doc = inject(DOCUMENT);

  /**
   * Attaches visualViewport listeners to write `--vvh` and `--vv-offset` on the shell host
   * (never on `:root`), rAF-throttled and only when values change.
   */
  attach(host: HTMLElement): () => void {
    const win = this.doc.defaultView;
    const vv = win?.visualViewport;
    if (!win || !vv) {
      return () => undefined;
    }

    let rafId: number | undefined;
    let lastHeight = '';
    let lastOffset = '';

    const apply = () => {
      rafId = undefined;
      const height = `${String(Math.round(vv.height))}px`;
      const offset = `${String(Math.round(vv.offsetTop))}px`;
      if (height !== lastHeight) {
        lastHeight = height;
        host.style.setProperty('--vvh', height);
      }
      if (offset !== lastOffset) {
        lastOffset = offset;
        host.style.setProperty('--vv-offset', offset);
      }
    };

    const schedule = () => {
      if (rafId !== undefined) return;
      rafId = win.requestAnimationFrame(apply);
    };

    apply();
    vv.addEventListener('resize', schedule);
    vv.addEventListener('scroll', schedule);

    return () => {
      vv.removeEventListener('resize', schedule);
      vv.removeEventListener('scroll', schedule);
      if (rafId !== undefined) {
        win.cancelAnimationFrame(rafId);
        rafId = undefined;
      }
    };
  }
}
