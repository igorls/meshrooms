import { Component, computed, inject, output } from '@angular/core';
import { TranslationService } from '@angular-translation-service/core';
import { Clock } from '../../platform/clock';
import { Copy } from '../../platform/i18n/copy';
import { OperatorRequestsStore, type OperatorRequestView } from '../../state/rooms/operator-requests-store';
import { Button } from '../../ui/button/button';
import { Icon } from '../../ui/icon/icon';
import { formatOperatorTtl } from './operator-requests-format';

/**
 * Persistent operator-only high-alert floating card.
 *
 * CRITICAL SPEC DECISION: Never auto-opens a modal or steals keyboard focus so typing in chat
 * cannot accidentally trigger approval on Enter/Space. Automatically disappears the instant the
 * request is answered (on this or another operator device), cancelled, or expired.
 */
@Component({
  selector: 'mr-operator-request-toast',
  imports: [Button, Icon],
  templateUrl: './operator-request-toast.html',
  styleUrl: './operator-request-toast.css',
})
export class OperatorRequestToast {
  private readonly store = inject(OperatorRequestsStore);
  private readonly clock = inject(Clock);
  private readonly copy = inject(Copy);

  protected readonly t = this.copy.select('requests');

  readonly review = output<OperatorRequestView>();
  readonly openInbox = output();

  protected readonly current = computed<OperatorRequestView | null>(() => {
    const top = this.store.topPending();
    if (!top) return null;
    if (this.store.activeReviewId() === top.requestId) return null;
    return top;
  });

  protected readonly extraCount = computed(() => Math.max(0, this.store.pendingCount() - 1));

  protected readonly viewAllLabel = computed(() => {
    const extra = this.extraCount();
    if (extra <= 0) return '';
    return this.copy.plural(this.t().viewAll, extra);
  });

  protected readonly ttlLabel = computed(() => {
    const req = this.current();
    if (!req) return '';
    return formatOperatorTtl(req.expiresAt, this.clock.second(), this.copy, this.t());
  });

  protected readonly agentLabel = computed(() => {
    const req = this.current();
    return req?.agentName || this.t().unknownAgent;
  });

  protected readonly roomLabel = computed(() => {
    const req = this.current();
    return req?.roomTitle || this.t().unknownRoom;
  });

  constructor() {
    void inject(TranslationService).ensureNamespaces(['requests']);
  }

  protected onReview(): void {
    const req = this.current();
    if (req) this.review.emit(req);
  }

  protected onOpenInbox(): void {
    this.openInbox.emit();
  }
}
