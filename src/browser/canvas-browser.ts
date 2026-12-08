/**
 * Lazy Browser Canvas Session Adapter (`src/browser/canvas-browser.ts`).
 *
 * Bridges `CanvasRoomEngine` (`src/browser/canvas/engine.ts`), `BrowserPeers`'s
 * `CanvasPeerHook` + unreliable WebRTC live channel (`meshrooms-canvas-live-v1`), and
 * `LiveReceiverState` onto `RoomSession.canvas` (`CanvasSceneAdapter` semantics).
 *
 * Dynamically imported ONLY when Canvas is explicitly opted into so normal rooms carry
 * 0 bytes of `src/browser/canvas/` in `main` or `engine` chunks.
 */
import type { CanvasHeadSummary, CanvasRoomEngine } from './canvas/engine';
import type { LiveReceiverState, LiveSenderSession } from './canvas/live-crypto';
import type { CanvasConnectorHeads, CanvasFoldState, CanvasObjectState } from './canvas/types';
import type { CanvasHandPacket, CanvasRecordPacket } from './canvas/wire';
import type { BrowserPeers, CanvasPeerHook } from './peers';
import { base64ToBytes, bytesToBase64 } from './relay-crypto';
import type { BrowserVfsController } from './vfs-browser';

export type CanvasObjectKindLike = 'note' | 'text' | 'shape' | 'frame' | 'connector' | 'card';
export type CanvasColorPresetLike = 'neutral' | 'slate' | 'blue' | 'green' | 'amber' | 'red' | 'violet' | 'teal';
export type CanvasTextSizeLike = 's' | 'm' | 'l';
export type CanvasShapeKindLike = 'rect' | 'ellipse' | 'diamond';
export type CanvasConnectorRouteLike = 'straight' | 'elbow';
export type CanvasConnectorHeadLike = 'none' | 'arrow';
export type CanvasCardRefKindLike = 'task' | 'decision' | 'document' | 'message';
export type CanvasHandIntentLike = 'idle' | 'pointing' | 'drawing' | 'editing' | 'reading';

export interface CanvasCardRefLike {
  readonly kind: CanvasCardRefKindLike;
  readonly id: string;
}

export interface CanvasObjectLike {
  readonly id: string;
  readonly kind: CanvasObjectKindLike;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly z: number;
  readonly color: CanvasColorPresetLike;
  readonly textSize: CanvasTextSizeLike;
  readonly text: string;
  readonly title?: string;
  readonly shape?: CanvasShapeKindLike;
  readonly fromId?: string;
  readonly toId?: string;
  readonly route?: CanvasConnectorRouteLike;
  readonly startHead?: CanvasConnectorHeadLike;
  readonly endHead?: CanvasConnectorHeadLike;
  readonly label?: string;
  readonly ref?: CanvasCardRefLike;
  readonly locked?: boolean;
  readonly updatedAt: number;
}

export interface CanvasSummaryLike {
  readonly id: string;
  readonly title: string;
  readonly objectCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archived?: boolean;
}

export interface CanvasSnapshotLike {
  readonly summary: CanvasSummaryLike;
  readonly objects: readonly CanvasObjectLike[];
  readonly rev: number;
}

export type CanvasPatchLike = Partial<Omit<CanvasObjectLike, 'id' | 'kind'>>;

export type CanvasBatchOpLike =
  | { readonly op: 'create'; readonly object: CanvasObjectLike }
  | { readonly op: 'update'; readonly id: string; readonly patch: CanvasPatchLike }
  | { readonly op: 'delete'; readonly id: string };

export type CanvasLivePortMessageLike =
  | {
      readonly kind: 'cursors';
      readonly cursors: readonly {
        readonly sessionId: string;
        readonly memberId: string;
        readonly name: string;
        readonly colorIndex: number;
        readonly x: number;
        readonly y: number;
        readonly ts: number;
      }[];
    }
  | {
      readonly kind: 'hands';
      readonly hands: readonly {
        readonly agentId: string;
        readonly name: string;
        readonly operatorName: string;
        readonly x: number;
        readonly y: number;
        readonly intent: CanvasHandIntentLike;
        readonly target?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
        readonly gesture?: string;
        readonly ts: number;
      }[];
    }
  | { readonly kind: 'clear-peer'; readonly sessionId: string };

/** `waiting-roster`: no document key yet because the host's roster does not list this device (see vfs-browser). */
export type CanvasSessionStatus = 'loading' | 'waiting-epoch' | 'waiting-roster' | 'host-needs-update' | 'ready' | 'unavailable';

/** Per-room P2P Canvas handle exposed lazily on `RoomSession.canvas` when Canvas is enabled. */
export interface RoomSessionCanvas {
  getState(): CanvasSessionStatus;
  getUnsupportedCount?(): number;
  subscribeUnsupportedCount?(listener: (count: number) => void): () => void;
  /** Lazily wakes the engine & peer hook when an admitted peer initiates Canvas (zero UI side-effects). */
  activateFromPeer(options?: { readonly skipInitialSync?: boolean }): Promise<void>;
  subscribeState(listener: (status: CanvasSessionStatus) => void): () => void;
  subscribeCanvases(listener: (canvases: readonly CanvasSummaryLike[]) => void): () => void;
  listCanvases(): Promise<readonly CanvasSummaryLike[]>;
  createCanvas(title: string): Promise<CanvasSummaryLike>;
  renameCanvas(canvasId: string, title: string): Promise<CanvasSummaryLike>;
  archiveCanvas(canvasId: string): Promise<void>;
  loadCanvas(canvasId: string): Promise<CanvasSnapshotLike>;
  applyBatch(canvasId: string, ops: readonly CanvasBatchOpLike[]): Promise<CanvasSnapshotLike>;
  undo(canvasId: string): Promise<CanvasSnapshotLike | null>;
  redo(canvasId: string): Promise<CanvasSnapshotLike | null>;
  canUndo(canvasId: string): boolean;
  canRedo(canvasId: string): boolean;
  subscribe(canvasId: string, listener: (snapshot: CanvasSnapshotLike) => void): () => void;
  /** Subscribes to ephemeral live cursor / agent-hand messages for direct forwarding to `DataPlane.livePort()`. */
  subscribeLive(canvasId: string, listener: (msg: CanvasLivePortMessageLike) => void): () => void;
  /** Sends an encrypted ephemeral live cursor frame over the unreliable WebRTC canvas-live DataChannel. */
  sendLiveCursor?(canvasId: string, cursor: { readonly x: number; readonly y: number }): void;
  close(): Promise<void>;
}

export interface BrowserCanvasSessionOptions {
  readonly roomId: string;
  readonly peers: Pick<
    BrowserPeers,
    'setCanvasPeerHook' | 'sendCanvasPacket' | 'sendCanvasLiveFrame' | 'canvasSignerLookup' | 'markCanvasPeer' | 'canvasRoomMeta' | 'peerSupportsCanvas'
  > & { readonly peerKnowsCanvas?: (deviceId: string) => boolean };
  readonly vfs: BrowserVfsController;
  readonly now?: () => number;
  readonly hostProbeTimeoutMs?: number;
  readonly storageTimeoutMs?: number;
}

interface UndoEntry {
  readonly forward: readonly CanvasBatchOpLike[];
  readonly inverse: readonly CanvasBatchOpLike[];
}

const MAX_UNDO_HISTORY = 100;
const VALID_COLORS = new Set<CanvasColorPresetLike>(['neutral', 'slate', 'blue', 'green', 'amber', 'red', 'violet', 'teal']);
const VALID_SIZES = new Set<CanvasTextSizeLike>(['s', 'm', 'l']);
const VALID_SHAPES = new Set<CanvasShapeKindLike>(['rect', 'ellipse', 'diamond']);
const VALID_CARD_KINDS = new Set<CanvasCardRefKindLike>(['task', 'decision', 'document', 'message']);

function defaultDims(kind: CanvasObjectKindLike): { readonly w: number; readonly h: number } {
  switch (kind) {
    case 'frame': return { w: 480, h: 320 };
    case 'card': return { w: 256, h: 104 };
    case 'text': return { w: 200, h: 48 };
    case 'shape': return { w: 180, h: 110 };
    case 'connector': return { w: 1, h: 1 };
    case 'note':
    default:
      return { w: 220, h: 140 };
  }
}

function parseCardRef(raw: string | undefined): CanvasCardRefLike | undefined {
  if (!raw) return undefined;
  const idx = raw.indexOf(':');
  if (idx <= 0) return undefined;
  const kind = raw.slice(0, idx) as CanvasCardRefKindLike;
  const id = raw.slice(idx + 1);
  if (!id || !VALID_CARD_KINDS.has(kind)) return undefined;
  return { kind, id };
}

function formatCardRef(ref: CanvasCardRefLike | undefined): string | undefined {
  if (!ref || !ref.id) return undefined;
  return `${ref.kind}:${ref.id}`;
}

function toConnectorHeads(start?: CanvasConnectorHeadLike, end?: CanvasConnectorHeadLike): CanvasConnectorHeads {
  const s = start === 'arrow';
  const e = (end ?? 'arrow') === 'arrow';
  if (s && e) return 'both';
  if (s) return 'both';
  if (e) return 'end';
  return 'none';
}

function mapObjectKind(type: string): CanvasObjectKindLike {
  if (type === 'note' || type === 'text' || type === 'shape' || type === 'frame' || type === 'connector' || type === 'card') {
    return type;
  }
  if (type === 'group') return 'frame';
  return 'note';
}

function mapStateObject(obj: CanvasObjectState, zIndex: number): CanvasObjectLike {
  const kind = mapObjectKind(obj.type);
  const dims = defaultDims(kind);
  const color: CanvasColorPresetLike = obj.color && VALID_COLORS.has(obj.color as CanvasColorPresetLike)
    ? (obj.color as CanvasColorPresetLike)
    : 'neutral';
  const textSize: CanvasTextSizeLike = obj.textSize && VALID_SIZES.has(obj.textSize as CanvasTextSizeLike)
    ? (obj.textSize as CanvasTextSizeLike)
    : 'm';
  const shape: CanvasShapeKindLike | undefined = kind === 'shape'
    ? (obj.shape && VALID_SHAPES.has(obj.shape as CanvasShapeKindLike) ? (obj.shape as CanvasShapeKindLike) : 'rect')
    : undefined;
  const route: CanvasConnectorRouteLike | undefined = kind === 'connector'
    ? (obj.route === 'elbow' ? 'elbow' : 'straight')
    : undefined;
  const heads = obj.heads ?? 'end';
  const startHead: CanvasConnectorHeadLike | undefined = kind === 'connector'
    ? (heads === 'both' ? 'arrow' : 'none')
    : undefined;
  const endHead: CanvasConnectorHeadLike | undefined = kind === 'connector'
    ? (heads === 'none' ? 'none' : 'arrow')
    : undefined;
  const ref = kind === 'card' ? parseCardRef(obj.ref) : undefined;

  return {
    id: obj.id,
    kind,
    x: obj.worldX,
    y: obj.worldY,
    w: obj.w ?? dims.w,
    h: obj.h ?? dims.h,
    z: zIndex,
    color,
    textSize,
    text: obj.text,
    ...(obj.title !== undefined ? { title: obj.title } : {}),
    ...(shape ? { shape } : {}),
    ...(kind === 'connector' && obj.from?.obj ? { fromId: obj.from.obj } : {}),
    ...(kind === 'connector' && obj.to?.obj ? { toId: obj.to.obj } : {}),
    ...(route ? { route } : {}),
    ...(startHead ? { startHead } : {}),
    ...(endHead ? { endHead } : {}),
    ...(kind === 'connector' && obj.text ? { label: obj.text } : {}),
    ...(ref ? { ref } : {}),
    ...(obj.locked ? { locked: true } : {}),
    updatedAt: obj.updatedAt,
  };
}

function deriveCreatedAt(state: CanvasFoldState, fallback: number): number {
  let earliest = Infinity;
  for (const reg of Object.values(state.canvasRegisters)) {
    if (typeof reg.at === 'number' && reg.at > 0 && reg.at < earliest) earliest = reg.at;
  }
  for (const obj of state.objects.values()) {
    if (typeof obj.createdAt === 'number' && obj.createdAt > 0 && obj.createdAt < earliest) earliest = obj.createdAt;
  }
  return Number.isFinite(earliest) ? earliest : fallback;
}

function mapHeadSummary(
  head: CanvasHeadSummary,
  hydratedTitle?: string,
  hydratedCreatedAt?: number,
): CanvasSummaryLike {
  return {
    id: head.canvasId,
    title: hydratedTitle || head.title,
    objectCount: head.objects,
    createdAt: hydratedCreatedAt ?? head.updatedAt,
    updatedAt: head.updatedAt,
    ...(head.archived ? { archived: true } : {}),
  };
}

function mapFoldToSnapshot(
  state: CanvasFoldState,
  head: CanvasHeadSummary | undefined,
  revCounter: number,
  createdAtOverride?: number,
): CanvasSnapshotLike {
  const live = [...state.objects.values()]
    .filter(o => !o.deleted)
    .sort((a, b) => (a.zKey < b.zKey ? -1 : a.zKey > b.zKey ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const objects = live.map((obj, idx) => mapStateObject(obj, idx + 1));
  const createdAt = createdAtOverride ?? deriveCreatedAt(state, head?.updatedAt ?? 0);
  const summary: CanvasSummaryLike = head
    ? {
        ...mapHeadSummary(head, state.title, createdAt),
        objectCount: objects.length,
        ...(state.archived ? { archived: true } : {}),
      }
    : {
        id: state.canvasId,
        title: state.title,
        objectCount: objects.length,
        createdAt,
        updatedAt: createdAt,
        ...(state.archived ? { archived: true } : {}),
      };

  return { summary, objects, rev: revCounter };
}

function memberColorIndex(memberId: string): number {
  let h = 2166136261;
  for (let i = 0; i < memberId.length; i++) {
    h ^= memberId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % 8;
}

function mapHandIntent(intent: CanvasHandPacket['intent']): CanvasHandIntentLike {
  switch (intent) {
    case 'reading': return 'reading';
    case 'placing': return 'drawing';
    case 'editing':
    case 'connecting':
    case 'arranging':
      return 'editing';
    default:
      return 'pointing';
  }
}

export function createBrowserCanvasSession(options: BrowserCanvasSessionOptions): RoomSessionCanvas {
  const { roomId, peers, vfs } = options;
  const now = options.now ?? (() => Date.now());

  let engine: CanvasRoomEngine | undefined;
  let openPromise: Promise<CanvasRoomEngine | undefined> | undefined;
  let openEnginePromise: Promise<CanvasRoomEngine | undefined> | undefined;
  let liveReceiver: LiveReceiverState | undefined;
  let liveSender: { readonly canvasId: string; readonly epoch: number; readonly session: LiveSenderSession } | undefined;
  let liveSenderPending: Promise<LiveSenderSession | undefined> | undefined;
  let sessionStatus: CanvasSessionStatus = 'loading';
  let peerHookAttached = false;
  let vfsUnsub: (() => void) | undefined;
  let initialSyncPromise: Promise<void> | undefined;
  let resolveInitialSync: (() => void) | undefined;
  let initialSyncTimer: ReturnType<typeof setTimeout> | undefined;
  let hostProbePromise: Promise<'ok' | 'host-needs-update'> | undefined;
  let resolveHostProbe: ((res: 'ok' | 'host-needs-update') => void) | undefined;
  let hostProbeTimer: ReturnType<typeof setTimeout> | undefined;
  let hostProbeTimedOut = false;
  let storageTimer: ReturnType<typeof setTimeout> | undefined;
  let storageTimedOut = false;
  let panelOpened = false;
  let panelHelloBroadcasted = false;
  let sendHelloFn: ((peerId: string, force?: boolean) => Promise<void>) | undefined;
  let closed = false;
  let revSeq = 0;

  const HOST_HELLO_TIMEOUT_MS = options.hostProbeTimeoutMs ?? 3_000;
  const STORAGE_OPEN_TIMEOUT_MS = options.storageTimeoutMs ?? 10_000;
  const DTLS_VERIFY_TIMEOUT_MS = 10_000;
  const knownCanvasSessions = new Set<string>();
  const helloSentSessions = new Set<string>();
  const verifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const peerGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const peerGraceElapsed = new Set<string>();
  const unsupportedListeners = new Set<(count: number) => void>();
  let lastUnsupportedCount = 0;
  const markCanvasActive = (): void => {
    try { localStorage.setItem(`meshrooms:canvas-active:${roomId}`, '1'); } catch { /* Ignore restricted storage. */ }
  };

  const clearStorageTimer = (): void => {
    if (storageTimer !== undefined) {
      clearTimeout(storageTimer);
      storageTimer = undefined;
    }
  };
  const clearGraceTimer = (peerId: string): void => {
    const timer = peerGraceTimers.get(peerId);
    if (timer !== undefined) {
      clearTimeout(timer);
      peerGraceTimers.delete(peerId);
    }
  };
  const recomputeUnsupported = (): void => {
    let next = 0;
    if (!closed) {
      const meta = peers.canvasRoomMeta();
      const s = meta.status;
      if (s?.memberId && s.devices) {
        const openIds = new Set(meta.open.map(o => o.id));
        const devsByMember = new Map<string, string[]>();
        for (const d of s.devices) {
          if (!d.memberId || d.memberId === s.memberId) continue;
          const arr = devsByMember.get(d.memberId);
          if (arr) arr.push(d.id);
          else devsByMember.set(d.memberId, [d.id]);
        }
        for (const [mId, devIds] of devsByMember) {
          if (sessionStatus === 'host-needs-update' && mId === s.ownerId) continue;
          if (devIds.some(id => openIds.has(id) && (peers.peerKnowsCanvas?.(id) ?? peers.peerSupportsCanvas(id)))) continue;
          if (devIds.some(id => openIds.has(id) && peerGraceElapsed.has(id))) next++;
        }
      }
    }
    if (next !== lastUnsupportedCount) {
      lastUnsupportedCount = next;
      for (const fn of [...unsupportedListeners]) {
        try { fn(next); } catch { /* Passive UI listener. */ }
      }
    }
  };

  const hasOpenPeers = (): boolean => peers.canvasRoomMeta().open.length > 0;
  const getHostStatus = (): 'self' | 'capable' | 'connected-unknown' | 'offline' => {
    const meta = peers.canvasRoomMeta();
    const s = meta.status;
    if (!s?.memberId || !s.ownerId || s.memberId === s.ownerId) return 'self';
    const hostDevs = s.devices?.filter(d => d.memberId === s.ownerId) ?? [];
    if (hostDevs.some(d => peers.peerSupportsCanvas(d.id))) return 'capable';
    const openIds = new Set(meta.open.map(o => o.id));
    if (hostDevs.some(d => openIds.has(d.id))) return 'connected-unknown';
    return 'offline';
  };
  const getMemberInfo = (memberId: string): { name: string; operatorName?: string } | undefined => {
    const members = peers.canvasRoomMeta().status?.members;
    const m = members?.find(member => member.id === memberId);
    if (!m) return undefined;
    const op = m.operatorId ? members?.find(member => member.id === m.operatorId) : undefined;
    return { name: m.name, ...(op ? { operatorName: op.name } : {}) };
  };
  const clearVerifyTimer = (peerId: string): void => {
    const timer = verifyTimers.get(peerId);
    if (timer !== undefined) {
      clearTimeout(timer);
      verifyTimers.delete(peerId);
    }
  };

  const canvasSalts = new Map<string, string>();
  const createdAtByCanvas = new Map<string, number>();
  const titleByCanvas = new Map<string, string>();
  const locallyArchived = new Set<string>();
  const history = new Map<string, { readonly undoStack: UndoEntry[]; readonly redoStack: UndoEntry[] }>();
  const sceneListeners = new Map<string, Set<(snap: CanvasSnapshotLike) => void>>();
  const liveListeners = new Map<string, Set<(msg: CanvasLivePortMessageLike) => void>>();
  const stateListeners = new Set<(status: CanvasSessionStatus) => void>();
  const canvasesListeners = new Set<(canvases: readonly CanvasSummaryLike[]) => void>();
  const peerLastHelloAt = new Map<string, number>();

  const setStatus = (next: CanvasSessionStatus): void => {
    if (sessionStatus === next) return;
    sessionStatus = next;
    for (const fn of [...stateListeners]) {
      try { fn(next); } catch { /* Passive UI listener. */ }
    }
    recomputeUnsupported();
  };

  const finishInitialSync = (): void => {
    if (initialSyncTimer !== undefined) {
      clearTimeout(initialSyncTimer);
      initialSyncTimer = undefined;
    }
    const done = resolveInitialSync;
    resolveInitialSync = undefined;
    done?.();
  };

  const armInitialSyncTimer = (ms: number): void => {
    if (!resolveInitialSync) return;
    if (initialSyncTimer !== undefined) clearTimeout(initialSyncTimer);
    initialSyncTimer = setTimeout(() => {
      finishInitialSync();
    }, ms);
  };

  const finishHostProbe = (result: 'ok' | 'host-needs-update'): void => {
    if (hostProbeTimer !== undefined) {
      clearTimeout(hostProbeTimer);
      hostProbeTimer = undefined;
    }
    const done = resolveHostProbe;
    resolveHostProbe = undefined;
    hostProbePromise = undefined;
    done?.(result);
  };

  const ensureHostProbe = (): Promise<'ok' | 'host-needs-update'> => {
    const status = getHostStatus();
    if (status !== 'connected-unknown') {
      hostProbeTimedOut = false;
      finishHostProbe('ok');
      return Promise.resolve('ok');
    }
    if (hostProbeTimedOut) {
      setStatus('host-needs-update');
      return Promise.resolve('host-needs-update');
    }
    if (hostProbePromise) return hostProbePromise;
    hostProbePromise = new Promise<'ok' | 'host-needs-update'>(resolve => {
      resolveHostProbe = resolve;
      hostProbeTimer = setTimeout(() => {
        const latest = getHostStatus();
        if (latest === 'connected-unknown') {
          hostProbeTimedOut = true;
          setStatus('host-needs-update');
          finishHostProbe('host-needs-update');
        } else {
          hostProbeTimedOut = false;
          finishHostProbe('ok');
        }
      }, HOST_HELLO_TIMEOUT_MS);
    });
    return hostProbePromise;
  };

  const startInitialSyncWindow = (eng: CanvasRoomEngine): void => {
    if (initialSyncPromise) return;
    if (eng.listCanvases().length > 0 || !hasOpenPeers()) {
      initialSyncPromise = Promise.resolve();
      return;
    }
    initialSyncPromise = new Promise<void>(resolve => {
      resolveInitialSync = resolve;
      // Give open peers up to 900ms to answer canvas-live-hello; extended on hello/ops and resolved immediately on final ops page.
      armInitialSyncTimer(900);
    });
  };

  const historyFor = (canvasId: string) => {
    let h = history.get(canvasId);
    if (!h) {
      h = { undoStack: [], redoStack: [] };
      history.set(canvasId, h);
    }
    return h;
  };

  const emitLive = (canvasId: string, msg: CanvasLivePortMessageLike): void => {
    const set = liveListeners.get(canvasId);
    if (!set || set.size === 0) return;
    for (const fn of [...set]) {
      try { fn(msg); } catch { /* Passive live listener must never break lane. */ }
    }
  };

  const emitClearPeer = (peerId: string): void => {
    const msg: CanvasLivePortMessageLike = { kind: 'clear-peer', sessionId: peerId };
    for (const set of liveListeners.values()) {
      for (const fn of [...set]) {
        try { fn(msg); } catch { /* Passive live listener. */ }
      }
    }
  };

  const broadcastPackets = (packets: readonly CanvasRecordPacket[], commit?: CanvasRecordPacket): void => {
    for (const pkt of packets) {
      peers.sendCanvasPacket(pkt);
    }
    if (commit) {
      peers.sendCanvasPacket(commit);
    }
  };

  const buildSnapshot = async (eng: CanvasRoomEngine, canvasId: string): Promise<CanvasSnapshotLike> => {
    const state = await eng.getCanvasState(canvasId, peers.canvasSignerLookup(false));
    const head = eng.listCanvases({ includeArchived: true }).find(h => h.canvasId === canvasId);
    const createdAt = createdAtByCanvas.get(canvasId) ?? deriveCreatedAt(state, head?.updatedAt ?? now());
    if (createdAt > 0) createdAtByCanvas.set(canvasId, createdAt);
    if (state.title) titleByCanvas.set(canvasId, state.title);
    return mapFoldToSnapshot(state, head, ++revSeq, createdAt);
  };

  const resolveCanvasSummaries = async (eng: CanvasRoomEngine): Promise<readonly CanvasSummaryLike[]> => {
    const heads = eng.listCanvases().filter(h => !h.archived && !locallyArchived.has(h.canvasId));
    const out: CanvasSummaryLike[] = [];
    for (const head of heads) {
      let title = head.title || titleByCanvas.get(head.canvasId) || '';
      let createdAt = createdAtByCanvas.get(head.canvasId);
      if (!title || createdAt === undefined) {
        try {
          const state = await eng.getCanvasState(head.canvasId, peers.canvasSignerLookup(false));
          if (state.archived) continue;
          title = state.title || head.title;
          createdAt = deriveCreatedAt(state, head.updatedAt);
          if (title) titleByCanvas.set(head.canvasId, title);
          if (createdAt > 0) createdAtByCanvas.set(head.canvasId, createdAt);
        } catch {
          createdAt ??= head.updatedAt;
        }
      }
      out.push(mapHeadSummary(head, title, createdAt));
    }
    return out;
  };

  const notifyCanvasesChanged = async (eng: CanvasRoomEngine): Promise<void> => {
    if (canvasesListeners.size === 0 || closed) return;
    try {
      const list = await resolveCanvasSummaries(eng);
      for (const fn of [...canvasesListeners]) {
        try { fn(list); } catch { /* Passive UI subscriber. */ }
      }
    } catch { /* Ignore transient load errors during close. */ }
  };

  const notifyScene = async (eng: CanvasRoomEngine, canvasId: string): Promise<void> => {
    const set = sceneListeners.get(canvasId);
    if (!set || set.size === 0) return;
    try {
      const snap = await buildSnapshot(eng, canvasId);
      for (const fn of [...set]) {
        try { fn(snap); } catch { /* Passive UI subscriber. */ }
      }
    } catch { /* Ignore transient load errors during close. */ }
  };

  const notifyAllSubscribedScenes = async (eng: CanvasRoomEngine): Promise<void> => {
    for (const canvasId of [...sceneListeners.keys()]) {
      await notifyScene(eng, canvasId);
    }
  };

  const buildPeerHook = (): CanvasPeerHook => {
    const wireModPromise = import('./canvas/wire');
    const liveCryptoModPromise = import('./canvas/live-crypto');

    const handleLiveFrameBytes = (peerId: string, memberId: string, bytes: Uint8Array): void => {
      if (closed || !liveReceiver) return;
      const receiver = liveReceiver;
      void receiver.receive(peerId, bytes).then(decoded => {
        if (!decoded || closed || !decoded.payload.cursor) return;
        const info = getMemberInfo(memberId);
        const cx = decoded.origin[0] + decoded.payload.cursor.x;
        const cy = decoded.origin[1] + decoded.payload.cursor.y;
        emitLive(decoded.canvasId, {
          kind: 'cursors',
          cursors: [
            {
              sessionId: peerId,
              memberId,
              name: info?.name ?? memberId.slice(0, 8),
              colorIndex: memberColorIndex(memberId),
              x: cx,
              y: cy,
              ts: now(),
            },
          ],
        });
      }).catch(() => {});
    };

    const sendHelloToPeer = async (peerId: string, force = false): Promise<void> => {
      if (closed) return;
      const rt = vfs.getRuntime();
      if (!rt) return;
      const openInfo = peers.canvasRoomMeta().open.find(o => o.id === peerId);
      if (!openInfo) return;
      const sessionKey = `${peerId}:${openInfo.session}`;
      if (!force && helloSentSessions.has(sessionKey)) return;
      helloSentSessions.add(sessionKey);
      if (helloSentSessions.size > 128) {
        const oldest = helloSentSessions.values().next().value;
        if (oldest !== undefined) helloSentSessions.delete(oldest);
      }
      if (knownCanvasSessions.has(sessionKey) && !peers.peerSupportsCanvas(peerId) && !verifyTimers.has(peerId)) {
        verifyTimers.set(
          peerId,
          setTimeout(() => {
            verifyTimers.delete(peerId);
            if (!closed && !peers.peerSupportsCanvas(peerId)) {
              peers.markCanvasPeer(peerId, { drop: true });
            }
          }, DTLS_VERIFY_TIMEOUT_MS),
        );
      }
      const { signCanvasLiveHello } = await wireModPromise;
      if (panelOpened) panelHelloBroadcasted = true;
      const hello = await signCanvasLiveHello(
        {
          v: 1,
          roomId,
          deviceId: rt.engine.selfDeviceId,
          peer: peerId,
          epoch: rt.engine.activeEpoch,
          schema: 1,
          caps: panelOpened ? ['canvas-v1', 'live-v1', 'panel-open'] : ['canvas-v1', 'live-v1'],
          ...(liveSender && liveSender.epoch === rt.engine.activeEpoch
            ? {
                canvasId: liveSender.canvasId,
                session: bytesToBase64(liveSender.session.session),
                origin: liveSender.session.origin,
              }
            : {}),
          ...(openInfo.localFp && openInfo.remoteFp ? { fp: { local: openInfo.localFp, remote: openInfo.remoteFp } } : {}),
          at: now(),
        },
        rt.sign,
      );
      if (!closed) peers.sendCanvasPacket(hello, [peerId]);
    };
    sendHelloFn = sendHelloToPeer;

    return {
      onHello: async (peerId, packet, meta) => {
        const rt = vfs.getRuntime();
        if (!rt || closed) return;
        const { verifyCanvasLiveHello } = await wireModPromise;
        const res = await verifyCanvasLiveHello({
          packet,
          roomId,
          expectedSenderDeviceId: peerId,
          senderPublicKey: meta.publicKey,
          selfDeviceId: rt.engine.selfDeviceId,
          ...(meta.fromRelay ? { nowMs: now() } : {}),
          ...(meta.localFp && meta.remoteFp ? { localDtlsFp: meta.localFp, remoteDtlsFp: meta.remoteFp } : {}),
        });
        if (!res.ok) {
          if (res.reason === 'fingerprint-mismatch' && !meta.fromRelay) {
            clearVerifyTimer(peerId);
            peers.markCanvasPeer(peerId, { drop: true });
          }
          return;
        }
        const prevAt = peerLastHelloAt.get(peerId) ?? 0;
        const isReplay = meta.fromRelay && res.hello.at <= prevAt;
        if (res.hello.at > prevAt) peerLastHelloAt.set(peerId, res.hello.at);

        // Register optional live session key if announced in hello (`02` §2.1).
        if (res.supportsLive && res.hello.canvasId && res.hello.session && res.hello.epoch >= 1) {
          const roomKey = rt.engine.keyring.getKey(res.hello.epoch);
          if (roomKey) {
            try {
              const liveMod = await liveCryptoModPromise;
              liveReceiver ??= new liveMod.LiveReceiverState(now);
              const sessionBytes = base64ToBytes(res.hello.session);
              const sessionKey = await liveMod.deriveLiveSessionKey(roomKey, {
                roomId,
                canvasId: res.hello.canvasId,
                epoch: res.hello.epoch,
                deviceId: peerId,
                session: sessionBytes,
                usage: 'decrypt',
              });
              liveReceiver.registerSession({
                sessionKey,
                session: sessionBytes,
                origin: res.hello.origin ?? [0, 0],
              });
            } catch { /* Ignore malformed optional live session announcement. */ }
          }
        }

        if (res.supportsCanvas && !isReplay) {
          clearVerifyTimer(peerId);
          clearGraceTimer(peerId);
          peerGraceElapsed.delete(peerId);
          const openInfo = peers.canvasRoomMeta().open.find(o => o.id === peerId);
          if (openInfo) {
            const sessionKey = `${peerId}:${openInfo.session}`;
            knownCanvasSessions.add(sessionKey);
            if (knownCanvasSessions.size > 128) {
              const oldest = knownCanvasSessions.values().next().value;
              if (oldest !== undefined) knownCanvasSessions.delete(oldest);
            }
          }
          const wasCapable = peers.peerSupportsCanvas(peerId);
          peers.markCanvasPeer(peerId, { capable: true, live: res.supportsLive, schema: res.hello.schema });
          recomputeUnsupported();
          if (!wasCapable && openInfo) {
            void sendHelloToPeer(peerId, true);
          }
          queueMicrotask(() => {
            if (closed) return;
            const hostStatus = getHostStatus();
            if (hostStatus !== 'connected-unknown') {
              hostProbeTimedOut = false;
              finishHostProbe('ok');
              if (sessionStatus === 'host-needs-update') {
                setStatus('loading');
                void tryOpenEngine().then(opened => {
                  if (opened && !closed) void notifyCanvasesChanged(opened);
                }).catch(() => {});
              }
            }
            const cur = engine;
            if (cur) {
              armInitialSyncTimer(700);
              void cur.buildHave().then(have => {
                if (!closed) peers.sendCanvasPacket(have, [peerId]);
              }).catch(() => {});
            }
          });
        }
      },

      onPacket: async (peerId, memberId, packet, fromRelay) => {
        if (closed) return;
        const wire = await wireModPromise;
        if (wire.isCanvasLiveRelayPacket(packet, roomId)) {
          handleLiveFrameBytes(peerId, memberId, base64ToBytes(packet.f));
          return;
        }
        if (wire.isCanvasHandPacket(packet, roomId)) {
          const info = getMemberInfo(memberId);
          const hand = packet;
          const x = hand.target ? hand.target.x : 0;
          const y = hand.target ? hand.target.y : 0;
          emitLive(hand.canvasId, {
            kind: 'hands',
            hands: [
              {
                agentId: peerId,
                name: info?.name ?? memberId.slice(0, 8),
                operatorName: info?.operatorName ?? '',
                x,
                y,
                intent: mapHandIntent(hand.intent),
                ...(hand.target ? { target: { x: hand.target.x, y: hand.target.y, w: hand.target.w, h: hand.target.h } } : {}),
                ...(hand.gesture ? { gesture: hand.gesture } : {}),
                ts: hand.at,
              },
            ],
          });
          return;
        }
        const cur = engine;
        if (!cur) return;
        if (wire.isCanvasHavePacket(packet, roomId)) {
          if (packet.deviceId !== peerId) return;
          // Round 10 (E6): the page leaves out what this device would refuse itself, judged as it judges what it takes.
          const opsPage = await cur.handleHave(packet, peers.canvasSignerLookup(fromRelay));
          if (opsPage && !closed) peers.sendCanvasPacket(opsPage, [peerId]);
          return;
        }
        if (wire.isCanvasRecordPacket(packet, roomId)) {
          const res = await cur.acceptRecord(packet, peers.canvasSignerLookup(fromRelay));
          if (res.accepted) {
            markCanvasActive();
            finishInitialSync();
            await notifyScene(cur, packet.canvasId);
            await notifyCanvasesChanged(cur);
          }
          return;
        }
        if (wire.isCanvasOpsPacket(packet, roomId)) {
          await cur.acceptOps(packet, peers.canvasSignerLookup(fromRelay));
          if (packet.records.length > 0) markCanvasActive();
          if (packet.more && packet.nextCursor && !closed) {
            armInitialSyncTimer(2000);
            const nextHave = await cur.buildHave({ cursor: packet.nextCursor });
            peers.sendCanvasPacket(nextHave, [peerId]);
          } else {
            finishInitialSync();
          }
          await notifyAllSubscribedScenes(cur);
          await notifyCanvasesChanged(cur);
        }
      },

      onLiveFrame: (peerId, memberId, frame) => {
        handleLiveFrameBytes(peerId, memberId, new Uint8Array(frame));
      },

      onPeerConnected: peerId => {
        if (closed) return;
        void sendHelloToPeer(peerId);
        const peerKnown = () => peers.peerKnowsCanvas?.(peerId) ?? peers.peerSupportsCanvas(peerId);
        if (!peerKnown() && !peerGraceElapsed.has(peerId) && !peerGraceTimers.has(peerId)) {
          peerGraceTimers.set(
            peerId,
            setTimeout(() => {
              peerGraceTimers.delete(peerId);
              if (!closed && !peerKnown()) {
                peerGraceElapsed.add(peerId);
                recomputeUnsupported();
              }
            }, HOST_HELLO_TIMEOUT_MS),
          );
        }
        if (getHostStatus() === 'connected-unknown') {
          void ensureHostProbe();
        }
      },

      onPeerCapable: peerId => {
        if (closed) return;
        clearGraceTimer(peerId);
        peerGraceElapsed.delete(peerId);
        recomputeUnsupported();
      },

      onPeerDisconnected: peerId => {
        clearVerifyTimer(peerId);
        clearGraceTimer(peerId);
        peerGraceElapsed.delete(peerId);
        hostProbeTimedOut = false;
        recomputeUnsupported();
        liveReceiver?.removeDevice(peerId);
        emitClearPeer(peerId);
      },
    };
  };

  const attachPeerHookOnce = (): void => {
    if (peerHookAttached || closed) return;
    peerHookAttached = true;
    peers.setCanvasPeerHook(buildPeerHook());
  };

  const watchVfsChanges = (): void => {
    if (vfsUnsub || closed || typeof vfs.changes !== 'function') return;
    vfsUnsub = vfs.changes(() => {
      if (closed) return;
      if (vfs.getRuntime()) {
        storageTimedOut = false;
        clearStorageTimer();
      }
      void tryOpenEngine(false).then(eng => {
        if (eng && !closed) void notifyCanvasesChanged(eng);
      }).catch(() => {});
    });
  };

  const armStorageTimeout = (): Promise<void> => {
    if (storageTimedOut || engine || closed) return Promise.resolve();
    return new Promise<void>(resolve => {
      if (storageTimer !== undefined) clearTimeout(storageTimer);
      storageTimer = setTimeout(() => {
        storageTimer = undefined;
        if (!closed && !engine && !vfs.getRuntime() && sessionStatus === 'loading') {
          storageTimedOut = true;
          setStatus('unavailable');
        }
        resolve();
      }, STORAGE_OPEN_TIMEOUT_MS);
    });
  };

  const markPanelOpened = (): void => {
    if (panelOpened || closed) return;
    panelOpened = true;
    if (peerHookAttached && !panelHelloBroadcasted && vfs.getRuntime() && sendHelloFn) {
      for (const openPeer of peers.canvasRoomMeta().open) {
        void sendHelloFn(openPeer.id, true);
      }
    }
  };

  const tryOpenEngine = async (
    fromPanel = false,
    openOpts?: { readonly skipInitialSync?: boolean },
  ): Promise<CanvasRoomEngine | undefined> => {
    if (closed) return undefined;
    if (fromPanel) markPanelOpened();
    if (engine) {
      if (openOpts?.skipInitialSync) return engine;
      clearStorageTimer();
      storageTimedOut = false;
      const probe = await ensureHostProbe();
      if (closed) return undefined;
      if (probe === 'host-needs-update') return undefined;
      if (sessionStatus !== 'ready') setStatus('ready');
      return engine;
    }
    if (openPromise) {
      return openOpts?.skipInitialSync && openEnginePromise ? openEnginePromise : openPromise;
    }
    watchVfsChanges();
    const waitStorage = armStorageTimeout();
    let resolveOpenEngine: ((eng: CanvasRoomEngine | undefined) => void) | undefined;
    const settleOpenEngine = (eng: CanvasRoomEngine | undefined): void => {
      const done = resolveOpenEngine;
      resolveOpenEngine = undefined;
      done?.(eng);
    };
    openEnginePromise = new Promise<CanvasRoomEngine | undefined>(resolve => {
      resolveOpenEngine = resolve;
    });
    openPromise = (async () => {
      await Promise.race([vfs.activate({ reason: 'user' }), waitStorage]);
      if (closed) {
        settleOpenEngine(undefined);
        return undefined;
      }
      const vfsState = typeof vfs.state === 'function' ? vfs.state() : undefined;
      if (vfsState?.status === 'unavailable') {
        clearStorageTimer();
        setStatus('unavailable');
        settleOpenEngine(undefined);
        return undefined;
      }
      const rt = vfs.getRuntime();
      if (!rt) {
        if (storageTimedOut) {
          setStatus('unavailable');
        } else {
          void armStorageTimeout();
          setStatus('loading');
        }
        settleOpenEngine(undefined);
        return undefined;
      }
      clearStorageTimer();
      storageTimedOut = false;
      // Attach peer hook immediately once VFS runtime exists so guests probe the host with `canvas-live-hello` even at epoch 0.
      attachPeerHookOnce();
      const hostCheck = await ensureHostProbe();
      if (closed) {
        settleOpenEngine(undefined);
        return undefined;
      }
      if (hostCheck === 'host-needs-update') {
        settleOpenEngine(undefined);
        return undefined;
      }
      if (rt.engine.activeEpoch < 1) {
        setStatus(rt.engine.epochState === 'waiting-for-roster' ? 'waiting-roster' : 'waiting-epoch');
        settleOpenEngine(undefined);
        return undefined;
      }
      const { createCanvasEngineFromVfs } = await import('./canvas/engine');
      const opened = await createCanvasEngineFromVfs({
        vfsEngine: rt.engine,
        store: rt.roomStore,
        sign: rt.sign,
        deviceSealKey: rt.deviceSealKey,
        now,
      });
      if (closed) {
        settleOpenEngine(undefined);
        return undefined;
      }
      engine = opened;
      if (opened.listCanvases({ includeArchived: true }).length > 0) markCanvasActive();
      startInitialSyncWindow(opened);
      // Engine creation has already registered canvas revocation providers on `rt.engine`; unblock `skipInitialSync`
      // callers (e.g. host revocation rotation) immediately without waiting for initial P2P sync timeout.
      settleOpenEngine(opened);
      // If a peer already completed canvas-live-hello while engine was opening, send canvas-have now.
      void opened.buildHave().then(have => {
        if (!closed) peers.sendCanvasPacket(have);
      }).catch(() => {});
      if (initialSyncPromise) await initialSyncPromise;
      if (closed) return undefined;
      if (getHostStatus() === 'connected-unknown') {
        hostProbeTimedOut = true;
        setStatus('host-needs-update');
        return undefined;
      }
      setStatus('ready');
      return opened;
    })().finally(() => {
      settleOpenEngine(undefined);
      openPromise = undefined;
      openEnginePromise = undefined;
    });
    // Prevent unhandled rejection if the only caller awaits `openEnginePromise` (`skipInitialSync: true`).
    void openPromise.catch(() => {});
    return openOpts?.skipInitialSync ? openEnginePromise : openPromise;
  };

  const ensureEngine = async (): Promise<CanvasRoomEngine> => {
    if (closed) throw new Error('CANVAS_SESSION_CLOSED');
    const eng = await tryOpenEngine(true);
    if (!eng) {
      throw new Error(
        sessionStatus === 'waiting-epoch' || sessionStatus === 'waiting-roster'
          ? 'VFS_EPOCH_UNINITIALIZED'
          : 'Room VFS runtime is unavailable for Canvas.',
      );
    }
    return eng;
  };

  const executeBatch = async (
    eng: CanvasRoomEngine,
    canvasId: string,
    ops: readonly CanvasBatchOpLike[],
  ): Promise<{ readonly snapshot: CanvasSnapshotLike; readonly forward: CanvasBatchOpLike[]; readonly inverse: CanvasBatchOpLike[] }> => {
    const preSnap = await buildSnapshot(eng, canvasId);
    const prevById = new Map(preSnap.objects.map(o => [o.id, o]));
    const idMap = new Map<string, string>();
    const forward: CanvasBatchOpLike[] = [];
    const inverse: CanvasBatchOpLike[] = [];

    for (const op of ops) {
      const requestId = crypto.randomUUID().toLowerCase();
      if (op.op === 'create') {
        const obj = op.object;
        if (obj.kind === 'connector') {
          const fromId = obj.fromId ? (idMap.get(obj.fromId) ?? obj.fromId) : undefined;
          const toId = obj.toId ? (idMap.get(obj.toId) ?? obj.toId) : undefined;
          if (!fromId || !toId) continue;
          const res = await eng.connectObjects({
            canvasId,
            fromId,
            toId,
            ...(obj.label || obj.text ? { label: obj.label || obj.text } : {}),
            ...(obj.route ? { route: obj.route } : {}),
            heads: toConnectorHeads(obj.startHead, obj.endHead),
            color: obj.color,
            requestId,
          });
          broadcastPackets(res.outbound, res.commit);
          const realId = res.createdIds[0];
          if (realId) {
            idMap.set(obj.id, realId);
            forward.push({ op: 'create', object: { ...obj, id: realId, fromId, toId } });
            inverse.push({ op: 'delete', id: realId });
          }
        } else {
          const cardRef = obj.kind === 'card' ? formatCardRef(obj.ref) : undefined;
          const res = await eng.addObject({
            canvasId,
            kind: obj.kind,
            ...(obj.text ? { text: obj.text } : {}),
            ...(obj.title !== undefined ? { title: obj.title } : {}),
            ...(cardRef ? { ref: cardRef } : {}),
            ...(obj.shape ? { shape: obj.shape } : {}),
            color: obj.color,
            textSize: obj.textSize,
            at: [obj.x, obj.y],
            w: obj.w,
            h: obj.h,
            requestId,
          });
          broadcastPackets(res.outbound, res.commit);
          const realId = res.createdIds[0];
          if (realId) {
            idMap.set(obj.id, realId);
            if (obj.locked) {
              const lockRes = await eng.updateObject({
                canvasId,
                objectId: realId,
                locked: true,
                requestId: crypto.randomUUID().toLowerCase(),
              });
              broadcastPackets(lockRes.outbound, lockRes.commit);
            }
            forward.push({ op: 'create', object: { ...obj, id: realId } });
            inverse.push({ op: 'delete', id: realId });
          }
        }
      } else if (op.op === 'update') {
        const targetId = idMap.get(op.id) ?? op.id;
        const prev = prevById.get(targetId);
        const patch = op.patch;
        const hasPos = patch.x !== undefined || patch.y !== undefined;
        const nextText = patch.label !== undefined ? patch.label : patch.text;
        const res = await eng.updateObject({
          canvasId,
          objectId: targetId,
          ...(hasPos ? { at: [patch.x ?? prev?.x ?? 0, patch.y ?? prev?.y ?? 0] as const } : {}),
          ...(patch.w !== undefined ? { w: patch.w } : {}),
          ...(patch.h !== undefined ? { h: patch.h } : {}),
          ...(patch.color !== undefined ? { color: patch.color } : {}),
          ...(patch.textSize !== undefined ? { textSize: patch.textSize } : {}),
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(nextText !== undefined ? { text: nextText } : {}),
          ...(patch.locked !== undefined ? { locked: patch.locked } : {}),
          requestId,
        });
        broadcastPackets(res.outbound, res.commit);
        if (prev) {
          const prevPatch: Record<string, unknown> = {};
          for (const key of Object.keys(patch) as (keyof CanvasPatchLike)[]) {
            prevPatch[key] = prev[key];
          }
          forward.push({ op: 'update', id: targetId, patch: { ...patch } });
          inverse.push({ op: 'update', id: targetId, patch: prevPatch as CanvasPatchLike });
        }
      } else {
        const targetId = idMap.get(op.id) ?? op.id;
        const prev = prevById.get(targetId);
        const cascadeConnectors = preSnap.objects.filter(
          c => c.kind === 'connector' && (c.fromId === targetId || c.toId === targetId),
        );
        const idsToDelete = [targetId, ...cascadeConnectors.map(c => c.id)];
        const res = await eng.deleteObjects({
          canvasId,
          objectIds: idsToDelete,
          requestId,
        });
        broadcastPackets(res.outbound, res.commit);
        forward.push({ op: 'delete', id: targetId });
        if (prev) inverse.push({ op: 'create', object: prev });
        for (const con of cascadeConnectors) {
          inverse.push({ op: 'create', object: con });
        }
      }
    }

    inverse.reverse();
    const snapshot = await buildSnapshot(eng, canvasId);
    return { snapshot, forward, inverse };
  };

  return {
    getState(): CanvasSessionStatus {
      return sessionStatus;
    },

    getUnsupportedCount(): number {
      return lastUnsupportedCount;
    },

    subscribeUnsupportedCount(listener: (count: number) => void): () => void {
      unsupportedListeners.add(listener);
      return () => {
        unsupportedListeners.delete(listener);
      };
    },

    async activateFromPeer(activateOpts?: { readonly skipInitialSync?: boolean }): Promise<void> {
      await tryOpenEngine(false, activateOpts);
    },

    subscribeState(listener: (status: CanvasSessionStatus) => void): () => void {
      stateListeners.add(listener);
      watchVfsChanges();
      return () => {
        stateListeners.delete(listener);
      };
    },

    subscribeCanvases(listener: (canvases: readonly CanvasSummaryLike[]) => void): () => void {
      canvasesListeners.add(listener);
      return () => {
        canvasesListeners.delete(listener);
      };
    },

    async listCanvases(): Promise<readonly CanvasSummaryLike[]> {
      const eng = await tryOpenEngine(true);
      if (!eng) return [];
      return resolveCanvasSummaries(eng);
    },

    async createCanvas(title: string): Promise<CanvasSummaryLike> {
      const eng = await ensureEngine();
      const requestId = crypto.randomUUID().toLowerCase();
      const salt = `${requestId}:canvas`;
      const res = await eng.createCanvas({ title, salt, requestId });
      markCanvasActive();
      const createdAt = now();
      canvasSalts.set(res.canvasId, salt);
      createdAtByCanvas.set(res.canvasId, createdAt);
      titleByCanvas.set(res.canvasId, title);
      locallyArchived.delete(res.canvasId);
      broadcastPackets(res.outbound, res.commit);
      void notifyCanvasesChanged(eng);
      const head = eng.listCanvases({ includeArchived: true }).find(h => h.canvasId === res.canvasId);
      if (head) return mapHeadSummary(head, title, createdAt);
      return { id: res.canvasId, title, objectCount: 0, createdAt, updatedAt: createdAt };
    },

    async renameCanvas(canvasId: string, title: string): Promise<CanvasSummaryLike> {
      const eng = await ensureEngine();
      const trimmed = title.trim();
      const salt = canvasSalts.get(canvasId);
      if (trimmed && salt) {
        const res = await eng.createCanvas({
          canvasId,
          salt,
          title: trimmed,
          requestId: crypto.randomUUID().toLowerCase(),
        });
        titleByCanvas.set(canvasId, trimmed);
        broadcastPackets(res.outbound, res.commit);
        await notifyScene(eng, canvasId);
        void notifyCanvasesChanged(eng);
      }
      const head = eng.listCanvases({ includeArchived: true }).find(h => h.canvasId === canvasId);
      if (head) return mapHeadSummary(head, titleByCanvas.get(canvasId) || head.title, createdAtByCanvas.get(canvasId));
      throw new Error('CANVAS_NOT_FOUND');
    },

    async archiveCanvas(canvasId: string): Promise<void> {
      const eng = await ensureEngine();
      const archiveMethod = (eng as unknown as { archiveCanvas?: (opts: { canvasId: string; requestId: string }) => Promise<{ outbound: CanvasRecordPacket[]; commit?: CanvasRecordPacket }> }).archiveCanvas;
      if (typeof archiveMethod === 'function') {
        const res = await archiveMethod.call(eng, { canvasId, requestId: crypto.randomUUID().toLowerCase() });
        broadcastPackets(res.outbound, res.commit);
      }
      locallyArchived.add(canvasId);
      void notifyCanvasesChanged(eng);
    },

    async loadCanvas(canvasId: string): Promise<CanvasSnapshotLike> {
      const eng = await ensureEngine();
      return buildSnapshot(eng, canvasId);
    },

    async applyBatch(canvasId: string, ops: readonly CanvasBatchOpLike[]): Promise<CanvasSnapshotLike> {
      const eng = await ensureEngine();
      if (ops.length === 0) return buildSnapshot(eng, canvasId);
      const { snapshot, forward, inverse } = await executeBatch(eng, canvasId, ops);
      if (inverse.length > 0) {
        const hist = historyFor(canvasId);
        hist.undoStack.push({ forward, inverse });
        if (hist.undoStack.length > MAX_UNDO_HISTORY) hist.undoStack.shift();
        hist.redoStack.length = 0;
      }
      const set = sceneListeners.get(canvasId);
      if (set) {
        for (const fn of [...set]) {
          try { fn(snapshot); } catch { /* Passive listener. */ }
        }
      }
      return snapshot;
    },

    async undo(canvasId: string): Promise<CanvasSnapshotLike | null> {
      const eng = await ensureEngine();
      const hist = historyFor(canvasId);
      const entry = hist.undoStack.pop();
      if (!entry) return null;
      const { snapshot, inverse: redoForward } = await executeBatch(eng, canvasId, entry.inverse);
      hist.redoStack.push({ forward: redoForward.length > 0 ? redoForward : entry.forward, inverse: entry.inverse });
      if (hist.redoStack.length > MAX_UNDO_HISTORY) hist.redoStack.shift();
      const set = sceneListeners.get(canvasId);
      if (set) {
        for (const fn of [...set]) {
          try { fn(snapshot); } catch { /* Passive listener. */ }
        }
      }
      return snapshot;
    },

    async redo(canvasId: string): Promise<CanvasSnapshotLike | null> {
      const eng = await ensureEngine();
      const hist = historyFor(canvasId);
      const entry = hist.redoStack.pop();
      if (!entry) return null;
      const { snapshot, inverse: nextInverse } = await executeBatch(eng, canvasId, entry.forward);
      hist.undoStack.push({ forward: entry.forward, inverse: nextInverse.length > 0 ? nextInverse : entry.inverse });
      if (hist.undoStack.length > MAX_UNDO_HISTORY) hist.undoStack.shift();
      const set = sceneListeners.get(canvasId);
      if (set) {
        for (const fn of [...set]) {
          try { fn(snapshot); } catch { /* Passive listener. */ }
        }
      }
      return snapshot;
    },

    canUndo(canvasId: string): boolean {
      return (history.get(canvasId)?.undoStack.length ?? 0) > 0;
    },

    canRedo(canvasId: string): boolean {
      return (history.get(canvasId)?.redoStack.length ?? 0) > 0;
    },

    subscribe(canvasId: string, listener: (snapshot: CanvasSnapshotLike) => void): () => void {
      let set = sceneListeners.get(canvasId);
      if (!set) {
        set = new Set();
        sceneListeners.set(canvasId, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) sceneListeners.delete(canvasId);
      };
    },

    subscribeLive(canvasId: string, listener: (msg: CanvasLivePortMessageLike) => void): () => void {
      let set = liveListeners.get(canvasId);
      if (!set) {
        set = new Set();
        liveListeners.set(canvasId, set);
      }
      set.add(listener);
      void ensureEngine().catch(() => {});
      return () => {
        set.delete(listener);
        if (set.size === 0) liveListeners.delete(canvasId);
      };
    },

    sendLiveCursor(canvasId: string, cursor: { readonly x: number; readonly y: number }): void {
      if (closed || !engine) return;
      const rt = vfs.getRuntime();
      if (!rt || rt.engine.activeEpoch < 1) return;
      const epoch = rt.engine.activeEpoch;
      const roomKey = rt.engine.keyring.getKey(epoch);
      if (!roomKey) return;

      const getSender = (): Promise<LiveSenderSession | undefined> => {
        if (liveSender && liveSender.canvasId === canvasId && liveSender.epoch === epoch) {
          return Promise.resolve(liveSender.session);
        }
        if (liveSenderPending) return liveSenderPending;
        liveSenderPending = (async () => {
          try {
            const [liveMod, wireMod] = await Promise.all([
              import('./canvas/live-crypto'),
              import('./canvas/wire'),
            ]);
            if (closed) return undefined;
            const session = crypto.getRandomValues(new Uint8Array(liveMod.LIVE_SESSION_BYTES));
            const sessionKey = await liveMod.deriveLiveSessionKey(roomKey, {
              roomId,
              canvasId,
              epoch,
              deviceId: rt.engine.selfDeviceId,
              session,
              usage: 'encrypt',
            });
            const sender = new liveMod.LiveSenderSession(sessionKey, session, [0, 0]);
            liveSender = { canvasId, epoch, session: sender };
            const meta = peers.canvasRoomMeta();
            for (const openPeer of meta.open) {
              const hello = await wireMod.signCanvasLiveHello(
                {
                  v: 1,
                  roomId,
                  deviceId: rt.engine.selfDeviceId,
                  peer: openPeer.id,
                  epoch,
                  canvasId,
                  session: bytesToBase64(session),
                  origin: [0, 0],
                  schema: 1,
                  caps: panelOpened ? ['canvas-v1', 'live-v1', 'panel-open'] : ['canvas-v1', 'live-v1'],
                  ...(openPeer.localFp && openPeer.remoteFp ? { fp: { local: openPeer.localFp, remote: openPeer.remoteFp } } : {}),
                  at: now(),
                },
                rt.sign,
              );
              if (!closed) peers.sendCanvasPacket(hello, [openPeer.id]);
            }
            return sender;
          } catch {
            return undefined;
          } finally {
            liveSenderPending = undefined;
          }
        })();
        return liveSenderPending;
      };

      void getSender().then(async sender => {
        if (!sender || closed) return;
        const frame = await sender.seal({
          activity: 0,
          pointer: 1,
          followingAllowed: false,
          pointerDown: false,
          t: now() & 0xffff,
          cursor: { x: cursor.x, y: cursor.y },
        });
        if (!closed) peers.sendCanvasLiveFrame(frame);
      }).catch(() => {});
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      clearStorageTimer();
      finishInitialSync();
      finishHostProbe('ok');
      vfsUnsub?.();
      vfsUnsub = undefined;
      peerHookAttached = false;
      sendHelloFn = undefined;
      peers.setCanvasPeerHook(undefined);
      sceneListeners.clear();
      liveListeners.clear();
      stateListeners.clear();
      canvasesListeners.clear();
      unsupportedListeners.clear();
      for (const timer of verifyTimers.values()) clearTimeout(timer);
      verifyTimers.clear();
      for (const timer of peerGraceTimers.values()) clearTimeout(timer);
      peerGraceTimers.clear();
      peerGraceElapsed.clear();
      knownCanvasSessions.clear();
      helloSentSessions.clear();
      history.clear();
      peerLastHelloAt.clear();
      liveReceiver = undefined;
      liveSender = undefined;
      liveSenderPending = undefined;
      engine = undefined;
    },
  };
}
