import { Component, computed, input } from '@angular/core';
import { qrMatrix, qrPath, type QrLevel } from '@domain/browser/qr';

@Component({
  selector: 'svg[mrQrCode]',
  template: `<svg:rect [attr.x]="-quiet()" [attr.y]="-quiet()" [attr.width]="totalSize()" [attr.height]="totalSize()" fill="#fff" /><svg:path [attr.d]="path()" fill="#182634" />`,
  styleUrl: './qr-code.css',
  host: {
    role: 'img',
    class: 'mr-qr-code',
    'shape-rendering': 'crispEdges',
    '[attr.aria-label]': 'label()',
    '[attr.viewBox]': 'viewBox()',
  },
})
export class QrCode {
  readonly text = input.required<string>();
  readonly label = input.required<string>();
  readonly level = input<QrLevel>('M');
  readonly quiet = input<number>(3);

  private readonly matrix = computed(() => qrMatrix(this.text(), this.level()));

  protected readonly totalSize = computed(() => this.matrix().length + this.quiet() * 2);
  protected readonly path = computed(() => qrPath(this.matrix()));
  protected readonly viewBox = computed(() => {
    const q = this.quiet();
    const total = this.totalSize();
    return `${String(-q)} ${String(-q)} ${String(total)} ${String(total)}`;
  });
}
