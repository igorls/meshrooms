import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { DialogService } from '../../../ui/dialog/dialog';
import { NewHostDialog } from './new-host-dialog';
import { TrustNotice } from './trust-notice';

const KEPT = 'ab12'.repeat(16);
const LINKED = 'cd34'.repeat(16);

describe('TrustNotice, host changed', () => {
  let fixture: ComponentFixture<TrustNotice>;
  let el: HTMLElement;
  const open = vi.fn(() => ({ close: vi.fn(), afterClosed: () => new Promise<undefined>(() => undefined) }));

  async function mount(hostChanged: { anchored: string; served: string; link?: string; hasFreshHostLink?: boolean }) {
    TestBed.configureTestingModule({
      providers: [
        { provide: DialogService, useValue: { open } },
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'room']);
    fixture = TestBed.createComponent(TrustNotice);
    fixture.componentRef.setInput('hostChanged', hostChanged);
    fixture.componentRef.setInput('roomId', 'room-1');
    el = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();
  }

  afterEach(() => open.mockReset());

  it('shows both hosts and no way to confirm where this device cannot take a new host', async () => {
    await mount({ anchored: KEPT, served: LINKED, link: LINKED });
    expect(el.textContent).toContain('cd34 cd34');
    expect(el.querySelector('[data-trust-confirm-host]')).toBeNull();
  });

  it('offers to confirm the new host, and never shows the link’s host to compare against', async () => {
    await mount({ anchored: KEPT, served: LINKED, link: LINKED, hasFreshHostLink: true });
    expect(el.textContent).toContain('ab12 ab12');
    expect(el.textContent).not.toContain('cd34');
    el.querySelector<HTMLButtonElement>('[data-trust-confirm-host]')!.click();
    expect(open).toHaveBeenCalledWith(NewHostDialog, expect.objectContaining({
      data: expect.objectContaining({ roomId: 'room-1', anchored: KEPT }),
    }));
    const data = (open.mock.calls[0] as unknown as [unknown, { data: { hasFreshHostLink: () => boolean } }])[1].data;
    expect(data.hasFreshHostLink()).toBe(true);
  });
});
