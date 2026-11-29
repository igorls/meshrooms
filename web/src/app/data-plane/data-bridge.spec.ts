import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { Visibility } from '../platform/visibility';
import { DATA_PLANE, type DataPlane } from './data-plane';
import { DataBridge, type DataEventSink } from './data-bridge';
import type { DataEvent } from './protocol.model';

function makeMockDataPlane() {
  const listeners = new Set<(batch: readonly DataEvent[]) => void>();
  const visibilityCalls: Array<'visible' | 'hidden'> = [];
  const pageCalls: Array<{ roomId: string; req: unknown }> = [];

  const plane = {
    isLocal: false,
    label: 'Mock',
    start: async () => ({ deviceId: 'dev-1', recent: [], name: 'Alex' }),
    health: async () => ({}),
    roomInfo: async () => ({ title: 'Room' }),
    roomOrigin: () => 'https://example.test',
    open: async () => undefined,
    close: async () => undefined,
    leave: () => undefined,
    forget: async () => [],
    setView: () => undefined,
    page: async (roomId: string, req: unknown) => {
      pageCalls.push({ roomId, req });
      return { ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } };
    },
    command: async () => ({}),
    session: async () => undefined,
    avatars: { acquire: () => 'pending', release: () => undefined },
    livePort: async () => new MessageChannel().port2,
    setVisibility: (state: 'visible' | 'hidden') => {
      visibilityCalls.push(state);
    },
    events: (listener: (batch: readonly DataEvent[]) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as DataPlane;

  return {
    plane,
    visibilityCalls,
    pageCalls,
    emit: (batch: readonly DataEvent[]) => {
      for (const l of listeners) l(batch);
    },
  };
}

describe('DataBridge', () => {
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });

  it('applies counts within 1.1s when tab hides while a frame is pending, and flushes held deltas on return to visible', () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });

    const mock = makeMockDataPlane();
    TestBed.configureTestingModule({
      providers: [
        Visibility,
        DataBridge,
        { provide: DATA_PLANE, useValue: mock.plane },
      ],
    });

    const bridge = TestBed.inject(DataBridge);
    TestBed.tick();

    const applied: Array<{ events: readonly DataEvent[]; hidden: boolean }> = [];
    const sink: DataEventSink = {
      applyEvents: (events, ctx) => applied.push({ events, hidden: ctx.hidden }),
    };
    bridge.registerSink(sink);

    // Emit counts + timeline delta, then tab hides before rAF fires.
    mock.emit([
      { t: 'counts', counts: { 'room-1': { unread: 3, mentions: 1 } } },
      {
        t: 'timeline.delta',
        roomId: 'room-1',
        rev: 1,
        ops: [{ op: 'remove', key: 'k1' }],
        window: { hasOlder: false, hasNewer: false, newerUnread: 0 },
      },
    ]);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    TestBed.tick();

    vi.advanceTimersByTime(1050);
    expect(applied).toHaveLength(1);
    expect(applied[0].hidden).toBe(true);
    expect(applied[0].events.map(e => e.t)).toEqual(['counts']);

    // Become visible -> held timeline delta flushes at once.
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    TestBed.tick();

    expect(applied).toHaveLength(2);
    expect(applied[1].hidden).toBe(false);
    expect(applied[1].events.map(e => e.t)).toEqual(['timeline.delta']);
  });

  it('compacts held timeline deltas while hidden and requests reset past 500 ops', () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });

    const mock = makeMockDataPlane();
    TestBed.configureTestingModule({
      providers: [
        Visibility,
        DataBridge,
        { provide: DATA_PLANE, useValue: mock.plane },
      ],
    });

    const bridge = TestBed.inject(DataBridge);
    TestBed.tick();

    const resets: string[] = [];
    const applied: DataEvent[] = [];
    bridge.registerSink({
      applyEvents: events => applied.push(...events),
      onResetNeeded: roomId => resets.push(roomId),
    });

    for (let i = 0; i < 505; i++) {
      mock.emit([
        {
          t: 'timeline.delta',
          roomId: 'room-1',
          rev: i + 1,
          ops: [{ op: 'remove', key: `k-${String(i)}` }],
          window: { hasOlder: false, hasNewer: false, newerUnread: 0 },
        },
      ]);
    }

    vi.advanceTimersByTime(1050);
    expect(applied).toHaveLength(0);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    TestBed.tick();

    expect(resets).toEqual(['room-1']);
    expect(mock.pageCalls).toEqual([{ roomId: 'room-1', req: { newest: true } }]);
  });
});
