import { TestBed } from '@angular/core/testing';
import { ROOM_TONES, roomTone } from '@domain/browser/room-tone';
import { RoomTones } from './room-tones';
import { STORAGE_KEYS } from './storage-names';

const ROOM = '00000000-0000-4000-8000-000000000101';
const OTHER = '00000000-0000-4000-8000-000000000102';

describe('RoomTones', () => {
  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEYS.roomTones);
    TestBed.configureTestingModule({ providers: [RoomTones] });
  });

  afterEach(() => {
    localStorage.removeItem(STORAGE_KEYS.roomTones);
  });

  it('gives a room its own tone and writes nothing until the person chooses', () => {
    const tones = TestBed.inject(RoomTones);
    expect(tones.all).toHaveLength(ROOM_TONES);
    expect(tones.tone(ROOM)).toBe(roomTone(ROOM));
    expect(tones.isChosen(ROOM)).toBe(false);
    expect(localStorage.getItem(STORAGE_KEYS.roomTones)).toBeNull();
  });

  it('keeps a chosen tone for that room only, and forgets it when the room\'s own tone is chosen again', () => {
    const tones = TestBed.inject(RoomTones);
    const own = roomTone(ROOM);
    const picked = (own + 2) % ROOM_TONES;

    tones.choose(ROOM, picked);
    expect(tones.tone(ROOM)).toBe(picked);
    expect(tones.isChosen(ROOM)).toBe(true);
    expect(tones.tone(OTHER)).toBe(roomTone(OTHER));
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.roomTones) ?? '{}')).toEqual({ [ROOM]: picked });

    tones.choose(ROOM, own);
    expect(tones.tone(ROOM)).toBe(own);
    expect(tones.isChosen(ROOM)).toBe(false);
    expect(localStorage.getItem(STORAGE_KEYS.roomTones)).toBeNull();
  });

  it('starts from what an earlier visit chose, and follows a choice made in another tab', () => {
    const own = roomTone(ROOM);
    const saved = (own + 1) % ROOM_TONES;
    const fromOtherTab = (own + 3) % ROOM_TONES;
    localStorage.setItem(STORAGE_KEYS.roomTones, JSON.stringify({ [ROOM]: saved }));
    const tones = TestBed.inject(RoomTones);
    expect(tones.tone(ROOM)).toBe(saved);

    const newValue = JSON.stringify({ [ROOM]: fromOtherTab });
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEYS.roomTones, newValue }));
    expect(tones.tone(ROOM)).toBe(fromOtherTab);

    // Another key is none of its business.
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEYS.rail, newValue: 'collapsed' }));
    expect(tones.tone(ROOM)).toBe(fromOtherTab);
  });

  it('does not lose a choice another tab made for a different room', () => {
    const tones = TestBed.inject(RoomTones);
    const otherPick = (roomTone(OTHER) + 1) % ROOM_TONES;
    // Written by another tab after this one started, and its event has not arrived yet.
    localStorage.setItem(STORAGE_KEYS.roomTones, JSON.stringify({ [OTHER]: otherPick }));

    const picked = (roomTone(ROOM) + 1) % ROOM_TONES;
    tones.choose(ROOM, picked);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.roomTones) ?? '{}')).toEqual({ [OTHER]: otherPick, [ROOM]: picked });
    expect(tones.tone(OTHER)).toBe(otherPick);
  });
});
