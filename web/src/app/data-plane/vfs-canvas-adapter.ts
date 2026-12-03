import type { RoomSessionCanvas } from '@domain/browser/canvas-browser';
import type {
  CanvasAdapterStatus,
  CanvasBatchOp,
  CanvasLiveCursor,
  CanvasSceneAdapter,
  CanvasSnapshot,
  CanvasSummary,
} from './canvas-contract';

/**
 * Lazy `CanvasSceneAdapter` delegating to the room session's lazy P2P `RoomSessionCanvas` loader.
 * Dynamically imported ONLY when Canvas is opened so eager `main` stays unaffected.
 */
export function createVfsCanvasAdapter(
  getCanvasLoader: (roomId: string) => (() => Promise<RoomSessionCanvas>) | undefined
): CanvasSceneAdapter {
  const resolved = new Map<string, { readonly loader: () => Promise<RoomSessionCanvas>; readonly session: RoomSessionCanvas }>();

  const peek = (roomId: string): RoomSessionCanvas | undefined => {
    const loader = getCanvasLoader(roomId);
    if (!loader) {
      resolved.delete(roomId);
      return undefined;
    }
    const cached = resolved.get(roomId);
    if (cached && cached.loader === loader) return cached.session;
    if (cached) resolved.delete(roomId);
    return undefined;
  };

  const load = async (roomId: string): Promise<RoomSessionCanvas | undefined> => {
    const loader = getCanvasLoader(roomId);
    if (!loader) {
      resolved.delete(roomId);
      return undefined;
    }
    const cached = resolved.get(roomId);
    if (cached && cached.loader === loader) return cached.session;
    const session = await loader();
    if (getCanvasLoader(roomId) === loader) {
      resolved.set(roomId, { loader, session });
    }
    return session;
  };

  const requireCanvas = async (roomId: string): Promise<RoomSessionCanvas> => {
    const canvas = await load(roomId);
    if (!canvas) throw new Error(`Canvas session is not open for room ${roomId}.`);
    return canvas;
  };

  return {
    getState(roomId: string): CanvasAdapterStatus {
      return peek(roomId)?.getState() ?? 'loading';
    },
    subscribeState(roomId: string, listener: (status: CanvasAdapterStatus) => void): () => void {
      const existing = peek(roomId);
      if (existing) return existing.subscribeState(listener);
      let cancelled = false;
      let unsub: (() => void) | undefined;
      void load(roomId).then(c => {
        if (!cancelled && c) unsub = c.subscribeState(listener);
      }).catch(() => undefined);
      return () => { cancelled = true; unsub?.(); };
    },
    getUnsupportedCount(roomId: string): number {
      return peek(roomId)?.getUnsupportedCount?.() ?? 0;
    },
    subscribeUnsupportedCount(roomId: string, listener: (count: number) => void): () => void {
      const existing = peek(roomId);
      if (existing?.subscribeUnsupportedCount) return existing.subscribeUnsupportedCount(listener);
      let cancelled = false;
      let unsub: (() => void) | undefined;
      void load(roomId).then(c => {
        if (!cancelled && c?.subscribeUnsupportedCount) unsub = c.subscribeUnsupportedCount(listener);
      }).catch(() => undefined);
      return () => { cancelled = true; unsub?.(); };
    },
    subscribeCanvases(roomId: string, listener: (canvases: readonly CanvasSummary[]) => void): () => void {
      const existing = peek(roomId);
      if (existing) return existing.subscribeCanvases(listener);
      let cancelled = false;
      let unsub: (() => void) | undefined;
      void load(roomId).then(c => {
        if (!cancelled && c) unsub = c.subscribeCanvases(listener);
      }).catch(() => undefined);
      return () => { cancelled = true; unsub?.(); };
    },
    async listCanvases(roomId: string): Promise<readonly CanvasSummary[]> {
      const canvas = await load(roomId);
      return canvas ? canvas.listCanvases() : [];
    },
    async createCanvas(roomId: string, title: string): Promise<CanvasSummary> {
      return (await requireCanvas(roomId)).createCanvas(title);
    },
    async renameCanvas(roomId: string, canvasId: string, title: string): Promise<CanvasSummary> {
      return (await requireCanvas(roomId)).renameCanvas(canvasId, title);
    },
    async archiveCanvas(roomId: string, canvasId: string): Promise<void> {
      return (await requireCanvas(roomId)).archiveCanvas(canvasId);
    },
    async loadCanvas(roomId: string, canvasId: string): Promise<CanvasSnapshot> {
      return (await requireCanvas(roomId)).loadCanvas(canvasId);
    },
    async applyBatch(roomId: string, canvasId: string, ops: readonly CanvasBatchOp[]): Promise<CanvasSnapshot> {
      return (await requireCanvas(roomId)).applyBatch(canvasId, ops);
    },
    async undo(roomId: string, canvasId: string): Promise<CanvasSnapshot | null> {
      return (await requireCanvas(roomId)).undo(canvasId);
    },
    async redo(roomId: string, canvasId: string): Promise<CanvasSnapshot | null> {
      return (await requireCanvas(roomId)).redo(canvasId);
    },
    canUndo(roomId: string, canvasId: string): boolean {
      return peek(roomId)?.canUndo(canvasId) ?? false;
    },
    canRedo(roomId: string, canvasId: string): boolean {
      return peek(roomId)?.canRedo(canvasId) ?? false;
    },
    subscribe(roomId: string, canvasId: string, listener: (snapshot: CanvasSnapshot) => void): () => void {
      const existing = peek(roomId);
      if (existing) return existing.subscribe(canvasId, listener);
      let cancelled = false;
      let unsub: (() => void) | undefined;
      void load(roomId).then(c => {
        if (!cancelled && c) unsub = c.subscribe(canvasId, listener);
      }).catch(() => undefined);
      return () => { cancelled = true; unsub?.(); };
    },
    sendLiveCursor(roomId: string, canvasId: string, cursor: Omit<CanvasLiveCursor, 'ts'>): void {
      peek(roomId)?.sendLiveCursor?.(canvasId, { x: cursor.x, y: cursor.y });
    },
  };
}
