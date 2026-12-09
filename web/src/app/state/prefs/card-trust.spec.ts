import { DOCUMENT } from '@angular/common';
import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { delay } from '../../platform/timers';
import { CARD_UNASKED_SETTLE_MS, CardTrust } from './card-trust';
import { forgetCardAdmissions } from './card-trust-forget';
import { STORAGE_PREFIXES } from './storage-names';

function restoredTab(store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, type: NavigationTimingType | undefined) {
  const view = Object.assign(new EventTarget(), {
    localStorage, sessionStorage: store, history: { state: structuredClone(window.history.state) },
    performance: { getEntriesByType: () => type ? [{ type }] : [] },
  });
  return createEnvironmentInjector(
    [CardTrust, { provide: DOCUMENT, useValue: { defaultView: view } }], TestBed.inject(EnvironmentInjector),
  );
}

describe('CardTrust', () => {
  beforeEach(() => {
    for (const room of ['room-1', 'room-2']) {
      localStorage.removeItem(STORAGE_PREFIXES.cardsAlways + room);
      sessionStorage.removeItem(STORAGE_PREFIXES.cardsUnasked + room);
    }
    TestBed.resetTestingModule();
  });

  it('asks by default, and remembers a choice per room and per signing device', () => {
    const trust = TestBed.inject(CardTrust);
    expect(trust.always('room-1', 'device-a', 10)).toBe(false);
    trust.setAlways('room-1', 'device-a', 10, true);
    expect(trust.always('room-1', 'device-a', 10)).toBe(true);
    expect(trust.always('room-1', 'device-b', 10)).toBe(false);
    expect(trust.always('room-2', 'device-a', 10)).toBe(false);
    expect(JSON.parse(localStorage.getItem(STORAGE_PREFIXES.cardsAlways + 'room-1') ?? '[]')).toEqual(['device-a:10']);
  });

  it('keeps the choice across a reload and drops it when turned off', () => {
    TestBed.inject(CardTrust).setAlways('room-1', 'device-a', 10, true);
    TestBed.resetTestingModule();
    const again = TestBed.inject(CardTrust);
    expect(again.always('room-1', 'device-a', 10)).toBe(true);
    again.setAlways('room-1', 'device-a', 10, false);
    expect(again.always('room-1', 'device-a', 10)).toBe(false);
    expect(localStorage.getItem(STORAGE_PREFIXES.cardsAlways + 'room-1')).toBe('[]');
  });

  it('remembers a card taken down by its file, per room, for this visit only, and forgets the oldest past its cap', () => {
    const trust = TestBed.inject(CardTrust);
    expect(trust.stopped('room-1', 'sha-a')).toBeNull();
    trust.stop('room-1', 'sha-a', 'moved');
    trust.stop('room-1', 'sha-a', 'misbehaved');
    expect(trust.stopped('room-1', 'sha-a')).toBe('moved');
    expect(trust.stopped('room-2', 'sha-a')).toBeNull();
    for (let i = 0; i < 300; i++) trust.stop('room-1', `sha-${String(i)}`, 'misbehaved');
    expect(trust.stopped('room-1', 'sha-a')).toBeNull();
    expect(trust.stopped('room-1', 'sha-299')).toBe('misbehaved');
    TestBed.resetTestingModule();
    expect(TestBed.inject(CardTrust).stopped('room-1', 'sha-299')).toBeNull();
  });

  it('drops the choice for devices that left the room, and everything when the reader leaves it', () => {
    const trust = TestBed.inject(CardTrust);
    trust.setAlways('room-1', 'device-a', 10, true);
    trust.setAlways('room-1', 'device-b', 10, true);
    trust.setAlways('room-2', 'device-a', 10, true);
    trust.stop('room-1', 'sha-a', 'moved');
    forgetCardAdmissions(document, 'room-1', [['device-a', 10], ['device-never-chosen', 10]]);
    expect(trust.always('room-1', 'device-a', 10)).toBe(false);
    expect(trust.always('room-1', 'device-b', 10)).toBe(true);
    trust.forgetRoom('room-1');
    expect(trust.always('room-1', 'device-b', 10)).toBe(false);
    expect(trust.stopped('room-1', 'sha-a')).toBeNull();
    expect(localStorage.getItem(STORAGE_PREFIXES.cardsAlways + 'room-1')).toBeNull();
    expect(trust.always('room-2', 'device-a', 10)).toBe(true);
    trust.forgetRoom('room-2');
  });

  it('asks again for legacy choices and when the reader returns to a different signed admission', () => {
    const key = STORAGE_PREFIXES.cardsAlways + 'room-1';
    localStorage.setItem(key, JSON.stringify(['device-a']));
    const first = TestBed.inject(CardTrust);
    expect(first.always('room-1', 'device-a', 10)).toBe(false);
    first.setAlways('room-1', 'device-a', 10, true);
    first.shownUnasked('room-1', 'device-a', 10);

    // Another tab observed the new membership and chose it while the first tab was away.
    first.setAlways('room-1', 'device-a', 21, true);
    forgetCardAdmissions(document, 'room-1', [['device-a', 10]]);
    TestBed.resetTestingModule();
    const next = TestBed.inject(CardTrust);
    expect(next.always('room-1', 'device-a', 21)).toBe(true);
    expect(next.always('room-1', 'device-a', 10)).toBe(false);
    expect(next.always('room-1', 'device-a', undefined)).toBe(false);
    next.setAlways('room-1', 'device-a', undefined, true);
    expect(next.always('room-1', 'device-a', 30)).toBe(false);
  });

  it('reads a damaged record as no choice', () => {
    localStorage.setItem(STORAGE_PREFIXES.cardsAlways + 'room-1', '{"device-a":true}');
    localStorage.setItem(STORAGE_PREFIXES.cardsAlways + 'room-2', 'not json');
    const trust = TestBed.inject(CardTrust);
    expect(trust.always('room-1', 'device-a', 10)).toBe(false);
    expect(trust.always('room-2', 'device-a', 10)).toBe(false);
  });

  it('stops showing a sender without asking after a page that went away right after showing its card', () => {
    const trust = TestBed.inject(CardTrust);
    trust.setAlways('room-1', 'device-a', 10, true);
    trust.setAlways('room-1', 'device-b', 10, true);
    trust.shownUnasked('room-1', 'device-a', 10);
    expect(JSON.parse(sessionStorage.getItem(STORAGE_PREFIXES.cardsUnasked + 'room-1') ?? '[]')).toEqual([expect.stringMatching(/\|device-a:10$/)]);

    TestBed.resetTestingModule();
    const tab = restoredTab(sessionStorage, 'reload');
    try {
      const next = tab.get(CardTrust);
      expect(next.always('room-1', 'device-a', 10)).toBe(false);
      expect(next.always('room-1', 'device-b', 10)).toBe(true);
      expect(sessionStorage.getItem(STORAGE_PREFIXES.cardsUnasked + 'room-1')).toBeNull();
      expect(JSON.parse(localStorage.getItem(STORAGE_PREFIXES.cardsAlways + 'room-1') ?? '[]')).toEqual(['device-b:10']);
    } finally { tab.destroy(); }
  });

  it.each(['read', 'write'] as const)('keeps asking after a failed shared consent %s during reload', failure => {
    const original = TestBed.inject(CardTrust);
    original.setAlways('room-1', 'device-a', 10, true);
    original.setAlways('room-1', 'device-b', 20, true);
    expect(original.shownUnasked('room-1', 'device-a', 10)).toBe(true);
    TestBed.resetTestingModule();
    const getLocal = localStorage.getItem.bind(localStorage), getTab = sessionStorage.getItem.bind(sessionStorage);
    const setLocal = localStorage.setItem.bind(localStorage), setTab = sessionStorage.setItem.bind(sessionStorage);
    const getStub = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
      if (this === localStorage && failure === 'read') throw new DOMException('Blocked', 'SecurityError');
      return this === localStorage ? getLocal(key) : getTab(key);
    });
    const setStub = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (this === localStorage && failure === 'write') throw new DOMException('Full', 'QuotaExceededError');
      if (this === localStorage) setLocal(key, value);
      else setTab(key, value);
    });
    const tab = restoredTab(sessionStorage, 'reload');
    try {
      expect(tab.get(CardTrust).always('room-1', 'device-a', 10)).toBe(false);
    } finally { tab.destroy(); getStub.mockRestore(); setStub.mockRestore(); }
    const next = restoredTab(sessionStorage, 'reload');
    try {
      expect(next.get(CardTrust).always('room-1', 'device-a', 10)).toBe(false);
      expect(next.get(CardTrust).shownUnasked('room-1', 'device-a', 10)).toBe(false);
      expect(next.get(CardTrust).always('room-1', 'device-b', 20)).toBe(true);
      expect(JSON.parse(localStorage.getItem(STORAGE_PREFIXES.cardsAlways + 'room-1') ?? '[]')).toEqual(['device-a:10', 'device-b:20']);
    } finally { next.destroy(); }
  });

  it('requires the session marker to be stored before showing a card automatically', () => {
    const trust = TestBed.inject(CardTrust);
    trust.setAlways('room-1', 'device-a', 10, true);
    const setLocal = localStorage.setItem.bind(localStorage);
    const stub = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (this === sessionStorage) throw new DOMException('Full', 'QuotaExceededError');
      setLocal(key, value);
    });
    try {
      expect(trust.shownUnasked('room-1', 'device-a', 10)).toBe(false);
      expect(trust.always('room-1', 'device-a', 10)).toBe(true);
    } finally { stub.mockRestore(); }
  });

  it('shares consent between two live tabs and recovers the marker when its own tab reloads', () => {
    const first = TestBed.inject(CardTrust);
    first.setAlways('room-1', 'device-a', 10, true);
    first.shownUnasked('room-1', 'device-a', 10);
    const key = STORAGE_PREFIXES.cardsUnasked + 'room-1';
    const inherited = sessionStorage.getItem(key);
    expect(inherited).toBeTruthy();
    // A real same-origin opener copies this value into the new tab's session storage, but not its history entry.
    const entries = new Map([[key, String(inherited)]]);
    const view = Object.assign(new EventTarget(), { localStorage, history: { state: null }, sessionStorage: {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => { entries.set(key, value); },
      removeItem: (key: string) => { entries.delete(key); },
    } });
    const otherTab = createEnvironmentInjector(
      [CardTrust, { provide: DOCUMENT, useValue: { defaultView: view } }], TestBed.inject(EnvironmentInjector),
    );
    try {
      expect(otherTab.get(CardTrust).always('room-1', 'device-a', 10)).toBe(true);
      expect(first.always('room-1', 'device-a', 10)).toBe(true);
    } finally { otherTab.destroy(); }

    TestBed.resetTestingModule();
    expect(TestBed.inject(CardTrust).always('room-1', 'device-a', 10)).toBe(false);
  });

  it.each(['back_forward', undefined] as const)('asks in a duplicated tab without revoking its source on navigation %s', type => {
    const source = TestBed.inject(CardTrust);
    source.setAlways('room-1', 'device-a', 10, true);
    source.setAlways('room-1', 'device-b', 12, true);
    expect(source.shownUnasked('room-1', 'device-a', 10)).toBe(true);
    const markKey = STORAGE_PREFIXES.cardsUnasked + 'room-1';
    const copy = new Map([[markKey, String(sessionStorage.getItem(markKey))]]);
    const storage = {
      getItem: (key: string) => copy.get(key) ?? null,
      setItem: (key: string, value: string) => { copy.set(key, value); },
      removeItem: (key: string) => { copy.delete(key); },
    };
    const duplicate = restoredTab(storage, type);
    try {
      const trust = duplicate.get(CardTrust);
      expect(trust.always('room-1', 'device-a', 10)).toBe(false);
      expect(trust.shownUnasked('room-1', 'device-a', 10)).toBe(false);
      expect(trust.always('room-1', 'device-b', 12)).toBe(true);
    } finally { duplicate.destroy(); }
    const reload = restoredTab(storage, 'reload');
    try {
      const trust = reload.get(CardTrust);
      expect(trust.always('room-1', 'device-a', 10)).toBe(false);
      trust.setAlways('room-1', 'device-a', 10, true);
      expect(trust.always('room-1', 'device-a', 10)).toBe(true);
    } finally { reload.destroy(); }
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_PREFIXES.cardsAlways + 'room-1' }));
    expect(source.always('room-1', 'device-a', 10)).toBe(true);
    expect(sessionStorage.getItem(markKey)).toBeTruthy();
  });

  it('retains consent through a status refresh and a change from another tab', () => {
    const trust = TestBed.inject(CardTrust);
    trust.setAlways('room-1', 'device-a', 10, true);
    trust.shownUnasked('room-1', 'device-a', 10);
    forgetCardAdmissions(document, 'room-1', [['device-b', 10]]);
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_PREFIXES.cardsAlways + 'room-1' }));
    expect(trust.always('room-1', 'device-a', 10)).toBe(true);
    expect(sessionStorage.getItem(STORAGE_PREFIXES.cardsUnasked + 'room-1')).toBeTruthy();
    expect(localStorage.getItem(STORAGE_PREFIXES.cardsUnasked + 'room-1')).toBeNull();
  });

  it('clears the mark once the page has stayed alive, so the choice holds on the next load', async () => {
    vi.useFakeTimers();
    try {
      const trust = TestBed.inject(CardTrust);
      trust.setAlways('room-1', 'device-a', 10, true);
      trust.shownUnasked('room-1', 'device-a', 10);
      trust.shownUnasked('room-1', 'device-a', 10);
      vi.advanceTimersByTime(CARD_UNASKED_SETTLE_MS - 1);
      expect(sessionStorage.getItem(STORAGE_PREFIXES.cardsUnasked + 'room-1')).not.toBeNull();
      vi.advanceTimersByTime(2);
      expect(sessionStorage.getItem(STORAGE_PREFIXES.cardsUnasked + 'room-1')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    TestBed.resetTestingModule();
    expect(TestBed.inject(CardTrust).always('room-1', 'device-a', 10)).toBe(true);
    await delay(0);
  });

  it('does not write back a choice another tab dropped', () => {
    const trust = TestBed.inject(CardTrust);
    trust.setAlways('room-1', 'device-a', 10, true);
    trust.setAlways('room-1', 'device-b', 10, true);
    // Another tab drops device-a; this tab still holds the old list in memory.
    localStorage.setItem(STORAGE_PREFIXES.cardsAlways + 'room-1', JSON.stringify(['device-b:10']));
    trust.setAlways('room-1', 'device-c', 10, true);
    expect(JSON.parse(localStorage.getItem(STORAGE_PREFIXES.cardsAlways + 'room-1') ?? '[]')).toEqual(['device-b:10', 'device-c:10']);
    expect(trust.always('room-1', 'device-a', 10)).toBe(false);

    // And it hears of the change without writing anything itself.
    localStorage.setItem(STORAGE_PREFIXES.cardsAlways + 'room-1', JSON.stringify(['device-c:10']));
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_PREFIXES.cardsAlways + 'room-1' }));
    expect(trust.always('room-1', 'device-b', 10)).toBe(false);
    expect(trust.always('room-1', 'device-c', 10)).toBe(true);
  });

  it('forgets the marks with the room', () => {
    const trust = TestBed.inject(CardTrust);
    trust.shownUnasked('room-1', 'device-a', 10);
    trust.forgetRoom('room-1');
    expect(sessionStorage.getItem(STORAGE_PREFIXES.cardsUnasked + 'room-1')).toBeNull();
  });
});
