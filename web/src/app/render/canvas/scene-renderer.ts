import { formatParams } from '../../../i18n/messages';
import type {
  CanvasAgentHand,
  CanvasCardResolved,
  CanvasColorPreset,
  CanvasLiveCursor,
  CanvasLivePortMessage,
  CanvasObject,
  CanvasTextSize,
  CanvasWorldRect,
} from '../../data-plane/canvas-contract';
import { screenToWorld, viewportWorldBounds, worldToScreen } from './camera';
import {
  computeConnectorPoints,
  hitTestObjectExact,
  hitTestResizeHandles,
  resizeHandlePositions,
  type Point2D,
} from './geometry';
import { MAX_WORLD_COORD, UniformSpatialGrid } from './spatial-grid';
import type {
  Camera,
  Canvas2DContext,
  CanvasSurface,
  FlushResult,
  HitResult,
  OverlayState,
  PresetPalette,
  RenderStats,
  RendererStrings,
  RendererTheme,
  SceneRenderer,
  ViewportSize,
} from './types';

const INTERP_MS = 100;
const GRID_STEP = 24;
const MAX_REMOTE_CURSORS = 16;
const MAX_AGENT_HANDS = 16;
const CURSOR_TTL_MS = 30_000;
const HAND_TTL_MS = 10_000;
const MAX_TEXT_CHARS = 2_000;
const MAX_LAYOUT_WIDTH = 2_048;
const MAX_WRAP_CACHE_ENTRIES = 512;
const MAX_LIVE_LABEL_CHARS = 64;

function safeStr(val: unknown): string {
  return typeof val === 'string' ? val : '';
}

function capLabel(val: unknown, max = MAX_LIVE_LABEL_CHARS): string {
  const s = safeStr(val);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

const TEXT_SIZE_PX: Readonly<Record<CanvasTextSize, number>> = {
  s: 13,
  m: 15,
  l: 22,
};

interface InterpCursor {
  readonly data: CanvasLiveCursor;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  startMs: number;
  endMs: number;
  lastSeenMs: number;
}

interface InterpHand {
  readonly data: CanvasAgentHand;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  startMs: number;
  endMs: number;
  lastSeenMs: number;
}

const EMPTY_OVERLAY: OverlayState = {
  selectedIds: new Set<string>(),
  hoverId: null,
  activeFocusId: null,
  marqueeRect: null,
  draftConnector: null,
  snapGuides: [],
  draggingIds: new Set<string>(),
  dragDx: 0,
  dragDy: 0,
};

function traceRoundedRect(ctx: Canvas2DContext, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

/**
 * Linear-time O(n) word wrapper with hard character & width caps.
 * Measures each word once and accumulates line width instead of re-measuring full candidate lines.
 */
function wrapLinesLinear(ctx: Canvas2DContext, rawText: string, maxWidth: number, maxLines: number): string[] {
  if (!rawText || maxLines <= 0) return [];
  const text = rawText.length > MAX_TEXT_CHARS ? `${rawText.slice(0, MAX_TEXT_CHARS)}…` : rawText;
  const clampedW = Math.max(24, Math.min(maxWidth, MAX_LAYOUT_WIDTH));
  const spaceW = ctx.measureText(' ').width;
  const paragraphs = text.split('\n');
  const lines: string[] = [];

  for (const para of paragraphs) {
    if (lines.length >= maxLines) break;
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push('');
      continue;
    }
    let current = words[0];
    let currentW = ctx.measureText(current).width;
    for (let i = 1; i < words.length; i++) {
      const next = words[i];
      const nextW = ctx.measureText(next).width;
      if (currentW + spaceW + nextW <= clampedW) {
        current = `${current} ${next}`;
        currentW += spaceW + nextW;
      } else {
        lines.push(current);
        if (lines.length >= maxLines) break;
        current = next;
        currentW = nextW;
      }
    }
    if (lines.length < maxLines) lines.push(current);
  }
  return lines.slice(0, maxLines);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function isLivePortMessage(msg: unknown): msg is CanvasLivePortMessage {
  if (!msg || typeof msg !== 'object' || !('kind' in msg)) return false;
  const kind = (msg as { kind?: unknown }).kind;
  return kind === 'cursors' || kind === 'hands' || kind === 'clear-peer';
}

function hasFiniteRect(obj: CanvasObject): boolean {
  return (
    Number.isFinite(obj.x) &&
    Number.isFinite(obj.y) &&
    Number.isFinite(obj.w) &&
    Number.isFinite(obj.h) &&
    Math.abs(obj.x) <= MAX_WORLD_COORD &&
    Math.abs(obj.y) <= MAX_WORLD_COORD
  );
}

/**
 * Two-layer, on-demand Canvas2D SceneRenderer (03 §2.4).
 *
 * Layer 1 (scene): redraws ONLY when camera, scene objects, theme, strings, or editingId changes.
 * Layer 2 (overlay): redraws for selection handles, marquee, snap guides, drag previews,
 *                    remote cursors, and labelled agent hands — NEVER redrawing layer 1.
 */
export class Canvas2DSceneRenderer implements SceneRenderer {
  private readonly sceneCanvas: CanvasSurface;
  private readonly overlayCanvas: CanvasSurface;
  private readonly sceneCtx: Canvas2DContext | null;
  private readonly overlayCtx: Canvas2DContext | null;
  private readonly grid = new UniformSpatialGrid();
  private readonly wrapCache = new Map<string, readonly string[]>();

  private viewport: ViewportSize = { width: 800, height: 600, dpr: 1, coarse: false };
  private camera: Camera = { x: 0, y: 0, zoom: 1 };
  private theme: RendererTheme;
  private strings: RendererStrings;
  private objects: readonly CanvasObject[] = [];
  private orderedObjects: readonly CanvasObject[] = [];
  private byId = new Map<string, CanvasObject>();
  private cards: ReadonlyMap<string, CanvasCardResolved> = new Map();
  private overlay: OverlayState = EMPTY_OVERLAY;
  private editingId: string | null = null;

  private readonly cursors = new Map<string, InterpCursor>();
  private readonly hands = new Map<string, InterpHand>();
  private livePort: MessagePort | null = null;
  private readonly onLivePortChange?: () => void;

  private sceneDirty = true;
  private overlayDirty = true;

  private sceneDraws = 0;
  private overlayDraws = 0;
  private lastSceneMs = 0;
  private lastOverlayMs = 0;
  private visibleCount = 0;
  private culledCount = 0;

  constructor(
    sceneCanvas: CanvasSurface,
    overlayCanvas: CanvasSurface,
    theme: RendererTheme,
    strings: RendererStrings,
    onLivePortChange?: () => void
  ) {
    this.sceneCanvas = sceneCanvas;
    this.overlayCanvas = overlayCanvas;
    this.sceneCtx = sceneCanvas.getContext('2d');
    this.overlayCtx = overlayCanvas.getContext('2d');
    this.theme = theme;
    this.strings = strings;
    this.onLivePortChange = onLivePortChange;
  }

  resize(viewport: ViewportSize): void {
    const cappedDpr = Math.max(1, Math.min(viewport.dpr || 1, viewport.coarse ? 2 : 3));
    const width = Math.max(1, Math.round(viewport.width));
    const height = Math.max(1, Math.round(viewport.height));
    if (
      this.viewport.width === width &&
      this.viewport.height === height &&
      this.viewport.dpr === cappedDpr &&
      Boolean(this.viewport.coarse) === Boolean(viewport.coarse)
    ) {
      return;
    }
    this.viewport = { width, height, dpr: cappedDpr, coarse: Boolean(viewport.coarse) };
    const backingW = Math.max(1, Math.round(width * cappedDpr));
    const backingH = Math.max(1, Math.round(height * cappedDpr));
    this.sceneCanvas.width = backingW;
    this.sceneCanvas.height = backingH;
    this.overlayCanvas.width = backingW;
    this.overlayCanvas.height = backingH;
    this.sceneDirty = true;
    this.overlayDirty = true;
  }

  setTheme(theme: RendererTheme): void {
    this.theme = theme;
    this.wrapCache.clear();
    this.sceneDirty = true;
    this.overlayDirty = true;
  }

  setStrings(strings: RendererStrings): void {
    this.strings = strings;
    this.sceneDirty = true;
    this.overlayDirty = true;
  }

  setCamera(camera: Camera): void {
    if (this.camera.x === camera.x && this.camera.y === camera.y && this.camera.zoom === camera.zoom) {
      return;
    }
    this.camera = camera;
    this.sceneDirty = true;
    this.overlayDirty = true;
  }

  setScene(objects: readonly CanvasObject[], cards: ReadonlyMap<string, CanvasCardResolved>): void {
    this.objects = objects;
    this.cards = cards;
    this.byId = new Map(objects.map(o => [o.id, o]));
    this.orderedObjects = [...objects].sort((a, b) => {
      const rank = (k: CanvasObject['kind']): number => (k === 'frame' ? 0 : k === 'connector' ? 2 : 1);
      const rk = rank(a.kind) - rank(b.kind);
      return rk !== 0 ? rk : a.z - b.z;
    });
    this.grid.rebuild(objects, this.byId);
    this.sceneDirty = true;
    this.overlayDirty = true;
  }

  setOverlay(overlay: OverlayState): void {
    const prevDragging = this.overlay.draggingIds;
    const draggingChanged =
      prevDragging.size !== overlay.draggingIds.size ||
      [...overlay.draggingIds].some(id => !prevDragging.has(id));
    this.overlay = overlay;
    const now = performance.now();
    if (overlay.remoteCursors) {
      this.mergeCursors(overlay.remoteCursors, now);
    }
    if (overlay.agentHands) {
      this.mergeHands(overlay.agentHands, now);
    }
    if (draggingChanged) {
      this.sceneDirty = true;
    }
    this.overlayDirty = true;
  }

  setEditingId(id: string | null): void {
    if (this.editingId === id) return;
    this.editingId = id;
    this.sceneDirty = true;
  }

  attachLivePort(port: MessagePort): void {
    this.detachLivePort();
    this.livePort = port;
    port.onmessage = (event: MessageEvent<unknown>) => {
      if (this.ingestLiveMessage(event.data, performance.now())) {
        this.onLivePortChange?.();
      }
    };
    port.start();
  }

  detachLivePort(): void {
    if (!this.livePort) return;
    this.livePort.onmessage = null;
    this.livePort.close();
    this.livePort = null;
  }

  ingestLiveMessage(msg: unknown, nowMs = performance.now()): boolean {
    if (!isLivePortMessage(msg)) return false;
    if (msg.kind === 'cursors') {
      this.mergeCursors(msg.cursors, nowMs);
      this.overlayDirty = true;
      return true;
    }
    if (msg.kind === 'hands') {
      this.mergeHands(msg.hands, nowMs);
      this.overlayDirty = true;
      return true;
    }
    if (this.cursors.delete(msg.sessionId)) {
      this.overlayDirty = true;
      return true;
    }
    return false;
  }

  hitTest(screenX: number, screenY: number, coarse = Boolean(this.viewport.coarse)): HitResult {
    if (this.overlay.selectedIds.size === 1) {
      const [onlyId] = this.overlay.selectedIds;
      const selected = onlyId ? this.byId.get(onlyId) : undefined;
      if (selected) {
        const handle = hitTestResizeHandles(selected, this.camera, screenX, screenY, coarse);
        if (handle) return { kind: 'handle', objectId: selected.id, handle };
      }
    }

    const world = screenToWorld(this.camera, screenX, screenY);
    const tolWorld = (coarse ? 16 : 8) / this.camera.zoom;
    const candidateIds = this.grid.queryPoint(world.x, world.y, tolWorld);
    if (candidateIds.size === 0) return { kind: 'none' };

    for (let i = this.orderedObjects.length - 1; i >= 0; i--) {
      const obj = this.orderedObjects[i];
      if (!candidateIds.has(obj.id)) continue;
      if (hitTestObjectExact(obj, world.x, world.y, tolWorld, this.byId)) {
        return obj.kind === 'connector'
          ? { kind: 'connector', objectId: obj.id }
          : { kind: 'object', objectId: obj.id };
      }
    }
    return { kind: 'none' };
  }

  queryMarquee(rect: CanvasWorldRect): readonly string[] {
    const norm: CanvasWorldRect = {
      x: Math.min(rect.x, rect.x + rect.w),
      y: Math.min(rect.y, rect.y + rect.h),
      w: Math.abs(rect.w),
      h: Math.abs(rect.h),
    };
    const candidates = this.grid.queryRect(norm);
    const hits: string[] = [];
    for (const id of candidates) {
      const obj = this.byId.get(id);
      if (!obj || obj.kind === 'connector') continue;
      if (
        obj.x + obj.w >= norm.x &&
        obj.x <= norm.x + norm.w &&
        obj.y + obj.h >= norm.y &&
        obj.y <= norm.y + norm.h
      ) {
        hits.push(id);
      }
    }
    return hits;
  }

  hasPendingWork(nowMs = performance.now()): boolean {
    return this.sceneDirty || this.overlayDirty || this.isInterpolating(nowMs);
  }

  flush(nowMs = performance.now()): FlushResult {
    const animating = this.isInterpolating(nowMs);
    const drawScene = this.sceneDirty;
    const drawOverlay = this.overlayDirty || animating;

    if (!drawScene && !drawOverlay) {
      return { sceneDrawn: false, overlayDrawn: false, animating: false };
    }

    if (drawScene) {
      const t0 = performance.now();
      this.renderSceneLayer();
      this.lastSceneMs = performance.now() - t0;
      this.sceneDraws++;
      this.sceneDirty = false;
    }

    if (drawOverlay) {
      const t0 = performance.now();
      this.renderOverlayLayer(nowMs);
      this.lastOverlayMs = performance.now() - t0;
      this.overlayDraws++;
      this.overlayDirty = false;
    }

    return {
      sceneDrawn: drawScene,
      overlayDrawn: drawOverlay,
      animating: this.isInterpolating(nowMs),
    };
  }

  stats(): RenderStats {
    return {
      sceneDraws: this.sceneDraws,
      overlayDraws: this.overlayDraws,
      lastSceneMs: this.lastSceneMs,
      lastOverlayMs: this.lastOverlayMs,
      visibleCount: this.visibleCount,
      culledCount: this.culledCount,
    };
  }

  dispose(): void {
    this.detachLivePort();
    this.cursors.clear();
    this.hands.clear();
    this.wrapCache.clear();
    const isDetachedDom = (s: CanvasSurface): boolean =>
      'isConnected' in s && !(s as { readonly isConnected?: boolean }).isConnected;
    if (!isDetachedDom(this.sceneCanvas)) {
      this.sceneCanvas.width = 0;
      this.sceneCanvas.height = 0;
    }
    if (!isDetachedDom(this.overlayCanvas)) {
      this.overlayCanvas.width = 0;
      this.overlayCanvas.height = 0;
    }
  }

  contentBounds(): CanvasWorldRect | null {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let found = false;
    for (const obj of this.orderedObjects) {
      if (obj.kind === 'connector' || !hasFiniteRect(obj)) continue;
      const w = Math.max(1, Math.min(MAX_WORLD_COORD, obj.w));
      const h = Math.max(1, Math.min(MAX_WORLD_COORD, obj.h));
      if (obj.x < minX) minX = obj.x;
      if (obj.y < minY) minY = obj.y;
      if (obj.x + w > maxX) maxX = obj.x + w;
      if (obj.y + h > maxY) maxY = obj.y + h;
      found = true;
    }
    return found ? { x: minX, y: minY, w: maxX - minX, h: maxY - minY } : null;
  }

  /** Earliest timestamp (performance.now() ms) when a held remote cursor or agent hand hits its TTL, or null if none. */
  nextExpiryAt(): number | null {
    let earliest = Infinity;
    for (const cur of this.cursors.values()) {
      const exp = cur.lastSeenMs + CURSOR_TTL_MS;
      if (exp < earliest) earliest = exp;
    }
    for (const hand of this.hands.values()) {
      const exp = hand.lastSeenMs + HAND_TTL_MS;
      if (exp < earliest) earliest = exp;
    }
    return Number.isFinite(earliest) ? earliest : null;
  }

  /** Prunes stale remote cursors and agent hands at `nowMs`, marking the overlay dirty if any expired. */
  expireStale(nowMs = performance.now()): boolean {
    const beforeCursors = this.cursors.size;
    const beforeHands = this.hands.size;
    this.pruneStaleCursors(nowMs);
    this.pruneStaleHands(nowMs);
    const removed = this.cursors.size !== beforeCursors || this.hands.size !== beforeHands;
    if (removed) {
      this.overlayDirty = true;
    }
    return removed;
  }

  private presetOf(color: CanvasColorPreset): PresetPalette {
    const map = this.theme.presets as Partial<Record<string, PresetPalette>>;
    return map[color] ?? this.theme.presets.neutral;
  }

  private textSizePx(size: CanvasTextSize): number {
    const map = TEXT_SIZE_PX as Partial<Record<string, number>>;
    return map[size] ?? TEXT_SIZE_PX.m;
  }

  private wrapCached(ctx: Canvas2DContext, text: string, maxWidth: number, maxLines: number): readonly string[] {
    const clampedW = Math.round(Math.max(24, Math.min(maxWidth, MAX_LAYOUT_WIDTH)));
    const capped = text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}…` : text;
    const key = `${ctx.font}|${String(clampedW)}|${String(maxLines)}|${capped}`;
    const hit = this.wrapCache.get(key);
    if (hit) return hit;
    const computed = wrapLinesLinear(ctx, capped, clampedW, maxLines);
    if (this.wrapCache.size >= MAX_WRAP_CACHE_ENTRIES) {
      this.wrapCache.clear();
    }
    this.wrapCache.set(key, computed);
    return computed;
  }

  private pruneStaleCursors(nowMs: number): void {
    for (const [id, cur] of this.cursors) {
      if (nowMs - cur.lastSeenMs > CURSOR_TTL_MS) {
        this.cursors.delete(id);
      }
    }
    while (this.cursors.size > MAX_REMOTE_CURSORS) {
      const oldestKey = this.cursors.keys().next().value;
      if (oldestKey === undefined) break;
      this.cursors.delete(oldestKey);
    }
  }

  private pruneStaleHands(nowMs: number): void {
    for (const [id, hand] of this.hands) {
      if (nowMs - hand.lastSeenMs > HAND_TTL_MS) {
        this.hands.delete(id);
      }
    }
    while (this.hands.size > MAX_AGENT_HANDS) {
      const oldestKey = this.hands.keys().next().value;
      if (oldestKey === undefined) break;
      this.hands.delete(oldestKey);
    }
  }

  private mergeCursors(incoming: readonly CanvasLiveCursor[], nowMs: number): void {
    const dur = this.theme.reducedMotion ? 0 : INTERP_MS;
    const slice = incoming.length > MAX_REMOTE_CURSORS ? incoming.slice(-MAX_REMOTE_CURSORS) : incoming;
    for (const cur of slice) {
      if (!Number.isFinite(cur.x) || !Number.isFinite(cur.y)) continue;
      const existing = this.cursors.get(cur.sessionId);
      const curPos = existing ? this.evalInterp(existing, nowMs) : { x: cur.x, y: cur.y };
      // Re-insert so Map iteration order tracks recency for O(1) oldest eviction.
      if (existing) this.cursors.delete(cur.sessionId);
      this.cursors.set(cur.sessionId, {
        data: cur,
        fromX: curPos.x,
        fromY: curPos.y,
        toX: cur.x,
        toY: cur.y,
        startMs: nowMs,
        endMs: nowMs + dur,
        lastSeenMs: nowMs,
      });
    }
    this.pruneStaleCursors(nowMs);
  }

  private mergeHands(incoming: readonly CanvasAgentHand[], nowMs: number): void {
    const dur = this.theme.reducedMotion ? 0 : INTERP_MS;
    const slice = incoming.length > MAX_AGENT_HANDS ? incoming.slice(-MAX_AGENT_HANDS) : incoming;
    const seen = new Set<string>();
    for (const hand of slice) {
      if (!Number.isFinite(hand.x) || !Number.isFinite(hand.y)) continue;
      seen.add(hand.agentId);
      const existing = this.hands.get(hand.agentId);
      const curPos = existing ? this.evalInterp(existing, nowMs) : { x: hand.x, y: hand.y };
      if (existing) this.hands.delete(hand.agentId);
      this.hands.set(hand.agentId, {
        data: hand,
        fromX: curPos.x,
        fromY: curPos.y,
        toX: hand.x,
        toY: hand.y,
        startMs: nowMs,
        endMs: nowMs + dur,
        lastSeenMs: nowMs,
      });
    }
    for (const id of [...this.hands.keys()]) {
      if (!seen.has(id)) this.hands.delete(id);
    }
    this.pruneStaleHands(nowMs);
  }

  private evalInterp(
    item: { fromX: number; fromY: number; toX: number; toY: number; startMs: number; endMs: number },
    nowMs: number
  ): Point2D {
    if (item.endMs <= item.startMs || nowMs >= item.endMs) {
      return { x: item.toX, y: item.toY };
    }
    const t = Math.max(0, Math.min(1, (nowMs - item.startMs) / (item.endMs - item.startMs)));
    return { x: lerp(item.fromX, item.toX, t), y: lerp(item.fromY, item.toY, t) };
  }

  private isInterpolating(nowMs: number): boolean {
    if (this.theme.reducedMotion) return false;
    for (const c of this.cursors.values()) {
      if (nowMs < c.endMs) return true;
    }
    for (const h of this.hands.values()) {
      if (nowMs < h.endMs) return true;
    }
    return false;
  }

  private renderSceneLayer(): void {
    const ctx = this.sceneCtx;
    if (!ctx) return;

    const { width, height, dpr } = this.viewport;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = this.theme.surface;
    ctx.fillRect(0, 0, width, height);

    this.drawGridDots(ctx);

    const viewBounds = viewportWorldBounds(this.camera, this.viewport, 256);
    const visibleIds = this.grid.queryRect(viewBounds);
    let drawn = 0;

    ctx.save();
    ctx.scale(this.camera.zoom, this.camera.zoom);
    ctx.translate(-this.camera.x, -this.camera.y);

    for (const obj of this.orderedObjects) {
      if (!visibleIds.has(obj.id)) continue;
      if (this.overlay.draggingIds.has(obj.id)) continue;
      this.drawObject(ctx, obj, 0, 0);
      drawn++;
    }

    ctx.restore();
    this.visibleCount = drawn;
    this.culledCount = Math.max(0, this.orderedObjects.length - drawn);
  }

  private drawGridDots(ctx: Canvas2DContext): void {
    if (this.camera.zoom < 0.5 || this.theme.forcedColors) return;
    const step = GRID_STEP * this.camera.zoom;
    if (step < 10) return;
    const offsetX = ((-this.camera.x * this.camera.zoom) % step + step) % step;
    const offsetY = ((-this.camera.y * this.camera.zoom) % step + step) % step;
    const r = Math.min(1.5, Math.max(0.85, this.camera.zoom));

    ctx.fillStyle = this.theme.gridDot;
    for (let x = offsetX; x < this.viewport.width; x += step) {
      for (let y = offsetY; y < this.viewport.height; y += step) {
        ctx.fillRect(x - r / 2, y - r / 2, r, r);
      }
    }
  }

  private drawObject(ctx: Canvas2DContext, obj: CanvasObject, dx: number, dy: number): void {
    if (obj.kind === 'connector') {
      this.drawConnector(ctx, obj);
      return;
    }
    if (!hasFiniteRect(obj)) return;

    const screenW = obj.w * this.camera.zoom;
    const screenH = obj.h * this.camera.zoom;
    if (screenW < 1 && screenH < 1) return;

    const x = obj.x + dx;
    const y = obj.y + dy;
    const preset = this.presetOf(obj.color);
    const fill = this.theme.forcedColors ? this.theme.surface : preset.fill;
    const stroke = this.theme.forcedColors ? this.theme.text : preset.stroke;

    if (screenW < 4 && screenH < 4) {
      ctx.fillStyle = stroke;
      ctx.fillRect(x, y, obj.w, obj.h);
      return;
    }

    const showText = screenH >= 6 && this.editingId !== obj.id;

    switch (obj.kind) {
      case 'frame':
        this.drawFrame(ctx, obj, x, y, stroke, showText);
        return;
      case 'note':
        this.drawNote(ctx, obj, x, y, fill, stroke, showText);
        return;
      case 'text':
        if (showText) this.drawTextItem(ctx, obj, x, y);
        return;
      case 'shape':
        this.drawShape(ctx, obj, x, y, fill, stroke, showText);
        return;
      case 'card':
        this.drawRoomCard(ctx, obj, x, y, showText);
        return;
    }
  }

  private drawFrame(
    ctx: Canvas2DContext,
    obj: CanvasObject,
    x: number,
    y: number,
    stroke: string,
    showText: boolean
  ): void {
    traceRoundedRect(ctx, x, y, obj.w, obj.h, 12);
    ctx.fillStyle = this.theme.forcedColors ? this.theme.surface : this.theme.surfaceSoft;
    ctx.fill();
    ctx.lineWidth = 1.5 / this.camera.zoom;
    ctx.strokeStyle = stroke;
    ctx.stroke();

    if (showText && 13 * this.camera.zoom >= 6) {
      const label = safeStr(obj.title) || safeStr(obj.text) || this.strings.defaultFrameTitle;
      ctx.font = `650 13px ${this.theme.fontFamily}`;
      ctx.fillStyle = this.theme.text;
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillText(label, x + 12, y + 10, Math.max(24, Math.min(obj.w - 24, MAX_LAYOUT_WIDTH)));
    }
  }

  private drawNote(
    ctx: Canvas2DContext,
    obj: CanvasObject,
    x: number,
    y: number,
    fill: string,
    stroke: string,
    showText: boolean
  ): void {
    traceRoundedRect(ctx, x, y, obj.w, obj.h, 10);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = 1.25;
    ctx.strokeStyle = stroke;
    ctx.stroke();

    if (!showText) return;
    const fontPx = this.textSizePx(obj.textSize);
    if (fontPx * this.camera.zoom < 6) return;

    const pad = 12;
    const maxW = Math.max(24, Math.min(obj.w - pad * 2, MAX_LAYOUT_WIDTH));
    const lineH = Math.round(fontPx * 1.4);
    const maxLines = Math.max(1, Math.min(32, Math.floor((obj.h - pad * 2) / lineH)));
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';

    const content = safeStr(obj.text).trim();
    if (!content) {
      ctx.font = `500 ${String(fontPx)}px ${this.theme.fontFamily}`;
      ctx.fillStyle = this.theme.textMuted;
      ctx.fillText(this.strings.emptyNotePlaceholder, x + pad, y + pad, maxW);
      return;
    }

    const rawLines = content.split('\n');
    const first = rawLines[0] ?? '';
    const hasTitle = rawLines.length > 1;
    let cursorY = y + pad;
    let remaining = maxLines;

    if (hasTitle) {
      ctx.font = `700 ${String(fontPx)}px ${this.theme.fontFamily}`;
      ctx.fillStyle = this.theme.text;
      for (const line of this.wrapCached(ctx, first, maxW, Math.min(2, remaining))) {
        ctx.fillText(line, x + pad, cursorY, maxW);
        cursorY += lineH;
        remaining--;
      }
      cursorY += 2;
      ctx.font = `450 ${String(Math.max(12, fontPx - 1))}px ${this.theme.fontFamily}`;
      const body = rawLines.slice(1).join('\n');
      for (const line of this.wrapCached(ctx, body, maxW, remaining)) {
        ctx.fillText(line, x + pad, cursorY, maxW);
        cursorY += lineH;
      }
    } else {
      ctx.font = `500 ${String(fontPx)}px ${this.theme.fontFamily}`;
      ctx.fillStyle = this.theme.text;
      for (const line of this.wrapCached(ctx, content, maxW, remaining)) {
        ctx.fillText(line, x + pad, cursorY, maxW);
        cursorY += lineH;
      }
    }
  }

  private drawTextItem(ctx: Canvas2DContext, obj: CanvasObject, x: number, y: number): void {
    const fontPx = this.textSizePx(obj.textSize);
    if (fontPx * this.camera.zoom < 6) return;
    const pad = 6;
    const maxW = Math.max(24, Math.min(obj.w - pad * 2, MAX_LAYOUT_WIDTH));
    const lineH = Math.round(fontPx * 1.35);
    const maxLines = Math.max(1, Math.min(32, Math.floor((obj.h - pad * 2) / lineH)));
    const raw = safeStr(obj.text).trim();
    ctx.font = `600 ${String(fontPx)}px ${this.theme.fontFamily}`;
    ctx.fillStyle = raw ? this.theme.text : this.theme.textMuted;
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    const text = raw || this.strings.emptyNotePlaceholder;
    let cursorY = y + pad;
    for (const line of this.wrapCached(ctx, text, maxW, maxLines)) {
      ctx.fillText(line, x + pad, cursorY, maxW);
      cursorY += lineH;
    }
  }

  private drawShape(
    ctx: Canvas2DContext,
    obj: CanvasObject,
    x: number,
    y: number,
    fill: string,
    stroke: string,
    showText: boolean
  ): void {
    const kind = obj.shape ?? 'rect';
    ctx.beginPath();
    if (kind === 'ellipse') {
      ctx.ellipse(x + obj.w / 2, y + obj.h / 2, obj.w / 2, obj.h / 2, 0, 0, Math.PI * 2);
    } else if (kind === 'diamond') {
      ctx.moveTo(x + obj.w / 2, y);
      ctx.lineTo(x + obj.w, y + obj.h / 2);
      ctx.lineTo(x + obj.w / 2, y + obj.h);
      ctx.lineTo(x, y + obj.h / 2);
      ctx.closePath();
    } else {
      traceRoundedRect(ctx, x, y, obj.w, obj.h, 8);
    }
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = stroke;
    ctx.stroke();

    const shapeText = safeStr(obj.text).trim();
    if (!showText || !shapeText) return;
    const fontPx = this.textSizePx(obj.textSize);
    if (fontPx * this.camera.zoom < 6) return;
    const pad = kind === 'diamond' ? Math.max(16, obj.w * 0.2) : 12;
    const maxW = Math.max(20, Math.min(obj.w - pad * 2, MAX_LAYOUT_WIDTH));
    const lineH = Math.round(fontPx * 1.3);
    ctx.font = `500 ${String(fontPx)}px ${this.theme.fontFamily}`;
    ctx.fillStyle = this.theme.text;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const lines = this.wrapCached(
      ctx,
      shapeText,
      maxW,
      Math.max(1, Math.min(24, Math.floor((obj.h - 16) / lineH)))
    );
    const startY = y + obj.h / 2 - ((lines.length - 1) * lineH) / 2;
    for (let i = 0; i < lines.length; i++) {
      ctx.fillText(lines[i], x + obj.w / 2, startY + i * lineH, maxW);
    }
  }

  private drawRoomCard(ctx: Canvas2DContext, obj: CanvasObject, x: number, y: number, showText: boolean): void {
    const refKind = obj.ref?.kind ?? 'task';
    const resolved = obj.ref ? this.cards.get(`${obj.ref.kind}:${obj.ref.id}`) : undefined;
    const barColor =
      refKind === 'task'
        ? this.theme.cardTask
        : refKind === 'decision'
          ? this.theme.cardDecision
          : refKind === 'document'
            ? this.theme.cardDocument
            : this.theme.cardMessage;

    traceRoundedRect(ctx, x, y, obj.w, obj.h, 10);
    ctx.fillStyle = this.theme.surface;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = this.theme.forcedColors ? this.theme.text : this.theme.border;
    ctx.stroke();

    if (!this.theme.forcedColors) {
      traceRoundedRect(ctx, x + 1, y + 1, 5, Math.max(2, obj.h - 2), 3);
      ctx.fillStyle = barColor;
      ctx.fill();
    }

    if (!showText || 12 * this.camera.zoom < 6) return;

    const padX = 14;
    const maxW = Math.max(24, Math.min(obj.w - padX - 10, MAX_LAYOUT_WIDTH));
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';

    const kindLabel = this.strings.cardKinds[refKind];
    ctx.font = `700 11px ${this.theme.fontFamily}`;
    ctx.fillStyle = this.theme.forcedColors ? this.theme.text : barColor;
    ctx.fillText(kindLabel, x + padX, y + 10, maxW);

    if (resolved?.statusCode) {
      const statusText = this.strings.cardStatuses[resolved.statusCode] ?? resolved.statusCode;
      ctx.font = `600 11px ${this.theme.fontFamily}`;
      ctx.fillStyle = this.theme.textMuted;
      ctx.textAlign = 'right';
      ctx.fillText(statusText, x + obj.w - 10, y + 10, maxW / 2);
      ctx.textAlign = 'left';
    }

    // Room cards never display copied content when not held on this device (README §1, U5).
    const titleText =
      !resolved || resolved.availability === 'not-held'
        ? this.strings.cardNotHeld
        : resolved.availability === 'deleted'
          ? this.strings.cardDeleted
          : resolved.title;

    ctx.font = `650 14px ${this.theme.fontFamily}`;
    ctx.fillStyle = resolved?.availability === 'ok' ? this.theme.text : this.theme.textMuted;
    const lines = this.wrapCached(ctx, titleText, maxW, Math.max(1, Math.min(8, Math.floor((obj.h - 46) / 19))));
    let cy = y + 28;
    for (const line of lines) {
      ctx.fillText(line, x + padX, cy, maxW);
      cy += 19;
    }

    if (resolved?.assignee && obj.h >= 72) {
      ctx.font = `500 12px ${this.theme.fontFamily}`;
      ctx.fillStyle = this.theme.textMuted;
      ctx.fillText(resolved.assignee, x + padX, y + obj.h - 22, maxW);
    }
  }

  private drawConnector(ctx: Canvas2DContext, obj: CanvasObject): void {
    const from = obj.fromId ? this.byId.get(obj.fromId) : undefined;
    const to = obj.toId ? this.byId.get(obj.toId) : undefined;
    if (!from || !to || !hasFiniteRect(from) || !hasFiniteRect(to)) return;

    const fromRect = this.effectiveRect(from);
    const toRect = this.effectiveRect(to);
    const pts = computeConnectorPoints(fromRect, toRect, obj.route ?? 'straight');
    if (pts.length < 2) return;

    const preset = this.presetOf(obj.color);
    const stroke = this.theme.forcedColors ? this.theme.text : preset.stroke;

    ctx.save();
    ctx.strokeStyle = stroke;
    ctx.fillStyle = stroke;
    ctx.lineWidth = Math.max(1.5, 2 / Math.sqrt(this.camera.zoom));
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) {
      ctx.lineTo(pts[i].x, pts[i].y);
    }
    ctx.stroke();

    if ((obj.endHead ?? 'arrow') === 'arrow') {
      this.drawArrowhead(ctx, pts[pts.length - 2], pts[pts.length - 1], 9);
    }
    if (obj.startHead === 'arrow') {
      this.drawArrowhead(ctx, pts[1], pts[0], 9);
    }

    const label = safeStr(obj.label).trim() || safeStr(obj.text).trim();
    if (label && 12 * this.camera.zoom >= 6) {
      const mid = pts[Math.floor(pts.length / 2)];
      const prev = pts[Math.max(0, Math.floor(pts.length / 2) - 1)];
      const lx = (mid.x + prev.x) / 2;
      const ly = (mid.y + prev.y) / 2;
      ctx.font = `600 12px ${this.theme.fontFamily}`;
      const tw = ctx.measureText(label).width;
      traceRoundedRect(ctx, lx - tw / 2 - 6, ly - 10, tw + 12, 20, 6);
      ctx.fillStyle = this.theme.surface;
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = stroke;
      ctx.stroke();
      ctx.fillStyle = this.theme.text;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, lx, ly);
    }
    ctx.restore();
  }

  private drawArrowhead(ctx: Canvas2DContext, from: Point2D, tip: Point2D, size: number): void {
    const angle = Math.atan2(tip.y - from.y, tip.x - from.x);
    ctx.beginPath();
    ctx.moveTo(tip.x, tip.y);
    ctx.lineTo(tip.x - size * Math.cos(angle - Math.PI / 6), tip.y - size * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(tip.x - size * Math.cos(angle + Math.PI / 6), tip.y - size * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fill();
  }

  private effectiveRect(obj: CanvasObject): CanvasWorldRect {
    if (this.overlay.draggingIds.has(obj.id)) {
      return {
        x: obj.x + this.overlay.dragDx,
        y: obj.y + this.overlay.dragDy,
        w: obj.w,
        h: obj.h,
      };
    }
    return obj;
  }

  private renderOverlayLayer(nowMs: number): void {
    const ctx = this.overlayCtx;
    if (!ctx) return;

    this.pruneStaleCursors(nowMs);
    this.pruneStaleHands(nowMs);

    const { width, height, dpr } = this.viewport;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    if (this.overlay.draggingIds.size > 0) {
      ctx.save();
      ctx.scale(this.camera.zoom, this.camera.zoom);
      ctx.translate(-this.camera.x, -this.camera.y);
      ctx.globalAlpha = 0.92;
      for (const id of this.overlay.draggingIds) {
        const obj = this.byId.get(id);
        if (obj) this.drawObject(ctx, obj, this.overlay.dragDx, this.overlay.dragDy);
      }
      ctx.restore();
    }

    if (this.overlay.snapGuides.length > 0) {
      ctx.save();
      ctx.strokeStyle = this.theme.accent;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      for (const g of this.overlay.snapGuides) {
        const a = g.axis === 'x' ? worldToScreen(this.camera, g.value, g.from) : worldToScreen(this.camera, g.from, g.value);
        const b = g.axis === 'x' ? worldToScreen(this.camera, g.value, g.to) : worldToScreen(this.camera, g.to, g.value);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
      ctx.restore();
    }

    if (this.overlay.hoverId && !this.overlay.selectedIds.has(this.overlay.hoverId)) {
      const hovered = this.byId.get(this.overlay.hoverId);
      if (hovered && hovered.kind !== 'connector' && hasFiniteRect(hovered)) {
        const tl = worldToScreen(this.camera, hovered.x, hovered.y);
        ctx.save();
        ctx.strokeStyle = this.theme.focus;
        ctx.globalAlpha = 0.45;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(tl.x, tl.y, hovered.w * this.camera.zoom, hovered.h * this.camera.zoom);
        ctx.restore();
      }
    }

    for (const id of this.overlay.selectedIds) {
      const obj = this.byId.get(id);
      if (!obj) continue;
      if (obj.kind === 'connector') {
        const from = obj.fromId ? this.byId.get(obj.fromId) : undefined;
        const to = obj.toId ? this.byId.get(obj.toId) : undefined;
        if (from && to) {
          const pts = computeConnectorPoints(this.effectiveRect(from), this.effectiveRect(to), obj.route ?? 'straight');
          ctx.save();
          ctx.strokeStyle = this.theme.focus;
          ctx.lineWidth = 3;
          ctx.beginPath();
          for (let i = 0; i < pts.length; i++) {
            const p = worldToScreen(this.camera, pts[i].x, pts[i].y);
            if (i === 0) ctx.moveTo(p.x, p.y);
            else ctx.lineTo(p.x, p.y);
          }
          ctx.stroke();
          ctx.restore();
        }
        continue;
      }

      if (!hasFiniteRect(obj)) continue;
      const rect = this.effectiveRect(obj);
      const tl = worldToScreen(this.camera, rect.x, rect.y);
      const sw = rect.w * this.camera.zoom;
      const sh = rect.h * this.camera.zoom;

      ctx.save();
      ctx.strokeStyle = this.theme.focus;
      ctx.lineWidth = 2;
      ctx.strokeRect(tl.x - 1, tl.y - 1, sw + 2, sh + 2);

      if (this.overlay.selectedIds.size === 1 && !obj.locked) {
        const handles = resizeHandlePositions(rect);
        const hs = this.viewport.coarse ? 10 : 8;
        ctx.fillStyle = this.theme.surface;
        ctx.lineWidth = 2;
        for (const key of ['nw', 'ne', 'se', 'sw'] as const) {
          const hp = worldToScreen(this.camera, handles[key].x, handles[key].y);
          ctx.fillRect(hp.x - hs / 2, hp.y - hs / 2, hs, hs);
          ctx.strokeRect(hp.x - hs / 2, hp.y - hs / 2, hs, hs);
        }
      }
      ctx.restore();
    }

    if (this.overlay.activeFocusId && !this.overlay.selectedIds.has(this.overlay.activeFocusId)) {
      const focused = this.byId.get(this.overlay.activeFocusId);
      if (focused && focused.kind !== 'connector' && hasFiniteRect(focused)) {
        const tl = worldToScreen(this.camera, focused.x, focused.y);
        ctx.save();
        ctx.strokeStyle = this.theme.focus;
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 3]);
        ctx.strokeRect(tl.x - 3, tl.y - 3, focused.w * this.camera.zoom + 6, focused.h * this.camera.zoom + 6);
        ctx.restore();
      }
    }

    if (this.overlay.marqueeRect) {
      const m = this.overlay.marqueeRect;
      const x0 = Math.min(m.x, m.x + m.w);
      const y0 = Math.min(m.y, m.y + m.h);
      const tl = worldToScreen(this.camera, x0, y0);
      const sw = Math.abs(m.w) * this.camera.zoom;
      const sh = Math.abs(m.h) * this.camera.zoom;
      ctx.save();
      ctx.fillStyle = this.theme.selectionFill;
      ctx.strokeStyle = this.theme.focus;
      ctx.lineWidth = 1.5;
      ctx.fillRect(tl.x, tl.y, sw, sh);
      ctx.strokeRect(tl.x, tl.y, sw, sh);
      ctx.restore();
    }

    if (this.overlay.draftConnector) {
      const from = this.byId.get(this.overlay.draftConnector.fromId);
      if (from) {
        const start = worldToScreen(this.camera, from.x + from.w / 2, from.y + from.h / 2);
        const end = worldToScreen(this.camera, this.overlay.draftConnector.toX, this.overlay.draftConnector.toY);
        ctx.save();
        ctx.strokeStyle = this.theme.accent;
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(start.x, start.y);
        ctx.lineTo(end.x, end.y);
        ctx.stroke();
        ctx.restore();
      }
    }

    for (const item of this.cursors.values()) {
      const worldPos = this.evalInterp(item, nowMs);
      const pos = worldToScreen(this.camera, worldPos.x, worldPos.y);
      const palette = this.theme.personColors;
      const color = palette[Math.abs(item.data.colorIndex) % Math.max(1, palette.length)] ?? this.theme.accent;

      ctx.save();
      ctx.fillStyle = color;
      ctx.strokeStyle = this.theme.surface;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(pos.x, pos.y);
      ctx.lineTo(pos.x + 12, pos.y + 7);
      ctx.lineTo(pos.x + 5, pos.y + 9);
      ctx.lineTo(pos.x + 2, pos.y + 15);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.font = `600 11px ${this.theme.fontFamily}`;
      const label = capLabel(item.data.name);
      const tw = ctx.measureText(label).width;
      traceRoundedRect(ctx, pos.x + 10, pos.y + 12, tw + 12, 20, 6);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.fillStyle = this.theme.textOnAccent;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, pos.x + 16, pos.y + 22);
      ctx.restore();
    }

    for (const item of this.hands.values()) {
      const worldPos = this.evalInterp(item, nowMs);
      const pos = worldToScreen(this.camera, worldPos.x, worldPos.y);

      if (item.data.target) {
        const t = item.data.target;
        const tl = worldToScreen(this.camera, t.x, t.y);
        ctx.save();
        ctx.strokeStyle = this.theme.agentLine;
        ctx.fillStyle = this.theme.agentSoft;
        ctx.globalAlpha = 0.5;
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        traceRoundedRect(ctx, tl.x, tl.y, t.w * this.camera.zoom, t.h * this.camera.zoom, 10);
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.stroke();
        ctx.restore();
      }

      const label = formatParams(this.strings.agentForOperator, {
        agent: capLabel(item.data.name, 48),
        operator: capLabel(item.data.operatorName, 48),
      });
      const intentLabel = this.strings.handIntents[item.data.intent];
      const fullLabel = capLabel(intentLabel ? `${label} · ${intentLabel}` : label, 96);

      ctx.save();
      ctx.font = `650 11px ${this.theme.fontFamily}`;
      const tw = ctx.measureText(fullLabel).width;
      traceRoundedRect(ctx, pos.x, pos.y, tw + 26, 24, 7);
      ctx.fillStyle = this.theme.agentSoft;
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = this.theme.agent;
      ctx.stroke();

      traceRoundedRect(ctx, pos.x + 5, pos.y + 5, 14, 14, 4);
      ctx.fillStyle = this.theme.agent;
      ctx.fill();

      ctx.fillStyle = this.theme.text;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(fullLabel, pos.x + 23, pos.y + 12);
      ctx.restore();
    }
  }
}

export function createSceneRenderer(
  sceneCanvas: CanvasSurface,
  overlayCanvas: CanvasSurface,
  theme: RendererTheme,
  strings: RendererStrings,
  onLivePortChange?: () => void
): Canvas2DSceneRenderer {
  return new Canvas2DSceneRenderer(sceneCanvas, overlayCanvas, theme, strings, onLivePortChange);
}
