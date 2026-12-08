/**
 * Browser Room VFS Session Adapter (`src/browser/vfs-browser.ts`).
 *
 * Bridges the browser's dedicated persistent `IndexedDbVfsStore` (`meshrooms-vfs-v1`) and
 * `VfsRoomEngine` onto `RoomSession.vfs`, matching the exact `RoomVfsApi` semantics
 * (`web/src/app/data-plane/protocol.model.ts`) while:
 * - Lazy-loading VFS chunks and opening IndexedDB ONLY when Docs/VFS is accessed or an inbound
 *   `vfs-*` frame arrives (zero overhead for chat-only rooms).
 * - Refusing non-persistent `MemoryVfsStore` fallbacks in production (marks `unavailable`
 *   permanently rather than silently minting epochs or keys in ephemeral memory).
 * - Applying exponential backoff on transient open failures and deduplicating `epoch-updated`
 *   state emissions.
 */
import { VfsError } from './vfs/constants';
import type {
  VfsChangeEvent,
  VfsDeleteResult,
  VfsDiffResult,
  VfsDocSummary,
  VfsHistoryEntry,
  VfsReadDocResult,
  VfsRevertResult,
  VfsRevisionAttribution,
  VfsRoomEngine,
  VfsWriteResult,
} from './vfs/engine';
import type { VfsRoomStore, VfsStore } from './vfs/store';
import type { OpenBrowserVfsStoreOptions, OpenBrowserVfsStoreResult } from './vfs/store-indexeddb';
import type { VfsPacket, VfsRecordPacket } from './vfs/wire';
import type { SignFn } from './relay-crypto';
import { identity, sign } from './storage';

export type VfsSaved = Omit<VfsWriteResult, 'outbound'>;
export type VfsReverted = Omit<VfsRevertResult, 'outbound'>;
export type VfsRemoved = Omit<VfsDeleteResult, 'outbound'>;

/**
 * `waiting-roster`: the room's documents have no key here yet because the host's roster does not list this device: the
 * host's device confirms it once online. `waiting-epoch`: no key yet for another reason (the room has none, or a member
 * has not granted it).
 */
export type VfsRoomState = {
  readonly status: 'loading' | 'waiting-epoch' | 'waiting-roster' | 'ready' | 'unavailable';
  readonly epoch: number;
  readonly error?: string;
};

/** Per-room VFS operations exposed on `RoomSession.vfs` (matching `RoomVfsApi` without `roomId`). */
export interface RoomSessionVfs {
  state(): VfsRoomState;
  list(opts?: { readonly includeDeleted?: boolean }): Promise<readonly VfsDocSummary[]>;
  read(nodeIdOrPath: string, opts?: { readonly rev?: string }): Promise<VfsReadDocResult>;
  write(
    nodeIdOrPath: string,
    text: string,
    opts?: { readonly createOnly?: boolean; readonly baseRev?: string; readonly message?: string },
  ): Promise<VfsSaved>;
  history(nodeIdOrPath: string, opts?: { readonly limit?: number }): Promise<readonly VfsHistoryEntry[]>;
  attributeRevision?(nodeIdOrPath: string, opts?: { readonly sinceRev?: string }): Promise<VfsRevisionAttribution>;
  diff(nodeIdOrPath: string, fromRev: string, toRev?: string): Promise<VfsDiffResult>;
  revert(
    nodeIdOrPath: string,
    targetCommitId: string,
    opts?: { readonly baseRev?: string; readonly message?: string },
  ): Promise<VfsReverted>;
  remove(nodeIdOrPath: string, opts?: { readonly message?: string }): Promise<VfsRemoved>;
  restore(nodeIdOrPath: string, opts?: { readonly message?: string }): Promise<VfsRemoved>;
  changes(listener: (event: VfsChangeEvent) => void): () => void;
}

export type BrowserVfsOpenParams = {
  memberId: string;
  isHost: boolean;
  /** False when admitted on a room service without relay/roster support (transient until relay appears). */
  relayEnabled?: boolean;
  /** Optional explicit device credentials (defaults to browser `identity()` + `sign`). */
  deviceId?: string;
  signPublicKey?: string;
  encPrivateKey?: CryptoKey;
  encVersion?: number;
  signFn?: SignFn;
  /** Optional explicit store (for deterministic unit/integration tests). */
  store?: VfsStore;
  /** Optional `openBrowserVfsStore` options when opening IndexedDB. */
  storeOptions?: OpenBrowserVfsStoreOptions;
  /** Optional override for `openBrowserVfsStore` (for testing non-persistent / failure handling). */
  openStore?: (options?: OpenBrowserVfsStoreOptions) => Promise<OpenBrowserVfsStoreResult>;
  /** Optional explicit 32-byte device seal key (derived from `encPrivateKey` when omitted). */
  deviceSealKey?: Uint8Array;
};

export type BrowserVfsActivateReason = 'user' | 'frame' | 'revocation-check';

export type BrowserVfsSessionOptions = {
  roomId: string;
  /** Broadcasts outbound VFS record packets produced by local mutations (WebRTC-first + paced relay). */
  broadcast: (packets: readonly VfsPacket[]) => void;
  /** Attaches or detaches the live `VfsRoomEngine` on `BrowserPeers` once opened / closed. */
  attachEngine?: (engine: VfsRoomEngine | undefined, opts?: { allowBootstrapEpoch1?: boolean }) => void;
  /** Clears lazy inbound frame/roster hints on permanent failure or close so frames drop early. */
  clearFrameHint?: () => void;
  /** Injectable persistence marker checks (defaults to `localStorage` `meshrooms:vfs-active:<roomId>`). */
  hasPersistedEpochHint?: () => boolean;
  markPersistedEpochHint?: () => void;
  clearPersistedEpochHint?: () => void;
  now?: () => number;
  /**
   * Whether this device may open the room's documents now. False while the verified roster has not shared the room's
   * documents and canvas with it (history for newcomers off) or while it has a roster anchor it has not verified yet: it
   * opens no store and no engine, and opens them at the next activation once this says yes.
   */
  mayOpen?: () => boolean;
};

export interface BrowserVfsRuntime {
  readonly engine: VfsRoomEngine;
  readonly roomStore: VfsRoomStore;
  readonly deviceSealKey: Uint8Array;
  readonly sign: SignFn;
}

export interface BrowserVfsController extends RoomSessionVfs {
  /** Records admitted room parameters without eagerly opening IndexedDB (lazy activation). */
  setAdmittedParams(params: BrowserVfsOpenParams): void;
  /** Activates lazy VFS open if admitted parameters are already known (idempotent). */
  activate(opts?: { reason?: BrowserVfsActivateReason }): Promise<void>;
  /** Opens again what an earlier activation could not open while `mayOpen` said no; nothing if it was never activated. */
  resume(): void;
  /** Opens the VFS store + `VfsRoomEngine` with backoff & permanent-failure guards. */
  ensureOpen(params: BrowserVfsOpenParams): Promise<void>;
  /** Attaches an already-opened `VfsRoomEngine` directly (primarily for deterministic tests). */
  attachOpenedEngine(
    engine: VfsRoomEngine,
    owned?: { store?: VfsStore; roomStore?: VfsRoomStore; deviceSealKey?: Uint8Array; sign?: SignFn },
  ): void;
  /** Exposes the opened VFS runtime so lazy family engines (e.g. Canvas) share the same room store & keyring. */
  getRuntime(): BrowserVfsRuntime | undefined;
  /** Closes the engine and releases IndexedDB handles cleanly. */
  close(): Promise<void>;
}

const OPEN_BACKOFF_BASE_MS = 2_000;
const OPEN_BACKOFF_MAX_MS = 60_000;
const RELAY_REQUIRED_ERROR = 'Shared documents require a relay-enabled room service.';
const PERMANENT_OPEN_ERROR_CODES = new Set<string>([
  'VFS_KEY_COMMIT_MISMATCH',
  'VFS_INVALID_KEY',
]);

const vfsActiveMarkerKey = (roomId: string): string => `meshrooms:vfs-active:${roomId}`;

export function hasPersistedVfsRoomMarker(roomId: string): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(vfsActiveMarkerKey(roomId)) === '1';
  } catch {
    return false;
  }
}

export function setPersistedVfsRoomMarker(roomId: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(vfsActiveMarkerKey(roomId), '1');
  } catch {
    // Non-DOM or storage-restricted environment.
  }
}

export function clearPersistedVfsRoomMarker(roomId: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(vfsActiveMarkerKey(roomId));
  } catch {
    // Non-DOM or storage-restricted environment.
  }
}

function stripOutbound<T extends { outbound: VfsRecordPacket[] }>(result: T): Omit<T, 'outbound'> {
  const { outbound: _outbound, ...clean } = result;
  return clean;
}

function describeError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err);
}

function isPermanentOpenError(err: unknown): boolean {
  return err instanceof VfsError && PERMANENT_OPEN_ERROR_CODES.has(err.code);
}

/** Where an open engine's documents stand: ready with a key, or waiting for one (and why). */
function engineStatus(engine: VfsRoomEngine): VfsRoomState['status'] {
  if (engine.keyring.activeEpoch >= 1) return 'ready';
  return engine.epochState === 'waiting-for-roster' ? 'waiting-roster' : 'waiting-epoch';
}

function isWaiting(status: VfsRoomState['status']): boolean {
  return status === 'waiting-epoch' || status === 'waiting-roster';
}

function sameState(a: VfsRoomState, b: VfsRoomState): boolean {
  return a.status === b.status && a.epoch === b.epoch && a.error === b.error;
}

/**
 * Creates a per-room browser VFS controller.
 * - Starts in `{ status: 'loading', epoch: 0 }` and activates lazily on first VFS API call,
 *   `changes()` subscription, or inbound `vfs-*` frame.
 * - Fails open for chat: if IndexedDB is unavailable/non-persistent or fails to open, transitions
 *   to `{ status: 'unavailable', epoch: 0, error }` and never throws into the room's chat loop.
 */
export function createBrowserVfsSession(options: BrowserVfsSessionOptions): BrowserVfsController {
  const { roomId, broadcast, attachEngine, clearFrameHint } = options;
  const hasPersistedEpochHint = options.hasPersistedEpochHint ?? (() => hasPersistedVfsRoomMarker(roomId));
  const markPersistedEpochHint = options.markPersistedEpochHint ?? (() => setPersistedVfsRoomMarker(roomId));
  const now = options.now ?? (() => Date.now());

  let currentState: VfsRoomState = { status: 'loading', epoch: 0 };
  let lastEmittedState: VfsRoomState = currentState;
  let engine: VfsRoomEngine | undefined;
  let ownedStore: VfsStore | undefined;
  let ownedRoomStore: VfsRoomStore | undefined;
  let ownedDeviceSealKey: Uint8Array | undefined;
  let ownedSign: SignFn | undefined;
  let unsubEngine: (() => void) | undefined;
  let openPromise: Promise<void> | undefined;
  let admittedParams: BrowserVfsOpenParams | undefined;
  let activated = false;
  let allowBootstrapEpoch1 = false;
  let relayUnavailable = false;
  let openFailures = 0;
  let nextOpenAttemptAt = 0;
  let permanentFailure = false;
  let closed = false;
  let lastCursor = 0;

  const listeners = new Set<(event: VfsChangeEvent) => void>();

  const emitToListeners = (event: VfsChangeEvent): void => {
    if (event.cursor > lastCursor) lastCursor = event.cursor;
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // Passive UI listeners must never disrupt VFS state transitions.
      }
    }
  };

  const updateState = (next: VfsRoomState, emitSyntheticIfChanged: boolean): void => {
    currentState = next;
    if (!emitSyntheticIfChanged || sameState(lastEmittedState, next)) return;
    lastEmittedState = next;
    emitToListeners({
      cursor: ++lastCursor,
      kind: 'epoch-updated',
      roomId,
      epoch: next.epoch,
      at: now(),
      source: 'remote',
    });
  };

  const latchPermanentFailure = (error: string): void => {
    permanentFailure = true;
    clearFrameHint?.();
    updateState({ status: 'unavailable', epoch: 0, error }, true);
  };

  const syncStateFromEngine = (emitSyntheticIfChanged: boolean): void => {
    if (!engine) return;
    const epoch = engine.keyring.activeEpoch;
    if (epoch >= 1) markPersistedEpochHint();
    updateState({ status: engineStatus(engine), epoch }, emitSyntheticIfChanged);
  };

  const wireEngine = (
    nextEngine: VfsRoomEngine,
    owned?: { store?: VfsStore; roomStore?: VfsRoomStore; deviceSealKey?: Uint8Array; sign?: SignFn },
  ): void => {
    unsubEngine?.();
    engine = nextEngine;
    ownedStore = owned?.store;
    ownedRoomStore = owned?.roomStore;
    ownedDeviceSealKey = owned?.deviceSealKey;
    ownedSign = owned?.sign;
    openFailures = 0;
    nextOpenAttemptAt = 0;
    unsubEngine = nextEngine.onChange(event => {
      if (event.kind === 'epoch-updated') {
        const epoch = nextEngine.keyring.activeEpoch;
        if (epoch >= 1) markPersistedEpochHint();
        currentState = { status: engineStatus(nextEngine), epoch };
        lastEmittedState = currentState;
      }
      const cursor = event.cursor > lastCursor ? event.cursor : ++lastCursor;
      emitToListeners(cursor === event.cursor ? event : { ...event, cursor });
    });
    syncStateFromEngine(true);
    attachEngine?.(nextEngine, {
      allowBootstrapEpoch1: allowBootstrapEpoch1 || nextEngine.keyring.activeEpoch >= 1,
    });
  };

  const requireEngine = (): VfsRoomEngine => {
    if (closed || !engine) {
      if (isWaiting(currentState.status)) {
        throw new VfsError('VFS_EPOCH_UNINITIALIZED', "The room's documents are not set up yet.");
      }
      throw new VfsError(
        'VFS_STORAGE_CLOSED',
        currentState.error ?? "The room's documents are not available.",
      );
    }
    return engine;
  };

  const requireWritableEngine = (): VfsRoomEngine => {
    const active = requireEngine();
    const epoch = active.keyring.activeEpoch;
    if (epoch < 1 || isWaiting(currentState.status)) {
      throw new VfsError('VFS_EPOCH_UNINITIALIZED', "The room's documents are not set up yet.");
    }
    if (currentState.status !== 'ready') {
      throw new VfsError(
        'VFS_STORAGE_CLOSED',
        currentState.error ?? "The room's documents are not available.",
      );
    }
    return active;
  };

  const closeResources = async (
    eng: VfsRoomEngine | undefined,
    rStore: VfsRoomStore | undefined,
    st: VfsStore | undefined,
  ): Promise<void> => {
    if (eng) {
      try { await eng.close(); } catch { /* Best-effort close. */ }
    }
    if (rStore) {
      try { await rStore.close(); } catch { /* Best-effort close. */ }
    }
    if (st) {
      try { await st.close(); } catch { /* Best-effort close. */ }
    }
  };

  const ensureOpenImpl = async (
    params: BrowserVfsOpenParams,
    reason: BrowserVfsActivateReason = 'user',
  ): Promise<void> => {
    admittedParams = params;
    activated = true;
    if (reason !== 'revocation-check') allowBootstrapEpoch1 = true;
    if (closed || permanentFailure) return;
    if (params.relayEnabled === false) {
      relayUnavailable = true;
      updateState({ status: 'unavailable', epoch: 0, error: RELAY_REQUIRED_ERROR }, true);
      return;
    }
    relayUnavailable = false;
    if (engine) {
      if (allowBootstrapEpoch1) attachEngine?.(engine, { allowBootstrapEpoch1: true });
      syncStateFromEngine(true);
      return;
    }
    if (openPromise) return openPromise;
    if (options.mayOpen && !options.mayOpen()) return;
    if (now() < nextOpenAttemptAt) return;
    openPromise = (async () => {
      let store: VfsStore | undefined;
      let roomStore: VfsRoomStore | undefined;
      let openedEngine: VfsRoomEngine | undefined;
      try {
        const id =
          params.deviceId && params.encPrivateKey && params.signFn
            ? {
                id: params.deviceId,
                publicKey: params.signPublicKey,
                encPrivateKey: params.encPrivateKey,
                encVersion: params.encVersion ?? 1,
                signFn: params.signFn,
              }
            : await identity().then(i => ({
                id: i.id,
                publicKey: i.publicKey,
                encPrivateKey: i.encKeys.privateKey,
                encVersion: i.encVersion,
                signFn: sign,
              }));

        if (closed) return;

        const [{ VfsRoomEngine: EngineClass }, storeMod] = await Promise.all([
          import('./vfs/engine'),
          import('./vfs/store-indexeddb'),
        ]);
        if (closed) return;

        if (params.store) {
          store = params.store;
        } else {
          const openStoreFn = params.openStore ?? storeMod.openBrowserVfsStore;
          const openedStore = await openStoreFn(params.storeOptions);
          if (!openedStore.persistent) {
            await closeResources(undefined, undefined, openedStore.store);
            if (closed) return;
            latchPermanentFailure(openedStore.reason || 'IndexedDB storage is unavailable.');
            return;
          }
          store = openedStore.store;
        }
        if (closed) {
          await closeResources(undefined, undefined, params.store ? undefined : store);
          return;
        }

        roomStore = await store.openRoom(roomId);
        if (closed) {
          await closeResources(undefined, roomStore, params.store ? undefined : store);
          return;
        }

        openedEngine = await EngineClass.open({
          roomId,
          store: roomStore,
          selfMemberId: params.memberId,
          selfDeviceId: id.id,
          selfSignPublicKey: id.publicKey,
          selfRole: 'human',
          selfEncPrivateKey: id.encPrivateKey,
          selfEncVersion: id.encVersion,
          sign: id.signFn,
          ...(params.deviceSealKey ? { deviceSealKey: params.deviceSealKey } : {}),
          isHost: params.isHost,
          now,
        });
        if (closed) {
          await closeResources(openedEngine, roomStore, params.store ? undefined : store);
          return;
        }

        wireEngine(openedEngine, {
          store: params.store ? undefined : store,
          roomStore,
          deviceSealKey: openedEngine.getDeviceSealKey(),
          sign: id.signFn,
        });
      } catch (err) {
        await closeResources(openedEngine, roomStore, params.store ? undefined : store);
        if (closed) return;
        const message = describeError(err);
        if (isPermanentOpenError(err)) {
          latchPermanentFailure(message);
        } else {
          openFailures++;
          const delay = Math.min(OPEN_BACKOFF_MAX_MS, OPEN_BACKOFF_BASE_MS * (2 ** (openFailures - 1)));
          nextOpenAttemptAt = now() + delay;
          updateState({ status: 'unavailable', epoch: 0, error: message }, true);
        }
      } finally {
        openPromise = undefined;
      }
    })();
    return openPromise;
  };

  const activateImpl = async (reason: BrowserVfsActivateReason = 'user'): Promise<void> => {
    activated = true;
    if (reason !== 'revocation-check') allowBootstrapEpoch1 = true;
    if (closed || permanentFailure) return;
    if (admittedParams?.relayEnabled === false) {
      relayUnavailable = true;
      updateState({ status: 'unavailable', epoch: 0, error: RELAY_REQUIRED_ERROR }, true);
      return;
    }
    if (engine) {
      if (allowBootstrapEpoch1) attachEngine?.(engine, { allowBootstrapEpoch1: true });
      return;
    }
    if (admittedParams) {
      await ensureOpenImpl(admittedParams, reason);
    }
  };

  const ensureReadyForCall = async (): Promise<void> => {
    allowBootstrapEpoch1 = true;
    if (!engine && admittedParams && !closed && !permanentFailure) {
      await activateImpl('user');
    } else if (engine && !closed && !permanentFailure) {
      attachEngine?.(engine, { allowBootstrapEpoch1: true });
    }
  };

  return {
    state(): VfsRoomState {
      // Whether the host's roster lists this device can change without a document event: read it again while waiting.
      if (engine && !closed && isWaiting(currentState.status)) {
        const status = engineStatus(engine);
        if (isWaiting(status) && status !== currentState.status) currentState = { ...currentState, status };
      }
      return currentState;
    },

    setAdmittedParams(params: BrowserVfsOpenParams): void {
      if (closed || permanentFailure) return;
      admittedParams = params;
      if (params.relayEnabled === false) {
        relayUnavailable = true;
        updateState({ status: 'unavailable', epoch: 0, error: RELAY_REQUIRED_ERROR }, true);
        return;
      }
      if (relayUnavailable) {
        relayUnavailable = false;
        if (engine) {
          syncStateFromEngine(true);
        } else {
          updateState({ status: 'loading', epoch: 0 }, true);
        }
      }
      const hasMarker = hasPersistedEpochHint();
      if (hasMarker) allowBootstrapEpoch1 = true;
      if ((activated || hasMarker) && !engine) {
        void ensureOpenImpl(params, allowBootstrapEpoch1 ? 'user' : 'revocation-check');
      }
    },

    activate(opts?: { reason?: BrowserVfsActivateReason }): Promise<void> {
      return activateImpl(opts?.reason ?? 'user');
    },

    resume(): void {
      if (!activated || engine || !admittedParams || closed || permanentFailure) return;
      void ensureOpenImpl(admittedParams, allowBootstrapEpoch1 ? 'user' : 'revocation-check');
    },

    attachOpenedEngine(nextEngine, owned) {
      if (closed) return;
      activated = true;
      allowBootstrapEpoch1 = true;
      wireEngine(nextEngine, owned);
    },

    getRuntime(): BrowserVfsRuntime | undefined {
      if (closed || !engine || !ownedRoomStore || !ownedDeviceSealKey || !ownedSign) return undefined;
      return {
        engine,
        roomStore: ownedRoomStore,
        deviceSealKey: ownedDeviceSealKey,
        sign: ownedSign,
      };
    },

    ensureOpen(params: BrowserVfsOpenParams): Promise<void> {
      return ensureOpenImpl(params, 'user');
    },

    async list(opts?: { readonly includeDeleted?: boolean }): Promise<readonly VfsDocSummary[]> {
      await ensureReadyForCall();
      const active = requireEngine();
      return active.listDocs(opts ? { includeDeleted: opts.includeDeleted } : undefined);
    },

    async read(nodeIdOrPath: string, opts?: { readonly rev?: string }): Promise<VfsReadDocResult> {
      await ensureReadyForCall();
      const active = requireEngine();
      return active.readDoc(nodeIdOrPath, opts ? { rev: opts.rev } : undefined);
    },

    async write(
      nodeIdOrPath: string,
      text: string,
      opts?: { readonly createOnly?: boolean; readonly baseRev?: string; readonly message?: string },
    ): Promise<VfsSaved> {
      await ensureReadyForCall();
      const active = requireWritableEngine();
      const result = await active.upsertDoc({
        nodeIdOrPath,
        content: text,
        ...(opts?.createOnly !== undefined ? { createOnly: opts.createOnly } : {}),
        ...(opts?.baseRev !== undefined ? { baseRev: opts.baseRev } : {}),
        requestId: crypto.randomUUID(),
        ...(opts?.message !== undefined ? { message: opts.message } : {}),
      });
      if (result.outbound.length > 0) {
        broadcast(result.outbound);
      }
      return stripOutbound(result);
    },

    async history(
      nodeIdOrPath: string,
      opts?: { readonly limit?: number },
    ): Promise<readonly VfsHistoryEntry[]> {
      await ensureReadyForCall();
      const active = requireEngine();
      return active.history(nodeIdOrPath, opts ? { limit: opts.limit } : undefined);
    },

    async attributeRevision(
      nodeIdOrPath: string,
      opts?: { readonly sinceRev?: string },
    ): Promise<VfsRevisionAttribution> {
      await ensureReadyForCall();
      const active = requireEngine();
      return active.attributeRevision(nodeIdOrPath, opts ? { sinceRev: opts.sinceRev } : undefined);
    },

    async diff(nodeIdOrPath: string, fromRev: string, toRev = 'head'): Promise<VfsDiffResult> {
      await ensureReadyForCall();
      const active = requireEngine();
      return active.diff(nodeIdOrPath, fromRev, toRev);
    },

    async revert(
      nodeIdOrPath: string,
      targetCommitId: string,
      opts?: { readonly baseRev?: string; readonly message?: string },
    ): Promise<VfsReverted> {
      await ensureReadyForCall();
      const active = requireWritableEngine();
      const result = await active.revertDoc({
        nodeIdOrPath,
        targetCommitId,
        ...(opts?.baseRev !== undefined ? { baseRev: opts.baseRev } : {}),
        ...(opts?.message !== undefined ? { message: opts.message } : {}),
        requestId: crypto.randomUUID(),
      });
      if (result.outbound.length > 0) {
        broadcast(result.outbound);
      }
      return stripOutbound(result);
    },

    async remove(nodeIdOrPath: string, opts?: { readonly message?: string }): Promise<VfsRemoved> {
      await ensureReadyForCall();
      const active = requireWritableEngine();
      const result = await active.deleteDoc({
        nodeIdOrPath,
        ...(opts?.message !== undefined ? { message: opts.message } : {}),
        requestId: crypto.randomUUID(),
      });
      if (result.outbound.length > 0) {
        broadcast(result.outbound);
      }
      return stripOutbound(result);
    },

    async restore(nodeIdOrPath: string, opts?: { readonly message?: string }): Promise<VfsRemoved> {
      await ensureReadyForCall();
      const active = requireWritableEngine();
      const result = await active.restoreDoc({
        nodeIdOrPath,
        ...(opts?.message !== undefined ? { message: opts.message } : {}),
        requestId: crypto.randomUUID(),
      });
      if (result.outbound.length > 0) {
        broadcast(result.outbound);
      }
      return stripOutbound(result);
    },

    changes(listener: (event: VfsChangeEvent) => void): () => void {
      listeners.add(listener);
      void activateImpl();
      return () => {
        listeners.delete(listener);
      };
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      clearFrameHint?.();
      unsubEngine?.();
      unsubEngine = undefined;
      listeners.clear();
      attachEngine?.(undefined);
      const pendingOpen = openPromise;
      const eng = engine;
      const rStore = ownedRoomStore;
      const st = ownedStore;
      engine = undefined;
      ownedRoomStore = undefined;
      ownedStore = undefined;
      ownedDeviceSealKey = undefined;
      ownedSign = undefined;
      currentState = { status: 'unavailable', epoch: 0 };
      lastEmittedState = currentState;
      if (pendingOpen) {
        try { await pendingOpen; } catch { /* Already handled. */ }
      }
      await closeResources(eng, rStore, st);
    },
  };
}
