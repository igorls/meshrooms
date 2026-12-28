import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DOWNLOAD_URL, PAIRED_FLAG, SYNC_KEY } from '@domain/browser/desktop-join';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { DIALOG_DATA, DIALOG_REF } from '../../ui/dialog/dialog';
import { DesktopPairingDialog, type DesktopPairingDialogData } from './desktop-pairing-dialog';

const DEVICE = 'a'.repeat(64);
const ORIGIN = location.origin;
const MANIFESTS: Record<string, unknown> = {
  [`${ORIGIN}/desktop/windows-x86_64/latest.json`]: { version: '0.1.0-alpha.11', url: `${ORIGIN}/desktop/releases/0.1.0-alpha.11/Meshrooms_0.1.0-alpha.11_x64-setup.exe` },
  [`${ORIGIN}/desktop/darwin-aarch64/latest.json`]: { version: '0.1.0-alpha.11', url: `${ORIGIN}/desktop/releases/0.1.0-alpha.11/Meshrooms_0.1.0-alpha.11_aarch64.app.tar.gz` },
};

describe('DesktopPairingDialog', () => {
  let fixture: ComponentFixture<DesktopPairingDialog>;
  let el: HTMLElement;
  const close = vi.fn();
  const storage = () => document.defaultView!.localStorage;

  async function mount(data: DesktopPairingDialogData, recent: { id: string; title: string }[] = [{ id: 'room-1', title: 'Alpha' }], lang: 'en' | 'pt-BR' = 'en') {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return new Response(url in MANIFESTS ? JSON.stringify(MANIFESTS[url]) : 'missing', { status: url in MANIFESTS ? 200 : 404 });
    });
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: { isLocal: false, label: 'browser', command: async () => ({}), events: () => () => undefined } as unknown as DataPlane },
        { provide: DIALOG_REF, useValue: { close, afterClosed: async () => undefined } },
        { provide: DIALOG_DATA, useValue: data },
        { provide: RoomsStore, useValue: { deviceId: signal(DEVICE), name: signal('Ada'), recent: signal(recent) } },
        provideTranslation({ defaultLang: lang, supportedLangs: ['en', 'pt-BR'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing']);
    TestBed.inject(PrefsStore).refreshPaired();
    fixture = TestBed.createComponent(DesktopPairingDialog);
    el = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();
  }

  afterEach(() => {
    storage().removeItem(PAIRED_FLAG);
    storage().removeItem(SYNC_KEY);
    vi.restoreAllMocks();
    close.mockReset();
  });

  it('explains the app, offers source-build links for Windows and macOS without broken prebuilt downloads, and pairs this browser in the same place', async () => {
    await mount({});
    expect(el.querySelector('#mr-desktop-app-title')?.textContent).toContain('Use Meshrooms on this computer');
    expect(el.textContent).toContain('Meshrooms works best with the desktop app.');
    // Prebuilt installers are paused for now, even when older manifests exist on the host.
    expect(el.querySelector('[data-desktop-app-download]')).toBeNull();
    expect(el.querySelector('a[href$=".exe"]')).toBeNull();
    expect(el.querySelector('a[href$=".dmg"]')).toBeNull();
    expect(el.querySelector('[data-desktop-app-check]')).toBeNull();

    const winGuide = el.querySelector<HTMLAnchorElement>('[data-desktop-app-build="windows"]')!;
    expect(winGuide.href).toBe('https://meshrooms.ai/#desktop');
    expect(winGuide.hasAttribute('download')).toBe(false);
    expect(winGuide.target).toBe('_blank');
    expect(winGuide.textContent).toContain('Build for Windows from source');

    const macGuide = el.querySelector<HTMLAnchorElement>('[data-desktop-app-build="mac"]')!;
    expect(macGuide.href).toBe(DOWNLOAD_URL);
    expect(macGuide.hasAttribute('download')).toBe(false);
    expect(macGuide.target).toBe('_blank');
    expect(macGuide.textContent).toContain('Build for macOS from source');

    const other = el.querySelector<HTMLAnchorElement>('.mr-desktop-app__other')!;
    expect(other.href).toBe(DOWNLOAD_URL);
    expect(other.href).not.toContain('/releases');
    expect(other.textContent).toContain('Linux & full build guide');

    expect(el.querySelector('mr-desktop-pairing')).toBeTruthy();
    (el.querySelector('button[aria-label="Close"]') as HTMLButtonElement).click();
    expect(close).toHaveBeenCalled();
  });

  it('puts the macOS build guide first on Mac browsers', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
    await mount({});
    const builds = [...el.querySelectorAll<HTMLAnchorElement>('[data-desktop-app-build]')];
    expect(builds.map(a => a.getAttribute('data-desktop-app-build'))).toEqual(['mac', 'windows']);
  });

  it('links to the Portuguese Windows guide and localized build labels in pt-BR', async () => {
    await mount({}, [], 'pt-BR');
    const winGuide = el.querySelector<HTMLAnchorElement>('[data-desktop-app-build="windows"]')!;
    expect(winGuide.href).toBe('https://meshrooms.ai/pt/#desktop');
    expect(winGuide.textContent).toContain('Compilar para Windows');
    const macGuide = el.querySelector<HTMLAnchorElement>('[data-desktop-app-build="mac"]')!;
    expect(macGuide.href).toBe(DOWNLOAD_URL);
    expect(macGuide.textContent).toContain('Compilar para macOS');
    expect(el.querySelector('[data-desktop-app-download]')).toBeNull();
    expect(el.querySelector('[data-desktop-app-check]')).toBeNull();
  });

  it('tells a paired browser how rooms reach the app, and can pair again', async () => {
    storage().setItem(PAIRED_FLAG, '1');
    storage().setItem(SYNC_KEY, JSON.stringify({ device: DEVICE, key: 'A'.repeat(42) + 'A', app: 'app-key' }));
    await mount({});
    expect(el.querySelector('#mr-desktop-app-title')?.textContent).toContain('Meshrooms on this computer');
    expect(el.textContent).toContain('This browser is paired with the app.');
    expect(el.querySelector('mr-desktop-pairing')).toBeNull();
    (el.querySelector('[data-desktop-app-pair-again]') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(el.querySelector('mr-desktop-pairing')).toBeTruthy();
    // A pairing as the release kept it, with no app key pinned, is not one: the dialog pairs.
    TestBed.resetTestingModule();
    storage().setItem(SYNC_KEY, JSON.stringify({ device: DEVICE, key: 'A'.repeat(42) + 'A' }));
    await mount({});
    expect(el.textContent).not.toContain('This browser is paired with the app.');
    expect(el.querySelector('mr-desktop-pairing')).toBeTruthy();
  });

  it('says why it opened when Add to desktop app couldn’t finish, and asks for a room before pairing', async () => {
    storage().setItem(PAIRED_FLAG, '1');
    await mount({ reason: 'needs-key' });
    expect(el.querySelector('[data-desktop-app-reason]')?.textContent).toContain('Pair it once more to turn that on');
    expect(el.querySelector('mr-desktop-pairing')).toBeTruthy();
    TestBed.resetTestingModule();

    await mount({ reason: 'no-answer' }, []);
    expect(el.querySelector('[data-desktop-app-reason]')?.textContent).toContain('Meshrooms didn’t answer.');
    expect(el.querySelector('mr-desktop-pairing')).toBeNull();
    expect(el.textContent).toContain('Join or create a room first');
  });
});
