import { Component, input } from '@angular/core';

/**
 * The box every checkbox in the app wears: settings rows, multi-select votes, markdown checklists.
 * Its look and motion live in styles/checkbox.css, so a real `<input class="mr-check-input">` placed just before it
 * can drive it with `:checked`; anywhere else, `checked` does.
 */
@Component({
  selector: 'span[mrCheck]',
  template: `<svg class="mr-check__mark" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path pathLength="1" d="M4 8.4 6.8 11.2 12 5.2" /></svg>`,
  host: {
    class: 'mr-check',
    '[class.is-checked]': 'checked()',
  },
})
export class Check {
  readonly checked = input<boolean>(false);
}
