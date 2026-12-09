import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { TakeNewHostResult } from '@domain/browser/protocol';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { DIALOG_DATA, DIALOG_REF } from '../../../ui/dialog/dialog';
import { NewHostDialog, hostFingerprintLine, normalizeHostFingerprint, type NewHostDialogData } from './new-host-dialog';

const KEPT = 'ab12'.repeat(16);
const NEW_HOST = 'cd34'.repeat(8);

describe('NewHostDialog', () => {
  let fixture: ComponentFixture<NewHostDialog>;
  let el: HTMLElement;
  const close = vi.fn();
  const takeNewHost = vi.fn<(roomId: string, fingerprint: string) => Promise<TakeNewHostResult>>();

  async function mount(data: { hasFreshHostLink?: boolean } = {}) {
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: { isLocal: false, label: 'browser', takeNewHost, events: () => () => undefined } as unknown as DataPlane },
        { provide: DIALOG_REF, useValue: { close, afterClosed: async () => undefined } },
        { provide: DIALOG_DATA, useValue: { roomId: 'room-1', anchored: KEPT, hasFreshHostLink: signal(data.hasFreshHostLink ?? true) } satisfies NewHostDialogData },
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'room']);
    fixture = TestBed.createComponent(NewHostDialog);
    el = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();
  }
  async function type(value: string) {
    const input = el.querySelector<HTMLInputElement>('[data-new-host-input]')!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    el.querySelector<HTMLButtonElement>('[data-new-host-confirm]')!.click();
    await fixture.whenStable();
  }

  afterEach(() => {
    close.mockReset();
    takeNewHost.mockReset();
  });

  it('shows only the host this device trusts, and takes the typed fingerprint as the host read it out', async () => {
    takeNewHost.mockResolvedValue({ ok: true, hostFingerprint: NEW_HOST });
    await mount();
    expect(el.querySelector('[data-new-host-kept]')?.textContent).toBe(hostFingerprintLine(KEPT));
    expect(el.textContent).not.toContain(NEW_HOST.slice(0, 4) + ' ');
    await type(NEW_HOST.toUpperCase().replace(/(.{4})/g, '$1 ').trim());
    expect(takeNewHost).toHaveBeenCalledWith('room-1', NEW_HOST);
    expect(close).toHaveBeenCalledWith(true);
  });

  it('refuses a value that is not a fingerprint without asking the room', async () => {
    await mount();
    await type('not a fingerprint');
    expect(takeNewHost).not.toHaveBeenCalled();
    expect(el.textContent).toContain('32 to 64 characters');
    expect(close).not.toHaveBeenCalled();
  });

  it('says the host did not change when the typed fingerprint is the one this device trusts', async () => {
    await mount();
    await type(KEPT.slice(0, 32));
    expect(takeNewHost).not.toHaveBeenCalled();
    expect(el.textContent).toContain('the host did not change');
  });

  it('says why the new host was not taken, and stays open', async () => {
    takeNewHost.mockResolvedValue({ ok: false, code: 'fingerprint-mismatch' });
    await mount();
    await type(NEW_HOST);
    expect(el.textContent).toContain("doesn't match the room link you opened");
    expect(close).not.toHaveBeenCalled();
  });

  it('asks for the new host’s room link first when none was opened here', async () => {
    await mount({ hasFreshHostLink: false });
    expect(el.querySelector('[data-new-host-input]')).toBeNull();
    expect(el.querySelector('[data-new-host-open-link]')?.textContent).toContain('First open the room link');
  });

  it('reads a fingerprint with spaces, colons and dashes, and nothing shorter than 32', () => {
    expect(normalizeHostFingerprint(' AB12:cd34-' + 'ef56 '.repeat(6) + '0000 ')).toBe('ab12cd34' + 'ef56'.repeat(6) + '0000');
    expect(normalizeHostFingerprint('ab12'.repeat(7))).toBeUndefined();
    expect(normalizeHostFingerprint('zz' + 'a'.repeat(30))).toBeUndefined();
  });
});
