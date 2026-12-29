import { InjectionToken, Service, computed, inject } from '@angular/core';
import { TranslationService } from '@angular-translation-service/core';

export const FORMAT_LOCALE = new InjectionToken<string>('FORMAT_LOCALE', {
  providedIn: 'root',
  factory: () => 'en-US',
});

export interface LocaleFormatterSet {
  readonly locale: string;
  readonly time: Intl.DateTimeFormat;
  readonly day: Intl.DateTimeFormat;
  readonly dateLong: Intl.DateTimeFormat;
  readonly shortDate: Intl.DateTimeFormat;
  readonly stamp: Intl.DateTimeFormat;
  readonly number: Intl.NumberFormat;
  readonly percent: Intl.NumberFormat;
  readonly list: Intl.ListFormat;
  readonly plural: Intl.PluralRules;
  readonly collator: Intl.Collator;
}

@Service()
export class Formatters {
  private readonly i18n = inject(TranslationService);
  private readonly initialFormatLocale = inject(FORMAT_LOCALE);
  private readonly cache = new Map<string, LocaleFormatterSet>();

  readonly current = computed<LocaleFormatterSet>(() => {
    const uiLang = this.i18n.lang();
    const locale = uiLang === 'en-XA' ? 'en-US' : this.pickFormatLocale(uiLang);
    let set = this.cache.get(locale);
    if (!set) {
      set = {
        locale,
        time: new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }),
        day: new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric', year: 'numeric' }),
        dateLong: new Intl.DateTimeFormat(locale, { dateStyle: 'long' }),
        shortDate: new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }),
        stamp: new Intl.DateTimeFormat(locale),
        number: new Intl.NumberFormat(locale),
        percent: new Intl.NumberFormat(locale, { style: 'percent' }),
        list: new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }),
        plural: new Intl.PluralRules(locale),
        collator: new Intl.Collator(locale),
      };
      this.cache.set(locale, set);
    }
    return set;
  });

  /** A day with its time, for something that happened at a moment that matters: "December 28, 2026, 03:07 PM". */
  dayAndTime(at: number): string {
    const f = this.current();
    return `${f.day.format(at)}, ${f.time.format(at)}`;
  }

  private pickFormatLocale(uiLang: string): string {
    const initial = this.initialFormatLocale;
    const uiBase = uiLang.toLowerCase().split('-')[0];
    const initialBase = initial.toLowerCase().split('-')[0];
    return initialBase === uiBase ? initial : uiLang;
  }
}
