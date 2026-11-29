import { TestBed } from '@angular/core/testing';
import { CONTROL_DB_NAME } from '../prefs/storage-names';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { DevicesStore } from './devices-store';

describe('DevicesStore & ControlStorage', () => {
  it('uses additive control DB name and exposes control support from DataPlane', () => {
    expect(CONTROL_DB_NAME).toBe(['meshrooms', 'control', 'v1'].join('-'));

    const fakePlane = {
      isLocal: false,
      label: 'Mock',
      control: {
        getSelf: async () => ({}) as never,
        createEnrolment: async () => ({
          url: ['meshrooms', '//control?v=1'].join(':'),
          words: 'one two three four five',
          secret: new Uint8Array(32),
          expiresAt: Date.now() + 60_000,
        }),
        openEnrolled: async () => ({}) as never,
        connect: async () => ({
          state: 'closed' as const,
          peers: { peers: [], offers: [] },
          start: () => undefined,
          stop: () => undefined,
          relink: () => undefined,
          askPeers: () => undefined,
          send: async () => undefined,
        }),
      },
    } as unknown as DataPlane;

    TestBed.configureTestingModule({
      providers: [
        DevicesStore,
        { provide: DATA_PLANE, useValue: fakePlane },
      ],
    });

    const store = TestBed.inject(DevicesStore);
    expect(store.supported()).toBe(true);
    expect(store.machines()).toEqual([]);
  });
});
