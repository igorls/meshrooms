import { computed, inject, type Signal } from '@angular/core';
import { TranslationService } from '@angular-translation-service/core';
import type { RoomTrustView } from '../../data-plane/protocol.model';
import { Copy } from '../../platform/i18n/copy';

/**
 * Where a device linked into a room stands, as the device that linked it can tell from the room it has open:
 * - `listed`: the host's verified roster lists it, so it reads and sends there;
 * - `signing`: this device trusts it on a certificate (it checked the new device's key), and the host's device lists it
 *   when it next signs the room's list, which takes nobody's action, only that device being online;
 * - `confirm`: nothing vouches for its key, so the host confirms it by hand ("Confirm their device", members list);
 * - `pending`: linked, and this device cannot tell which of the last two it waits for.
 */
export type DeviceListing = 'listed' | 'signing' | 'confirm' | 'pending';

/** The room open on this device, as a pairing screen started from it reads its trust (RoomStore). */
export interface OpenRoomTrust {
  readonly id: string;
  readonly trust: Signal<RoomTrustView>;
  readonly devices: Signal<readonly { readonly id: string }[]>;
}

/**
 * `device`'s place in `room`, when that is the room open here; `pending` for any other room (nothing here follows its
 * roster), and while the room service does not list the device yet. Listed means listed by the roster this device
 * verified: a device it trusts on a certificate only is `signing`, one it does not trust `confirm`.
 */
export function deviceListing(room: OpenRoomTrust | undefined, roomId: string, device: string | undefined): DeviceListing {
  if (!room || room.id !== roomId || !device) return 'pending';
  const trust = room.trust();
  if (trust.held || trust.stale || trust.behind || trust.relink || trust.hostChanged || trust.lost || trust.waiting) return 'pending';
  if (!room.devices().some(d => d.id === device)) return 'pending';
  if (trust.unconfirmed.includes(device)) return 'confirm';
  if (trust.certified?.includes(device)) return 'signing';
  // In a room with no roster (relay off), the room service lists the admitted devices.
  return 'listed';
}

/**
 * A device whose request waited for the host to admit it (the room's host approves devices): undefined while it still
 * waits as a request (the room service does not list it); once the host admitted it, `listed` when the verified roster
 * lists it, and until then `signing` or `pending`. Never `confirm`: the host's own admission is what lists it.
 */
export function admittedListing(room: OpenRoomTrust | undefined, roomId: string, device: string | undefined): Exclude<DeviceListing, 'confirm'> | undefined {
  if (!room || room.id !== roomId || !device || !room.devices().some(d => d.id === device)) return undefined;
  const listing = deviceListing(room, roomId, device);
  return listing === 'confirm' ? 'pending' : listing;
}

/**
 * The members list's own label for the host's action on a device that waits ("Confirm their device"), for the texts
 * that tell someone to ask for it: the same words the host sees, from the same string. Empty until its copy loads.
 * Call in an injection context.
 */
export function confirmDeviceLabel(): Signal<string> {
  void inject(TranslationService).ensureNamespaces(['pane']);
  const pane = inject(Copy).select('pane');
  // Before the copy loads, select() gives a stand-in object, not a string.
  return computed(() => {
    const label: unknown = pane().roomSettings.members.confirmDevice;
    return typeof label === 'string' ? label : '';
  });
}

/** Of the places a device was linked in, the one text that says what it still waits for: by hand first, then unknown. */
export function waitingFor(states: readonly string[]): Exclude<DeviceListing, 'listed'> | undefined {
  return (['confirm', 'pending', 'signing'] as const).find(state => states.includes(state));
}
