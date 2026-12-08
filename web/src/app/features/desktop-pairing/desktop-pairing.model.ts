import type { DataPlane } from '../../data-plane/data-plane';

export type RecentRoom = Awaited<ReturnType<DataPlane['forget']>>[number];

/** A row's state; `signing`, `confirm` and `pending` only as shown (DesktopPairing.rows), for a linked app not listed yet. */
export type DesktopRoomState = 'waiting' | 'joined' | 'host' | 'missing' | 'failed' | 'signing' | 'confirm' | 'pending';

export interface DesktopRoomRow {
  readonly id: string;
  readonly title: string;
  readonly state: DesktopRoomState;
  readonly problem?: string;
  /** The app's device, once linked: whether the room's roster lists it yet is read from the room (device-listing.ts). */
  readonly device?: string;
  /** Linked in a room not open here: nothing here vouched for its key, so the host confirms it by hand. */
  readonly byHand?: true;
}

export interface DesktopPairingRunState {
  readonly phrase: string;
  readonly href: string;
  readonly rooms: readonly DesktopRoomRow[];
  readonly linking: boolean;
  readonly outcome?: 'paired' | 'expired';
  readonly problem?: string;
}

export type DesktopLinker = (roomId: string, secret: string) => Promise<Record<string, unknown>>;
