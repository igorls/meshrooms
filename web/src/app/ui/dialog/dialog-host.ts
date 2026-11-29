import { Component, ViewContainerRef, input, signal, viewChild } from '@angular/core';
import { ModalDialog, type DialogPresentation, type DialogSize } from './modal-dialog';

@Component({
  selector: 'mr-dialog-host',
  imports: [ModalDialog],
  template: `<dialog mrDialog [open]="open()" [presentation]="presentation()" [size]="size()" [labelledBy]="labelledBy()" [describedBy]="describedBy()" (closed)="onClosed()"><ng-container #outlet /></dialog>`,
  styleUrl: './dialog-host.css',
})
export class DialogHost {
  readonly open = signal(true);
  readonly presentation = input<DialogPresentation>('sheet-compact');
  readonly size = input<DialogSize>('invite');
  readonly labelledBy = input<string | null>(null);
  readonly describedBy = input<string | null>(null);

  readonly outlet = viewChild.required('outlet', { read: ViewContainerRef });
  onCloseRequest: () => void = () => undefined;

  protected onClosed(): void {
    this.onCloseRequest();
  }
}
