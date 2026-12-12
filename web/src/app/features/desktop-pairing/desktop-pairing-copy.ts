import { Injectable, computed, inject } from '@angular/core';
import type { TranslationNamespaces } from '@angular-translation-service/core';
import { Copy } from '../../platform/i18n/copy';

export type DesktopPairingText = TranslationNamespaces['pairing'];

@Injectable()
export class DesktopPairingCopy {
  private readonly copy = inject(Copy);

  readonly common = this.copy.select('common');
  readonly text = this.copy.select('pairing');
  readonly windowsBuildUrl = computed(() =>
    this.copy.lang() === 'pt-BR' ? 'https://meshrooms.ai/pt/#desktop' : 'https://meshrooms.ai/#desktop'
  );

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
