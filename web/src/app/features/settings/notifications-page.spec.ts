import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation } from '@angular-translation-service/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultNotifySettings, type NotifySettings } from '@domain/browser/notify-catalog';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { Visibility } from '../../platform/visibility';
import { NotifySettingsStore } from '../../state/notify/notify-settings-store';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { OperatorRequestsStore } from '../../state/rooms/operator-requests-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { NotificationsPage } from './notifications-page';

const ROOM = '11111111-1111-4111-8111-111111111111';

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

/** What these tests leave in this browser's storage. */
const forget = (prefs: PrefsStore) => {
  for (const key of ['notify-settings', 'notify-levels', 'notify-prompt-dismissed']) prefs.writeLocalPref(key, null);
};

describe('Settings, Notifications', () => {
  let permission: NotificationPermission;
  let origNotification: unknown;
  let shown: { title: string; options?: NotificationOptions }[];

  beforeEach(() => {
    permission = 'default';
    shown = [];
    const FakeNotification = function (this: { close(): void }, title: string, options?: NotificationOptions) {
      shown.push({ title, ...(options ? { options } : {}) });
      this.close = () => undefined;
    } as unknown as typeof Notification;
    Object.defineProperty(FakeNotification, 'permission', { get: () => permission });
    (FakeNotification as unknown as { requestPermission: () => Promise<NotificationPermission> }).requestPermission = () => {
      permission = 'granted';
      return Promise.resolve(permission);
    };
    origNotification = (window as unknown as { Notification?: unknown }).Notification;
    (window as unknown as { Notification?: unknown }).Notification = FakeNotification;
  });

  afterEach(() => {
    (window as unknown as { Notification?: unknown }).Notification = origNotification;
    forget(TestBed.inject(PrefsStore));
    vi.restoreAllMocks();
  });

  async function render(plane: DataPlane) {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en', 'pt-BR'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog, detectLanguage: false }),
        { provide: DATA_PLANE, useValue: plane },
        { provide: Visibility, useValue: { visible: signal(true).asReadonly() } },
        { provide: OperatorRequestsStore, useValue: { pending: signal([]).asReadonly(), pendingCount: signal(0).asReadonly(), takeBadge: () => undefined } },
        DataBridge,
        RoomsStore,
      ],
    });
    const prefs = TestBed.inject(PrefsStore);
    forget(prefs);
    TestBed.inject(RoomsStore).applyRecent([{ id: ROOM, title: 'Core Team' }]);
    const fixture = TestBed.createComponent(NotificationsPage);
    const el = fixture.nativeElement as HTMLElement;
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('[data-notify-master]')).not.toBeNull();
    });
    const settle = async () => {
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const box = (selector: string) => el.querySelector<HTMLInputElement>(`${selector} input[type="checkbox"]`)!;
    return { fixture, el, settle, box, prefs, store: TestBed.inject(NotifySettingsStore) };
  }

  it('in the browser asks for permission only on a press, then offers a test; every kind this browser can tell has a switch, on by default', async () => {
    const { el, settle, box, store, prefs } = await render(makeFakePlane());
    expect(el.querySelector('mr-settings-header h3')?.textContent).toBe('Notifications');
    expect(el.textContent).toContain('For this browser.');
    expect(el.querySelector('[data-notify-reach]')?.getAttribute('data-notify-reach')).toBe('ask');
    expect(el.querySelector('[data-notify-test]')).toBeNull();
    const kinds = [...el.querySelectorAll('[data-notify-kind]')].map(row => row.getAttribute('data-notify-kind'));
    expect(kinds).toEqual(['agent-request', 'join-request', 'mention', 'reply', 'needs-person', 'decision', 'task', 'agent-unreachable', 'admitted', 'room-closed']);
    expect(kinds.every(kind => box(`[data-notify-kind="${kind!}"]`).checked)).toBe(true);
    el.querySelector<HTMLButtonElement>('[data-notify-turn-on]')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('[data-notify-reach]')?.getAttribute('data-notify-reach')).toBe('on');
    });
    el.querySelector<HTMLButtonElement>('[data-notify-test]')!.click();
    await vi.waitFor(() => {
      expect(shown).toEqual([{ title: 'Notifications are on', options: expect.objectContaining({ body: 'This is how Meshrooms tells you when something needs you.', tag: 'test' }) }]);
    });
    // A switch turned off is kept in this browser.
    box('[data-notify-kind="reply"]').click();
    await settle();
    expect(store.settings().kinds).toEqual({ reply: false });
    expect(prefs.readLocalPref('notify-settings')).toMatchObject({ kinds: { reply: false } });
    // Everything off: the kinds can't be changed while it is.
    box('[data-notify-master]').click();
    await settle();
    expect(store.settings().enabled).toBe(false);
    expect(el.querySelector('[data-notify-reach]')?.textContent).toContain('This browser allows notifications.');
    expect(box('[data-notify-kind="mention"]').disabled).toBe(true);
  });

  it('says so when the browser blocked notifications, and pauses and resumes', async () => {
    permission = 'denied';
    const { el, settle, store } = await render(makeFakePlane());
    expect(el.querySelector('[data-notify-reach]')?.getAttribute('data-notify-reach')).toBe('blocked');
    expect(el.textContent).toContain('Notifications are blocked for this site.');
    el.querySelector<HTMLButtonElement>('[data-notify-pause="hour"]')!.click();
    await settle();
    expect(store.settings().pausedUntil).toBeGreaterThan(Date.now() + 59 * 60_000);
    expect(el.querySelector('[data-notify-paused]')?.textContent).toContain('Paused until');
    el.querySelector<HTMLButtonElement>('[data-notify-resume]')!.click();
    await settle();
    expect(store.settings().pausedUntil).toBe(0);
  });

  it('on the desktop app\'s page reads and saves through the app, shows the kinds that guard the computer as always on, and puts a failed save back', async () => {
    let stored: NotifySettings = { ...defaultNotifySettings(), kinds: { 'member-joined': true } };
    const saveSettings = vi.fn((input: { settings?: NotifySettings; locale?: string }) => {
      if (input.settings) stored = input.settings;
      return Promise.resolve({ settings: stored, locale: 'en', rooms: { [ROOM]: 'all' as const } });
    });
    const test = vi.fn().mockResolvedValue(undefined);
    const plane = makeFakePlane({
      isLocal: true,
      roomNotifications: {
        read: vi.fn().mockResolvedValue('all'),
        save: vi.fn((_roomId: string, level) => Promise.resolve(level)),
        settings: vi.fn(() => Promise.resolve({ settings: stored, locale: 'en', rooms: { [ROOM]: 'all' as const }, available: true })),
        saveSettings,
        test,
        viewing: vi.fn().mockResolvedValue(undefined),
      },
    });
    const { el, settle, box, store } = await render(plane);
    await settle();
    expect(el.textContent).toContain('For the Meshrooms app on this computer.');
    expect(el.querySelector('[data-notify-reach]')?.textContent).toContain('The app can send notifications.');
    expect(el.querySelector('[data-notify-reach]')?.getAttribute('data-notify-reach')).toBe('on');
    expect(box('[data-notify-kind="approval"]').checked).toBe(true);
    expect(box('[data-notify-kind="approval"]').disabled).toBe(true);
    expect(box('[data-notify-kind="agent-security"]').disabled).toBe(true);
    expect(box('[data-notify-kind="member-joined"]').checked).toBe(true);
    expect(box('[data-notify-kind="decision-closed"]').checked).toBe(false);
    expect(store.levelOf(ROOM)).toBe('all');
    box('[data-notify-previews]').click();
    await settle();
    expect(saveSettings).toHaveBeenLastCalledWith({ settings: expect.objectContaining({ previews: false }) });
    expect(store.settings().previews).toBe(false);
    // The app can't be reached: the switch goes back, and the page says nothing was changed.
    saveSettings.mockRejectedValueOnce(new Error('offline'));
    box('[data-notify-badge]').click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('[data-notify-save-error]')).not.toBeNull();
    });
    expect(store.settings().badge).toBe(true);
    expect(box('[data-notify-badge]').checked).toBe(true);
    el.querySelector<HTMLButtonElement>('[data-notify-test]')!.click();
    await vi.waitFor(() => {
      expect(test).toHaveBeenCalledTimes(1);
    });
  });
});
