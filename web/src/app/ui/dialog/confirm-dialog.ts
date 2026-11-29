import { Component, ElementRef, afterNextRender, inject, viewChild } from '@angular/core';
import { Copy } from '../../platform/i18n/copy';
import { Button } from '../button/button';
import { DIALOG_DATA, DIALOG_REF, type DialogRef } from './dialog.model';

export interface ConfirmDialogOptions {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly tone?: 'default' | 'danger';
}

@Component({
  selector: 'mr-confirm-dialog',
  imports: [Button],
  templateUrl: './confirm-dialog.html',
  styleUrl: './confirm-dialog.css',
})
export class ConfirmDialog {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('common');
  protected readonly data = inject<ConfirmDialogOptions>(DIALOG_DATA);
  private readonly ref = inject<DialogRef<boolean>>(DIALOG_REF);

  private readonly cancelBtn = viewChild<ElementRef<HTMLButtonElement>>('cancelBtn');

  constructor() {
    afterNextRender(() => {
      this.cancelBtn()?.nativeElement.focus({ preventScroll: true });
    });
  }

  protected confirm(): void {
    this.ref.close(true);
  }

  protected cancel(): void {
    this.ref.close(false);
  }
}
