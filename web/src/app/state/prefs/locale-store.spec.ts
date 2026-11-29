import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { inject } from '@angular/core';
import { LoadFailure } from '../../boot/load-failure';
import { LocaleStore } from './locale-store';
import { STORAGE_KEYS } from './storage-names';

describe('LocaleStore', () => {
  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEYS.locale);
  });

  it('switches language atomically via setLang, persists choice, and clears on browser default', async () => {
    (globalThis as Record<string, unknown>)['MR_LOCALES'] = ['en', 'pt-BR'];
    let failPt = false;

    TestBed.configureTestingModule({
      providers: [
        LoadFailure,
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: ['common'],
          loader: async (lang) => {
            if (lang === 'pt-BR' && failPt) throw new Error('Chunk 404');
            return { appName: lang === 'pt-BR' ? 'Meshrooms PT' : 'Meshrooms' };
          },
          loadErrorHandler: (err) => {
            inject(LoadFailure).fromChunk(err);
          },
          detectLanguage: false,
        }),
        LocaleStore,
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces(['common']);
    const store = TestBed.inject(LocaleStore);
    TestBed.tick();

    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem(STORAGE_KEYS.locale)).toBeNull();

    failPt = true;
    expect(await store.choose('pt-BR')).toBe(false);
    expect(store.lang()).toBe('en');
    expect(localStorage.getItem(STORAGE_KEYS.locale)).toBeNull();

    failPt = false;
    expect(await store.choose('pt-BR')).toBe(true);
    TestBed.tick();
    expect(store.lang()).toBe('pt-BR');
    expect(document.documentElement.lang).toBe('pt-BR');
    expect(localStorage.getItem(STORAGE_KEYS.locale)).toBe('pt-BR');

    expect(await store.choose('browser')).toBe(true);
    expect(localStorage.getItem(STORAGE_KEYS.locale)).toBeNull();
  });
});
