import type {
  CanvasBatchOp,
  CanvasObject,
  CanvasPatch,
  CanvasSceneAdapter,
  CanvasSnapshot,
  CanvasSummary,
} from '../../../data-plane/canvas-contract';
import { CANVAS_LOCAL_DB_NAME } from '../../../state/prefs/storage-names';

export const MAX_CANVASES_PER_ROOM = 32;
const MAX_HISTORY = 100;
const STORE_NAME = 'rooms';

interface PersistedCanvas {
  summary: CanvasSummary;
  objects: CanvasObject[];
  rev: number;
}

interface PersistedRoomCanvases {
  roomId: string;
  canvases: Partial<Record<string, PersistedCanvas>>;
}

interface UndoBatch {
  readonly forward: readonly CanvasBatchOp[];
  readonly inverse: readonly CanvasBatchOp[];
}

interface HistoryEntry {
  readonly undoStack: UndoBatch[];
  readonly redoStack: UndoBatch[];
}

function cloneObject(o: CanvasObject): CanvasObject {
  return {
    ...o,
    text: typeof o.text === 'string' ? o.text : '',
    ...(o.title !== undefined ? { title: typeof o.title === 'string' ? o.title : '' } : {}),
    ...(o.label !== undefined ? { label: typeof o.label === 'string' ? o.label : '' } : {}),
    ...(o.ref ? { ref: { ...o.ref } } : {}),
  };
}

function cloneObjects(list: readonly CanvasObject[]): CanvasObject[] {
  return list.map(cloneObject);
}

function cloneOp(op: CanvasBatchOp): CanvasBatchOp {
  if (op.op === 'create') return { op: 'create', object: cloneObject(op.object) };
  if (op.op === 'update') return { op: 'update', id: op.id, patch: { ...op.patch } };
  return { op: 'delete', id: op.id };
}

function applyOpsToMap(
  map: Map<string, CanvasObject>,
  ops: readonly CanvasBatchOp[],
  now: number
): CanvasBatchOp[] {
  const inverse: CanvasBatchOp[] = [];
  for (const op of ops) {
    if (op.op === 'create') {
      const prev = map.get(op.object.id);
      if (prev) {
        inverse.push({ op: 'create', object: cloneObject(prev) });
      } else {
        inverse.push({ op: 'delete', id: op.object.id });
      }
      map.set(op.object.id, { ...cloneObject(op.object), updatedAt: now });
    } else if (op.op === 'update') {
      const cur = map.get(op.id);
      if (cur) {
        const prevPatch: Record<string, unknown> = {};
        for (const key of Object.keys(op.patch) as (keyof CanvasPatch)[]) {
          prevPatch[key] = cur[key];
        }
        inverse.push({ op: 'update', id: op.id, patch: prevPatch });
        map.set(op.id, { ...cur, ...op.patch, updatedAt: now });
      }
    } else {
      const removed = map.get(op.id);
      if (removed) {
        inverse.push({ op: 'create', object: cloneObject(removed) });
        map.delete(op.id);
      }
      for (const [cid, candidate] of [...map.entries()]) {
        if (candidate.kind === 'connector' && (candidate.fromId === op.id || candidate.toId === op.id)) {
          inverse.push({ op: 'create', object: cloneObject(candidate) });
          map.delete(cid);
        }
      }
    }
  }
  inverse.reverse();
  return inverse;
}

function makeId(prefix: string): string {
  const rand =
    typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().slice(0, 12)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return `${prefix}-${rand}`;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof globalThis.indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise(resolve => {
    try {
      const req = globalThis.indexedDB.open(CANVAS_LOCAL_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'roomId' });
        }
      };
      req.onsuccess = () => { resolve(req.result); };
      req.onerror = () => { resolve(null); };
    } catch {
      resolve(null);
    }
  });
}

function readRoomFromDb(db: IDBDatabase, roomId: string): Promise<PersistedRoomCanvases | null> {
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(roomId);
      req.onsuccess = () => { resolve((req.result as PersistedRoomCanvases | undefined) ?? null); };
      req.onerror = () => { resolve(null); };
    } catch {
      resolve(null);
    }
  });
}

/**
 * Performs an atomic read-modify-write inside a single IndexedDB `readwrite` transaction so
 * concurrent tabs on the same room merge edits against the latest stored state instead of clobbering (S4).
 */
function mutateRoomInDb<T>(
  db: IDBDatabase,
  roomId: string,
  mutator: (room: PersistedRoomCanvases) => { readonly value: T; readonly dirty: boolean }
): Promise<{ readonly room: PersistedRoomCanvases; readonly value: T }> {
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const getReq = store.get(roomId);
      let result: { readonly room: PersistedRoomCanvases; readonly value: T } | undefined;

      getReq.onsuccess = () => {
        const current = (getReq.result as PersistedRoomCanvases | undefined) ?? { roomId, canvases: {} };
        try {
          const out = mutator(current);
          result = { room: current, value: out.value };
          if (out.dirty) {
            store.put(current);
          }
        } catch (err) {
          tx.abort();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };
      getReq.onerror = () => { reject(getReq.error ?? new Error('IDB_READ_FAILED')); };
      tx.oncomplete = () => {
        if (result) resolve(result);
        else reject(new Error('IDB_EMPTY_RESULT'));
      };
      tx.onerror = () => { reject(tx.error ?? new Error('IDB_TX_FAILED')); };
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/**
 * Local-persisted default CanvasSceneAdapter (IndexedDB with automatic in-memory fallback).
 * Uses single-transaction read-modify-write so multiple tabs never overwrite each other's edits,
 * while DataPlane.canvasAdapter provides a 1-line plug-in seam for canvas-substrate's P2P VFS engine.
 */
export class LocalCanvasAdapter implements CanvasSceneAdapter {
  private readonly rooms = new Map<string, PersistedRoomCanvases>();
  private readonly history = new Map<string, HistoryEntry>();
  private readonly listeners = new Map<string, Set<(snap: CanvasSnapshot) => void>>();
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private readonly useIndexedDb: boolean;

  constructor(options?: { readonly memoryOnly?: boolean }) {
    this.useIndexedDb = !options?.memoryOnly;
  }

  async listCanvases(roomId: string): Promise<readonly CanvasSummary[]> {
    const room = await this.loadLatestRoom(roomId);
    return Object.values(room.canvases)
      .filter((c): c is PersistedCanvas => c !== undefined)
      .map(c => c.summary)
      .filter(s => !s.archived)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async createCanvas(roomId: string, title: string): Promise<CanvasSummary> {
    return this.mutateRoom(roomId, room => {
      const activeCount = Object.values(room.canvases).filter(c => c !== undefined && !c.summary.archived).length;
      if (activeCount >= MAX_CANVASES_PER_ROOM) {
        throw new Error('CANVAS_LIMIT_REACHED');
      }
      const now = Date.now();
      const id = makeId('cv');
      const summary: CanvasSummary = {
        id,
        title: title.trim() || id,
        objectCount: 0,
        createdAt: now,
        updatedAt: now,
      };
      room.canvases[id] = { summary, objects: [], rev: 1 };
      return { value: summary, dirty: true };
    });
  }

  async renameCanvas(roomId: string, canvasId: string, title: string): Promise<CanvasSummary> {
    const out = await this.mutateRoom(roomId, room => {
      const entry = room.canvases[canvasId];
      if (!entry) throw new Error('CANVAS_NOT_FOUND');
      const trimmed = title.trim();
      if (!trimmed) return { value: { summary: entry.summary, snap: null as CanvasSnapshot | null }, dirty: false };
      entry.summary = { ...entry.summary, title: trimmed, updatedAt: Date.now() };
      entry.rev++;
      return { value: { summary: entry.summary, snap: this.toSnapshot(entry) }, dirty: true };
    });
    if (out.snap) this.notify(roomId, canvasId, out.snap);
    return out.summary;
  }

  async archiveCanvas(roomId: string, canvasId: string): Promise<void> {
    await this.mutateRoom(roomId, room => {
      const entry = room.canvases[canvasId];
      if (!entry) return { value: undefined, dirty: false };
      entry.summary = { ...entry.summary, archived: true, updatedAt: Date.now() };
      entry.rev++;
      return { value: undefined, dirty: true };
    });
  }

  async loadCanvas(roomId: string, canvasId: string): Promise<CanvasSnapshot> {
    const room = await this.loadLatestRoom(roomId);
    const entry = room.canvases[canvasId];
    if (!entry) throw new Error('CANVAS_NOT_FOUND');
    return this.toSnapshot(entry);
  }

  async applyBatch(
    roomId: string,
    canvasId: string,
    ops: readonly CanvasBatchOp[]
  ): Promise<CanvasSnapshot> {
    if (ops.length === 0) return this.loadCanvas(roomId, canvasId);

    const snap = await this.mutateRoom(roomId, room => {
      const entry = room.canvases[canvasId];
      if (!entry) throw new Error('CANVAS_NOT_FOUND');

      const map = new Map<string, CanvasObject>(entry.objects.map(o => [o.id, o]));
      const now = Date.now();
      const forward = ops.map(cloneOp);
      const inverse = applyOpsToMap(map, forward, now);

      const hist = this.historyFor(roomId, canvasId);
      if (inverse.length > 0) {
        hist.undoStack.push({ forward, inverse });
        if (hist.undoStack.length > MAX_HISTORY) hist.undoStack.shift();
        hist.redoStack.length = 0;
      }

      entry.objects = [...map.values()];
      entry.rev++;
      entry.summary = {
        ...entry.summary,
        objectCount: entry.objects.length,
        updatedAt: now,
      };
      return { value: this.toSnapshot(entry), dirty: true };
    });

    this.notify(roomId, canvasId, snap);
    return snap;
  }

  async undo(roomId: string, canvasId: string): Promise<CanvasSnapshot | null> {
    const snap = await this.mutateRoom(roomId, room => {
      const entry = room.canvases[canvasId];
      if (!entry) return { value: null as CanvasSnapshot | null, dirty: false };
      const hist = this.historyFor(roomId, canvasId);
      const batch = hist.undoStack.pop();
      if (!batch) return { value: null as CanvasSnapshot | null, dirty: false };

      const map = new Map<string, CanvasObject>(entry.objects.map(o => [o.id, o]));
      const now = Date.now();
      const redoForward = applyOpsToMap(map, batch.inverse, now);
      hist.redoStack.push({ forward: redoForward.length > 0 ? redoForward : batch.forward, inverse: batch.inverse });
      if (hist.redoStack.length > MAX_HISTORY) hist.redoStack.shift();

      entry.objects = [...map.values()];
      entry.rev++;
      entry.summary = {
        ...entry.summary,
        objectCount: entry.objects.length,
        updatedAt: now,
      };
      return { value: this.toSnapshot(entry), dirty: true };
    });
    if (snap) this.notify(roomId, canvasId, snap);
    return snap;
  }

  async redo(roomId: string, canvasId: string): Promise<CanvasSnapshot | null> {
    const snap = await this.mutateRoom(roomId, room => {
      const entry = room.canvases[canvasId];
      if (!entry) return { value: null as CanvasSnapshot | null, dirty: false };
      const hist = this.historyFor(roomId, canvasId);
      const batch = hist.redoStack.pop();
      if (!batch) return { value: null as CanvasSnapshot | null, dirty: false };

      const map = new Map<string, CanvasObject>(entry.objects.map(o => [o.id, o]));
      const now = Date.now();
      const nextInverse = applyOpsToMap(map, batch.forward, now);
      hist.undoStack.push({ forward: batch.forward, inverse: nextInverse.length > 0 ? nextInverse : batch.inverse });
      if (hist.undoStack.length > MAX_HISTORY) hist.undoStack.shift();

      entry.objects = [...map.values()];
      entry.rev++;
      entry.summary = {
        ...entry.summary,
        objectCount: entry.objects.length,
        updatedAt: now,
      };
      return { value: this.toSnapshot(entry), dirty: true };
    });
    if (snap) this.notify(roomId, canvasId, snap);
    return snap;
  }

  canUndo(roomId: string, canvasId: string): boolean {
    return (this.history.get(`${roomId}:${canvasId}`)?.undoStack.length ?? 0) > 0;
  }

  canRedo(roomId: string, canvasId: string): boolean {
    return (this.history.get(`${roomId}:${canvasId}`)?.redoStack.length ?? 0) > 0;
  }

  subscribe(roomId: string, canvasId: string, listener: (snapshot: CanvasSnapshot) => void): () => void {
    const key = `${roomId}:${canvasId}`;
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(key);
    };
  }

  private historyFor(roomId: string, canvasId: string): HistoryEntry {
    const key = `${roomId}:${canvasId}`;
    let hist = this.history.get(key);
    if (!hist) {
      hist = { undoStack: [], redoStack: [] };
      this.history.set(key, hist);
    }
    return hist;
  }

  private toSnapshot(entry: PersistedCanvas): CanvasSnapshot {
    return {
      summary: { ...entry.summary },
      objects: cloneObjects(entry.objects),
      rev: entry.rev,
    };
  }

  private notify(roomId: string, canvasId: string, snap: CanvasSnapshot): void {
    const set = this.listeners.get(`${roomId}:${canvasId}`);
    if (!set) return;
    for (const fn of [...set]) {
      fn(snap);
    }
  }

  private async loadLatestRoom(roomId: string): Promise<PersistedRoomCanvases> {
    if (this.useIndexedDb) {
      const db = await this.getDb();
      if (db) {
        const stored = await readRoomFromDb(db, roomId);
        if (stored) {
          this.rooms.set(roomId, stored);
          return stored;
        }
      }
    }
    let existing = this.rooms.get(roomId);
    if (!existing) {
      existing = { roomId, canvases: {} };
      this.rooms.set(roomId, existing);
    }
    return existing;
  }

  private async mutateRoom<T>(
    roomId: string,
    mutator: (room: PersistedRoomCanvases) => { readonly value: T; readonly dirty: boolean }
  ): Promise<T> {
    if (this.useIndexedDb) {
      const db = await this.getDb();
      if (db) {
        const res = await mutateRoomInDb(db, roomId, mutator);
        this.rooms.set(roomId, res.room);
        return res.value;
      }
    }
    let room = this.rooms.get(roomId);
    if (!room) {
      room = { roomId, canvases: {} };
      this.rooms.set(roomId, room);
    }
    return mutator(room).value;
  }

  private getDb(): Promise<IDBDatabase | null> {
    this.dbPromise ??= openDb();
    return this.dbPromise;
  }
}
