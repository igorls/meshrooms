import { DOCUMENT } from '@angular/common';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { Visibility } from '../../platform/visibility';
import { PrefsStore } from '../prefs/prefs-store';
import { RoomsStore } from './rooms-store';

const ROOM_A = '11111111-1111-4111-8111-111111111111';
const ROOM_B = '22222222-2222-4222-8222-222222222222';

interface FakeNotificationInstance {
  title: string;
  options: NotificationOptions | undefined;
  onclick: (() => void) | null;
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
    ...overrides,
  };
}

describe('PB-04: host join-request browser notifications & reload persistence', () => {
  let createdNotes: FakeNotificationInstance[];
  let origNotification: unknown;
  let visibleSig: ReturnType<typeof signal<boolean>>;
  let navigateSpy: ReturnType<typeof vi.fn>;
  let focusSpy: ReturnType<typeof vi.fn>;
  let activePrefs: PrefsStore | null = null;

  beforeEach(() => {
    createdNotes = [];
    visibleSig = signal(false);
    navigateSpy = vi.fn().mockResolvedValue(true);
    focusSpy = vi.fn();

    const FakeNotification = function (
      this: FakeNotificationInstance,
      title: string,
      options?: NotificationOptions
    ) {
      this.title = title;
      this.options = options;
      this.onclick = null;
      this.closed = false;
      this.close = () => {
        this.closed = true;
      };
      createdNotes.push(this);
    } as unknown as typeof Notification;
    (FakeNotification as unknown as { permission: NotificationPermission }).permission = 'granted';

    origNotification = (window as unknown as { Notification?: unknown }).Notification;
    (window as unknown as { Notification?: unknown }).Notification = FakeNotification;
    vi.spyOn(window, 'focus').mockImplementation(focusSpy as () => void);
  });

  afterEach(() => {
    activePrefs?.setHostJoinNotifications(false);
    activePrefs = null;
    (window as unknown as { Notification?: unknown }).Notification = origNotification;
    vi.restoreAllMocks();
  });

  async function setup(plane: DataPlane, lang: 'en' | 'pt-BR' = 'en') {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: lang,
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: ['common'],
          loader: async current =>
            current === 'pt-BR'
              ? {
                  appName: 'Meshrooms',
                  notices: {
                    joinPerson: '{name} pediu para entrar em {room}',
                    joinAgent: '{name}, um agente, aguarda para entrar em {room}',
                    joinCompanion: 'Novo dispositivo de {name} aguarda para entrar em {room}',
                    joinCompanionAnon: 'Um novo dispositivo aguarda para entrar em {room}',
                    someone: 'Alguém',
                    anAgent: 'Um agente',
                  },
                }
              : {
                  appName: 'Meshrooms',
                  notices: {
                    joinPerson: '{name} asked to join {room}',
                    joinAgent: '{name}, an agent, is waiting to join {room}',
                    joinCompanion: '{name}’s new device is waiting to join {room}',
                    joinCompanionAnon: 'A new device is waiting to join {room}',
                    someone: 'Someone',
                    anAgent: 'An agent',
                  },
                },
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: plane },
        { provide: Visibility, useValue: { visible: visibleSig.asReadonly() } },
        { provide: Router, useValue: { navigate: navigateSpy } },
        DataBridge,
        PrefsStore,
        RoomsStore,
      ],
    });
    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces(['common']);
    const prefs = TestBed.inject(PrefsStore);
    activePrefs = prefs;
    return {
      prefs,
      rooms: TestBed.inject(RoomsStore),
      doc: TestBed.inject(DOCUMENT),
    };
  }

  it('persists hostJoinNotifications across reloads', async () => {
    const plane1 = makeFakePlane();
    const { prefs: prefs1 } = await setup(plane1);
    expect(prefs1.hostJoinNotifications()).toBe(false);
    prefs1.setHostJoinNotifications(true);
    expect(prefs1.hostJoinNotifications()).toBe(true);

    // Simulate page reload with fresh TestBed: preference survives in localStorage.
    TestBed.resetTestingModule();
    const plane2 = makeFakePlane();
    const { prefs: prefs2 } = await setup(plane2);
    expect(prefs2.hostJoinNotifications()).toBe(true);

    // Turning it off also persists across reloads.
    prefs2.setHostJoinNotifications(false);
    TestBed.resetTestingModule();
    const { prefs: prefs3 } = await setup(makeFakePlane());
    expect(prefs3.hostJoinNotifications()).toBe(false);
  });

  it('notifies background host with localized text and navigates on click', async () => {
    const plane = makeFakePlane();
    const { prefs, rooms } = await setup(plane, 'en');
    prefs.setHostJoinNotifications(true);
    rooms.setOpenRoom(ROOM_A, false);
    rooms.applyRecent([
      { id: ROOM_A, title: 'Core Team' },
      { id: ROOM_B, title: 'Design Room' },
    ]);
    rooms.applyCounts({
      [ROOM_B]: {
        unread: 0,
        mentions: 0,
        waiting: [{ id: 'req-1', name: 'Alice', kind: 'person' }],
      },
    });
    TestBed.tick();

    expect(createdNotes.length).toBe(1);
    expect(createdNotes[0].title).toBe('Design Room · Meshrooms');
    expect(createdNotes[0].options?.body).toBe('Someone asked to join Design Room');
    expect(createdNotes[0].options?.body).not.toContain('Alice');
    expect(createdNotes[0].options?.tag).toBe(`${ROOM_B}:req-1`);

    // Clicking the notification focuses the window, navigates to the room, and closes the note.
    createdNotes[0].onclick?.();
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(navigateSpy).toHaveBeenCalledWith(['/r', ROOM_B]);
    expect(createdNotes[0].closed).toBe(true);
  });

  it('localizes host join notifications in pt-BR without leaking requester text', async () => {
    const plane = makeFakePlane();
    const { prefs, rooms } = await setup(plane, 'pt-BR');
    prefs.setHostJoinNotifications(true);
    rooms.applyRecent([{ id: ROOM_B, title: 'Design Room' }]);
    rooms.applyCounts({
      [ROOM_B]: {
        unread: 0,
        mentions: 0,
        waiting: [{ id: 'req-pt', name: 'Untrusted Stranger Text', kind: 'person' }],
      },
    });
    TestBed.tick();

    expect(createdNotes.length).toBe(1);
    expect(createdNotes[0].title).toBe('Design Room · Meshrooms');
    expect(createdNotes[0].options?.body).toBe('Alguém pediu para entrar em Design Room');
    expect(createdNotes[0].options?.body).not.toContain('Untrusted');
    expect(createdNotes[0].options?.tag).toBe(`${ROOM_B}:req-pt`);
  });

  it('records requests seen while visible so switching tabs later does not alert for them', async () => {
    visibleSig.set(true);
    const plane = makeFakePlane();
    const { prefs, rooms } = await setup(plane);
    prefs.setHostJoinNotifications(true);
    rooms.applyRecent([{ id: ROOM_A, title: 'Core Team' }]);
    rooms.applyCounts({
      [ROOM_A]: {
        unread: 0,
        mentions: 0,
        waiting: [{ id: 'req-visible', name: 'Bob', kind: 'person' }],
      },
    });
    TestBed.tick();
    expect(createdNotes.length).toBe(0);

    // Tab goes hidden: req-visible must NOT fire retroactively.
    visibleSig.set(false);
    TestBed.tick();
    expect(createdNotes.length).toBe(0);

    // A brand-new request arriving while hidden DOES fire.
    rooms.applyCounts({
      [ROOM_A]: {
        unread: 0,
        mentions: 0,
        waiting: [
          { id: 'req-visible', name: 'Bob', kind: 'person' },
          { id: 'req-new', name: 'Carol', kind: 'agent' },
        ],
      },
    });
    TestBed.tick();
    expect(createdNotes.length).toBe(1);
    expect(createdNotes[0].options?.tag).toBe(`${ROOM_A}:req-new`);
  });
});
