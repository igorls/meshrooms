import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { SidePanelStore } from '../../state/prefs/side-panel-store';
import { PresenceStore } from '../../state/room/presence-store';
import { RoomStore } from '../../state/room/room-store';
import { RoomPage } from './room-page';

const ROOM_ID = '11111111-1111-4111-8111-111111111111';

describe('RoomPage & RoomHeader', () => {
  beforeEach(() => {
    if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: (query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: () => undefined,
          removeListener: () => undefined,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          dispatchEvent: () => false,
        }),
      });
    }
  });

  it('opens admitted room, renders header toggles, and honours ?work= deep link (D16)', async () => {
    const plane: DataPlane = {
      isLocal: false,
      label: 'Meshrooms',
      start: async () => ({ deviceId: 'd-self', recent: [], name: 'Ada' }),
      health: async () => ({}),
      roomInfo: async () => ({ title: 'Core Room', historyForNewcomers: true }),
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

    TestBed.configureTestingModule({
      imports: [RoomPage],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        provideRouter([]),
        { provide: DATA_PLANE, useValue: plane },
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces(['common', 'room', 'mesh', 'pane', 'pairing']);
    TestBed.inject(Copy);

    const fixture = TestBed.createComponent(RoomPage);
    fixture.componentRef.setInput('id', ROOM_ID);
    fixture.componentRef.setInput('work', 'task:t-42');
    await fixture.whenStable();

    const sidePanel = TestBed.inject(SidePanelStore);
    expect(sidePanel.kind()).toBe('work');
    expect(sidePanel.panel().selectedWork).toEqual({ kind: 'task', key: 't-42' });

    const roomStore = fixture.debugElement.injector.get(RoomStore);
    roomStore.applyStatus(1, {
      title: 'Core Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-self',
      requests: [],
      members: [{ id: 'm-1', name: 'Ada', role: 'human' }],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: { ...DEFAULT_ROOM_SETTINGS, historyForNewcomers: true },
      historyForNewcomers: true,
      repositories: [],
      claims: [],
      agentInvites: [],
      expiresAt: undefined,
      relayUrl: undefined,
    });
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Core Room');
    expect(el.querySelector('mr-room-header')).toBeTruthy();
    expect(el.querySelector('mr-conversation')).toBeTruthy();
    expect(el.querySelector('mr-composer')).toBeTruthy();
    expect(el.querySelector('mr-pause-banner')).toBeTruthy();
    expect(el.querySelector('mr-join-requests')).toBeTruthy();

    // Wire agents & peer presence into the rail's "Active in room" pulse card.
    roomStore.applyStatus(2, {
      title: 'Core Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-self',
      requests: [],
      members: [
        { id: 'm-1', name: 'Ada', role: 'human' },
        { id: 'a-1', name: 'Wren', role: 'agent', operatorId: 'm-1' },
      ],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: { ...DEFAULT_ROOM_SETTINGS, historyForNewcomers: true },
      historyForNewcomers: true,
      repositories: [],
      claims: [],
      agentInvites: [],
      expiresAt: undefined,
      relayUrl: undefined,
    });
    const presenceStore = fixture.debugElement.injector.get(PresenceStore);
    presenceStore.apply(1, {
      connected: ['d-2', 'd-3'],
      activity: {
        'a-1': { state: 'working', since: 1, heartbeat: 2, receivedAt: 2, note: 'Polishing sidebar' },
      },
    });
    await fixture.whenStable();
    const presenceCard = el.querySelector('mr-rail-presence');
    expect(presenceCard?.textContent).toContain('Polishing sidebar');
    expect(presenceCard?.textContent).not.toContain('connected');
  });

  it('announces "Request sent." in an sr-only live region without duplicating a visible success banner', async () => {
    const plane: DataPlane = {
      isLocal: false,
      label: 'Meshrooms',
      start: async () => ({ deviceId: 'd-self', recent: [], name: 'Ada' }),
      health: async () => ({}),
      roomInfo: async () => ({ title: 'Core Room', historyForNewcomers: false }),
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

    TestBed.configureTestingModule({
      imports: [RoomPage],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        provideRouter([]),
        { provide: DATA_PLANE, useValue: plane },
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces(['common', 'room', 'mesh', 'pane', 'pairing']);
    TestBed.inject(Copy);

    const fixture = TestBed.createComponent(RoomPage);
    fixture.componentRef.setInput('id', ROOM_ID);
    await fixture.whenStable();

    await (fixture.componentInstance as unknown as {
      onAskJoin(event: { kind: 'person'; name: string }): Promise<void>;
    }).onAskJoin({ kind: 'person', name: 'Ada' });
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    const live = el.querySelector<HTMLElement>('p.sr-only[role="status"]');
    expect(live?.textContent?.trim()).toBe('Request sent.');
    expect(el.querySelector('mr-banner-stack .mr-notice--success')).toBeNull();
  });

  it('clears the connection-interrupted banner when clicking Try again and reopens the room session', async () => {
    let openCalls = 0;
    const plane: DataPlane = {
      isLocal: false,
      label: 'Meshrooms',
      start: async () => ({ deviceId: 'd-self', recent: [], name: 'Ada' }),
      health: async () => ({}),
      roomInfo: async () => ({ title: 'SKALDHEIM', historyForNewcomers: false }),
      roomOrigin: () => 'http://localhost',
      open: async () => {
        openCalls++;
      },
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

    TestBed.configureTestingModule({
      imports: [RoomPage],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        provideRouter([]),
        { provide: DATA_PLANE, useValue: plane },
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces(['common', 'room', 'mesh', 'pane', 'pairing']);
    TestBed.inject(Copy);

    const fixture = TestBed.createComponent(RoomPage);
    fixture.componentRef.setInput('id', ROOM_ID);
    await fixture.whenStable();

    const roomStore = fixture.debugElement.injector.get(RoomStore);
    roomStore.applyEvents([
      {
        t: 'room.status',
        roomId: ROOM_ID,
        rev: 1,
        parts: {
          title: 'SKALDHEIM',
          epoch: '1',
          hostOnline: true,
          memberId: 'm-1',
          ownerId: 'm-1',
          deviceId: 'd-self',
          requests: [],
          members: [{ id: 'm-1', name: 'Ada', role: 'human' }],
          devices: [],
          formerDevices: [],
          renames: [],
          settings: DEFAULT_ROOM_SETTINGS,
          historyForNewcomers: false,
          repositories: [],
          claims: [],
          agentInvites: [],
          expiresAt: undefined,
          relayUrl: undefined,
        },
      },
      {
        t: 'network',
        roomId: ROOM_ID,
        problem: 'The room service rejected this action.',
        code: 'room-service-rejected',
      },
    ]);
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    const recovery = el.querySelector<HTMLElement>('mr-banner-stack section.mr-notice--recovery');
    expect(recovery?.textContent).toContain('Connection interrupted');
    expect(recovery?.textContent).toContain('The room service could not complete this request.');

    const tryAgain = recovery?.querySelector<HTMLButtonElement>('button');
    expect(tryAgain?.textContent?.trim()).toBe('Try again');
    tryAgain?.click();
    await fixture.whenStable();

    expect(openCalls).toBeGreaterThanOrEqual(2);
    expect(roomStore.network()).toBeNull();
    expect(el.querySelector('mr-banner-stack section.mr-notice--recovery')).toBeNull();
  });
});
