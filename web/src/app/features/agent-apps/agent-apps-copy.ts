import { Injectable, inject } from '@angular/core';
import { Copy } from '../../platform/i18n/copy';

/** The agent apps page's words. They still live in the `devices` namespace, where the page was first written. */
@Injectable()
export class AgentAppsCopy {
  private readonly copy = inject(Copy);

  readonly common = this.copy.select('common');
  readonly text = this.copy.select('devices');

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

  errorMessage(code: string | undefined, fallback: string): string {
    if (!code) return fallback;
    const errors = this.text().errors as Readonly<Record<string, string | undefined>>;
    const message = Object.prototype.hasOwnProperty.call(errors, code) ? errors[code] : undefined;
    return typeof message === 'string' && message.length > 0 ? message : fallback;
  }
}
