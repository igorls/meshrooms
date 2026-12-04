import { Component, computed, inject } from '@angular/core';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';
import { PwaService } from '../../platform/pwa.service';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { Button } from '../../ui/button/button';
import { DIALOG_REF, type DialogRef, type DialogService } from '../../ui/dialog/dialog';
import { Icon } from '../../ui/icon/icon';
import { openDesktopPairingDialog } from '../desktop-pairing/desktop-pairing-dialog';
import { LocalePicker, ThemePicker } from '../shell/shell';
import { AccountSection } from './account-section';

/** What the person asked for on the way out: the desktop app's own dialog follows this one. */
type SettingsNext = 'desktop-app';

/**
 * Opens Settings. The `home` and `pairing` copy must be loaded. Choosing the desktop app closes this dialog and opens
 * that one, so only one dialog is ever on the page.
 */
export function openSettingsDialog(dialogs: DialogService): DialogRef<SettingsNext | undefined> {
  const ref = dialogs.open<SettingsDialog, undefined, SettingsNext | undefined>(SettingsDialog, {
    size: 'form',
    presentation: 'sheet-compact',
    labelledBy: 'mr-settings-title',
  });
  void ref.afterClosed().then(next => {
    if (next === 'desktop-app') openDesktopPairingDialog(dialogs);
  });
  return ref;
}

/**
 * Settings, from the foot of the rail on every page: this browser's language and appearance and, on the hosted site,
 * the desktop app and the BentoKit Account. None of it is needed to start a room, so none of it is on the rooms page.
 */
@Component({
  selector: 'mr-settings-dialog',
  imports: [Button, Icon, LocalePicker, ThemePicker, AccountSection],
  templateUrl: './settings-dialog.html',
  styleUrl: './settings-dialog.css',
})
export class SettingsDialog {
  private readonly ref = inject<DialogRef<SettingsNext | undefined>>(DIALOG_REF);
  private readonly plane = inject(DATA_PLANE);
  private readonly copy = inject(Copy);
  private readonly rooms = inject(RoomsStore);
  protected readonly prefs = inject(PrefsStore);
  protected readonly pwa = inject(PwaService);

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

  constructor() {
    this.refreshAccess();
  }

  /** A sign-in may have brought room creation back: whoever shows the create form reads it from the room service's answer. */
  protected refreshAccess(): void {
    void this.rooms.refreshHealth().catch(() => undefined);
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
