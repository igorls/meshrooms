import { TestBed } from '@angular/core/testing';
import { provideTranslation } from '@angular-translation-service/core';
import type { AttentionDigest } from '@domain/browser/attention';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { RoomsStore } from './rooms-store';
import { RoomCommands } from './room-commands';

const ROOM_A = '11111111-1111-4111-8111-111111111111';
const ROOM_B = '22222222-2222-4222-8222-222222222222';
const ROOM_C = '33333333-3333-4333-8333-333333333333';
/** Seen marks are stored per room: the test that sets them has a room of its own each run. */
const ROOM_SEEN = crypto.randomUUID();

function createStubPlane(): DataPlane {
  return {
    isLocal: false,
    label: 'Meshrooms',
    start: async () => ({ deviceId: 'dev-1', recent: [], name: 'Ada' }),
    health: async () => ({}),
    roomInfo: async () => ({ title: 'Room' }),
    roomOrigin: () => 'http://localhost',
    open: async () => undefined,
    close: async () => undefined,
    leave: () => undefined,
    forget: async () => [],
    setView: () => undefined,
    page: async () => ({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
    command: async () => ({}),
    session: async () => undefined as never,
    avatars: { acquire: () => '', release: () => undefined },
    livePort: async () => new MessageChannel().port1,
    setVisibility: () => undefined,
    events: () => () => undefined,
  };
}

const providers = () => [
  provideTranslation({
    defaultLang: 'en',
    supportedLangs: ['en'],
    coreNamespaces: [...BOOT_NAMESPACES],
    loader: loadCatalog,
    detectLanguage: false,
  }),
  { provide: DATA_PLANE, useValue: createStubPlane() },
];

describe('RoomsStore: what needs the person in rooms they are not in', () => {
  const now = Date.now();
  const digest: AttentionDigest = {
    memberId: 'me',
    items: [
      {
        kind: 'message',
        id: 'm-1',
        memberId: 'sam',
        name: 'Sam',
        how: 'mention',
        at: now - 60_000,
      },
      {
        kind: 'message',
        id: 'm-old',
        memberId: 'sam',
        name: 'Sam',
        how: 'reply',
        at: now - 25 * 60 * 60_000,
      },
      {
        kind: 'task',
        id: 't-1',
        title: 'Notes',
        mark: 'task:t-1@2',
        memberId: 'sam',
        name: 'Sam',
        at: now - 60_000,
      },
    ],
  };
  let store: RoomsStore;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: providers() });
    store = TestBed.inject(RoomsStore);
  });

  it('updates a room when only sync pauses or resumes, even without a new message', () => {
    const count = { unread: 0, mentions: 0 };
    store.applyCounts({ [ROOM_A]: count });
    expect(store.counts()[ROOM_A].syncPaused).toBeUndefined();
    store.applyCounts({ [ROOM_A]: { ...count, syncPaused: true } });
    expect(store.counts()[ROOM_A].syncPaused).toBe(true);
    store.applyCounts({ [ROOM_A]: count });
    expect(store.counts()[ROOM_A].syncPaused).toBeUndefined();
    store.applyCounts({ [ROOM_B]: count });
    expect(store.counts()[ROOM_B]).toEqual(count);
  });

  it("a room's badge takes its digest's number, inside the windows; rooms without a digest keep their count", () => {
    store.applyCounts({
      [ROOM_A]: { unread: 9, mentions: 4 },
      [ROOM_B]: { unread: 3, mentions: 1 },
    });
    expect(store.counts()).toEqual({
      [ROOM_A]: { unread: 9, mentions: 4 },
      [ROOM_B]: { unread: 3, mentions: 1 },
    });

    store.applyEvents([{ t: 'digests', digests: { [ROOM_A]: digest, [ROOM_C]: digest } }]);
    expect(
      store
        .needs()
        [ROOM_A].map((i) => (i.kind === 'task' ? i.id : i.kind === 'message' ? i.id : i.key)),
    ).toEqual(['m-1', 't-1']);
    expect(store.counts()).toEqual({
      [ROOM_A]: { unread: 9, mentions: 2 },
      [ROOM_B]: { unread: 3, mentions: 1 },
      // Something needs the person in a room with nothing unread: it still has a badge to group by.
      [ROOM_C]: { unread: 0, mentions: 2 },
    });
    expect(store.otherMentions()).toBe(5);
  });

  it('marking seen takes a thing off every surface at once, and survives a new store', () => {
    store.applyCounts({ [ROOM_SEEN]: { unread: 9, mentions: 4 } });
    store.applyDigests({ [ROOM_SEEN]: digest });
    store.markSeen(ROOM_SEEN, ['message:m-1']);
    expect(store.counts()[ROOM_SEEN].mentions).toBe(1);
    store.markSeen(ROOM_SEEN, []);
    store.markSeen(ROOM_SEEN, ['task:t-1@2']);
    expect(store.counts()[ROOM_SEEN]).toEqual({ unread: 9, mentions: 0 });
    expect(store.needs()[ROOM_SEEN]).toEqual([]);

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: providers() });
    const again = TestBed.inject(RoomsStore);
    again.applyDigests({ [ROOM_SEEN]: digest });
    expect(again.needs()[ROOM_SEEN]).toEqual([]);
  });
});

describe('RoomsStore: the device a phone pairs with', () => {
  const setup = (plane: DataPlane) => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [...providers().slice(0, 1), { provide: DATA_PLANE, useValue: plane }] });
    return TestBed.inject(RoomsStore);
  };

  it("is this browser's own device on the hosted site", async () => {
    const store = setup(createStubPlane());
    await store.ensureStarted();
    expect(store.pairingDevice()).toBe('dev-1');
  });

  it("is the person device in the app, once its health names it (the page's own id is only `local`)", async () => {
    const store = setup({
      ...createStubPlane(),
      isLocal: true,
      start: async () => ({ deviceId: 'local', recent: [], name: 'Ada' }),
      health: async () => ({ deviceId: 'a'.repeat(64) }),
    });
    await store.ensureStarted();
    expect(store.pairingDevice()).toBe('');
    await store.refreshHealth();
    expect(store.pairingDevice()).toBe('a'.repeat(64));
  });
});

describe('RoomCommands: room title settings and member rename', () => {
  it('forwards updateSettings({ title }) and renameMember() to DataPlane.command', async () => {
    const calls: { roomId: string; action: string; payload: Record<string, unknown> }[] = [];
    const plane = {
      ...createStubPlane(),
      command: async (roomId: string, action: string, payload: Record<string, unknown>) => {
        calls.push({ roomId, action, payload });
        return {};
      },
    } as unknown as DataPlane;

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: plane },
        RoomsStore,
        RoomCommands,
      ],
    });

    const commands = TestBed.inject(RoomCommands);
    await commands.updateSettings(ROOM_A, { title: 'Design Sprint' });
    await commands.renameMember(ROOM_A, 'm-1', 'Ana');

    expect(calls).toEqual([
      { roomId: ROOM_A, action: 'settings', payload: { title: 'Design Sprint' } },
      { roomId: ROOM_A, action: 'rename', payload: { memberId: 'm-1', name: 'Ana' } },
    ]);
  });
});
