import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_ROOM_ORDER,
  mergeRoomOrderPrefs,
  parseRoomOrder,
  sanitizeRoomOrder,
  sortRoomList,
  withReorderedRooms,
  withRoomSortMode,
  withToggledPin,
} from './room-order';

const ROOMS = [
  { id: 'r1', title: 'Zephyr' },
  { id: 'r2', title: 'Alpha' },
  { id: 'r3', title: 'Core Team' },
  { id: 'r4', title: 'Beta' },
];

describe('room-order', () => {
  test('sorts unpinned rooms by recent activity, unread/attention, alpha, and custom order while keeping pinned on top', () => {
    const meta = {
      r1: { lastAt: 100, unread: 0, attention: false },
      r2: { lastAt: 300, unread: 2, attention: false },
      r3: { lastAt: 200, unread: 1, attention: true },
      r4: { lastAt: 400, unread: 0, attention: false },
    };

    const recent = sortRoomList(ROOMS, DEFAULT_ROOM_ORDER, meta);
    expect(recent.pinned).toEqual([]);
    expect(recent.unpinned.map(r => r.id)).toEqual(['r4', 'r2', 'r3', 'r1']);

    const unread = sortRoomList(ROOMS, withRoomSortMode(DEFAULT_ROOM_ORDER, 'unread', 10), meta);
    expect(unread.unpinned.map(r => r.id)).toEqual(['r3', 'r2', 'r4', 'r1']);

    const alpha = sortRoomList(ROOMS, withRoomSortMode(DEFAULT_ROOM_ORDER, 'alpha', 10), meta);
    expect(alpha.unpinned.map(r => r.id)).toEqual(['r2', 'r4', 'r3', 'r1']);

    const pinned = withToggledPin(withToggledPin(DEFAULT_ROOM_ORDER, 'r1', 10), 'r3', 20);
    const withPins = sortRoomList(ROOMS, pinned, meta);
    expect(withPins.pinned.map(r => r.id)).toEqual(['r3', 'r1']);
    expect(withPins.unpinned.map(r => r.id)).toEqual(['r4', 'r2']);
  });

  test('reordering unpinned rooms switches sort mode to custom; reordering pinned preserves sort mode', () => {
    const alpha = withRoomSortMode(DEFAULT_ROOM_ORDER, 'alpha', 10);
    const pinned = withToggledPin(withToggledPin(alpha, 'r1', 20), 'r2', 30);
    const reorderedPins = withReorderedRooms(pinned, ['r2', 'r1'], 0, 1, 'pinned', 40);
    expect(reorderedPins.sort).toBe('alpha');
    expect(reorderedPins.pinned).toEqual(['r1', 'r2']);

    const draggedUnpinned = withReorderedRooms(reorderedPins, ['r3', 'r4'], 1, 0, 'unpinned', 50);
    expect(draggedUnpinned.sort).toBe('custom');
    expect(draggedUnpinned.customOrder).toEqual(['r4', 'r3']);

    const sorted = sortRoomList(ROOMS, draggedUnpinned, {});
    expect(sorted.pinned.map(r => r.id)).toEqual(['r1', 'r2']);
    expect(sorted.unpinned.map(r => r.id)).toEqual(['r4', 'r3']);
  });

  test('sanitizes malformed data and merges local vs vault preferences by timestamp', () => {
    expect(parseRoomOrder('not-json')).toEqual(DEFAULT_ROOM_ORDER);
    expect(sanitizeRoomOrder({ sort: 'bogus', pinned: ['a', 'a', 42, ''], customOrder: ['b'], updatedAt: 123.9 })).toEqual({
      sort: 'recent',
      pinned: ['a'],
      customOrder: ['b'],
      updatedAt: 123,
    });

    const remote = { sort: 'alpha' as const, pinned: ['r2'], customOrder: [], updatedAt: 500 };
    expect(mergeRoomOrderPrefs(DEFAULT_ROOM_ORDER, remote)).toEqual(remote);
    const newerLocal = { sort: 'custom' as const, pinned: ['r1'], customOrder: ['r3'], updatedAt: 900 };
    expect(mergeRoomOrderPrefs(newerLocal, remote)).toEqual(newerLocal);
    const olderLocal = { sort: 'unread' as const, pinned: [], customOrder: [], updatedAt: 200 };
    expect(mergeRoomOrderPrefs(olderLocal, remote)).toEqual(remote);
  });
});
