import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { Copy } from './copy';
import { Formatters } from './formatters';

describe('Copy & Formatters', () => {
  it('resolves CLDR plurals including =0 and formats params', async () => {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: ['common'],
          loader: async (lang) =>
            lang === 'pt-BR'
              ? { items: { '=0': 'Nenhum item', one: '{n} item', many: '{n} itens', other: '{n} itens' } }
              : { items: { '=0': 'No items', one: '{n} item', other: '{n} items' } },
          detectLanguage: false,
        }),
        Copy,
        Formatters,
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces(['common']);
    const copy = TestBed.inject(Copy);

    const forms = { '=0': 'No items', one: '{n} item', other: '{n} items' };
    expect(copy.plural(forms, 0)).toBe('No items');
    expect(copy.plural(forms, 1)).toBe('1 item');
    expect(copy.plural(forms, 5)).toBe('5 items');
  });
});
