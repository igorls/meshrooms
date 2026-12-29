import { computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { provideTranslation } from '@angular-translation-service/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AttentionDigest, DigestItem } from '@domain/browser/attention';
import { defaultNotifySettings } from '@domain/browser/notify-catalog';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import type { DataEvent } from '../../data-plane/protocol.model';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { PwaService } from '../../platform/pwa.service';
import { delay } from '../../platform/timers';
import { Visibility } from '../../platform/visibility';
import { PrefsStore } from '../prefs/prefs-store';
import { OperatorRequestsStore, type OperatorRequestView } from '../rooms/operator-requests-store';
import { RoomsStore } from '../rooms/rooms-store';
import { NotifySettingsStore } from './notify-settings-store';
import { NotifyWatch } from './notify-watch';

const ROOM_A = '11111111-1111-4111-8111-111111111111';
const ROOM_B = '22222222-2222-4222-8222-222222222222';
const ME = '44444444-4444-4444-8444-444444444444';

interface FakeNote {
  title: string;
  options: (NotificationOptions & { data?: { path: string; target: unknown } }) | undefined;
  onclick: (() => void) | null;
  onclose: (() => void) | null;
  closed: boolean;
  close(): void;
}

function makeFakePlane(overrides: Partial<DataPlane> = {}): DataPlane {
  return {
    isLocal: false,
    label: 'fake',
    start: vi.fn().mockResolvedValue({ deviceId: 'dev-1', name: 'Igor', recent: [] }),
    health: vi.fn().mockResolvedValue({}),
    roomInfo: vi.fn().mockResolvedValue({ title: 'Room' }),
    roomOrigin: vi.fn().mockReturnValue(''),
    open: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn(),
    forget: vi.fn().mockResolvedValue([]),
    setView: vi.fn(),
    page: vi.fn(),
    searchLoaded: vi.fn(),
    command: vi.fn(),
    session: vi.fn(),
    paths: vi.fn().mockResolvedValue({}),
    livePort: vi.fn(),
    setVisibility: vi.fn(),
    events: vi.fn().mockReturnValue(() => undefined),
    avatars: { acquire: vi.fn(), release: vi.fn() },
    vfs: {} as DataPlane['vfs'],
    keepBackground: vi.fn(),
    ...overrides,
  };
}

const mention = (id: string, text: string, name = 'Alex'): DigestItem => ({ kind: 'message', id, memberId: 'm-alex', name, how: 'mention', at: Date.now(), excerpt: text });
const digest = (...items: DigestItem[]): AttentionDigest => ({ memberId: ME, items });

/** What these tests leave in this browser's storage. */
const forget = (prefs: PrefsStore) => {
  for (const key of ['notify-settings', 'notify-levels', 'notify-prompt-dismissed']) prefs.writeLocalPref(key, null);
};

describe('NotifyWatch: what this browser tells the person outside the page', () => {
  let notes: FakeNote[];
  let permission: NotificationPermission;
  let origNotification: unknown;
  let visible: ReturnType<typeof signal<boolean>>;
  let navigate: ReturnType<typeof vi.fn>;
  let pending: ReturnType<typeof signal<readonly OperatorRequestView[]>>;
  let setAppBadge: ReturnType<typeof vi.fn>;
  let takeBadge: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    notes = [];
    permission = 'granted';
    visible = signal(false);
    navigate = vi.fn().mockResolvedValue(true);
    pending = signal<readonly OperatorRequestView[]>([]);
    setAppBadge = vi.fn();
    takeBadge = vi.fn();
    const FakeNotification = function (this: FakeNote, title: string, options?: NotificationOptions) {
      this.title = title;
      this.options = options;
      this.onclick = null;
      this.onclose = null;
      this.closed = false;
      this.close = () => {
        this.closed = true;
        this.onclose?.();
      };
      notes.push(this);
    } as unknown as typeof Notification;
    Object.defineProperty(FakeNotification, 'permission', { get: () => permission });
    (FakeNotification as unknown as { requestPermission: () => Promise<NotificationPermission> }).requestPermission = () => {
      permission = 'granted';
      return Promise.resolve(permission);
    };
    origNotification = (window as unknown as { Notification?: unknown }).Notification;
    (window as unknown as { Notification?: unknown }).Notification = FakeNotification;
    vi.spyOn(window, 'focus').mockImplementation(() => undefined);
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  });

  afterEach(() => {
    (window as unknown as { Notification?: unknown }).Notification = origNotification;
    forget(TestBed.inject(PrefsStore));
    vi.restoreAllMocks();
  });

  function setup(plane: DataPlane = makeFakePlane()) {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en', 'pt-BR'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog, detectLanguage: false }),
        { provide: DATA_PLANE, useValue: plane },
        { provide: Visibility, useValue: { visible: visible.asReadonly() } },
        { provide: Router, useValue: { navigateByUrl: navigate } },
        { provide: OperatorRequestsStore, useValue: { pending: pending.asReadonly(), pendingCount: computed(() => pending().length), takeBadge } },
        { provide: PwaService, useValue: { setAppBadge } },
        DataBridge,
        PrefsStore,
        RoomsStore,
      ],
    });
    const prefs = TestBed.inject(PrefsStore);
    forget(prefs);
    const rooms = TestBed.inject(RoomsStore);
    rooms.applyRecent([
      { id: ROOM_A, title: 'Core Team' },
      { id: ROOM_B, title: 'Design Room' },
    ]);
    const watch = TestBed.inject(NotifyWatch);
    return { watch, rooms, prefs, settings: TestBed.inject(NotifySettingsStore) };
  }
  const settle = async (count: number) => {
    TestBed.tick();
    await vi.waitFor(() => {
      expect(notes).toHaveLength(count);
    });
  };
  /** Nothing more is posted: every pending promise has run. */
  const quiet = async (count: number) => {
    TestBed.tick();
    await delay(20);
    expect(notes).toHaveLength(count);
  };

  it('tells a mention that arrives unseen, once, with who and what; what stood at first sight is not news', async () => {
    const { rooms } = setup();
    rooms.applyCounts({ [ROOM_B]: { unread: 1, mentions: 1 } });
    rooms.applyDigests({ [ROOM_B]: digest(mention('m1', 'old news')) });
    await quiet(0);
    rooms.applyCounts({ [ROOM_B]: { unread: 2, mentions: 2 } });
    rooms.applyDigests({ [ROOM_B]: digest(mention('m1', 'old news'), mention('m2', '@Igor can you‮ look?\nplease')) });
    await settle(1);
    expect(notes[0].title).toBe('Design Room · Meshrooms');
    expect(notes[0].options).toMatchObject({ body: 'Alex mentioned you: @Igor can you look? please', tag: `room:${ROOM_B}`, silent: false, requireInteraction: false });
    expect(notes[0].options?.data).toEqual({ path: `/r/${ROOM_B}`, target: { roomId: ROOM_B, kind: 'message', id: 'm2' } });
    // The same digest again says nothing; more of it replaces the room's notification with a count.
    rooms.applyDigests({ [ROOM_B]: digest(mention('m1', 'old news'), mention('m2', 'x')) });
    await quiet(1);
    rooms.applyDigests({ [ROOM_B]: digest(mention('m1', 'old news'), mention('m2', 'x'), mention('m3', 'y')) });
    await settle(2);
    expect(notes[1].options).toMatchObject({ body: '2 things need you in Design Room.', tag: `room:${ROOM_B}` });
  });

  it('says nothing about earlier messages shared with someone who joined later, and tells what comes after', async () => {
    const { rooms } = setup();
    rooms.applyCounts({ [ROOM_B]: { unread: 0, mentions: 0 } });
    rooms.applyDigests({ [ROOM_B]: digest() });
    await quiet(0);
    const old: DigestItem = { kind: 'decision', key: 'k1', question: 'Which region?', at: Date.now() - 3_600_000, closesAt: null, earlier: true };
    rooms.applyDigests({ [ROOM_B]: digest(old) });
    await quiet(0);
    rooms.applyCounts({ [ROOM_B]: { unread: 1, mentions: 1 } });
    rooms.applyDigests({ [ROOM_B]: digest(old, mention('m2', 'welcome')) });
    await settle(1);
    expect(notes[0].options?.body).toBe('Alex mentioned you: welcome');
  });

  it('says nothing while the person is looking, and takes a room\'s notification down once they read it', async () => {
    const { rooms } = setup();
    rooms.applyCounts({ [ROOM_B]: { unread: 0, mentions: 0 } });
    rooms.applyDigests({ [ROOM_B]: digest() });
    await quiet(0);
    visible.set(true);
    window.dispatchEvent(new Event('focus'));
    rooms.applyCounts({ [ROOM_B]: { unread: 1, mentions: 1 } });
    rooms.applyDigests({ [ROOM_B]: digest(mention('m1', 'seen on screen')) });
    await quiet(0);
    // Away again: the next one is told.
    window.dispatchEvent(new Event('blur'));
    rooms.applyCounts({ [ROOM_B]: { unread: 2, mentions: 2 } });
    rooms.applyDigests({ [ROOM_B]: digest(mention('m1', 'seen on screen'), mention('m2', 'while away')) });
    await settle(1);
    expect(notes[0].closed).toBe(false);
    // They come back and open the room: its notification is settled.
    rooms.setOpenRoom(ROOM_B, false);
    window.dispatchEvent(new Event('focus'));
    TestBed.tick();
    await vi.waitFor(() => {
      expect(notes[0].closed).toBe(true);
    });
  });

  it('follows the person\'s settings: a kind off, a room off, everything off, previews off; the desktop app online keeps this browser quiet', async () => {
    const { rooms, settings, prefs } = setup();
    rooms.applyCounts({ [ROOM_A]: { unread: 0, mentions: 0 }, [ROOM_B]: { unread: 0, mentions: 0 } });
    rooms.applyDigests({ [ROOM_A]: digest(), [ROOM_B]: digest() });
    await quiet(0);
    settings.setKind('mention', false);
    rooms.applyDigests({ [ROOM_A]: digest(), [ROOM_B]: digest(mention('m1', 'kind off')) });
    await quiet(0);
    settings.setKind('mention', true);
    await settings.setLevel(ROOM_B, 'off');
    rooms.applyDigests({ [ROOM_A]: digest(), [ROOM_B]: digest(mention('m1', 'kind off'), mention('m2', 'room off')) });
    await quiet(0);
    // A decision still notifies in a room whose messages are off.
    rooms.applyDigests({ [ROOM_A]: digest(), [ROOM_B]: digest(mention('m1', 'kind off'), mention('m2', 'room off'), { kind: 'decision', key: 'k1', question: 'Ship on Friday?', at: Date.now(), closesAt: null }) });
    await settle(1);
    expect(notes[0].options).toMatchObject({ body: 'A decision needs your vote: Ship on Friday?' });
    expect(notes[0].options?.data?.target).toEqual({ roomId: ROOM_B, kind: 'decision', key: 'k1' });
    settings.update({ previews: false });
    rooms.applyDigests({ [ROOM_A]: digest(mention('a1', 'the secret plan')), [ROOM_B]: digest() });
    await settle(2);
    expect(notes[1].options?.body).toBe('Alex mentioned you.');
    // The desktop app is online in the room: it tells the person, this browser does not.
    rooms.applyCounts({ [ROOM_A]: { unread: 2, mentions: 2, app: true }, [ROOM_B]: { unread: 0, mentions: 0 } });
    rooms.applyDigests({ [ROOM_A]: digest(mention('a1', 'x'), mention('a2', 'y')), [ROOM_B]: digest() });
    await quiet(2);
    settings.update({ enabled: false });
    rooms.applyCounts({ [ROOM_A]: { unread: 3, mentions: 3 }, [ROOM_B]: { unread: 0, mentions: 0 } });
    rooms.applyDigests({ [ROOM_A]: digest(mention('a1', 'x'), mention('a2', 'y'), mention('a3', 'z')), [ROOM_B]: digest() });
    await quiet(2);
    expect(prefs.readLocalPref('notify-settings')).toMatchObject({ enabled: false, previews: false });
  });

  it('tells who waits at a door by kind only, stays on screen for it, and takes it down once nobody waits', async () => {
    const { rooms } = setup();
    rooms.applyCounts({ [ROOM_B]: { unread: 0, mentions: 0, waiting: [{ id: 'req-1', name: 'Mallory <b>', kind: 'person' }] } });
    await settle(1);
    expect(notes[0].options).toMatchObject({ body: 'Someone asked to join Design Room.', tag: `join:${ROOM_B}`, requireInteraction: true, silent: false });
    expect(notes[0].options?.body).not.toContain('Mallory');
    rooms.applyCounts({ [ROOM_B]: { unread: 0, mentions: 0, waiting: [{ id: 'req-1', name: 'Mallory', kind: 'person' }] } });
    await quiet(1);
    rooms.applyCounts({ [ROOM_B]: { unread: 0, mentions: 0, waiting: [{ id: 'req-1', name: 'Mallory', kind: 'person' }, { id: 'req-2', name: 'Bot', kind: 'agent' }] } });
    await settle(2);
    expect(notes[1].options?.body).toBe('An agent is waiting to join Design Room.');
    rooms.applyCounts({ [ROOM_B]: { unread: 0, mentions: 0 } });
    TestBed.tick();
    await vi.waitFor(() => {
      expect(notes[1].closed).toBe(true);
    });
  });

  it('tells an agent\'s private request while it waits, and takes it down once answered', async () => {
    setup();
    const request = { requestId: 'r1', roomId: ROOM_A, roomTitle: 'Core Team', agentName: 'Wren', title: 'Deploy to production?', risk: 'high' } as OperatorRequestView;
    pending.set([request]);
    await settle(1);
    expect(notes[0].title).toBe('Core Team · Meshrooms');
    expect(notes[0].options).toMatchObject({ body: 'Wren asks you, and marks it high risk: Deploy to production?', tag: `ask:${ROOM_A}`, requireInteraction: true });
    pending.set([]);
    TestBed.tick();
    await vi.waitFor(() => {
      expect(notes[0].closed).toBe(true);
    });
  });

  it('asks nothing of the browser by itself: with permission never given it offers the prompt once, and a press turns notifications on', async () => {
    permission = 'default';
    const { watch, rooms, prefs } = setup();
    expect(watch.promptDue()).toBe(false);
    rooms.applyCounts({ [ROOM_B]: { unread: 0, mentions: 0 } });
    rooms.applyDigests({ [ROOM_B]: digest() });
    await quiet(0);
    rooms.applyDigests({ [ROOM_B]: digest(mention('m1', 'missed')) });
    TestBed.tick();
    await vi.waitFor(() => {
      expect(watch.promptDue()).toBe(true);
    });
    expect(notes).toHaveLength(0);
    await watch.turnOn();
    expect(permission).toBe('granted');
    expect(watch.promptDue()).toBe(false);
    rooms.applyDigests({ [ROOM_B]: digest(mention('m1', 'missed'), mention('m2', 'told now')) });
    await settle(1);
    // Put away instead, it stays away in this browser.
    watch.dismissPrompt();
    expect(prefs.readLocalPref('notify-prompt-dismissed')).toBe(true);
  });

  it('keeps background rooms connected only while the person can be told, and a click opens the room at what it was about', async () => {
    const keepBackground = vi.fn();
    const { rooms, settings } = setup(makeFakePlane({ keepBackground }));
    TestBed.tick();
    expect(keepBackground).toHaveBeenLastCalledWith(true);
    settings.update({ enabled: false });
    TestBed.tick();
    expect(keepBackground).toHaveBeenLastCalledWith(false);
    settings.update({ ...defaultNotifySettings() });
    rooms.applyCounts({ [ROOM_B]: { unread: 0, mentions: 0 } });
    rooms.applyDigests({ [ROOM_B]: digest() });
    await quiet(0);
    rooms.applyDigests({ [ROOM_B]: digest({ kind: 'task', id: 't1', title: 'Write the release notes', mark: 'task:t1@2', memberId: 'm-wren', name: 'Wren', at: Date.now() }) });
    await settle(1);
    expect(notes[0].options?.body).toBe('Wren handed in a task: Write the release notes');
    notes[0].onclick?.();
    expect(navigate).toHaveBeenCalledWith(`/r/${ROOM_B}`);
    expect(rooms.takeOpenTarget(ROOM_B)).toEqual({ roomId: ROOM_B, kind: 'task', id: 't1' });
    expect(notes[0].closed).toBe(true);
  });

  it("hears of it while the tab is hidden: a mention, being let in and a room closing reach it as they arrive, not when the tab is next looked at", async () => {
    let emit: (batch: readonly DataEvent[]) => void = () => undefined;
    const events = vi.fn((listener: (batch: readonly DataEvent[]) => void) => {
      emit = listener;
      return () => undefined;
    });
    const { rooms } = setup(makeFakePlane({ events }));
    const told = async (count: number) => {
      await vi.waitFor(
        () => {
          TestBed.tick();
          expect(notes).toHaveLength(count);
        },
        { timeout: 4000 }
      );
    };
    // The tab is hidden from the start (the bridge hands the stores only some events then).
    emit([{ t: 'counts', counts: { [ROOM_B]: { unread: 0, mentions: 0 } } }, { t: 'digests', digests: { [ROOM_B]: digest() } }]);
    await vi.waitFor(
      () => {
        expect(Object.keys(rooms.counts())).toEqual([ROOM_B]);
      },
      { timeout: 4000 }
    );
    await quiet(0);
    emit([{ t: 'counts', counts: { [ROOM_B]: { unread: 1, mentions: 1 } } }, { t: 'digests', digests: { [ROOM_B]: digest(mention('m1', 'while you were away')) } }]);
    await told(1);
    expect(notes[0].options).toMatchObject({ body: 'Alex mentioned you: while you were away', tag: `room:${ROOM_B}` });
    // They asked to join another room, went elsewhere, and the host let them in.
    emit([{ t: 'room.status', roomId: ROOM_A, rev: 1, parts: { title: 'Core Team', request: { id: 'q1', state: 'pending' } as never } }]);
    emit([{ t: 'room.status', roomId: ROOM_A, rev: 2, parts: { memberId: ME } }]);
    await told(2);
    expect(notes[1].title).toBe('Core Team · Meshrooms');
    expect(notes[1].options).toMatchObject({ body: 'You were let in.', tag: `admitted:${ROOM_A}` });
    // A status of a room they were in all along is no admission.
    emit([{ t: 'room.status', roomId: ROOM_B, rev: 3, parts: { memberId: ME } }]);
    emit([{ t: 'room.closed', roomId: ROOM_B, reason: 'closed' }]);
    await told(3);
    expect(notes[2].options).toMatchObject({ body: 'This room was closed.', tag: `closed:${ROOM_B}`, silent: true });
  });

  it("counts everything that waits on the person on the installed app's badge, unless they turned the count off", () => {
    const { rooms, settings } = setup();
    expect(takeBadge).toHaveBeenCalledTimes(1);
    rooms.applyCounts({
      [ROOM_A]: { unread: 5, mentions: 2 },
      [ROOM_B]: { unread: 0, mentions: 0, waiting: [{ id: 'req-1', name: 'Sam', kind: 'person' }] },
    });
    pending.set([{ requestId: 'r1', roomId: ROOM_A, roomTitle: 'Core Team', agentName: 'Wren', title: 'Deploy?', risk: 'normal' } as OperatorRequestView]);
    TestBed.tick();
    expect(setAppBadge).toHaveBeenLastCalledWith(4);
    settings.update({ badge: false });
    TestBed.tick();
    expect(setAppBadge).toHaveBeenLastCalledWith(0);
  });

  it('on the desktop app\'s page posts nothing and tells the app which room is in front', async () => {
    const viewing = vi.fn().mockResolvedValue(undefined);
    const test = vi.fn().mockResolvedValue(undefined);
    const plane = makeFakePlane({
      isLocal: true,
      roomNotifications: {
        read: vi.fn().mockResolvedValue('mentions'),
        save: vi.fn(),
        settings: vi.fn().mockResolvedValue({ settings: defaultNotifySettings(), locale: 'en', rooms: {} }),
        saveSettings: vi.fn().mockResolvedValue({ settings: defaultNotifySettings(), locale: 'en', rooms: {} }),
        test,
        viewing,
      },
    });
    const { rooms, watch } = setup(plane);
    rooms.applyCounts({ [ROOM_B]: { unread: 0, mentions: 0 } });
    rooms.applyDigests({ [ROOM_B]: digest() });
    TestBed.tick();
    rooms.applyDigests({ [ROOM_B]: digest(mention('m1', 'the app tells this')) });
    await quiet(0);
    expect(viewing).not.toHaveBeenCalled();
    rooms.setOpenRoom(ROOM_B, false);
    visible.set(true);
    window.dispatchEvent(new Event('focus'));
    TestBed.tick();
    expect(viewing).toHaveBeenLastCalledWith(ROOM_B);
    window.dispatchEvent(new Event('blur'));
    TestBed.tick();
    expect(viewing).toHaveBeenLastCalledWith(null);
    expect(await watch.test()).toBe(true);
    expect(test).toHaveBeenCalledTimes(1);
  });
});
