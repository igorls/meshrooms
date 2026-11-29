import { Injectable, computed, inject } from '@angular/core';
import type { TranslationNamespaces } from '@angular-translation-service/core';
import { Copy } from '../../../platform/i18n/copy';

export type NeedsYouText = TranslationNamespaces['mesh']['needsYou'];

@Injectable()
export class NeedsYouCopy {
  private readonly copy = inject(Copy);
  private readonly mesh = this.copy.select('mesh');

  readonly text = computed<NeedsYouText>(() => this.mesh().needsYou);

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
