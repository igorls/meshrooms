import type { DataPlane } from '../../data-plane/data-plane';

export type RecentRoom = Awaited<ReturnType<DataPlane['forget']>>[number];

export type DesktopRoomState = 'waiting' | 'joined' | 'host' | 'missing' | 'failed';

export interface DesktopRoomRow {
  readonly id: string;
  readonly title: string;
  readonly state: DesktopRoomState;
  readonly problem?: string;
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
