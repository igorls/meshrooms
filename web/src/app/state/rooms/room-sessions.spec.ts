import { TestBed } from '@angular/core/testing';
import { ActivatedRouteSnapshot } from '@angular/router';
import { RoomRouteReuse } from '../../boot/room-route-reuse';
import { TabTitle } from '../../boot/tab-title';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';
import { Visibility } from '../../platform/visibility';
import { RoomSessions } from './room-sessions';
import { RoomsStore } from './rooms-store';

describe('RoomSessions', () => {
  it('awaits close before opening next room, calls leave, then calls setForeground(newId)', async () => {
    const trace: string[] = [];
    let releaseClose!: () => void;

    const fakePlane = {
      isLocal: false,
      label: 'Mock',
      events: () => () => undefined,
      setVisibility: () => undefined,
      start: async () => ({ deviceId: 'dev-1', recent: [], name: 'Alex' }),
      open: async (roomId: string) => {
        trace.push(`open:${roomId}`);
      },
      close: async (roomId: string) => {
        trace.push(`close-start:${roomId}`);
        await new Promise<void>(resolve => { releaseClose = resolve; });
        trace.push(`close-end:${roomId}`);
      },
      leave: (roomId: string) => {
        trace.push(`leave:${roomId}`);
      },
      setForeground: (roomId: string) => {
        trace.push(`setForeground:${roomId}`);
      },
    } as unknown as DataPlane;

    TestBed.configureTestingModule({
      providers: [
        Visibility,
        DataBridge,
        RoomsStore,
        RoomSessions,
        { provide: DATA_PLANE, useValue: fakePlane },
        { provide: TabTitle, useValue: { setCounts: () => undefined, setBaseTitle: () => undefined } },
        { provide: Copy, useValue: { select: () => () => ({ appName: 'Meshrooms' }) } },
      ],
    });

    const sessions = TestBed.inject(RoomSessions);
    const view = { zoom: 'focused' as const, expandedStacks: [], expandedFolds: [] };

    await sessions.open('room-a', view);
    expect(trace).toEqual(['setForeground:room-a', 'open:room-a']);

    trace.length = 0;
    const switchPromise = sessions.open('room-b', view);
    await Promise.resolve();
    expect(trace).toEqual(['close-start:room-a']);

    releaseClose();
    await switchPromise;
    expect(trace).toEqual([
      'close-start:room-a',
      'close-end:room-a',
      'leave:room-a',
      'setForeground:',
      'setForeground:room-b',
      'open:room-b',
    ]);
    expect(sessions.currentRoomId()).toBe('room-b');
  });

  it('RoomRouteReuse returns false when room id differs and true when same', () => {
    const reuse = new RoomRouteReuse();
    const routeConfig = { path: 'r/:id' };
    const snapA = { routeConfig, params: { id: 'room-a' } } as unknown as ActivatedRouteSnapshot;
    const snapA2 = { routeConfig, params: { id: 'room-a' } } as unknown as ActivatedRouteSnapshot;
    const snapB = { routeConfig, params: { id: 'room-b' } } as unknown as ActivatedRouteSnapshot;
    const snapHome = { routeConfig: { path: 'rooms' }, params: {} } as unknown as ActivatedRouteSnapshot;

    expect(reuse.shouldReuseRoute(snapB, snapA)).toBe(false);
    expect(reuse.shouldReuseRoute(snapA2, snapA)).toBe(true);
    expect(reuse.shouldReuseRoute(snapHome, snapA)).toBe(false);
    expect(reuse.shouldDetach()).toBe(false);
    expect(reuse.shouldAttach()).toBe(false);
    expect(reuse.retrieve()).toBeNull();
  });
});
