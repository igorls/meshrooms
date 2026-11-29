import { Component, computed, inject, input } from '@angular/core';
import { Visibility } from '../../platform/visibility';

export type SkeletonKind = 'transcript' | 'list';

@Component({
  selector: 'mr-skeleton',
  templateUrl: './skeleton.html',
  styleUrl: './skeleton.css',
  host: {
    class: 'mr-skeleton',
    '[class.mr-skeleton--paused]': 'visibility.hidden()',
    '[style.min-block-size.px]': 'totalHeight()',
    '[style.--skeleton-row-height.px]': 'estimate()',
    'aria-busy': 'true',
    '[attr.aria-label]': 'ariaLabel()',
  },
})
export class Skeleton {
  protected readonly visibility = inject(Visibility);

  readonly rows = input.required<number>();
  readonly estimate = input.required<number>();
  readonly kind = input<SkeletonKind>('list');
  readonly ariaLabel = input<string | null>(null);

  protected readonly totalHeight = computed(() => Math.max(0, this.rows() * this.estimate()));
  protected readonly rowIndices = computed(() =>
    Array.from({ length: Math.max(0, this.rows()) }, (_, i) => i)
  );
}
