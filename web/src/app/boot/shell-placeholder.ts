import { CdkConnectedOverlay } from '@angular/cdk/overlay';
import { Component, inject, signal, viewChild } from '@angular/core';
import { ENTRY_CONTEXT } from './entry-context';
import { LoadFailure } from './load-failure';
import { Copy } from '../platform/i18n/copy';
import { ThemeStore, type ThemeChoice } from '../platform/theme-store';
import { LocaleStore } from '../state/prefs/locale-store';
import { Button } from '../ui/button/button';
import { DialogService } from '../ui/dialog/dialog';
import { Icon } from '../ui/icon/icon';
import { MenuEntry } from '../ui/menu/menu-entry';
import { MenuOpener } from '../ui/menu/menu-opener';
import { MenuPanel } from '../ui/menu/menu-panel';
import { Notice } from '../ui/notice/notice';
import { Select } from '../ui/select/select';
import type { SelectOption } from '../ui/select/select.model';

@Component({
  selector: 'mr-shell-placeholder',
  imports: [CdkConnectedOverlay, Button, Icon, Notice, MenuOpener, MenuPanel, MenuEntry, Select],
  templateUrl: './shell-placeholder.html',
  styleUrl: './shell-placeholder.css',
})
export class AppShellPlaceholder {
  private readonly copy = inject(Copy);
  private readonly dialogs = inject(DialogService);
  protected readonly entry = inject(ENTRY_CONTEXT, { optional: true });
  protected readonly failure = inject(LoadFailure);
  protected readonly localeStore = inject(LocaleStore);
  protected readonly themeStore = inject(ThemeStore);

  protected readonly actionsMenu = viewChild(MenuPanel<string>);

  protected readonly text = this.copy.select('common');
  protected readonly lastMenuPick = signal<string | null>(null);
  protected readonly lastConfirm = signal<boolean | null>(null);

  protected onMenuPick(value: unknown): void {
    this.lastMenuPick.set(typeof value === 'string' ? value : null);
  }

  protected readonly localeOptions = (): readonly SelectOption[] => {
    const t = this.text();
    return [
      { value: 'browser', label: t.locale.browserDefault },
      { value: 'en', label: t.locale.english },
      { value: 'pt-BR', label: t.locale.ptBr },
    ];
  };

  protected readonly themeOptions = (): readonly SelectOption<ThemeChoice>[] => {
    const t = this.text();
    return [
      { value: 'system', label: t.theme.system },
      { value: 'light', label: t.theme.light },
      { value: 'dark', label: t.theme.dark },
    ];
  };

  protected readonly selectedLocale = signal('browser');

  protected onLocaleChange(next: string | null): void {
    if (!next) return;
    this.selectedLocale.set(next);
    void this.localeStore.choose(next);
  }

  protected onThemeChange(next: ThemeChoice | null): void {
    if (!next) return;
    this.themeStore.choose(next);
  }

  protected async openConfirm(): Promise<void> {
    const t = this.text();
    const ok = await this.dialogs.confirm({
      title: t.appName,
      message: t.notices.updateAvailable,
      confirmLabel: t.actions.confirm,
      cancelLabel: t.actions.cancel,
    });
    this.lastConfirm.set(ok);
  }

  protected reload(): void {
    this.failure.reload();
  }
}
