import { Component, computed, inject, input } from '@angular/core';
import { Copy } from '../../platform/i18n/copy';
import { ThemeStore, type ThemeChoice } from '../../platform/theme-store';
import { Select } from '../../ui/select/select';
import type { SelectOption } from '../../ui/select/select.model';

@Component({
  selector: 'mr-theme-picker',
  imports: [Select],
  templateUrl: './theme-picker.html',
  styleUrl: './theme-picker.css',
})
export class ThemePicker {
  private readonly copy = inject(Copy);
  protected readonly themeStore = inject(ThemeStore);

  protected readonly text = this.copy.select('common');

  readonly size = input<'regular' | 'compact'>('compact');
  readonly ariaLabel = input<string | null>(null);

  protected readonly options = computed<readonly SelectOption<ThemeChoice>[]>(() => {
    const t = this.text();
    return [
      { value: 'system', label: t.theme.system },
      { value: 'light', label: t.theme.light },
      { value: 'dark', label: t.theme.dark },
    ];
  });

  protected onSelect(next: ThemeChoice | null): void {
    if (!next) return;
    this.themeStore.choose(next);
  }
}
