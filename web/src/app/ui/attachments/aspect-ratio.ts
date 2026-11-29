import { Directive, computed, input } from '@angular/core';

/**
 * Reserves an image's shape before it loads: `aspect-ratio` from "w / h", and the same ratio as `--aspect`, so a
 * stylesheet can size a lone image by its height (`calc(360px * var(--aspect))`) without stretching a tall one.
 */
@Directive({
  selector: '[mrAspectRatio]',
  host: {
    '[style.aspect-ratio]': 'mrAspectRatio()',
    '[style.--aspect]': 'ratio()',
  },
})
export class AspectRatio {
  readonly mrAspectRatio = input<string | null>(null);

  protected readonly ratio = computed(() => {
    const [w, h] = (this.mrAspectRatio() ?? '').split('/').map(part => Number(part.trim()));
    return w > 0 && h > 0 ? String(Math.round((w / h) * 1000) / 1000) : null;
  });
}
