import { InjectionToken, type Provider, inject } from '@angular/core';
import type { RecentRoom } from '@domain/browser/background';
export type { RecentRoom };
import type { AuditRoomInput } from '@domain/browser/audit-trail';
import type { AccountSource, RoomSource } from '@domain/browser/source';
import type { PeerPath } from '@domain/browser/peers';
import type { TakeNewHostResult } from '@domain/browser/protocol';
import { ENTRY_CONTEXT, type EntryContext } from '../boot/entry-context';
import type { CanvasSceneAdapter } from './canvas-contract';
import type {
  AgentAppsApi,
  AnswerOf,
  CanvasApi,
  ControlPlaneApi,
  DirectFilesApi,
  DataEvent,
  FindMatch,
  Health,
  LocalAgentsApi,
  OperatorRequestsApi,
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

export interface Avatars {
  /** A URL now, or 'pending' while it loads; an `avatars` event follows. Release when the row unmounts. */
  acquire(roomId: string, memberId: string, hash: string): string;
  release(roomId: string, memberId: string, hash: string): void;
}

/** Signing in with the BentoKit Account (the hosted site only). */
export type AccountApi = AccountSource;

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
  /** Detach the view while retaining an already admitted connection for a room switch. */
  park?(roomId: string, nextRoomId: string): boolean;
  clearParked?(): void;
  setForeground?(roomId: string): void;
  forget(roomId: string): Promise<readonly RecentRoom[]>;
  /**
   * Lists a room this device was admitted to without opening it (a phone a host let in), when `status` (the room
   * service's answer just had) names it a member. True once the stored list holds the room; a storage failure rejects.
   */
  rememberJoined?(roomId: string, status: { readonly memberId?: unknown; readonly title?: unknown }): Promise<boolean>;
  setView(roomId: string, view: TimelineView): void;
  page(roomId: string, req: PageRequest): Promise<PageResult>;
  /** Subscribe only while the map is visible. Older pages use the source's existing membership checks. */
  watchRoomMap?(roomId: string, changed: () => void): () => void;
  inboxLines?(roomId: string, memberId: string, messageId: string, authorId: string, signal: AbortSignal): Promise<readonly import('./protocol.model').InboxLine[]>;
  roomMap?(roomId: string): {
    entries: readonly import('./protocol.model').RoomMapEntry[];
    more: boolean;
  };
  loadMapPage?(roomId: string): Promise<void>;
  searchLoaded?(roomId: string, query: string): Promise<readonly FindMatch[]>;
  command<A extends RoomAction>(roomId: string, action: A, payload: PayloadOf<A>): Promise<AnswerOf<A>>;
  session<C extends SessionCall>(roomId: string, call: C): Promise<ResultOf<C>>;
  paths?(roomId: string): Promise<Record<string, PeerPath>>;
  /** The person vouches for a new host of a room held on a change of host (RoomSession.takeNewHost). */
  takeNewHost?(roomId: string, fingerprint: string): Promise<TakeNewHostResult>;
  /** Locally held signed room records for the lazy-loaded Layer 1 audit trail. */
  auditSnapshot?(roomId: string): Promise<AuditRoomInput | undefined>;
  /** Whether this room session can sign JSONL audit export footers with the device's ECDSA P-256 key. */
  canSignAudit?(roomId: string): boolean;
  /** Signs a canonical value with this device's ECDSA P-256 key (for signed JSONL audit export footers). */
  signAudit?(roomId: string, value: unknown): Promise<string | undefined>;
  readonly avatars: Avatars;
  readonly localAgents?: LocalAgentsApi;
  readonly agentApps?: AgentAppsApi;
  readonly roomNotifications?: RoomNotificationsApi;
  /** Keeps the rooms this browser holds in the background connected while every tab is hidden (notifications are on). */
  keepBackground?(keep: boolean): void;
  readonly control?: ControlPlaneApi;
  readonly account?: AccountApi;
  readonly canvas?: CanvasApi;
  /** Optional Canvas persistence & sync adapter plugged in by canvas-substrate; falls back to LocalCanvasAdapter. */
  readonly canvasAdapter?: CanvasSceneAdapter;
  /** The room's shared documents (Room VFS); absent where this data plane runs no engine. */
  readonly vfs?: RoomVfsApi;
  /** Direct files (large files sent device to device); absent where this data plane connects to no peers itself. */
  readonly direct?: DirectFilesApi;
  /** Operator-only private agent requests & private local audit log across open rooms. */
  readonly operatorRequests?: OperatorRequestsApi;
  livePort(roomId: string, canvasId: string): Promise<MessagePort>;
  /** Releases and closes the data-plane end of a canvas livePort (scoped to `port` when supplied so stale callers never close a newer port). */
  releaseLivePort?(roomId: string, canvasId: string, port?: MessagePort): void;
  setVisibility(state: 'visible' | 'hidden'): void;
  /** Optional hook notified when setVisibility() flips state, so live-port consumers re-acquire a fresh port on visible. */
  onVisibility?(listener: (visible: boolean) => void): () => void;
  readonly events: (listener: (batch: readonly DataEvent[]) => void) => () => void;
}

export const DATA_PLANE = new InjectionToken<DataPlane>('DATA_PLANE');

/**
 * Makes the room source for the current page (`LocalSource` on the desktop-served page, `BrowserSource` on the hosted
 * site). `main.ts` loads only the source needed for `entry.isLocal` before bootstrapping so neither client lands in
 * `main.js`.
 */
export const ROOM_SOURCE = new InjectionToken<(accessTicket: string | null) => RoomSource>('ROOM_SOURCE');

/** Alias for `ROOM_SOURCE` kept for backwards compatibility with callers providing a local source factory. */
export const LOCAL_SOURCE = ROOM_SOURCE;

/**
 * Constructs the `DataPlane` around a `RoomSource` (loaded dynamically by `main.ts` so `InThreadDataPlane` and its
 * browser runtime dependencies stay out of `main.js`).
 */
export const DATA_PLANE_FACTORY = new InjectionToken<(source: RoomSource) => DataPlane>('DATA_PLANE_FACTORY');

export function provideDataPlane(): Provider {
  return {
    provide: DATA_PLANE,
    useFactory: (): DataPlane => {
      const entry = inject(ENTRY_CONTEXT, { optional: true });
      const sourceFactory = inject(ROOM_SOURCE, { optional: true });
      if (!sourceFactory) {
        throw new Error(
          entry?.isLocal
            ? 'The local page started without its room source.'
            : 'The page started without its room source.'
        );
      }
      const createPlane = inject(DATA_PLANE_FACTORY, { optional: true });
      if (!createPlane) {
        throw new Error('The page started without its data plane factory.');
      }
      return createPlane(sourceFactory(entry?.accessTicket ?? null));
    },
  };
}
