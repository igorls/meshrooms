import { TestBed } from '@angular/core/testing';
import type { RoomSource } from '@domain/browser/source';
import { ENTRY_CONTEXT, type EntryContext } from '../boot/entry-context';
import {
  DATA_PLANE,
  DATA_PLANE_FACTORY,
  LOCAL_SOURCE,
  ROOM_SOURCE,
  provideDataPlane,
  type DataPlane,
} from './data-plane';

function makeEntry(overrides: Partial<EntryContext> = {}): EntryContext {
  return {
    isLocal: false,
    accessTicket: null,
    pairLink: null,
    hostPins: {},
    createRoomHash: false,
    desktopAppHash: false,
    locale: 'en',
    formatLocale: 'en-US',
    ...overrides,
  };
}

describe('provideDataPlane', () => {
  it('constructs DataPlane from ROOM_SOURCE and DATA_PLANE_FACTORY for hosted pages', () => {
    const fakeSource = { label: 'browser-source' } as unknown as RoomSource;
    const fakePlane = { isLocal: false, label: 'browser' } as unknown as DataPlane;
    const receivedTickets: Array<string | null> = [];
    const receivedSources: RoomSource[] = [];

    TestBed.configureTestingModule({
      providers: [
        provideDataPlane(),
        { provide: ENTRY_CONTEXT, useValue: makeEntry({ isLocal: false, accessTicket: null }) },
        {
          provide: ROOM_SOURCE,
          useValue: (ticket: string | null) => {
            receivedTickets.push(ticket);
            return fakeSource;
          },
        },
        {
          provide: DATA_PLANE_FACTORY,
          useValue: (source: RoomSource) => {
            receivedSources.push(source);
            return fakePlane;
          },
        },
      ],
    });

    const plane = TestBed.inject(DATA_PLANE);
    expect(plane).toBe(fakePlane);
    expect(receivedTickets).toEqual([null]);
    expect(receivedSources).toEqual([fakeSource]);
  });

  it('passes accessTicket through LOCAL_SOURCE alias for local pages', () => {
    const fakeSource = { label: 'local-source' } as unknown as RoomSource;
    const fakePlane = { isLocal: true, label: 'local' } as unknown as DataPlane;
    const receivedTickets: Array<string | null> = [];

    TestBed.configureTestingModule({
      providers: [
        provideDataPlane(),
        { provide: ENTRY_CONTEXT, useValue: makeEntry({ isLocal: true, accessTicket: 'tkt-123' }) },
        {
          provide: LOCAL_SOURCE,
          useValue: (ticket: string | null) => {
            receivedTickets.push(ticket);
            return fakeSource;
          },
        },
        { provide: DATA_PLANE_FACTORY, useValue: () => fakePlane },
      ],
    });

    expect(TestBed.inject(DATA_PLANE)).toBe(fakePlane);
    expect(receivedTickets).toEqual(['tkt-123']);
  });

  it('throws a clear error when ROOM_SOURCE is not provided', () => {
    TestBed.configureTestingModule({
      providers: [
        provideDataPlane(),
        { provide: ENTRY_CONTEXT, useValue: makeEntry({ isLocal: true }) },
      ],
    });

    expect(() => TestBed.inject(DATA_PLANE)).toThrow('The local page started without its room source.');
  });

  it('throws a clear error when DATA_PLANE_FACTORY is not provided', () => {
    TestBed.configureTestingModule({
      providers: [
        provideDataPlane(),
        { provide: ENTRY_CONTEXT, useValue: makeEntry({ isLocal: false }) },
        { provide: ROOM_SOURCE, useValue: () => ({}) as unknown as RoomSource },
      ],
    });

    expect(() => TestBed.inject(DATA_PLANE)).toThrow('The page started without its data plane factory.');
  });
});
