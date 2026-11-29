import { Component, computed, inject, input, signal } from '@angular/core';
import { Copy } from '../../platform/i18n/copy';
import { readLocalePref } from '../../state/prefs/locale-pref';
import { LocaleStore } from '../../state/prefs/locale-store';
import { Select } from '../../ui/select/select';
import type { SelectOption } from '../../ui/select/select.model';

@Component({
  selector: 'mr-locale-picker',
  imports: [Select],
  templateUrl: './locale-picker.html',
  styleUrl: './locale-picker.css',
})
export class LocalePicker {
  private readonly copy = inject(Copy);
  private readonly localeStore = inject(LocaleStore);

  protected readonly text = this.copy.select('common');

  readonly size = input<'regular' | 'compact'>('compact');
  readonly ariaLabel = input<string | null>(null);

  protected readonly selected = signal(readLocalePref() ?? 'browser');

  protected readonly options = computed<readonly SelectOption[]>(() => {
    const t = this.text();
    return [
      { value: 'browser', label: t.locale.browserDefault },
      { value: 'en', label: t.locale.english },
      { value: 'pt-BR', label: t.locale.ptBr },
    ];
  });

  protected async onSelect(next: string | null): Promise<void> {
    if (!next || next === this.selected()) return;
    const prev = this.selected();
    this.selected.set(next);
    const ok = await this.localeStore.choose(next);
    if (!ok) {
      this.selected.set(prev);
    }
  }
}
