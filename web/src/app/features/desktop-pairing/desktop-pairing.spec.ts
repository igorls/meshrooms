import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { PAIRED_FLAG, SYNC_KEY } from '@domain/browser/desktop-join';
import { encodeSecret, pairingSas } from '@domain/browser/pairing';
import { domainError, linkedInClosedRoomError } from '@domain/browser/errors';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import type { RoomTrustView } from '../../data-plane/protocol.model';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomStore } from '../../state/room/room-store';
import {
  DesktopPairing,
  DesktopPairingCopy,
  DesktopPairingRun,
  HistoryPairing,
} from './desktop-pairing';

describe('desktop-pairing & history-pairing', () => {
  const APP_KEY = btoa('a'.repeat(65));
  const OTHER_APP_KEY = btoa('b'.repeat(65));

  function createPlane(linkSpy: (roomId: string, action?: string, payload?: Record<string, unknown>) => Promise<Record<string, unknown>> = vi.fn(async (_roomId, _action, payload) => {
    if (payload?.['preview']) return { preview: { label: 'Meshrooms app', publicKey: APP_KEY, deviceId: 'd'.repeat(64) } };
    return { memberId: 'm-desk' };
  })): DataPlane {
    return {
      isLocal: false,
      label: 'browser',
      command: linkSpy,
      events: () => () => {},
    } as unknown as DataPlane;
  }

  /**
   * Passes `ms` on the fake clock a second at a time and runs change detection after each tick, as the app's scheduler
   * would: the waits between tries end in an effect on the one-second clock, which nothing else runs here.
   */
  async function passTime(ms: number): Promise<void> {
    for (let passed = 0; passed < ms; passed += 1_000) {
      await vi.advanceTimersByTimeAsync(Math.min(1_000, ms - passed));
      TestBed.tick();
    }
  }

  beforeEach(() => {
    document.defaultView?.localStorage.removeItem(PAIRED_FLAG);
    document.defaultView?.localStorage.removeItem(SYNC_KEY);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.defaultView?.localStorage.removeItem(PAIRED_FLAG);
    document.defaultView?.localStorage.removeItem(SYNC_KEY);
  });

  it('DesktopPairingRun previews key-bound words, pins the previewed key on the first link, keeps the sync key once linked, and counts rooms the app is in already', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    // The first room links; the second is one the app is in already, so nothing waits there to link.
    const plane = createPlane(
      vi.fn(async (roomId: string, _action?: string, payload?: Record<string, unknown>) => {
        if (payload?.['preview']) {
          if (roomId === 'room-1') return { preview: { label: 'Meshrooms app', publicKey: APP_KEY, deviceId: 'd'.repeat(64) } };
          throw Object.assign(new Error('not found'), { code: 'pairing-not-found' });
        }
        if (roomId === 'room-1') return { admitted: true, linked: { id: 'd'.repeat(64), publicKey: APP_KEY } };
        throw Object.assign(new Error('not found'), { code: 'pairing-not-found' });
      })
    );
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        DesktopPairingCopy,
        DesktopPairingRun,
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing']);
    const runSvc = TestBed.inject(DesktopPairingRun), prefs = TestBed.inject(PrefsStore);
    const device = 'a'.repeat(64);
    await runSvc.start({ rooms: [{ id: 'room-1', title: 'Alpha' }, { id: 'room-2', title: 'Beta' }], name: 'Alice', device });
    const held = (runSvc as unknown as { pairing: { secret: Uint8Array; sync: Uint8Array } }).pairing;
    // The sync key travels in the pairing link only (never to the room service), and this browser keeps the same one.
    const expected = encodeSecret(held.sync);
    expect(new URL(runSvc.run()!.href).searchParams.get('sync')).toBe(expected);
    expect(new URL(runSvc.run()!.href).searchParams.get('v')).toBe('3');
    // No words before previewing the app's request, and confirm() is a no-op until words are previewed.
    expect(runSvc.run()?.seen).toBeUndefined();
    await runSvc.confirm();
    expect(runSvc.run()?.outcome).toBeUndefined();

    const expectedWords = await pairingSas(held.secret, APP_KEY);
    const swappedWords = await pairingSas(held.secret, OTHER_APP_KEY);
    expect(expectedWords).not.toBe(swappedWords);

    await runSvc.showWords();
    expect(runSvc.run()?.seen?.publicKey).toBe(APP_KEY);
    expect(runSvc.run()?.seen?.words).toBe(expectedWords);

    const confirmPromise = runSvc.confirm();
    await Promise.resolve();
    await passTime(7_000);
    await confirmPromise;

    expect(runSvc.run()?.outcome).toBe('paired');
    expect(runSvc.run()?.rooms.map(r => r.state)).toEqual(['joined', 'missing']);
    expect(JSON.parse(document.defaultView!.localStorage.getItem(SYNC_KEY)!)).toEqual({ device, key: expected, app: APP_KEY });
    expect(prefs.desktopSync()).toEqual({ device, key: expected, app: APP_KEY });
    expect(held.secret.every(b => b === 0)).toBe(true);
    expect(held.sync.every(b => b === 0)).toBe(true);
  });

  it('DesktopPairingRun pins the previewed app key from room 1 (no TOFU), links every room only for it, and a new pairing replaces the sync key and the pin', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const sent: Array<{ roomId: string; payload: Record<string, unknown> }> = [];
    let appKey = APP_KEY;
    const plane = createPlane(
      vi.fn(async (roomId: string, _action?: string, payload?: Record<string, unknown>) => {
        if (payload?.['preview']) return { preview: { label: 'Meshrooms app', publicKey: appKey, deviceId: 'd'.repeat(64) } };
        sent.push({ roomId, payload: payload ?? {} });
        // The room engine refuses a link whose checked key is not the one expected (phone-pairing.ts verifiedPhoneLink).
        if (roomId === 'room-2') throw Object.assign(new Error('The device this code linked could not be verified.'), { code: 'device-code-unverified' });
        return { admitted: true, linked: { id: 'd'.repeat(64), publicKey: appKey } };
      })
    );
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        DesktopPairingCopy,
        DesktopPairingRun,
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing']);
    const runSvc = TestBed.inject(DesktopPairingRun), prefs = TestBed.inject(PrefsStore);
    const device = 'a'.repeat(64);
    const pair = async () => {
      sent.length = 0;
      await runSvc.start({ rooms: [{ id: 'room-1', title: 'Alpha' }, { id: 'room-2', title: 'Beta' }, { id: 'room-3', title: 'Gamma' }], name: 'Alice', device });
      const key = encodeSecret((runSvc as unknown as { pairing: { sync: Uint8Array } }).pairing.sync);
      await runSvc.showWords();
      const confirming = runSvc.confirm();
      await Promise.resolve();
      await passTime(1_000);
      await confirming;
      return key;
    };
    const first = await pair();
    // Every room—including the very first—carries expectKey for the exact key whose words were compared (no TOFU).
    expect(sent.map(s => [s.roomId, s.payload['expectKey']])).toEqual([['room-1', APP_KEY], ['room-2', APP_KEY], ['room-3', APP_KEY]]);
    expect(runSvc.run()?.rooms.map(r => r.state)).toEqual(['joined', 'failed', 'joined']);
    expect(JSON.parse(document.defaultView!.localStorage.getItem(SYNC_KEY)!)).toEqual({ device, key: first, app: APP_KEY });
    expect(prefs.desktopSync()).toEqual({ device, key: first, app: APP_KEY });
    // Paired again: a new sync key, and the key of whichever app this pairing previewed and linked; the old ones are gone.
    appKey = OTHER_APP_KEY;
    const second = await pair();
    expect(second).not.toBe(first);
    expect(sent[0]!.payload['expectKey']).toBe(OTHER_APP_KEY);
    expect(JSON.parse(document.defaultView!.localStorage.getItem(SYNC_KEY)!)).toEqual({ device, key: second, app: OTHER_APP_KEY });
  });

  it('DesktopPairingRun revokes and expires the pairing if preview reports two devices (409)', async () => {
    const calls: Array<{ roomId: string; payload: Record<string, unknown> }> = [];
    const plane = createPlane(
      vi.fn(async (roomId: string, _action?: string, payload?: Record<string, unknown>) => {
        calls.push({ roomId, payload: payload ?? {} });
        if (payload?.['preview']) throw Object.assign(new Error('More than one device'), { status: 409 });
        return { revoked: 1 };
      })
    );
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        DesktopPairingCopy,
        DesktopPairingRun,
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing']);
    const runSvc = TestBed.inject(DesktopPairingRun);
    await runSvc.start({ rooms: [{ id: 'room-1', title: 'Alpha' }], name: 'Alice', device: 'a'.repeat(64) });
    await runSvc.showWords();
    expect(runSvc.run()?.outcome).toBe('expired');
    expect(runSvc.run()?.problem).toContain('More than one device');
    expect(calls.some(c => c.payload['revoke'] === true)).toBe(true);
  });

  it('DesktopPairingRun backs off where the room service limits this device, and says so', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    for (const code of ['too-many-link-failures', 'rate-limited']) {
      TestBed.resetTestingModule();
      const link = vi.fn(async (_roomId: string, _action?: string, payload?: Record<string, unknown>) => {
        if (payload?.['preview']) return { preview: { label: 'Meshrooms app', publicKey: APP_KEY, deviceId: 'd'.repeat(64) } };
        return Promise.reject(Object.assign(new Error('limited'), { status: 429, code }));
      });
      TestBed.configureTestingModule({
        providers: [
          { provide: DATA_PLANE, useValue: createPlane(link) },
          DesktopPairingCopy,
          DesktopPairingRun,
          provideTranslation({ defaultLang: 'en', supportedLangs: ['en'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
        ],
      });
      await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing']);
      const runSvc = TestBed.inject(DesktopPairingRun);
      await runSvc.start({ rooms: [{ id: 'room-1', title: 'Alpha' }], name: 'Alice', device: 'a'.repeat(64) });
      await runSvc.showWords();
      link.mockClear();
      const confirming = runSvc.confirm();
      await Promise.resolve();
      await passTime(7_000);
      await confirming;
      // Not tried again, and the screen's own words for it.
      expect(link).toHaveBeenCalledTimes(1);
      expect(runSvc.run()?.rooms.map(r => r.state)).toEqual(['failed']);
      expect(runSvc.run()?.problem).toBe('Too many tries in a room. Wait a few minutes, then confirm again.');
    }
  });

  it('DesktopPairingRun keeps no sync key when no room linked', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const plane = createPlane(vi.fn(async (_roomId: string, _action?: string, payload?: Record<string, unknown>) => {
      if (payload?.['preview']) return { preview: { label: 'Meshrooms app', publicKey: APP_KEY, deviceId: 'd'.repeat(64) } };
      return Promise.reject(Object.assign(new Error('not found'), { code: 'pairing-not-found' }));
    }));
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        DesktopPairingCopy,
        DesktopPairingRun,
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing']);
    const runSvc = TestBed.inject(DesktopPairingRun);
    await runSvc.start({ rooms: [{ id: 'room-1', title: 'Alpha' }], name: 'Alice', device: 'a'.repeat(64) });
    await runSvc.showWords();
    const confirmPromise = runSvc.confirm();
    await Promise.resolve();
    await passTime(7_000);
    await confirmPromise;
    expect(runSvc.run()?.outcome).toBeUndefined();
    expect(document.defaultView?.localStorage.getItem(SYNC_KEY)).toBeNull();
    expect(document.defaultView?.localStorage.getItem(PAIRED_FLAG)).toBeNull();
  });

  it('DesktopPairingRun retries missing rooms across 3 tries 3s apart, stores PAIRED_FLAG, and zeroes secret', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    let calls = 0;
    const plane = createPlane(
      vi.fn(async (_roomId: string, _action?: string, payload?: Record<string, unknown>) => {
        if (payload?.['preview']) return { preview: { label: 'Meshrooms app', publicKey: APP_KEY, deviceId: 'd'.repeat(64) } };
        calls++;
        if (calls < 2) {
          throw Object.assign(new Error('not found'), { code: 'pairing-not-found' });
        }
        return { memberId: 'm-desk' };
      })
    );

    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        DesktopPairingCopy,
        DesktopPairingRun,
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing']);

    const runSvc = TestBed.inject(DesktopPairingRun);
    const prefs = TestBed.inject(PrefsStore);

    await runSvc.start({
      rooms: [{ id: 'room-1', title: 'Alpha' }],
      name: 'Alice',
      device: 'dev-1',
    });

    const held = (runSvc as unknown as { pairing?: { secret: Uint8Array; stopped: boolean } }).pairing;
    expect(held).toBeTruthy();
    expect(runSvc.run()?.href).toContain('pair');

    await runSvc.showWords();
    const confirmPromise = runSvc.confirm();
    await Promise.resolve();
    await passTime(3_500);
    await confirmPromise;

    expect(calls).toBe(2);
    expect(runSvc.run()?.outcome).toBe('paired');
    expect(document.defaultView?.localStorage.getItem(PAIRED_FLAG)).toBe('1');
    // No link came back with a key the room engine checked: no app key to pin, so no sync key is kept for one-press adds.
    expect(document.defaultView?.localStorage.getItem(SYNC_KEY)).toBeNull();
    expect(prefs.paired()).toBe(true);
    expect(held!.stopped).toBe(true);
    expect(held!.secret.every(b => b === 0)).toBe(true);
  });

  it('DesktopPairing renders a.browser-pairing-open first, then key-bound phrase and [data-desktop-pairing-confirm] after preview', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const plane = createPlane();
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing']);

    const fixture = TestBed.createComponent(DesktopPairing);
    fixture.componentRef.setInput('rooms', [{ id: 'room-1', title: 'Alpha' }]);
    fixture.componentRef.setInput('name', 'Alice');
    fixture.componentRef.setInput('device', 'dev-1');
    await fixture.whenStable();

    const startBtn = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    startBtn.click();
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(fixture.nativeElement.querySelector('[data-desktop-pairing-preview]')).toBeTruthy();
    });
    expect(fixture.nativeElement.querySelector('a.browser-pairing-open')).toBeTruthy();
    const build = fixture.nativeElement.querySelector('a[href="https://meshrooms.ai/#desktop"]') as HTMLAnchorElement;
    expect(build.textContent).toContain('Build for Windows from source');
    expect(fixture.nativeElement.querySelector('code.browser-pairing-phrase')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-desktop-pairing-confirm]')).toBeNull();

    (fixture.nativeElement.querySelector('[data-desktop-pairing-preview]') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(fixture.nativeElement.querySelector('[data-desktop-pairing-confirm]')).toBeTruthy();
    });
    expect(fixture.nativeElement.querySelector('code.browser-pairing-phrase')).toBeTruthy();
  });

  it('DesktopPairing says joined only where the roster lists the app, and what it waits for elsewhere', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: createPlane() },
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing', 'pane']);
    // The room open here links the app and checks its key; the other is not open here, so nothing vouches for it.
    const linker = vi.fn(async (roomId: string, _secret: string, options?: { preview?: true }) => {
      if (options?.preview) return { preview: { label: 'Meshrooms app', publicKey: APP_KEY, deviceId: 'd-app' } };
      if (roomId === 'room-1') return { admitted: true, linked: { id: 'd-app', publicKey: APP_KEY } };
      throw linkedInClosedRoomError('linked, not confirmed');
    });
    const trust = signal<RoomTrustView>({ unconfirmed: [], waiting: false, host: 'd-host', certified: ['d-app'] });
    const devices = signal<readonly { id: string }[]>([{ id: 'd-host' }, { id: 'd-app' }]);

    const fixture = TestBed.createComponent(DesktopPairing);
    fixture.componentRef.setInput('rooms', [{ id: 'room-1', title: 'Alpha' }, { id: 'room-2', title: 'Beta' }]);
    fixture.componentRef.setInput('name', 'Alice');
    fixture.componentRef.setInput('device', 'dev-1');
    fixture.componentRef.setInput('linker', linker);
    fixture.componentRef.setInput('openRoom', { id: 'room-1', trust, devices });
    await fixture.whenStable();
    (fixture.nativeElement.querySelector('button') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(fixture.nativeElement.querySelector('[data-desktop-pairing-preview]')).toBeTruthy();
    });
    (fixture.nativeElement.querySelector('[data-desktop-pairing-preview]') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(fixture.nativeElement.querySelector('[data-desktop-pairing-confirm]')).toBeTruthy();
    });
    (fixture.nativeElement.querySelector('[data-desktop-pairing-confirm]') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(fixture.nativeElement.textContent).toContain('Paired. Open Meshrooms on this computer.');
    });
    const states = () => [...fixture.nativeElement.querySelectorAll('.mr-desktop-pairing__state')].map(el => (el as HTMLElement).textContent?.trim());
    const waiting = () => (fixture.nativeElement.querySelector('[data-pairing-waiting]') as HTMLElement | null)?.textContent?.trim();

    // Certified here, so the host's device lists it on its own; the other room needs the host's confirmation.
    expect(states()).toEqual(['Linked, waiting for the host’s device', 'Linked, ask the host to confirm it']);
    expect(fixture.nativeElement.textContent).toContain('The app is linked to your rooms.');
    expect(waiting()).toBe('Linked, not listed yet. Ask the room’s host to choose “Confirm their device” for you in the members list.');

    // The host's device signs a roster that lists it: that row says joined, with no reload; the other still waits.
    trust.set({ unconfirmed: [], waiting: false, host: 'd-host' });
    await fixture.whenStable();
    expect(states()).toEqual(['Joined', 'Linked, ask the host to confirm it']);
    expect(waiting()).toContain('“Confirm their device”');
  });

  it('DesktopPairing takes no room-closed code from the room service as linked: only this device says that', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: createPlane() },
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing', 'pane']);
    // The service answers the link with the code itself, for a device nothing here checked.
    const linker = vi.fn(async (_roomId: string, _secret: string, options?: { preview?: true }) => {
      if (options?.preview) return { preview: { label: 'Meshrooms app', publicKey: APP_KEY, deviceId: 'd-app' } };
      throw Object.assign(new Error('linked'), { status: 409, code: 'device-linked-room-closed' });
    });
    const fixture = TestBed.createComponent(DesktopPairing);
    fixture.componentRef.setInput('rooms', [{ id: 'room-2', title: 'Beta' }]);
    fixture.componentRef.setInput('name', 'Alice');
    fixture.componentRef.setInput('device', 'dev-1');
    fixture.componentRef.setInput('linker', linker);
    await fixture.whenStable();
    (fixture.nativeElement.querySelector('button') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(fixture.nativeElement.querySelector('[data-desktop-pairing-preview]')).toBeTruthy();
    });
    (fixture.nativeElement.querySelector('[data-desktop-pairing-preview]') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(fixture.nativeElement.querySelector('[data-desktop-pairing-confirm]')).toBeTruthy();
    });
    (fixture.nativeElement.querySelector('[data-desktop-pairing-confirm]') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(linker).toHaveBeenCalledTimes(2);
    });
    const states = () => [...fixture.nativeElement.querySelectorAll('.mr-desktop-pairing__state')].map(el => (el as HTMLElement).textContent?.trim());
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(states()).toHaveLength(1);
      expect(fixture.nativeElement.querySelector('[data-desktop-pairing-confirm]')).toBeTruthy();
    });
    // Not linked, to be confirmed by hand: the row failed (here with the words for the code it carried; the room service
    // cannot send that code to this device, errors.ts serviceErrorCode), and the pairing did not finish.
    expect(states()).not.toContain('Linked, ask the host to confirm it');
    expect(fixture.nativeElement.textContent).not.toContain('Paired. Open Meshrooms on this computer.');
    expect(fixture.nativeElement.textContent).not.toContain('The app is linked to your rooms.');
  });

  it('HistoryPairing approves only once the roster lists the device, and says what it waits for until then', async () => {
    const spy = vi.fn(async () => ({ admitted: true, linked: { id: 'd-new', publicKey: 'k' } }));
    const plane = createPlane(spy);
    // The room this is shown in: its trust, as this device's room engine reports it.
    const trust = signal<RoomTrustView>({ unconfirmed: [], waiting: false, host: 'd-host' });
    const devices = signal<readonly { id: string }[]>([{ id: 'd-self' }, { id: 'd-host' }]);
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        { provide: RoomStore, useValue: { trust, devices } },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing', 'pane']);

    const fixture = TestBed.createComponent(HistoryPairing);
    fixture.componentRef.setInput('roomId', 'room-1');
    fixture.componentRef.setInput('open', true);
    await fixture.whenStable();

    const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;
    input.value = 'ABCDEF1234567890';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();

    const form = fixture.nativeElement.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(new Event('submit'));
    await fixture.whenStable();
    expect(spy).toHaveBeenCalledWith('room-1', 'link', { code: 'abcdef1234567890' });
    const text = () => fixture.nativeElement.textContent as string;

    // Not listed by the service yet: linked, and it cannot tell what it waits for, so it says both.
    expect(text()).not.toContain('Your device is approved.');
    expect(text()).toContain('Linked. It can read and send once the room’s host lists it. If this does not change, ask the host to choose “Confirm their device” for you in the members list.');

    // Listed by the service, trusted here on this device's certificate: the host's device lists it on its own.
    devices.set([...devices(), { id: 'd-new' }]);
    trust.set({ ...trust(), certified: ['d-new'] });
    await fixture.whenStable();
    expect(text()).toContain('Linked. It can read and send once the host’s device lists it, which happens by itself when that device is online.');
    expect(text()).not.toContain('Your device is approved.');

    // Nothing vouches for its key here: the host confirms it by hand, named as the members list names it.
    trust.set({ unconfirmed: ['d-new'], waiting: false, host: 'd-host' });
    await fixture.whenStable();
    expect(text()).toContain('Linked, not listed yet. Ask the room’s host to choose “Confirm their device” for you in the members list.');

    // The host's roster lists it: the success text replaces the pending one, with no reload.
    trust.set({ unconfirmed: [], waiting: false, host: 'd-host' });
    await fixture.whenStable();
    expect(text()).toContain('Your device is approved.');
    expect(text()).not.toContain('Linked');
  });

  it.each([
    { lang: 'en', waiting: 'Identity confirmed. The host can now admit your device.', admitted: 'Linked. It can read and send once the room’s host lists it.', approved: 'Your device is approved.' },
    { lang: 'pt-BR', waiting: 'Identidade confirmada. O anfitrião já pode admitir seu dispositivo.', admitted: 'Vinculado. Poderá ler e enviar quando o anfitrião da sala o listar.', approved: 'Seu dispositivo foi aprovado.' },
  ])('HistoryPairing, with the host approving devices ($lang): waits for the host, then leaves the waiting text once the roster lists the device', async ({ lang, waiting, admitted, approved }) => {
    const plane = createPlane(vi.fn(async () => ({ admitted: false, linked: { id: 'd-new', publicKey: 'k', requestId: 'r1' } })));
    const trust = signal<RoomTrustView>({ unconfirmed: [], waiting: false, host: 'd-host' });
    const devices = signal<readonly { id: string }[]>([{ id: 'd-self' }, { id: 'd-host' }]);
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        { provide: RoomStore, useValue: { trust, devices } },
        provideTranslation({ defaultLang: lang, supportedLangs: ['en', 'pt-BR'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog, detectLanguage: false }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing', 'pane']);
    const fixture = TestBed.createComponent(HistoryPairing);
    fixture.componentRef.setInput('roomId', 'room-1');
    fixture.componentRef.setInput('open', true);
    await fixture.whenStable();
    const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;
    input.value = 'abcdef1234567890';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    (fixture.nativeElement.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await fixture.whenStable();
    const text = () => fixture.nativeElement.textContent as string;
    // Its request waits for the host: the room service does not list the device yet.
    expect(text()).toContain(waiting);
    // The host admitted it; the room service lists it, the host's roster does not yet (nothing vouches for it here).
    devices.set([...devices(), { id: 'd-new' }]);
    trust.set({ ...trust(), unconfirmed: ['d-new'] });
    await fixture.whenStable();
    expect(text()).not.toContain(waiting);
    expect(text()).toContain(admitted);
    // The host's roster lists it: approved, with no reload.
    trust.set({ unconfirmed: [], waiting: false, host: 'd-host' });
    await fixture.whenStable();
    expect(text()).toContain(approved);
    expect(text()).not.toContain(waiting);
    expect(text()).not.toContain(admitted);
  });

  it.each([
    { admitted: true, first: 'Linked. It can read and send once the room’s host lists it.' },
    { admitted: false, first: 'Identity confirmed. The host can now admit your device.' },
  ])('HistoryPairing on the desktop app\'s page (admitted at once: $admitted) follows the id the app checked into its roster and says approved', async ({ admitted, first }) => {
    // The app's local API answers as pageAnswer does: the id only, and only of a device the app checked the proof of.
    const spy = vi.fn(async () => ({ ok: true, admitted, linked: { id: 'd-new' } }));
    const plane = { ...createPlane(spy), isLocal: true, label: 'desktop' } as unknown as DataPlane;
    const trust = signal<RoomTrustView>({ unconfirmed: [], waiting: false, host: 'd-host' });
    const devices = signal<readonly { id: string }[]>([{ id: 'd-self' }, { id: 'd-host' }]);
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        { provide: RoomStore, useValue: { trust, devices } },
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing', 'pane']);
    const fixture = TestBed.createComponent(HistoryPairing);
    fixture.componentRef.setInput('roomId', 'room-1');
    fixture.componentRef.setInput('open', true);
    fixture.componentRef.setInput('isLocal', true);
    await fixture.whenStable();
    const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;
    input.value = 'abcdef1234567890';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    (fixture.nativeElement.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await fixture.whenStable();
    const text = () => fixture.nativeElement.textContent as string;
    expect(text()).toContain(first);
    // The host's runner listed the companion: the room (the runner's verified roster) lists it, and the form says so.
    devices.set([...devices(), { id: 'd-new' }]);
    await fixture.whenStable();
    expect(text()).toContain('Your device is approved.');
    expect(text()).not.toContain(first);
  });

  it('DesktopPairing, with the host approving devices: a row waiting for the host says joined once the roster lists the app', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: createPlane() },
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing', 'pane']);
    const linker = vi.fn(async (_roomId: string, _secret: string, options?: { preview?: true }) => {
      if (options?.preview) return { preview: { label: 'Meshrooms app', publicKey: APP_KEY, deviceId: 'd-app' } };
      return { admitted: false, linked: { id: 'd-app', publicKey: APP_KEY, requestId: 'r1' } };
    });
    const trust = signal<RoomTrustView>({ unconfirmed: [], waiting: false, host: 'd-host' });
    const devices = signal<readonly { id: string }[]>([{ id: 'd-host' }]);
    const fixture = TestBed.createComponent(DesktopPairing);
    fixture.componentRef.setInput('rooms', [{ id: 'room-1', title: 'Alpha' }]);
    fixture.componentRef.setInput('name', 'Alice');
    fixture.componentRef.setInput('device', 'dev-1');
    fixture.componentRef.setInput('linker', linker);
    fixture.componentRef.setInput('openRoom', { id: 'room-1', trust, devices });
    await fixture.whenStable();
    (fixture.nativeElement.querySelector('button') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(fixture.nativeElement.querySelector('[data-desktop-pairing-preview]')).toBeTruthy();
    });
    (fixture.nativeElement.querySelector('[data-desktop-pairing-preview]') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(fixture.nativeElement.querySelector('[data-desktop-pairing-confirm]')).toBeTruthy();
    });
    (fixture.nativeElement.querySelector('[data-desktop-pairing-confirm]') as HTMLButtonElement).click();
    const states = () => [...fixture.nativeElement.querySelectorAll('.mr-desktop-pairing__state')].map(el => (el as HTMLElement).textContent?.trim());
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(states()).toEqual(['Waiting for the host to admit it']);
    });
    // The host admitted it: listed by the service, not by the roster yet.
    devices.set([...devices(), { id: 'd-app' }]);
    trust.set({ ...trust(), unconfirmed: ['d-app'] });
    await fixture.whenStable();
    expect(states()).toEqual(['Linked, not listed yet']);
    // The host's roster lists it: joined, with no reload.
    trust.set({ unconfirmed: [], waiting: false, host: 'd-host' });
    await fixture.whenStable();
    expect(states()).toEqual(['Joined']);
  });

  it('HistoryPairing warns the person when the device a code linked could not be verified', async () => {
    const spy = vi.fn(async () => { throw domainError('device-code-unverified', 'The device this code linked could not be verified.'); });
    const plane = createPlane(spy);
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing']);

    const fixture = TestBed.createComponent(HistoryPairing);
    fixture.componentRef.setInput('roomId', 'room-1');
    fixture.componentRef.setInput('open', true);
    await fixture.whenStable();

    const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;
    input.value = 'abcdef1234567890';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    (fixture.nativeElement.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await fixture.whenStable();

    const text = fixture.nativeElement.textContent as string;
    // Not "not found": the person is told to check their devices and tell the host.
    expect(text).toContain("The device this code added could not be verified. Remove any device you don't recognize and tell the host.");
    expect(text).not.toContain('Device code not found or expired.');
    expect(text).not.toContain('Your device is approved.');
  });
});
