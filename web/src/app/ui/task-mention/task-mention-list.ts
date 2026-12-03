import { Listbox, Option } from '@angular/aria/listbox';
import { Component, computed, input, output } from '@angular/core';
import type { TaskMentionOption } from './task-mention.model';

@Component({
  selector: 'ul[mrTaskMentionList]',
  imports: [Option],
  templateUrl: './task-mention-list.html',
  styleUrl: './task-mention-list.css',
  hostDirectives: [
    {
      directive: Listbox,
      inputs: ['id'],
    },
  ],
  host: {
    class: 'mr-task-mention-list mr-popover-surface',
    '[attr.aria-label]': 'ariaLabel()',
  },
})
export class TaskMentionList {
  readonly options = input.required<readonly TaskMentionOption[]>();
  readonly activeIndex = input<number>(0);
  readonly listId = input<string>('task-mention-list');
  readonly ariaLabel = input<string>('Mention a task');

  readonly picked = output<TaskMentionOption>();

  protected readonly renderedOptions = computed(() =>
    this.options().map((opt, index) => ({
      option: opt,
      id: `${this.listId()}-option-${String(index)}`,
      active: index === this.activeIndex(),
    }))
  );

  protected onPick(event: MouseEvent, option: TaskMentionOption): void {
    event.preventDefault();
    this.picked.emit(option);
  }
}
