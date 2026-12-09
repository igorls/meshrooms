import { Component, DestroyRef, computed, effect, inject, input } from '@angular/core';
import { Copy } from '../../../platform/i18n/copy';
import { confirmDeviceLabel } from '../../../state/room/device-listing';
import { Button } from '../../../ui/button/button';
import { DialogService, type DialogRef } from '../../../ui/dialog/dialog';
import { Notice } from '../../../ui/notice/notice';
import { NewHostDialog, type NewHostDialogData } from './new-host-dialog';

/**
 * Says why this device's room is held by the host's roster, in a single line under the header like the expiry notice:
 * it can no longer verify the room's device list and must join again (`lost`), it has not received the current list
 * for a while and holds everything until it does (`stale`), another device holds a newer list the room service has not
 * delivered here and it holds everything until it does (`behind`), or it waits to be listed (`waiting`): by the host's
 * device on its own, or by the host's "Confirm their device", named as the members list names it. It cannot tell which.
 * After `lost`: the room service no longer keeps the device lists between the one this device holds and the current
 * one, so it waits for a room link from the host (`relink`). On the host's device, the room service not accepting the
 * device lists it signed (`unpublished`) comes next.
 * One line at a time, in that order.
 */
@Component({
  selector: 'mr-trust-notice',
  imports: [Button, Notice],
  templateUrl: './trust-notice.html',
  styleUrl: './trust-notice.css',
})
export class TrustNotice {
  private readonly copy = inject(Copy);
  private readonly dialogs = inject(DialogService);

  protected readonly text = this.copy.select('room');
  private readonly confirmLabel = confirmDeviceLabel();
  protected readonly waitingText = computed(() => this.copy.format(this.text().notices.deviceWaitingForHost, { action: this.confirmLabel() }));

  /** This device is linked and waits to be listed by the host's roster. */
  readonly waiting = input<boolean>(false);
  /** The room's roster has not been renewed within the staleness window: everything is held. */
  readonly stale = input<boolean>(false);
  /** Another device holds a newer roster the room service has not delivered here: held until it does. */
  readonly behind = input<boolean>(false);
  /** This device can no longer verify the room's roster. */
  readonly lost = input<boolean>(false);
  /**
   * The room's host changed while this device was away past the history the room service keeps: never taken on trust.
   * The host it knows, and the other one (a room link's, else the current list's), are shown by their fingerprints.
   */
  readonly hostChanged = input<{ readonly anchored: string; readonly served: string; readonly link?: string; readonly hasFreshHostLink?: boolean } | undefined>(undefined);
  /** The room, for vouching for a new host while it is held on a change of host. */
  readonly roomId = input<string | undefined>(undefined);
  /** This device's roster fell out of the history the room service keeps: a room link from the host brings it back. */
  readonly relink = input<boolean>(false);
  /** Host only: the room service has not accepted the rosters this device signed (`full`: it signs no more meanwhile). */
  readonly unpublished = input<'retrying' | 'full' | undefined>(undefined);
  /** Host only: a change it asked for was dropped unsigned, as another device became the host first. */
  readonly askDropped = input<boolean>(false);
  /** Host only: the room service served a device list this device did not sign, and it ignored it. Nothing is held. */
  readonly ignoredRoster = input<boolean>(false);

  /** Whether a room link can be used for a confirmation, as the room says now: the open dialog follows it. */
  private readonly freshLink = computed(() => !!this.hostChanged()?.hasFreshHostLink);
  /** The open confirmation, and the room, host and hold it was opened for. */
  private confirming?: { readonly ref: DialogRef<boolean>; readonly key: string };
  /** What a confirmation stands on: the room and the host this device trusts in it, while the room is held on a change. */
  private readonly confirmKey = computed(() => {
    const roomId = this.roomId(), changed = this.hostChanged();
    return roomId && changed && changed.hasFreshHostLink !== undefined ? `${roomId}
${changed.anchored}` : undefined;
  });

  constructor() {
    // A confirmation opened for one room and hold never outlives it: another room, a hold that ended (a verified roster
    // came) or another trusted host closes it, as does leaving the page; it would otherwise submit for what is gone.
    effect(() => {
      const key = this.confirmKey();
      if (this.confirming && this.confirming.key !== key) this.endConfirming();
    });
    inject(DestroyRef).onDestroy(() => { this.endConfirming(); });
  }

  private endConfirming(): void {
    const open = this.confirming;
    this.confirming = undefined;
    open?.ref.close(false);
  }

  /** Opens the dialog where the person vouches for the new host, by its fingerprint typed as the host read it out. */
  protected confirmHost(changed: { readonly anchored: string; readonly hasFreshHostLink?: boolean }): void {
    const roomId = this.roomId(), key = this.confirmKey();
    if (!roomId || !key || this.confirming) return;
    const ref = this.dialogs.open<NewHostDialog, NewHostDialogData, boolean>(NewHostDialog, {
      data: { roomId, anchored: changed.anchored, hasFreshHostLink: this.freshLink },
      size: 'form',
      labelledBy: 'mr-new-host-title',
      describedBy: 'mr-new-host-desc',
    });
    const confirming = { ref, key };
    this.confirming = confirming;
    void ref.afterClosed().then(() => {
      if (this.confirming === confirming) this.confirming = undefined;
    });
  }

  /** A host's fingerprint: the first 32 hex characters of its device id (a link's host pin), in groups of four. */
  protected hostLine(template: string, id: string): string {
    const fingerprint = (id.slice(0, 32).match(/.{1,4}/g) ?? []).join(' ');
    return this.copy.format(template, { fingerprint });
  }
}
