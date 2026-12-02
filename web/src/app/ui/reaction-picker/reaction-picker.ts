import { Listbox, Option } from '@angular/aria/listbox';
import { CdkOverlayOrigin } from '@angular/cdk/overlay';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  effect,
  inject,
  input,
  model,
  output,
  viewChild,
} from '@angular/core';
import { REACTION_EMOJI, type ReactionEmoji } from '@domain/browser/reactions';
import { Button } from '../button/button';
import { Icon } from '../icon/icon';
import { Popover } from '../popover/popover';

@Component({
  selector: 'mr-reaction-picker',
  imports: [CdkOverlayOrigin, Popover, Listbox, Option, Button, Icon],
  templateUrl: './reaction-picker.html',
  styleUrl: './reaction-picker.css',
  host: {
    class: 'mr-reaction-picker',
    '[class.mr-reaction-picker--header]': 'placement() === "header"',
  },
})
export class ReactionPicker {
  private readonly injector = inject(Injector);

  readonly emoji = input<readonly ReactionEmoji[]>(REACTION_EMOJI);
  readonly placement = input<'header' | 'row'>('row');
  readonly open = model<boolean>(false);
  readonly disabled = input<boolean>(false);
  readonly triggerLabel = input<string>('Add reaction');
  readonly pickerLabel = input<string>('Choose a reaction');

  readonly picked = output<ReactionEmoji>();

  private readonly triggerBtn = viewChild.required<ElementRef<HTMLButtonElement>>('triggerBtn');
  private readonly listboxRef = viewChild<Listbox<ReactionEmoji>>(Listbox);

  constructor() {
    effect(() => {
      if (this.open()) {
        afterNextRender(
          () => {
            const lb = this.listboxRef();
            if (lb) {
              lb.element.focus();
              lb.gotoFirst();
            }
          },
          { injector: this.injector }
        );
      }
    });
  }

  protected toggle(): void {
    if (this.disabled()) return;
    this.open.update(v => !v);
  }

  protected close(restoreFocus = false): void {
    if (!this.open()) return;
    this.open.set(false);
    if (restoreFocus) {
      afterNextRender(
        () => {
          this.triggerBtn().nativeElement.focus({ preventScroll: true });
        },
        { injector: this.injector }
      );
    }
  }

  protected onSelection(values: readonly ReactionEmoji[]): void {
    const selected = values.at(0);
    if (!selected) return;
    this.picked.emit(selected);
    this.close(true);
  }

  protected onOptionClick(emoji: ReactionEmoji): void {
    this.picked.emit(emoji);
    this.close(true);
  }

  protected onListKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.close(true);
    }
  }

}
