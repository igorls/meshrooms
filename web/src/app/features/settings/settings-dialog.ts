import { Component, computed, inject, signal } from '@angular/core';
import { ENTRY_CONTEXT } from '../../boot/entry-context';
import { DATA_PLANE, type RecentRoom } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';
import { ThemeStore } from '../../platform/theme-store';
import { PwaService } from '../../platform/pwa.service';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { Button } from '../../ui/button/button';
import { DIALOG_DATA, DIALOG_REF, type DialogRef, type DialogService } from '../../ui/dialog/dialog';
import { Icon } from '../../ui/icon/icon';
import type { IconName } from '../../ui/icon/icons';
import { openDesktopPairingDialog } from '../desktop-pairing/desktop-pairing-dialog';
import { DarkPalettePicker, LocalePicker, ThemePicker } from '../shell/shell';
import { AccountSection } from './account-section';
import { NotificationsPage } from './notifications-page';
import { SettingsHeader } from './settings-header';

/** What the person asked for on the way out: the desktop app's own dialog follows this one. */
type SettingsNext = 'desktop-app';

/** The pages of Settings. */
export type SettingsPage = 'general' | 'account' | 'notifications' | 'desktop';

interface SettingsNavItem {
  readonly value: SettingsPage;
  readonly label: string;
  readonly icon: IconName;
  readonly desktopOnly?: boolean;
}

/**
 * Opens Settings, on `page`. The `home` and `pairing` copy must be loaded. Choosing the desktop app closes this dialog
 * and opens that one, so only one dialog is ever on the page.
 */
export function openSettingsDialog(dialogs: DialogService, page?: SettingsPage): DialogRef<SettingsNext | undefined> {
  const ref = dialogs.open<SettingsDialog, SettingsPage | undefined, SettingsNext | undefined>(SettingsDialog, {
    data: page,
    size: 'mesh',
    presentation: 'sheet-compact',
    labelledBy: 'mr-settings-title',
  });
  void ref.afterClosed().then(next => {
    if (next === 'desktop-app') openDesktopPairingDialog(dialogs);
  });
  return ref;
}

/**
 * Settings, from the foot of the rail on every page, in a spacious two-column modal with a left navigation rail
 * (collapsing to a horizontal strip on phones).
 */
@Component({
  selector: 'mr-settings-dialog',
  imports: [Button, Icon, DarkPalettePicker, LocalePicker, ThemePicker, AccountSection, NotificationsPage, SettingsHeader],
  templateUrl: './settings-dialog.html',
  styleUrl: './settings-dialog.css',
})
export class SettingsDialog {
  private readonly ref = inject<DialogRef<SettingsNext | undefined>>(DIALOG_REF);
  private readonly plane = inject(DATA_PLANE);
  private readonly entry = inject(ENTRY_CONTEXT, { optional: true });
  private readonly copy = inject(Copy);
  private readonly rooms = inject(RoomsStore);
  protected readonly prefs = inject(PrefsStore);
  protected readonly pwa = inject(PwaService);
  protected readonly theme = inject(ThemeStore);
  protected readonly pairing = this.copy.select('pairing');

  protected readonly common = this.copy.select('common');
  protected readonly text = this.copy.select('home');
  protected readonly isLocal = this.plane.isLocal;

  /** The room service offers signing in with the BentoKit Account (the hosted site only). */
  protected readonly accountSignIn = computed(
    () => !this.isLocal && this.rooms.health()?.accountSignIn === true && Boolean(this.plane.account)
  );
  protected readonly showInstallApp = computed(
    () =>
      !this.isLocal &&
      !this.pwa.isStandalone() &&
      (this.pwa.canPromptInstall() || this.pwa.isIosInstallHint())
  );

  private readonly requestedPage = inject<SettingsPage | undefined>(DIALOG_DATA, { optional: true });
  protected readonly page = signal<SettingsPage>(
    this.requestedPage ?? (this.entry?.accountCallback && !this.isLocal ? 'account' : 'general')
  );

  protected readonly navItems = computed<readonly SettingsNavItem[]>(() => {
    const labels = this.text().settingsPages;
    const items: SettingsNavItem[] = [
      { value: 'general', label: labels.general, icon: 'settings' },
    ];
    if (this.accountSignIn()) {
      items.push({ value: 'account', label: labels.account, icon: 'shield' });
    }
    items.push({ value: 'notifications', label: labels.notifications, icon: 'bell' });
    if (!this.isLocal) {
      items.push({ value: 'desktop', label: labels.desktop, icon: 'devices', desktopOnly: true });
    }
    return items;
  });

  protected readonly activePage = computed<SettingsPage>(() => {
    const current = this.page();
    return this.navItems().some(item => item.value === current) ? current : 'general';
  });

  protected readonly activeHeading = computed(() => {
    const current = this.activePage();
    return this.navItems().find(item => item.value === current)?.label ?? this.text().settingsPages.general;
  });

  constructor() {
    this.refreshAccess();
  }

  protected selectPage(next: SettingsPage, pane: HTMLElement): void {
    if (next !== this.activePage()) pane.scrollTop = 0;
    this.page.set(next);
  }

  /** A sign-in may have brought room creation back: whoever shows the create form reads it from the room service's answer. */
  protected refreshAccess(): void {
    void this.rooms.refreshHealth().catch(() => undefined);
  }

  /** Vault unlock synced rooms onto this device: close Settings so the user lands directly in their room list. */
  protected onRoomsSynced(synced: readonly RecentRoom[]): void {
    this.refreshAccess();
    if (synced.length > 0) this.ref.close();
  }

  protected openDesktopApp(): void {
    this.ref.close('desktop-app');
  }

  protected installApp(): void {
    void this.pwa.promptInstall();
  }

  protected close(): void {
    this.ref.close();
  }
}
