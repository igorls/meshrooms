import { Component, DestroyRef, ElementRef, effect, inject, input, model, output } from '@angular/core';
import { FocusReturn } from '../../platform/focus-return';

export type DialogPresentation = 'dialog' | 'sheet-compact';
export type DialogSize = 'confirm' | 'invite' | 'mesh' | 'viewer';

@Component({
  selector: 'dialog[mrDialog]',
  templateUrl: './modal-dialog.html',
  styleUrl: './modal-dialog.css',
  host: {
    '[class]': 'hostClass()',
    '[attr.aria-labelledby]': 'labelledBy()',
    '[attr.aria-describedby]': 'describedBy()',
    '(cancel)': 'onCancel($event)',
    '(click)': 'onBackdropClick($event)',
    '(close)': 'onNativeClose()',
  },
})
export class ModalDialog {
  private readonly el = inject<ElementRef<HTMLDialogElement>>(ElementRef);
  private readonly focusReturn = inject(FocusReturn);
  private readonly destroyRef = inject(DestroyRef);

  readonly open = model<boolean>(false);
  readonly presentation = input<DialogPresentation>('sheet-compact');
  readonly size = input<DialogSize>('invite');
  readonly labelledBy = input<string | null>(null);
  readonly describedBy = input<string | null>(null);
  readonly closed = output();

  private restoreFocus: (() => void) | null = null;
  private isShown = false;

  protected hostClass(): string {
    return `mr-dialog mr-dialog--${this.presentation()} mr-dialog--${this.size()}`;
  }

  constructor() {
    effect(() => {
      const wantOpen = this.open();
      const dialog = this.el.nativeElement;
      if (wantOpen && !this.isShown) {
        this.restoreFocus = this.focusReturn.capture();
        this.isShown = true;
        if (!dialog.open) {
          dialog.showModal();
        }
      } else if (!wantOpen && this.isShown) {
        this.isShown = false;
        if (dialog.open) {
          dialog.close();
        }
        this.restoreFocus?.();
        this.restoreFocus = null;
      }
    });

    this.destroyRef.onDestroy(() => {
      if (this.isShown) {
        this.isShown = false;
        const dialog = this.el.nativeElement;
        if (dialog.open) {
          dialog.close();
        }
        this.restoreFocus?.();
        this.restoreFocus = null;
      }
    });
  }

  protected onCancel(event: Event): void {
    event.preventDefault();
    this.open.set(false);
    this.closed.emit();
  }

  protected onBackdropClick(event: MouseEvent): void {
    if (event.target === this.el.nativeElement) {
      this.open.set(false);
      this.closed.emit();
    }
  }

  protected onNativeClose(): void {
    if (this.isShown) {
      this.isShown = false;
      this.open.set(false);
      this.restoreFocus?.();
      this.restoreFocus = null;
      this.closed.emit();
    }
  }
}
