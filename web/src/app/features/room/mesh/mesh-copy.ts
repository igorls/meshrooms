import { Injectable, computed, inject } from '@angular/core';
import type { TranslationNamespaces } from '@angular-translation-service/core';
import { Copy } from '../../../platform/i18n/copy';

export type MeshText = TranslationNamespaces['mesh']['mesh'];

@Injectable()
export class MeshCopy {
  private readonly copy = inject(Copy);
  private readonly mesh = this.copy.select('mesh');

  readonly common = this.copy.select('common');
  readonly text = computed<MeshText>(() => this.mesh().mesh);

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
