import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { RoomsHome } from './rooms-home';

describe('RoomsHome', () => {
  beforeEach(() => {
    if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: (query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: () => undefined,
          removeListener: () => undefined,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          dispatchEvent: () => false,
        }),
      });
    }
  });

  it('boots cleanly and leads with the rooms; language and appearance are in Settings', async () => {
    const plane: DataPlane = {
      isLocal: false,
      label: 'Meshrooms',
      start: async () => ({
        deviceId: 'dev-home',
        recent: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Alpha', lastUsed: 1 }],
        name: 'Ada',
      }),
      health: async () => ({ inviteRequired: false }),
      roomInfo: async () => ({ title: 'Alpha' }),
      roomOrigin: () => 'http://localhost',
      open: async () => undefined,
      close: async () => undefined,
      leave: () => undefined,
      forget: async () => [],
      setView: () => undefined,
      page: async () => ({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
      command: async () => ({}),
      session: async () => undefined as never,
      avatars: { acquire: () => '', release: () => undefined },
      livePort: async () => new MessageChannel().port1,
      setVisibility: () => undefined,
      events: () => () => undefined,
    };

    TestBed.configureTestingModule({
      imports: [RoomsHome],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        provideRouter([]),
        { provide: DATA_PLANE, useValue: plane },
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES]);

    const fixture = TestBed.createComponent(RoomsHome);
    await fixture.whenStable();
    await Promise.resolve();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Your rooms');
    expect(el.textContent).toContain('Alpha');
    expect(el.querySelector('mr-recent-rooms')).toBeTruthy();
    expect(el.querySelector('.mr-home__top-actions [data-connect-phone]')?.textContent).toContain('Connect your phone');
    expect(el.querySelector('.mr-self-card [data-connect-phone]')).toBeTruthy();
    expect(el.querySelector('mr-locale-picker')).toBeNull();
    expect(el.querySelector('mr-theme-picker')).toBeNull();
    expect(el.querySelector('[data-settings]')).toBeTruthy();
  });
});
