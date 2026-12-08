/** Pure hand-intent union (structurally identical to protocol.model.ts HandIntent, zero transitive domain imports). */
export type CanvasHandIntent = 'idle' | 'pointing' | 'drawing' | 'editing' | 'reading';

/** Pure world-space rectangle (structurally identical to protocol.model.ts WorldRect). */
export interface CanvasWorldRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** Eight room-token colour presets aliased in tokens.css (03 §6.2). */
export type CanvasColorPreset =
  | 'neutral'
  | 'slate'
  | 'blue'
  | 'green'
  | 'amber'
  | 'red'
  | 'violet'
  | 'teal';

export const CANVAS_COLOR_PRESETS: readonly CanvasColorPreset[] = [
  'neutral',
  'slate',
  'blue',
  'green',
  'amber',
  'red',
  'violet',
  'teal',
] as const;

export type CanvasTextSize = 's' | 'm' | 'l';

export type CanvasObjectKind = 'note' | 'text' | 'shape' | 'frame' | 'connector' | 'card';

export type CanvasShapeKind = 'rect' | 'ellipse' | 'diamond';

export type CanvasConnectorRoute = 'straight' | 'elbow';

export type CanvasArrowhead = 'none' | 'arrow';

export type CanvasCardRefKind = 'task' | 'decision' | 'document' | 'message';

export interface CanvasCardRef {
  readonly kind: CanvasCardRefKind;
  readonly id: string;
}

export interface CanvasCardResolved {
  readonly kind: CanvasCardRefKind;
  readonly id: string;
  readonly title: string;
  readonly statusCode?: string;
  readonly assignee?: string;
  readonly availability: 'ok' | 'not-held' | 'deleted';
}

export interface CanvasObject {
  readonly id: string;
  readonly kind: CanvasObjectKind;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly z: number;
  readonly parentId?: string | null;
  readonly locked?: boolean;
  readonly color: CanvasColorPreset;
  readonly textSize: CanvasTextSize;
  readonly text: string;
  readonly title?: string;
  readonly shape?: CanvasShapeKind;
  readonly ref?: CanvasCardRef;
  readonly fromId?: string;
  readonly toId?: string;
  readonly route?: CanvasConnectorRoute;
  readonly startHead?: CanvasArrowhead;
  readonly endHead?: CanvasArrowhead;
  readonly label?: string;
  readonly createdBy?: string;
  readonly updatedBy?: string;
  readonly updatedAt: number;
}

export interface CanvasSummary {
  readonly id: string;
  readonly title: string;
  readonly objectCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archived?: boolean;
}

export interface CanvasSnapshot {
  readonly summary: CanvasSummary;
  readonly objects: readonly CanvasObject[];
  readonly rev: number;
}

export type CanvasPatch = Partial<
  Pick<
    CanvasObject,
    | 'x'
    | 'y'
    | 'w'
    | 'h'
    | 'z'
    | 'parentId'
    | 'locked'
    | 'color'
    | 'textSize'
    | 'text'
    | 'title'
    | 'shape'
    | 'route'
    | 'startHead'
    | 'endHead'
    | 'label'
    | 'fromId'
    | 'toId'
  >
>;

export type CanvasBatchOp =
  | { readonly op: 'create'; readonly object: CanvasObject }
  | { readonly op: 'update'; readonly id: string; readonly patch: CanvasPatch }
  | { readonly op: 'delete'; readonly id: string };

/** Ephemeral live cursor frame carried strictly over DataPlane.livePort() — never in DataEvent or Angular stores. */
export interface CanvasLiveCursor {
  readonly sessionId: string;
  readonly memberId: string;
  readonly name: string;
  readonly colorIndex: number;
  readonly x: number;
  readonly y: number;
  readonly selection?: readonly string[];
  readonly editingId?: string;
  readonly ts: number;
}

/** Labelled agent hand frame carried over livePort(): "agent · for <operator>". */
export interface CanvasAgentHand {
  readonly agentId: string;
  readonly name: string;
  readonly operatorName: string;
  readonly intent: CanvasHandIntent;
  readonly x: number;
  readonly y: number;
  readonly target?: CanvasWorldRect;
  readonly gesture?: string;
  readonly ts: number;
}

export type CanvasLivePortMessage =
  | { readonly kind: 'cursors'; readonly cursors: readonly CanvasLiveCursor[] }
  | { readonly kind: 'hands'; readonly hands: readonly CanvasAgentHand[] }
  | { readonly kind: 'clear-peer'; readonly sessionId: string };

export type CanvasAdapterStatus = 'loading' | 'waiting-epoch' | 'waiting-roster' | 'host-needs-update' | 'ready' | 'unavailable';

/**
 * Pure reactive persistence & sync contract for the Canvas UI.
 * Backed by LocalCanvasAdapter by default, and snaps cleanly onto canvas-substrate's
 * P2P Room VFS ops + WebRTC live lane via DataPlane.canvasAdapter.
 */
export interface CanvasSceneAdapter {
  getState?(roomId: string): CanvasAdapterStatus;
  subscribeState?(roomId: string, listener: (status: CanvasAdapterStatus) => void): () => void;
  getUnsupportedCount?(roomId: string): number;
  subscribeUnsupportedCount?(roomId: string, listener: (count: number) => void): () => void;
  subscribeCanvases?(roomId: string, listener: (canvases: readonly CanvasSummary[]) => void): () => void;
  listCanvases(roomId: string): Promise<readonly CanvasSummary[]>;
  createCanvas(roomId: string, title: string): Promise<CanvasSummary>;
  renameCanvas(roomId: string, canvasId: string, title: string): Promise<CanvasSummary>;
  archiveCanvas(roomId: string, canvasId: string): Promise<void>;
  loadCanvas(roomId: string, canvasId: string): Promise<CanvasSnapshot>;
  applyBatch(
    roomId: string,
    canvasId: string,
    ops: readonly CanvasBatchOp[],
    gestureId?: string
  ): Promise<CanvasSnapshot>;
  undo(roomId: string, canvasId: string): Promise<CanvasSnapshot | null>;
  redo(roomId: string, canvasId: string): Promise<CanvasSnapshot | null>;
  canUndo(roomId: string, canvasId: string): boolean;
  canRedo(roomId: string, canvasId: string): boolean;
  subscribe(roomId: string, canvasId: string, listener: (snapshot: CanvasSnapshot) => void): () => void;
  sendLiveCursor?(roomId: string, canvasId: string, cursor: Omit<CanvasLiveCursor, 'ts'>): void;
}
