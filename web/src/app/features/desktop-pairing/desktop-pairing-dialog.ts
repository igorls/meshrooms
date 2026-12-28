import { DOCUMENT } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { DOWNLOAD_URL, desktopPlatform, type DesktopDownload } from '@domain/browser/desktop-join';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { Button } from '../../ui/button/button';
import { CodeDisplay } from '../../ui/code-display/code-display';
import { CopyField } from '../../ui/copy-field/copy-field';
import { DIALOG_DATA, DIALOG_REF, type DialogRef, type DialogService } from '../../ui/dialog/dialog';
import { Disclosure } from '../../ui/disclosure/disclosure';
import { Icon } from '../../ui/icon/icon';
import { Notice } from '../../ui/notice/notice';
import type { OpenRoomTrust } from '../../state/room/device-listing';
import { DesktopPairing } from './desktop-pairing';
import { DesktopPairingCopy } from './desktop-pairing-copy';
import { installerCheck } from './installer-check';

/**
 * Why the dialog opened, when it isn't simply asked for: `needs-key`, Add to desktop app in a browser paired before sync
 * keys; `no-answer`, Add to desktop app that the app never answered (closed, too old, or unpaired since).
 */
export type DesktopPairingDialogData = {
  readonly reason?: 'needs-key' | 'no-answer';
  /** The room the dialog was opened in: where the app is listed shows from its trust. */
  readonly openRoom?: OpenRoomTrust;
};

export function openDesktopPairingDialog(dialogs: DialogService, data: DesktopPairingDialogData = {}): DialogRef {
  return dialogs.open<DesktopPairingDialog, DesktopPairingDialogData>(DesktopPairingDialog, {
    data,
    size: 'invite',
    presentation: 'sheet-compact',
    labelledBy: 'mr-desktop-app-title',
    describedBy: 'mr-desktop-app-lead',
  });
}

/**
 * The desktop app, the way to use Meshrooms (internal/docs/design/desktop-first.md): why, the installer for this
 * computer (from the room service's own update manifests), and pairing this browser with it, all in one place. A
 * browser already paired with a sync key is told how rooms reach the app, and can pair again.
 */
@Component({
  selector: 'mr-desktop-pairing-dialog',
  imports: [Button, CodeDisplay, CopyField, Disclosure, Icon, Notice, DesktopPairing],
  providers: [DesktopPairingCopy],
  templateUrl: './desktop-pairing-dialog.html',
  styleUrl: './desktop-pairing-dialog.css',
})
export class DesktopPairingDialog {
  private readonly ref = inject<DialogRef>(DIALOG_REF);
  private readonly data = inject<DesktopPairingDialogData | undefined>(DIALOG_DATA, { optional: true });
  private readonly doc = inject(DOCUMENT);
  private readonly prefs = inject(PrefsStore);
  protected readonly rooms = inject(RoomsStore);
  private readonly copy = inject(DesktopPairingCopy);

  protected readonly t = computed(() => this.copy.text().desktopApp);
  protected readonly reason = this.data?.reason;
  protected readonly openRoom = this.data?.openRoom;
  /** Paired, with a sync key of this browser's own device: rooms reach the app with one press. */
  protected readonly ready = computed(() => {
    const sync = this.prefs.desktopSync();
    return this.prefs.paired() && !!sync && sync.device === this.rooms.deviceId();
  });
  /** The pairing shows unless this browser is ready and nothing went wrong; once shown it stays, through its outcome. */
  protected readonly pairing = signal(!this.ready() || !!this.reason);
  protected readonly platform = desktopPlatform(this.doc.defaultView?.navigator);
  protected readonly otherDownloads = DOWNLOAD_URL;

  /** Prebuilt desktop installers are paused for now, even when older updater manifests still exist; point to source builds. */
  protected readonly offers = computed<readonly { readonly key: string; readonly label: string; readonly url: string; readonly installer: DesktopDownload | null }[]>(() => {
    const t = this.t();
    const windows = { key: 'windows', label: t.downloadWindows, url: this.copy.windowsBuildUrl(), installer: null };
    const mac = { key: 'mac', label: t.downloadMac, url: DOWNLOAD_URL, installer: null };
    return this.platform === 'mac' ? [mac, windows] : [windows, mac];
  });
  protected readonly macInstaller = computed(() => this.offers().find(offer => offer.key === 'mac')?.installer ?? null);

  /**
   * How to check each installer offered (#404), in the offers' order and each with its own version: its published
   * SHA-256, a command that compares the downloaded file with it, and its release's SHA256SUMS.txt. An installer whose
   * manifest published neither has no entry; with none, the section is left out.
   */
  protected readonly checks = computed(() =>
    this.offers()
      .flatMap(({ key, installer }) => installer ? [{ key, ...installer }] : [])
      .filter(offer => offer.sha256 || offer.checksumsUrl)
      .map(offer => ({
        key: offer.key,
        version: offer.version,
        sha256: offer.sha256,
        checksumsUrl: offer.checksumsUrl,
        run: installerCheck(offer),
      }))
  );

  protected format(template: string, params: Record<string, string | number>): string {
    return this.copy.format(template, params);
  }

  protected close(): void {
    this.ref.close();
  }
}
