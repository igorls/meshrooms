import { describe, expect, it, vi } from 'vitest';
import type { CanvasLivePortMessageLike, RoomSessionCanvas } from '@domain/browser/canvas-browser';
import type { RoomSession } from '@domain/browser/source';
import { DEFAULT_TIMELINE_VIEW, ENTRY_FIXTURE, makeFakeRoomSource } from './data-plane.contract';
import { InThreadDataPlane } from './in-thread-data-plane';
import type { DataEvent } from './protocol.model';

describe('Default-on lazy Canvas wiring on InThreadDataPlane', () => {
  it('exposes canvasAdapter by default for browser rooms without loading session.canvas until used, and omits it on local rooms', async () => {
    const localFake = makeFakeRoomSource({ isLocal: true });
    const localPlane = new InThreadDataPlane(localFake.source);
    expect(localPlane.canvasAdapter).toBeUndefined();
    localPlane.dispose();

    const browserFake = makeFakeRoomSource({ isLocal: false });
    const canvasLoaderSpy = vi.fn();
    const baseOpen = browserFake.source.open.bind(browserFake.source);
    browserFake.source.open = (roomId, deviceId, events) =>
      baseOpen(roomId, deviceId, {
        ...events,
        ready(session: RoomSession) {
          events.ready({
            ...session,
            canvas: () => {
              canvasLoaderSpy();
              return Promise.reject(new Error('should not load in chat-only room'));
            },
          });
        },
      });

    const plane = new InThreadDataPlane(browserFake.source);
    expect(plane.canvasAdapter).toBeDefined();
    await plane.start(ENTRY_FIXTURE);
    await plane.open('room-chat-only', DEFAULT_TIMELINE_VIEW);
    // Opening a normal chat-only room MUST NOT invoke the lazy canvas loader!
    expect(canvasLoaderSpy).not.toHaveBeenCalled();
    plane.dispose();
  });

  it('delegates canvasAdapter lazily and routes livePort directly from session.canvas.subscribeLive with 0 DataEvents', async () => {
    const liveListeners = new Map<string, Set<(msg: CanvasLivePortMessageLike) => void>>();
    const unsubSpy = vi.fn();
    const sendLiveCursorSpy = vi.fn();

    const mockCanvas: RoomSessionCanvas = {
      getState: vi.fn(() => 'ready' as const),
      activateFromPeer: vi.fn(async () => undefined),
      subscribeState: vi.fn(() => () => undefined),
      subscribeCanvases: vi.fn(() => () => undefined),
      listCanvases: vi.fn(async () => [{ id: 'cv-1', title: 'Board', objectCount: 0, createdAt: 1, updatedAt: 1 }]),
      createCanvas: vi.fn(async title => ({ id: 'cv-2', title, objectCount: 0, createdAt: 2, updatedAt: 2 })),
      renameCanvas: vi.fn(async (id, title) => ({ id, title, objectCount: 0, createdAt: 1, updatedAt: 3 })),
      archiveCanvas: vi.fn(async () => undefined),
      loadCanvas: vi.fn(async id => ({
        summary: { id, title: 'Board', objectCount: 0, createdAt: 1, updatedAt: 1 },
        objects: [],
        rev: 1,
      })),
      applyBatch: vi.fn(async id => ({
        summary: { id, title: 'Board', objectCount: 0, createdAt: 1, updatedAt: 2 },
        objects: [],
        rev: 2,
      })),
      undo: vi.fn(async () => null),
      redo: vi.fn(async () => null),
      canUndo: vi.fn(() => false),
      canRedo: vi.fn(() => false),
      subscribe: vi.fn(() => () => undefined),
      subscribeLive: vi.fn((canvasId, listener) => {
        let set = liveListeners.get(canvasId);
        if (!set) {
          set = new Set();
          liveListeners.set(canvasId, set);
        }
        set.add(listener);
        return () => {
          set.delete(listener);
          unsubSpy();
        };
      }),
      sendLiveCursor: sendLiveCursorSpy,
      close: vi.fn(async () => undefined),
    };

    const fake = makeFakeRoomSource({ isLocal: false });
    const baseOpen = fake.source.open.bind(fake.source);
    fake.source.open = (roomId, deviceId, events) =>
      baseOpen(roomId, deviceId, {
        ...events,
        ready(session: RoomSession) {
          events.ready({ ...session, canvas: () => Promise.resolve(mockCanvas) });
        },
      });

    const plane = new InThreadDataPlane(fake.source);
    expect(plane.canvasAdapter).toBeDefined();

    await plane.start(ENTRY_FIXTURE);
    await plane.open('room-1', DEFAULT_TIMELINE_VIEW);

    // Adapter delegates lazily to RoomSession.canvas().
    const canvases = await plane.canvasAdapter!.listCanvases('room-1');
    expect(canvases).toHaveLength(1);
    expect(canvases[0]?.id).toBe('cv-1');

    plane.canvasAdapter!.sendLiveCursor?.('room-1', 'cv-1', {
      sessionId: 'self',
      memberId: 'm1',
      name: 'Ada',
      colorIndex: 1,
      x: 50,
      y: 75,
    });
    expect(sendLiveCursorSpy).toHaveBeenCalledWith('cv-1', { x: 50, y: 75 });

    // Collect DataEvents to prove live cursor frames NEVER enter DataEvent.
    const emittedEvents: DataEvent[] = [];
    const unsubEvents = plane.events(batch => emittedEvents.push(...batch));

    const port1 = await plane.livePort('room-1', 'cv-1');
    const received: unknown[] = [];
    port1.onmessage = ev => received.push(ev.data);

    await vi.waitFor(() => {
      expect(liveListeners.get('cv-1')?.size).toBe(1);
    });

    const payload: CanvasLivePortMessageLike = {
      kind: 'cursors',
      cursors: [{ sessionId: 'peer-1', memberId: 'm2', name: 'Bob', colorIndex: 2, x: 100, y: 200, ts: 123 }],
    };
    for (const fn of liveListeners.get('cv-1') ?? []) fn(payload);

    await vi.waitFor(() => {
      expect(received).toEqual([payload]);
    });
    expect(emittedEvents).toEqual([]);

    // Acquiring a newer port replaces port1 and unsubscribes the old listener; releasing stale port1 must not touch port2.
    const port2 = await plane.livePort('room-1', 'cv-1');
    await vi.waitFor(() => {
      expect(unsubSpy).toHaveBeenCalledTimes(1);
    });
    plane.releaseLivePort('room-1', 'cv-1', port1);
    expect(unsubSpy).toHaveBeenCalledTimes(1);

    // Releasing active port2 unsubscribes cleanly.
    plane.releaseLivePort('room-1', 'cv-1', port2);
    expect(unsubSpy).toHaveBeenCalledTimes(2);

    port1.close();
    port2.close();
    unsubEvents();
    plane.dispose();
  });
});
