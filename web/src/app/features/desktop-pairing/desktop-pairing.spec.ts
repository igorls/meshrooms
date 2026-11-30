import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { PAIRED_FLAG, SYNC_KEY } from '@domain/browser/desktop-join';
import { encodeSecret } from '@domain/browser/pairing';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { PrefsStore } from '../../state/prefs/prefs-store';
import {
  DesktopPairing,
  DesktopPairingCopy,
  DesktopPairingRun,
  HistoryPairing,
} from './desktop-pairing';

describe('desktop-pairing & history-pairing', () => {
  function createPlane(linkSpy: (roomId: string) => Promise<Record<string, unknown>> = vi.fn(async () => ({ memberId: 'm-desk' }))): DataPlane {
    return {
      isLocal: false,
      label: 'browser',
      command: linkSpy,
      events: () => () => {},
    } as unknown as DataPlane;
  }

  beforeEach(() => {
    document.defaultView?.localStorage.removeItem(PAIRED_FLAG);
    document.defaultView?.localStorage.removeItem(SYNC_KEY);
  });

  afterEach(() => {
    vi.useRealTimers();
    document.defaultView?.localStorage.removeItem(PAIRED_FLAG);
    document.defaultView?.localStorage.removeItem(SYNC_KEY);
  });

  it('DesktopPairingRun keeps the sync key for this device once a room linked, and counts rooms the app is in already', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    // The first room links; the second is one the app is in already, so nothing waits there to link.
    const plane = createPlane(
      vi.fn(async (roomId: string) => {
        if (roomId === 'room-1') return { memberId: 'm-desk' };
        throw Object.assign(new Error('not found'), { code: 'not_found' });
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

    const confirmPromise = runSvc.confirm();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(7_000);
    await confirmPromise;

    expect(runSvc.run()?.outcome).toBe('paired');
    expect(runSvc.run()?.rooms.map(r => r.state)).toEqual(['joined', 'missing']);
    expect(JSON.parse(document.defaultView!.localStorage.getItem(SYNC_KEY)!)).toEqual({ device, key: expected });
    expect(prefs.desktopSync()).toEqual({ device, key: expected });
    expect(held.secret.every(b => b === 0)).toBe(true);
    expect(held.sync.every(b => b === 0)).toBe(true);
  });

  it('DesktopPairingRun keeps no sync key when no room linked', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const plane = createPlane(vi.fn(async () => Promise.reject(Object.assign(new Error('not found'), { code: 'not_found' }))));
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
    const confirmPromise = runSvc.confirm();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(7_000);
    await confirmPromise;
    expect(runSvc.run()?.outcome).toBeUndefined();
    expect(document.defaultView?.localStorage.getItem(SYNC_KEY)).toBeNull();
    expect(document.defaultView?.localStorage.getItem(PAIRED_FLAG)).toBeNull();
  });

  it('DesktopPairingRun retries missing rooms across 3 tries 3s apart, stores PAIRED_FLAG, and zeroes secret', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    let calls = 0;
    const plane = createPlane(
      vi.fn(async () => {
        calls++;
        if (calls < 2) {
          throw Object.assign(new Error('not found'), { code: 'not_found' });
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

    const confirmPromise = runSvc.confirm();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(3_500);
    await confirmPromise;

    expect(calls).toBe(2);
    expect(runSvc.run()?.outcome).toBe('paired');
    expect(document.defaultView?.localStorage.getItem(PAIRED_FLAG)).toBe('1');
    expect(prefs.paired()).toBe(true);
    expect(held!.stopped).toBe(true);
    expect(held!.secret.every(b => b === 0)).toBe(true);
  });

  it('DesktopPairing renders [data-desktop-pairing-confirm] and a.browser-pairing-open hooks', async () => {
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
      expect(fixture.nativeElement.querySelector('[data-desktop-pairing-confirm]')).toBeTruthy();
    });
    expect(fixture.nativeElement.querySelector('a.browser-pairing-open')).toBeTruthy();
    expect(fixture.nativeElement.querySelector('code.browser-pairing-phrase')).toBeTruthy();
  });

  it('HistoryPairing submits 16-char code and shows approved notice', async () => {
    const spy = vi.fn(async () => ({}));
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
    input.value = 'ABCDEF1234567890';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();

    const form = fixture.nativeElement.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(new Event('submit'));
    await fixture.whenStable();

    expect(spy).toHaveBeenCalledWith('room-1', 'link', { code: 'abcdef1234567890' });
    expect(fixture.nativeElement.textContent).toContain('Your device is approved.');
  });
});
