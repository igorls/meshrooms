import { DOCUMENT } from '@angular/common';
import { Service, effect, inject } from '@angular/core';
import { TranslationService } from '@angular-translation-service/core';
import { LoadFailure } from '../../boot/load-failure';
import { isRtlLocale } from '../../platform/i18n/direction';
import { resolveLocale, writeLocalePref } from './locale-pref';

@Service()
export class LocaleStore {
  private readonly doc = inject(DOCUMENT);
  private readonly i18n = inject(TranslationService);
  private readonly loadFailure = inject(LoadFailure, { optional: true });

  readonly lang = this.i18n.lang;

  constructor() {
    effect(() => {
      const current = this.i18n.lang();
      const html = this.doc.documentElement;
      html.lang = current;
      html.dir = isRtlLocale(current) ? 'rtl' : 'ltr';
    });
  }

  async choose(next: string): Promise<boolean> {
    const navLangs = typeof navigator !== 'undefined' ? navigator.languages : ['en'];
    const target = next === 'browser' ? resolveLocale(MR_LOCALES, undefined, navLangs) : next;
    const prevLang = this.i18n.lang();
    const beforeFailures = this.loadFailure?.count() ?? 0;

    try {
      await this.i18n.setLang(target);
    } catch {
      return false;
    }

    const afterFailures = this.loadFailure?.count() ?? 0;
    if (afterFailures > beforeFailures || this.i18n.lang() !== target) {
      this.i18n.lang.set(prevLang);
      return false;
    }

    writeLocalePref(next === 'browser' ? null : target);
    return true;
  }
}
