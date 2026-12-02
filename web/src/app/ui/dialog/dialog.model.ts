import { InjectionToken } from '@angular/core';

export interface DialogRef<R = unknown> {
  /** Starts closing with this result; a second call while it leaves changes nothing. */
  close(result?: R): void;
  /** Settles once the dialog has left the page: with the result, or `undefined` when it was dismissed. */
  afterClosed(): Promise<R | undefined>;
}

export const DIALOG_DATA = new InjectionToken<unknown>('DIALOG_DATA');
export const DIALOG_REF = new InjectionToken<DialogRef>('DIALOG_REF');
