import { DOCUMENT } from '@angular/common';
import {
  ApplicationRef,
  EnvironmentInjector,
  Injector,
  Service,
  Type,
  computed,
  createComponent,
  inject,
} from '@angular/core';
import { ConfirmDialog, type ConfirmDialogOptions } from './confirm-dialog';
import { DialogHost } from './dialog-host';
import { DIALOG_DATA, DIALOG_REF, type DialogRef } from './dialog.model';
import type { DialogPresentation, DialogRole, DialogSize } from './modal-dialog';

export type { DialogRef } from './dialog.model';
export { DIALOG_DATA, DIALOG_REF } from './dialog.model';
export type { ConfirmDialogOptions } from './confirm-dialog';

export interface DialogOpenOptions<D = unknown> {
  readonly data?: D;
  /** `sheet-compact` (the default) is a bottom sheet on phone widths; `dialog` stays centred at every width. */
  readonly presentation?: DialogPresentation;
  readonly size?: DialogSize;
  /** `alertdialog` for a question that must be answered first. */
  readonly role?: DialogRole;
  /** The id of the dialog's title: every dialog names itself. */
  readonly labelledBy?: string | null;
  readonly describedBy?: string | null;
  /** Where the content finds its services, when it needs those of the page that opens it (a room's stores, say). */
  readonly injector?: Injector;
}

/**
 * Opens a component as a modal dialog. Closing (by `DialogRef.close`, Escape, a press on the backdrop, or a sheet
 * dragged down) plays the exit first: `afterClosed` settles once the dialog has left the page and focus is back on
 * what opened it.
 */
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

    const hostRef = createComponent(DialogHost, {
      environmentInjector: this.envInjector,
      elementInjector: this.injector,
    });

    if (options.presentation) hostRef.setInput('presentation', options.presentation);
    if (options.size) hostRef.setInput('size', options.size);
    if (options.role) hostRef.setInput('role', options.role);
    if (options.labelledBy !== undefined) hostRef.setInput('labelledBy', options.labelledBy);
    if (options.describedBy !== undefined) hostRef.setInput('describedBy', options.describedBy);

    let result: R | undefined;
    let closing = false;
    let gone = false;

    const dialogRef: DialogRef<R> = {
      close: (value?: R) => {
        if (closing || gone) return;
        closing = true;
        result = value;
        hostRef.instance.open.set(false);
        hostRef.changeDetectorRef.detectChanges();
      },
      afterClosed: () => closedPromise,
      closing: computed(() => !hostRef.instance.open()),
      setDismissible: (dismissible: boolean) => {
        if (gone) return;
        hostRef.instance.dismissible.set(dismissible);
        hostRef.changeDetectorRef.detectChanges();
      },
    };

    hostRef.instance.onExited = () => {
      if (gone) return;
      gone = true;
      this.appRef.detachView(hostRef.hostView);
      hostRef.destroy();
      resolveClosed(result);
    };

    this.appRef.attachView(hostRef.hostView);
    this.doc.body.appendChild(hostRef.location.nativeElement);
    hostRef.changeDetectorRef.detectChanges();

    const childInjector = Injector.create({
      parent: options.injector ?? this.injector,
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
      role: 'alertdialog',
      labelledBy: 'mr-confirm-title',
      describedBy: 'mr-confirm-body',
    });
    const result = await ref.afterClosed();
    return result === true;
  }
}
