import { Component, input, model } from '@angular/core';

@Component({
  selector: 'label[mrCheckboxRow]',
  template: `<input class="mr-checkbox-row__input" type="checkbox" [checked]="checked()" [disabled]="disabled()" (change)="onToggle($event)" /><span class="mr-checkbox-row__body"><ng-content /></span>`,
  styleUrl: './checkbox-row.css',
  host: {
    class: 'mr-checkbox-row',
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
