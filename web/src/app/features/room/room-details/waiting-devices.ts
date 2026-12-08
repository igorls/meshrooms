import type { BrowserMember } from '@domain/browser/protocol';

/** A member's device the room service lists and the host's roster does not, by the key it is listed under. */
export interface WaitingDevice {
  readonly id: string;
  readonly publicKey: string;
}

/** The host confirms these devices of `member`, with the keys it was shown (BrowserPeers.confirmDevices). */
export interface ConfirmDevices {
  readonly member: BrowserMember;
  readonly devices: readonly WaitingDevice[];
}
