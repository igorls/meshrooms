import { Component, input } from '@angular/core';

@Component({
  selector: 'mr-word-grid',
  templateUrl: './word-grid.html',
  styleUrl: './word-grid.css',
  host: {
    role: 'group',
    class: 'mr-word-grid',
    '[class.mr-word-grid--cols-2]': 'columns() === 2',
    '[class.mr-word-grid--cols-5]': 'columns() === 5',
    '[attr.aria-label]': 'ariaLabel()',
  },
})
export class WordGrid {
  readonly words = input.required<readonly string[]>();
  readonly columns = input<2 | 4 | 5>(4);
  readonly ariaLabel = input.required<string>();
}
