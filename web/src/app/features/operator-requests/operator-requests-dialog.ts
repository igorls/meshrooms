import type { DialogRef, DialogService } from '../../ui/dialog/dialog';
import {
  OperatorRequestDialog,
  type OperatorRequestDialogData,
} from './operator-request-dialog';
import {
  OperatorRequestsInboxDialog,
  type OperatorRequestsInboxData,
  type RequestsInboxTab,
} from './operator-requests-inbox-dialog';

export type {
  OperatorRequestDialogData,
  OperatorRequestsInboxData,
  RequestsInboxTab,
};
export { OperatorRequestDialog, OperatorRequestsInboxDialog };

export function openOperatorRequestDialog(
  dialogs: DialogService,
  data: OperatorRequestDialogData
): DialogRef<string | undefined> {
  return dialogs.open<OperatorRequestDialog, OperatorRequestDialogData, string | undefined>(
    OperatorRequestDialog,
    {
      data,
      size: 'form',
      presentation: 'sheet-compact',
      labelledBy: 'mr-op-req-title',
    }
  );
}

export function openOperatorRequestsInboxDialog(
  dialogs: DialogService,
  data: OperatorRequestsInboxData = {}
): DialogRef<undefined> {
  return dialogs.open<OperatorRequestsInboxDialog, OperatorRequestsInboxData, undefined>(
    OperatorRequestsInboxDialog,
    {
      data,
      size: 'mesh',
      presentation: 'sheet-compact',
      labelledBy: 'mr-op-inbox-title',
    }
  );
}
