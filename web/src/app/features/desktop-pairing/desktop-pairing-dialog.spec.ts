import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { PAIRED_FLAG, SYNC_KEY } from '@domain/browser/desktop-join';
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
const WINDOWS = MANIFESTS[`${ORIGIN}/desktop/windows-x86_64/latest.json`];
const MAC = MANIFESTS[`${ORIGIN}/desktop/darwin-aarch64/latest.json`];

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
  /** The installers arrive once the update manifests are read. */
  async function downloadsShown() {
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(el.querySelector('[data-desktop-app-download]')).toBeTruthy();
    });
  }

  afterEach(() => {
    storage().removeItem(PAIRED_FLAG);
    storage().removeItem(SYNC_KEY);
    vi.restoreAllMocks();
    close.mockReset();
  });

  it('explains the app, offers the Windows build guide and Mac installer, and pairs this browser in the same place', async () => {
    await mount({});
    await downloadsShown();
    expect(el.querySelector('#mr-desktop-app-title')?.textContent).toContain('Use Meshrooms on this computer');
    expect(el.textContent).toContain('Meshrooms works best with the desktop app.');
    const downloads = [...el.querySelectorAll<HTMLAnchorElement>('[data-desktop-app-download]')];
    expect(downloads.map(a => a.getAttribute('href'))).toEqual([`${ORIGIN}/desktop/releases/0.1.0-alpha.11/Meshrooms_0.1.0-alpha.11_aarch64.dmg`]);
    expect(downloads[0].hasAttribute('download')).toBe(true);
    const guide = el.querySelector<HTMLAnchorElement>('[data-desktop-app-build="windows"]')!;
    expect(guide.href).toBe('https://meshrooms.ai/#desktop');
    expect(guide.hasAttribute('download')).toBe(false);
    expect(guide.target).toBe('_blank');
    expect(guide.textContent).toContain('Build for Windows from source');
    expect(el.textContent).toContain('Version 0.1.0-alpha.11');
    expect(el.querySelector('mr-desktop-pairing')).toBeTruthy();
    // A release published before checksums has nothing to check against: no empty section.
    expect(el.querySelector('[data-desktop-app-check]')).toBeNull();
    (el.querySelector('button[aria-label="Close"]') as HTMLButtonElement).click();
    expect(close).toHaveBeenCalled();
  });

  /** Publishes these two manifests for one test, then puts the release from before checksums back. */
  async function withManifests(windows: unknown, mac: unknown, test: () => Promise<void>) {
    MANIFESTS[`${ORIGIN}/desktop/windows-x86_64/latest.json`] = windows;
    MANIFESTS[`${ORIGIN}/desktop/darwin-aarch64/latest.json`] = mac;
    try {
      await test();
    } finally {
      MANIFESTS[`${ORIGIN}/desktop/windows-x86_64/latest.json`] = WINDOWS;
      MANIFESTS[`${ORIGIN}/desktop/darwin-aarch64/latest.json`] = MAC;
    }
  }
  const block = (key: string) => el.querySelector<HTMLElement>(`[data-desktop-app-check-for="${key}"]`);

  it('checks only the Mac installer even when an older Windows download has checksums', async () => {
    const winRelease = `${ORIGIN}/desktop/releases/0.1.0-alpha.12`, macRelease = `${ORIGIN}/desktop/releases/0.1.0-alpha.11`;
    const exe = 'e'.repeat(64), dmg = 'd'.repeat(64), archive = 'a'.repeat(64);
    const exeFile = 'Meshrooms_0.1.0-alpha.12_x64-setup.exe', dmgFile = 'Meshrooms_0.1.0-alpha.11_aarch64.dmg';
    await withManifests(
      { version: '0.1.0-alpha.12', url: `${winRelease}/${exeFile}`, sha256: exe, checksumsUrl: `${winRelease}/SHA256SUMS.txt` },
      { version: '0.1.0-alpha.11', url: `${macRelease}/Meshrooms_0.1.0-alpha.11_aarch64.app.tar.gz`, sha256: archive, installerSha256: dmg, checksumsUrl: `${macRelease}/SHA256SUMS.txt` },
      async () => {
        await mount({});
        await downloadsShown();
        const check = el.querySelector<HTMLDetailsElement>('[data-desktop-app-check]')!;
        expect(check.open).toBe(false);
        expect(check.querySelector('summary')?.textContent).toContain('Check the download');
        expect(block('windows')).toBeNull();
        expect(el.querySelector('a[href$=".exe"]')).toBeNull();
        expect(check.textContent).not.toContain(exe);
        const mac = block('mac')!;
        expect(mac.querySelector('h4')?.textContent).toContain('macOS disk image, version 0.1.0-alpha.11');
        // The disk image's own checksum, never the update archive's.
        expect(mac.querySelector('[data-desktop-app-sha256]')?.textContent?.trim()).toBe(dmg);
        expect(check.textContent).not.toContain(archive);
        expect(mac.querySelector<HTMLInputElement>('[data-desktop-app-check-command] input')!.value).toBe(
          `f="$HOME/Downloads/${dmgFile}"; if [ -f "$f" ]; then echo "${dmg}  $f" | shasum -a 256 -c; else echo "File not found: $f"; fi`
        );
        expect(mac.textContent).toContain('Check it in Terminal');
        expect(mac.querySelector('[data-desktop-app-checksums]')?.getAttribute('href')).toBe(`${macRelease}/SHA256SUMS.txt`);
        expect(mac.querySelector('[data-desktop-app-checksums]')?.textContent).toContain('All checksums for version 0.1.0-alpha.11');
      }
    );
  });

  it('links to the Portuguese guide even without published downloads', async () => {
    await withManifests(null, null, async () => {
      await mount({}, [], 'pt-BR');
      const guide = el.querySelector<HTMLAnchorElement>('[data-desktop-app-build="windows"]')!;
      expect(guide.href).toBe('https://meshrooms.ai/pt/#desktop');
      expect(guide.textContent).toContain('Compilar para Windows');
      expect(el.querySelector('[data-desktop-app-download]')).toBeNull();
      expect(el.querySelector('[data-desktop-app-check]')).toBeNull();
    });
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
    await downloadsShown();
    expect(el.querySelector('[data-desktop-app-reason]')?.textContent).toContain('Meshrooms didn’t answer.');
    expect(el.querySelector('mr-desktop-pairing')).toBeNull();
    expect(el.textContent).toContain('Join or create a room first');
  });
});
