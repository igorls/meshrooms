import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { TakeNewHostResult } from '@domain/browser/protocol';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { delay } from '../../../platform/timers';
import { TrustNotice } from './trust-notice';

const KEPT = 'ab12'.repeat(16);
const NEW_HOST = 'cd34'.repeat(8);
const HELD = { anchored: KEPT, served: 'cd34'.repeat(16), hasFreshHostLink: true };

/** The real dialog, opened from the real notice: when it closes, and when it must stay open. */
describe('TrustNotice and its new-host dialog, in a real browser', () => {
  let fixture: ComponentFixture<TrustNotice>;
  let answer: { resolve(r: TakeNewHostResult): void } | undefined;
  const takeNewHost = vi.fn<(roomId: string, fingerprint: string) => Promise<TakeNewHostResult>>(() =>
    new Promise<TakeNewHostResult>(resolve => { answer = { resolve }; }));

  const dialog = () => document.querySelector<HTMLDialogElement>('dialog[mrDialog]');
  const button = (sel: string) => dialog()!.querySelector<HTMLButtonElement>(sel)!;
  async function settle() {
    await fixture.whenStable();
    await delay(0);
    await fixture.whenStable();
  }
  async function gone() {
    await vi.waitFor(() => expect(dialog()).toBeNull(), { timeout: 3000 });
  }

  async function mount() {
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: { isLocal: false, label: 'browser', takeNewHost, events: () => () => undefined } as unknown as DataPlane },
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'room']);
    fixture = TestBed.createComponent(TrustNotice);
    fixture.componentRef.setInput('hostChanged', HELD);
    fixture.componentRef.setInput('roomId', 'room-1');
    await settle();
  }
  async function openDialog() {
    (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('[data-trust-confirm-host]')!.click();
    await settle();
    expect(dialog()?.open).toBe(true);
  }
  async function submit(value: string) {
    const input = dialog()!.querySelector<HTMLInputElement>('[data-new-host-input]')!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    button('[data-new-host-confirm]').click();
    await settle();
  }

  afterEach(() => {
    takeNewHost.mockClear();
    answer = undefined;
    fixture?.destroy();
    dialog()?.remove();
  });

  it('closes the confirmation when the reader moves to another room', async () => {
    await mount();
    await openDialog();
    fixture.componentRef.setInput('roomId', 'room-2');
    await settle();
    await gone();
  });

  it('closes the confirmation when the hold ends, and when the notice goes', async () => {
    await mount();
    await openDialog();
    fixture.componentRef.setInput('hostChanged', undefined);
    await settle();
    await gone();

    fixture.componentRef.setInput('hostChanged', HELD);
    await settle();
    await openDialog();
    fixture.destroy();
    await gone();
  });

  it('stays open while the answer is pending, shows a failure, and takes a retry', async () => {
    await mount();
    await openDialog();
    await submit(NEW_HOST);
    expect(takeNewHost).toHaveBeenCalledWith('room-1', NEW_HOST);

    // Escape, the backdrop, Cancel and the close button all leave it open while the room answers.
    dialog()!.dispatchEvent(new Event('cancel', { cancelable: true }));
    dialog()!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    dialog()!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(button('[data-new-host-cancel]').disabled).toBe(true);
    button('[data-new-host-cancel]').click();
    await settle();
    expect(dialog()?.open).toBe(true);
    expect(dialog()?.hasAttribute('data-state')).toBe(false);

    answer!.resolve({ ok: false, code: 'link-expired' });
    await settle();
    expect(dialog()?.textContent).toContain('more than 10 minutes ago');
    expect(button('[data-new-host-cancel]').disabled).toBe(false);

    await submit(NEW_HOST);
    answer!.resolve({ ok: true, hostFingerprint: NEW_HOST });
    await settle();
    await gone();
  });

  it('follows the room link becoming usable or not while it is open, and keeps an answer on its way', async () => {
    await mount();
    await openDialog();
    fixture.componentRef.setInput('hostChanged', { ...HELD, hasFreshHostLink: false });
    await settle();
    expect(dialog()?.querySelector('[data-new-host-input]')).toBeNull();
    expect(dialog()?.querySelector('[data-new-host-open-link]')).not.toBeNull();

    fixture.componentRef.setInput('hostChanged', HELD);
    await settle();
    expect(dialog()?.querySelector('[data-new-host-open-link]')).toBeNull();
    await submit(NEW_HOST);

    // The link stops being usable while the room answers: the form stays until the answer, which is then shown.
    fixture.componentRef.setInput('hostChanged', { ...HELD, hasFreshHostLink: false });
    await settle();
    expect(dialog()?.querySelector('[data-new-host-input]')).not.toBeNull();
    answer!.resolve({ ok: false, code: 'link-expired' });
    await settle();
    expect(dialog()?.querySelector('[data-new-host-problem]')?.textContent).toContain('more than 10 minutes ago');
    expect(dialog()?.querySelector('[data-new-host-open-link]')).not.toBeNull();
  });

  it('can be dismissed again once a failed answer is shown', async () => {
    await mount();
    await openDialog();
    await submit(NEW_HOST);
    answer!.resolve({ ok: false, code: 'fingerprint-mismatch' });
    await settle();
    dialog()!.dispatchEvent(new Event('cancel', { cancelable: true }));
    await settle();
    await gone();
  });
});
