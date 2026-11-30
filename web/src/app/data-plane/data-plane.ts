import { InjectionToken, type Provider, inject } from '@angular/core';
import type { RecentRoom } from '@domain/browser/background';
import { BrowserSource } from '@domain/browser/source';
import { LocalSource } from '@domain/browser/local-source';
import type { PeerPath } from '@domain/browser/peers';
import { ENTRY_CONTEXT, type EntryContext } from '../boot/entry-context';
import type {
  AgentAppsApi,
  AnswerOf,
  CanvasApi,
  ControlPlaneApi,
  DataEvent,
  FindMatch,
  Health,
  LocalAgentsApi,
  PageRequest,
  PageResult,
  PayloadOf,
  ResultOf,
  RoomAction,
  RoomVfsApi,
  RoomInfo,
  RoomNotificationsApi,
  SessionCall,
  StartResult,
  TimelineView,
} from './protocol.model';
import { InThreadDataPlane } from './in-thread-data-plane';

export interface Avatars {
  /** A URL now, or 'pending' while it loads; an `avatars` event follows. Release when the row unmounts. */
  acquire(roomId: string, memberId: string, hash: string): string;
  release(roomId: string, memberId: string, hash: string): void;
}

export interface DataPlane {
  readonly isLocal: boolean;
  readonly label: string;
  start(entry: EntryContext): Promise<StartResult>;
  health(): Promise<Health>;
  roomInfo(roomId: string): Promise<RoomInfo>;
  roomOrigin(roomId: string): string;
  open(roomId: string, view: TimelineView): Promise<void>;
  close(roomId: string): Promise<void>;
  leave(roomId: string): void;
  setForeground?(roomId: string): void;
  forget(roomId: string): Promise<readonly RecentRoom[]>;
  setView(roomId: string, view: TimelineView): void;
  page(roomId: string, req: PageRequest): Promise<PageResult>;
  searchLoaded?(roomId: string, query: string): Promise<readonly FindMatch[]>;
  command<A extends RoomAction>(roomId: string, action: A, payload: PayloadOf<A>): Promise<AnswerOf<A>>;
  session<C extends SessionCall>(roomId: string, call: C): Promise<ResultOf<C>>;
  paths?(roomId: string): Promise<Record<string, PeerPath>>;
  readonly avatars: Avatars;
  readonly localAgents?: LocalAgentsApi;
  readonly agentApps?: AgentAppsApi;
  readonly roomNotifications?: RoomNotificationsApi;
  readonly control?: ControlPlaneApi;
  readonly canvas?: CanvasApi;
  /** The room's shared documents (Room VFS); absent where this data plane runs no engine. */
  readonly vfs?: RoomVfsApi;
  livePort(roomId: string, canvasId: string): Promise<MessagePort>;
  setVisibility(state: 'visible' | 'hidden'): void;
  readonly events: (listener: (batch: readonly DataEvent[]) => void) => () => void;
}

export const DATA_PLANE = new InjectionToken<DataPlane>('DATA_PLANE');

export function provideDataPlane(): Provider {
  return {
    provide: DATA_PLANE,
    useFactory: (): DataPlane => {
      const entry = inject(ENTRY_CONTEXT, { optional: true });
      const source = entry?.isLocal
        ? new LocalSource(entry.accessTicket)
        : new BrowserSource();
      return new InThreadDataPlane(source);
    },
  };
}
