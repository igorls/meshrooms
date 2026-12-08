import type { LinkState, PairCommander, PairLinker, PhoneRoomState, PhoneSeen } from '@domain/browser/phone-pairing';
import type { DataPlane } from '../../data-plane/data-plane';

export type RecentRoom = Awaited<ReturnType<DataPlane['forget']>>[number];

export interface PhoneAsking {
  readonly label: string;
  readonly fingerprint: string;
}

export interface PhonePairingConfig {
  readonly rooms: readonly RecentRoom[];
  readonly name: string;
  readonly device?: string;
  readonly link?: PairLinker;
  readonly command?: PairCommander;
  readonly asking?: PhoneAsking;
}

export type PhonePairingStage = 'qr' | 'confirm' | 'linking' | 'done' | 'expired';
export type PhonePairingMode = 'qr' | 'code';

export interface PhonePairingRoomResult {
  readonly state: LinkState;
  readonly problem?: string;
  /** The phone's device, once linked: whether the room's roster lists it yet is read from the room (device-listing.ts). */
  readonly device?: string;
  /** Linked in a room not open here: nothing here vouched for its key, so the host confirms it by hand. */
  readonly byHand?: true;
}

export interface PhonePairingRunState {
  readonly mode: PhonePairingMode;
  readonly code?: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly stage: PhonePairingStage;
  readonly chosen: readonly string[];
  readonly shown: readonly RecentRoom[];
  readonly seen?: PhoneSeen;
  readonly looking: boolean;
  readonly filing: boolean;
  readonly results: Readonly<Record<string, PhonePairingRoomResult>>;
  readonly problem?: string;
  readonly failure?: string;
  readonly copied: boolean;
}

export type PhoneLandingStage = 'consent' | 'asking' | 'waiting' | 'done' | 'expired';

export interface PhoneLandingRoom {
  readonly id: string;
  readonly state: PhoneRoomState;
  readonly title?: string;
  readonly problem?: string;
  /** When this phone's request in the room expires, as its status says: how long a wait for the host lasts. */
  readonly expiresAt?: number;
}
