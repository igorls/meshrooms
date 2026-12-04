import { beforeEach, describe, expect, test } from 'bun:test';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import type { BrowserApi } from './client';
import type { RoomStatus } from './protocol';
import { BrowserSource } from './source';

installFakeIndexedDB();

describe('BrowserSource recent-rooms title refresh', () => {
  beforeEach(() => {
    fakeStorage.records.clear();
  });

  test('updates recent-rooms and emits events.recent when status.title changes after initial open', async () => {
    const roomId = crypto.randomUUID();
    const deviceId = 'device-under-test';
    const memberId = crypto.randomUUID();
    let currentTitle = 'Initial Room';
    let statusCalls = 0;

    const fakeApi = {
      command: async (action: string, _roomId: string, payload: Record<string, unknown> = {}): Promise<RoomStatus> => {
        if (action === 'settings' && typeof payload.title === 'string') {
          currentTitle = payload.title;
          return {} as RoomStatus;
        }
        statusCalls++;
        return {
          roomId,
          title: currentTitle,
          epoch: 'epoch-1',
          hostOnline: true,
          memberId,
          ownerId: memberId,
          deviceId,
          members: [{ id: memberId, name: 'Alex', role: 'human', joinedAt: 1 }],
          devices: [{ id: deviceId, publicKey: 'k', label: 'Browser', memberId, admittedAt: 1 }],
          signals: [],
          iceServers: [],
        };
      },
    } as unknown as BrowserApi;

    const source = new BrowserSource(fakeApi, 15, 100, 15);
    const seenRecent: { id: string; title: string }[][] = [];
    const seenTitles: string[] = [];

    const handle = source.open(roomId, deviceId, {
      ready: () => {},
      status: s => seenTitles.push(s.title),
      messages: () => {},
      network: () => {},
      board: () => {},
      files: () => {},
      activity: () => {},
      decisions: () => {},
      reactions: () => {},
      position: () => {},
      closed: () => {},
      recent: rooms => seenRecent.push(rooms),
      lost: () => {},
    });

    try {
      const until = async (check: () => boolean, what: string, ms = 4000) => {
        const deadline = Date.now() + ms;
        while (!check()) {
          if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
          await Bun.sleep(5);
        }
      };

      await until(() => seenRecent.length >= 1 && seenTitles.includes('Initial Room'), 'initial recent-rooms record');
      expect(seenRecent.at(-1)).toEqual([{ id: roomId, title: 'Initial Room' }]);

      // Host renames the room via settings -> status refreshes -> recent-rooms and events.recent update immediately.
      await source.command('settings', roomId, { title: 'Renamed Room' });
      await until(() => seenRecent.some(list => list[0]?.title === 'Renamed Room'), 'renamed recent-rooms update');

      expect(seenTitles).toContain('Renamed Room');
      expect(seenRecent.at(-1)).toEqual([{ id: roomId, title: 'Renamed Room' }]);
      expect(fakeStorage.records.get('recent-rooms')).toEqual([{ id: roomId, title: 'Renamed Room' }]);
      expect(statusCalls).toBeGreaterThanOrEqual(2);
    } finally {
      handle.dispose();
      await handle.done.catch(() => {});
    }
  });
});
