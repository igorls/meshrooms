import { Directive, computed, input } from '@angular/core';

export type ButtonVariant =
  | 'primary'
  | 'secondary'
  | 'quiet'
  | 'text'
  | 'link'
  | 'danger'
  | 'icon'
  | 'close';

export type ButtonSize = 'regular' | 'compact';

@Directive({
  selector: 'button[mrButton], a[mrButton]',
  host: {
    '[class]': 'hostClass()',
    '[attr.aria-busy]': 'busy() ? "true" : null',
  },
})
export class Button {
  readonly variant = input<ButtonVariant>('secondary');
  readonly size = input<ButtonSize>('regular');
  readonly busy = input<boolean>(false);

  protected readonly hostClass = computed(
    () => `mr-btn mr-btn--${this.variant()} mr-btn--${this.size()}`
  );
}
