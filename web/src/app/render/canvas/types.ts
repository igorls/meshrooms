import type {
  CanvasAgentHand,
  CanvasCardRefKind,
  CanvasCardResolved,
  CanvasColorPreset,
  CanvasHandIntent,
  CanvasLiveCursor,
  CanvasObject,
  CanvasWorldRect,
} from '../../data-plane/canvas-contract';

export interface Camera {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export interface ViewportSize {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly coarse?: boolean;
}

export interface PresetPalette {
  readonly fill: string;
  readonly stroke: string;
}

export interface RendererTheme {
  readonly surface: string;
  readonly surfaceSoft: string;
  readonly gridDot: string;
  readonly text: string;
  readonly textMuted: string;
  readonly textOnAccent: string;
  readonly border: string;
  readonly accent: string;
  readonly focus: string;
  readonly selectionFill: string;
  readonly agent: string;
  readonly agentSoft: string;
  readonly agentLine: string;
  readonly cardTask: string;
  readonly cardDecision: string;
  readonly cardDocument: string;
  readonly cardMessage: string;
  readonly fontFamily: string;
  readonly presets: Readonly<Record<CanvasColorPreset, PresetPalette>>;
  readonly personColors: readonly string[];
  readonly forcedColors: boolean;
  readonly reducedMotion: boolean;
}

export interface RendererStrings {
  readonly defaultFrameTitle: string;
  readonly emptyNotePlaceholder: string;
  readonly cardKinds: Readonly<Record<CanvasCardRefKind, string>>;
  readonly cardNotHeld: string;
  readonly cardDeleted: string;
  readonly cardStatuses: Readonly<Record<string, string>>;
  readonly agentForOperator: string;
  readonly handIntents: Readonly<Record<CanvasHandIntent, string>>;
}

export type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export interface DraftConnector {
  readonly fromId: string;
  readonly toX: number;
  readonly toY: number;
  readonly targetId?: string | null;
}

export interface SnapGuide {
  readonly axis: 'x' | 'y';
  readonly value: number;
  readonly from: number;
  readonly to: number;
}

export interface OverlayState {
  readonly selectedIds: ReadonlySet<string>;
  readonly hoverId: string | null;
  readonly activeFocusId: string | null;
  readonly marqueeRect: CanvasWorldRect | null;
  readonly draftConnector: DraftConnector | null;
  readonly snapGuides: readonly SnapGuide[];
  readonly draggingIds: ReadonlySet<string>;
  readonly dragDx: number;
  readonly dragDy: number;
  readonly remoteCursors?: readonly CanvasLiveCursor[];
  readonly agentHands?: readonly CanvasAgentHand[];
}

export type HitResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'handle'; readonly objectId: string; readonly handle: ResizeHandle }
  | { readonly kind: 'object'; readonly objectId: string }
  | { readonly kind: 'connector'; readonly objectId: string };

export interface RenderStats {
  readonly sceneDraws: number;
  readonly overlayDraws: number;
  readonly lastSceneMs: number;
  readonly lastOverlayMs: number;
  readonly visibleCount: number;
  readonly culledCount: number;
}

export interface FlushResult {
  readonly sceneDrawn: boolean;
  readonly overlayDrawn: boolean;
  readonly animating: boolean;
}

/** Structural Canvas2D drawing context shared cleanly across DOM CanvasRenderingContext2D and WebWorker OffscreenCanvasRenderingContext2D. */
export interface Canvas2DContext {
  fillStyle: string | CanvasGradient | CanvasPattern;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  lineJoin: CanvasLineJoin;
  lineCap: CanvasLineCap;
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
  globalAlpha: number;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void;
  ellipse(x: number, y: number, rx: number, ry: number, rot: number, start: number, end: number): void;
  fill(): void;
  stroke(): void;
  save(): void;
  restore(): void;
  scale(x: number, y: number): void;
  translate(x: number, y: number): void;
  setLineDash(segments: number[]): void;
  fillText(text: string, x: number, y: number, maxWidth?: number): void;
  measureText(text: string): { readonly width: number };
}

/** Minimal Canvas2D surface shared by HTMLCanvasElement and OffscreenCanvas (DOM & WebWorker compatible). */
export interface CanvasSurface {
  width: number;
  height: number;
  getContext(contextId: '2d'): Canvas2DContext | null;
}

export interface SceneRenderer {
  resize(viewport: ViewportSize): void;
  setTheme(theme: RendererTheme): void;
  setStrings(strings: RendererStrings): void;
  setCamera(camera: Camera): void;
  setScene(objects: readonly CanvasObject[], cards: ReadonlyMap<string, CanvasCardResolved>): void;
  setOverlay(overlay: OverlayState): void;
  setEditingId(id: string | null): void;
  attachLivePort(port: MessagePort): void;
  detachLivePort(): void;
  ingestLiveMessage(msg: unknown, nowMs?: number): boolean;
  hitTest(screenX: number, screenY: number, coarse?: boolean): HitResult;
  queryMarquee(rect: CanvasWorldRect): readonly string[];
  contentBounds(): CanvasWorldRect | null;
  nextExpiryAt(): number | null;
  expireStale(nowMs?: number): boolean;
  flush(nowMs?: number): FlushResult;
  hasPendingWork(nowMs?: number): boolean;
  stats(): RenderStats;
  dispose(): void;
}
