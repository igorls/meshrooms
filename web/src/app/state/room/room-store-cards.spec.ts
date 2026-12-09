import { TestBed } from '@angular/core/testing';
import type { BrowserDevice, FormerDevice } from '@domain/browser/protocol';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { CardTrust } from '../prefs/card-trust';
import { ROOM_ID } from './room-context';
import { RoomStore } from './room-store';

const ROOM = 'room-store-cards';
const device = (id: string): BrowserDevice => ({ id, publicKey: 'k', label: id, memberId: `m-${id}`, admittedAt: 1 });
const former = (id: string): FormerDevice => ({ id, publicKey: 'k', memberId: `m-${id}` });

describe('RoomStore and the always-show choice for cards (#407)', () => {
  it('drops old choices when a device is removed or readmitted and keeps a fresh choice for its new admission', () => {
    TestBed.configureTestingModule({ providers: [
        RoomStore,
        { provide: ROOM_ID, useValue: ROOM },
        { provide: DATA_PLANE, useValue: { isLocal: false, label: 'test', events: () => () => undefined, setVisibility: () => undefined } as unknown as DataPlane },
      ],
     });
    const trust = TestBed.inject(CardTrust);
    const store = TestBed.inject(RoomStore);
    for (const id of ['dev-a', 'dev-b', 'dev-c']) trust.setAlways(ROOM, id, 10, true);

    store.applyStatus(1, { devices: [device('dev-a'), device('dev-b'), device('dev-c')], formerDevices: [], trust: { unconfirmed: [], waiting: false, deviceAdmissions: { 'dev-a': 10, 'dev-b': 10, 'dev-c': 10 } } });
    expect(['dev-a', 'dev-b', 'dev-c'].map(id => trust.always(ROOM, id, 10))).toEqual([true, true, true]);

    // A second tab already saw dev-c return and recorded a fresh choice before this tab received the removal.
    trust.setAlways(ROOM, 'dev-c', 20, true);
    store.applyStatus(2, { trust: { unconfirmed: [], waiting: false, deviceAdmissions: { 'dev-a': 10 } } });
    expect(trust.always(ROOM, 'dev-c', 20)).toBe(true);
    trust.setAlways(ROOM, 'dev-c', 20, false);
    // dev-c now returns on this tab too; the room service still reports it in both lists.
    store.applyStatus(3, { devices: [device('dev-a'), device('dev-c')], formerDevices: [former('dev-b'), former('dev-c')], trust: { unconfirmed: [], waiting: false, deviceAdmissions: { 'dev-a': 10, 'dev-c': 20 } } });
    const displayed = (id: string) => trust.always(ROOM, id, store.cardAdmission(ROOM, id));
    expect(['dev-a', 'dev-b', 'dev-c'].map(displayed)).toEqual([true, false, false]);
    trust.setAlways(ROOM, 'dev-c', store.cardAdmission(ROOM, 'dev-c'), true);
    store.applyStatus(4, { formerDevices: [former('dev-b'), former('dev-c')] });
    expect(displayed('dev-c')).toBe(true);
    store.applyStatus(5, { trust: { unconfirmed: [], waiting: false, stale: true, deviceAdmissions: { 'dev-c': 20 } } });
    expect(displayed('dev-c')).toBe(false);

    trust.forgetRoom(ROOM);
  });
});
