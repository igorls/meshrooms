import { Directive, computed, input, model } from '@angular/core';

export type ChipVariant = 'suggestion' | 'toggle' | 'radio' | 'issue';

@Directive({
  selector: 'button[mrChip]',
  host: {
    type: 'button',
    '[class]': 'hostClass()',
    '[attr.aria-pressed]': 'ariaPressed()',
    '(click)': 'onClick()',
  },
})
export class Chip {
  readonly variant = input<ChipVariant>('suggestion');
  readonly selected = model<boolean>(false);

  protected readonly ariaPressed = computed(() =>
    this.variant() === 'toggle' ? this.selected() : null
  );

  protected readonly hostClass = computed(() =>
    this.selected()
      ? `mr-chip mr-chip--${this.variant()} is-selected`
      : `mr-chip mr-chip--${this.variant()}`
  );

  protected onClick(): void {
    if (this.variant() === 'toggle') {
      this.selected.set(!this.selected());
    }
  }
}
