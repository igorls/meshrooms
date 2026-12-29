import { Component, computed, inject, input, linkedSignal, output } from '@angular/core';
import type { RoomTrustView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { PrefsStore } from '../../../state/prefs/prefs-store';
import { Button } from '../../../ui/button/button';
import { IdFactory } from '../../../ui/id-factory';

/** The last handover to this person they closed this message for, in this browser. */
export function hostSeenPref(roomId: string): string {
  return `host-seen:${roomId}`;
}

/**
 * Someone made this person the host. They did not ask for it and may have been away when it happened, so a band under the
 * header says so, live or when they next open the room, and stays until they close it or are no longer the host.
 */
@Component({
  selector: 'mr-became-host-notice',
  imports: [Button],
  templateUrl: './became-host-notice.html',
  styleUrl: './became-host-notice.css',
})
export class BecameHostNotice {
  private readonly copy = inject(Copy);
  private readonly prefs = inject(PrefsStore);

  protected readonly text = this.copy.select('room');

  readonly roomId = input.required<string>();
  readonly isHost = input<boolean>(false);
  readonly selfId = input<string | undefined>(undefined);
  readonly handovers = input<RoomTrustView['handovers']>(undefined);
  readonly members = input<readonly { readonly id: string; readonly name: string }[]>([]);

  readonly openRules = output();

  protected readonly headingId = inject(IdFactory).next('mr-became-host');

  private readonly seen = linkedSignal({
    source: this.roomId,
    computation: id => this.prefs.readLocalPref(hostSeenPref(id)),
  });

  private readonly handover = computed(() => {
    const last = this.handovers()?.at(-1);
    return this.isHost() && last && last.to === this.selfId() && last.id !== this.seen() ? last : null;
  });

  protected readonly shown = computed(() => this.handover() !== null);

  protected readonly body = computed(() => {
    const notices = this.text().notices, from = this.handover()?.from;
    const name = from && this.members().find(m => m.id === from)?.name;
    return name ? `${this.copy.format(notices.becameHostBody, { name })} ${notices.becameHostCan}` : notices.becameHostCan;
  });

  protected readonly liveText = computed(() => (this.shown() ? `${this.text().notices.becameHostTitle}. ${this.body()}` : ''));

  protected dismiss(): void {
    const id = this.handover()?.id;
    if (!id) return;
    this.seen.set(id);
    this.prefs.writeLocalPref(hostSeenPref(this.roomId()), id);
  }

  protected seeRules(): void {
    this.dismiss();
    this.openRules.emit();
  }
}
