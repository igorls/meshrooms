import { describe, expect, it, vi } from 'vitest';
import type { CanvasCardResolved, CanvasObject } from '../../data-plane/canvas-contract';
import { clampZoom, fitBounds, screenToWorld, worldToScreen, zoomAtPoint } from './camera';
import { computeConnectorPoints, computeSnapGuides } from './geometry';
import { Canvas2DSceneRenderer } from './scene-renderer';
import { UniformSpatialGrid } from './spatial-grid';
import type { CanvasSurface, RendererStrings, RendererTheme } from './types';

function makeMockContext(): CanvasRenderingContext2D {
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineJoin: 'miter',
    lineCap: 'butt',
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    ellipse: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    scale: vi.fn(),
    translate: vi.fn(),
    setLineDash: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 7 })),
  } as unknown as CanvasRenderingContext2D;
}

function makeSurface(ctx: CanvasRenderingContext2D): CanvasSurface {
  return {
    width: 0,
    height: 0,
    getContext: () => ctx,
  };
}

const TEST_THEME: RendererTheme = {
  surface: '#ffffff',
  surfaceSoft: '#f5f7fa',
  gridDot: '#e2e7ee',
  text: '#202b3b',
  textMuted: '#626d7d',
  textOnAccent: '#ffffff',
  border: '#cdd5df',
  accent: '#285de5',
  focus: '#5b85f2',
  selectionFill: 'rgba(40,93,229,0.1)',
  agent: '#1f6f5c',
  agentSoft: '#e8f3ef',
  agentLine: '#b9d9cf',
  cardTask: '#285de5',
  cardDecision: '#d49423',
  cardDocument: '#5b3fa8',
  cardMessage: '#3f8f6f',
  fontFamily: 'Manrope, sans-serif',
  presets: {
    neutral: { fill: '#ffffff', stroke: '#cdd5df' },
    slate: { fill: '#e7ebf0', stroke: '#b8c3d1' },
    blue: { fill: '#eaf0fd', stroke: '#9db6f3' },
    green: { fill: '#e9f3ee', stroke: '#8ec9ad' },
    amber: { fill: '#fcf0dc', stroke: '#e5d2a7' },
    red: { fill: '#fcefeb', stroke: '#e5a59d' },
    violet: { fill: '#efeafb', stroke: '#cfc3ee' },
    teal: { fill: '#dff3f8', stroke: '#7ec2d4' },
  },
  personColors: ['#c2410c', '#0e7490', '#6d28d9', '#be185d', '#a16207', '#1d4ed8', '#3f6212', '#9f1239'],
  forcedColors: false,
  reducedMotion: false,
};

const TEST_STRINGS: RendererStrings = {
  defaultFrameTitle: 'Frame',
  emptyNotePlaceholder: 'Double-click to write',
  cardNotHeld: 'Not available on this device',
  cardDeleted: 'Removed from room',
  agentForOperator: '{agent} · for {operator}',
  cardKinds: { task: 'Task', decision: 'Decision', document: 'Document', message: 'Message' },
  cardStatuses: { todo: 'To do', doing: 'In progress', done: 'Done', open: 'Open' },
  handIntents: { idle: 'Viewing', pointing: 'Pointing', drawing: 'Placing…', editing: 'Arranging…', reading: 'Reading' },
};

function makeNote(id: string, x: number, y: number, w = 200, h = 120, text = 'Hello'): CanvasObject {
  return {
    id,
    kind: 'note',
    x,
    y,
    w,
    h,
    z: 1,
    color: 'amber',
    textSize: 'm',
    text,
    updatedAt: 1,
  };
}

describe('Canvas Camera & Geometry', () => {
  it('round-trips worldToScreen and screenToWorld and preserves cursor anchor on zoomAtPoint', () => {
    const cam = { x: 100, y: -50, zoom: 1.5 };
    const screen = worldToScreen(cam, 240, 80);
    const back = screenToWorld(cam, screen.x, screen.y);
    expect(back.x).toBeCloseTo(240, 6);
    expect(back.y).toBeCloseTo(80, 6);

    const anchorWorld = screenToWorld(cam, 300, 200);
    const zoomed = zoomAtPoint(cam, 3.0, 300, 200);
    const afterWorld = screenToWorld(zoomed, 300, 200);
    expect(afterWorld.x).toBeCloseTo(anchorWorld.x, 6);
    expect(afterWorld.y).toBeCloseTo(anchorWorld.y, 6);

    expect(clampZoom(0.001)).toBe(0.05);
    expect(clampZoom(50)).toBe(8);
  });

  it('fits bounds cleanly into viewport', () => {
    const fitted = fitBounds({ x: 0, y: 0, w: 1000, h: 500 }, { width: 800, height: 600 }, 50);
    expect(fitted.zoom).toBeCloseTo(0.7, 2);
    const center = worldToScreen(fitted, 500, 250);
    expect(center.x).toBeCloseTo(400, 1);
    expect(center.y).toBeCloseTo(300, 1);
  });

  it('computes straight and elbow connectors and alignment snap guides', () => {
    const a = makeNote('a', 0, 0, 100, 80);
    const b = makeNote('b', 300, 100, 100, 80);
    const straight = computeConnectorPoints(a, b, 'straight');
    const elbow = computeConnectorPoints(a, b, 'elbow');
    expect(straight).toHaveLength(2);
    expect(elbow).toHaveLength(4);

    const snap = computeSnapGuides({ x: 303, y: 20, w: 100, h: 80 }, [b], new Set(['a']), 8);
    expect(snap.dx).toBe(-3);
    expect(snap.guides.some(g => g.axis === 'x' && g.value === 300)).toBe(true);
  });
});

describe('UniformSpatialGrid', () => {
  it('culls off-screen objects and queries points accurately', () => {
    const objs = [makeNote('n1', 10, 10), makeNote('n2', 4000, 4000)];
    const grid = new UniformSpatialGrid();
    grid.rebuild(objs, new Map(objs.map(o => [o.id, o])));

    const near = grid.queryRect({ x: 0, y: 0, w: 500, h: 500 });
    expect(near.has('n1')).toBe(true);
    expect(near.has('n2')).toBe(false);

    const hit = grid.queryPoint(4050, 4050, 8);
    expect(hit.has('n2')).toBe(true);
    expect(hit.has('n1')).toBe(false);
  });
});

describe('Canvas2DSceneRenderer (two-layer & draw-on-demand)', () => {
  it('draws 0 frames when idle and isolates overlay updates from scene redraws', () => {
    const sceneCtx = makeMockContext();
    const overlayCtx = makeMockContext();
    const renderer = new Canvas2DSceneRenderer(
      makeSurface(sceneCtx),
      makeSurface(overlayCtx),
      TEST_THEME,
      TEST_STRINGS
    );
    renderer.resize({ width: 800, height: 600, dpr: 2 });
    const n1 = makeNote('n1', 40, 40, 200, 120, 'Design review');
    const n2: CanvasObject = {
      id: 'c1',
      kind: 'card',
      ref: { kind: 'task', id: 't-1' },
      x: 320,
      y: 40,
      w: 240,
      h: 100,
      z: 2,
      color: 'neutral',
      textSize: 'm',
      text: '',
      updatedAt: 1,
    };
    const con: CanvasObject = {
      id: 'e1',
      kind: 'connector',
      fromId: 'n1',
      toId: 'c1',
      route: 'elbow',
      endHead: 'arrow',
      label: 'blocks',
      x: 0,
      y: 0,
      w: 1,
      h: 1,
      z: 3,
      color: 'slate',
      textSize: 's',
      text: 'blocks',
      updatedAt: 1,
    };
    const cards = new Map<string, CanvasCardResolved>([
      ['task:t-1', { kind: 'task', id: 't-1', title: 'Ship Canvas', statusCode: 'doing', availability: 'ok' }],
    ]);

    renderer.setScene([n1, n2, con], cards);
    const first = renderer.flush(1000);
    expect(first.sceneDrawn).toBe(true);
    expect(first.overlayDrawn).toBe(true);
    expect(renderer.stats().sceneDraws).toBe(1);
    expect(renderer.stats().overlayDraws).toBe(1);

    // Idle flush: MUST draw 0 frames on both layers.
    const idle = renderer.flush(1016);
    expect(idle.sceneDrawn).toBe(false);
    expect(idle.overlayDrawn).toBe(false);
    expect(renderer.stats().sceneDraws).toBe(1);
    expect(renderer.stats().overlayDraws).toBe(1);

    // Remote cursors & agent hand updates via livePort path redraw ONLY overlay layer!
    renderer.ingestLiveMessage(
      {
        kind: 'cursors',
        cursors: [{ sessionId: 's1', memberId: 'm1', name: 'Ada', colorIndex: 2, x: 150, y: 90, ts: 1050 }],
      },
      1050
    );
    renderer.ingestLiveMessage(
      {
        kind: 'hands',
        hands: [
          {
            agentId: 'a1',
            name: 'Scout',
            operatorName: 'Ada',
            intent: 'drawing',
            x: 200,
            y: 120,
            target: { x: 180, y: 100, w: 220, h: 140 },
            ts: 1050,
          },
        ],
      },
      1050
    );

    const liveFlush = renderer.flush(1060);
    expect(liveFlush.sceneDrawn).toBe(false);
    expect(liveFlush.overlayDrawn).toBe(true);
    expect(renderer.stats().sceneDraws).toBe(1);
    expect(renderer.stats().overlayDraws).toBe(2);

    // After interpolation completes, idle again draws 0 frames.
    renderer.flush(1200);
    const settled = renderer.flush(1250);
    expect(settled.sceneDrawn).toBe(false);
    expect(settled.overlayDrawn).toBe(false);

    // Hit-test finds note, resize handle when selected, diamond/ellipse, and marquee query.
    expect(renderer.hitTest(100, 100)).toEqual({ kind: 'object', objectId: 'n1' });
    renderer.setOverlay({
      selectedIds: new Set(['n1']),
      hoverId: null,
      activeFocusId: null,
      marqueeRect: null,
      draftConnector: null,
      snapGuides: [],
      draggingIds: new Set(),
      dragDx: 0,
      dragDy: 0,
    });
    expect(renderer.hitTest(240, 160)).toEqual({ kind: 'handle', objectId: 'n1', handle: 'se' });
    expect(renderer.queryMarquee({ x: 0, y: 0, w: 260, h: 200 })).toEqual(['n1']);

    renderer.dispose();
  });

  it('receives live cursor frames over MessagePort without touching scene layer', async () => {
    const sceneCtx = makeMockContext();
    const overlayCtx = makeMockContext();
    const onLive = vi.fn();
    const renderer = new Canvas2DSceneRenderer(
      makeSurface(sceneCtx),
      makeSurface(overlayCtx),
      TEST_THEME,
      TEST_STRINGS,
      onLive
    );
    renderer.resize({ width: 640, height: 480, dpr: 1 });
    renderer.setScene([makeNote('n1', 10, 10)], new Map());
    renderer.flush(0);
    expect(renderer.stats().sceneDraws).toBe(1);

    const ch = new MessageChannel();
    renderer.attachLivePort(ch.port2);
    ch.port1.postMessage({
      kind: 'cursors',
      cursors: [{ sessionId: 'peer-1', memberId: 'm2', name: 'Grace', colorIndex: 1, x: 50, y: 60, ts: 10 }],
    });

    await vi.waitFor(() => {
      expect(onLive).toHaveBeenCalledTimes(1);
    });
    const res = renderer.flush(150);
    expect(res.sceneDrawn).toBe(false);
    expect(res.overlayDrawn).toBe(true);
    expect(renderer.stats().sceneDraws).toBe(1);

    ch.port1.close();
    renderer.dispose();
  });

  it('handles hostile non-finite coords, unknown preset colours, cursor flood & TTL expiry, and card reference privacy', () => {
    const sceneCtx = makeMockContext();
    const overlayCtx = makeMockContext();
    const renderer = new Canvas2DSceneRenderer(
      makeSurface(sceneCtx),
      makeSurface(overlayCtx),
      TEST_THEME,
      TEST_STRINGS
    );
    renderer.resize({ width: 800, height: 600, dpr: 1 });

    // Non-finite coords and unknown colour preset must not hang or throw.
    const hostile: CanvasObject[] = [
      makeNote('inf', Infinity, 0, 200, 100),
      makeNote('huge', 3e18, -3e18, 200, 100),
      { ...makeNote('future-color', 20, 20), color: 'magenta' as CanvasObject['color'] },
      {
        id: 'card-missing',
        kind: 'card',
        ref: { kind: 'task', id: 'secret' },
        x: 300,
        y: 20,
        w: 240,
        h: 100,
        z: 4,
        color: 'neutral',
        textSize: 'm',
        text: '',
        title: 'Leaked title',
        updatedAt: 1,
      },
    ];
    renderer.setScene(hostile, new Map());
    expect(() => { renderer.flush(0); }).not.toThrow();
    expect(renderer.stats().sceneDraws).toBe(1);
    expect(renderer.stats().overlayDraws).toBe(1);

    // Missing card must display cardNotHeld, never leaked obj.title.
    const fillCalls = (sceneCtx.fillText as ReturnType<typeof vi.fn>).mock.calls.map(c => String(c[0]));
    expect(fillCalls).toContain('Not available on this device');
    expect(fillCalls).not.toContain('Leaked title');

    // Cursor flood is bounded to <= 16 and expired cursors are pruned after TTL.
    const flood = Array.from({ length: 1000 }, (_, i) => ({
      sessionId: `s-${String(i)}`,
      memberId: 'm',
      name: `P${String(i)}`,
      colorIndex: i,
      x: i,
      y: i,
      ts: 0,
    }));
    renderer.ingestLiveMessage({ kind: 'cursors', cursors: flood }, 0);
    (overlayCtx.fillText as ReturnType<typeof vi.fn>).mockClear();
    renderer.flush(10);
    expect((overlayCtx.fillText as ReturnType<typeof vi.fn>).mock.calls.length).toBeLessThanOrEqual(16);

    // One hour later, expireStale prunes cursors and marks overlay dirty on an idle canvas.
    expect(renderer.nextExpiryAt()).toBe(30_000);
    (overlayCtx.fillText as ReturnType<typeof vi.fn>).mockClear();
    expect(renderer.expireStale(3_600_000)).toBe(true);
    expect(renderer.nextExpiryAt()).toBeNull();
    renderer.flush(3_600_000);
    expect((overlayCtx.fillText as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);

    // Non-string text and outlier > 1e9 coordinates never throw or corrupt contentBounds().
    const nonString = {
      ...makeNote('bad-text', 10, 20),
      text: 42,
    } as unknown as CanvasObject;
    const outlier = makeNote('far-away', 1e12, 0);
    renderer.setScene([nonString, outlier], new Map());
    expect(() => { renderer.flush(3_600_001); }).not.toThrow();
    expect(renderer.contentBounds()).toEqual({ x: 10, y: 20, w: 200, h: 120 });
    renderer.dispose();
  });
});
