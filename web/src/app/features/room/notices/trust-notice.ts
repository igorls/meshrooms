import { Component, computed, inject, input } from '@angular/core';
import { Copy } from '../../../platform/i18n/copy';
import { confirmDeviceLabel } from '../../../state/room/device-listing';
import { Notice } from '../../../ui/notice/notice';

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
  imports: [Notice],
  templateUrl: './trust-notice.html',
  styleUrl: './trust-notice.css',
})
export class TrustNotice {
  private readonly copy = inject(Copy);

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
  readonly hostChanged = input<{ readonly anchored: string; readonly served: string; readonly link?: string } | undefined>(undefined);
  /** This device's roster fell out of the history the room service keeps: a room link from the host brings it back. */
  readonly relink = input<boolean>(false);
  /** Host only: the room service has not accepted the rosters this device signed (`full`: it signs no more meanwhile). */
  readonly unpublished = input<'retrying' | 'full' | undefined>(undefined);
  /** Host only: a change it asked for was dropped unsigned, as another device became the host first. */
  readonly askDropped = input<boolean>(false);
  /** Host only: the room service served a device list this device did not sign, and it ignored it. Nothing is held. */
  readonly ignoredRoster = input<boolean>(false);

  /** A host's fingerprint: the first 32 hex characters of its device id (a link's host pin), in groups of four. */
  protected hostLine(template: string, id: string): string {
    const fingerprint = (id.slice(0, 32).match(/.{1,4}/g) ?? []).join(' ');
    return this.copy.format(template, { fingerprint });
  }
}
