import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import axe from 'axe-core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { Copy } from '../../../platform/i18n/copy';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { NotifySettingsStore } from '../../../state/notify/notify-settings-store';
import { STORAGE_PREFIXES } from '../../../state/prefs/storage-names';
import { BoardStore } from '../../../state/room/board-store';
import { FilesStore } from '../../../state/room/files-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { DIALOG_DATA, DIALOG_REF } from '../../../ui/dialog/dialog';
import { SelectHarness } from '../../../ui/select/select.harness';
import { RoomImages } from '../room-images';
import { RoomSettingsDialog, type RoomSettingsData, type RoomSettingsPage } from './room-settings-dialog';

const ROOM = '33333333-3333-4333-8333-333333333334';

function dialogData(): RoomSettingsData {
  return {
    roomId: ROOM,
    page: signal<RoomSettingsPage>('members'),
    title: signal('Details Room'),
    selfName: signal('Ada'),
    avatarUrls: signal({}),
    replyAuthorsByMember: signal({}),
    offerShare: signal(false),
    offerHistory: signal(false),
    localAgentFocusRequest: signal(null),
  };
}

describe('RoomSettingsDialog (browser mode)', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
    // The hosted page keeps a room's notification level in this browser.
    document.defaultView!.localStorage.removeItem(`${STORAGE_PREFIXES.pref}notify-levels`);
  });

  it('walks its pages by keyboard, selects the notification level via mr-select, and passes light+dark axe on every page', async () => {
    const roomNotificationsSave = vi.fn(() => Promise.resolve('all' as const));
    const plane: DataPlane = {
      isLocal: false,
      label: 'Test plane',
      start: () => Promise.resolve({ deviceId: 'd-1', recent: [], name: 'Ada' }),
      health: () => Promise.resolve({}),
      roomInfo: () => Promise.resolve({ title: 'Details Room', newcomers: 'since' as const }),
      roomOrigin: () => 'http://localhost',
      open: () => Promise.resolve(),
      close: () => Promise.resolve(),
      leave: () => undefined,
      forget: () => Promise.resolve([]),
      setView: () => undefined,
      page: () =>
        Promise.resolve({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
      command: () => Promise.resolve({}),
      session: () => Promise.resolve(undefined as never),
      avatars: { acquire: () => '', release: () => undefined },
      // Only the desktop app's page asks the app; a hosted page (isLocal false) keeps the level in this browser.
      roomNotifications: {
        read: () => Promise.resolve('mentions'),
        save: roomNotificationsSave,
      },
      livePort: () => Promise.resolve(new MessageChannel().port1),
      setVisibility: () => undefined,
      events: () => () => undefined,
    };

    TestBed.configureTestingModule({
      imports: [RoomSettingsDialog],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: plane },
        { provide: ROOM_ID, useValue: ROOM },
        { provide: DIALOG_DATA, useFactory: dialogData },
        { provide: DIALOG_REF, useValue: { close: () => undefined } },
        RoomStore,
        PresenceStore,
        BoardStore,
        TimelineStore,
        FilesStore,
        RoomImages,
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane', 'pairing']);
    TestBed.inject(Copy);

    const roomStore = TestBed.inject(RoomStore);
    roomStore.applyStatus(1, {
      title: 'Details Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-1',
      requests: [],
      members: [
        { id: 'm-1', name: 'Ada', role: 'human' },
        { id: 'm-2', name: 'Bia', role: 'human' },
        { id: 'a-1', name: 'Scout', role: 'agent', operatorId: 'm-1', harness: 'Codex' },
      ],
      devices: [
        { id: 'd-1', label: 'Chrome', memberId: 'm-1', publicKey: 'pk-1', admittedAt: 1000 },
        { id: 'd-2', label: 'Safari', memberId: 'm-2', publicKey: 'pk-2', admittedAt: 1000 },
        { id: 'd-a1', label: 'Bridge', memberId: 'a-1', publicKey: 'pk-3', admittedAt: 1000 },
      ],
      formerDevices: [],
      renames: [],
      settings: { ...DEFAULT_ROOM_SETTINGS, historyForNewcomers: true },
      historyForNewcomers: true,
      repositories: ['wormdb/meshrooms'],
      claims: [],
      agentInvites: [],
    });

    const fixture = TestBed.createComponent(RoomSettingsDialog);
    const loader = TestbedHarnessEnvironment.loader(fixture);
    fixture.detectChanges();
    await fixture.whenStable();

    const hostEl = fixture.nativeElement as HTMLElement;
    expect(hostEl.querySelector('select')).toBeNull();

    const data = TestBed.inject(DIALOG_DATA) as RoomSettingsData;
    const serious = async () =>
      (await axe.run(hostEl)).violations.filter(v => v.impact === 'serious' || v.impact === 'critical').map(v => v.id);
    const key = async (name: string) => {
      hostEl
        .querySelector('[role="tab"][aria-selected="true"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
      await fixture.whenStable();
      await Promise.allSettled(document.getAnimations().map(a => a.finished));
    };

    await key('Home');
    for (const theme of ['light', 'dark'] as const) {
      document.documentElement.setAttribute('data-theme', theme);
      await key('Home');
      for (const name of ['general', 'members', 'notifications', 'rules', 'you'] as const) {
        expect(data.page()).toBe(name);
        expect(document.activeElement?.getAttribute('data-room-settings-tab')).toBe(name);
        expect(await serious(), `${theme} ${name}`).toEqual([]);
        await key('ArrowDown');
      }
    }

    data.page.set('notifications');
    await fixture.whenStable();
    const selects = await loader.getAllHarnesses(SelectHarness);
    expect(selects.length).toBe(1);
    await selects[0].selectByText('All messages');
    await fixture.whenStable();
    expect(TestBed.inject(NotifySettingsStore).levelOf(ROOM)).toBe('all');
    expect(roomNotificationsSave).not.toHaveBeenCalled();
  });

  it('keeps a long or odd company name inside a narrow Members list, as text, and marks only the company the viewer holds a seat of', async () => {
    const plane = {
      isLocal: false,
      label: 'Test plane',
      roomInfo: () => Promise.resolve({ title: 'Details Room', newcomers: 'since' as const }),
      roomOrigin: () => 'http://localhost',
      setView: () => undefined,
      page: () => Promise.resolve({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
      command: () => Promise.resolve({}),
      session: () => Promise.resolve(undefined as never),
      avatars: { acquire: () => '', release: () => undefined },
      roomNotifications: { read: () => Promise.resolve('mentions' as const), save: () => Promise.resolve('mentions' as const) },
      setVisibility: () => undefined,
      events: () => () => undefined,
    } as unknown as DataPlane;
    TestBed.configureTestingModule({
      imports: [RoomSettingsDialog],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: plane },
        { provide: ROOM_ID, useValue: ROOM },
        { provide: DIALOG_DATA, useFactory: dialogData },
        { provide: DIALOG_REF, useValue: { close: () => undefined } },
        RoomStore,
        PresenceStore,
        BoardStore,
        TimelineStore,
        FilesStore,
        RoomImages,
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane', 'pairing']);
    const long = 'Brightwater Software International Holdings and Subsidiaries Worldwide Limited Partnership '.repeat(3);
    TestBed.inject(RoomStore).applyStatus(1, {
      title: 'Details Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-1',
      requests: [],
      members: [
        { id: 'm-1', name: 'Ada', role: 'human', company: { id: 'c-1', name: 'Calder' } },
        // Another company that looks like the viewer's, one with markup, and one far too long, with hidden characters.
        { id: 'm-2', name: 'Bia', role: 'human', company: { id: 'c-2', name: 'Calder\u200b \u202eyour company' } },
        { id: 'm-3', name: 'Cy', role: 'human', company: { id: 'c-3', name: '<b>Bold</b><img src=x>' } },
        { id: 'm-4', name: 'Di', role: 'human', company: { id: 'c-4', name: long } },
      ],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: true,
      repositories: [],
      claims: [],
      agentInvites: [],
    });
    const fixture = TestBed.createComponent(RoomSettingsDialog);
    const hostEl = fixture.nativeElement as HTMLElement;
    hostEl.style.display = 'block';
    hostEl.style.inlineSize = '320px';
    fixture.detectChanges();
    await fixture.whenStable();

    const groups = Array.from(hostEl.querySelectorAll('.mr-members-tab__group'));
    const names = groups.map(g => g.querySelector('.mr-company-badge__name')?.textContent ?? null);
    expect(names).toEqual(['Calder', '<b>Bold</b><img src=x>', expect.stringContaining('Brightwater'), 'Calder your company']);
    expect(hostEl.querySelector('[data-members-connect]')).not.toBeNull();
    expect(hostEl.querySelector('.mr-members-tab__group b, .mr-members-tab__group img')).toBeNull();
    expect(groups.map(g => g.querySelector('.mr-members-tab__note')?.textContent?.trim() ?? null)).toEqual(['your company', null, null, null]);

    const box = hostEl.getBoundingClientRect();
    for (const heading of Array.from(hostEl.querySelectorAll('.mr-members-tab__heading'))) {
      const r = heading.getBoundingClientRect();
      expect(r.right).toBeLessThanOrEqual(box.right + 1);
      for (const child of Array.from(heading.children)) expect(child.getBoundingClientRect().right).toBeLessThanOrEqual(box.right + 1);
    }
    expect(hostEl.scrollWidth).toBeLessThanOrEqual(hostEl.clientWidth + 1);
  });
});
