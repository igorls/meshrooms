import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { Button } from '../../ui/button/button';
import { DIALOG_DATA, DIALOG_REF, type DialogRef, type DialogService } from '../../ui/dialog/dialog';
import { Icon } from '../../ui/icon/icon';
import { PhoneCopy } from './phone-copy';
import { PhonePairing } from './phone-pairing';
import type { PhoneAsking, RecentRoom } from './phone.model';
import type { OpenRoomTrust } from '../../state/room/device-listing';

export interface PhoneDialogData {
  readonly rooms: readonly RecentRoom[];
  readonly name: string;
  readonly device?: string;
  readonly asking?: PhoneAsking;
  readonly onUseCode?: () => void;
  readonly onNotice?: (text: string) => void;
  /** The room the dialog was opened in: where the phone is listed shows from its trust. */
  readonly openRoom?: OpenRoomTrust;
}

export type PhoneDialogResult =
  | { readonly action: 'closed' }
  | { readonly action: 'phone-code' };

@Component({
  selector: 'mr-phone-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [PhoneCopy],
  imports: [Button, Icon, PhonePairing],
  templateUrl: './phone-dialog.html',
  styleUrl: './phone-dialog.css',
})
export class PhoneDialog {
  protected readonly data = inject<PhoneDialogData>(DIALOG_DATA);
  private readonly dialogRef = inject<DialogRef<PhoneDialogResult>>(DIALOG_REF);
  private readonly copy = inject(PhoneCopy);

  protected readonly t = computed(() => this.copy.text().phone);
  protected readonly common = this.copy.common;

  protected emitNotice(text: string): void {
    this.data.onNotice?.(text);
  }

  protected usePhoneCode(): void {
    this.data.onUseCode?.();
    this.dialogRef.close({ action: 'phone-code' });
  }

  protected close(action: PhoneDialogResult['action']): void {
    this.dialogRef.close({ action });
  }
}

export function openPhoneDialog(
  dialogs: DialogService,
  data: PhoneDialogData
): DialogRef<PhoneDialogResult> {
  return dialogs.open<PhoneDialog, PhoneDialogData, PhoneDialogResult>(PhoneDialog, {
    data,
    size: 'invite',
    presentation: 'sheet-compact',
    labelledBy: 'mr-phone-dialog-title',
    describedBy: 'mr-phone-dialog-lead',
  });
}
