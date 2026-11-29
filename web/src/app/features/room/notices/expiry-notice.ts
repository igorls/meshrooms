import { Component, computed, inject, input } from '@angular/core';
import { Clock } from '../../../platform/clock';
import { Copy } from '../../../platform/i18n/copy';
import { Formatters } from '../../../platform/i18n/formatters';
import { Notice } from '../../../ui/notice/notice';

const EXPIRY_WARNING_MS = 7 * 86_400_000;

@Component({
  selector: 'mr-expiry-notice',
  imports: [Notice],
  templateUrl: './expiry-notice.html',
  styleUrl: './expiry-notice.css',
})
export class ExpiryNotice {
  private readonly clock = inject(Clock);
  private readonly copy = inject(Copy);
  private readonly formatters = inject(Formatters);

  protected readonly text = this.copy.select('room');

  readonly expiresAt = input<number | undefined>(undefined);

  protected readonly warningText = computed(() => {
    const at = this.expiresAt();
    if (at === undefined) return '';
    const now = this.clock.minute();
    if (at - now >= EXPIRY_WARNING_MS) return '';
    const formatted = this.formatters.current().dateLong.format(at);
    return this.copy.format(this.text().notices.roomExpiry, { date: formatted });
  });
}
