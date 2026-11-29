import { Injectable, computed, inject } from '@angular/core';
import type { TranslationNamespaces } from '@angular-translation-service/core';
import { Copy } from '../../../platform/i18n/copy';
import { Formatters } from '../../../platform/i18n/formatters';

export type AgentStripText = TranslationNamespaces['mesh']['agentStrip'];

@Injectable()
export class AgentStripCopy {
  private readonly copy = inject(Copy);
  private readonly formatters = inject(Formatters);
  private readonly mesh = this.copy.select('mesh');

  readonly text = computed<AgentStripText>(() => this.mesh().agentStrip);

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

  formatList(items: readonly string[]): string {
    return this.formatters.current().list.format(items);
  }
}
