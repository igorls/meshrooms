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
  untracked,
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
    '[class.has-nav]': 'nav()',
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
  /** The `[heading]` slot names the panel with a control of its own: the heading is kept for assistive technology. */
  readonly nav = input(false);
  /** Whether opening moves the focus to the heading; not for a panel that opened with the page. */
  readonly takesFocus = input(true);
  readonly dismiss = output();

  private restoreFocus: (() => void) | null = null;
  private wasOpen = false;

  constructor() {
    effect(() => {
      const wantOpen = this.open();
      if (wantOpen && !this.wasOpen) {
        // What had the focus when the page opened the panel did not open it: the page says where the focus goes then.
        this.restoreFocus = untracked(this.takesFocus) ? this.focusReturn.capture() : null;
        this.wasOpen = true;
        afterNextRender(
          () => {
            if (this.open() && this.takesFocus()) {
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
