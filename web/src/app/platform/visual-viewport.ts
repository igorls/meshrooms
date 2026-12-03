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
      const maxHeight = win.innerHeight > 0 ? Math.floor(win.innerHeight) : Number.POSITIVE_INFINITY;
      const clampedHeight = Math.max(0, Math.min(Math.floor(vv.height), maxHeight));
      const clampedOffset = Math.max(0, Math.min(Math.floor(vv.offsetTop), Math.max(0, maxHeight - clampedHeight)));
      const height = `${String(clampedHeight)}px`;
      const offset = `${String(clampedOffset)}px`;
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
