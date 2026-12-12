import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  effect,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';
import { FocusReturn } from '../../platform/focus-return';
import { Button } from '../button/button';
import { Icon } from '../icon/icon';

@Component({
  selector: 'aside[mrSidePanel]',
  imports: [Button, Icon],
  templateUrl: './side-panel.html',
  styleUrl: './side-panel.css',
  host: {
    class: 'mr-side-panel',
    '[attr.aria-label]': 'heading()',
    '[hidden]': '!open()',
    '[class.has-detail]': 'detail()',
    '(keydown.escape)': 'onEscape($event)',
  },
})
export class SidePanel {
  private readonly focusReturn = inject(FocusReturn);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly headingEl = viewChild<ElementRef<HTMLHeadingElement>>('headingEl');

  readonly heading = input.required<string>();
  readonly closeLabel = input.required<string>();
  readonly open = input<boolean>(true);
  /** The detail view provides its own title and close action in the body. */
  readonly detail = input(false);
  readonly dismiss = output();

  private restoreFocus: (() => void) | null = null;
  private wasOpen = false;

  constructor() {
    effect(() => {
      const wantOpen = this.open();
      if (wantOpen && !this.wasOpen) {
        this.restoreFocus = this.focusReturn.capture();
        this.wasOpen = true;
        afterNextRender(
          () => {
            if (this.open()) {
              this.headingEl()?.nativeElement.focus({ preventScroll: true });
            }
          },
          { injector: this.injector }
        );
      } else if (!wantOpen && this.wasOpen) {
        this.wasOpen = false;
        this.restoreFocus?.();
        this.restoreFocus = null;
      }
    });

    this.destroyRef.onDestroy(() => {
      if (this.wasOpen) {
        this.wasOpen = false;
        this.restoreFocus?.();
        this.restoreFocus = null;
      }
    });
  }

  protected close(): void {
    this.wasOpen = false;
    this.restoreFocus?.();
    this.restoreFocus = null;
    this.dismiss.emit();
  }

  protected onEscape(event: Event): void {
    event.stopPropagation();
    this.close();
  }
}
