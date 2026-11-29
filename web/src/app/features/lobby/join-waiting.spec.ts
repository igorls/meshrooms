import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { JoinRequest } from '@domain/browser/protocol';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { JoinWaiting } from './join-waiting';

function pending(overrides: Partial<JoinRequest> = {}): JoinRequest {
  return {
    id: 'req-1',
    name: 'Grace',
    kind: 'person',
    state: 'pending',
    expiresAt: Date.now() + 600_000,
    device: { id: 'a'.repeat(64), label: 'Browser', publicKey: '' },
    ...overrides,
  } as JoinRequest;
}

describe('JoinWaiting', () => {
  beforeEach(async () => {
    TestBed.configureTestingModule({
      imports: [JoinWaiting],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        provideRouter([]),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'room']);
  });

  it('shows the request as sent, the three steps with the host online, the countdown, and emits cancelPending', async () => {
    const fixture = TestBed.createComponent(JoinWaiting);
    fixture.componentRef.setInput('request', pending());
    fixture.componentRef.setInput('hostOnline', true);
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('h2')?.textContent?.trim()).toBe('Waiting for approval');
    expect(el.textContent).toContain('Request sent');
    const steps = Array.from(el.querySelectorAll('li')).map(li => li.textContent ?? '');
    expect(steps.length).toBe(3);
    expect(steps[0]).toContain('Request sent as Grace');
    expect(steps[1]).toContain('The host reviews it');
    expect(steps[1]).toContain('Host online');
    expect(steps[2]).toContain('You join the conversation');
    expect(el.querySelector('time')?.textContent).toMatch(/^(10:0\d|9:5\d)$/);
    expect(el.classList).not.toContain('is-late');

    let canceled = 0;
    fixture.componentInstance.cancelPending.subscribe(() => canceled++);
    Array.from(el.querySelectorAll('button')).find(b => b.textContent?.includes('Cancel request'))?.click();
    expect(canceled).toBe(1);
  });

  it('says the host is away, and turns late in the last minute', async () => {
    const fixture = TestBed.createComponent(JoinWaiting);
    fixture.componentRef.setInput('request', pending({ expiresAt: Date.now() + 30_000 }));
    fixture.componentRef.setInput('hostOnline', false);
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('h2')?.textContent?.trim()).toBe('Waiting for the host to return');
    expect(el.textContent).toContain('The host returns and reviews it');
    expect(el.textContent).toContain('Host offline');
    expect(el.classList).toContain('is-away');
    expect(el.classList).toContain('is-late');
  });

  it('shows the code for a companion request, and does not cancel while busy', async () => {
    const fixture = TestBed.createComponent(JoinWaiting);
    fixture.componentRef.setInput('request', pending({ kind: 'companion', name: 'Companion device', code: 'ABCDE-FGHIJ' }));
    fixture.componentRef.setInput('busy', true);
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('h2')?.textContent?.trim()).toBe('Confirm on your other device');
    expect(el.querySelector('code')?.textContent).toContain('ABCDE-FGHIJ');
    expect(el.textContent).toContain('This device joins the room');

    let canceled = 0;
    fixture.componentInstance.cancelPending.subscribe(() => canceled++);
    Array.from(el.querySelectorAll('button')).find(b => b.textContent?.includes('Cancel request'))?.click();
    expect(canceled).toBe(0);
  });
});
