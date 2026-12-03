import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type {
  CanvasAdapterStatus,
  CanvasBatchOp,
  CanvasCardRef,
  CanvasCardResolved,
  CanvasColorPreset,
  CanvasConnectorRoute,
  CanvasObject,
  CanvasPatch,
  CanvasSceneAdapter,
  CanvasShapeKind,
  CanvasSnapshot,
  CanvasSummary,
  CanvasTextSize,
} from '../../../data-plane/canvas-contract';
import { DataBridge } from '../../../data-plane/data-bridge';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import type { DataEvent, VfsDocSummary } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { LocalCanvasAdapter, MAX_CANVASES_PER_ROOM } from './local-canvas-adapter';

export type CanvasTool = 'select' | 'hand' | 'note' | 'text' | 'shape' | 'frame' | 'connector';
export type CanvasViewMode = 'canvas' | 'outline';

export interface CanvasPresenceSummary {
  readonly live: 'direct' | 'slow' | 'off';
  readonly viewerCount: number;
  readonly agentHandCount: number;
}

function makeObjectId(prefix: string): string {
  const rand =
    typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().slice(0, 10)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  return `${prefix}-${rand}`;
}

/**
 * Room-scoped reactive Canvas store created only while the Canvas panel is open (03 §4.2).
 * Holds committed object state for the Outline, Inspector, and SceneRenderer.
 * Ephemeral live cursor frames NEVER enter this store — they flow strictly over DataPlane.livePort().
 */
@Injectable()
export class CanvasStore {
  private readonly plane = inject(DATA_PLANE);
  private readonly bridge = inject(DataBridge);
  private readonly destroyRef = inject(DestroyRef);
  private readonly copy = inject(Copy);
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly boardStore = inject(BoardStore, { optional: true });
  private readonly decisionsStore = inject(DecisionsStore, { optional: true });
  private readonly timelineStore = inject(TimelineStore, { optional: true });

  private readonly fallbackAdapter = new LocalCanvasAdapter({ memoryOnly: true });
  private adapterOverride: CanvasSceneAdapter | null = null;
  private unsubscribeCanvas: (() => void) | null = null;
  private unsubscribeState: (() => void) | null = null;
  private unsubscribeUnsupported: (() => void) | null = null;
  private unsubscribeCanvases: (() => void) | null = null;
  private unsubscribeVfs: (() => void) | null = null;
  private unsubscribeBridge: (() => void) | null = null;
  private clipboard: CanvasObject[] = [];
  private roomId = '';
  private lastLoadPreferredId: string | undefined;
  private lastLoadIsRestore = false;
  private loadingRoom = false;
  private roomLoadSeq = 0;
  private loadToken = 0;
  private paused = false;

  private readonly _canvases = signal<readonly CanvasSummary[]>([]);
  private readonly _activeCanvasId = signal<string | null>(null);
  private readonly _status = signal<CanvasAdapterStatus>('ready');
  private readonly _objects = signal<readonly CanvasObject[]>([]);
  private readonly _selectedIds = signal<ReadonlySet<string>>(new Set());
  private readonly _tool = signal<CanvasTool>('select');
  private readonly _shapeKind = signal<CanvasShapeKind>('rect');
  private readonly _viewMode = signal<CanvasViewMode>('canvas');
  private readonly _canUndo = signal(false);
  private readonly _canRedo = signal(false);
  private readonly _editingId = signal<string | null>(null);
  private readonly _moveMode = signal(false);
  private readonly _moveOffset = signal<{ readonly dx: number; readonly dy: number }>({ dx: 0, dy: 0 });
  private readonly _announcement = signal('');
  private readonly _presence = signal<CanvasPresenceSummary>({ live: 'off', viewerCount: 0, agentHandCount: 0 });
  private readonly _documents = signal<readonly VfsDocSummary[]>([]);
  private readonly _unsupportedPeerCount = signal(0);
  private readonly _error = signal<string | null>(null);

  readonly canvases = this._canvases.asReadonly();
  readonly activeCanvasId = this._activeCanvasId.asReadonly();
  readonly status = this._status.asReadonly();
  readonly objects = this._objects.asReadonly();
  readonly selectedIds = this._selectedIds.asReadonly();
  readonly tool = this._tool.asReadonly();
  readonly shapeKind = this._shapeKind.asReadonly();
  readonly viewMode = this._viewMode.asReadonly();
  readonly canUndo = this._canUndo.asReadonly();
  readonly canRedo = this._canRedo.asReadonly();
  readonly editingId = this._editingId.asReadonly();
  readonly moveMode = this._moveMode.asReadonly();
  readonly moveOffset = this._moveOffset.asReadonly();
  readonly announcement = this._announcement.asReadonly();
  readonly presence = this._presence.asReadonly();
  readonly documents = this._documents.asReadonly();
  readonly unsupportedPeerCount = this._unsupportedPeerCount.asReadonly();
  readonly error = this._error.asReadonly();

  readonly activeCanvas = computed(
    () => this._canvases().find(c => c.id === this._activeCanvasId()) ?? null
  );

  readonly atCanvasLimit = computed(() => this._canvases().length >= MAX_CANVASES_PER_ROOM);
  readonly canEdit = computed(() => this._status() === 'ready');

  readonly selectedObjects = computed(() => {
    const sel = this._selectedIds();
    return this._objects().filter(o => sel.has(o.id));
  });

  /** Live resolution of Room Work Cards by reference from the room's own stores (never copied). */
  readonly resolvedCards = computed<ReadonlyMap<string, CanvasCardResolved>>(() => {
    const map = new Map<string, CanvasCardResolved>();
    const tasks = this.boardStore?.tasks() ?? [];
    const decisions = this.decisionsStore?.decisions() ?? [];
    const docs = this._documents();
    const members = this.roomStore?.members() ?? [];
    const memberNames = new Map(members.map(m => [m.id, m.name]));

    for (const task of tasks) {
      map.set(`task:${task.id}`, {
        kind: 'task',
        id: task.id,
        title: task.title,
        statusCode: task.status,
        ...(task.assigneeId ? { assignee: memberNames.get(task.assigneeId) ?? task.assigneeId } : {}),
        availability: 'ok',
      });
    }

    for (const dec of decisions) {
      map.set(`decision:${dec.key}`, {
        kind: 'decision',
        id: dec.key,
        title: dec.question,
        statusCode: dec.state,
        availability: 'ok',
      });
    }

    for (const doc of docs) {
      map.set(`document:${doc.nodeId}`, {
        kind: 'document',
        id: doc.nodeId,
        title: doc.path,
        availability: doc.deleted ? 'deleted' : 'ok',
      });
    }

    if (this.timelineStore) {
      for (const obj of this._objects()) {
        if (obj.kind === 'card' && obj.ref?.kind === 'message') {
          const row = this.timelineStore.maybeRow(obj.ref.id)?.();
          if (row?.kind === 'message') {
            map.set(`message:${obj.ref.id}`, {
              kind: 'message',
              id: obj.ref.id,
              title: row.text.slice(0, 120),
              ...(row.authorName ? { assignee: row.authorName } : {}),
              availability: 'ok',
            });
          } else {
            map.set(`message:${obj.ref.id}`, {
              kind: 'message',
              id: obj.ref.id,
              title: '',
              availability: 'not-held',
            });
          }
        }
      }
    }

    return map;
  });

  private readonly text = this.copy.select('canvas');

  constructor() {
    this.registerBridgeSink();
    this.destroyRef.onDestroy(() => {
      this.loadToken++;
      this.unsubscribeCanvas?.();
      this.unsubscribeState?.();
      this.unsubscribeUnsupported?.();
      this.unsubscribeCanvases?.();
      this.unsubscribeVfs?.();
      this.unsubscribeBridge?.();
    });
  }

  /** Detaches subscriptions when the Canvas panel is hidden (S1). */
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.unsubscribeCanvas?.();
    this.unsubscribeCanvas = null;
    this.unsubscribeState?.();
    this.unsubscribeState = null;
    this.unsubscribeUnsupported?.();
    this.unsubscribeUnsupported = null;
    this.unsubscribeCanvases?.();
    this.unsubscribeCanvases = null;
    this.unsubscribeVfs?.();
    this.unsubscribeVfs = null;
    this.unsubscribeBridge?.();
    this.unsubscribeBridge = null;
  }

  /** Restores subscriptions when the Canvas panel reopens (S1). */
  resume(expectedRoomId?: string): void {
    if (!this.paused) return;
    this.paused = false;
    this.registerBridgeSink();
    if (this.roomId && (!expectedRoomId || this.roomId === expectedRoomId)) {
      this.bindVfsDocuments(this.roomId);
      this.bindAdapterStreams(this.roomId);
      const id = this._activeCanvasId();
      if (id) {
        const roomId = this.roomId;
        this.unsubscribeCanvas = this.adapter.subscribe(roomId, id, next => {
          if (this.roomId === roomId && this._activeCanvasId() === id) {
            this.applySnapshot(next);
          }
        });
      }
    }
  }

  private bindAdapterStreams(roomId: string): void {
    this.unsubscribeState?.();
    this.unsubscribeState = this.adapter.subscribeState?.(roomId, next => {
      if (this.roomId !== roomId) return;
      const prev = this._status();
      this._status.set(next);
      if (next === 'ready' && prev !== 'ready' && !this._activeCanvasId() && !this.loadingRoom) {
        void this.loadRoom(roomId, this.lastLoadPreferredId, { isRestore: this.lastLoadIsRestore });
      }
    }) ?? null;

    this.unsubscribeCanvases?.();
    this.unsubscribeCanvases = this.adapter.subscribeCanvases?.(roomId, list => {
      if (this.roomId !== roomId) return;
      this._canvases.set(list);
      const activeId = this._activeCanvasId();
      if (!activeId && list.length > 0 && this._status() === 'ready' && !this.loadingRoom) {
        void this.selectCanvas(list[0].id);
      }
    }) ?? null;

    this.unsubscribeUnsupported?.();
    this._unsupportedPeerCount.set(this.adapter.getUnsupportedCount?.(roomId) ?? 0);
    this.unsubscribeUnsupported = this.adapter.subscribeUnsupportedCount?.(roomId, count => {
      if (this.roomId !== roomId) return;
      this._unsupportedPeerCount.set(count);
    }) ?? null;
  }

  private registerBridgeSink(): void {
    if (this.unsubscribeBridge) return;
    this.unsubscribeBridge = this.bridge.registerSink({
      applyEvents: events => { this.applyEvents(events); },
    });
  }

  get adapter(): CanvasSceneAdapter {
    return this.adapterOverride ?? this.plane.canvasAdapter ?? this.fallbackAdapter;
  }

  setAdapter(adapter: CanvasSceneAdapter): void {
    this.adapterOverride = adapter;
  }

  /** Applies only <= 1 Hz canvas.presence summary events; live cursor frames never pass through here. */
  applyEvents(events: readonly DataEvent[]): void {
    const activeId = this._activeCanvasId();
    for (const ev of events) {
      if (ev.t === 'canvas.presence' && ev.roomId === this.roomId && (!activeId || ev.canvasId === activeId)) {
        this._presence.set({
          live: ev.live,
          viewerCount: ev.viewers.length,
          agentHandCount: ev.hands.length,
        });
      }
    }
  }

  /** Clears in-memory room state without touching the adapter (used when switching rooms while closed, N-1). */
  clearRoom(): void {
    this.loadToken++;
    this.roomId = '';
    this.lastLoadPreferredId = undefined;
    this.lastLoadIsRestore = false;
    this.unsubscribeCanvas?.();
    this.unsubscribeCanvas = null;
    this.unsubscribeState?.();
    this.unsubscribeState = null;
    this.unsubscribeUnsupported?.();
    this.unsubscribeUnsupported = null;
    this.unsubscribeCanvases?.();
    this.unsubscribeCanvases = null;
    this.unsubscribeVfs?.();
    this.unsubscribeVfs = null;
    this._canvases.set([]);
    this._activeCanvasId.set(null);
    this._status.set('ready');
    this._unsupportedPeerCount.set(0);
    this._objects.set([]);
    this._selectedIds.set(new Set());
    this._editingId.set(null);
    this._moveMode.set(false);
    this._moveOffset.set({ dx: 0, dy: 0 });
    this._canUndo.set(false);
    this._canRedo.set(false);
    this._error.set(null);
  }

  /**
   * Loads the room's canvases. Returns `{ restoredMissing: true }` if a restored canvasId
   * from another room was requested and does not exist in this room (03 §4.1).
   */
  async loadRoom(
    roomId: string,
    preferredCanvasId?: string,
    options?: { readonly isRestore?: boolean }
  ): Promise<{ readonly restoredMissing: boolean }> {
    const token = ++this.loadToken;
    const roomSeq = ++this.roomLoadSeq;
    this.loadingRoom = true;
    this.roomId = roomId;
    this.lastLoadPreferredId = preferredCanvasId;
    this.lastLoadIsRestore = Boolean(options?.isRestore);
    this._error.set(null);
    this._status.set('loading');

    try {
      // Clear previous room's state immediately so room A never leaks while room B loads (S3).
      this.unsubscribeCanvas?.();
      this.unsubscribeCanvas = null;
      this._canvases.set([]);
      this._activeCanvasId.set(null);
      this._objects.set([]);
      this._selectedIds.set(new Set());
      this._editingId.set(null);
      this._moveMode.set(false);
      this._moveOffset.set({ dx: 0, dy: 0 });
      this._canUndo.set(false);
      this._canRedo.set(false);

      if (!this.paused) {
        this.bindVfsDocuments(roomId);
        this.bindAdapterStreams(roomId);
      }

      const list = await this.adapter.listCanvases(roomId);
      if (token !== this.loadToken || this.roomId !== roomId) {
        return { restoredMissing: false };
      }

      const adapterStatus = this.adapter.getState?.(roomId) ?? 'ready';
      this._unsupportedPeerCount.set(this.adapter.getUnsupportedCount?.(roomId) ?? 0);
      if (adapterStatus !== 'ready') {
        this._status.set(adapterStatus);
        return { restoredMissing: false };
      }

      if (options?.isRestore && preferredCanvasId && !list.some(c => c.id === preferredCanvasId)) {
        this._canvases.set(list);
        this._status.set('ready');
        return { restoredMissing: true };
      }

      this._canvases.set(list);
      this._status.set('ready');
      const targetId =
        preferredCanvasId && list.some(c => c.id === preferredCanvasId)
          ? preferredCanvasId
          : (list[0]?.id ?? null);
      if (targetId) {
        await this.selectCanvasForToken(roomId, targetId, token);
      }
      return { restoredMissing: false };
    } finally {
      if (roomSeq === this.roomLoadSeq) this.loadingRoom = false;
    }
  }

  async selectCanvas(canvasId: string): Promise<void> {
    if (!this.roomId) return;
    const token = ++this.loadToken;
    await this.selectCanvasForToken(this.roomId, canvasId, token);
  }

  private async selectCanvasForToken(roomId: string, canvasId: string, token: number): Promise<void> {
    this.unsubscribeCanvas?.();
    this.unsubscribeCanvas = null;
    this._activeCanvasId.set(canvasId);
    this._selectedIds.set(new Set());
    this._editingId.set(null);
    this._moveMode.set(false);
    this._moveOffset.set({ dx: 0, dy: 0 });
    const snap = await this.adapter.loadCanvas(roomId, canvasId);
    if (token !== this.loadToken || this.roomId !== roomId || this._activeCanvasId() !== canvasId) {
      return;
    }
    this.applySnapshot(snap);
    if (!this.paused) {
      this.unsubscribeCanvas = this.adapter.subscribe(roomId, canvasId, next => {
        if (this.roomId === roomId && this._activeCanvasId() === canvasId) {
          this.applySnapshot(next);
        }
      });
    }
  }

  async createCanvas(title?: string): Promise<CanvasSummary | null> {
    if (!this.roomId) return null;
    if (this.atCanvasLimit()) {
      this._error.set(this.text().limitReached);
      return null;
    }
    this._error.set(null);
    const nextNum = this._canvases().length + 1;
    const resolvedTitle = title?.trim() || this.copy.format(this.text().defaultCanvasTitle, { n: nextNum });
    const created = await this.adapter.createCanvas(this.roomId, resolvedTitle);
    const list = await this.adapter.listCanvases(this.roomId);
    this._canvases.set(list);
    await this.selectCanvas(created.id);
    return created;
  }

  async renameActiveCanvas(title: string): Promise<void> {
    const id = this._activeCanvasId();
    if (!this.roomId || !id || !title.trim()) return;
    await this.adapter.renameCanvas(this.roomId, id, title.trim());
    const list = await this.adapter.listCanvases(this.roomId);
    this._canvases.set(list);
  }

  async archiveActiveCanvas(): Promise<void> {
    const id = this._activeCanvasId();
    if (!this.roomId || !id) return;
    await this.adapter.archiveCanvas(this.roomId, id);
    const list = await this.adapter.listCanvases(this.roomId);
    this._canvases.set(list);
    const nextId = list[0]?.id;
    if (nextId) {
      await this.selectCanvas(nextId);
    } else {
      this.unsubscribeCanvas?.();
      this.unsubscribeCanvas = null;
      this._activeCanvasId.set(null);
      this._objects.set([]);
      this.clearSelection();
      this._editingId.set(null);
      this._canUndo.set(false);
      this._canRedo.set(false);
    }
  }

  setTool(tool: CanvasTool): void {
    this._tool.set(tool);
  }

  setShapeKind(kind: CanvasShapeKind): void {
    this._shapeKind.set(kind);
    this._tool.set('shape');
  }

  setViewMode(mode: CanvasViewMode): void {
    this._viewMode.set(mode);
  }

  setEditingId(id: string | null): void {
    this._editingId.set(id);
  }

  selectOnly(id: string | null): void {
    this._selectedIds.set(id ? new Set([id]) : new Set());
    if (!id) {
      this._moveMode.set(false);
      this._moveOffset.set({ dx: 0, dy: 0 });
    }
  }

  toggleSelection(id: string): void {
    const next = new Set(this._selectedIds());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this._selectedIds.set(next);
  }

  setSelection(ids: readonly string[]): void {
    this._selectedIds.set(new Set(ids));
  }

  clearSelection(): void {
    this._selectedIds.set(new Set());
    this._moveMode.set(false);
    this._moveOffset.set({ dx: 0, dy: 0 });
  }

  async addNote(x: number, y: number, text = '', color: CanvasColorPreset = 'amber'): Promise<CanvasObject | null> {
    const obj: CanvasObject = {
      id: makeObjectId('note'),
      kind: 'note',
      x,
      y,
      w: 220,
      h: 140,
      z: this.nextZ(),
      color,
      textSize: 'm',
      text,
      createdBy: this.roomStore?.memberId() ?? undefined,
      updatedBy: this.roomStore?.memberId() ?? undefined,
      updatedAt: Date.now(),
    };
    const created = await this.createObjectAndSelect(obj);
    if (created) {
      this.announce(this.copy.format(this.text().announce.added, { kind: this.text().outline.kinds.note }));
    }
    return created;
  }

  async addText(x: number, y: number, text = ''): Promise<CanvasObject | null> {
    const obj: CanvasObject = {
      id: makeObjectId('txt'),
      kind: 'text',
      x,
      y,
      w: 220,
      h: 48,
      z: this.nextZ(),
      color: 'neutral',
      textSize: 'l',
      text,
      createdBy: this.roomStore?.memberId() ?? undefined,
      updatedBy: this.roomStore?.memberId() ?? undefined,
      updatedAt: Date.now(),
    };
    const created = await this.createObjectAndSelect(obj);
    if (created) {
      this.announce(this.copy.format(this.text().announce.added, { kind: this.text().outline.kinds.text }));
    }
    return created;
  }

  async addShape(
    x: number,
    y: number,
    shape: CanvasShapeKind = this._shapeKind(),
    color: CanvasColorPreset = 'blue'
  ): Promise<CanvasObject | null> {
    const obj: CanvasObject = {
      id: makeObjectId('shp'),
      kind: 'shape',
      shape,
      x,
      y,
      w: shape === 'diamond' ? 160 : 180,
      h: shape === 'diamond' ? 120 : 110,
      z: this.nextZ(),
      color,
      textSize: 'm',
      text: '',
      createdBy: this.roomStore?.memberId() ?? undefined,
      updatedBy: this.roomStore?.memberId() ?? undefined,
      updatedAt: Date.now(),
    };
    const created = await this.createObjectAndSelect(obj);
    if (created) {
      this.announce(this.copy.format(this.text().announce.added, { kind: this.text().outline.kinds.shape }));
    }
    return created;
  }

  async addFrame(x: number, y: number, title?: string): Promise<CanvasObject | null> {
    const obj: CanvasObject = {
      id: makeObjectId('frm'),
      kind: 'frame',
      x,
      y,
      w: 440,
      h: 320,
      z: this.minFrameZ(),
      color: 'slate',
      textSize: 'm',
      text: '',
      title: title || this.text().renderer.defaultFrameTitle,
      createdBy: this.roomStore?.memberId() ?? undefined,
      updatedBy: this.roomStore?.memberId() ?? undefined,
      updatedAt: Date.now(),
    };
    const created = await this.createObjectAndSelect(obj);
    if (created) {
      this.announce(this.copy.format(this.text().announce.added, { kind: this.text().outline.kinds.frame }));
    }
    return created;
  }

  /** Room Work Cards store ONLY their reference (kind + id), never a copy of room content (README §1, S8). */
  async addCard(ref: CanvasCardRef, x: number, y: number): Promise<CanvasObject | null> {
    const obj: CanvasObject = {
      id: makeObjectId('crd'),
      kind: 'card',
      ref,
      x,
      y,
      w: 256,
      h: 104,
      z: this.nextZ(),
      color: 'neutral',
      textSize: 'm',
      text: '',
      title: '',
      createdBy: this.roomStore?.memberId() ?? undefined,
      updatedBy: this.roomStore?.memberId() ?? undefined,
      updatedAt: Date.now(),
    };
    const created = await this.createObjectAndSelect(obj);
    if (created) {
      this.announce(this.copy.format(this.text().announce.added, { kind: this.text().outline.kinds.card }));
    }
    return created;
  }

  async addConnector(
    fromId: string,
    toId: string,
    route: CanvasConnectorRoute = 'elbow',
    label = ''
  ): Promise<CanvasObject | null> {
    if (fromId === toId) return null;
    const obj: CanvasObject = {
      id: makeObjectId('con'),
      kind: 'connector',
      fromId,
      toId,
      route,
      startHead: 'none',
      endHead: 'arrow',
      label,
      x: 0,
      y: 0,
      w: 1,
      h: 1,
      z: this.nextZ(),
      color: 'slate',
      textSize: 's',
      text: label,
      createdBy: this.roomStore?.memberId() ?? undefined,
      updatedBy: this.roomStore?.memberId() ?? undefined,
      updatedAt: Date.now(),
    };
    const created = await this.createObjectAndSelect(obj);
    if (created) {
      this.announce(this.text().announce.connected);
    }
    return created;
  }

  async moveObjects(ids: ReadonlySet<string>, dx: number, dy: number): Promise<void> {
    if (dx === 0 && dy === 0) return;
    const ops: CanvasBatchOp[] = [];
    for (const obj of this._objects()) {
      if (!ids.has(obj.id) || obj.locked || obj.kind === 'connector') continue;
      ops.push({ op: 'update', id: obj.id, patch: { x: Math.round(obj.x + dx), y: Math.round(obj.y + dy) } });
    }
    if (ops.length === 0) return;
    await this.commitOps(ops);
    this.announce(this.text().announce.moved);
  }

  async resizeObject(id: string, rect: { x: number; y: number; w: number; h: number }): Promise<void> {
    const cur = this._objects().find(o => o.id === id);
    if (!cur || cur.locked || cur.kind === 'connector') return;
    await this.commitOps([
      {
        op: 'update',
        id,
        patch: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          w: Math.max(48, Math.round(rect.w)),
          h: Math.max(32, Math.round(rect.h)),
        },
      },
    ]);
  }

  async updateObjectText(id: string, value: string): Promise<void> {
    const cur = this._objects().find(o => o.id === id);
    if (!cur || cur.locked) return;
    const patch: CanvasPatch =
      cur.kind === 'frame'
        ? { title: value }
        : cur.kind === 'connector'
          ? { label: value, text: value }
          : { text: value };
    await this.commitOps([{ op: 'update', id, patch }]);
  }

  async updateSelectedColor(color: CanvasColorPreset): Promise<void> {
    const ops = this.selectedObjects()
      .filter(o => !o.locked)
      .map<CanvasBatchOp>(o => ({ op: 'update', id: o.id, patch: { color } }));
    await this.commitOps(ops);
  }

  async updateSelectedTextSize(textSize: CanvasTextSize): Promise<void> {
    const ops = this.selectedObjects()
      .filter(o => !o.locked)
      .map<CanvasBatchOp>(o => ({ op: 'update', id: o.id, patch: { textSize } }));
    await this.commitOps(ops);
  }

  async toggleLockSelected(): Promise<void> {
    const sel = this.selectedObjects();
    if (sel.length === 0) return;
    const nextLocked = !sel.every(o => Boolean(o.locked));
    const ops = sel.map<CanvasBatchOp>(o => ({ op: 'update', id: o.id, patch: { locked: nextLocked } }));
    await this.commitOps(ops);
  }

  async bringToFront(): Promise<void> {
    let z = this.nextZ();
    const ops = this.selectedObjects()
      .filter(o => !o.locked)
      .map<CanvasBatchOp>(o => ({ op: 'update', id: o.id, patch: { z: z++ } }));
    await this.commitOps(ops);
  }

  async sendToBack(): Promise<void> {
    let z = this.minZ() - 1;
    const ops = this.selectedObjects()
      .filter(o => !o.locked)
      .map<CanvasBatchOp>(o => ({ op: 'update', id: o.id, patch: { z: z-- } }));
    await this.commitOps(ops);
  }

  async deleteSelected(): Promise<void> {
    const deletable = this.selectedObjects().filter(o => !o.locked);
    if (deletable.length === 0) return;
    const ops = deletable.map<CanvasBatchOp>(o => ({ op: 'delete', id: o.id }));
    await this.commitOps(ops);
    this.clearSelection();
    this.announce(this.copy.plural(this.text().announce.deleted, deletable.length));
  }

  async deleteObject(id: string): Promise<void> {
    const obj = this._objects().find(o => o.id === id);
    if (!obj || obj.locked) return;
    await this.commitOps([{ op: 'delete', id }]);
    if (this._selectedIds().has(id)) {
      const next = new Set(this._selectedIds());
      next.delete(id);
      this._selectedIds.set(next);
    }
    this.announce(this.copy.plural(this.text().announce.deleted, 1));
  }

  copySelected(): void {
    const sel = this.selectedObjects().filter(o => o.kind !== 'connector');
    if (sel.length === 0) return;
    this.clipboard = sel.map(o => ({ ...o, ...(o.ref ? { ref: { ...o.ref } } : {}) }));
  }

  async paste(): Promise<void> {
    if (this.clipboard.length === 0) return;
    const prevIds = new Set(this._objects().map(o => o.id));
    let z = this.nextZ();
    const createdIds: string[] = [];
    const ops: CanvasBatchOp[] = this.clipboard.map(item => {
      const id = makeObjectId(item.kind.slice(0, 3));
      createdIds.push(id);
      return {
        op: 'create',
        object: {
          ...item,
          id,
          x: item.x + 24,
          y: item.y + 24,
          z: z++,
          locked: false,
          updatedAt: Date.now(),
        },
      };
    });
    await this.commitOps(ops);
    this.clipboard = this.clipboard.map(item => ({ ...item, x: item.x + 24, y: item.y + 24 }));
    const current = this._objects();
    const currentIds = new Set(current.map(o => o.id));
    const resolvedIds = createdIds.every(id => currentIds.has(id))
      ? createdIds
      : current.filter(o => !prevIds.has(o.id)).map(o => o.id);
    this.setSelection(resolvedIds);
    this.announce(this.copy.plural(this.text().announce.pasted, resolvedIds.length));
  }

  async duplicateSelected(): Promise<void> {
    this.copySelected();
    await this.paste();
  }

  async undo(): Promise<void> {
    const id = this._activeCanvasId();
    if (!this.roomId || !id) return;
    const snap = await this.adapter.undo(this.roomId, id);
    if (snap) {
      this.applySnapshot(snap);
      this.announce(this.text().announce.undone);
    }
  }

  async redo(): Promise<void> {
    const id = this._activeCanvasId();
    if (!this.roomId || !id) return;
    const snap = await this.adapter.redo(this.roomId, id);
    if (snap) {
      this.applySnapshot(snap);
      this.announce(this.text().announce.redone);
    }
  }

  startMoveMode(): void {
    if (this.selectedObjects().every(o => o.locked || o.kind === 'connector')) return;
    this._moveMode.set(true);
    this._moveOffset.set({ dx: 0, dy: 0 });
    this.announce(this.text().announce.moveModeOn);
  }

  nudgeMoveMode(dx: number, dy: number): void {
    if (!this._moveMode()) return;
    this._moveOffset.update(cur => ({ dx: cur.dx + dx, dy: cur.dy + dy }));
  }

  async commitMoveMode(): Promise<void> {
    if (!this._moveMode()) return;
    const { dx, dy } = this._moveOffset();
    this._moveMode.set(false);
    this._moveOffset.set({ dx: 0, dy: 0 });
    if (dx !== 0 || dy !== 0) {
      await this.moveObjects(this._selectedIds(), dx, dy);
    } else {
      this.announce(this.text().announce.moveModeOff);
    }
  }

  cancelMoveMode(): void {
    if (!this._moveMode()) return;
    this._moveMode.set(false);
    this._moveOffset.set({ dx: 0, dy: 0 });
    this.announce(this.text().announce.moveModeOff);
  }

  announce(message: string): void {
    this._announcement.set('');
    this._announcement.set(message);
  }

  private async ensureActiveCanvasId(): Promise<string | null> {
    if (!this.roomId || !this.canEdit()) return null;
    const existingId = this._activeCanvasId();
    if (existingId) return existingId;
    const list = this._canvases();
    if (list.length > 0) {
      await this.selectCanvas(list[0].id);
      return this._activeCanvasId();
    }
    const created = await this.createCanvas();
    return created?.id ?? this._activeCanvasId();
  }

  /** Commits a create op and resolves the authoritative object (handling creator-bound UUIDv5 IDs from P2P CanvasRoomEngine). */
  private async createObjectAndSelect(obj: CanvasObject): Promise<CanvasObject | null> {
    const canvasId = await this.ensureActiveCanvasId();
    if (!canvasId) return null;
    const prevIds = new Set(this._objects().map(o => o.id));
    await this.commitOps([{ op: 'create', object: obj }]);
    const current = this._objects();
    const created =
      current.find(o => o.id === obj.id) ??
      current.find(o => !prevIds.has(o.id) && o.kind === obj.kind) ??
      current.find(o => !prevIds.has(o.id)) ??
      null;
    if (created) {
      this.selectOnly(created.id);
      return created;
    }
    return null;
  }

  private async commitOps(ops: readonly CanvasBatchOp[]): Promise<void> {
    const id = this._activeCanvasId();
    if (!this.roomId || !id || ops.length === 0) return;
    const snap = await this.adapter.applyBatch(this.roomId, id, ops);
    this.applySnapshot(snap);
  }

  private applySnapshot(snap: CanvasSnapshot): void {
    const normalized = snap.objects.map(o => ({
      ...o,
      text: typeof o.text === 'string' ? o.text : '',
      ...(o.title !== undefined ? { title: typeof o.title === 'string' ? o.title : '' } : {}),
      ...(o.label !== undefined ? { label: typeof o.label === 'string' ? o.label : '' } : {}),
    }));
    this._objects.set(normalized);
    const id = snap.summary.id;
    this._canUndo.set(this.adapter.canUndo(this.roomId, id));
    this._canRedo.set(this.adapter.canRedo(this.roomId, id));
    this._canvases.update(list => list.map(c => (c.id === id ? snap.summary : c)));
    // Prune deleted ids from selection.
    const existing = new Set(normalized.map(o => o.id));
    const currentSel = this._selectedIds();
    let changed = false;
    const nextSel = new Set<string>();
    for (const sid of currentSel) {
      if (existing.has(sid)) nextSel.add(sid);
      else changed = true;
    }
    if (changed) this._selectedIds.set(nextSel);
  }

  private bindVfsDocuments(roomId: string): void {
    this.unsubscribeVfs?.();
    this.unsubscribeVfs = null;
    const vfs = this.plane.vfs;
    if (!vfs) {
      this._documents.set([]);
      return;
    }
    const refresh = (): void => {
      if (vfs.state(roomId).status !== 'ready') return;
      void vfs.list(roomId, { includeDeleted: true }).then(
        docs => {
          if (this.roomId === roomId) this._documents.set(docs);
        },
        () => undefined
      );
    };
    refresh();
    this.unsubscribeVfs = vfs.changes(roomId, refresh);
  }

  private nextZ(): number {
    let max = 0;
    for (const o of this._objects()) {
      if (o.z > max) max = o.z;
    }
    return max + 1;
  }

  private minZ(): number {
    let min = 0;
    for (const o of this._objects()) {
      if (o.z < min) min = o.z;
    }
    return min;
  }

  private minFrameZ(): number {
    return this.minZ() - 1;
  }
}
