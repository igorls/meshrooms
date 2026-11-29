import { DOCUMENT } from '@angular/common';
import {
  ApplicationRef,
  EnvironmentInjector,
  Injector,
  Service,
  Type,
  createComponent,
  inject,
} from '@angular/core';
import { ConfirmDialog, type ConfirmDialogOptions } from './confirm-dialog';
import { DialogHost } from './dialog-host';
import { DIALOG_DATA, DIALOG_REF, type DialogRef } from './dialog.model';
import type { DialogPresentation, DialogSize } from './modal-dialog';

export type { DialogRef } from './dialog.model';
export { DIALOG_DATA, DIALOG_REF } from './dialog.model';
export type { ConfirmDialogOptions } from './confirm-dialog';

export interface DialogOpenOptions<D = unknown> {
  readonly data?: D;
  readonly presentation?: DialogPresentation;
  readonly size?: DialogSize;
  readonly labelledBy?: string | null;
  readonly describedBy?: string | null;
}

@Service()
export class DialogService {
  private readonly appRef = inject(ApplicationRef);
  private readonly envInjector = inject(EnvironmentInjector);
  private readonly injector = inject(Injector);
  private readonly doc = inject(DOCUMENT);

  open<C, D = unknown, R = unknown>(
    component: Type<C>,
    options: DialogOpenOptions<D> = {}
  ): DialogRef<R> {
    let resolveClosed!: (value: R | undefined) => void;
    const closedPromise = new Promise<R | undefined>(resolve => {
      resolveClosed = resolve;
    });

    let settled = false;
    const hostRef = createComponent(DialogHost, {
      environmentInjector: this.envInjector,
      elementInjector: this.injector,
    });

    if (options.presentation) hostRef.setInput('presentation', options.presentation);
    if (options.size) hostRef.setInput('size', options.size);
    if (options.labelledBy !== undefined) hostRef.setInput('labelledBy', options.labelledBy);
    if (options.describedBy !== undefined) hostRef.setInput('describedBy', options.describedBy);

    const finalize = (result?: R) => {
      if (settled) return;
      settled = true;
      hostRef.instance.open.set(false);
      hostRef.changeDetectorRef.detectChanges();
      this.appRef.detachView(hostRef.hostView);
      hostRef.destroy();
      resolveClosed(result);
    };

    const dialogRef: DialogRef<R> = {
      close: (result?: R) => {
        finalize(result);
      },
      afterClosed: () => closedPromise,
    };

    hostRef.instance.onCloseRequest = () => {
      finalize(undefined);
    };

    this.appRef.attachView(hostRef.hostView);
    this.doc.body.appendChild(hostRef.location.nativeElement);
    hostRef.changeDetectorRef.detectChanges();

    const childInjector = Injector.create({
      parent: this.injector,
      providers: [
        { provide: DIALOG_DATA, useValue: options.data },
        { provide: DIALOG_REF, useValue: dialogRef },
      ],
    });

    const contentRef = hostRef.instance.outlet().createComponent(component, {
      injector: childInjector,
    });
    contentRef.changeDetectorRef.detectChanges();

    return dialogRef;
  }

  async confirm(options: ConfirmDialogOptions): Promise<boolean> {
    const ref = this.open<ConfirmDialog, ConfirmDialogOptions, boolean>(ConfirmDialog, {
      data: options,
      size: 'confirm',
      presentation: 'sheet-compact',
      labelledBy: 'mr-confirm-title',
      describedBy: 'mr-confirm-body',
    });
    const result = await ref.afterClosed();
    return result === true;
  }
}
