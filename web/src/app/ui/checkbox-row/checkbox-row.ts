import { Component, input, model } from '@angular/core';
import { Check } from '../check/check';

@Component({
  selector: 'label[mrCheckboxRow]',
  imports: [Check],
  template: `<span class="mr-checkbox-row__control"><input class="mr-checkbox-row__input mr-check-input" type="checkbox" [checked]="checked()" [disabled]="disabled()" (change)="onToggle($event)" /><span mrCheck aria-hidden="true"></span></span><span class="mr-checkbox-row__body"><ng-content /></span>`,
  styleUrl: './checkbox-row.css',
  host: {
    class: 'mr-checkbox-row mr-check-host',
    '[class.is-disabled]': 'disabled()',
  },
})
export class CheckboxRow {
  readonly checked = model<boolean>(false);
  readonly disabled = input<boolean>(false);

  protected onToggle(event: Event): void {
    const inputEl = event.target as HTMLInputElement;
    this.checked.set(inputEl.checked);
  }
}
