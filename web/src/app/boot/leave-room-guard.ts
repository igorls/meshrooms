import { InjectionToken, inject } from '@angular/core';
import { CanDeactivateFn } from '@angular/router';
import { Copy } from '../platform/i18n/copy';
import { DialogService, type ConfirmDialogOptions } from '../ui/dialog/dialog';

export interface LeaveRoomCheck {
  hasUnsavedRoomWork?(): boolean;
  leaveConfirmOptions?(): ConfirmDialogOptions;
}

export const LEAVE_ROOM_CONFIRM_OPTIONS = new InjectionToken<ConfirmDialogOptions>(
  'LEAVE_ROOM_CONFIRM_OPTIONS'
);

export const leaveRoomGuard: CanDeactivateFn<LeaveRoomCheck | null | undefined> = async component => {
  const dirty = component?.hasUnsavedRoomWork?.() ?? false;
  if (!dirty) return true;

  const dialogs = inject(DialogService);
  const custom = component?.leaveConfirmOptions?.() ?? inject(LEAVE_ROOM_CONFIRM_OPTIONS, { optional: true });
  const common = inject(Copy).select('common')();

  const options: ConfirmDialogOptions = custom ?? {
    title: common.actions.confirm,
    message: common.actions.confirm,
    confirmLabel: common.actions.confirm,
    cancelLabel: common.actions.cancel,
    tone: 'danger',
  };

  return dialogs.confirm(options);
};
