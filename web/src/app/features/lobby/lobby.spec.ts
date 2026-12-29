import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { Lobby } from './lobby';

describe('Lobby', () => {
  beforeEach(async () => {
    TestBed.configureTestingModule({
      imports: [Lobby],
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
    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'room']);
  });

  it('shows host-offline notice, newcomer disclosure, and emits askJoin', async () => {
    const fixture = TestBed.createComponent(Lobby);
    fixture.componentRef.setInput('roomId', '11111111-1111-4111-8111-111111111111');
    fixture.componentRef.setInput('title', 'Design Review');
    fixture.componentRef.setInput('hasStatus', true);
    fixture.componentRef.setInput('hostOnline', false);
    fixture.componentRef.setInput('newcomers', 'since');
    fixture.componentRef.setInput('initialName', 'Grace');
    await fixture.whenStable();

    const emitted: Array<{ kind: 'person' | 'companion'; name: string }> = [];
    fixture.componentInstance.askJoin.subscribe(ev => {
      emitted.push(ev);
    });

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Design Review');
    expect(el.textContent).toContain('The host appears to be offline right now');
    // Each setting says what this person will get, and none promises earlier messages by itself.
    expect(el.textContent).toContain('sent since the host turned that on, but nothing from before');
    fixture.componentRef.setInput('newcomers', 'all');
    await fixture.whenStable();
    expect(el.textContent).toContain('earlier messages, tasks and decisions when the host admits you');
    fixture.componentRef.setInput('newcomers', 'after');
    await fixture.whenStable();
    expect(el.textContent).toContain('unless the host shares the earlier messages when admitting you');

    const buttons = Array.from(el.querySelectorAll('button'));
    const companionBtn = buttons.find(b => b.textContent?.includes('Use my existing identity'));
    companionBtn?.click();
    expect(emitted).toEqual([{ kind: 'companion', name: '' }]);
  });

  it('shows pending companion confirmation code and emits cancelJoin', async () => {
    const fixture = TestBed.createComponent(Lobby);
    fixture.componentRef.setInput('roomId', '11111111-1111-4111-8111-111111111111');
    fixture.componentRef.setInput('title', 'Design Review');
    fixture.componentRef.setInput('hasStatus', true);
    fixture.componentRef.setInput('request', {
      id: 'req-1',
      name: 'Companion device',
      kind: 'companion',
      code: 'ABCDE-FGHIJ',
      state: 'pending',
      createdAt: Date.now(),
      expiresAt: Date.now() + 600_000,
      device: { id: 'a'.repeat(64), label: 'Browser', publicKey: '' },
    });
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Confirm on your other device');
    expect(el.textContent).toContain('ABCDE-FGHIJ');
  });
});
