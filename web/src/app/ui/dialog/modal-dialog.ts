import {
  Component,
  DestroyRef,
  ElementRef,
  effect,
  inject,
  input,
  model,
  output,
  untracked,
  viewChild,
} from '@angular/core';
import { FocusReturn } from '../../platform/focus-return';
import { Transitions } from '../../platform/transitions';
import { VisualViewport } from '../../platform/visual-viewport';

/** `sheet-compact` is a centred dialog that becomes a bottom sheet on phone widths; `dialog` stays centred. */
export type DialogPresentation = 'dialog' | 'sheet-compact';
export type DialogSize = 'confirm' | 'form' | 'invite' | 'mesh' | 'viewer';
/** `alertdialog` is for a question that must be answered before anything else (a confirmation). */
export type DialogRole = 'dialog' | 'alertdialog';

/** A sheet let go past this share of its height, or flicked down faster than this, closes; otherwise it settles back. */
const DISMISS_DISTANCE = 0.3;
const DISMISS_VELOCITY = 0.5;
const FLICK_MIN_PX = 16;
/** A finger that rested this long before letting go was holding the sheet, not flicking it. */
const FLICK_REST_MS = 80;

interface SheetDrag {
  readonly pointer: number;
  readonly startY: number;
  readonly height: number;
  lastY: number;
  lastTime: number;
  /** Pixels per millisecond, positive downwards. */
  velocity: number;
}

/**
 * The one modal surface: a native `<dialog>` in the top layer (the page behind is inert, focus stays inside, Escape
 * closes). It rises in and leaves faster than it came; on phone widths a `sheet-compact` dialog is a bottom sheet that
 * slides up, sits above the keyboard, and can be dragged down by its grabber. It leaves the page only once its exit
 * has finished, which is when `closed` fires.
 */
@Component({
  selector: 'dialog[mrDialog]',
  templateUrl: './modal-dialog.html',
  styleUrl: './modal-dialog.css',
  host: {
    '[class]': 'hostClass()',
    '[attr.role]': 'role() === "alertdialog" ? "alertdialog" : null',
    '[attr.aria-labelledby]': 'labelledBy()',
    '[attr.aria-describedby]': 'describedBy()',
    '(cancel)': 'onCancel($event)',
    '(pointerdown)': 'onPress($event)',
    '(click)': 'onBackdropClick($event)',
    '(close)': 'onNativeClose()',
  },
})
export class ModalDialog {
  private readonly el = inject<ElementRef<HTMLDialogElement>>(ElementRef);
  private readonly focusReturn = inject(FocusReturn);
  private readonly transitions = inject(Transitions);
  private readonly viewport = inject(VisualViewport);
  private readonly destroyRef = inject(DestroyRef);

  readonly open = model<boolean>(false);
  readonly presentation = input<DialogPresentation>('sheet-compact');
  readonly size = input<DialogSize>('invite');
  readonly role = input<DialogRole>('dialog');
  readonly labelledBy = input<string | null>(null);
  readonly describedBy = input<string | null>(null);
  /** False while the dialog waits on an answer it must show: Escape, the backdrop and a dragged sheet leave it open. */
  readonly dismissible = input<boolean>(true);
  /** The dialog has left the page: its exit finished and focus is back where it was. */
  readonly closed = output();

  /** The surface that moves: the dialog itself only fades, so its box is where it rests from the first frame. */
  private readonly panel = viewChild.required<ElementRef<HTMLElement>>('panel');

  private restoreFocus: (() => void) | null = null;
  private detachViewport: (() => void) | null = null;
  private cancelExit: (() => void) | null = null;
  private phase: 'closed' | 'open' | 'closing' = 'closed';
  /** Whether the press that ends in a click began on the backdrop: a text selection dragged out of the panel did not. */
  private pressedBackdrop = false;
  private drag: SheetDrag | null = null;

  protected hostClass(): string {
    return `mr-dialog mr-dialog--${this.presentation()} mr-dialog--${this.size()}`;
  }

  constructor() {
    effect(() => {
      const wantOpen = this.open();
      untracked(() => {
        if (wantOpen) this.show();
        else this.leave();
      });
    });

    this.destroyRef.onDestroy(() => {
      this.cancelExit?.();
      this.cancelExit = null;
      if (this.phase !== 'closed') this.finish(false);
    });
  }

  private show(): void {
    const dialog = this.el.nativeElement;
    if (this.phase === 'closing') {
      // Asked back while leaving: it turns around from where it is.
      this.cancelExit?.();
      this.cancelExit = null;
      dialog.removeAttribute('data-state');
      this.phase = 'open';
      return;
    }
    if (this.phase === 'open') return;
    this.phase = 'open';
    this.restoreFocus = this.focusReturn.capture();
    // The sheet reads the visible viewport from itself, so it sits above an on-screen keyboard.
    this.detachViewport = this.viewport.attach(dialog);
    // It is a sheet or a dialog, at its size, before it is first drawn: the entrance starts from that style, and this
    // runs ahead of the host's own class binding.
    dialog.classList.add(...this.hostClass().split(' '));
    if (!dialog.open) dialog.showModal();
  }

  private leave(): void {
    if (this.phase !== 'open') return;
    const dialog = this.el.nativeElement;
    this.phase = 'closing';
    this.endDrag();
    dialog.setAttribute('data-state', 'closing');
    this.cancelExit = this.transitions.whenSettled([dialog, this.panel().nativeElement], () => {
      this.cancelExit = null;
      this.finish(true);
    });
  }

  private finish(announce: boolean): void {
    const dialog = this.el.nativeElement;
    this.phase = 'closed';
    this.detachViewport?.();
    this.detachViewport = null;
    if (dialog.open) dialog.close();
    dialog.removeAttribute('data-state');
    this.clearDragStyle();
    this.restoreFocus?.();
    this.restoreFocus = null;
    if (announce) this.closed.emit();
  }

  private dismiss(): void {
    if (this.phase === 'open' && this.dismissible()) this.open.set(false);
  }

  protected onCancel(event: Event): void {
    event.preventDefault();
    this.dismiss();
  }

  protected onPress(event: PointerEvent): void {
    this.pressedBackdrop = event.target === this.el.nativeElement;
    // A press on the backdrop takes focus from nothing: a field in the dialog is not left (and validated) by it.
    if (this.pressedBackdrop) event.preventDefault();
  }

  protected onBackdropClick(event: MouseEvent): void {
    const onBackdrop = event.target === this.el.nativeElement && this.pressedBackdrop;
    this.pressedBackdrop = false;
    if (onBackdrop) this.dismiss();
  }

  /** The browser closed it on its own (a second Escape, a `method="dialog"` form): there is nothing left to animate. */
  protected onNativeClose(): void {
    if (this.phase === 'closed') return;
    this.cancelExit?.();
    this.cancelExit = null;
    this.open.set(false);
    this.finish(true);
  }

  protected onGrabStart(event: PointerEvent): void {
    // A dialog that cannot be dismissed now has no sheet to pull down: the grabber does nothing.
    if (this.phase !== 'open' || !this.dismissible() || !event.isPrimary || event.button !== 0) return;
    const dialog = this.el.nativeElement;
    // The grabber never takes focus: the field being typed in keeps it, and the keyboard stays where it is.
    event.preventDefault();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    this.drag = {
      pointer: event.pointerId,
      startY: event.clientY,
      height: Math.max(1, this.panel().nativeElement.offsetHeight),
      lastY: event.clientY,
      lastTime: event.timeStamp,
      velocity: 0,
    };
    dialog.setAttribute('data-dragging', '');
  }

  protected onGrabMove(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointer) return;
    const elapsed = event.timeStamp - drag.lastTime;
    if (elapsed > 0) drag.velocity = (event.clientY - drag.lastY) / elapsed;
    drag.lastY = event.clientY;
    drag.lastTime = event.timeStamp;
    const offset = Math.max(0, event.clientY - drag.startY);
    const style = this.el.nativeElement.style;
    style.setProperty('--sheet-drag', `${String(Math.round(offset))}px`);
    style.setProperty('--sheet-progress', String(Math.min(1, offset / drag.height)));
  }

  protected onGrabEnd(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointer) return;
    const offset = Math.max(0, event.clientY - drag.startY);
    const letGo = event.type === 'pointerup';
    const far = offset > drag.height * DISMISS_DISTANCE;
    const moving = event.timeStamp - drag.lastTime < FLICK_REST_MS;
    const flicked = moving && offset > FLICK_MIN_PX && drag.velocity > DISMISS_VELOCITY;
    // A lock that arrived while the sheet was held lets it settle back, like a pull that was too short.
    if (letGo && (far || flicked) && this.dismissible()) {
      // The exit takes over from where the finger left the sheet.
      this.dismiss();
    } else {
      this.endDrag();
      this.clearDragStyle();
    }
  }

  private endDrag(): void {
    this.drag = null;
    this.el.nativeElement.removeAttribute('data-dragging');
  }

  private clearDragStyle(): void {
    const style = this.el.nativeElement.style;
    style.removeProperty('--sheet-drag');
    style.removeProperty('--sheet-progress');
  }
}
