import { Service, Signal, computed, inject } from '@angular/core';
import {
  TranslationService,
  createRecursiveProxy,
  type PluralForms,
  type TranslationKey,
  type TranslationNamespace,
  type TranslationNamespaces,
  type TranslationParams,
} from '@angular-translation-service/core';
import '../../../i18n/keys.generated';
import { formatParams } from '../../../i18n/messages';
import { Formatters } from './formatters';

@Service()
export class Copy {
  private readonly i18n = inject(TranslationService);
  private readonly formatters = inject(Formatters);

  readonly lang = this.i18n.lang;
  readonly ready = this.i18n.ready;

  select<K extends TranslationNamespace>(ns: K): Signal<TranslationNamespaces[K]> {
    const selected = this.i18n.select(ns);
    return computed(() => {
      const value = selected();
      return value ?? (createRecursiveProxy() as TranslationNamespaces[K]);
    });
  }

  translate<K extends TranslationKey>(key: K, params?: TranslationParams<K>): Signal<string> {
    return this.i18n.translate(key, params);
  }

  format(template: string, params: Record<string, string | number>): string {
    return formatParams(template, params);
  }

  plural(forms: PluralForms, count: number, params: Record<string, string | number> = {}): string {
    const template = this.i18n.selectPlural(forms, count, this.i18n.lang());
    const formattedCount = this.formatters.current().number.format(count);
    return formatParams(template, { n: formattedCount, ...params });
  }
}
