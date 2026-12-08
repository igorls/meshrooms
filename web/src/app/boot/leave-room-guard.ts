import { InjectionToken, Injector, inject } from '@angular/core';
import { CanDeactivateFn } from '@angular/router';
import { Copy } from '../platform/i18n/copy';
import type { ConfirmDialogOptions } from '../ui/dialog/dialog';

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

  // The dialog is loaded only when there is something to ask, so it stays out of the first download.
  const injector = inject(Injector);
  const custom = component?.leaveConfirmOptions?.() ?? inject(LEAVE_ROOM_CONFIRM_OPTIONS, { optional: true });
  const common = inject(Copy).select('common')();

  const options: ConfirmDialogOptions = custom ?? {
    title: common.actions.confirm,
    message: common.actions.confirm,
    confirmLabel: common.actions.confirm,
    cancelLabel: common.actions.cancel,
    tone: 'danger',
  };

  const { DialogService } = await import('../ui/dialog/dialog');
  return injector.get(DialogService).confirm(options);
};
