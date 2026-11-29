import { Listbox, Option } from '@angular/aria/listbox';
import { CdkConnectedOverlay, CdkOverlayOrigin, type ConnectedPosition } from '@angular/cdk/overlay';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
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

const ROW_POSITIONS: ConnectedPosition[] = [
  { originX: 'start', originY: 'top', overlayX: 'start', overlayY: 'bottom', offsetY: -6 },
  { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 6 },
];

const HEADER_POSITIONS: ConnectedPosition[] = [
  { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetY: 4 },
  { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'bottom', offsetY: -4 },
];

@Component({
  selector: 'mr-reaction-picker',
  imports: [CdkOverlayOrigin, CdkConnectedOverlay, Listbox, Option, Button, Icon],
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

  protected readonly positions = computed(() =>
    this.placement() === 'header' ? HEADER_POSITIONS : ROW_POSITIONS
  );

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

  protected onOutsideClick(event: MouseEvent): void {
    const trigger = this.triggerBtn().nativeElement;
    if (event.target instanceof Node && trigger.contains(event.target)) {
      return;
    }
    this.close(false);
  }
}
