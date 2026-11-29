import { Component, inject, input } from '@angular/core';
import { Copy } from '../../platform/i18n/copy';
import { IdFactory } from '../id-factory';

@Component({
  selector: 'mr-wordmark',
  templateUrl: './wordmark.html',
  styleUrl: './wordmark.css',
  host: {
    class: 'mr-wordmark',
    '[class.mr-wordmark--compact]': 'compact()',
  },
})
export class Wordmark {
  private readonly ids = inject(IdFactory);
  private readonly copy = inject(Copy);

  protected readonly text = this.copy.select('common');

  readonly compact = input<boolean>(false);
  readonly label = input<string | null>(null);

  protected readonly prefix = this.ids.next('mr-wm');
  protected readonly shapeId = `${this.prefix}-m`;
  protected readonly backId = `${this.prefix}-mb`;
  protected readonly mask1Id = `${this.prefix}-k1`;
  protected readonly mask2Id = `${this.prefix}-k2`;
  protected readonly mask3Id = `${this.prefix}-k3`;
  protected readonly mask4Id = `${this.prefix}-k4`;

  protected readonly shapeHref = `#${this.shapeId}`;
  protected readonly backHref = `#${this.backId}`;
  protected readonly mask1Url = `url(#${this.mask1Id})`;
  protected readonly mask2Url = `url(#${this.mask2Id})`;
  protected readonly mask3Url = `url(#${this.mask3Id})`;
  protected readonly mask4Url = `url(#${this.mask4Id})`;
}
