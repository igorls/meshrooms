import { Directive, computed, input } from '@angular/core';

/**
 * Sets the `--progress` CSS custom property (clamped to `0..1`) on an attachment card or tile
 * so GPU-composited progress bars and SVG rings animate without template inline styles.
 */
@Directive({
  selector: '[mrTransferProgress]',
  host: {
    '[style.--progress]': 'normalized()',
  },
})
export class TransferProgress {
  readonly mrTransferProgress = input<number | null>(null);

  protected readonly normalized = computed(() => {
    const raw = this.mrTransferProgress();
    if (raw === null || !Number.isFinite(raw) || raw <= 0) return null;
    return String(Math.round(Math.min(1, raw) * 1000) / 1000);
  });
}
