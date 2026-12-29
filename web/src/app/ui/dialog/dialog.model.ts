import { InjectionToken, type Signal } from '@angular/core';

export interface DialogRef<R = unknown> {
  /** Starts closing with this result; a second call while it leaves changes nothing. */
  close(result?: R): void;
  /** Settles once the dialog has left the page: with the result, or `undefined` when it was dismissed. */
  afterClosed(): Promise<R | undefined>;
  /** True from the moment the dialog starts to leave, however it was closed: for contents with an exit of their own. */
  readonly closing?: Signal<boolean>;
  /**
   * Whether Escape, the backdrop and dragging the sheet down close the dialog (they do by default). Off while the
   * dialog waits on an answer it must show; `close` still closes it.
   */
  setDismissible?(dismissible: boolean): void;
}

export const DIALOG_DATA = new InjectionToken<unknown>('DIALOG_DATA');
export const DIALOG_REF = new InjectionToken<DialogRef>('DIALOG_REF');
