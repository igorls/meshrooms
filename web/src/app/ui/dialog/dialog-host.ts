import { Component, ViewContainerRef, input, signal, viewChild } from '@angular/core';
import { ModalDialog, type DialogPresentation, type DialogRole, type DialogSize } from './modal-dialog';

@Component({
  selector: 'mr-dialog-host',
  imports: [ModalDialog],
  template: `<dialog mrDialog [(open)]="open" [presentation]="presentation()" [size]="size()" [role]="role()" [labelledBy]="labelledBy()" [describedBy]="describedBy()" [dismissible]="dismissible()" (closed)="onClosed()"><ng-container #outlet /></dialog>`,
  styleUrl: './dialog-host.css',
})
export class DialogHost {
  readonly open = signal(true);
  readonly dismissible = signal(true);
  readonly presentation = input<DialogPresentation>('sheet-compact');
  readonly size = input<DialogSize>('invite');
  readonly role = input<DialogRole>('dialog');
  readonly labelledBy = input<string | null>(null);
  readonly describedBy = input<string | null>(null);

  readonly outlet = viewChild.required('outlet', { read: ViewContainerRef });
  /** Called once the dialog has left the page, however it was closed. */
  onExited: () => void = () => undefined;

  protected onClosed(): void {
    this.onExited();
  }
}
