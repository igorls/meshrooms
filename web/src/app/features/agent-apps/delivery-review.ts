import { Component, computed, inject, input, output, signal } from '@angular/core';
import type { AgentAppDelivery } from '@domain/browser/agent-app-listing';
import { Button } from '../../ui/button/button';
import { InlineConfirm } from '../../ui/inline-confirm/inline-confirm';
import { Notice } from '../../ui/notice/notice';
import { TimeAgo } from '../../ui/time-ago/time-ago';
import { AgentAppsCopy } from './agent-apps-copy';

interface PendingAction {
  readonly id: string;
  readonly action: 'received' | 'retry';
}

@Component({
  selector: 'mr-delivery-review',
  imports: [Button, InlineConfirm, Notice, TimeAgo],
  templateUrl: './delivery-review.html',
  styleUrl: './delivery-review.css',
})
export class DeliveryReview {
  private readonly devicesCopy = inject(AgentAppsCopy);

  readonly deliveries = input.required<readonly AgentAppDelivery[]>();
  readonly busy = input<boolean>(false);
  /** `review`: the deliveries that need a decision. `rooms`: where every room's delivery stands. */
  readonly part = input.required<'review' | 'rooms'>();

  readonly resolveDelivery = output<{ readonly id: string; readonly action: 'received' | 'retry' }>();

  protected readonly t = this.devicesCopy.text;
  protected readonly pending = signal<PendingAction | null>(null);

  protected readonly uncertain = computed(() =>
    this.deliveries().filter(d => d.state === 'uncertain')
  );

  protected promptFor(id: string, action: 'received' | 'retry'): void {
    this.pending.set({ id, action });
  }

  protected cancelPrompt(): void {
    this.pending.set(null);
  }

  protected confirmPrompt(): void {
    const current = this.pending();
    if (!current) return;
    this.pending.set(null);
    this.resolveDelivery.emit(current);
  }

  protected safeRoomHref(url: string | null): string | null {
    if (!url) return null;
    return /^https?:\/\/|^\//.test(url) ? url : null;
  }

  protected fallbackRoomTitle(roomId: string): string {
    return this.devicesCopy.format(this.t().localMachine.fallbackRoomTitle, {
      id: roomId.slice(0, 8),
    });
  }

  protected stateLabel(d: AgentAppDelivery): string {
    const copy = this.t().localMachine.deliveryState;
    if (!d.enabled) return copy.off;
    switch (d.state) {
      case 'accepted':
        return d.resolvedBy === 'operator' ? copy.markedReceived : copy.accepted;
      case 'sending':
        return copy.sending;
      case 'uncertain':
        return copy.uncertain;
      case 'blocked':
        return copy.blocked;
      case 'pending':
        return copy.pending;
      case 'waiting':
        return copy.waiting;
    }
  }
}
