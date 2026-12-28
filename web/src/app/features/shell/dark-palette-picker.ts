import { Component, computed, inject, input } from '@angular/core';
import { Copy } from '../../platform/i18n/copy';
import { ThemeStore, type DarkPalette } from '../../platform/theme-store';
import { Select } from '../../ui/select/select';
import type { SelectOption } from '../../ui/select/select.model';

/** Picks which palette the app wears when it is dark; light mode is unaffected. */
@Component({
  selector: 'mr-dark-palette-picker',
  imports: [Select],
  templateUrl: './dark-palette-picker.html',
  styleUrl: './dark-palette-picker.css',
})
export class DarkPalettePicker {
  private readonly copy = inject(Copy);
  protected readonly themeStore = inject(ThemeStore);

  protected readonly text = this.copy.select('common');

  readonly size = input<'regular' | 'compact'>('compact');

  protected readonly options = computed<readonly SelectOption<DarkPalette>[]>(() => {
    const t = this.text().theme.darkPalette;
    return [
      { value: 'navy', label: t.navy },
      { value: 'graphite', label: t.graphite },
    ];
  });

  protected onSelect(next: DarkPalette | null): void {
    if (!next) return;
    this.themeStore.chooseDarkPalette(next);
  }
}
