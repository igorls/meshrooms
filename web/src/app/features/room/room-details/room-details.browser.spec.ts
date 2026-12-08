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
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { STORAGE_PREFIXES } from '../../../state/prefs/storage-names';
import { BoardStore } from '../../../state/room/board-store';
import { FilesStore } from '../../../state/room/files-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { SelectHarness } from '../../../ui/select/select.harness';
import { RoomDetails } from './room-details';

const ROOM = '33333333-3333-4333-8333-333333333334';

describe('RoomDetails (browser mode)', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
    // The hosted page keeps a room's notification level in this browser.
    document.defaultView!.localStorage.removeItem(`${STORAGE_PREFIXES.pref}notify-levels`);
  });

  it('walks Aria Tabs by keyboard, hides inert panels, preserves You state via preserveContent, selects notification level via mr-select, and passes light+dark axe', async () => {
    const roomNotificationsSave = vi.fn(() => Promise.resolve('all' as const));
    const plane: DataPlane = {
      isLocal: false,
      label: 'Test plane',
      start: () => Promise.resolve({ deviceId: 'd-1', recent: [], name: 'Ada' }),
      health: () => Promise.resolve({}),
      roomInfo: () => Promise.resolve({ title: 'Details Room', historyForNewcomers: true }),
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
      imports: [RoomDetails],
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
        RoomStore,
        PresenceStore,
        BoardStore,
        TimelineStore,
        FilesStore,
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

    const sidePanel = TestBed.inject(SidePanelStore);
    sidePanel.openDetails('members');

    const fixture = TestBed.createComponent(RoomDetails);
    const loader = TestbedHarnessEnvironment.loader(fixture);
    fixture.detectChanges();
    await fixture.whenStable();

    const hostEl = fixture.nativeElement as HTMLElement;
    expect(hostEl.querySelector('select')).toBeNull();

    // Light axe on Members
    const lightAxe = await axe.run(hostEl);
    expect(lightAxe.violations.filter(v => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

    // Keyboard walk Members -> Shared -> Rules -> You via ArrowRight
    const tabs = Array.from(hostEl.querySelectorAll('button[role="tab"]')) as HTMLButtonElement[];
    tabs[0].focus();
    tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(sidePanel.panel().tab).toBe('shared');

    tabs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(sidePanel.panel().tab).toBe('rules');

    // Inactive Members panel has [inert] and computed display: none
    const panels = Array.from(hostEl.querySelectorAll('.mr-room-details__panel')) as HTMLElement[];
    expect(panels[0].hasAttribute('inert')).toBe(true);
    expect(getComputedStyle(panels[0]).display).toBe('none');

    tabs[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(sidePanel.panel().tab).toBe('you');

    // Expand Add device disclosure and enter code, switch away, switch back -> preserveContent preserves DOM
    const codeSummary = hostEl.querySelector('.mr-you-tab__disclosure summary') as HTMLElement;
    codeSummary.click();
    fixture.detectChanges();
    const codeInput = hostEl.querySelector('#mr-device-code-input') as HTMLInputElement;
    codeInput.value = '0123456789abcdef';
    codeInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    // Change desktop notifications via custom Aria mr-select
    const selects = await loader.getAllHarnesses(SelectHarness);
    expect(selects.length).toBeGreaterThanOrEqual(1);
    await selects[0].selectByText('All messages');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(TestBed.inject(NotifySettingsStore).levelOf(ROOM)).toBe('all');
    expect(roomNotificationsSave).not.toHaveBeenCalled();

    // Switch to Members and back to You
    tabs[0].click();
    fixture.detectChanges();
    await fixture.whenStable();
    tabs[3].click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect((hostEl.querySelector('#mr-device-code-input') as HTMLInputElement).value).toBe(
      '0123456789abcdef'
    );

    // Dark mode axe on You tab
    document.documentElement.setAttribute('data-theme', 'dark');
    // Settled, not all: a dropdown still closing is taken off the page, which cancels what was running on it.
    await Promise.allSettled(document.getAnimations().map(a => a.finished));
    fixture.detectChanges();
    await fixture.whenStable();
    const darkAxe = await axe.run(hostEl);
    expect(darkAxe.violations.filter(v => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
  });
  it('keeps a long or odd company name inside a narrow Members list, as text, and marks only the company the viewer holds a seat of', async () => {
    const plane = {
      isLocal: false,
      label: 'Test plane',
      roomInfo: () => Promise.resolve({ title: 'Details Room', historyForNewcomers: true }),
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
      imports: [RoomDetails],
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
        RoomStore,
        PresenceStore,
        BoardStore,
        TimelineStore,
        FilesStore,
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
    TestBed.inject(SidePanelStore).openDetails('members');

    const fixture = TestBed.createComponent(RoomDetails);
    const hostEl = fixture.nativeElement as HTMLElement;
    hostEl.style.display = 'block';
    hostEl.style.inlineSize = '320px';
    fixture.detectChanges();
    await fixture.whenStable();

    const groups = Array.from(hostEl.querySelectorAll('.mr-members-tab__group'));
    const names = groups.map(g => g.querySelector('.mr-company-badge__name')?.textContent ?? null);
    expect(names).toEqual(['Calder', '<b>Bold</b><img src=x>', expect.stringContaining('Brightwater'), 'Calder your company']);
    expect(hostEl.querySelector('.mr-members-tab__connect')).not.toBeNull();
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
