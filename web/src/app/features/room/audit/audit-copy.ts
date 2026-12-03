import { Injectable, computed, inject } from '@angular/core';
import type { TranslationNamespaces } from '@angular-translation-service/core';
import { Copy } from '../../../platform/i18n/copy';

export type AuditText = TranslationNamespaces['pane']['audit'];

@Injectable()
export class AuditCopy {
  private readonly copy = inject(Copy);
  private readonly pane = this.copy.select('pane');

  readonly text = computed<AuditText>(() => this.pane().audit);

  format(template: string, params: Record<string, string | number>): string {
    return this.copy.format(template, params);
  }

  plural(
    forms: { readonly '=0'?: string; readonly one?: string; readonly many?: string; readonly other: string },
    count: number,
    params: Record<string, string | number> = {}
  ): string {
    return this.copy.plural(forms, count, params);
  }
}
