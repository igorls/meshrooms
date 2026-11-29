import { DOCUMENT } from '@angular/common';
import { DestroyRef, Directive, ElementRef, computed, inject, input, model, output } from '@angular/core';

interface DragSession {
  readonly pointerId: number;
  readonly startX: number;
  readonly startValue: number;
  currentValue: number;
}

@Directive({
  selector: 'div[mrResizeHandle]',
  host: {
    role: 'separator',
    tabindex: '0',
    class: 'mr-resize-handle',
    'aria-orientation': 'vertical',
    '[attr.aria-controls]': 'controls()',
    '[attr.aria-label]': 'ariaLabel()',
    '[attr.aria-valuenow]': 'clampedValue()',
    '[attr.aria-valuemin]': 'min()',
    '[attr.aria-valuemax]': 'max()',
    '(pointerdown)': 'onPointerDown($event)',
    '(pointermove)': 'onPointerMove($event)',
    '(pointerup)': 'onPointerEnd($event)',
    '(pointercancel)': 'onPointerEnd($event)',
    '(lostpointercapture)': 'onPointerEnd($event)',
    '(dblclick)': 'onReset()',
    '(keydown)': 'onKeyDown($event)',
  },
})
export class ResizeHandle {
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly doc = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);

  readonly value = model.required<number>();
  readonly min = input.required<number>();
  readonly max = input.required<number>();
  readonly step = input<number>(24);
  readonly defaultValue = input<number | null>(null);
  readonly controls = input.required<string>();
  readonly ariaLabel = input.required<string>();
  readonly cssVar = input<string>('--panel-width');
  readonly target = input<HTMLElement | null>(null);
  readonly direction = input<'left' | 'right'>('left');
  readonly committed = output<number | undefined>();

  private drag: DragSession | null = null;

  protected readonly clampedValue = computed(() => this.clamp(this.value()));

  constructor() {
    const win = this.doc.defaultView;
    if (win) {
      const onBlur = () => {
        this.finishDrag();
      };
      win.addEventListener('blur', onBlur);
      this.destroyRef.onDestroy(() => {
        win.removeEventListener('blur', onBlur);
      });
    }

    this.destroyRef.onDestroy(() => {
      this.cleanupDragClasses();
      this.drag = null;
    });
  }

  private clamp(val: number): number {
    const lo = this.min();
    const hi = Math.max(lo, this.max());
    return Math.round(Math.min(hi, Math.max(lo, val)));
  }

  private targetElement(): HTMLElement | null {
    return this.target() ?? this.el.nativeElement.parentElement;
  }

  private writePreview(next: number): void {
    this.targetElement()?.style.setProperty(this.cssVar(), `${String(next)}px`);
    this.el.nativeElement.setAttribute('aria-valuenow', String(next));
  }

  private cleanupDragClasses(): void {
    this.doc.documentElement.classList.remove('mr-resizing');
    this.el.nativeElement.classList.remove('is-resizing');
  }

  private finishDrag(): void {
    const current = this.drag;
    if (!current) return;
    this.drag = null;
    this.cleanupDragClasses();
    const finalValue = this.clamp(current.currentValue);
    this.value.set(finalValue);
    this.committed.emit(finalValue);
  }

  protected onPointerDown(event: PointerEvent): void {
    if (event.button !== 0 || this.drag) return;
    event.preventDefault();
    const host = this.el.nativeElement;
    if (typeof host.setPointerCapture === 'function') {
      try {
        host.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events in unit tests may not have an active pointer id
      }
    }
    const startVal = this.clampedValue();
    this.drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startValue: startVal,
      currentValue: startVal,
    };
    this.doc.documentElement.classList.add('mr-resizing');
    host.classList.add('is-resizing');
  }

  protected onPointerMove(event: PointerEvent): void {
    const current = this.drag;
    if (!current || event.pointerId !== current.pointerId) return;
    const delta =
      this.direction() === 'left'
        ? current.startX - event.clientX
        : event.clientX - current.startX;
    const next = this.clamp(current.startValue + delta);
    if (next !== current.currentValue) {
      current.currentValue = next;
      this.writePreview(next);
    }
  }

  protected onPointerEnd(event: PointerEvent): void {
    if (!this.drag || event.pointerId !== this.drag.pointerId) return;
    this.finishDrag();
  }

  protected onReset(): void {
    const def = this.defaultValue();
    if (def !== null) {
      const clamped = this.clamp(def);
      this.value.set(clamped);
      this.writePreview(clamped);
    } else {
      this.targetElement()?.style.removeProperty(this.cssVar());
    }
    this.committed.emit(def ?? undefined);
  }

  protected onKeyDown(event: KeyboardEvent): void {
    const s = this.step();
    const delta = this.direction() === 'left' ? 1 : -1;
    let next: number | undefined;
    if (event.key === 'ArrowLeft') next = this.clampedValue() + delta * s;
    else if (event.key === 'ArrowRight') next = this.clampedValue() - delta * s;
    else if (event.key === 'Home') next = this.min();
    else if (event.key === 'End') next = this.max();

    if (next === undefined) return;
    event.preventDefault();
    const clamped = this.clamp(next);
    this.value.set(clamped);
    this.writePreview(clamped);
    this.committed.emit(clamped);
  }
}
