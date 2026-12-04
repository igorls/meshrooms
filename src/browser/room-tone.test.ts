import { describe, expect, test } from 'bun:test';
import {
  ROOM_TONES, ROOM_TONES_KEY, isRoomTone, parseChosenTones, readChosenTones, roomTone, saveChosenTones, serializeChosenTones, withChosenTone,
} from './room-tone';

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(k: string) { return map.get(k) ?? null; },
    key(i: number) { return [...map.keys()][i] ?? null; },
    removeItem(k: string) { map.delete(k); },
    setItem(k: string, v: string) { map.set(k, v); },
  };
}

const ROOM = '00000000-0000-4000-8000-000000000101';
const other = (tone: number) => (tone + 1) % ROOM_TONES;

describe('room tones', () => {
  test('the storage key is exact', () => {
    expect(ROOM_TONES_KEY).toBe('meshrooms:room-tones');
  });

  test('a room has a stable tone from its id', () => {
    const tone = roomTone(ROOM);
    expect(isRoomTone(tone)).toBe(true);
    expect(roomTone(ROOM)).toBe(tone);
    expect(new Set(['a', 'b', 'c', 'd', 'x', 'y', 'z'].map(roomTone)).size).toBeGreaterThan(1);
  });

  test('only whole numbers inside the palette are tones', () => {
    expect(isRoomTone(0)).toBe(true);
    expect(isRoomTone(ROOM_TONES - 1)).toBe(true);
    expect(isRoomTone(ROOM_TONES)).toBe(false);
    expect(isRoomTone(-1)).toBe(false);
    expect(isRoomTone(1.5)).toBe(false);
    expect(isRoomTone('2')).toBe(false);
  });

  test('a chosen tone is kept, and choosing the room\'s own tone forgets it', () => {
    const own = roomTone(ROOM);
    const chosen = withChosenTone({}, ROOM, other(own));
    expect(chosen).toEqual({ [ROOM]: other(own) });
    expect(withChosenTone(chosen, ROOM, own)).toEqual({});
    expect(withChosenTone(chosen, ROOM, null)).toEqual({});
    expect(withChosenTone(chosen, ROOM, 99)).toEqual({});
  });

  test('the latest choice goes last, so the oldest are the ones dropped', () => {
    let chosen = {};
    chosen = withChosenTone(chosen, 'a', other(roomTone('a')));
    chosen = withChosenTone(chosen, 'b', other(roomTone('b')));
    chosen = withChosenTone(chosen, 'a', other(other(roomTone('a'))));
    expect(Object.keys(chosen)).toEqual(['b', 'a']);

    let many: Record<string, number> = {};
    for (let i = 0; i < 320; i++) many = { ...many, [`room-${String(i)}`]: 1 };
    const kept = Object.keys(parseChosenTones(serializeChosenTones(many)));
    expect(kept).toHaveLength(300);
    expect(kept[0]).toBe('room-20');
  });

  test('round-trips through storage and removes the key when nothing is chosen', () => {
    const store = memoryStorage();
    expect(readChosenTones(store)).toEqual({});
    saveChosenTones({ [ROOM]: 3 }, store);
    expect(readChosenTones(store)).toEqual({ [ROOM]: 3 });
    saveChosenTones({}, store);
    expect(store.getItem(ROOM_TONES_KEY)).toBeNull();
  });

  test('what is not a map of tones reads as no choices', () => {
    expect(parseChosenTones('not json')).toEqual({});
    expect(parseChosenTones('[1,2]')).toEqual({});
    expect(parseChosenTones('null')).toEqual({});
    expect(parseChosenTones(JSON.stringify({ a: 2, b: 'red', c: 42, d: -1, '': 1 }))).toEqual({ a: 2 });
  });
});
