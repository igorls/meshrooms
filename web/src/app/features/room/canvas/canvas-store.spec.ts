import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { describe, expect, it, vi } from 'vitest';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { makeFakeRoomSource } from '../../../data-plane/data-plane.contract';
import { InThreadDataPlane } from '../../../data-plane/in-thread-data-plane';
import type { DataEvent } from '../../../data-plane/protocol.model';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { RoomStore } from '../../../state/room/room-store';
import { CanvasStore } from './canvas-store';
import { LocalCanvasAdapter, MAX_CANVASES_PER_ROOM } from './local-canvas-adapter';

const ROOM = 'room-canvas-spec';

describe('CanvasStore, LocalCanvasAdapter, and livePort() isolation', () => {
  async function setup(plane?: DataPlane) {
    const adapter = new LocalCanvasAdapter({ memoryOnly: true });
    const mockPlane =
      plane ??
      ({
        isLocal: false,
        label: 'test',
        canvasAdapter: adapter,
        livePort: () => Promise.resolve(new MessageChannel().port2),
        setVisibility: () => undefined,
        events: () => () => undefined,
      } as unknown as DataPlane);

    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: mockPlane },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
        RoomStore,
        BoardStore,
        DecisionsStore,
        CanvasStore,
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common', 'canvas']);
    const store = TestBed.inject(CanvasStore);
    const board = TestBed.inject(BoardStore);
    const decisions = TestBed.inject(DecisionsStore);
    return { store, board, decisions, adapter };
  }

  it('supports create/rename/archive canvases, object edits, move/resize, connect, lock, copy/paste, and undo/redo', async () => {
    const { store } = await setup();
    await store.loadRoom(ROOM);
    // Opening an empty room does not auto-create "Canvas 1" (NB1).
    expect(store.canvases()).toHaveLength(0);
    expect(store.activeCanvasId()).toBeNull();
    expect(store.canEdit()).toBe(true);

    // Explicitly adding a note lazily creates "Canvas 1" cleanly.
    const note = await store.addNote(20, 40, 'Plan Q3', 'blue');
    expect(store.canvases()).toHaveLength(1);
    const shape = await store.addShape(320, 60, 'diamond', 'green');
    expect(note).toBeTruthy();
    expect(shape).toBeTruthy();
    expect(store.objects()).toHaveLength(2);
    expect(store.canUndo()).toBe(true);

    // Move & resize.
    await store.moveObjects(new Set([note!.id]), 50, 25);
    expect(store.objects().find(o => o.id === note!.id)).toMatchObject({ x: 70, y: 65 });

    await store.resizeObject(note!.id, { x: 70, y: 65, w: 300, h: 180 });
    expect(store.objects().find(o => o.id === note!.id)).toMatchObject({ w: 300, h: 180 });

    // Connect two objects.
    const con = await store.addConnector(note!.id, shape!.id, 'elbow', 'depends');
    expect(con?.kind).toBe('connector');
    expect(store.objects()).toHaveLength(3);

    // Undo removes connector; redo restores it.
    await store.undo();
    expect(store.objects()).toHaveLength(2);
    expect(store.canRedo()).toBe(true);
    await store.redo();
    expect(store.objects()).toHaveLength(3);

    // Lock prevents movement & deletion.
    store.selectOnly(note!.id);
    await store.toggleLockSelected();
    await store.moveObjects(new Set([note!.id]), 100, 100);
    expect(store.objects().find(o => o.id === note!.id)).toMatchObject({ x: 70, y: 65 });
    await store.deleteSelected();
    expect(store.objects().some(o => o.id === note!.id)).toBe(true);

    // Unlock, copy & paste creates offset copy.
    await store.toggleLockSelected();
    store.copySelected();
    await store.paste();
    expect(store.objects()).toHaveLength(4);

    // Rename & archive canvas.
    await store.renameActiveCanvas('Architecture');
    expect(store.activeCanvas()?.title).toBe('Architecture');
    const second = await store.createCanvas('Sprint 14');
    expect(second?.title).toBe('Sprint 14');
    expect(store.canvases()).toHaveLength(2);
    await store.archiveActiveCanvas();
    expect(store.canvases()).toHaveLength(1);
    expect(store.activeCanvas()?.title).toBe('Architecture');
  });

  it('enforces the 32-canvas-per-room limit', async () => {
    const adapter = new LocalCanvasAdapter({ memoryOnly: true });
    for (let i = 0; i < MAX_CANVASES_PER_ROOM; i++) {
      await adapter.createCanvas(ROOM, `C${String(i + 1)}`);
    }
    await expect(adapter.createCanvas(ROOM, 'Overflow')).rejects.toThrow('CANVAS_LIMIT_REACHED');
  });

  it('resolves Room Work Cards live from BoardStore and DecisionsStore by reference', async () => {
    const { store, board, decisions } = await setup();
    await store.loadRoom(ROOM);

    board.apply(1, {
      tasks: [
        {
          id: 't-10',
          title: 'Ship Canvas renderer',
          notes: '',
          status: 'doing',
          createdBy: 'm-1',
          updatedAt: '2026-12-02T00:00:00Z',
          updatedBy: 'm-1',
          revision: 1,
        },
      ],
      ops: [],
    });
    decisions.apply(1, [
      {
        key: 'm-1:d-1',
        id: 'd-1',
        question: 'Use two canvas layers?',
        context: '',
        mode: 'choice',
        options: [],
        askAgents: false,
        closesAt: null,
        state: 'open',
        createdBy: 'm-1',
        createdAt: 1,
        updatedAt: 2,
        revision: 1,
        votes: [],
        tally: { result: 'no-votes', optionIds: [], tally: {}, voters: 0, people: 1 },
        settled: false,
        verified: true,
        uncounted: 0,
      },
    ]);

    await store.addCard({ kind: 'task', id: 't-10' }, 0, 0);
    await store.addCard({ kind: 'decision', id: 'm-1:d-1' }, 300, 0);

    expect(store.resolvedCards().get('task:t-10')).toMatchObject({
      title: 'Ship Canvas renderer',
      statusCode: 'doing',
      availability: 'ok',
    });
    expect(store.resolvedCards().get('decision:m-1:d-1')).toMatchObject({
      title: 'Use two canvas layers?',
      statusCode: 'open',
      availability: 'ok',
    });

    // Live update: task title & status change in BoardStore immediately reflects in resolvedCards!
    board.apply(2, {
      tasks: [
        {
          id: 't-10',
          title: 'Canvas renderer shipped',
          notes: '',
          status: 'done',
          createdBy: 'm-1',
          updatedAt: '2026-12-02T00:05:00Z',
          updatedBy: 'm-1',
          revision: 2,
        },
      ],
      ops: [],
    });
    expect(store.resolvedCards().get('task:t-10')).toMatchObject({
      title: 'Canvas renderer shipped',
      statusCode: 'done',
    });
  });

  it('keeps livePort() cursor frames strictly isolated from DataEvent and Angular signal stores', async () => {
    const fake = makeFakeRoomSource({ isLocal: false });
    const plane = new InThreadDataPlane(fake.source);
    const emitted: DataEvent[] = [];
    const unsub = plane.events(batch => emitted.push(...batch));

    const { store } = await setup(plane);
    const port = await plane.livePort(ROOM, 'cv-1');
    const received: unknown[] = [];
    port.onmessage = ev => { received.push(ev.data); };
    port.start();

    const ok = plane.dispatchLiveMessage(ROOM, 'cv-1', {
      kind: 'cursors',
      cursors: [{ sessionId: 's-1', memberId: 'm-2', name: 'Linus', colorIndex: 3, x: 120, y: 80, ts: 100 }],
    });
    expect(ok).toBe(true);

    await vi.waitFor(() => {
      expect(received).toHaveLength(1);
    });
    // Zero DataEvents emitted for live cursor traffic, and CanvasStore stays untouched!
    expect(emitted).toHaveLength(0);
    expect(store.objects()).toHaveLength(0);
    expect(store.presence().viewerCount).toBe(0);

    port.close();
    unsub();
  });

  it('guards rapid room switches against stale async room A loads leaking into room B', async () => {
    const { store } = await setup();
    const pending = new Map<string, (list: readonly { id: string; title: string; objectCount: number; createdAt: number; updatedAt: number }[]) => void>();
    const loadCalls: string[] = [];
    store.setAdapter({
      listCanvases: roomId => new Promise(resolve => { pending.set(roomId, resolve); }),
      createCanvas: () => Promise.reject(new Error('unused')),
      renameCanvas: () => Promise.reject(new Error('unused')),
      archiveCanvas: () => Promise.resolve(),
      loadCanvas: (roomId, canvasId) => {
        loadCalls.push(`${roomId}/${canvasId}`);
        return Promise.resolve({
          summary: { id: canvasId, title: canvasId, objectCount: 1, createdAt: 0, updatedAt: 0 },
          objects: [{ id: `${canvasId}-obj`, kind: 'note', x: 0, y: 0, w: 200, h: 120, z: 1, color: 'amber', textSize: 'm', text: canvasId, updatedAt: 0 }],
          rev: 1,
        });
      },
      applyBatch: () => Promise.reject(new Error('unused')),
      undo: () => Promise.resolve(null),
      redo: () => Promise.resolve(null),
      canUndo: () => false,
      canRedo: () => false,
      subscribe: () => () => undefined,
    });

    const firstA = store.loadRoom('room-A');
    pending.get('room-A')!([{ id: 'cv-A', title: 'A', objectCount: 1, createdAt: 0, updatedAt: 0 }]);
    await firstA;

    const slowA = store.loadRoom('room-A');
    const fastB = store.loadRoom('room-B');
    // Immediately cleared while room B loads.
    expect(store.objects()).toEqual([]);

    pending.get('room-B')!([{ id: 'cv-B', title: 'B', objectCount: 1, createdAt: 0, updatedAt: 0 }]);
    await fastB;
    pending.get('room-A')!([{ id: 'cv-A', title: 'A', objectCount: 1, createdAt: 0, updatedAt: 0 }]);
    await slowA;

    expect(store.canvases().map(c => c.id)).toEqual(['cv-B']);
    expect(store.activeCanvasId()).toBe('cv-B');
    expect(store.objects().map(o => o.id)).toEqual(['cv-B-obj']);
    expect(loadCalls).not.toContain('room-B/cv-A');
  });

  it('resolves authoritative creator-bound IDs assigned by P2P Canvas adapters on add and paste', async () => {
    const { store } = await setup();
    let seq = 0;
    const objects: {
      id: string;
      kind: 'note' | 'text' | 'shape' | 'frame' | 'connector' | 'card';
      x: number;
      y: number;
      w: number;
      h: number;
      z: number;
      color: 'neutral' | 'slate' | 'blue' | 'green' | 'amber' | 'red' | 'violet' | 'teal';
      textSize: 's' | 'm' | 'l';
      text: string;
      updatedAt: number;
    }[] = [];

    store.setAdapter({
      listCanvases: () => Promise.resolve([{ id: 'cv-p2p', title: 'P2P', objectCount: objects.length, createdAt: 1, updatedAt: 1 }]),
      createCanvas: () => Promise.reject(new Error('unused')),
      renameCanvas: () => Promise.reject(new Error('unused')),
      archiveCanvas: () => Promise.resolve(),
      loadCanvas: () => Promise.resolve({
        summary: { id: 'cv-p2p', title: 'P2P', objectCount: objects.length, createdAt: 1, updatedAt: 1 },
        objects: [...objects],
        rev: seq,
      }),
      applyBatch: (_roomId, _canvasId, ops) => {
        for (const op of ops) {
          if (op.op === 'create') {
            seq++;
            objects.push({ ...op.object, id: `uuidv5-creator-bound-${String(seq)}` });
          }
        }
        return Promise.resolve({
          summary: { id: 'cv-p2p', title: 'P2P', objectCount: objects.length, createdAt: 1, updatedAt: 1 },
          objects: [...objects],
          rev: seq,
        });
      },
      undo: () => Promise.resolve(null),
      redo: () => Promise.resolve(null),
      canUndo: () => false,
      canRedo: () => false,
      subscribe: () => () => undefined,
    });

    await store.loadRoom(ROOM);
    const created = await store.addNote(10, 20, 'Real ID');
    expect(created?.id).toBe('uuidv5-creator-bound-1');
    expect([...store.selectedIds()]).toEqual(['uuidv5-creator-bound-1']);

    store.copySelected();
    await store.paste();
    expect([...store.selectedIds()]).toEqual(['uuidv5-creator-bound-2']);
  });
});
