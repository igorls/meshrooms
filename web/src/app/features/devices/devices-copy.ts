import { Injectable, computed, inject } from '@angular/core';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';

/** `over`'s strings laid on `base`, branch by branch: what `over` doesn't say stays as `base` has it. */
function overlay<T>(base: T, over: unknown): T {
  if (typeof over === 'string') return over as T;
  if (!over || typeof over !== 'object' || !base || typeof base !== 'object') return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(over)) {
    if (Object.prototype.hasOwnProperty.call(out, key)) out[key] = overlay(out[key], value);
  }
  return out as T;
}

@Injectable()
export class DevicesCopy {
  private readonly copy = inject(Copy);
  private readonly plane = inject(DATA_PLANE, { optional: true });
  private readonly catalog = this.copy.select('devices');

  readonly common = this.copy.select('common');
  /**
   * The page's words. On the desktop app's page the controller is this computer, not a browser: the catalog's `onApp`
   * says the lines that differ, and they replace the hosted site's here, so no screen has to ask which page it is on.
   */
  readonly text = computed(() => {
    const text = this.catalog();
    // Only a catalog that has loaded: before that `text` stands in for every key, and must stay as it is.
    const loaded = typeof text.onApp.page.subtitle === 'string';
    return loaded && this.plane?.control?.device ? overlay(text, text.onApp) : text;
  });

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
