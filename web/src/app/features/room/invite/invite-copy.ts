import { Injectable, inject } from '@angular/core';
import type { TranslationNamespaces } from '@angular-translation-service/core';
import { Copy } from '../../../platform/i18n/copy';

export type InviteText = TranslationNamespaces['invite'];

@Injectable()
export class InviteCopy {
  private readonly copy = inject(Copy);

  readonly common = this.copy.select('common');
  readonly text = this.copy.select('invite');

  format(template: string, params: Record<string, string | number>): string {
    return this.copy.format(template, params);
  }
}
