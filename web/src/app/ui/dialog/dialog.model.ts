import { InjectionToken } from '@angular/core';

export interface DialogRef<R = unknown> {
  close(result?: R): void;
  afterClosed(): Promise<R | undefined>;
}

export const DIALOG_DATA = new InjectionToken<unknown>('DIALOG_DATA');
export const DIALOG_REF = new InjectionToken<DialogRef>('DIALOG_REF');
