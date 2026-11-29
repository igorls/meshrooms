import { Listbox, Option } from '@angular/aria/listbox';
import { Component, computed, input, output } from '@angular/core';
import type { MentionOption } from './mention-autocomplete.model';

@Component({
  selector: 'ul[mrMentionList]',
  imports: [Option],
  templateUrl: './mention-list.html',
  styleUrl: './mention-list.css',
  hostDirectives: [
    {
      directive: Listbox,
      inputs: ['id'],
    },
  ],
  host: {
    class: 'mr-mention-list mr-popover-surface',
    '[attr.aria-label]': 'ariaLabel()',
  },
})
export class MentionList {
  readonly options = input.required<readonly MentionOption[]>();
  readonly activeIndex = input<number>(0);
  readonly listId = input<string>('mention-list');
  readonly ariaLabel = input<string>('Mention someone');

  readonly picked = output<MentionOption>();

  protected readonly renderedOptions = computed(() =>
    this.options().map((opt, index) => ({
      option: opt,
      id: `${this.listId()}-option-${String(index)}`,
      active: index === this.activeIndex(),
      initial: opt.label.slice(0, 1).toUpperCase(),
    }))
  );

  protected onPick(event: MouseEvent, option: MentionOption): void {
    event.preventDefault();
    this.picked.emit(option);
  }
}
