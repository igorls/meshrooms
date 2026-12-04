import { Component, inject } from '@angular/core';
import { IdFactory } from '../id-factory';

/**
 * The logo's four mushrooms drawn as dashed outlines, for places where nothing has happened yet.
 * The dashes drift and each mushroom takes a small hop in turn, flushing its logo colour.
 * Decorative only: it is hidden from assistive tech and holds still under reduced motion.
 */
@Component({
  selector: 'mr-empty-mushrooms',
  templateUrl: './empty-mushrooms.html',
  styleUrl: './empty-mushrooms.css',
  host: { class: 'mr-empty-mushrooms', 'aria-hidden': 'true' },
})
export class EmptyMushrooms {
  private readonly prefix = inject(IdFactory).next('mr-em');

  protected readonly shapeId = `${this.prefix}-m`;
  protected readonly backId = `${this.prefix}-mb`;
  /** Each mushroom is masked by the ones standing in front of it, so outlines never cross. */
  protected readonly topMaskId = `${this.prefix}-k1`;
  protected readonly leftMaskId = `${this.prefix}-k2`;
  protected readonly rightMaskId = `${this.prefix}-k3`;

  protected readonly shapeHref = `#${this.shapeId}`;
  protected readonly backHref = `#${this.backId}`;
  protected readonly topMaskUrl = `url(#${this.topMaskId})`;
  protected readonly leftMaskUrl = `url(#${this.leftMaskId})`;
  protected readonly rightMaskUrl = `url(#${this.rightMaskId})`;
}
