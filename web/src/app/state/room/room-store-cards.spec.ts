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

  it('surfaces verified operator trust only when roster trust is healthy and fails closed on network, stale, removed or reassigned state', () => {
    TestBed.configureTestingModule({
      providers: [
        RoomStore,
        { provide: ROOM_ID, useValue: ROOM },
        { provide: DATA_PLANE, useValue: { isLocal: false, label: 'test', events: () => () => undefined, setVisibility: () => undefined } as unknown as DataPlane },
      ],
    });
    const store = TestBed.inject(RoomStore);

    // Before status arrives: no verified ownMember or deviceOperators.
    expect(store.cardOperatorTrust(ROOM)).toEqual({ unconfirmed: [], waiting: false });
    expect(store.cardOperatorTrust(ROOM)?.ownMember).toBeUndefined();
    expect(store.cardOperatorTrust(ROOM)?.deviceOperators).toBeUndefined();

    const healthyTrust = {
      unconfirmed: [],
      waiting: false,
      ownMember: 'm-reader',
      deviceAdmissions: { 'dev-own': 10, 'dev-other': 11 },
      deviceOperators: {
        'dev-own': { memberId: 'm-agent-own', operatorId: 'm-reader' },
        'dev-other': { memberId: 'm-agent-other', operatorId: 'm-someone-else' },
      },
    };
    store.applyStatus(1, { memberId: 'm-reader', trust: healthyTrust });
    expect(store.cardOperatorTrust(ROOM)).toEqual(healthyTrust);
    // Wrong room always fails closed.
    expect(store.cardOperatorTrust('other-room')).toBeUndefined();

    // Network problem fails closed, clearing restores verified trust.
    store.applyEvents([{ t: 'network', roomId: ROOM, problem: 'offline' }]);
    expect(store.cardOperatorTrust(ROOM)).toBeUndefined();
    store.clearNetwork();
    expect(store.cardOperatorTrust(ROOM)).toEqual(healthyTrust);

    // Every degraded trust state fails closed.
    let rev = 2;
    for (const degraded of [
      { waiting: true },
      { stale: true },
      { behind: true },
      { held: true },
      { relink: true },
      { hostChanged: { anchored: 'h1', served: 'h2' } },
      { lost: true },
    ]) {
      store.applyStatus(rev++, { trust: { ...healthyTrust, ...degraded } });
      expect(store.cardOperatorTrust(ROOM)).toBeUndefined();
    }

    // Removed agent disappears from verified deviceOperators.
    store.applyStatus(rev++, {
      trust: {
        ...healthyTrust,
        deviceAdmissions: { 'dev-other': 11 },
        deviceOperators: { 'dev-other': { memberId: 'm-agent-other', operatorId: 'm-someone-else' } },
      },
    });
    expect(store.cardOperatorTrust(ROOM)?.deviceOperators?.['dev-own']).toBeUndefined();

    // Re-admitted under another operator reflects the new verified operator.
    store.applyStatus(rev++, {
      trust: {
        ...healthyTrust,
        deviceAdmissions: { 'dev-own': 20, 'dev-other': 11 },
        deviceOperators: {
          'dev-own': { memberId: 'm-agent-own', operatorId: 'm-someone-else' },
          'dev-other': { memberId: 'm-agent-other', operatorId: 'm-someone-else' },
        },
      },
    });
    expect(store.cardOperatorTrust(ROOM)?.deviceOperators?.['dev-own']).toEqual({
      memberId: 'm-agent-own',
      operatorId: 'm-someone-else',
    });
  });
});
