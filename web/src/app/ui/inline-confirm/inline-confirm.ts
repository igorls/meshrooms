import { Component, ElementRef, afterNextRender, inject, input, output, viewChild } from '@angular/core';
import { Copy } from '../../platform/i18n/copy';
import { FocusReturn } from '../../platform/focus-return';
import { Button } from '../button/button';

@Component({
  selector: 'mr-inline-confirm',
  imports: [Button],
  templateUrl: './inline-confirm.html',
  styleUrl: './inline-confirm.css',
  host: {
    role: 'group',
    '[attr.aria-label]': 'message()',
    '(keydown.escape)': 'onCancel($event)',
  },
})
export class InlineConfirm {
  private readonly copy = inject(Copy);
  private readonly focusReturn = inject(FocusReturn);
  private readonly restoreFocus = this.focusReturn.capture();

  protected readonly text = this.copy.select('common');
  private readonly cancelBtn = viewChild<ElementRef<HTMLButtonElement>>('cancelBtn');

  readonly message = input.required<string>();
  readonly confirmLabel = input<string | null>(null);
  readonly cancelLabel = input<string | null>(null);
  readonly busy = input<boolean>(false);
  readonly tone = input<'default' | 'danger'>('danger');

  readonly confirmed = output();
  readonly cancelled = output();

  constructor() {
    afterNextRender(() => {
      this.cancelBtn()?.nativeElement.focus({ preventScroll: true });
    });
  }

  protected onConfirm(): void {
    this.restoreFocus();
    this.confirmed.emit();
  }

  protected onCancel(event?: Event): void {
    event?.stopPropagation();
    this.restoreFocus();
    this.cancelled.emit();
  }
}
