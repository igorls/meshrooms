import { LayoutState } from '../../platform/layout-state';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { ADD_TRIES_KEY, PAIRED_FLAG, SYNC_KEY } from '@domain/browser/desktop-join';
import { addLink, encodeSecret, pairBindKey, roomSecret } from '@domain/browser/pairing';
import { DEFAULT_ROOM_SETTINGS, deviceId, type BrowserDevice } from '@domain/browser/protocol';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import type { RoomTrustView } from '../../data-plane/protocol.model';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { SidePanelStore } from '../../state/prefs/side-panel-store';
import { BoardStore } from '../../state/room/board-store';
import { TimelineStore } from '../../state/room/timeline-store';
import { PresenceStore } from '../../state/room/presence-store';
import { RoomStore } from '../../state/room/room-store';
import { FakeRoomVfs } from '../../data-plane/fake-room-vfs';
import { RoomPage } from './room-page';

const ROOM_ID = '11111111-1111-4111-8111-111111111111';

describe('RoomPage & RoomHeader', () => {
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
    // A check-in from just now: an agent that stopped checking in is no longer listed as working.
    const checkedIn = Date.now();
    presenceStore.apply(1, {
      connected: ['d-2', 'd-3'],
      activity: {
        'a-1': { state: 'working', since: checkedIn - 60_000, heartbeat: checkedIn, receivedAt: checkedIn, note: 'Polishing sidebar' },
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

    // Another tab of the browser takes the room: a write here is fenced off and the peers drop. One banner says so
    // and offers the way back; the fenced error and the reconnect banner would only repeat it.
    roomStore.setError({ code: 'storage-fenced', message: 'fenced' });
    roomStore.applyEvents([{ t: 'network', roomId: ROOM_ID, problem: 'Peer connection interrupted.' }]);
    await fixture.whenStable();

    const banners = el.querySelectorAll<HTMLElement>('mr-banner-stack .mr-banner-stack__banner');
    expect(banners.length).toBe(1);
    expect(banners[0].textContent).toContain('This room is open in another tab. Reload to use it here.');
    expect(banners[0].querySelector('button')?.textContent?.trim()).toBe('Reload');
    expect(el.querySelector('mr-banner-stack')?.classList).toContain('is-flush');

    // Nothing sent from this tab would arrive, and an invitation to connect an agent here would lead nowhere.
    expect(el.querySelector('mr-agent-cta section')).toBeNull();
    const field = await vi.waitFor(() => {
      const found = el.querySelector<HTMLTextAreaElement>('mr-composer textarea');
      if (!found) throw new Error('composer not loaded');
      return found;
    });
    expect(field.readOnly).toBe(true);
    expect(el.querySelector<HTMLButtonElement>('mr-composer button[type="submit"]')?.disabled).toBe(true);
  });

  const mountWideRoom = async (vfs?: FakeRoomVfs) => {
    const plane: DataPlane = {
      isLocal: false,
      label: 'Meshrooms',
      start: async () => ({ deviceId: 'd-self', recent: [], name: 'Ada' }),
      health: async () => ({}),
      roomInfo: async () => ({ title: 'Docs Room', historyForNewcomers: false }),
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
      ...(vfs ? { vfs } : {}),
    };
    TestBed.configureTestingModule({
      imports: [RoomPage],
      providers: [
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en', 'pt-BR'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog, detectLanguage: false }),
        provideRouter([]),
        { provide: DATA_PLANE, useValue: plane },
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common', 'room', 'mesh', 'pane', 'pairing']);
    vi.spyOn(TestBed.inject(LayoutState), 'paneBeside').mockReturnValue(true);
    const fixture = TestBed.createComponent(RoomPage);
    fixture.componentRef.setInput('id', ROOM_ID);
    await fixture.whenStable();
    fixture.debugElement.injector.get(RoomStore).applyStatus(1, {
      title: 'Docs Room', epoch: '1', hostOnline: true, memberId: 'm-1', ownerId: 'm-1', deviceId: 'd-self', requests: [],
      members: [
        { id: 'm-1', name: 'Ada', role: 'human' },
        { id: 'agent', name: 'Wren', role: 'agent', operatorId: 'm-1', harness: 'codex' },
      ],
      devices: [{ id: 'device', memberId: 'agent', label: 'App', publicKey: 'k', admittedAt: 1 }],
      formerDevices: [], renames: [], settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: false, repositories: [], claims: [], agentInvites: [], expiresAt: undefined, relayUrl: undefined,
    });
    await fixture.whenStable();
    return fixture;
  };

  it('shows current agent notes, tasks and reply recipients in the overview, clearing stale work', async () => {
    const fixture = await mountWideRoom();
    const el = fixture.nativeElement as HTMLElement;
    const injector = fixture.debugElement.injector;
    const presence = injector.get(PresenceStore);
    const now = Date.now();
    const work = { state: 'working' as const, since: now - 1000, heartbeat: now, receivedAt: now };
    const reply = { messages: ['msg1', 'msg2'] };
    const on = { ...reply, tasks: ['task'] };
    const detail = () => el.querySelector('mr-room-overview .agent .activity')?.textContent;
    injector.get(BoardStore).apply(1, {
      tasks: [{ id: 'task', title: 'Compare caches', status: 'doing', notes: '', updatedBy: 'agent',
        revision: 1, updatedAt: new Date(now).toISOString() }],
      ops: [],
    });
    vi.spyOn(injector.get(TimelineStore), 'messageSummaryById').mockReturnValue(new Map(
      reply.messages.map(id => [id, { id, memberId: 'm-1', at: now, replyToMemberId: null }])
    ));

    presence.apply(1, { connected: ['device'], activity: { device: { ...work, on, note: 'Timing warm reads' } } });
    await fixture.whenStable();
    expect(detail()).toBe('Timing warm reads');
    expect(el.querySelector('mr-room-overview .agent svg[mrAgentMark]')).toBeTruthy();
    presence.apply(2, { connected: ['device'], activity: { device: { ...work, on } } });
    await fixture.whenStable();
    expect(detail()).toContain('Compare caches');
    presence.apply(3, { connected: ['device'], activity: { device: { ...work, on: reply } } });
    await fixture.whenStable();
    expect(detail()).toBe('Replying to Ada');

    const old = now - 40 * 60_000;
    presence.apply(4, { connected: ['device'], activity: {
      device: { ...work, on, since: old, heartbeat: old, note: 'Old progress' },
    } });
    await fixture.whenStable();
    expect(detail()).toBeUndefined();
    presence.apply(5, { connected: [], activity: { device: { ...work, on, note: 'Disconnected' } } });
    await fixture.whenStable();
    expect(detail()).toBeUndefined();
    expect(el.querySelector('mr-room-overview .agent small')?.textContent).toContain('Offline');
  });

  it('offers Documents in the header only where the data plane runs them, and opens the panel', async () => {
    const button = (root: HTMLElement) => root.querySelector<HTMLButtonElement>('button[aria-controls="browser-documents"]');

    const without = await mountWideRoom(undefined);
    expect(button(without.nativeElement as HTMLElement)).toBeNull();
    // A Documents panel saved from another visit closes again here.
    TestBed.inject(SidePanelStore).openDocuments();
    await without.whenStable();
    expect(TestBed.inject(SidePanelStore).kind()).toBe('none');
    TestBed.resetTestingModule();

    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM_ID, 'notes/plan.md', 'Plan\n');
    const fixture = await mountWideRoom(vfs);
    const el = fixture.nativeElement as HTMLElement;
    expect(button(el)?.textContent).toContain('Documents');
    button(el)!.click();
    await vi.waitFor(async () => {
      await fixture.whenStable();
      // The row shows the name and its folder apart; the whole path is its title.
      expect(el.querySelector('mr-documents-panel [title="notes/plan.md"]')?.textContent).toContain('plan.md');
    });
    expect(TestBed.inject(SidePanelStore).kind()).toBe('documents');
    expect(button(el)?.getAttribute('aria-expanded')).toBe('true');
    const overview = el.querySelector<HTMLButtonElement>('button[aria-controls="browser-overview"]');
    expect(overview).toBeTruthy();
    expect(el.querySelector('.mr-resize-handle[aria-controls="browser-documents"]')).toBeTruthy();
    overview!.click();
    await fixture.whenStable();
    expect(el.querySelector('mr-room-overview#browser-overview')).toBeTruthy();
    expect(el.querySelector('.mr-resize-handle[aria-controls="browser-overview"]')).toBeTruthy();
    expect(overview!.getAttribute('aria-expanded')).toBe('true');
    overview!.click();
    await fixture.whenStable();
    expect(el.querySelector('.mr-room-workspace > .mr-resize-handle')).toBeNull();
  });

  describe('with the desktop app paired', () => {
    const SELF = 'a'.repeat(64), APP = 'b'.repeat(64), KEY = new Uint8Array(32).map((_, i) => 32 - i);
    let opened: string[];

    const storage = () => document.defaultView!.localStorage;

    afterEach(() => {
      storage().removeItem(PAIRED_FLAG);
      storage().removeItem(SYNC_KEY);
      storage().removeItem(ADD_TRIES_KEY);
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    async function openRoom(command: DataPlane['command']) {
      opened = [];
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
        opened.push(this.href);
      });
      const plane: DataPlane = {
        isLocal: false,
        label: 'Meshrooms',
        start: async () => ({ deviceId: SELF, recent: [], name: 'Ada' }),
        health: async () => ({}),
        roomInfo: async () => ({ title: 'Later Room', historyForNewcomers: false }),
        roomOrigin: () => 'http://localhost',
        open: async () => undefined,
        close: async () => undefined,
        leave: () => undefined,
        forget: async () => [],
        setView: () => undefined,
        page: async () => ({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
        command,
        session: async () => undefined as never,
        avatars: { acquire: () => '', release: () => undefined },
        livePort: async () => new MessageChannel().port1,
        setVisibility: () => undefined,
        events: () => () => undefined,
      };
      TestBed.configureTestingModule({
        imports: [RoomPage],
        providers: [
          provideTranslation({ defaultLang: 'en', supportedLangs: ['en', 'pt-BR'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog, detectLanguage: false }),
          provideRouter([]),
          { provide: DATA_PLANE, useValue: plane },
        ],
      });
      await TestBed.inject(TranslationService).ensureNamespaces(['common', 'room', 'mesh', 'pane', 'pairing']);
      const fixture = TestBed.createComponent(RoomPage);
      fixture.componentRef.setInput('id', ROOM_ID);
      await fixture.whenStable();
      const roomStore = fixture.debugElement.injector.get(RoomStore);
      const status = async (rev: number, devices: BrowserDevice[], trust?: RoomTrustView) => {
        roomStore.applyStatus(rev, {
          ...(trust ? { trust } : {}),
          title: 'Later Room', epoch: '1', hostOnline: true, memberId: 'm-1', ownerId: 'm-1', deviceId: SELF, requests: [],
          members: [{ id: 'm-1', name: 'Ada', role: 'human' }], devices, formerDevices: [], renames: [], settings: DEFAULT_ROOM_SETTINGS,
          historyForNewcomers: false, repositories: [], claims: [], agentInvites: [], expiresAt: undefined, relayUrl: undefined,
        });
        await fixture.whenStable();
      };
      /** The desktop app's entry, in the header's "…" menu (opened first when it is closed; the menu renders in an overlay). */
      const desktopButton = async () => {
        if (!document.querySelector('.mr-room-actions-menu__panel')) {
          (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('.mr-room-actions-menu__trigger')!.click();
          await fixture.whenStable();
        }
        return document.querySelector<HTMLElement>('[data-desktop-app-entry]');
      };
      return { fixture, roomStore, status, desktopButton };
    }
    const device = (id: string, label: string, memberId = 'm-1') => ({ id, memberId, label, publicKey: 'k', admittedAt: 1 }) as BrowserDevice;

    it('offers workspace sharing only on the device that signs the roster', async () => {
      const { roomStore, status } = await openRoom(vi.fn().mockResolvedValue({}));
      const devices = [device(SELF, 'Browser'), device(APP, 'Other host device')];
      await status(1, devices, { unconfirmed: [], waiting: false, host: APP });
      expect(roomStore.isHost()).toBe(true);
      expect(roomStore.canOfferWorkspace()).toBe(false);
      await status(2, devices, { unconfirmed: [], waiting: false, host: SELF });
      expect(roomStore.canOfferWorkspace()).toBe(true);
    });

    it('offers Add to desktop app where the app is not, adds the room with one press, then offers to open it', async () => {
      storage().setItem(PAIRED_FLAG, '1');
      storage().setItem(SYNC_KEY, JSON.stringify({ device: SELF, key: encodeSecret(KEY), app: 'app-key' }));
      const command = vi.fn(async (_room: string, action: string) => (action === 'link' ? { roomId: ROOM_ID, admitted: true, linked: { id: APP } } : {}));
      const { fixture, status, desktopButton } = await openRoom(command as unknown as DataPlane['command']);
      // Another person's app in the room is not this person's.
      await status(1, [device(SELF, 'Browser'), device(APP, 'Meshrooms app', 'm-2')]);
      expect((await desktopButton())?.tagName).toBe('BUTTON');
      expect((await desktopButton())?.textContent?.trim()).toBe('Add to desktop app');

      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
      vi.setSystemTime(1_764_460_800_000);
      (await desktopButton())!.click();
      // The link goes out once the add's keys are made (WebCrypto, outside the fake clock); the first try 4 s later.
      await vi.waitFor(() => expect(opened.length).toBe(1));
      expect((await desktopButton())?.textContent?.trim()).toBe('Adding to desktop app…');
      // The first try waits for an effect on the one-second clock: step the fake clock and run change detection after
      // each tick, as the app's scheduler would, so the try and its outcome do not wait on real timers.
      for (let passed = 0; passed < 4_500; passed += 1_000) {
        await vi.advanceTimersByTimeAsync(Math.min(1_000, 4_500 - passed));
        TestBed.tick();
      }
      await fixture.whenStable();
      const at = '1764460800000';
      expect(opened).toEqual([await addLink({ origin: location.origin, room: ROOM_ID, device: SELF, at, key: KEY })]);
      // Only for the app key this browser pinned when it paired.
      expect(command).toHaveBeenCalledWith(ROOM_ID, 'link', { pairing: encodeSecret(await roomSecret(KEY, ROOM_ID, at)), bindKey: await pairBindKey(KEY, ROOM_ID), expectKey: 'app-key' });
      // Linked, on the room service's answer: not said as added until the room lists the app's device.
      const page = () => (fixture.nativeElement as HTMLElement).textContent;
      expect(page()).toContain('Linked: the desktop app on this computer is in this room once the host’s list of devices shows it.');
      expect(page()).not.toContain('Added: this room is in the desktop app');
      // Another device of this person's, or the app under another member: still only linked.
      await status(2, [device(SELF, 'Browser'), device(APP, 'Meshrooms app', 'm-2')]);
      await status(3, [device(SELF, 'Browser'), device(APP, 'Meshrooms app', 'm-2'), device('c'.repeat(64), 'Meshrooms app')]);
      expect(page()).not.toContain('Added: this room is in the desktop app');

      // The app's device arrives in the room as this person's (this room has no roster, so the listing is the room's):
      // added, and the header opens the room there instead.
      await status(4, [device(SELF, 'Browser'), device(APP, 'Meshrooms app')]);
      expect(page()).toContain('Added: this room is in the desktop app');
      expect((await desktopButton())?.tagName).toBe('A');
      expect((await desktopButton())?.getAttribute('href')).toContain('//join?origin=');
    });

    it('with a verified roster, says the app is added only once that roster lists it under this person, whatever the service says', async () => {
      storage().setItem(PAIRED_FLAG, '1');
      storage().setItem(SYNC_KEY, JSON.stringify({ device: SELF, key: encodeSecret(KEY), app: 'app-key' }));
      const command = vi.fn(async (_room: string, action: string) => (action === 'link' ? { roomId: ROOM_ID, admitted: true, linked: { id: APP } } : {}));
      const { fixture, status, desktopButton } = await openRoom(command as unknown as DataPlane['command']);
      const roster = (own: string[]): RoomTrustView => ({ unconfirmed: [], waiting: false, host: 'h'.repeat(64), ownDevices: own });
      await status(1, [device(SELF, 'Browser')], roster([SELF]));
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
      vi.setSystemTime(1_764_460_800_000);
      (await desktopButton())!.click();
      await vi.waitFor(() => expect(opened.length).toBe(1));
      for (let passed = 0; passed < 4_500; passed += 1_000) {
        await vi.advanceTimersByTimeAsync(Math.min(1_000, 4_500 - passed));
        TestBed.tick();
      }
      await fixture.whenStable();
      const page = () => (fixture.nativeElement as HTMLElement).textContent;
      expect(page()).toContain('Linked: the desktop app on this computer is in this room once');
      // The service lists the app under this person's member, but the verified roster lists it under another: not added.
      await status(2, [device(SELF, 'Browser'), device(APP, 'Meshrooms app')], roster([SELF]));
      expect(page()).not.toContain('Added: this room is in the desktop app');
      // A desktop runner that is holding its roster omits host and ownDevices. Its service list cannot confirm the app.
      await status(3, [device(SELF, 'Browser'), device(APP, 'Meshrooms app')], { unconfirmed: [], waiting: false, held: true });
      expect(page()).not.toContain('Added: this room is in the desktop app');
      // The verified roster lists it under this person's member: added.
      await status(4, [device(SELF, 'Browser'), device(APP, 'Meshrooms app')], roster([SELF, APP]));
      expect(page()).toContain('Added: this room is in the desktop app');
    });

    it('in a room whose host approves new devices, waits for the host, then says Added once the verified roster lists the app under this person', async () => {
      const appKey = btoa('k'.repeat(65)), appId = await deviceId(appKey);
      storage().setItem(PAIRED_FLAG, '1');
      storage().setItem(SYNC_KEY, JSON.stringify({ device: SELF, key: encodeSecret(KEY), app: appKey }));
      // The engine checked the app's proof for the pinned key; the request waits for the host.
      const command = vi.fn(async (_room: string, action: string) => (action === 'link' ? { roomId: ROOM_ID, admitted: false, linked: { id: appId, publicKey: appKey, requestId: 'r1' } } : {}));
      const { fixture, status, desktopButton } = await openRoom(command as unknown as DataPlane['command']);
      const roster = (own: string[]): RoomTrustView => ({ unconfirmed: [], waiting: false, host: 'h'.repeat(64), ownDevices: own });
      await status(1, [device(SELF, 'Browser')], roster([SELF]));
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
      vi.setSystemTime(1_764_460_800_000);
      (await desktopButton())!.click();
      await vi.waitFor(() => expect(opened.length).toBe(1));
      for (let passed = 0; passed < 4_500; passed += 1_000) {
        await vi.advanceTimersByTimeAsync(Math.min(1_000, 4_500 - passed));
        TestBed.tick();
      }
      await fixture.whenStable();
      const page = () => (fixture.nativeElement as HTMLElement).textContent;
      expect(command).toHaveBeenCalledWith(ROOM_ID, 'link', expect.objectContaining({ expectKey: appKey }));
      await vi.waitFor(() => expect(page()).toContain('host approves new devices, so the app waits for them.'));
      // Still waiting: the service may list it, but the verified roster does not list it under this person yet.
      await status(2, [device(SELF, 'Browser'), device(appId, 'Meshrooms app')], roster([SELF]));
      expect(page()).not.toContain('Added: this room is in the desktop app');
      // The host admitted it, and the verified roster lists it as this person's: added.
      await status(3, [device(SELF, 'Browser'), device(appId, 'Meshrooms app')], roster([SELF, appId]));
      expect(page()).toContain('Added: this room is in the desktop app');
    });

    /** The desktop app's dialog, as DialogService puts it on the page; closed again by its own button. */
    async function desktopDialog() {
      if (typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal !== 'function') {
        HTMLDialogElement.prototype.showModal = function showModal() {
          this.setAttribute('open', '');
        };
        HTMLDialogElement.prototype.close = function close() {
          this.removeAttribute('open');
        };
      }
      let dialog: HTMLElement | null = null;
      await vi.waitFor(() => {
        dialog = document.querySelector<HTMLElement>('mr-desktop-pairing-dialog');
        expect(dialog).toBeTruthy();
      });
      return dialog as unknown as HTMLElement;
    }

    it('explains and pairs in the desktop app’s dialog when this browser holds no sync key', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
      storage().setItem(PAIRED_FLAG, '1');
      const command = vi.fn(async () => ({}));
      const { status, desktopButton } = await openRoom(command as unknown as DataPlane['command']);
      await status(1, [device(SELF, 'Browser')]);
      (await desktopButton())!.click();
      const dialog = await desktopDialog();
      expect(dialog.textContent).toContain('Pair it once more to turn that on');
      expect(dialog.textContent).toContain('Pair this browser');
      expect(TestBed.inject(SidePanelStore).kind()).not.toBe('details');
      expect(opened).toEqual([]);
      expect(command).not.toHaveBeenCalledWith(ROOM_ID, 'link', expect.anything());
      dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    });

    it('asks a browser paired before this release to pair again once, adding nothing', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
      storage().setItem(PAIRED_FLAG, '1');
      // As the release kept it: a sync key with no app key pinned.
      storage().setItem(SYNC_KEY, JSON.stringify({ device: SELF, key: encodeSecret(KEY) }));
      const command = vi.fn(async () => ({}));
      const { status, desktopButton } = await openRoom(command as unknown as DataPlane['command']);
      await status(1, [device(SELF, 'Browser')]);
      expect((await desktopButton())?.textContent?.trim()).toBe('Add to desktop app');
      (await desktopButton())!.click();
      const dialog = await desktopDialog();
      expect(dialog.textContent).toContain('paired by an earlier version of Meshrooms');
      expect(dialog.textContent).toContain('Pair this browser');
      expect(opened).toEqual([]);
      expect(command).not.toHaveBeenCalledWith(ROOM_ID, 'link', expect.anything());
      dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    });

    it('pairs again, adding nothing, once the sync key was deleted after the page read it (the app removed)', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
      storage().setItem(PAIRED_FLAG, '1');
      storage().setItem(SYNC_KEY, JSON.stringify({ device: SELF, key: encodeSecret(KEY), app: 'app-key' }));
      const command = vi.fn(async () => ({}));
      const { status, desktopButton } = await openRoom(command as unknown as DataPlane['command']);
      await status(1, [device(SELF, 'Browser')]);
      // Removing the app's device deleted the sync key and its pinned key (source.ts), after this page read them.
      storage().removeItem(SYNC_KEY);
      (await desktopButton())!.click();
      const dialog = await desktopDialog();
      expect(dialog.textContent).toContain('Pair it once more to turn that on');
      expect(opened).toEqual([]);
      expect(command).not.toHaveBeenCalledWith(ROOM_ID, 'link', expect.anything());
      dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    });

    it('offers the desktop app from the header’s menu to a browser that never paired', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
      const { status, desktopButton } = await openRoom(vi.fn(async () => ({})) as unknown as DataPlane['command']);
      await status(1, [device(SELF, 'Browser')]);
      expect((await desktopButton())?.textContent).toContain('Desktop app');
      (await desktopButton())!.click();
      const dialog = await desktopDialog();
      expect(dialog.querySelector('#mr-desktop-app-title')?.textContent).toContain('Use Meshrooms on this computer');
      dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    });
  });
});
