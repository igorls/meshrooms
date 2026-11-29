import { Service, inject } from '@angular/core';
import type { PluralForms, TranslationNamespaces } from '@angular-translation-service/core';
import { Copy } from '../../../platform/i18n/copy';
import { ErrorCopy } from '../../../platform/i18n/error-copy';
import { Formatters } from '../../../platform/i18n/formatters';

export type PaneTranslations = TranslationNamespaces['pane'];

@Service()
export class PaneCopy {
  private readonly copy = inject(Copy);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly formatters = inject(Formatters);

  readonly common = this.copy.select('common');
  readonly room = this.copy.select('room');
  readonly text = this.copy.select('pane');

  format(template: string, params: Record<string, string | number>): string {
    return this.copy.format(template, params);
  }

  plural(forms: PluralForms, count: number, params: Record<string, string | number> = {}): string {
    return this.copy.plural(forms, count, params);
  }

  list(items: readonly string[]): string {
    return this.formatters.current().list.format(items);
  }

  formatDateLong(at: number): string {
    return this.formatters.current().dateLong.format(at);
  }

  formatStamp(at: number): string {
    return this.formatters.current().stamp.format(at);
  }

  formatTime(at: number): string {
    return this.formatters.current().time.format(at);
  }

  errorMessage(error: unknown, fallback?: string): string {
    return this.errorCopy.messageFor(error, fallback);
  }
}
