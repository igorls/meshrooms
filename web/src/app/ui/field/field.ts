import {
  Component,
  ElementRef,
  afterRenderEffect,
  computed,
  contentChild,
  inject,
  input,
  signal,
} from '@angular/core';
import { FormField, type ReadonlyFieldState } from '@angular/forms/signals';
import { IdFactory } from '../id-factory';

@Component({
  selector: 'mr-field',
  templateUrl: './field.html',
  styleUrl: './field.css',
})
export class Field {
  private readonly ids = inject(IdFactory);
  private readonly hostEl = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly formFieldDir = contentChild(FormField);

  readonly label = input.required<string>();
  readonly hint = input<string | null>(null);
  readonly errorText = input<string | null>(null);
  readonly fieldState = input<ReadonlyFieldState<unknown> | null>(null);

  private readonly fallbackId = this.ids.next('mr-field');
  protected readonly controlId = signal(this.fallbackId);
  protected readonly hintId = `${this.fallbackId}-hint`;
  protected readonly errorId = `${this.fallbackId}-error`;

  protected readonly activeState = computed(
    () => this.fieldState() ?? this.formFieldDir()?.state() ?? null
  );

  protected readonly isInvalid = computed(() => {
    if (this.errorText()) return true;
    const state = this.activeState();
    return state ? state.invalid() && state.touched() : false;
  });

  protected readonly errorMessages = computed<readonly string[]>(() => {
    const manual = this.errorText();
    if (manual) return [manual];
    const state = this.activeState();
    if (!state || !state.invalid() || !state.touched()) return [];
    return state
      .errors()
      .map(err => err.message)
      .filter((msg): msg is string => typeof msg === 'string' && msg.length > 0);
  });

  constructor() {
    afterRenderEffect({
      write: () => {
        const ctrl =
          this.formFieldDir()?.element ??
          this.hostEl.nativeElement.querySelector<HTMLElement>(
            'input, textarea, [role="combobox"]'
          );
        if (!ctrl) return;

        if (!ctrl.id) {
          ctrl.id = this.fallbackId;
          this.controlId.set(this.fallbackId);
        } else if (ctrl.id !== this.controlId()) {
          this.controlId.set(ctrl.id);
        }

        if (this.isInvalid()) {
          ctrl.setAttribute('aria-invalid', 'true');
        } else {
          ctrl.removeAttribute('aria-invalid');
        }

        const describedBy: string[] = [];
        if (this.hint()) describedBy.push(this.hintId);
        if (this.errorMessages().length > 0) describedBy.push(this.errorId);

        if (describedBy.length > 0) {
          ctrl.setAttribute('aria-describedby', describedBy.join(' '));
        } else {
          ctrl.removeAttribute('aria-describedby');
        }
      },
    });
  }
}
